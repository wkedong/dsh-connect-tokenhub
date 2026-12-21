/**
 * dsh-connect-tokenhub — 把腾讯云 TokenHub 接入 DeepSeek Harness。
 *
 * 组成：
 *   1. LLM 提供方 `tokenhub`：模型目录来自 TokenHub `/v1/models` 的在线对话模型，
 *      每次刷新后重建 PiAiAdapter 的 profile，并广播 `llm/models-updated`。
 *   2. 设置页 HTTP 路由（/plugins/dsh-connect-tokenhub/api/*）：保存/清除凭据、
 *      刷新模型目录、查询账号免费额度、发一条真实对话做连通性测试。
 *   3. Agent 工具 `tokenhub_list_models`：在会话里查询模型与免费额度。
 *
 * 凭据只存 DSH 凭据库（ctx.credentials），不写入插件配置，不出现在任何响应里。
 */
import { createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai';
import z from '@deepseek-ai/schemastery';
import { buildCatalogView, filterModels, pickFailoverCandidate } from './src/catalog.js';
import { failoverHintText, withQuotaFailover } from './src/failover.js';
import { probeModels, summarizeProbes } from './src/probe.js';
import {
  describeTencentError,
  fetchAllModelEndpoints,
  fetchAllTrialModels,
  TC_DEFAULT_REGION,
} from './src/tencent-cloud.js';
import {
  fetchTokenHubModels,
  redactSecrets,
  summarizeCatalog,
  TOKENHUB_DEFAULT_BASE_URL,
  TOKENHUB_FREE_RULE,
} from './src/tokenhub-api.js';

export const name = 'dsh-connect-tokenhub';
export const inject = ['llm', 'credentials'];

export const PROVIDER = 'tokenhub';
export const PROVIDER_NAME = '腾讯云 TokenHub';
export const CREDENTIAL_REFS = Object.freeze({
  apiKey: 'TOKENHUB_API_KEY',
  secretId: 'TOKENHUB_SECRET_ID',
  secretKey: 'TOKENHUB_SECRET_KEY',
  region: 'TOKENHUB_REGION',
});
export const ROUTE_PREFIX = '/plugins/dsh-connect-tokenhub/api';
const BODY_LIMIT = 32 * 1024;

/** pi-ai 的凭据生命周期与临时发现都不参与本路由：只用显式传入的 apiKey。 */
const INERT_AUTH = {
  credentials: {
    async read() {},
    async list() { return []; },
    async modify() { throw new Error('dsh-connect-tokenhub: the tokenhub route has no pi-ai credential lifecycle'); },
    async delete() {},
  },
  authContext: {
    async env() {},
    async fileExists() { return false; },
  },
};

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/** 兼容 volatile 与普通两种 Config 字段形态。 */
function unwrapConfig(value, fallback) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      const v = value.get();
      return v === undefined ? fallback : v;
    } catch {
      return fallback;
    }
  }
  return value === undefined ? fallback : value;
}

export const FAILOVER_MODES = Object.freeze(['off', 'same-brand', 'any-free']);

export const Config = z.object({
  autoFailover: z.union([z.const('off'), z.const('same-brand'), z.const('any-free')]).volatile()
    .default('same-brand')
    .description('免费额度耗尽时的自动降级：off = 直接报错；same-brand（默认）= 优先切换同品牌且账号免费额度仍有剩余的在线模型；any-free = 任意有额度的在线模型。仅在该条回复尚未输出任何内容时触发，切换会在回复开头注明。改动立即生效。'),
  sidebarPanel: z.boolean().volatile()
    .default(false)
    .description('在左侧栏面板列表显示 TokenHub 入口（一个导航行 + 一个全屏页面）。默认关闭：该行占用侧边栏的全局面板席位。'),
});

function normalizeSecret(input) {
  if (typeof input !== 'string') return '';
  // API Key / SecretId / SecretKey 都不应带空白；只修掉复制时常见的首尾空白。
  return input.trim();
}

