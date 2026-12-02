import type {
  MobileMessageFeedback,
  MobileMessageFeedbackCategory,
  MobileMessageFeedbackRating,
} from '../types/mobile';

export const MESSAGE_FEEDBACK_CATEGORIES: readonly {
  id: MobileMessageFeedbackCategory;
  label: string;
}[] = [
  { id: 'task-result', label: '任务结果' },
  { id: 'instruction-following', label: '指令理解与遵循' },
  { id: 'product-interaction', label: '产品功能与交互' },
  { id: 'service-stability', label: '稳定性和速度' },
  { id: 'resource-cost', label: '资源使用与费用' },
  { id: 'security-privacy-permission', label: '安全隐私与权限' },
  { id: 'other', label: '其他' },
];

export type MessageFeedbackStatus = 'idle' | 'loading' | 'ready' | 'error' | 'unavailable';

export type MessageFeedbackState = {
  status: MessageFeedbackStatus;
  items: Readonly<Record<string, MobileMessageFeedback>>;
  busyId: string | null;
};

export const INITIAL_MESSAGE_FEEDBACK_STATE: MessageFeedbackState = {
  status: 'idle',
  items: {},
  busyId: null,
};

export type MessageFeedbackDraft = {
  messageId: string;
  rating: MobileMessageFeedbackRating;
  category?: MobileMessageFeedbackCategory;
  note: string;
};

export type MessageFeedbackClient = {
  list: () => Promise<MobileMessageFeedback[]>;
  put: (messageId: string, input: {
    requestId: string;
    rating: MobileMessageFeedbackRating;
    category?: MobileMessageFeedbackCategory;
    note?: string;
    ifVersion: string | null;
  }) => Promise<MobileMessageFeedback>;
  delete: (messageId: string, input: {
    requestId: string;
    ifVersion: string;
  }) => Promise<void>;
};

export type MessageFeedbackMutationResult =
  | { ok: true; kind: 'put' | 'delete' }
  | { ok: false; kind: 'put' | 'delete'; error?: unknown; reason?: 'busy' | 'unavailable' | 'missing'; refreshed: boolean };

/** Trim optional details at the shared boundary so neither shell sends blank notes. */
export function normalizeMessageFeedbackNote(note: string | undefined): string | undefined {
  const value = note?.trim();
  return value ? value : undefined;
}

