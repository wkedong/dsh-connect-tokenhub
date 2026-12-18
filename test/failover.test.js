import test from 'node:test';
import assert from 'node:assert/strict';
import { isQuotaFailure, failoverHintText, withQuotaFailover } from '../src/failover.js';
import { pickFailoverCandidate, brandOf } from '../src/catalog.js';

async function collect(stream) {
  const out = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

function streamOf(chunks) {
  return (async function* () { yield* chunks; })();
}

test('isQuotaFailure 覆盖 QUOTA code / 402 / 关键词，放过普通错误', () => {
  assert.equal(isQuotaFailure({ code: 'QUOTA', message: 'x' }), true);
  assert.equal(isQuotaFailure({ code: 'ACCOUNT_QUOTA', message: 'x' }), true);
  assert.equal(isQuotaFailure({ code: 'HTTP_402', status: 402, message: 'Payment Required' }), true);
  assert.equal(isQuotaFailure({ code: 'HTTP_400', status: 400, message: '免费额度已用尽，请开启后付费' }), true);
  assert.equal(isQuotaFailure({ code: 'HTTP_400', status: 400, message: 'FreeQuota exhausted for this model' }), true);
  assert.equal(isQuotaFailure({ code: 'HTTP_400', status: 400, message: '额度已耗尽' }), true);
  assert.equal(isQuotaFailure({ code: 'AUTH', status: 401, message: 'invalid api key' }), false);
  assert.equal(isQuotaFailure({ code: 'HTTP_500', status: 500, message: 'internal error' }), false);
  assert.equal(isQuotaFailure(null), false);
  assert.equal(isQuotaFailure({}), false);
});

test('brandOf 把 hy/hunyuan 归并', () => {
  assert.equal(brandOf('hy4-flash'), 'hunyuan');
  assert.equal(brandOf('hunyuan-t1'), 'hunyuan');
  assert.equal(brandOf('glm-5.3-flash'), 'glm');
  assert.equal(brandOf('deepseek-v4-pro'), 'deepseek');
});

const ROWS = [
  { id: 'hy4-flash', status: 'online', chat: true, freeQuotaAvailable: false },
  { id: 'hy4', status: 'online', chat: true, freeQuotaAvailable: true, endpoint: { freeQuota: { total: 1000000, remaining: 900000 } } },
  { id: 'hy4-preview', status: 'discontinued', chat: true, freeQuotaAvailable: true },
  { id: 'glm-5.3-flash', status: 'online', chat: true, freeQuotaAvailable: true, endpoint: { freeQuota: { total: 1000000, remaining: 100000 } } },
  { id: 'kimi-k3.1-pro', status: 'online', chat: true, freeQuotaAvailable: true, endpoint: { freeQuota: { total: 1000000, remaining: 950000 } } },
  { id: 'kimi-k3', status: 'online', chat: true, freeQuotaAvailable: true, endpoint: { freeQuota: { total: 1000000, remaining: 900000 } } },
  { id: 'hy-3d-3.6', status: 'online', chat: false, freeQuotaAvailable: true },
];

test('pickFailoverCandidate：same-brand 优先同品牌且有额度者', () => {
  const picked = pickFailoverCandidate(ROWS, { fromId: 'hy4-flash', mode: 'same-brand' });
  assert.equal(picked.id, 'hy4');
});

test('pickFailoverCandidate：同品牌无额度时回退到全域有额度者', () => {
  const rows = [
    { id: 'hy4-flash', status: 'online', chat: true, freeQuotaAvailable: false },
    { id: 'glm-5.3-flash', status: 'online', chat: true, freeQuotaAvailable: true, endpoint: { freeQuota: { total: 10, remaining: 9 } } },
  ];
  const picked = pickFailoverCandidate(rows, { fromId: 'hy4-flash', mode: 'same-brand' });
  assert.equal(picked.id, 'glm-5.3-flash');
});

test('pickFailoverCandidate：any-free 按余量比例选最大者', () => {
  const picked = pickFailoverCandidate(ROWS, { fromId: 'hy4-flash', mode: 'any-free' });
  assert.equal(picked.id, 'kimi-k3.1-pro');
});

test('pickFailoverCandidate：无账号数据时按目录盲切（same-brand 优先）', () => {
  const rows = [
    { id: 'hy4-flash', status: 'online', chat: true, freeQuotaAvailable: false },
    { id: 'hy4', status: 'online', chat: true, freeQuotaAvailable: false },
    { id: 'glm-5.3-flash', status: 'online', chat: true, freeQuotaAvailable: false },
  ];
  assert.equal(pickFailoverCandidate(rows, { fromId: 'hy4-flash', mode: 'same-brand' }).id, 'hy4');
  assert.equal(pickFailoverCandidate(rows, { fromId: 'hy4-flash', mode: 'any-free' }).id, 'glm-5.3-flash');
});

test('pickFailoverCandidate：排除表与空池返回 null', () => {
  // 同品牌（hy4）被排除后，回退到全域有额度者中余量最高的 kimi-k3.1-pro。
  assert.equal(pickFailoverCandidate(ROWS, { fromId: 'hy4-flash', mode: 'same-brand', exclude: ['hy4'] }).id, 'kimi-k3.1-pro');
  assert.equal(pickFailoverCandidate([{ id: 'glm-5.3-flash', status: 'online', chat: true }], { fromId: 'glm-5.3-flash' }), null);
  assert.equal(pickFailoverCandidate([], { fromId: 'x' }), null);
});

test('withQuotaFailover：正常流直通，不改内容', async () => {
  const seenModels = [];
  const chunks = await collect(withQuotaFailover(
    (model) => { seenModels.push(model); return streamOf([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: '你好' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '你好' } },
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]); },
    { initialModel: 'a', pick: () => 'b', hint: () => 'hint' },
  ));
  assert.deepEqual(seenModels, ['a']);
  assert.deepEqual(chunks.map((c) => c.type), ['block-start', 'text-delta', 'block-end', 'usage', 'finish']);
  assert.equal(chunks[1].text, '你好');
  assert.equal(chunks[1].index, 0);
});

