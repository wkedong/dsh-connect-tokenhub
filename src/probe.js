/**
 * 逐模型免费额度实测探针。
 *
 * 背景（2026-12 实测）：走 API 自动领取免费体验包的账号，
 *   - DescribeModelEndpointList 全部 VIRTUAL 且 FreeTrialClaimed 恒为 false；
 *   - 没有任何接口暴露剩余 token 数（/v1/usage、billing 端点均 404）。
 * 唯一可靠的逐模型状态是最小对话请求本身的返回：
 *   - 200            → 免费额度可用（或自动领取成功）；
 *   - 402 + 401008   → 免费额度已耗尽且未开启后付费；
 *   - 402 + 401007   → 服务未开通（无免费包且未开后付费）；
 *   - 其他           → 其他错误，原样保留。
 * 每次探测消耗该模型约 14 tokens（1M 免费额度的 0.0014%），调用方负责提示与节流。
 */

export const PROBE_CONCURRENCY = 6;
export const PROBE_TIMEOUT_MS = 30_000;

/** 单个模型的最小探测请求。返回 {status, code}；网络错误返回 {status: 0, code: ''}。 */
export async function probeModel({ baseURL = 'https://tokenhub.tencentmaas.com/v1', apiKey, modelId, fetchImpl = fetch, signal, timeoutMs = PROBE_TIMEOUT_MS }) {
  const key = String(apiKey ?? '');
  if (key === '' || typeof modelId !== 'string' || modelId === '') {
    return { modelId, status: 0, code: '', verdict: 'error', message: '缺少 API Key 或模型 ID', atMs: Date.now() };
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const merged = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
  try {
    const response = await fetchImpl(`${String(baseURL).replace(/\/+$/u, '')}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false }),
      signal: merged,
    });
    const text = await response.text();
    let code = '';
    let message = '';
    try {
      const json = JSON.parse(text);
      code = typeof json?.error?.code === 'string' ? json.error.code : '';
      message = typeof json?.error?.message === 'string' ? json.error.message.slice(0, 200) : '';
    } catch { /* 非 JSON 响应按状态码分类 */ }
    return { modelId, status: response.status, code, verdict: verdictOf(response.status, code), message, atMs: Date.now() };
  } catch (error) {
    return { modelId, status: 0, code: '', verdict: 'error', message: error instanceof Error ? error.message : String(error), atMs: Date.now() };
  }
}

export function verdictOf(httpStatus, code) {
  if (httpStatus === 200) return 'ok';
  if (httpStatus === 402) return code === '401008' ? 'exhausted' : code === '401007' ? 'not-enabled' : 'error';
  return 'error';
}

/** 并发跑一批模型探测；永不 reject，单个失败按 error 记录。 */
export async function probeModels({ baseURL, apiKey, modelIds, fetchImpl = fetch, signal, concurrency = PROBE_CONCURRENCY, onProgress } = {}) {
  const ids = (Array.isArray(modelIds) ? modelIds : []).filter((id) => typeof id === 'string' && id !== '');
  const results = new Map();
  let index = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, ids.length)) }, async () => {
    while (index < ids.length) {
      if (signal?.aborted) return;
      const current = ids[index];
      index += 1;
      const result = await probeModel({ baseURL, apiKey, modelId: current, fetchImpl, signal });
      results.set(current, result);
      onProgress?.(results.size, ids.length);
    }
  });
  await Promise.all(workers);
  return results;
}

export function summarizeProbes(results) {
  const summary = { total: 0, ok: 0, exhausted: 0, 'not-enabled': 0, error: 0 };
  for (const entry of (results instanceof Map ? [...results.values()] : Object.values(results ?? {}))) {
    summary.total += 1;
    summary[entry.verdict] = (summary[entry.verdict] ?? 0) + 1;
  }
  return summary;
}