export function readMobileMessageFeedback(value: unknown): MobileMessageFeedback | null {
  if (!isRecord(value)
    || typeof value.messageId !== 'string' || value.messageId.length === 0
    || (value.rating !== 'positive' && value.rating !== 'negative')
    || typeof value.version !== 'string' || value.version.length === 0
    || typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)
    || typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return null;
  if (value.category !== undefined && !isMessageFeedbackCategory(value.category)) return null;
  if (value.note !== undefined && typeof value.note !== 'string') return null;
  return {
    messageId: value.messageId,
    rating: value.rating,
    ...(typeof value.note === 'string' ? { note: value.note } : {}),
    ...(isMessageFeedbackCategory(value.category) ? { category: value.category } : {}),
    version: value.version,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export function readMobileMessageFeedbackList(value: unknown): MobileMessageFeedback[] | null {
  if (!isRecord(value) || !Array.isArray(value.items)) return null;
  const items: MobileMessageFeedback[] = [];
  for (const entry of value.items) {
    const item = readMobileMessageFeedback(entry);
    if (!item) return null;
    items.push(item);
  }
  return items;
}

export function isMessageFeedbackCategory(value: unknown): value is MobileMessageFeedbackCategory {
  return typeof value === 'string'
    && MESSAGE_FEEDBACK_CATEGORIES.some((category) => category.id === value);
}

export function isMessageFeedbackCapabilityError(error: unknown): boolean {
  const code = apiErrorCode(error);
  return code === 'method_not_supported' || code === 'method_not_found' || code === 'forbidden';
}

export function isMessageFeedbackConflict(error: unknown): boolean {
  return apiErrorCode(error) === 'conflict';
}

/** Timeouts, transport failures and server errors can leave the write outcome unknown. */
export function isUncertainMessageFeedbackResult(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const status = typeof error.status === 'number' ? error.status : undefined;
  const code = apiErrorCode(error);
  return error.retryable === true || status === 0 || (status !== undefined && status >= 500)
    || code === 'command_timeout' || code === 'invalid_response';
}

/**
 * Session-scoped authoritative feedback state. Identical uncertain retries retain
 * requestId and ifVersion. A conflict refresh can change the observed version, so
 * the next deliberate submission receives a new id instead of violating idempotency.
 */
export class MessageFeedbackController {
  private state: MessageFeedbackState = INITIAL_MESSAGE_FEEDBACK_STATE;
  private readonly attempts = new Map<string, string>();
  private disposed = false;
  private loadGeneration = 0;
  private readonly listeners = new Set<(state: MessageFeedbackState) => void>();

  constructor(
    private readonly client: MessageFeedbackClient,
    private readonly createRequestId: () => string,
    private readonly onChange?: (state: MessageFeedbackState) => void,
  ) {}

  subscribe(listener: (state: MessageFeedbackState) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  get snapshot(): MessageFeedbackState {
    return this.state;
  }

  dispose(): void {
    this.disposed = true;
    this.loadGeneration += 1;
    this.listeners.clear();
  }

  async load(): Promise<boolean> {
    if (this.disposed) return false;
    const generation = ++this.loadGeneration;
    this.patch({
      status: this.state.status === 'ready' ? 'ready' : 'loading',
    });
    try {
      const list = await this.client.list();
      if (this.disposed || generation !== this.loadGeneration) return false;
      const items: Record<string, MobileMessageFeedback> = {};
      for (const item of list) items[item.messageId] = item;
      this.patch({ status: 'ready', items });
      return true;
    } catch (error) {
      if (this.disposed || generation !== this.loadGeneration) return false;
      this.patch({ status: isMessageFeedbackCapabilityError(error) ? 'unavailable' : 'error' });
      return false;
    }
  }

  async put(input: MessageFeedbackDraft): Promise<MessageFeedbackMutationResult> {
    if (this.disposed || this.state.busyId !== null) return { ok: false, kind: 'put', reason: 'busy', refreshed: false };
    if (this.state.status !== 'ready') return { ok: false, kind: 'put', reason: 'unavailable', refreshed: false };
    const messageId = input.messageId;
    if (!messageId.trim()) return { ok: false, kind: 'put', reason: 'missing', refreshed: false };
    const category = input.category;
    const note = normalizeMessageFeedbackNote(input.note);
    const ifVersion = this.state.items[messageId]?.version ?? null;
    const signature = mutationSignature('put', messageId, input.rating, category, note, ifVersion);
    const requestId = this.requestId(signature);
    this.patch({ busyId: messageId });
    try {
      const item = await this.client.put(messageId, {
        requestId,
        rating: input.rating,
        ...(category ? { category } : {}),
        ...(note ? { note } : {}),
        ifVersion,
      });
      if (item.messageId !== messageId) throw new Error('Server 返回了其他消息的评价。');
      this.attempts.delete(signature);
      this.patch({
        status: 'ready',
        items: { ...this.state.items, [messageId]: item },
      });
      return { ok: true, kind: 'put' };
    } catch (error) {
      const refreshed = await this.recoverFailedMutation(error);
      return { ok: false, kind: 'put', error, refreshed };
    } finally {
      this.patch({ busyId: null });
    }
  }

  async delete(messageId: string): Promise<MessageFeedbackMutationResult> {
    if (this.disposed || this.state.busyId !== null) return { ok: false, kind: 'delete', reason: 'busy', refreshed: false };
    if (this.state.status !== 'ready') return { ok: false, kind: 'delete', reason: 'unavailable', refreshed: false };
    const current = this.state.items[messageId];
    if (!current) return { ok: false, kind: 'delete', reason: 'missing', refreshed: false };
    const signature = mutationSignature('delete', messageId, current.rating, undefined, undefined, current.version);
    const requestId = this.requestId(signature);
    this.patch({ busyId: messageId });
    try {
      await this.client.delete(messageId, { requestId, ifVersion: current.version });
      this.attempts.delete(signature);
      const items = { ...this.state.items };
      delete items[messageId];
      this.patch({ status: 'ready', items });
      return { ok: true, kind: 'delete' };
    } catch (error) {
      const refreshed = await this.recoverFailedMutation(error);
      return { ok: false, kind: 'delete', error, refreshed };
    } finally {
      this.patch({ busyId: null });
    }
  }

  private requestId(signature: string): string {
    const existing = this.attempts.get(signature);
    if (existing) return existing;
    const created = this.createRequestId();
    this.attempts.set(signature, created);
    return created;
  }

  private async recoverFailedMutation(error: unknown): Promise<boolean> {
    if (isMessageFeedbackCapabilityError(error)) {
      this.patch({ status: 'unavailable' });
      return false;
    }
    if (isMessageFeedbackConflict(error) || isUncertainMessageFeedbackResult(error)) {
      return this.load();
    }
    return false;
  }

  private patch(patch: Partial<MessageFeedbackState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    this.onChange?.(this.state);
    for (const listener of this.listeners) listener(this.state);
  }
}

function mutationSignature(
  kind: 'put' | 'delete',
  messageId: string,
  rating: MobileMessageFeedbackRating,
  category?: MobileMessageFeedbackCategory,
  note?: string,
  ifVersion?: string | null,
): string {
  return JSON.stringify([kind, messageId, rating, category ?? null, note ?? null, ifVersion ?? null]);
}

function apiErrorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
