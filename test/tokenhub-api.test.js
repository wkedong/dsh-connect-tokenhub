import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchTokenHubModels, normalizeModel } from '../src/tokenhub-api.js';

function okResponse(payload) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(payload),
  };
}

test('fetchTokenHubModels 解析 data 数组并携带请求头', async () => {
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    return okResponse({ object: 'list', data: [{ id: 'hy4-flash', name: 'Hy4 flash', status: 'online', context_length: 1024000, max_output_tokens: 64000 }] });
  };
  const result = await fetchTokenHubModels({ apiKey: 'sk-test-123456', fetchImpl });
  assert.equal(captured.url, 'https://tokenhub.tencentmaas.com/v1/models');
  assert.equal(captured.init.headers.Authorization, 'Bearer sk-test-123456');
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].chat, true);
  assert.ok(result.fetchedAt > 0);
});

test('缺少 API Key 时直接报错', async () => {
  await assert.rejects(fetchTokenHubModels({ apiKey: '   ' }), /API Key/u);
});

test('HTTP 401 时透出上游错误并隐藏密钥', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 401,
    text: async () => JSON.stringify({ error: { code: 'invalid_api_key', message: 'Incorrect API key sk-EXAMPLE-REDACTED-KEY-0123456789abcdef provided' } }),
  });
  await assert.rejects(
    fetchTokenHubModels({ apiKey: 'sk-EXAMPLE-REDACTED-KEY-0123456789abcdef', fetchImpl }),
    (error) => {
      assert.match(error.message, /401/u);
      assert.match(error.message, /invalid_api_key/u);
      assert.doesNotMatch(error.message, /sk-IN7m/u);
      return true;
    },
  );
});

test('网络错误同样隐藏密钥', async () => {
  const fetchImpl = async () => {
    throw new Error('connect ECONNREFUSED（sk-EXAMPLE-REDACTED-KEY-0123456789abcdef）');
  };
  await assert.rejects(
    fetchTokenHubModels({ apiKey: 'sk-EXAMPLE-REDACTED-KEY-0123456789abcdef', fetchImpl }),
    (error) => {
      assert.doesNotMatch(error.message, /sk-IN7m/u);
      return true;
    },
  );
});

test('返回结构异常时报出可读错误', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => '<!doctype html>' });
  await assert.rejects(fetchTokenHubModels({ apiKey: 'sk-test-123456', fetchImpl }), /data/u);
});

test('normalizeModel 对缺字段与异常输入稳健', () => {
  assert.equal(normalizeModel(null), null);
  assert.equal(normalizeModel({ id: '  ' }), null);
  const minimal = normalizeModel({ id: 'm1' });
  assert.equal(minimal.name, 'm1');
  assert.equal(minimal.status, 'unknown');
  assert.equal(minimal.chat, false);
  const weird = normalizeModel({ id: 'm2', context_length: '1024000', max_output_tokens: 'abc' });
  assert.equal(weird.contextLength, 1024000);
  assert.equal(weird.maxOutputTokens, null);
  assert.equal(weird.chat, false);
});