class TokenHubAdapter extends PiAiAdapter {
  providerInfo(provider) {
    return { id: provider, name: PROVIDER_NAME };
  }

  /** 由 apply 注入 failover 钩子；未注入时行为与基类一致。 */
  setFailoverHooks(hooks) {
    this.failoverHooks = hooks;
  }

  stream(options) {
    const hooks = this.failoverHooks;
    if (hooks === undefined || hooks.mode() === 'off') return super.stream(options);
    return withQuotaFailover(
      (modelId) => super.stream({ ...options, model: modelId }),
      {
        initialModel: options.model,
        pick: hooks.pick,
        hint: (toId) => failoverHintText(options.model, toId),
        maxFailovers: 1,
        onSwitch: hooks.onSwitch,
      },
    );
  }
}

function toPiModel(model, baseUrl) {
  return {
    id: model.id,
    name: model.name,
    api: 'openai-completions',
    provider: PROVIDER,
    baseUrl,
    // `/v1/models` 不声明模态；按最保守的纯文本声明，避免把图片发给不支持的模型。
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: model.contextLength,
    maxTokens: model.maxOutputTokens,
    reasoning: false,
  };
}

function buildPiProvider(chatModels, baseUrl) {
  const built = createProvider({
    id: PROVIDER,
    name: PROVIDER_NAME,
    auth: {
      apiKey: {
        name: 'TokenHub API key',
        async resolve({ credential }) {
          const apiKey = credential?.key;
          return typeof apiKey === 'string' && apiKey !== '' ? { auth: { apiKey }, source: 'TokenHub' } : undefined;
        },
      },
    },
    models: chatModels.map((m) => toPiModel(m, baseUrl)),
    api: openAICompletionsApi(),
  });
  return { ...built, getModels: () => built.getModels?.() ?? built.models ?? [] };
}

/**
 * PiAiAdapter 需要一份「已解析」的 profile。这里不走 resolveProfiles（它未从包入口导出），
 * 按 DSH 0.3.0-rc.3 的 ResolvedPiAiProviderProfile 形状手工装配；同时保留 0.2.x 的
 * requestImageMaxBytes 拼写以兼容旧宿主。
 */
function buildProfile(chatModels, baseUrl) {
  return {
    provider: PROVIDER,
    displayName: PROVIDER_NAME,
    streamIdleTimeoutMs: 300_000,
    maxRequestImages: 1_000_000,
    imageOffloadCountQuantum: 1_000_000,
    maxRequestImageBytes: 20_971_520,
    requestImagePixelBudget: 4_194_304,
    requestImageBudgetCount: 14,
    requestImageMaxBytes: 1_048_576,
    maxImageBytes: 1_048_576,
    retryPolicy: resolveRetryPolicy(undefined, 'dsh-connect-tokenhub retryPolicy'),
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    piProvider: buildPiProvider(chatModels, baseUrl),
  };
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readJsonBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        fail(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('请求体必须是 JSON 对象'), { statusCode: 400 }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', fail);
  });
}

function hostnameOf(hostHeader) {
  try {
    return new URL(`http://${hostHeader}`).hostname.replace(/^\[|\]$/gu, '').toLowerCase();
  } catch {
    return '';
  }
}

function isLoopbackHostname(hostname) {
  return hostname === 'localhost' || hostname === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(hostname);
}

function bareLocalAddress(localAddress) {
  return String(localAddress ?? '').replace(/^::ffff:/iu, '').replace(/^\[|\]$/gu, '').toLowerCase();
}

