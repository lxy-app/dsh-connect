import { createHash } from 'node:crypto';
import type { HostQueueItem } from '../host-api.js';
import { isRecord } from '../types.js';
import { protocolError } from './request-cache.js';

// Reserve room for both the command result envelope and its continuation.
// Split even a single long desktop prompt without truncating its mobile copy.
export function queuePage(queue: readonly HostQueueItem[], cursor?: string, offset = 0, expectedRevision?: string) {
  const pending = queue.filter((item) => item.placement === 'queued').map((item) => ({
    id: item.id,
    ...(item.rpcId ? { requestId: item.rpcId } : {}),
    text: item.content.flatMap((block) =>
      isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []
    ).join('\n') || '附件消息',
  }));
  // Edits/removals between page reads must not produce a mixed snapshot.
  const revision = () => createHash('sha256').update(JSON.stringify(pending)).digest('hex');
  if (cursor && revision() !== expectedRevision) throw protocolError('conflict', 'Queue changed while reading it');
  const start = cursor ? pending.findIndex((item) => item.id === cursor) : 0;
  if (start < 0) throw protocolError('conflict', 'Queue changed while reading it');
  const items: { id: string; requestId?: string; text: string }[] = [];
  let bytes = 0;
  for (let index = start; index < pending.length; index++) {
    const item = pending[index]!;
    const text = item.text;
    const from = index === start ? offset : 0;
    if (from > text.length) throw protocolError('conflict', 'Queue item changed while reading it');
    let end = Math.min(text.length, from + 8192);
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
    const part = { id: item.id, ...(item.requestId ? { requestId: item.requestId } : {}), text: text.slice(from, end) };
    bytes += Buffer.byteLength(JSON.stringify(part)) + 1;
    if (bytes > 62 * 1024) return { items, next: { itemId: item.id, offset: from, revision: revision() } };
    items.push(part);
    if (end < text.length) return { items, next: { itemId: item.id, offset: end, revision: revision() } };
  }
  return { items };
}
