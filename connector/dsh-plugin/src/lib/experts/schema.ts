import { createHash, randomUUID } from 'node:crypto';
import type { ExpertBehaviorV1, ExpertManifestRoleV1, ExpertManifestRoleV2, ExpertManifestV1, ExpertRefV1 } from '../../types.js';
import { isRecord } from '../../types.js';
import { protocolError } from '../request-cache.js';

export const ROLE_COMPILER = 'dsh-connect-role-v1' as const;
export const ROLE_COMPILER_V2 = 'dsh-connect-role-v2' as const;
export const MAX_MANIFEST_BYTES = 64 * 1024;

const BEHAVIOR_FIELDS = ['identity', 'objectives', 'workflow', 'outputFormat', 'guardrails', 'clarification'] as const;
const MANIFEST_FIELDS = new Set([
  'manifestVersion', 'expertId', 'version', 'title', 'roleLabel', 'summary', 'scenarios', 'behavior', 'instructions',
  'roleText', 'compilerVersion', 'requiredSkills', 'requiredMcp', 'allowedMcp', 'minDshVersion',
]);

export interface PersonalExpertDraft {
  readonly expertId: string;
  readonly version: string;
  readonly title: string;
  readonly roleLabel: string;
  readonly summary: string;
  readonly scenarios: readonly string[];
  /** Exactly one of legacy behavior or role-v2 instructions is present. */
  readonly behavior?: ExpertBehaviorV1;
  readonly instructions?: string;
  readonly minDshVersion?: '0.2.2-rc.5';
  readonly updatedAt: string;
}

export interface PersonalExpertDraftInput {
  readonly expertId?: string;
  readonly version: string;
  readonly title: string;
  readonly roleLabel: string;
  readonly summary: string;
  readonly scenarios?: readonly string[];
  readonly behavior?: ExpertBehaviorV1;
  readonly instructions?: string;
  readonly minDshVersion?: '0.2.2-rc.5';
}

export interface DecodedManifest {
  readonly manifest: ExpertManifestV1;
  readonly manifestJson: string;
  readonly ref: ExpertRefV1;
}

export function compileRoleV1(roleLabel: string, behavior: ExpertBehaviorV1): string {
  return `You are ${roleLabel}.\n\n## Identity\n${behavior.identity}\n\n## Objectives\n${behavior.objectives}\n\n## Workflow\n${behavior.workflow}\n\n## Output format\n${behavior.outputFormat}\n\n## Guardrails\n${behavior.guardrails}\n\n## Clarification\n${behavior.clarification}`;
}

/** Used only while editing a legacy draft; the stored v1 draft is not rewritten. */
export function draftInstructions(draft: PersonalExpertDraft): string {
  return draft.instructions ?? compileRoleV1(draft.roleLabel, draft.behavior!);
}

export function manifestSha256(manifestJson: string): string {
  return createHash('sha256').update(manifestJson, 'utf8').digest('hex');
}

export function sameRef(a: ExpertRefV1 | null, b: ExpertRefV1 | null): boolean {
  return a === b || (a !== null && b !== null && a.expertId === b.expertId
    && a.version === b.version && a.sha256 === b.sha256);
}

export function readExpertRef(value: unknown): ExpertRefV1 {
  const record = objectValue(value, 'ExpertRef');
  exactKeys(record, ['expertId', 'version', 'sha256'], 'ExpertRef');
  return {
    expertId: identifier(record.expertId, 'expertId'),
    version: identifier(record.version, 'version'),
    sha256: readDigest(record.sha256),
  };
}

