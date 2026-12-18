/**
 * 腾讯云 API 3.0（TC3-HMAC-SHA256）的最小只读客户端。
 *
 * 只支持本插件需要的两个只读 Action：
 *   - DescribeModelList：平台模型清单，含 FreeTrialInfo（免费体验的额度与有效期）。
 *   - DescribeModelEndpointList：当前账号的模型接入点清单，ChargeDetail 里有实际免费额度用量。
 *
 * 请求体固定为 JSON、POST /、只签 content-type 与 host 两个头，与腾讯云官方
 * tencentcloud-sdk-nodejs-common 的 sign3 实现保持一致。SecretKey 只参与本地
 * HMAC 计算，不会出现在请求头、请求体或错误信息里。
 */
import { createHash, createHmac } from 'node:crypto';

export const TC_HOST = 'tokenhub.tencentcloudapi.com';
export const TC_SERVICE = 'tokenhub';
export const TC_VERSION = '2026-03-22';
export const TC_DEFAULT_REGION = 'ap-guangzhou';
export const TC_DEFAULT_TIMEOUT_MS = 30_000;

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hmacSha256(key, value, encoding) {
  return createHmac('sha256', key).update(value, 'utf8').digest(encoding);
}

/**
 * 生成 TC3 请求头（含 Authorization）。
 *
 * @param {object} options
 * @param {string} options.action X-TC-Action，例如 DescribeModelList
 * @param {Record<string, unknown>} [options.payload] 请求体对象
 * @param {string} options.secretId
 * @param {string} options.secretKey
 * @param {string} [options.region]
 * @param {number} [options.timestamp] 秒级 UTC 时间戳，测试时可固定
 * @param {string} [options.token] 临时凭据的 X-TC-Token，可省略
 * @returns {{headers: Record<string, string>, body: string, timestamp: number}}
 */
export function buildTc3Request({ action, payload = {}, secretId, secretKey, region = TC_DEFAULT_REGION, timestamp, token }) {
  const sid = String(secretId ?? '').trim();
  const skey = String(secretKey ?? '').trim();
  if (sid === '' || skey === '') throw new Error('缺少腾讯云 SecretId 或 SecretKey');
  if (typeof action !== 'string' || action === '') throw new Error('缺少腾讯云 API Action');
  const ts = Number.isFinite(timestamp) ? Math.floor(timestamp) : Math.floor(Date.now() / 1000);
  const body = JSON.stringify(payload ?? {});
  const date = new Date(ts * 1000).toISOString().slice(0, 10);

  // 与官方 SDK sign3 相同的规范请求：content-type 与 host 两行，后面跟一个空行再接 signedHeaders。
  const canonicalHeaders = `content-type:application/json\nhost:${TC_HOST}\n`;
  const signedHeaders = 'content-type;host';
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, sha256Hex(body)].join('\n');
  const scope = `${date}/${TC_SERVICE}/tc3_request`;
  const stringToSign = ['TC3-HMAC-SHA256', String(ts), scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmacSha256(`TC3${skey}`, date);
  const kService = hmacSha256(kDate, TC_SERVICE);
  const kSigning = hmacSha256(kService, 'tc3_request');
  const signature = hmacSha256(kSigning, stringToSign, 'hex');
  const authorization = `TC3-HMAC-SHA256 Credential=${sid}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const headers = {
    Authorization: authorization,
    'Content-Type': 'application/json',
    Host: TC_HOST,
    'X-TC-Action': action,
    'X-TC-Timestamp': String(ts),
    'X-TC-Version': TC_VERSION,
  };
  const r = String(region ?? '').trim();
  if (r !== '') headers['X-TC-Region'] = r;
  const t = String(token ?? '').trim();
  if (t !== '') headers['X-TC-Token'] = t;
  return { headers, body, timestamp: ts };
}

export class TencentCloudApiError extends Error {
  constructor(message, { code = '', requestId = '', status = 0 } = {}) {
    super(message);
    this.name = 'TencentCloudApiError';
    this.code = code;
    this.requestId = requestId;
    this.status = status;
  }
}

function messageOf(json, fallback) {
  const err = json?.Response?.Error;
  if (err !== null && typeof err === 'object') {
    const code = typeof err.Code === 'string' ? err.Code.trim() : '';
    const message = typeof err.Message === 'string' ? err.Message.trim() : '';
    if (code !== '' || message !== '') return { code, message: message || fallback };
  }
  return { code: '', message: fallback };
}

/**
 * 调用一个只读的 TokenHub 腾讯云 API Action，返回 Response 对象。
 * 失败时抛 TencentCloudApiError（带 Code / RequestId 供界面显示）。
 */
export async function callTencentApi({
  action,
  payload = {},
  region = TC_DEFAULT_REGION,
  secretId,
  secretKey,
  token,
  fetchImpl = fetch,
  signal,
  timestamp,
  timeoutMs = TC_DEFAULT_TIMEOUT_MS,
}) {
  const built = buildTc3Request({ action, payload, secretId, secretKey, region, timestamp, token });
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const mergedSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
  let response;
  try {
    response = await fetchImpl(`https://${TC_HOST}/`, {
      method: 'POST',
      headers: built.headers,
      body: built.body,
      signal: mergedSignal,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new TencentCloudApiError(`无法连接腾讯云 API（${action}）：${reason}`, { code: 'NetworkError' });
  }
  const text = await response.text();
  let json = null;
  try { json = text === '' ? null : JSON.parse(text); } catch { json = null; }
  const responseBody = json?.Response;
  if (responseBody === null || typeof responseBody !== 'object') {
    throw new TencentCloudApiError(`腾讯云 API（${action}）返回了无法解析的响应（HTTP ${response.status}）`, { status: response.status });
  }
  const requestId = typeof responseBody.RequestId === 'string' ? responseBody.RequestId : '';
  if (responseBody.Error !== undefined || !response.ok) {
    const { code, message } = messageOf(json, `HTTP ${response.status}`);
    throw new TencentCloudApiError(`腾讯云 API（${action}）失败：${code ? `${code} ` : ''}${message}`, { code, requestId, status: response.status });
  }
  return responseBody;
}

