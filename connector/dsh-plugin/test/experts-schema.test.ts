import assert from 'node:assert/strict';
import test from 'node:test';
import type { PersonalExpertDraft } from '../src/lib/experts/schema.js';
import { compileRoleV1, decodeManifest, draftInstructions, freezePersonalDraft, manifestSha256, readDraftInput, readExpertRef, requireDecodedRef } from '../src/lib/experts/schema.js';

const behavior = {
  identity: 'Careful product manager', objectives: 'Define outcomes', workflow: 'Ask then answer',
  outputFormat: 'Concise Markdown', guardrails: 'Never invent facts', clarification: 'Ask when ambiguous',
};

function draft(): PersonalExpertDraft {
  return { expertId: 'pm', version: '1', title: 'Product manager', roleLabel: 'a product manager', summary: 'Discovery',
    scenarios: ['Planning'], behavior, updatedAt: '2026-12-03T00:00:00.000Z' };
}

test('role compiler and frozen manifest are exact, strict and exclude self-digest', () => {
  const value = freezePersonalDraft(draft());
  assert.equal(value.manifest.roleText, compileRoleV1(draft().roleLabel, behavior));
  assert.equal('sha256' in JSON.parse(value.manifestJson), false);
  assert.equal(value.ref.sha256, manifestSha256(value.manifestJson));
  assert.deepEqual(decodeManifest(value.manifestJson).ref, value.ref);
  assert.throws(() => decodeManifest(JSON.stringify({ ...JSON.parse(value.manifestJson), sha256: 'a'.repeat(64) })), { code: 'invalid_request' });
  assert.throws(() => decodeManifest(JSON.stringify({ ...JSON.parse(value.manifestJson), extra: true })), { code: 'invalid_request' });
});

test('role-only dependencies, URLs, scripts and credentials fail closed', () => {
  const value = JSON.parse(freezePersonalDraft(draft()).manifestJson) as Record<string, unknown>;
  for (const field of ['requiredSkills', 'requiredMcp', 'allowedMcp']) {
    assert.throws(() => decodeManifest(JSON.stringify({ ...value, [field]: ['dependency'] })), { code: 'expert_dependency_unsupported' });
  }
  for (const bad of ['https://example.invalid', '<script>alert(1)</script>', 'data:text/html,<b>unsafe</b>', 'Use password=hunter2']) {
    assert.throws(() => decodeManifest(JSON.stringify({ ...value, summary: bad })), { code: 'invalid_request' });
  }
});

test('exact UTF-8 bytes determine digest and immutable ref conflicts', () => {
  const value = freezePersonalDraft(draft());
  assert.notEqual(value.ref.sha256, manifestSha256(`${value.manifestJson}\n`));
  assert.throws(() => requireDecodedRef(value.ref, decodeManifest(value.manifestJson.replace('Discovery', 'Changed'))), { code: 'expert_version_conflict' });
  assert.throws(() => readExpertRef({ ...value.ref, sha256: 'A'.repeat(64) }), { code: 'invalid_request' });
});

test('draft identity is stable and invalid role content is rejected at save', () => {
  const previous = draft();
  const { updatedAt: _updatedAt, ...input } = previous;
  assert.equal(readDraftInput(input, previous).expertId, 'pm');
  assert.throws(() => readDraftInput({ expertId: 'other', version: '2', title: 'PM', roleLabel: 'PM', summary: 'Summary', scenarios: [], behavior }, previous), { code: 'invalid_request' });
  assert.throws(() => readDraftInput({ version: '1', title: 'PM', roleLabel: 'PM', summary: 'Summary', scenarios: [],
    behavior: { ...behavior, identity: 'apiKey=abcdef' } }), { code: 'invalid_request' });
});