/** Host 必须是回环名或本连接落到的那块本机地址；带 Origin 时还要求 Origin 同样是本机。 */
function isTrustedRequest(req) {
  const host = req.headers.host;
  if (typeof host !== 'string' || host.trim() === '') return false;
  const hostname = hostnameOf(host);
  if (hostname === '') return false;
  const local = bareLocalAddress(req.socket?.localAddress);
  const localOk = isLoopbackHostname(hostname) || (local !== '' && hostname === local);
  if (!localOk) return false;
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.trim() !== '') {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      const originHost = parsed.hostname.replace(/^\[|\]$/gu, '').toLowerCase();
      if (!(isLoopbackHostname(originHost) || (local !== '' && originHost === local))) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function buildToolText(value) {
  if (!value?.ok) return `TokenHub 查询失败：${value?.error ?? '未知错误'}`;
  const lines = [
    `TokenHub 在线模型 ${value.counts?.online ?? 0} 个（对话 ${value.counts?.chatOnline ?? 0}，其他 ${value.counts?.otherOnline ?? 0}）；有免费体验 ${value.counts?.freeTrialOnline ?? 0} 个；当前账号免费额度可用 ${value.counts?.freeQuotaAvailable ?? 0} 个。`,
    `本次列出 ${value.models.length}/${value.total} 条：`,
  ];
  for (const m of value.models) {
    const trial = m.trial === null
      ? '免费体验：无'
      : `免费体验：${m.trial.capacitySize ?? '?'} ${m.trial.unit ?? ''}${m.trial.validityDays ? ` / ${m.trial.validityDays} 天` : ''}${m.trial.source === 'official-rule' ? '（官方通用规则，未绑定账号）' : ''}`;
    const quota = m.endpoint?.freeQuota
      ? `账号免费额度：剩余 ${m.endpoint.freeQuota.remaining ?? '?'} / 总量 ${m.endpoint.freeQuota.total ?? '?'}，到期 ${m.endpoint.freeQuota.expireTime ?? '未知'}${m.endpoint.freeQuota.available ? '' : '（不可用）'}`
      : '账号免费额度：未查询到';
    lines.push(`- ${m.name}（${m.id}）｜${m.chat ? '对话模型' : '非对话模型'}｜上下文 ${m.contextLength ?? '-'}，最大输出 ${m.maxOutputTokens ?? '-'}｜${trial}｜${quota}`);
  }
  if (value.total > value.models.length) lines.push(`还有 ${value.total - value.models.length} 条未列出，可加 query/limit 或缩小 filter。`);
  lines.push(value.cloud?.ready
    ? '账号额度来自腾讯云 DescribeModelEndpointList；未领取或未开通的模型查不到额度属于正常情况。'
    : '尚未配置腾讯云 SecretId/SecretKey：免费体验信息来自官方通用规则，不代表当前账号剩余额度。');
  if (value.note) lines.push(value.note);
  return lines.join('\n');
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx, config) {
  const lifecycle = new AbortController();
  ctx.effect(() => () => lifecycle.abort());

  const state = {
    catalog: { models: [], fetchedAt: null, error: null, baseURL: TOKENHUB_DEFAULT_BASE_URL },
    cloud: {
      trials: [],
      endpoints: [],
      trialsFetchedAt: null,
      endpointsFetchedAt: null,
      trialsError: null,
      endpointsError: null,
      region: TC_DEFAULT_REGION,
    },
    lastFailover: null,
  };
  /** 实测探针结果：modelId → {verdict, code, status, atMs}。 */
  const probeState = { atMs: null, results: new Map(), running: false };
  let inflightProbe = null;
  const currentFailoverMode = () => {
    const mode = unwrapConfig(config?.autoFailover, 'same-brand');
    return FAILOVER_MODES.includes(mode) ? mode : 'same-brand';
  };
  let profiles = new Map([[PROVIDER, buildProfile([], state.catalog.baseURL)]]);
  let publishedKey = '';
  let inflightCatalog = null;
  let inflightQuota = null;

  async function resolveCredential(ref) {
    try {
      const hit = await ctx.credentials.resolve(ref);
      return typeof hit?.value === 'string' ? hit.value : '';
    } catch {
      return '';
    }
  }

  async function describeCredential(ref) {
    try {
      const info = await ctx.credentials.describe(ref);
      return {
        configured: info?.configured === true,
        source: typeof info?.source === 'string' ? info.source : null,
        writable: typeof info?.writable === 'boolean' ? info.writable : null,
      };
    } catch (error) {
      return { configured: false, source: null, writable: null, error: errorText(error) };
    }
  }

  function publishCatalog() {
    const onlineChat = state.catalog.models.filter((m) => m.status === 'online' && m.chat === true);
    const key = `${state.catalog.baseURL}\n${onlineChat.map((m) => m.id).join('\n')}`;
    if (key === publishedKey) return;
    publishedKey = key;
    profiles = new Map([[PROVIDER, buildProfile(onlineChat, state.catalog.baseURL)]]);
    try {
      ctx.emit('llm/models-updated', PROVIDER);
    } catch (error) {
      ctx.logger?.warn?.(`dsh-connect-tokenhub: emit llm/models-updated failed: ${errorText(error)}`);
    }
  }

  async function refreshCatalog() {
    if (inflightCatalog !== null) return inflightCatalog;
    inflightCatalog = (async () => {
      const key = normalizeSecret(await resolveCredential(CREDENTIAL_REFS.apiKey));
      if (key === '') {
        state.catalog = { models: [], fetchedAt: null, error: null, baseURL: TOKENHUB_DEFAULT_BASE_URL };
        publishCatalog();
        return;
      }
      try {
        const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(20_000)]);
        const result = await fetchTokenHubModels({ apiKey: key, baseURL: TOKENHUB_DEFAULT_BASE_URL, signal });
        if (lifecycle.signal.aborted) return;
        state.catalog = { models: result.models, fetchedAt: result.fetchedAt, error: null, baseURL: result.baseURL };
      } catch (error) {
        if (lifecycle.signal.aborted) return;
        state.catalog = { ...state.catalog, error: redactSecrets(errorText(error), [key]) };
      }
      publishCatalog();
    })().finally(() => { inflightCatalog = null; });
    return inflightCatalog;
  }

  async function refreshQuota() {
    if (inflightQuota !== null) return inflightQuota;
    inflightQuota = (async () => {
      const secretId = normalizeSecret(await resolveCredential(CREDENTIAL_REFS.secretId));
      const secretKey = normalizeSecret(await resolveCredential(CREDENTIAL_REFS.secretKey));
      const region = normalizeSecret(await resolveCredential(CREDENTIAL_REFS.region)) || TC_DEFAULT_REGION;
      state.cloud.region = region;
      if (secretId === '' || secretKey === '') {
        state.cloud.trialsError = '未配置腾讯云 SecretId 或 SecretKey';
        state.cloud.endpointsError = null;
        return;
      }
      const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(60_000)]);
      const base = { secretId, secretKey, region, signal };
      const secrets = [secretId, secretKey];
      try {
        const trials = await fetchAllTrialModels(base);
        if (lifecycle.signal.aborted) return;
        state.cloud.trials = trials;
        state.cloud.trialsFetchedAt = Date.now();
        state.cloud.trialsError = null;
      } catch (error) {
        if (lifecycle.signal.aborted) return;
        state.cloud.trialsError = redactSecrets(describeTencentError(error), secrets);
      }
      try {
        const endpoints = await fetchAllModelEndpoints(base);
        if (lifecycle.signal.aborted) return;
        state.cloud.endpoints = endpoints;
        state.cloud.endpointsFetchedAt = Date.now();
        state.cloud.endpointsError = null;
      } catch (error) {
        if (lifecycle.signal.aborted) return;
        state.cloud.endpointsError = redactSecrets(describeTencentError(error), secrets);
      }
    })().finally(() => { inflightQuota = null; });
    return inflightQuota;
  }

  function clearCloudData() {
    state.cloud.trials = [];
    state.cloud.endpoints = [];
    state.cloud.trialsFetchedAt = null;
    state.cloud.endpointsFetchedAt = null;
    state.cloud.trialsError = null;
    state.cloud.endpointsError = null;
  }

  function currentView() {
    const cloudQueried = state.cloud.trialsFetchedAt !== null || state.cloud.endpointsFetchedAt !== null;
    return buildCatalogView({
      models: state.catalog.models,
      trials: state.cloud.trials,
      endpoints: state.cloud.endpoints,
      probes: probeState.results.size > 0 ? probeState.results : null,
      cloudQueried,
    });
  }

  async function runProbe() {
    if (inflightProbe !== null) return inflightProbe;
    const key = normalizeSecret(await resolveCredential(CREDENTIAL_REFS.apiKey));
    if (key === '') return null;
    const ids = state.catalog.models
      .filter((m) => m.status === 'online' && m.chat === true)
      .map((m) => m.id);
    if (ids.length === 0) return null;
    probeState.running = true;
    inflightProbe = probeModels({
      apiKey: key,
      baseURL: state.catalog.baseURL,
      modelIds: ids,
      signal: lifecycle.signal,
    }).then((results) => {
      if (lifecycle.signal.aborted) return null;
      for (const [id, result] of results) probeState.results.set(id, result);
      // 目录里已消失的模型顺带清掉，避免陈旧行。
      const alive = new Set(ids);
      for (const id of [...probeState.results.keys()]) {
        if (!alive.has(id)) probeState.results.delete(id);
      }
      probeState.atMs = Date.now();
      return null;
    }).catch((error) => {
      ctx.logger?.warn?.(`dsh-connect-tokenhub: probe failed: ${errorText(error)}`);
      return null;
    }).finally(() => {
      probeState.running = false;
      inflightProbe = null;
    });
    return inflightProbe;
  }

  async function buildStatus() {
    const [apiKey, secretId, secretKey, regionRaw] = await Promise.all([
      describeCredential(CREDENTIAL_REFS.apiKey),
      describeCredential(CREDENTIAL_REFS.secretId),
      describeCredential(CREDENTIAL_REFS.secretKey),
      resolveCredential(CREDENTIAL_REFS.region),
    ]);
    const view = currentView();
    let runtime = { registered: false, advertisedModels: 0 };
    try {
      const providers = ctx.llm.listProviders().filter((p) => p.id === PROVIDER);
      if (providers.length > 0) {
        const advertised = await ctx.llm.listModels(PROVIDER);
        runtime = { registered: true, advertisedModels: advertised.length };
      }
    } catch (error) {
      runtime = { registered: false, advertisedModels: 0, error: errorText(error) };
    }
    const region = normalizeSecret(regionRaw) || TC_DEFAULT_REGION;
    return {
      ok: true,
      provider: { id: PROVIDER, name: PROVIDER_NAME },
      baseURL: state.catalog.baseURL,
      apiKey,
      cloud: {
        secretId,
        secretKey,
        region,
        ready: secretId.configured && secretKey.configured,
        trialsFetchedAt: state.cloud.trialsFetchedAt,
        endpointsFetchedAt: state.cloud.endpointsFetchedAt,
        trialsError: state.cloud.trialsError,
        endpointsError: state.cloud.endpointsError,
      },
      catalog: {
        fetchedAt: state.catalog.fetchedAt,
        error: state.catalog.error,
        upstream: summarizeCatalog(state.catalog.models),
      },
      models: view.models,
      counts: view.counts,
      cloudQueried: view.cloudQueried,
      freeRule: TOKENHUB_FREE_RULE,
      runtime,
      failover: {
        mode: currentFailoverMode(),
        lastSwitch: state.lastFailover,
      },
      sidebarPanelEnabled: unwrapConfig(config?.sidebarPanel, false) === true,
      probe: {
        atMs: probeState.atMs,
        running: probeState.running,
        summary: summarizeProbes(probeState.results),
      },
    };
  }

  function resolveApiKeyForPi() {
    return (async () => {
      const key = normalizeSecret(await resolveCredential(CREDENTIAL_REFS.apiKey));
      if (key === '') {
        throw new LlmError('尚未配置 TokenHub API Key，请在 DSH 的 设置 → TokenHub 中填写。', 'MISSING_CREDENTIAL');
      }
      return key;
    })();
  }

  const adapter = new TokenHubAdapter({
    profiles: () => profiles,
    auth: INERT_AUTH,
    resolveApiKey: resolveApiKeyForPi,
  });
  adapter.setFailoverHooks({
    mode: currentFailoverMode,
    pick: (fromId, exclude) => pickFailoverCandidate(currentView().models, {
      fromId,
      mode: currentFailoverMode(),
      exclude,
    }),
    onSwitch: (fromId, toId) => {
      state.lastFailover = { from: fromId, to: toId, atMs: Date.now() };
      ctx.logger?.warn?.(`dsh-connect-tokenhub: free quota exhausted on "${fromId}", failed over to "${toId}"`);
      void refreshQuota().catch(() => {});
    },
  });
  const releaseAdapter = ctx.llm.registerAdapter([PROVIDER], adapter);
  ctx.effect(() => () => {
    try { releaseAdapter?.(); } catch { /* 已释放 */ }
  });

  // ---- HTTP 路由：供设置页读取状态、保存凭据、刷新目录、查额度、测试对话 ----
  ctx.inject(['webServer'], (webCtx) => {
    const route = (method, subpath, run) => {
      const entry = {
        kind: 'exact',
        path: `${ROUTE_PREFIX}${subpath}`,
        method,
        // 与 dsh-connect-workbuddy 相同的口径：匿名路由 + 本机同源闸，浏览器带不带 DSH 会话凭据都能用。
        auth: 'anonymous',
        handler: async (req, res) => {
          if (req.method !== method) return sendJson(res, 405, { ok: false, error: 'method not allowed' });
          if (!isTrustedRequest(req)) return sendJson(res, 403, { ok: false, error: '仅允许本机同源请求' });
          try {
            await run(req, res);
          } catch (error) {
            if (!res.headersSent) sendJson(res, Number.isInteger(error?.statusCode) ? error.statusCode : 500, { ok: false, error: errorText(error) });
            else try { res.end(); } catch { /* socket 已关闭 */ }
          }
        },
      };
      webCtx.effect(() => webCtx.webServer.register(entry));
    };

    route('GET', '/status', async (_req, res) => {
      sendJson(res, 200, await buildStatus());
    });

    route('POST', '/config', async (req, res) => {
      const body = await readJsonBody(req);
      if (body.autoFailover !== undefined && !FAILOVER_MODES.includes(body.autoFailover)) {
        return sendJson(res, 400, { ok: false, error: `autoFailover 取值必须是 ${FAILOVER_MODES.join(' / ')}` });
      }
      if (body.sidebarPanel !== undefined && typeof body.sidebarPanel !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'sidebarPanel 必须是布尔值' });
      }
      if (body.autoFailover === undefined && body.sidebarPanel === undefined) {
        return sendJson(res, 400, { ok: false, error: '没有要保存的字段' });
      }
      const entry = ctx.fiber?.entry;
      const editor = ctx.get('configEditor');
      if (entry === undefined || editor === undefined) {
        return sendJson(res, 500, { ok: false, error: '当前部署无法保存插件配置（缺少 configEditor）' });
      }
      await editor.edit(entry, (current) => {
        const next = { ...current };
        if (body.autoFailover !== undefined) next.autoFailover = body.autoFailover;
        if (body.sidebarPanel !== undefined) next.sidebarPanel = body.sidebarPanel;
        return next;
      });
      sendJson(res, 200, await buildStatus());
    });

    route('POST', '/key', async (req, res) => {
      const body = await readJsonBody(req);
      const apiKey = normalizeSecret(body.apiKey);
      if (apiKey === '' || /\s/u.test(apiKey) || apiKey.length < 8) {
        return sendJson(res, 400, { ok: false, error: 'API Key 不能为空、不能包含空白字符，且长度至少 8 个字符' });
      }
      await ctx.credentials.set(CREDENTIAL_REFS.apiKey, apiKey);
      await refreshCatalog();
      sendJson(res, 200, await buildStatus());
    });

    route('POST', '/key/delete', async (_req, res) => {
      await ctx.credentials.unset(CREDENTIAL_REFS.apiKey);
      await refreshCatalog();
      sendJson(res, 200, await buildStatus());
    });

    route('POST', '/refresh', async (_req, res) => {
      await refreshCatalog();
      sendJson(res, 200, await buildStatus());
    });

    route('POST', '/cloud', async (req, res) => {
      const body = await readJsonBody(req);
      const secretId = normalizeSecret(body.secretId);
      const secretKey = normalizeSecret(body.secretKey);
      const region = normalizeSecret(body.region);
      if (secretId !== '' && (/\s/u.test(secretId) || secretId.length < 8)) {
        return sendJson(res, 400, { ok: false, error: 'SecretId 格式不正确' });
      }
      if (secretKey !== '' && (/\s/u.test(secretKey) || secretKey.length < 8)) {
        return sendJson(res, 400, { ok: false, error: 'SecretKey 格式不正确' });
      }
      if (region !== '' && !/^[a-z0-9-]{3,32}$/iu.test(region)) {
        return sendJson(res, 400, { ok: false, error: 'Region 格式不正确（示例：ap-guangzhou）' });
      }
      const credentialChanged = secretId !== '' || secretKey !== '';
      if (secretId !== '') await ctx.credentials.set(CREDENTIAL_REFS.secretId, secretId);
      if (secretKey !== '') await ctx.credentials.set(CREDENTIAL_REFS.secretKey, secretKey);
      if (region !== '') await ctx.credentials.set(CREDENTIAL_REFS.region, region.toLowerCase());
      if (credentialChanged) clearCloudData();
      const sid = normalizeSecret(await resolveCredential(CREDENTIAL_REFS.secretId));
      const skey = normalizeSecret(await resolveCredential(CREDENTIAL_REFS.secretKey));
      if (sid !== '' && skey !== '') await refreshQuota();
      sendJson(res, 200, await buildStatus());
    });

    route('POST', '/cloud/delete', async (_req, res) => {
      await ctx.credentials.unset(CREDENTIAL_REFS.secretId);
      await ctx.credentials.unset(CREDENTIAL_REFS.secretKey);
      await ctx.credentials.unset(CREDENTIAL_REFS.region);
      clearCloudData();
      state.cloud.region = TC_DEFAULT_REGION;
      sendJson(res, 200, await buildStatus());
    });

    route('POST', '/quota/refresh', async (_req, res) => {
      await refreshQuota();
      sendJson(res, 200, await buildStatus());
    });

    route('POST', '/probe', async (_req, res) => {
      if (probeState.running) {
        await inflightProbe;
      } else {
        await runProbe();
      }
      sendJson(res, 200, await buildStatus());
    });

    route('POST', '/test', async (req, res) => {
      const body = await readJsonBody(req);
      const modelId = typeof body.model === 'string' ? body.model.trim() : '';
      const target = state.catalog.models.find((m) => m.id === modelId && m.status === 'online' && m.chat === true);
      if (target === undefined) {
        return sendJson(res, 400, { ok: false, error: '请选择一个当前在线的 TokenHub 对话模型' });
      }
      const started = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45_000);
      try {
        let reply = '';
        let failure = null;
        let usage = null;
        const signal = AbortSignal.any([lifecycle.signal, controller.signal]);
        for await (const chunk of ctx.llm.stream({
          provider: PROVIDER,
          model: modelId,
          messages: [{ role: 'user', content: [{ type: 'text', text: '请只回复两个字母：OK' }] }],
          maxTokens: 64,
          signal,
        })) {
          if (chunk.type === 'text-delta') reply += chunk.text;
          else if (chunk.type === 'usage') usage = chunk.usage;
          else if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) failure = chunk.reason.failure;
        }
        const elapsedMs = Date.now() - started;
        if (failure !== null) {
          const key = normalizeSecret(await resolveCredential(CREDENTIAL_REFS.apiKey));
          sendJson(res, 200, { ok: false, error: redactSecrets(`${failure.code ?? 'ERROR'}: ${failure.message ?? ''}`.trim(), [key]), elapsedMs });
          return;
        }
        sendJson(res, 200, { ok: true, reply: reply.trim(), elapsedMs, usage });
      } catch (error) {
        sendJson(res, 200, { ok: false, error: errorText(error), elapsedMs: Date.now() - started });
      } finally {
        clearTimeout(timer);
      }
    });
  });

  // ---- Agent 工具 ----
  ctx.inject(['tools'], (toolCtx) => {
    try {
      const dispose = toolCtx.tools.register({
        name: 'tokenhub_list_models',
        description: '查询腾讯云 TokenHub 当前可用的模型、免费体验模型与当前账号的免费额度余量。模型目录来自 /v1/models；账号额度来自可选的腾讯云 SecretId/SecretKey，需要在 DSH 设置 → TokenHub 中配置。',
        timeoutMs: 90_000,
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            filter: {
              type: 'string',
              enum: ['all', 'chat', 'free-trial', 'free-available'],
              description: '筛选：all=全部在线模型（默认）；chat=在线对话模型；free-trial=有免费体验的模型；free-available=当前账号免费额度仍有剩余的模型（需腾讯云凭证）。',
            },
            query: { type: 'string', description: '按模型名称或模型 ID 过滤，不区分大小写。' },
            limit: { type: 'number', description: '返回数量上限，默认 30，最大 200。' },
            refresh: { type: 'boolean', description: '为 true 时先重新读取 /v1/models；已配置腾讯云凭证时也重新查询额度。' },
          },
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render(_args, value) {
            return [{ type: 'text', text: buildToolText(value) }];
          },
        },
        async execute(args) {
          const a = args !== null && typeof args === 'object' ? args : {};
          if (a.refresh === true) {
            await refreshCatalog();
            const sid = normalizeSecret(await resolveCredential(CREDENTIAL_REFS.secretId));
            const skey = normalizeSecret(await resolveCredential(CREDENTIAL_REFS.secretKey));
            if (sid !== '' && skey !== '') await refreshQuota();
          }
          const status = await buildStatus();
          if (!status.apiKey.configured) {
            return { ok: false, error: '尚未配置 TokenHub API Key，请在 DSH 的 设置 → TokenHub 中保存 API Key。' };
          }
          if (status.catalog.error && status.models.length === 0) {
            return { ok: false, error: status.catalog.error };
          }
          const filter = ['all', 'chat', 'free-trial', 'free-available'].includes(a.filter) ? a.filter : 'all';
          const picked = filterModels(status.models, { filter, query: a.query ?? '', limit: a.limit ?? 30 });
          const notes = [];
          if (filter === 'free-available' && !status.cloud.ready) notes.push('尚未配置腾讯云 SecretId/SecretKey，无法读取账号的免费额度余量。');
          if (status.cloud.trialsError) notes.push(`平台免费体验查询失败：${status.cloud.trialsError}`);
          if (status.cloud.endpointsError) notes.push(`账号免费额度查询失败：${status.cloud.endpointsError}`);
          return {
            ok: true,
            fetchedAt: status.catalog.fetchedAt,
            counts: status.counts,
            total: picked.total,
            models: picked.models,
            cloud: { ready: status.cloud.ready, trialsError: status.cloud.trialsError, endpointsError: status.cloud.endpointsError },
            note: notes.join(' '),
          };
        },
      });
      if (typeof dispose === 'function') toolCtx.effect(() => dispose);
    } catch (error) {
      ctx.logger?.warn?.(`dsh-connect-tokenhub: tool registration failed: ${errorText(error)}`);
    }
  });

  // 启动时若已有 API Key 就先拉一次目录（凭据库是持久化的）；
  // 配了腾讯云凭据时一并恢复额度数据——插件重启会清空内存态，不拉的话设置页全空。
  void (async () => {
    await refreshCatalog();
    const sid = normalizeSecret(await resolveCredential(CREDENTIAL_REFS.secretId));
    const skey = normalizeSecret(await resolveCredential(CREDENTIAL_REFS.secretKey));
    if (sid !== '' && skey !== '') await refreshQuota().catch(() => {});
  })();
}
