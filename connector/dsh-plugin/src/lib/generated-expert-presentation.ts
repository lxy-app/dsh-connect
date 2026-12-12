export type GeneratedExpertDisplayStatus = 'ready' | 'updated' | 'unavailable';

export interface GeneratedExpertDisplay {
  readonly status: GeneratedExpertDisplayStatus;
  readonly displayName?: string;
}

export interface TranscriptExpertDisplay extends GeneratedExpertDisplay {
  /** Exact original leading token; Mobile never infers a name from it. */
  readonly command: string;
}

export interface GeneratedExpertToken {
  readonly command: string;
  readonly name: string;
  /** First twelve hexadecimal characters of the exact content revision. */
  readonly revision: string;
}

export interface GeneratedExpertPresentationFiles {
  presentation(name: string): Promise<{ readonly displayName: string; readonly revision: string }>;
  subscribe(listener: () => void): () => void;
}

interface CacheEntry {
  readonly value?: GeneratedExpertDisplay;
  readonly expiresAt?: number;
  readonly pending?: Promise<GeneratedExpertDisplay>;
}

const LEADING_COMMAND = /^\/dshc-expert-([a-z][a-z0-9]*(?:-[a-z0-9]+)*)-([a-f0-9]{12})(?=\s|$)/;
const READY_TTL_MS = 30_000;
const UNAVAILABLE_TTL_MS = 5_000;
const MAX_CACHE_ENTRIES = 256;

/** Pure leading-token match shared by desktop transcript projection and tests. */
export function leadingGeneratedExpertToken(text: string): GeneratedExpertToken | undefined {
  const match = LEADING_COMMAND.exec(text);
  if (!match || match[1]!.length > 64) return undefined;
  return { command: match[0], name: match[1]!, revision: match[2]! };
}

/**
 * Bounded read-only display cache. It never reads role text and never changes
 * admission or execution. File edits invalidate every cached token immediately.
 */
export class GeneratedExpertPresentation {
  readonly #files: GeneratedExpertPresentationFiles;
  readonly #cache = new Map<string, CacheEntry>();
  readonly #unsubscribe: () => void;
  #generation = 0;

  constructor(files: GeneratedExpertPresentationFiles) {
    this.#files = files;
    this.#unsubscribe = files.subscribe(() => {
      this.#generation += 1;
      this.#cache.clear();
    });
  }

  dispose(): void {
    this.#unsubscribe();
    this.#generation += 1;
    this.#cache.clear();
  }

  async display(name: string, revision: string): Promise<GeneratedExpertDisplay> {
    const key = `${name}@${revision}`;
    const now = Date.now();
    const cached = this.#cache.get(key);
    if (cached?.value !== undefined && cached.expiresAt !== undefined && cached.expiresAt > now) return cached.value;
    if (cached?.pending) return cached.pending;

    const generation = this.#generation;
    const pending = this.#files.presentation(name).then((current): GeneratedExpertDisplay => ({
      status: current.revision.startsWith(revision) ? 'ready' : 'updated',
      displayName: current.displayName,
    })).catch((): GeneratedExpertDisplay => ({ status: 'unavailable' }));
    this.#set(key, { pending });
    const value = await pending;
    if (generation === this.#generation && this.#cache.get(key)?.pending === pending) {
      this.#set(key, {
        value,
        expiresAt: Date.now() + (value.status === 'unavailable' ? UNAVAILABLE_TTL_MS : READY_TTL_MS),
      });
    }
    return value;
  }

  /** Attach optional display metadata while retaining the original message text. */
  async project(text: string): Promise<TranscriptExpertDisplay | undefined> {
    const token = leadingGeneratedExpertToken(text);
    if (!token) return undefined;
    return { command: token.command, ...await this.display(token.name, token.revision) };
  }

  #set(key: string, entry: CacheEntry): void {
    this.#cache.delete(key);
    this.#cache.set(key, entry);
    while (this.#cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
  }
}
