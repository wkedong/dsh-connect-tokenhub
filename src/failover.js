/**
 * 免费额度耗尽的自动降级（failover）。
 *
 * 两块纯逻辑，方便脱离 DSH 单测：
 *   1. isQuotaFailure：判断一次流失败是否是「免费额度耗尽 / 服务因额度停止」类错误。
 *      上游错误形态（HTTP 402、QUOTA code、中英文关键词）多重匹配，宁可少切不错切。
 *   2. withQuotaFailover：包一层模型流。在「尚未产出任何可见内容」时遇到额度类错误，
 *      就换备选模型重新发起流，并在新流开头插入一条说明；一旦已有可见内容就不再切换，如实透传错误。
 *
 * 为什么只在零输出时切换：流式回复一旦开始输出，前半段来自模型 A、后半段来自模型 B
 * 会出现前后矛盾的文本；只有输出尚未开始时，整条回复才能干净地归属到备选模型。
 */

/**
 * 额度类失败识别。
 *
 * 覆盖三类形态：
 *   - DSH 归一化的 QUOTA / ACCOUNT_QUOTA code；
 *   - HTTP 402（TokenHub 文档：模型服务未开通或额度耗尽时直接调用返回 402）；
 *   - 消息文本里的额度关键词（中英文）。
 */
export function isQuotaFailure(failure) {
  if (failure === null || typeof failure !== 'object') return false;
  if (failure.code === 'QUOTA' || failure.code === 'ACCOUNT_QUOTA') return true;
  if (failure.status === 402) return true;
  const text = typeof failure.message === 'string' ? failure.message : '';
  if (text === '') return false;
  return /免费额度|免费体验|FREE_QUOTA|quota[\s-]{0,6}(exhaust|used[\s-]{0,4}up|deplet)|insufficient[\s-]{0,10}quota|额度.{0,8}(耗尽|用完|用尽)/iu.test(text);
}

/** 新流开头插入的说明。调用方负责用读者语言组织文案。 */
export function failoverHintText(fromId, toId) {
  return `[TokenHub] 模型 ${fromId} 的免费额度已耗尽，已自动切换到 ${toId} 继续本条回复。`;
}

/** 一段说明文本的标准 StreamChunk 序列（占用 index 0，后续流统一重编号 +1）。 */
export async function* hintBlock(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
}

/** 把一个流的 chunk 全部 index +1（usage/finish 没有 index，保持原样）。 */
async function* shiftIndex(stream) {
  for await (const chunk of stream) {
    const hasIndex = chunk !== null && typeof chunk === 'object' && typeof chunk.index === 'number';
    yield hasIndex ? { ...chunk, index: chunk.index + 1 } : chunk;
  }
}

const VISIBLE_DELTA_TYPES = new Set(['text-delta', 'reasoning-delta', 'tool-call-delta']);

/**
 * 带额度 failover 的流包装。
 *
 * @param {(modelId: string) => AsyncIterable<StreamChunk>} makeStream 按模型 id 发起一次流
 * @param {object} opts
 * @param {string} opts.initialModel 起始模型 id
 * @param {(fromId: string, exclude: string[]) => string | null} opts.pick 选备选模型；返回 null 表示没有可切的
 * @param {(toId: string) => string} opts.hint 切换说明文案
 * @param {number} [opts.maxFailovers] 单条回复最多切换次数，默认 1
 * @param {(fromId: string, toId: string) => void} [opts.onSwitch] 切换发生后的回调（记录/刷新额度）
 * @returns {AsyncIterable<StreamChunk>}
 */
export async function* withQuotaFailover(makeStream, opts) {
  const { initialModel, pick, hint, maxFailovers = 1, onSwitch } = opts ?? {};
  let current = initialModel;
  const excluded = new Set([initialModel]);
  let attempts = 0;
  while (true) {
    const buffered = [];
    let seen = false;
    let switched = false;
    let stream;
    try {
      stream = makeStream(current);
    } catch (error) {
      // makeStream 同步抛错（MISSING_CREDENTIAL / UNKNOWN_MODEL 等）：
      // 只有额度类且还有切换余量时才换模型重试，否则按原语义向上抛。
      const failure = { message: error instanceof Error ? error.message : String(error), code: error?.code ?? '' };
      if (attempts < maxFailovers && isQuotaFailure(failure)) {
        const next = pick(current, [...excluded]);
        if (next !== null && next !== undefined) {
          attempts += 1;
          excluded.add(next);
          yield* hintBlock(hint(next));
          onSwitch?.(current, next);
          current = next;
          continue;
        }
      }
      throw error;
    }
    // 切换后的每一轮流整体 +1，给提示块让出 index 0。
    const source = attempts > 0 ? shiftIndex(stream) : stream;
    for await (const chunk of source) {
      if (seen) {
        yield chunk;
        continue;
      }
      if (VISIBLE_DELTA_TYPES.has(chunk?.type)) {
        seen = true;
        yield* buffered;
        buffered.length = 0;
        yield chunk;
        continue;
      }
      if (
        chunk?.type === 'finish'
        && chunk.reason?.kind === 'error'
        && attempts < maxFailovers
        && isQuotaFailure(chunk.reason.failure)
      ) {
        const next = pick(current, [...excluded]);
        if (next !== null && next !== undefined) {
          attempts += 1;
          excluded.add(next);
          yield* hintBlock(hint(next));
          onSwitch?.(current, next);
          current = next;
          switched = true;
          break;
        }
      }
      buffered.push(chunk);
    }
    if (switched) continue;
    yield* buffered;
    return;
  }
}
