import test from 'node:test';
import assert from 'node:assert/strict';
import { probeModel, probeModels, summarizeProbes, verdictOf } from '../src/probe.js';
import { buildCatalogView, pickFailoverCandidate } from '../src/catalog.js';

function res(status, body) {
  return { ok: status === 200, status, text: async () => JSON.stringify(body) };
}

test('verdictOf 分类 200/401008/401007/其他', () => {
  assert.equal(verdictOf(200, ''), 'ok');
  assert.equal(verdictOf(402, '401008'), 'exhausted');
  assert.equal(verdictOf(402, '401007'), 'not-enabled');
  assert.equal(verdictOf(402, ''), 'error');
  assert.equal(verdictOf(429, 'rate_limit'), 'error');
});

test('probeModel 解析 200 与 402 错误体', async () => {
  const ok = await probeModel({ apiKey: 'sk-test-12345678', modelId: 'a', fetchImpl: async () => res(200, { choices: [] }) });
  assert.equal(ok.verdict, 'ok');
  assert.equal(ok.status, 200);

  const exhausted = await probeModel({
    apiKey: 'sk-test-12345678',
    modelId: 'b',
    fetchImpl: async () => res(402, { error: { code: '401008', message: 'The free trial quota for the service has been exhausted' } }),
  });
  assert.equal(exhausted.verdict, 'exhausted');
  assert.equal(exhausted.code, '401008');

  const notEnabled = await probeModel({
    apiKey: 'sk-test-12345678',
    modelId: 'c',
    fetchImpl: async () => res(402, { error: { code: '401007', message: 'service not enabled' } }),
  });
  assert.equal(notEnabled.verdict, 'not-enabled');
});

test('probeModel：网络错误按 error 记录，不抛出', async () => {
  const r = await probeModel({ apiKey: 'sk-test-12345678', modelId: 'd', fetchImpl: async () => { throw new Error('ECONNRESET'); } });
  assert.equal(r.verdict, 'error');
  assert.match(r.message, /ECONNRESET/u);
  assert.equal(r.status, 0);
});

test('probeModels 并发跑全量且结果按 modelId 归位', async () => {
  const results = await probeModels({
    apiKey: 'sk-test-12345678',
    modelIds: ['a', 'b', 'c', 'd'],
    fetchImpl: async (_url, init) => {
      const id = JSON.parse(init.body).model;
      return id === 'b' ? res(402, { error: { code: '401008' } }) : res(200, {});
    },
    concurrency: 2,
  });
  assert.equal(results.size, 4);
  assert.equal(results.get('a').verdict, 'ok');
  assert.equal(results.get('b').verdict, 'exhausted');
  const summary = summarizeProbes(results);
  assert.deepEqual(summary, { total: 4, ok: 3, exhausted: 1, 'not-enabled': 0, error: 0 });
});

test('buildCatalogView 融合探针：usable 与计数', () => {
  const models = [
    { id: 'a', status: 'online', chat: true },
    { id: 'b', status: 'online', chat: true },
  ].map((m) => ({ ...m, contextLength: 1024, maxOutputTokens: 8 }));
  const probes = new Map([
    ['a', { verdict: 'ok', code: '', status: 200, atMs: 1 }],
    ['b', { verdict: 'exhausted', code: '401008', status: 402, atMs: 2 }],
  ]);
  const view = buildCatalogView({ models, probes });
  const [rowA, rowB] = view.models;
  assert.equal(rowA.usable, true);
  assert.equal(rowA.probe.verdict, 'ok');
  assert.equal(rowB.usable, false);
  assert.equal(rowB.probe.code, '401008');
  assert.equal(view.counts.probeOk, 1);
  assert.equal(view.counts.probeExhausted, 1);
  assert.equal(view.counts.usableChat, 1);
});

test('pickFailoverCandidate 优先 usable，探针耗尽的排后面', () => {
  const rows = [
    { id: 'hy4-flash', status: 'online', chat: true, usable: false },
    { id: 'glm-5.3-flash', status: 'online', chat: true, usable: true },
    { id: 'hy4', status: 'online', chat: true, usable: false },
  ];
  assert.equal(pickFailoverCandidate(rows, { fromId: 'x', mode: 'same-brand' }).id, 'glm-5.3-flash');
  const allDead = rows.map((r) => ({ ...r, usable: false }));
  // 全不可用时按 same-brand 盲切：hy4-flash 之外同品牌的是 hy4。
  assert.equal(pickFailoverCandidate(allDead, { fromId: 'hy4-flash', mode: 'same-brand' }).id, 'hy4');
});

test('pickFailoverCandidate：usable 的同品牌优先于跨品牌', () => {
  const rows = [
    { id: 'hy4-flash', status: 'online', chat: true, usable: false },
    { id: 'hy4', status: 'online', chat: true, usable: true },
    { id: 'glm-5.3-flash', status: 'online', chat: true, usable: true },
  ];
  assert.equal(pickFailoverCandidate(rows, { fromId: 'hy4-flash', mode: 'same-brand' }).id, 'hy4');
  assert.equal(pickFailoverCandidate(rows, { fromId: 'hy4-flash', mode: 'any-free' }).id, 'glm-5.3-flash');
});