export function readDraftInput(value: unknown, previous?: PersonalExpertDraft): PersonalExpertDraft {
  const record = objectValue(value, 'Expert draft');
  exactKeys(record, ['expertId', 'version', 'title', 'roleLabel', 'summary', 'scenarios', 'behavior', 'instructions', 'minDshVersion'], 'Expert draft');
  if (previous && record.expertId !== undefined && record.expertId !== previous.expertId) {
    throw protocolError('invalid_request', 'A draft cannot change expertId while editing');
  }
  const legacy = record.behavior !== undefined;
  const roleV2 = record.instructions !== undefined;
  if (legacy === roleV2) throw protocolError('invalid_request', 'Provide exactly one of behavior or instructions');
  // Simplified titles also become roleLabel, whose manifest limit is 128 characters.
  const title = boundedText(record.title, 'title', roleV2 ? 128 : 256);
  const draft: PersonalExpertDraft = {
    expertId: previous?.expertId ?? (record.expertId === undefined ? `expert_${randomUUID()}` : identifier(record.expertId, 'expertId')),
    version: identifier(record.version, 'version'),
    title,
    roleLabel: legacy ? boundedText(record.roleLabel, 'roleLabel', 128) : title,
    summary: boundedText(record.summary, 'summary', 4096),
    scenarios: readScenarios(record.scenarios ?? []),
    ...(legacy ? { behavior: readBehavior(record.behavior) } : { instructions: boundedText(record.instructions, 'instructions', MAX_MANIFEST_BYTES) }),
    ...(record.minDshVersion === undefined ? {} : { minDshVersion: readDshVersion(record.minDshVersion) }),
    updatedAt: new Date().toISOString(),
  };
  if (legacy) compileRoleV1(draft.roleLabel, draft.behavior!);
  return draft;
}

export function readStoredDraft(value: unknown): PersonalExpertDraft {
  const record = objectValue(value, 'Stored expert draft');
  const { updatedAt, ...input } = record;
  const draft = readDraftInput(input);
  if (typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) {
    throw protocolError('invalid_response', 'Invalid expert draft timestamp');
  }
  return { ...draft, updatedAt };
}

export function freezePersonalDraft(draft: PersonalExpertDraft): DecodedManifest {
  const common = {
    manifestVersion: 1 as const, expertId: draft.expertId, version: draft.version,
    title: draft.title, roleLabel: draft.roleLabel, summary: draft.summary, scenarios: [...draft.scenarios],
    requiredSkills: [] as const, requiredMcp: [] as const, allowedMcp: [] as const,
    ...(draft.minDshVersion === undefined ? {} : { minDshVersion: draft.minDshVersion }),
  };
  const manifest: ExpertManifestV1 = draft.instructions !== undefined ? {
    ...common, compilerVersion: ROLE_COMPILER_V2,
    instructions: draft.instructions, roleText: draft.instructions,
  } : {
    ...common, compilerVersion: ROLE_COMPILER,
    behavior: { ...draft.behavior! }, roleText: compileRoleV1(draft.roleLabel, draft.behavior!),
  };
  const manifestJson = JSON.stringify(manifest);
  if (Buffer.byteLength(manifestJson, 'utf8') > MAX_MANIFEST_BYTES)
    throw protocolError('payload_too_large', 'manifestJson must be UTF-8 text of at most 64 KiB');
  return { manifest, manifestJson, ref: { expertId: draft.expertId, version: draft.version, sha256: manifestSha256(manifestJson) } };
}

