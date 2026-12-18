/**
 * TokenHub OpenAI 兼容接口的只读访问层。
 *
 * 只做两件事：带 Bearer 调 GET {baseURL}/models，把返回的模型条目归一化。
 * 这里不读凭据、不写配置、不打印请求头，方便单独测试。
 */

export const TOKENHUB_DEFAULT_BASE_URL = 'https://tokenhub.tencentmaas.com/v1';
export const TOKENHUB_MODELS_PATH = '/models';
export const TOKENHUB_FREE_RULE = Object.freeze({
  tokens: 1_000_000,
  validityDays: 365,
  note: '官方规则：语言模型与多模态理解模型各提供 100 万 Tokens 新人免费体验额度，有效期 1 年（自领取起算，以领取时控制台为准）。',
  sourceUrl: 'https://cloud.tencent.com/document/product/1823/130053',
});

function positiveInteger(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/**
 * 一个上游模型条目 → 插件内部形状。
 *
 * `chat` 是启发式判断：`/v1/models` 没有类型字段，但语言模型的条目一定同时带
 * `context_length` 与 `max_output_tokens`；图像、视频、语音、3D、向量模型不带
 * 这两个字段（或只带其中一个）。只有 `chat === true` 的模型会进入 DSH 的模型
 * 选择器和对话请求。
 */
export function normalizeModel(raw) {
  if (raw === null || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (id === '') return null;
  const contextLength = positiveInteger(raw.context_length);
  const maxOutputTokens = positiveInteger(raw.max_output_tokens);
  const created = typeof raw.created === 'number' && Number.isFinite(raw.created) ? raw.created : null;
  return {
    id,
    name: typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : id,
    status: typeof raw.status === 'string' && raw.status.trim() !== '' ? raw.status.trim().toLowerCase() : 'unknown',
    created,
    contextLength,
    maxOutputTokens,
    chat: contextLength !== null && maxOutputTokens !== null,
  };
}

export function normalizeModels(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const model = normalizeModel(raw);
    if (model === null || seen.has(model.id)) continue;
    seen.add(model.id);
    out.push(model);
  }
  return out;
}

export function summarizeCatalog(models) {
  const online = models.filter((m) => m.status === 'online');
  return {
    total: models.length,
    online: online.length,
    chatOnline: online.filter((m) => m.chat).length,
    otherOnline: online.filter((m) => !m.chat).length,
  };
}

function upstreamErrorMessage(json, text) {
  if (json !== null && typeof json === 'object') {
    const err = json.error;
    if (typeof err === 'string' && err.trim() !== '') return err.trim();
    if (err !== null && typeof err === 'object') {
      const message = typeof err.message === 'string' ? err.message.trim() : '';
      const code = typeof err.code === 'string' ? err.code.trim() : '';
      if (message !== '') return code !== '' && !message.includes(code) ? `${code}: ${message}` : message;
    }
    if (typeof json.message === 'string' && json.message.trim() !== '') return json.message.trim();
  }
  const snippet = typeof text === 'string' ? text.trim().slice(0, 200) : '';
  return snippet;
}

export function redactSecrets(text, secrets) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 6) continue;
    out = out.split(secret).join('***');
  }
  return out;
}

/**
 * 读取当前 API Key 可见的模型目录。
 *
 * @param {object} options
 * @param {string} [options.baseURL]
 * @param {string} options.apiKey
 * @param {typeof fetch} [options.fetchImpl]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{models: ReturnType<typeof normalizeModel>[], fetchedAt: number, baseURL: string}>}
 */
export async function fetchTokenHubModels({ baseURL = TOKENHUB_DEFAULT_BASE_URL, apiKey, fetchImpl = fetch, signal }) {
  const base = String(baseURL || TOKENHUB_DEFAULT_BASE_URL).replace(/\/+$/u, '');
  const key = String(apiKey ?? '').trim();
  if (key === '') throw new Error('缺少 TokenHub API Key');
  let response;
  try {
    response = await fetchImpl(`${base}${TOKENHUB_MODELS_PATH}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(redactSecrets(`无法连接 TokenHub（${base}${TOKENHUB_MODELS_PATH}）：${reason}`, [key]));
  }
  const text = await response.text();
  let json = null;
  try { json = text === '' ? null : JSON.parse(text); } catch { json = null; }
  if (!response.ok) {
    const detail = upstreamErrorMessage(json, text);
    throw new Error(redactSecrets(`TokenHub /models 返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`, [key]));
  }
  if (json === null || typeof json !== 'object' || !Array.isArray(json.data)) {
    throw new Error('TokenHub /models 返回格式不正确：缺少 data 数组');
  }
  const models = normalizeModels(json.data);
  return { models, fetchedAt: Date.now(), baseURL: base };
}
