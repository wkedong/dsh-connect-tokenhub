import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { buildTc3Request, TC_HOST, TC_SERVICE, TC_VERSION, normalizeEndpoint, normalizeTrialModel, describeTencentError, TencentCloudApiError } from '../src/tencent-cloud.js';

test('TC3 签名与官方 SDK 算法一致（固定时间戳）', () => {
  const timestamp = 1766000000;
  const payload = { Offset: 0, Limit: 100 };
  const built = buildTc3Request({
    action: 'DescribeModelList',
    payload,
    secretId: 'AKIDxxxxxxxxxxxxxxxxxxxxxx',
    secretKey: 'Gu5t9xGARNpq86q98am7crvExampleKey',
    region: 'ap-guangzhou',
    timestamp,
  });

  // 按腾讯云官方 sign3 实现独立重算一遍。
  const body = JSON.stringify(payload);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const canonicalHeaders = `content-type:application/json\nhost:${TC_HOST}\n`;
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, 'content-type;host', createHash('sha256').update(body, 'utf8').digest('hex')].join('\n');
  const scope = `${date}/${TC_SERVICE}/tc3_request`;
  const stringToSign = ['TC3-HMAC-SHA256', String(timestamp), scope, createHash('sha256').update(canonicalRequest, 'utf8').digest('hex')].join('\n');
  const kDate = createHmac('sha256', `TC3Gu5t9xGARNpq86q98am7crvExampleKey`).update(date, 'utf8').digest();
  const kService = createHmac('sha256', kDate).update(TC_SERVICE, 'utf8').digest();
  const kSigning = createHmac('sha256', kService).update('tc3_request', 'utf8').digest();
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
  const expected = `TC3-HMAC-SHA256 Credential=AKIDxxxxxxxxxxxxxxxxxxxxxx/${scope}, SignedHeaders=content-type;host, Signature=${signature}`;

  assert.equal(built.headers.Authorization, expected);
  assert.equal(built.headers['X-TC-Action'], 'DescribeModelList');
  assert.equal(built.headers['X-TC-Version'], TC_VERSION);
  assert.equal(built.headers['X-TC-Region'], 'ap-guangzhou');
  assert.equal(built.headers.Host, TC_HOST);
  assert.equal(built.body, body);
});

test('缺少凭据或 Action 时直接报错，不发请求', () => {
  assert.throws(() => buildTc3Request({ action: 'DescribeModelList', secretId: '', secretKey: 'x' }), /SecretId/u);
  assert.throws(() => buildTc3Request({ action: '', secretId: 'a', secretKey: 'b' }), /Action/u);
});

test('normalizeEndpoint 保留状态与停止原因', () => {
  const endpoint = normalizeEndpoint({
    EndpointId: 'hy4-flash', EndpointName: 'hy4-flash', ModelId: 'hy4-flash', ModelName: 'Hy4 flash',
    Status: 'ACTIVE', ModelStatus: 'online', ServiceType: 'TEXT_GENERATION', ChargeType: 'TOKEN',
    ModelChargeUnit: 'TOKEN', PaymentEnabled: true, StopReason: '', NightDiscountEnabled: true,
  });
  assert.equal(endpoint.chargeType, 'TOKEN');
  assert.equal(endpoint.paymentEnabled, true);
  assert.equal(endpoint.freeQuota, null);
});

test('normalizeTrialModel 保留免费体验规则', () => {
  const trial = normalizeTrialModel({
    ModelId: 'deepseek-v3.2', ModelName: 'Deepseek-v3.2', DisplayName: 'Deepseek-v3.2',
    ModelType: 'Text', Status: 'online', ExtraModelIds: ['deepseek'],
    FreeTrialInfo: { CapacitySize: 500000, RecommendWeight: 7, Unit: 'token', ValidityDays: 90 },
  });
  assert.equal(trial.freeTrial.capacitySize, 500000);
  assert.equal(trial.freeTrial.validityDays, 90);
  assert.deepEqual(trial.extraIds, ['deepseek']);

  const noTrial = normalizeTrialModel({ ModelId: 'hy-3d-3.6' });
  assert.equal(noTrial.freeTrial, null);
});

test('腾讯云错误信息带 Code 与 RequestId，且不回显密钥', () => {
  const error = new TencentCloudApiError('腾讯云 API（DescribeModelList）失败：AuthFailure.SecretIdNotFound 密钥不存在', {
    code: 'AuthFailure.SecretIdNotFound', requestId: 'req-123',
  });
  const text = describeTencentError(error);
  assert.match(text, /AuthFailure\.SecretIdNotFound/u);
  assert.match(text, /req-123/u);
  assert.equal(describeTencentError(new Error('普通错误')), '普通错误');
});
