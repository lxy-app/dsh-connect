import type { MobileMessageContent } from '../types/mobile';

export type MessageContentChunk = MobileMessageContent;

export interface ReadFullMessageOptions {
  readonly expectedSessionId?: string;
  readonly expectedSeq?: number;
  readonly limitBytes?: number;
  readonly maxFullBytes?: number;
}

const DEFAULT_LIMIT_BYTES = 32_768;
const MIN_LIMIT_BYTES = 1_024;
const MAX_LIMIT_BYTES = 49_152;
const DEFAULT_MAX_FULL_BYTES = 8 * 1024 * 1024;

/**
 * Reads every byte slice of a `partialText` message in order and returns the
 * complete text. Fails closed on any offset gap/overlap, byte-count mismatch,
 * non-progressing slice, identity mismatch or over-cap full size.
 */
export async function readFullMessageContent(
  fetchChunk: (offsetBytes: number, limitBytes: number) => Promise<MessageContentChunk>,
  options: ReadFullMessageOptions = {},
): Promise<string> {
  const limitBytes = options.limitBytes ?? DEFAULT_LIMIT_BYTES;
  const maxFullBytes = options.maxFullBytes ?? DEFAULT_MAX_FULL_BYTES;
  if (!Number.isSafeInteger(limitBytes) || limitBytes < MIN_LIMIT_BYTES || limitBytes > MAX_LIMIT_BYTES) {
    throw new Error('正文分片大小必须在 1024 到 49152 字节之间。');
  }
  const encoder = new TextEncoder();
  const parts: string[] = [];
  let offset = 0;
  const maxChunks = Math.ceil(maxFullBytes / MIN_LIMIT_BYTES) + 16;

  for (let count = 0; count < maxChunks; count += 1) {
    const chunk = await fetchChunk(offset, limitBytes);
    if (options.expectedSessionId !== undefined && chunk.sessionId !== options.expectedSessionId) {
      throw new Error('正文分片会话不匹配。');
    }
    if (options.expectedSeq !== undefined && chunk.seq !== options.expectedSeq) {
      throw new Error('正文分片消息位置不匹配。');
    }
    if (chunk.offsetBytes !== offset || chunk.nextOffsetBytes < chunk.offsetBytes) {
      throw new Error('正文分片偏移不连续，已停止拼接以避免重复或漏字。');
    }
    const span = chunk.nextOffsetBytes - chunk.offsetBytes;
    if (span > limitBytes || encoder.encode(chunk.text).byteLength !== span) {
      throw new Error('正文分片字节长度不一致。');
    }
    if (chunk.fullBytes > maxFullBytes || chunk.fullBytes < chunk.nextOffsetBytes) {
      throw new Error('正文分片总长度超出安全范围。');
    }
    if (chunk.done !== (chunk.nextOffsetBytes === chunk.fullBytes)) {
      throw new Error('正文分片完成标记不一致。');
    }
    if (!chunk.done && span === 0) {
      throw new Error('正文分片未返回新内容。');
    }
    parts.push(chunk.text);
    offset = chunk.nextOffsetBytes;
    if (chunk.done) return parts.join('');
  }
  throw new Error('正文分片数量超出安全上限。');
}