export function decodeManifest(manifestJson: string): DecodedManifest {
  if (typeof manifestJson !== 'string' || Buffer.byteLength(manifestJson, 'utf8') > MAX_MANIFEST_BYTES) {
    throw protocolError('payload_too_large', 'manifestJson must be UTF-8 text of at most 64 KiB');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(manifestJson); }
  catch { throw protocolError('invalid_request', 'manifestJson is not valid JSON'); }
  const record = objectValue(parsed, 'Expert manifest');
  exactKeys(record, [...MANIFEST_FIELDS], 'Expert manifest');
  if (record.manifestVersion !== 1) throw protocolError('invalid_request', 'manifestVersion must be 1');
  if (record.compilerVersion !== ROLE_COMPILER && record.compilerVersion !== ROLE_COMPILER_V2) {
    throw protocolError('expert_unsupported_host', 'Unsupported expert compiler');
  }
  for (const key of ['requiredSkills', 'requiredMcp', 'allowedMcp'] as const) {
    if (!Array.isArray(record[key])) throw protocolError('invalid_request', `${key} must be an array`);
    if (record[key].length !== 0) throw protocolError('expert_dependency_unsupported', `M1 requires ${key}=[]`);
  }
  const common = {
    manifestVersion: 1 as const,
    expertId: identifier(record.expertId, 'expertId'),
    version: identifier(record.version, 'version'),
    title: boundedText(record.title, 'title', 256),
    roleLabel: boundedText(record.roleLabel, 'roleLabel', 128),
    summary: boundedText(record.summary, 'summary', 4096),
    scenarios: readScenarios(record.scenarios),
    roleText: boundedText(record.roleText, 'roleText', MAX_MANIFEST_BYTES),
    requiredSkills: [] as const, requiredMcp: [] as const, allowedMcp: [] as const,
    ...(record.minDshVersion === undefined ? {} : { minDshVersion: readDshVersion(record.minDshVersion) }),
  };
  if (record.compilerVersion === ROLE_COMPILER_V2) {
    if (record.behavior !== undefined) throw protocolError('invalid_request', 'role-v2 cannot also contain behavior');
    const instructions = boundedText(record.instructions, 'instructions', MAX_MANIFEST_BYTES);
    if (common.roleText !== instructions) throw protocolError('expert_version_conflict', 'role-v2 requires roleText === instructions');
    const manifest: ExpertManifestRoleV2 = { ...common, compilerVersion: ROLE_COMPILER_V2, instructions };
    return { manifest, manifestJson, ref: { expertId: manifest.expertId, version: manifest.version, sha256: manifestSha256(manifestJson) } };
  }
  if (record.instructions !== undefined) throw protocolError('invalid_request', 'role-v1 cannot contain instructions');
  const behavior = readBehavior(record.behavior);
  if (common.roleText !== compileRoleV1(common.roleLabel, behavior)) {
    throw protocolError('expert_version_conflict', 'role-v1 roleText does not match the legacy compiler');
  }
  const manifest: ExpertManifestRoleV1 = { ...common, compilerVersion: ROLE_COMPILER, behavior };
  return { manifest, manifestJson, ref: { expertId: manifest.expertId, version: manifest.version, sha256: manifestSha256(manifestJson) } };
}

export function requireDecodedRef(ref: ExpertRefV1, decoded: DecodedManifest): ExpertManifestV1 {
  if (!sameRef(ref, decoded.ref)) throw protocolError('expert_version_conflict', 'Expert id/version/digest mismatch');
  return decoded.manifest;
}

function readBehavior(value: unknown): ExpertBehaviorV1 {
  const record = objectValue(value, 'Expert behavior');
  exactKeys(record, BEHAVIOR_FIELDS, 'Expert behavior');
  return {
    identity: boundedText(record.identity, 'identity', MAX_MANIFEST_BYTES),
    objectives: boundedText(record.objectives, 'objectives', MAX_MANIFEST_BYTES),
    workflow: boundedText(record.workflow, 'workflow', MAX_MANIFEST_BYTES),
    outputFormat: boundedText(record.outputFormat, 'outputFormat', MAX_MANIFEST_BYTES),
    guardrails: boundedText(record.guardrails, 'guardrails', MAX_MANIFEST_BYTES),
    clarification: boundedText(record.clarification, 'clarification', MAX_MANIFEST_BYTES),
  };
}

function readScenarios(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 32) throw protocolError('invalid_request', 'scenarios allows at most 32 entries');
  return value.map((entry) => boundedText(entry, 'scenario', 512));
}

function readDshVersion(value: unknown): '0.2.2-rc.5' {
  if (value !== '0.2.2-rc.5') throw protocolError('expert_unsupported_host', 'M1 requires DSH 0.2.2-rc.5');
  return value;
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw protocolError('invalid_request', `${field} must be a stable identifier of at most 128 characters`);
  }
  return value;
}

function readDigest(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw protocolError('invalid_request', 'sha256 must be 64 lowercase hex characters');
  }
  return value;
}

function boundedText(value: unknown, field: string, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\0-\x08\x0B\x0C\x0E-\x1F]/.test(value)) {
    throw protocolError('invalid_request', `${field} must be non-empty text of at most ${maximum} characters`);
  }
  if (/(?:https?:\/\/|javascript:|data:text\/html|<script\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{16,}|\b(?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*\S+)/i.test(value)) {
    throw protocolError('invalid_request', `${field} cannot contain URLs, scripts or credentials`);
  }
  return value;
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value) || Array.isArray(value)) throw protocolError('invalid_request', `${label} must be an object`);
  return value;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const keys = new Set(allowed);
  const extra = Object.keys(value).find((key) => !keys.has(key));
  if (extra) throw protocolError('invalid_request', `${label} contains unsupported field: ${extra}`);
}
