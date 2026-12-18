import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeModel, normalizeModels, summarizeCatalog } from '../src/tokenhub-api.js';
import { normalizeEndpoint, normalizeChargeDetail } from '../src/tencent-cloud.js';
import { buildCatalogView, filterModels } from '../src/catalog.js';

const RAW_MODELS = [
  { id: 'hy4-flash', object: 'model', name: 'Hy4 flash', created: 1794787200, status: 'online', context_length: 1024000, max_output_tokens: 64000 },
  { id: 'hy-3d-3.6', object: 'model', name: 'Hy3D 3.6', created: 1795564800, status: 'online' },
  { id: 'kimi-k3.1-pro', object: 'model', name: 'Kimi K3.1 Pro', created: 1792713600, status: 'online', context_length: 1024000, max_output_tokens: 1024000 },
  { id: 'kimi-k2.7-code', object: 'model', name: 'Kimi K2.7 Code', created: 1781193600, status: 'pre-offline', context_length: 256000, max_output_tokens: 256000 },
  { id: 'hy4-preview', object: 'model', name: 'Hy4 preview', created: 1794787200, status: 'discontinued', context_length: 1024000, max_output_tokens: 64000 },
  { id: 'hy4-flash', object: 'model', name: '重复条目', created: 1, status: 'online', context_length: 1024000, max_output_tokens: 64000 },
];

test('normalizeModel 区分对话模型与非对话模型', () => {
  const chat = normalizeModel(RAW_MODELS[0]);
  assert.equal(chat.chat, true);
  assert.equal(chat.contextLength, 1024000);
  assert.equal(chat.maxOutputTokens, 64000);
  const image = normalizeModel(RAW_MODELS[1]);
  assert.equal(image.chat, false);
  assert.equal(image.contextLength, null);
});

test('normalizeModels 去重并保留原始顺序', () => {
  const models = normalizeModels(RAW_MODELS);
  assert.deepEqual(models.map((m) => m.id), ['hy4-flash', 'hy-3d-3.6', 'kimi-k3.1-pro', 'kimi-k2.7-code', 'hy4-preview']);
});

test('summarizeCatalog 统计在线数量', () => {
  const summary = summarizeCatalog(normalizeModels(RAW_MODELS));
  assert.equal(summary.total, 5);
  assert.equal(summary.online, 3);
  assert.equal(summary.chatOnline, 2);
  assert.equal(summary.otherOnline, 1);
});

test('无腾讯云数据时，对话模型按官方规则标注免费体验', () => {
  const view = buildCatalogView({ models: normalizeModels(RAW_MODELS), cloudQueried: false });
  const hy4 = view.models.find((m) => m.id === 'hy4-flash');
  assert.equal(hy4.trial.source, 'official-rule');
  assert.equal(hy4.trial.capacitySize, 1000000);
  assert.equal(hy4.hasFreeTrial, true);
  const hy3d = view.models.find((m) => m.id === 'hy-3d-3.6');
  assert.equal(hy3d.trial, null);
  assert.equal(hy3d.hasFreeTrial, false);
  assert.equal(view.counts.freeTrialOnline, 2);
});

test('DescribeModelList 命中时用平台数据替代官方规则', () => {
  const trials = [{ id: 'hy4-flash', name: 'Hy4 flash', displayName: 'Hy4 flash', modelType: 'Text', status: 'online', extraIds: [], freeTrial: { capacitySize: 500000, unit: 'token', validityDays: 90 } }];
  const view = buildCatalogView({ models: normalizeModels(RAW_MODELS), trials, cloudQueried: true });
  const hy4 = view.models.find((m) => m.id === 'hy4-flash');
  assert.equal(hy4.trial.source, 'cloud');
  assert.equal(hy4.trial.capacitySize, 500000);
  assert.equal(hy4.trial.validityDays, 90);
});

test('账号免费额度来自接入点 ChargeDetail，且通过别名匹配', () => {
  const endpoint = normalizeEndpoint({
    EndpointId: 'ep-x', EndpointName: '别名服务', ModelId: 'deepseek-v4.1-flash', ExtraModelIds: ['deepseek/deepseek-flash'],
    ModelName: 'DeepSeek-V4.1-Flash-1214', Status: 'ACTIVE', ModelStatus: 'online', ServiceType: 'TEXT_GENERATION',
    ChargeType: 'FREE', ModelChargeUnit: 'TOKEN', PaymentEnabled: false, StopReason: '',
    ChargeDetail: JSON.stringify({ FreeQuota: { TotalQuota: 1000000, UsedQuota: 300000, UsagePercent: 30, ExpireTime: '2027-12-01T00:00:00+08:00' } }),
  });
  const models = normalizeModels([
    { id: 'deepseek/deepseek-flash', object: 'model', name: 'DeepSeek-V4.1-Flash-1214', status: 'online', context_length: 1024000, max_output_tokens: 384000 },
  ]);
  const view = buildCatalogView({ models, endpoints: [endpoint], cloudQueried: true });
  const row = view.models[0];
  assert.equal(row.freeQuotaAvailable, true);
  assert.equal(row.endpoint.freeQuota.remaining, 700000);
  assert.equal(row.endpoint.endpointId, 'ep-x');
  assert.equal(row.trial.source, 'official-rule');
});

test('耗尽与过期的免费额度标记为不可用', () => {
  const exhausted = normalizeEndpoint({
    EndpointId: 'ep-y', ModelId: 'glm-5.2', Status: 'INACTIVE', StopReason: 'FREE_QUOTA_EXHAUSTED',
    ChargeDetail: JSON.stringify({ FreeQuota: { TotalQuota: 100, UsedQuota: 100 } }),
  });
  assert.equal(exhausted.freeQuota.available, false);
  assert.equal(exhausted.freeQuota.remaining, 0);

  const expired = normalizeEndpoint({
    EndpointId: 'ep-z', ModelId: 'glm-5.2', Status: 'INACTIVE',
    ChargeDetail: JSON.stringify({ FreeQuota: { TotalQuota: 100, UsedQuota: 10, ExpireTime: '2000-01-01T00:00:00Z' } }),
  });
  assert.equal(expired.freeQuota.expired, true);
  assert.equal(expired.freeQuota.available, false);
  assert.equal(expired.freeQuota.remaining, 90);
});

test('ChargeDetail 双重 JSON 字符串也能解析', () => {
  const detail = normalizeChargeDetail(JSON.stringify(JSON.stringify({ FreeQuota: { TotalQuota: 500, UsedQuota: 0 } })));
  assert.equal(detail.total, 500);
  assert.equal(detail.remaining, 500);
});

test('filterModels 的四种筛选与查询', () => {
  const rows = buildCatalogView({ models: normalizeModels(RAW_MODELS) }).models;
  assert.equal(filterModels(rows, { filter: 'all' }).total, 3);
  assert.equal(filterModels(rows, { filter: 'chat' }).total, 2);
  assert.equal(filterModels(rows, { filter: 'free-trial' }).total, 2);
  assert.deepEqual(filterModels(rows, { filter: 'chat', query: 'kimi' }).models.map((m) => m.id), ['kimi-k3.1-pro']);
  assert.equal(filterModels(rows, { filter: 'chat', limit: 1 }).models.length, 1);
});
