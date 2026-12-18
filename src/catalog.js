/**
 * 把三份只读数据合到每个模型上：
 *   1. TokenHub `/v1/models` 的模型条目（id、名称、状态、上下文、最大输出、是否对话模型）；
 *   2. 腾讯云 DescribeModelList 的 FreeTrialInfo（平台免费体验规则）；
 *   3. 腾讯云 DescribeModelEndpointList 的 ChargeDetail.FreeQuota（当前账号真实余量）。
 *
 * 第 2、3 份来自可选的腾讯云 API 凭据。没有它们时，对话模型仍按官方文档的
 * 通用规则标注「新人免费体验 100 万 Tokens」，但不会谎称这是账号的剩余额度。
 */
import { TOKENHUB_FREE_RULE } from './tokenhub-api.js';

function includesId(list, id) {
  return Array.isArray(list) && list.includes(id);
}

function trialMatches(model, trial) {
  return trial.id === model.id || includesId(trial.extraIds, model.id);
}

function endpointMatches(model, endpoint) {
  return endpoint.modelId === model.id || includesId(endpoint.extraIds, model.id);
}

function pickEndpoint(model, endpoints) {
  const candidates = endpoints.filter((e) => endpointMatches(model, e));
  if (candidates.length === 0) return null;
  const score = (e) => {
    let s = 0;
    if (e.freeQuota?.available === true) s += 100;
    if (e.endpointId === e.modelId || e.endpointName === e.modelId) s += 10; // 平台默认服务
    if (e.endpointId === model.id) s += 5;
    if (e.status === 'ACTIVE') s += 1;
    return s;
  };
  return [...candidates].sort((a, b) => score(b) - score(a))[0] ?? null;
}

function pickEndpointForView(endpoint) {
  if (endpoint === null) return null;
  return {
    endpointId: endpoint.endpointId,
    endpointName: endpoint.endpointName,
    status: endpoint.status,
    modelStatus: endpoint.modelStatus,
    chargeType: endpoint.chargeType,
    chargeUnit: endpoint.chargeUnit,
    paymentEnabled: endpoint.paymentEnabled,
    stopReason: endpoint.stopReason,
    offlineAt: endpoint.offlineAt,
    discontinuedAt: endpoint.discontinuedAt,
    freeQuota: endpoint.freeQuota,
  };
}

/**
 * @param {object} input
 * @param {ReturnType<import('./tokenhub-api.js').normalizeModel>[]} [input.models] `/v1/models` 归一化结果
 * @param {import('./tencent-cloud.js').normalizeTrialModel[]} [input.trials] DescribeModelList 归一化结果（未查询时省略）
 * @param {import('./tencent-cloud.js').normalizeEndpoint[]} [input.endpoints] DescribeModelEndpointList 归一化结果（未查询时省略）
 * @param {Map<string, {verdict: string, code?: string, status?: number, atMs: number}>} [input.probes] 实测探针结果
 * @param {number} [input.now] 用于判断免费额度是否过期
 * @param {boolean} [input.cloudQueried] 是否已经成功拿到过腾讯云数据（即使结果为空数组）
 */
export function buildCatalogView({ models = [], trials = [], endpoints = [], probes = null, now = Date.now(), cloudQueried = false } = {}) {
  const rows = [];
  for (const model of models) {
    const trialMatch = trials.find((t) => trialMatches(model, t)) ?? null;
    const endpoint = pickEndpoint(model, endpoints);
    let trial = null;
    if (trialMatch?.freeTrial != null) {
      trial = {
        capacitySize: trialMatch.freeTrial.capacitySize,
        unit: trialMatch.freeTrial.unit,
        validityDays: trialMatch.freeTrial.validityDays,
        source: 'cloud',
        modelType: trialMatch.modelType || null,
      };
    } else if (trialMatch === null && model.chat) {
      // 平台规则：语言模型与多模态理解模型都有新人免费体验。没有腾讯云凭据时
      // 这是唯一的免费信息来源，明确标成 official-rule，不当成账号余额。
      trial = {
        capacitySize: TOKENHUB_FREE_RULE.tokens,
        unit: 'token',
        validityDays: TOKENHUB_FREE_RULE.validityDays,
        source: 'official-rule',
        modelType: null,
      };
    }
    const freeQuota = endpoint?.freeQuota ?? null;
    const probe = probes instanceof Map ? (probes.get(model.id) ?? null) : null;
    const freeQuotaAvailable = freeQuota !== null && freeQuota.available === true;
    // usable = 这个模型现在能不能实际对话：接入点额度可用，或探针 200。
    const usable = freeQuotaAvailable || probe?.verdict === 'ok';
    rows.push({
      id: model.id,
      name: model.name,
      status: model.status,
      chat: model.chat,
      created: model.created,
      contextLength: model.contextLength,
      maxOutputTokens: model.maxOutputTokens,
      trial,
      hasFreeTrial: trial !== null && (trial.capacitySize ?? 0) > 0,
      endpoint: pickEndpointForView(endpoint),
      freeQuotaAvailable,
      usable,
      probe: probe === null ? null : { verdict: probe.verdict, code: probe.code ?? '', status: probe.status ?? 0, atMs: probe.atMs },
      modelType: trialMatch?.modelType || null,
    });
  }
  const online = rows.filter((r) => r.status === 'online');
  const counts = {
    total: rows.length,
    online: online.length,
    chatOnline: online.filter((r) => r.chat).length,
    otherOnline: online.filter((r) => !r.chat).length,
    freeTrialOnline: online.filter((r) => r.hasFreeTrial).length,
    freeQuotaAvailable: online.filter((r) => r.freeQuotaAvailable).length,
    probeOk: online.filter((r) => r.chat && r.probe?.verdict === 'ok').length,
    probeExhausted: online.filter((r) => r.chat && r.probe?.verdict === 'exhausted').length,
    usableChat: online.filter((r) => r.chat && r.usable).length,
  };
  return { models: rows, counts, cloudQueried, freeRule: TOKENHUB_FREE_RULE };
}