function positiveLimit(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/** 解析一次 ChargeDetail（JSON 字符串或对象）里的 FreeQuota。 */
export function parseChargeDetail(raw) {
  let detail = raw;
  for (let i = 0; i < 2 && typeof detail === 'string'; i += 1) {
    try { detail = JSON.parse(detail); } catch { return null; }
  }
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) return null;
  return detail;
}

export function normalizeChargeDetail(raw, now = Date.now()) {
  const detail = parseChargeDetail(raw);
  const fq = detail?.FreeQuota;
  if (fq === null || typeof fq !== 'object') return null;
  const total = positiveLimit(fq.TotalQuota) ?? (Number.isFinite(Number(fq.TotalQuota)) ? Number(fq.TotalQuota) : null);
  const used = Number.isFinite(Number(fq.UsedQuota)) ? Number(fq.UsedQuota) : null;
  const remaining = total !== null && used !== null ? Math.max(0, total - used) : null;
  const expireTime = typeof fq.ExpireTime === 'string' && fq.ExpireTime.trim() !== '' ? fq.ExpireTime : null;
  const expireMs = expireTime === null ? null : Date.parse(expireTime);
  const expired = expireMs !== null && Number.isFinite(expireMs) && expireMs <= now;
  const percent = Number.isFinite(Number(fq.UsagePercent)) ? Number(fq.UsagePercent) : null;
  return {
    total,
    used,
    remaining,
    usagePercent: percent,
    expireTime,
    expired,
    available: remaining !== null && remaining > 0 && !expired,
  };
}