test('withQuotaFailover：零输出时额度错误触发切换，插入提示并重编号', async () => {
  const seenModels = [];
  const switches = [];
  const pick = () => { seenModels.push('pick'); return 'b'; };
  const chunks = await collect(withQuotaFailover(
    (model) => model === 'a'
      ? streamOf([{ type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_402', status: 402, message: 'quota exhausted' } } }])
      : streamOf([
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text: '来自B' },
        { type: 'block-end', index: 0, block: { type: 'text', text: '来自B' } },
        { type: 'finish', reason: { kind: 'stop' } },
      ]),
    {
      initialModel: 'a',
      pick: (from, exclude) => { pick(); assert.deepEqual(exclude, ['a']); return 'b'; },
      hint: (to) => failoverHintText('a', to),
      onSwitch: (from, to) => switches.push([from, to]),
    },
  ));
  assert.deepEqual(switches, [['a', 'b']]);
  assert.deepEqual(chunks.slice(0, 3).map((c) => c.type), ['block-start', 'text-delta', 'block-end']);
  assert.match(chunks[1].text, /自动切换到 b/u);
  // 新流整体 +1：block-start/text-delta/block-end 的 index 都是 1。
  assert.deepEqual(chunks.slice(3).map((c) => c.type), ['block-start', 'text-delta', 'block-end', 'finish']);
  assert.equal(chunks[4].index, 1);
  assert.equal(chunks[4].text, '来自B');
  assert.equal(chunks[5].index, 1);
});

test('withQuotaFailover：非额度错误不切换，透传失败', async () => {
  const chunks = await collect(withQuotaFailover(
    () => streamOf([{ type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', status: 401, message: 'bad key' } } }]),
    { initialModel: 'a', pick: () => { throw new Error('不应被调用'); }, hint: () => 'x' },
  ));
  assert.deepEqual(chunks.map((c) => c.type), ['finish']);
  assert.equal(chunks[0].reason.failure.code, 'AUTH');
});

test('withQuotaFailover：已见内容后的错误不切换', async () => {
  const chunks = await collect(withQuotaFailover(
    () => streamOf([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: '已经输出' },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'quota' } } },
    ]),
    { initialModel: 'a', pick: () => { throw new Error('不应被调用'); }, hint: () => 'x' },
  ));
  assert.deepEqual(chunks.map((c) => c.type), ['block-start', 'text-delta', 'finish']);
});

test('withQuotaFailover：无候选时透传错误', async () => {
  const chunks = await collect(withQuotaFailover(
    () => streamOf([{ type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'quota' } } }]),
    { initialModel: 'a', pick: () => null, hint: () => 'x' },
  ));
  assert.deepEqual(chunks.map((c) => c.type), ['finish']);
  assert.equal(chunks[0].reason.kind, 'error');
});

test('withQuotaFailover：maxFailovers 限制切换次数', async () => {
  let calls = 0;
  const chunks = await collect(withQuotaFailover(
    () => { calls += 1; return streamOf([{ type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'quota' } } }]); },
    {
      initialModel: 'a',
      pick: (from, exclude) => (exclude.length === 1 ? 'b' : null),
      hint: () => 'x',
    },
  ));
  assert.equal(calls, 2);
  assert.deepEqual(chunks.map((c) => c.type), ['block-start', 'text-delta', 'block-end', 'finish']);
});

test('withQuotaFailover：makeStream 同步抛额度类错误也会切换', async () => {
  const chunks = await collect(withQuotaFailover(
    (model) => {
      if (model === 'a') throw Object.assign(new Error('免费额度已耗尽'), { code: 'HTTP_402' });
      return streamOf([
        { type: 'text-delta', index: 0, text: 'ok' },
        { type: 'finish', reason: { kind: 'stop' } },
      ]);
    },
    { initialModel: 'a', pick: () => 'b', hint: () => 'hint' },
  ));
  assert.deepEqual(chunks.slice(0, 3).map((c) => c.type), ['block-start', 'text-delta', 'block-end']);
  assert.equal(chunks[3].text, 'ok');
  assert.equal(chunks[3].index, 1);
});