/**
 * 给 agent 工具用的筛选（纯函数）。
 * filter:
 *   - 'all'            全部在线模型
 *   - 'chat'           在线对话模型
 *   - 'free-trial'     在线且有免费体验规则的模型
 *   - 'free-available' 在线且当前账号免费额度仍有剩余（需要腾讯云数据）
 */
export function filterModels(rows, { filter = 'all', query = '', limit = 50 } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  const max = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));
  const matchFilter = (r) => {
    if (r.status !== 'online') return false;
    switch (filter) {
      case 'chat': return r.chat === true;
      case 'free-trial': return r.hasFreeTrial === true;
      case 'free-available': return r.freeQuotaAvailable === true;
      default: return true;
    }
  };
  const matched = rows.filter((r) => matchFilter(r) && (q === '' || r.id.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)));
  return { total: matched.length, models: matched.slice(0, max) };
}

/** 模型 id 的品牌词，hy 系与 hunyuan 系归并为一个品牌，供同品牌降级用。 */
export function brandOf(modelId) {
  const head = String(modelId ?? '').toLowerCase().split(/[-_.\s/]/u)[0] ?? '';
  if (head === 'hunyuan' || head === 'hy' || /^hy\d/u.test(head)) return 'hunyuan';
  return head;
}

/** 该行的免费额度余量比例（0–1），无账号数据时为 -1。 */
function quotaRatioOf(row) {
  const quota = row?.endpoint?.freeQuota;
  if (quota === null || quota === undefined || quota.total === null || quota.total === undefined || !(quota.total > 0)) return -1;
  return Math.max(0, Math.min(1, (quota.remaining ?? 0) / quota.total));
}

/**
 * 为额度耗尽的模型挑备选（failover 选型，纯函数）。
 *
 * 规则：
 *   - 候选必须是「在线 + 对话模型 + 不在排除表 + 不是当前模型」；
 *   - usable（接入点额度可用或探针 200）的行优先；全部不可用时退回全部在线对话模型；
 *   - same-brand 模式优先同品牌；同品牌池为空时回退到全域池（比中断强）；
 *   - 排序：usable 优先，账号余量比例高者优先，探针 200 次之，同分按 id 稳定排序。
 */
export function pickFailoverCandidate(rows, { fromId, mode = 'same-brand', exclude = [] } = {}) {
  const skip = new Set(Array.isArray(exclude) ? exclude : [exclude].filter(Boolean));
  const candidates = (rows ?? []).filter((r) => r.status === 'online'
    && r.chat === true
    && r.id !== fromId
    && !skip.has(r.id));
  if (candidates.length === 0) return null;
  const brand = brandOf(fromId);
  const sameBrand = (r) => brandOf(r.id) === brand;
  const usable = candidates.filter((r) => r.usable === true);
  const pools = [];
  if (usable.length > 0) {
    const sameBrandUsable = usable.filter(sameBrand);
    if (mode === 'same-brand' && sameBrandUsable.length > 0) pools.push(sameBrandUsable);
    pools.push(usable);
  }
  const sameBrandAll = candidates.filter(sameBrand);
  if (mode === 'same-brand' && sameBrandAll.length > 0) pools.push(sameBrandAll);
  pools.push(candidates);
  const pool = pools[0] ?? null;
  if (pool === null || pool.length === 0) return null;
  const score = (r) => (r.usable === true ? 1000 : 0)
    + (r.freeQuotaAvailable === true ? 500 : 0)
    + Math.max(0, quotaRatioOf(r)) * 100;
  return [...pool].sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id))[0];
}
