export type QueueItem = { id: string; requestId?: string; text: string };
export type QueueAction = 'remove' | 'steer';
export type QueueCursor = { itemId: string; offset: number; revision: string };

export function nextQueuePollMs(
  { running, itemCount, readSucceeded, error }: {
    running: boolean;
    itemCount: number;
    readSucceeded: boolean;
    error: unknown;
  },
): 1800 | null {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  if (['conflict', 'forbidden', 'unauthorized'].includes(code)) return null;
  return !readSucceeded || running || itemCount > 0 ? 1800 : null;
}

export async function readSessionQueue(read: (cursor?: QueueCursor) => Promise<unknown>): Promise<QueueItem[]> {
  const items = new Map<string, QueueItem>();
  let cursor: QueueCursor | undefined;
  do {
    const page = await read(cursor);
    if (!page || typeof page !== 'object' || !('items' in page) || !Array.isArray(page.items)) {
      throw new Error('Invalid queue page');
    }
    for (const part of page.items) {
      if (!part || typeof part.id !== 'string' || !part.id || typeof part.text !== 'string') {
        throw new Error('Invalid queue item');
      }
      const item = items.get(part.id);
      if (item) {
        if (!cursor || part.id !== cursor.itemId || cursor.offset !== item.text.length) throw new Error('Queue changed');
        item.text += part.text;
      } else {
        items.set(part.id, { id: part.id, ...(part.requestId ? { requestId: part.requestId } : {}), text: part.text });
      }
    }
    if (!('next' in page) || page.next == null) break;
    const next = page.next;
    if (typeof next !== 'object' || !('itemId' in next) || typeof next.itemId !== 'string'
      || !('revision' in next) || typeof next.revision !== 'string' || !next.revision
      || !('offset' in next) || typeof next.offset !== 'number' || !Number.isSafeInteger(next.offset)
      || next.offset < 0 || page.items.length === 0 || (items.get(next.itemId)?.text.length ?? 0) !== next.offset
      || (next.itemId === cursor?.itemId && next.offset <= cursor.offset)) throw new Error('Invalid queue cursor');
    cursor = { itemId: next.itemId, offset: next.offset, revision: next.revision };
  } while (cursor);
  return [...items.values()];
}