export function normalizeEndpoint(raw) {
  if (raw === null || typeof raw !== 'object') return null;
  const modelId = typeof raw.ModelId === 'string' ? raw.ModelId.trim() : '';
  if (modelId === '') return null;
  const extraIds = Array.isArray(raw.ExtraModelIds) ? raw.ExtraModelIds.filter((x) => typeof x === 'string' && x !== '') : [];
  const freeQuota = normalizeChargeDetail(raw.ChargeDetail);
  return {
    endpointId: typeof raw.EndpointId === 'string' ? raw.EndpointId : '',
    endpointName: typeof raw.EndpointName === 'string' ? raw.EndpointName : '',
    modelId,
    extraIds,
    modelName: typeof raw.ModelName === 'string' ? raw.ModelName : modelId,
    status: typeof raw.Status === 'string' ? raw.Status : '',
    modelStatus: typeof raw.ModelStatus === 'string' ? raw.ModelStatus : '',
    serviceType: typeof raw.ServiceType === 'string' ? raw.ServiceType : '',
    chargeType: typeof raw.ChargeType === 'string' ? raw.ChargeType : '',
    chargeUnit: typeof raw.ModelChargeUnit === 'string' ? raw.ModelChargeUnit : '',
    paymentEnabled: raw.PaymentEnabled === true,
    stopReason: typeof raw.StopReason === 'string' ? raw.StopReason : '',
    offlineAt: typeof raw.OfflineAt === 'string' ? raw.OfflineAt : '',
    discontinuedAt: typeof raw.DiscontinuedAt === 'string' ? raw.DiscontinuedAt : '',
    freeQuota,
  };
}

export function normalizeTrialModel(raw) {
  if (raw === null || typeof raw !== 'object') return null;
  const modelId = typeof raw.ModelId === 'string' ? raw.ModelId.trim() : '';
  if (modelId === '') return null;
  const ft = raw.FreeTrialInfo;
  let freeTrial = null;
  if (ft !== null && typeof ft === 'object') {
    const capacity = Number(ft.CapacitySize);
    const validityDays = Number(ft.ValidityDays);
    freeTrial = {
      capacitySize: Number.isFinite(capacity) && capacity > 0 ? capacity : null,
      unit: typeof ft.Unit === 'string' ? ft.Unit : 'token',
      validityDays: Number.isFinite(validityDays) && validityDays > 0 ? Math.round(validityDays) : null,
    };
  }
  return {
    id: modelId,
    name: typeof raw.ModelName === 'string' ? raw.ModelName : modelId,
    displayName: typeof raw.DisplayName === 'string' && raw.DisplayName.trim() !== '' ? raw.DisplayName.trim() : (typeof raw.ModelName === 'string' ? raw.ModelName : modelId),
    modelType: typeof raw.ModelType === 'string' ? raw.ModelType : '',
    status: typeof raw.Status === 'string' ? raw.Status : '',
    extraIds: Array.isArray(raw.ExtraModelIds) ? raw.ExtraModelIds.filter((x) => typeof x === 'string' && x !== '') : [],
    freeTrial,
  };
}

async function fetchAllPages({ action, field, normalize, ...options }) {
  const limit = 100;
  const items = [];
  let offset = 0;
  for (let page = 0; page < 40; page += 1) {
    const res = await callTencentApi({ action, payload: { Offset: offset, Limit: limit }, ...options });
    const raw = Array.isArray(res[field]) ? res[field] : [];
    for (const entry of raw) {
      const item = normalize(entry);
      if (item !== null) items.push(item);
    }
    offset += raw.length;
    const total = Number(res.TotalCount);
    if (raw.length === 0) break;
    if (Number.isFinite(total) && offset >= total) break;
    if (raw.length < limit && !Number.isFinite(total)) break;
  }
  return items;
}

/** 当前账号的模型接入点（分页取全）。 */
export function fetchAllModelEndpoints(options) {
  return fetchAllPages({ ...options, action: 'DescribeModelEndpointList', field: 'ModelEndpointSet', normalize: normalizeEndpoint });
}

/** 平台模型清单（分页取全）；每条带 FreeTrialInfo 时一并归一化。 */
export function fetchAllTrialModels(options) {
  return fetchAllPages({ ...options, action: 'DescribeModelList', field: 'ModelSet', normalize: normalizeTrialModel });
}

export function describeTencentError(error) {
  if (error instanceof TencentCloudApiError) {
    const parts = [error.code, error.message].filter((x) => typeof x === 'string' && x !== '');
    const base = parts.length > 1 && error.message.includes(error.code) ? error.message : parts.join(' · ');
    return error.requestId ? `${base}（RequestId: ${error.requestId}）` : base;
  }
  return error instanceof Error ? error.message : String(error);
}
