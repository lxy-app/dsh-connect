import { createHash } from 'node:crypto';
import type { ExpertDomain, HostExpertStorageDomains } from '../../host-api.js';
import type { ExpertRefV1 } from '../../types.js';
import { protocolError } from '../request-cache.js';
import type { PersonalExpertDraft } from './schema.js';
import { decodeManifest, readStoredDraft, requireDecodedRef, sameRef } from './schema.js';

export interface InstalledExpert extends ExpertRefV1 {
  readonly manifestJson: string;
  readonly origin: 'personal' | 'catalog';
  readonly status: 'ready' | 'unavailable';
  readonly blockers: readonly string[];
  readonly installedAt: string;
  readonly releaseId?: string;
}

export interface CatalogWatermark extends ExpertRefV1 {
  readonly releaseId: string;
  readonly status: 'published' | 'withdrawn';
  readonly checkedAt: string;
}

export class ExpertLocalStore {
  constructor(private readonly domain: ExpertDomain) {}

  static async open(facility: HostExpertStorageDomains): Promise<ExpertLocalStore> {
    return new ExpertLocalStore(await facility.open({
      name: 'dsh_connect_experts', version: 1,
      // Corrupt JSON must fail closed, never erase a durable known withdrawal.
      layout: 'single',
      tables: {
        drafts: { valueSchema: { parse: readStoredDraft } },
        installed: { valueSchema: { parse: readInstalled } },
        catalog_state: { valueSchema: { parse: readWatermark } },
      },
    }));
  }

  close(): Promise<void> { return this.domain.close(); }

  drafts(): PersonalExpertDraft[] {
    return [...this.domain.table<PersonalExpertDraft>('drafts').entries()].map(([, value]) => value)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  roleFor(ref: ExpertRefV1): string {
    const row = this.domain.table<InstalledExpert>('installed').get(versionKey(ref));
    if (!row) throw protocolError('expert_not_installed', 'Exact expert version is not installed');
    if (this.withdrawn(ref)) throw protocolError('expert_revoked_known', 'Expert version is known to be withdrawn');
    if (row.status !== 'ready') throw protocolError('expert_dependency_unsupported', row.blockers.join(', ') || 'Expert unavailable');
    if (row.expertId !== ref.expertId || row.version !== ref.version || row.sha256 !== ref.sha256) {
      throw protocolError('expert_version_conflict', 'Installed expert envelope changed');
    }
    return requireDecodedRef(ref, decodeManifest(row.manifestJson)).roleText;
  }

  withdrawn(ref: ExpertRefV1): boolean {
    const row = this.domain.table<CatalogWatermark>('catalog_state').get(versionKey(ref));
    return row?.status === 'withdrawn' && sameRef(row, ref);
  }
}

export function versionKey(ref: Pick<ExpertRefV1, 'expertId' | 'version'>): string {
  return `version_${createHash('sha256').update(`${ref.expertId}@${ref.version}`, 'utf8').digest('hex')}`;
}

function readInstalled(value: unknown): InstalledExpert {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw protocolError('invalid_response', 'Invalid installed expert');
  const row = value as Record<string, unknown>;
  const decoded = decodeManifest(requiredString(row.manifestJson, 'manifestJson'));
  if (!sameRef(decoded.ref, {
    expertId: String(row.expertId), version: String(row.version), sha256: String(row.sha256),
  })) throw protocolError('invalid_response', 'Installed expert digest mismatch');
  if ((row.origin !== 'personal' && row.origin !== 'catalog') || (row.status !== 'ready' && row.status !== 'unavailable')
    || !Array.isArray(row.blockers) || row.blockers.some((item) => typeof item !== 'string')) {
    throw protocolError('invalid_response', 'Invalid installed expert metadata');
  }
  return {
    ...decoded.ref, manifestJson: decoded.manifestJson, origin: row.origin, status: row.status,
    blockers: [...row.blockers] as string[], installedAt: requiredString(row.installedAt, 'installedAt'),
    ...(row.releaseId === undefined ? {} : { releaseId: requiredString(row.releaseId, 'releaseId') }),
  };
}

function readWatermark(value: unknown): CatalogWatermark {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw protocolError('invalid_response', 'Invalid catalog state');
  const row = value as Record<string, unknown>;
  if ((row.status !== 'published' && row.status !== 'withdrawn') || !/^[0-9a-f]{64}$/.test(String(row.sha256))) {
    throw protocolError('invalid_response', 'Invalid catalog state');
  }
  return {
    expertId: requiredString(row.expertId, 'expertId'), version: requiredString(row.version, 'version'), sha256: String(row.sha256),
    releaseId: requiredString(row.releaseId, 'releaseId'), status: row.status, checkedAt: requiredString(row.checkedAt, 'checkedAt'),
  };
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value) throw protocolError('invalid_response', `Invalid ${field}`);
  return value;
}
