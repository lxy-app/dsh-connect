import { ExpertCreationFiles } from './expert-creation-files.js';

/** DSH 0.2.2-rc.5 `skills.registerProvider` contract, kept local until Host integration. */
export interface GeneratedExpertSkillControl {
  readonly signal: AbortSignal;
  readonly invalidate: () => void;
}

export interface GeneratedExpertSkillLookupOptions {
  readonly cwd?: string;
  readonly signal?: AbortSignal;
}

export interface GeneratedExpertSkillCandidate {
  readonly name: string;
  readonly description: string;
  readonly invocation: { readonly modelInvocable: false; readonly userInvocable: true };
  readonly source: 'custom';
  readonly provider: 'dsh-connect-generated-experts';
  readonly rank: number;
  readonly locator: unknown;
}

export interface GeneratedExpertSkillDefinition extends GeneratedExpertSkillCandidate {
  readonly content: string;
}

const PROVIDER = 'dsh-connect-generated-experts';
const PREFIX = 'dshc-expert-';
const REVISION_LENGTH = 12;

/** Stable token for one exact content revision, not an alias to the latest body. */
export function generatedExpertSkillName(name: string, revision: string): string {
  return `${PREFIX}${name}-${revision.slice(0, REVISION_LENGTH)}`;
}
const INVOCATION = { modelInvocable: false, userInvocable: true } as const;

function cancelled(control: GeneratedExpertSkillControl, options: GeneratedExpertSkillLookupOptions): boolean {
  return control.signal.aborted || options.signal?.aborted === true;
}

/**
 * Borrowed provider for confirmed local experts only. The caller registers this with
 * `ctx.skills.registerProvider(control => new GeneratedExpertSkillProvider(files, control))`.
 * Call `refresh()` after a successful create/update; never mutate expert files here.
 */
export class GeneratedExpertSkillProvider {
  readonly name = PROVIDER;

  constructor(
    private readonly files: ExpertCreationFiles,
    private readonly control: GeneratedExpertSkillControl,
  ) {}

  refresh(): void {
    if (!this.control.signal.aborted) this.control.invalidate();
  }

  async list(options: GeneratedExpertSkillLookupOptions): Promise<{
    readonly candidates: readonly GeneratedExpertSkillCandidate[];
    readonly complete: boolean;
  }> {
    if (cancelled(this.control, options)) return { candidates: [], complete: false };
    try {
      const inventory = await this.files.inventory();
      const unavailable = new Set(inventory.unavailable);
      const candidates: GeneratedExpertSkillCandidate[] = [];
      for (const item of inventory.items) {
        if (cancelled(this.control, options)) return { candidates: [], complete: false };
        // A locked edit can still expose its previous directory: do not advertise it.
        if (unavailable.has(item.name)) continue;
        try {
          const detail = await this.files.detail(item.name);
          if (cancelled(this.control, options)) return { candidates: [], complete: false };
          candidates.push({
            name: generatedExpertSkillName(item.name, detail.revision),
            description: item.description,
            invocation: INVOCATION,
            source: 'custom',
            provider: PROVIDER,
            rank: 0,
            locator: { name: item.name, revision: detail.revision },
          });
        } catch {
          // A concurrent edit/removal must not leak a stale entry into the catalog.
          unavailable.add(item.name);
        }
      }
      return { candidates, complete: unavailable.size === 0 };
    } catch {
      // Do not replace the Host's last-good catalog with an incomplete filesystem read.
      return { candidates: [], complete: false };
    }
  }

  async get(candidate: GeneratedExpertSkillCandidate, options: GeneratedExpertSkillLookupOptions): Promise<GeneratedExpertSkillDefinition | undefined> {
    if (cancelled(this.control, options) || candidate.provider !== PROVIDER) return undefined;
    const locator: unknown = candidate.locator;
    if (!locator || typeof locator !== 'object' || !('name' in locator) || !('revision' in locator)
      || typeof locator.name !== 'string' || typeof locator.revision !== 'string'
      || candidate.name !== generatedExpertSkillName(locator.name, locator.revision)
      || !/^[a-f0-9]{64}$/.test(locator.revision)) return undefined;
    try {
      // `detail` checks .complete, paths, and content hash; never repair or rewrite it.
      const detail = await this.files.detail(locator.name);
      if (cancelled(this.control, options) || detail.revision !== locator.revision) return undefined;
      return { ...candidate, content: detail.agentMd };
    } catch {
      return undefined;
    }
  }
}