test('role-v2 freezes instructions verbatim without behavior and uses title as roleLabel', () => {
  const value = readDraftInput({ version: '1', title: 'Product manager', roleLabel: 'ignored', summary: 'Discovery',
    instructions: 'Define outcomes, ask before acting, never invent facts.' });
  assert.equal(value.roleLabel, 'Product manager');
  assert.equal(value.behavior, undefined);
  const frozen = freezePersonalDraft(value);
  const parsed = JSON.parse(frozen.manifestJson) as Record<string, unknown>;
  assert.equal(parsed.compilerVersion, 'dsh-connect-role-v2');
  assert.equal(parsed.instructions, parsed.roleText);
  assert.equal('behavior' in parsed, false);
  assert.deepEqual(frozen.manifest.scenarios, []);
  assert.deepEqual(decodeManifest(frozen.manifestJson).manifest, frozen.manifest);
  assert.equal(readDraftInput({ version: '1', title: '字'.repeat(128), summary: 'S', instructions: 'Do X' }).roleLabel, '字'.repeat(128));
  assert.throws(() => readDraftInput({ version: '1', title: '字'.repeat(129), summary: 'S', instructions: 'Do X' }), { code: 'invalid_request' });
  // Legacy titles retain the 256-character card limit when roleLabel is separate.
  assert.equal(readDraftInput({ version: '1', title: '字'.repeat(129), roleLabel: 'PM', summary: 'S', behavior }).title.length, 129);
});

test('compiler branches reject mixed/unknown forms and exact roleText mismatches', () => {
  const v1 = JSON.parse(freezePersonalDraft(draft()).manifestJson) as Record<string, unknown>;
  assert.throws(() => decodeManifest(JSON.stringify({ ...v1, instructions: 'new' })), { code: 'invalid_request' });
  assert.throws(() => decodeManifest(JSON.stringify({ ...v1, roleText: 'tampered' })), { code: 'expert_version_conflict' });
  const v2 = JSON.parse(freezePersonalDraft(readDraftInput({ version: '1', title: 'PM', roleLabel: 'PM', summary: 'S', instructions: 'Do X' })).manifestJson) as Record<string, unknown>;
  assert.throws(() => decodeManifest(JSON.stringify({ ...v2, behavior })), { code: 'invalid_request' });
  assert.throws(() => decodeManifest(JSON.stringify({ ...v2, roleText: 'different' })), { code: 'expert_version_conflict' });
  assert.throws(() => decodeManifest(JSON.stringify({ ...v2, compilerVersion: 'dsh-connect-role-v3' })), { code: 'expert_unsupported_host' });
  assert.throws(() => readDraftInput({ version: '1', title: 'PM', roleLabel: 'PM', summary: 'S', behavior, instructions: 'both' }), { code: 'invalid_request' });
});

test('legacy draft instructions merge only at edit time and save converts to role-v2', () => {
  const previous = draft();
  assert.equal(draftInstructions(previous), compileRoleV1(previous.roleLabel, previous.behavior!));
  const { updatedAt: _updatedAt, ...legacyInput } = previous;
  assert.deepEqual(readDraftInput(legacyInput).behavior, previous.behavior);
  const { behavior: _legacyBehavior, ...v2Input } = legacyInput;
  const converted = readDraftInput({ ...v2Input, instructions: draftInstructions(previous) });
  assert.equal(converted.behavior, undefined);
  assert.equal(freezePersonalDraft(converted).manifest.instructions, draftInstructions(previous));
});

test('role-v2 final duplicated instructions must fit serialized UTF-8 manifest', () => {
  const make = (instructions: string) => readDraftInput({ version: '1', title: 'PM', summary: 'S', instructions });
  const short = freezePersonalDraft(make('a'.repeat(31_000)));
  assert.ok(Buffer.byteLength(short.manifestJson, 'utf8') <= 64 * 1024);
  assert.throws(() => freezePersonalDraft(make('a'.repeat(33_000))), { code: 'payload_too_large' });
  assert.throws(() => freezePersonalDraft(make('中'.repeat(11_000))), { code: 'payload_too_large' });
});
