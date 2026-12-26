import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { apply } from '../src/index.js';
import type { HostContext, HostModelController, SessionController, SessionFollowFrame, WebRoute } from '../src/host-api.js';
import { fixtureWorkspaceRegistry } from './workspace-fixture.js';

const metadata = JSON.stringify({ name: 'quality-mentor', expertType: 'agent', displayName: '质量导师',
  description: '审阅方案', profession: '质量顾问' });

function controller(): SessionController {
  return { async list() { return { items: [] }; }, async create() { return { sessionId: 'unused' }; },
    async events() { return { cursor: 0, records: [], hasMore: false }; },
    async prompt() { return { accepted: true }; },
    async projections() { return null; },
    async resolveAgent() { return { error: { code: 'session/not-found', message: 'not found' } }; },
    cancel() { return { accepted: true }; }, async *follow(): AsyncGenerator<SessionFollowFrame, void, unknown> {},
  };
}

function modelController(catalogFailure: () => unknown = () => undefined, defaultAvailable: () => boolean = () => true): HostModelController {
  return {
    async catalog() {
      const failure = catalogFailure();
      if (failure) throw failure;
      return { default: { provider: 'test', model: 'test-model', reasoningEffort: 'high' },
        routableProviders: ['test'], groups: [{ id: 'test', name: 'Test provider', models: [
          ...(defaultAvailable() ? [{ id: 'test-model', name: 'Test model' }] : []),
          { id: 'other-model', name: 'Other model' },
        ] }], failures: [{ id: 'broken', name: 'Broken provider', message: 'secret provider detail' }] };
    },
  };
}

async function invoke(route: WebRoute, endpoint: string, payload: unknown, principal: 'owner' | 'remote'): Promise<{ ok: boolean; value?: unknown; error?: { code: string; message: string } }> {
  const req = Object.assign(Readable.from([JSON.stringify({ type: 'client-request', rpcId: 'rpc-one', method: endpoint, payload })]),
    { method: 'POST', url: `/dsh-connect/${endpoint}`, headers: { 'content-type': 'application/json' }, aborted: false,
      principal }) as unknown as IncomingMessage;
  let body = '';
  const res = { writeHead() {}, end(value?: string) { body = value ?? ''; } } as unknown as ServerResponse;
  await route.handler(req, res);
  return (JSON.parse(body) as { result: { ok: boolean; value?: unknown; error?: { code: string; message: string } } }).result;
}

test('new AI expert RPC is Owner-only, strict and isolated from legacy installation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsc-creation-rpc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previousHome = process.env.DSH_HOME;
  const previousState = process.env.DSH_CONNECT_STATE_FILE;
  const previousAvatarRoot = process.env.DSH_CONNECT_EXPERT_AVATAR_ROOT;
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    if (previousState === undefined) delete process.env.DSH_CONNECT_STATE_FILE;
    else process.env.DSH_CONNECT_STATE_FILE = previousState;
    if (previousAvatarRoot === undefined) delete process.env.DSH_CONNECT_EXPERT_AVATAR_ROOT;
    else process.env.DSH_CONNECT_EXPERT_AVATAR_ROOT = previousAvatarRoot;
  });
  process.env.DSH_HOME = root;
  process.env.DSH_CONNECT_STATE_FILE = join(root, 'connector.json');
  process.env.DSH_CONNECT_EXPERT_AVATAR_ROOT = join(process.cwd(), 'assets', 'expert-avatars', 'v1');
  let route: WebRoute | undefined;
  let catalogFailure: unknown;
  let defaultAvailable = true;
  const warnings: string[] = [];
  const selections: { provider: string; model: string; reasoningEffort?: string }[] = [];
  const ctx: HostContext = {
    sessionController: controller(),
    modelController: modelController(() => catalogFailure, () => defaultAvailable),
    llm: { listProviders: () => [], async listModels() { return []; }, async resolveCallConfig() { return {}; } },
    workspaceRegistry: fixtureWorkspaceRegistry(),
    connection: { admit(req) { return { peer: { principal: { kind: (req as unknown as { principal: string }).principal } } }; } },
    webServer: { register(value) { route = value; return () => {}; } },
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test', model: 'test-model', reasoningEffort: 'high' }) };
      if (name !== 'agents') return undefined;
      return { async create(options: { agentOptions: { provider: string; model: string; reasoningEffort?: string };
        setup: (context: { tools: { guard(block: () => string): () => void } }) => void }) {
        selections.push({ provider: options.agentOptions.provider, model: options.agentOptions.model,
          ...(options.agentOptions.reasoningEffort === undefined ? {} : { reasoningEffort: options.agentOptions.reasoningEffort }) });
        options.setup({ tools: { guard: () => () => {} } });
        return { agent: { followup() {}, async whenIdle() {}, cancel() {}, session: { snapshotEvents: () => [
          { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `\`\`\`json\n${metadata}\n\`\`\`\n\`\`\`markdown\n# Role\n\`\`\`` }] } } },
          { type: 'turn/end', data: { reason: { kind: 'completed' } } },
        ] } }, async dispose() {} };
      } };
    },
    provide() {}, effect() {}, logger: { warn(message) { warnings.push(String(message)); } },
  };
  apply(ctx);
  assert.ok(route);
  const modelCatalog = await invoke(route, 'expert.creation.model', {}, 'owner');
  assert.equal(modelCatalog.ok, true);
  assert.deepEqual(modelCatalog.value, {
    default: { provider: 'test', model: 'test-model', reasoningEffort: 'high' },
    options: [
      { provider: 'test', providerName: 'Test provider', model: 'test-model', modelName: 'Test model', available: true },
      { provider: 'test', providerName: 'Test provider', model: 'other-model', modelName: 'Other model', available: true },
    ],
    unavailableProviders: [{ id: 'broken', name: 'Broken provider' }],
  });
  assert.equal(JSON.stringify(modelCatalog).includes('secret provider detail'), false);
  defaultAvailable = false;
  const fallbackCatalog = await invoke(route, 'expert.creation.model', {}, 'owner');
  assert.deepEqual((fallbackCatalog.value as { options: unknown[] }).options[0], {
    provider: 'test', providerName: 'test', model: 'test-model', modelName: 'test-model', available: false,
  });
  defaultAvailable = true;

  catalogFailure = Object.assign(new Error('model catalog exposed api_key=do-not-forward'), { code: 'invalid_request' });
  const failedCatalog = await invoke(route, 'expert.creation.model', {}, 'owner');
  assert.equal(failedCatalog.ok, false);
  assert.equal(failedCatalog.error?.code, 'model_unavailable');
  const failedStart = await invoke(route, 'expert.creation.start', {
    requestId: 'request-catalog', description: 'Design a quality mentor', provider: 'test', model: 'test-model',
  }, 'owner');
  assert.equal(failedStart.ok, false);
  assert.equal(failedStart.error?.code, 'model_unavailable');
  assert.equal(JSON.stringify([failedCatalog, failedStart, warnings]).includes('do-not-forward'), false);
  catalogFailure = undefined;

  const invalidDescription = await invoke(route, 'expert.creation.start', {
    requestId: 'request-invalid', description: '', provider: 'test', model: 'test-model',
  }, 'owner');
  assert.equal(invalidDescription.ok, false);
  assert.equal(invalidDescription.error?.code, 'invalid_request');
  const unavailable = await invoke(route, 'expert.creation.start', {
    requestId: 'request-123', description: 'Design a quality mentor', provider: 'test', model: 'missing-model',
  }, 'owner');
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error?.code, 'model_unavailable');
  for (const [requestId, provider, model] of [
    ['request-other', 'test', 'other-model'], ['request-default', 'test', 'test-model'],
  ] as const) {
    const started = await invoke(route, 'expert.creation.start', {
      requestId, description: 'Design a quality mentor', provider, model,
    }, 'owner');
    assert.equal(started.ok, true);
    const jobId = (started.value as { jobId: string }).jobId;
    let done = false;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const status = await invoke(route, 'expert.creation.status', { jobId }, 'owner');
      if ((status.value as { status: string }).status !== 'running') {
        assert.equal((status.value as { status: string }).status, 'done');
        done = true;
        break;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(done, true, 'generation RPC must settle');
  }
  assert.deepEqual(selections, [{ provider: 'test', model: 'other-model' },
    { provider: 'test', model: 'test-model', reasoningEffort: 'high' }]);
  const defaultPreview = await invoke(route, 'expert.avatar.default.get', {
    name: 'quality-mentor', displayName: '质量导师',
  }, 'owner');
  assert.equal(defaultPreview.ok, true);
  assert.deepEqual(defaultPreview.value, {
    source: 'default', revision: (defaultPreview.value as { revision: string }).revision,
    text: '质', backgroundColor: (defaultPreview.value as { backgroundColor: string }).backgroundColor,
    foregroundColor: (defaultPreview.value as { foregroundColor: string }).foregroundColor,
    genderPresentation: 'unspecified',
  });
  assert.match((defaultPreview.value as { revision: string }).revision, /^default-1-[0-9a-f]{16}$/);
  assert.equal((await invoke(route, 'expert.avatar.default.get', {
    name: 'quality-mentor', displayName: '质量导师',
  }, 'remote')).error?.code, 'remote-access/denied');
  for (const input of [{ name: 'quality-mentor' }, { name: 'Quality', displayName: '质量导师' },
    { name: 'quality-mentor', displayName: ' ' }, { name: 'quality-mentor', displayName: '质量导师', extra: true }]) {
    assert.equal((await invoke(route, 'expert.avatar.default.get', input, 'owner')).error?.code, 'invalid_request');
  }

  const payload = { pluginJson: metadata, agentMd: '# Role' };
  const rejected = await invoke(route, 'expert.creation.save', payload, 'remote');
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error?.code, 'remote-access/denied');
  const invalid = await invoke(route, 'expert.creation.save', { ...payload, install: true }, 'owner');
  assert.equal(invalid.ok, false);
  const saved = await invoke(route, 'expert.creation.save', payload, 'owner');
  assert.equal(saved.ok, true);
  assert.equal((saved.value as { name: string }).name, 'quality-mentor');
  assert.equal((saved.value as { avatar: { status: string } }).avatar.status, 'default');
  assert.deepEqual((saved.value as { defaultAvatar: unknown }).defaultAvatar, defaultPreview.value);
  const listed = await invoke(route, 'expert.creation.list', {}, 'owner');
  assert.equal((listed.value as { items: unknown[] }).items.length, 1);
  const role = await readFile(join(root, 'dsh-connect', 'generated-experts', 'quality-mentor', 'agents', 'agent.md'), 'utf8');
  assert.equal(role, '# Role');
  const large = await invoke(route, 'expert.creation.save', {
    pluginJson: metadata.replace('quality-mentor', 'long-mentor'),
    agentMd: '# ' + 'a'.repeat(64 * 1024 - 2),
  }, 'owner');
  assert.equal(large.ok, true, 'a valid 64 KiB role must fit its Owner RPC envelope');
  for (const endpoint of ['expert.draft.upsert', 'expert.personal.save', 'expert.draft.prepare',
    'expert.submission.submit', 'expert.catalog.list', 'expert.catalog.install', 'expert.local.list',
    'expert.session.prompt'] as const) {
    const result = await invoke(route, endpoint, {}, 'owner');
    assert.equal(result.ok, false, `${endpoint} must not reach legacy storage or Server`);
    assert.equal(result.error?.code, 'method_not_supported');
    const unauthorized = await invoke(route, endpoint, {}, 'remote');
    assert.equal(unauthorized.error?.code, 'remote-access/denied');
  }
  const detail = await invoke(route, 'expert.creation.get', { name: 'quality-mentor' }, 'owner');
  assert.equal((detail.value as { agentMd: string }).agentMd, '# Role');
  assert.equal((detail.value as { avatar: { status: string } }).avatar.status, 'default');
  assert.deepEqual((detail.value as { defaultAvatar: unknown }).defaultAvatar, defaultPreview.value);

  const defaultAvatar = await invoke(route, 'expert.avatar.get', { name: 'quality-mentor' }, 'owner');
  assert.equal(defaultAvatar.ok, true);
  assert.equal((defaultAvatar.value as { status: string }).status, 'default');
  const avatarValue = (defaultAvatar.value as { status: string; avatar: Record<string, unknown> }).avatar;
  assert.equal(avatarValue.source, 'default');
  assert.equal(avatarValue.text, '质');
  assert.equal(avatarValue.genderPresentation, 'unspecified');
  assert.match(String(avatarValue.revision), /^default-1-[0-9a-f]{16}$/);
  assert.equal(JSON.stringify(defaultAvatar).includes('# Role'), false);
  assert.equal(JSON.stringify(defaultAvatar).includes(root), false);
  assert.equal((await invoke(route, 'expert.avatar.get', { name: 'quality-mentor' }, 'remote')).error?.code, 'remote-access/denied');
  for (const payload of [{}, { name: 'Quality' }, { name: 'quality-mentor', extra: true }]) {
    assert.equal((await invoke(route, 'expert.avatar.get', payload, 'owner')).error?.code, 'invalid_request');
  }
  assert.equal((await invoke(route, 'expert.avatar.get', { name: 'missing-expert' }, 'owner')).error?.code, 'not_found');

  const builtin = await invoke(route, 'expert.avatar.builtin.list', {}, 'owner');
  assert.equal(builtin.ok, true);
  const catalog = builtin.value as { catalogRevision: string; items: { assetId: string; revision: string; genderPresentation: string; dataUrl: string }[]; unavailable: string[] };
  assert.match(catalog.catalogRevision, /^[a-f0-9]{64}$/);
  assert.equal(catalog.items.length, 24);
  assert.equal(catalog.items.filter((item) => item.genderPresentation === 'male').length, 12);
  assert.equal(catalog.items.filter((item) => item.genderPresentation === 'female').length, 12);
  assert.deepEqual(catalog.unavailable, []);
  assert.ok(catalog.items.every((item) => item.dataUrl.startsWith('data:image/png;base64,')));
  assert.equal(JSON.stringify(builtin).includes(root), false);
  assert.equal((await invoke(route, 'expert.avatar.builtin.list', {}, 'remote')).error?.code, 'remote-access/denied');
  assert.equal((await invoke(route, 'expert.avatar.builtin.list', { extra: true }, 'owner')).error?.code, 'invalid_request');

  const first = catalog.items[0]!;
  const second = catalog.items[1]!;
  const firstDraft = { source: 'builtin', assetId: first.assetId, revision: first.revision };
  const secondDraft = { source: 'builtin', assetId: second.assetId, revision: second.revision };
  const avatarPluginJson = metadata.replace('quality-mentor', 'avatar-mentor');
  const avatarDefaultPreview = await invoke(route, 'expert.avatar.default.get', {
    name: 'avatar-mentor', displayName: '质量导师',
  }, 'owner');
  assert.equal(avatarDefaultPreview.ok, true);
  const defaultDraft = { source: 'default',
    revision: (avatarDefaultPreview.value as { revision: string }).revision };

  for (const invalidAvatar of [null, {}, { source: 'upload', revision: 'x' }, { source: 'default' },
    { source: 'default', revision: defaultDraft.revision, assetId: first.assetId },
    { source: 'builtin', assetId: first.assetId },
    { source: 'builtin', assetId: first.assetId, revision: first.revision, extra: true },
    { source: 'builtin', assetId: '../quality-male', revision: first.revision }]) {
    const result = await invoke(route, 'expert.creation.save', {
      pluginJson: avatarPluginJson, agentMd: '# Avatar role', avatar: invalidAvatar,
    }, 'owner');
    assert.equal(result.error?.code, 'invalid_request');
    assert.equal(JSON.stringify(result).includes(root), false);
  }
  const unknownAvatar = await invoke(route, 'expert.creation.save', {
    pluginJson: avatarPluginJson, agentMd: '# Avatar role',
    avatar: { source: 'builtin', assetId: 'unknown-avatar', revision: first.revision },
  }, 'owner');
  assert.equal(unknownAvatar.error?.code, 'not_found');
  assert.equal(JSON.stringify(unknownAvatar).includes(root), false);
  const changedPreview = await invoke(route, 'expert.creation.save', {
    pluginJson: avatarPluginJson, agentMd: '# Avatar role',
    avatar: { ...firstDraft, revision: '0'.repeat(64) },
  }, 'owner');
  assert.equal(changedPreview.error?.code, 'conflict');
  assert.equal(changedPreview.error?.message, 'Avatar changed since preview');
  assert.equal((await invoke(route, 'expert.creation.save', {
    pluginJson: avatarPluginJson, agentMd: '# Avatar role', avatar: firstDraft,
  }, 'remote')).error?.code, 'remote-access/denied');

  const avatarSaved = await invoke(route, 'expert.creation.save', {
    pluginJson: avatarPluginJson, agentMd: '# Avatar role', avatar: firstDraft,
  }, 'owner');
  assert.equal(avatarSaved.ok, true);
  const avatarSavedValue = avatarSaved.value as {
    avatar: { status: string; avatar: { revision: string; assetId?: string } }; defaultAvatar: unknown;
  };
  assert.equal(avatarSavedValue.avatar.status, 'ready');
  assert.equal(avatarSavedValue.avatar.avatar.assetId, first.assetId);
  assert.equal(avatarSavedValue.avatar.avatar.revision, first.revision);
  assert.deepEqual(avatarSavedValue.defaultAvatar, avatarDefaultPreview.value);

  const avatarDetail = await invoke(route, 'expert.creation.get', { name: 'avatar-mentor' }, 'owner');
  assert.equal(avatarDetail.ok, true);
  const avatarDetailValue = avatarDetail.value as {
    revision: string; agentMd: string;
    avatar: { status: string; avatar: { revision: string; assetId?: string } }; defaultAvatar: unknown;
  };
  assert.equal(avatarDetailValue.agentMd, '# Avatar role');
  assert.equal(avatarDetailValue.avatar.status, 'ready');
  assert.equal(avatarDetailValue.avatar.avatar.revision, first.revision);
  assert.deepEqual(avatarDetailValue.defaultAvatar, avatarDefaultPreview.value);

  const updateBase = {
    name: 'avatar-mentor', expectedRevision: avatarDetailValue.revision,
    pluginJson: avatarPluginJson, agentMd: '# Revised avatar role',
  };
  for (const invalidUpdate of [
    { ...updateBase, avatar: secondDraft },
    { ...updateBase, expectedAvatarRevision: first.revision },
    { ...updateBase, avatar: secondDraft, expectedAvatarRevision: 'not-a-revision' },
    { ...updateBase, avatar: secondDraft, expectedAvatarRevision: first.revision, extra: true },
  ]) {
    assert.equal((await invoke(route, 'expert.creation.update', invalidUpdate, 'owner')).error?.code, 'invalid_request');
  }

  // Omitting avatar preserves it byte-for-byte and advances only the content revision/token.
  const contentUpdated = await invoke(route, 'expert.creation.update', updateBase, 'owner');
  assert.equal(contentUpdated.ok, true);
  const contentUpdatedValue = contentUpdated.value as {
    revision: string; avatarRevision: string | null;
    avatar: { status: string; avatar: { revision: string; assetId?: string } }; defaultAvatar: unknown;
  };
  assert.notEqual(contentUpdatedValue.revision, avatarDetailValue.revision);
  assert.equal(contentUpdatedValue.avatarRevision, first.revision);
  assert.equal(contentUpdatedValue.avatar.avatar.revision, first.revision);
  assert.equal(contentUpdatedValue.avatar.avatar.assetId, first.assetId);
  assert.deepEqual(contentUpdatedValue.defaultAvatar, avatarDefaultPreview.value);

  const avatarOnly = await invoke(route, 'expert.creation.update', {
    ...updateBase, expectedRevision: contentUpdatedValue.revision,
    avatar: secondDraft, expectedAvatarRevision: first.revision,
  }, 'owner');
  assert.equal(avatarOnly.ok, true);
  const avatarOnlyValue = avatarOnly.value as {
    revision: string; avatarRevision: string | null; avatar: { status: string };
  };
  assert.equal(avatarOnlyValue.revision, contentUpdatedValue.revision);
  assert.equal(avatarOnlyValue.avatarRevision, second.revision);
  assert.equal(avatarOnlyValue.avatar.status, 'ready');

  const staleAvatar = await invoke(route, 'expert.creation.update', {
    ...updateBase, expectedRevision: contentUpdatedValue.revision,
    avatar: secondDraft, expectedAvatarRevision: first.revision,
  }, 'owner');
  assert.equal(staleAvatar.error?.code, 'conflict');
  assert.equal(staleAvatar.error?.message, 'Avatar changed since preview');

  const restored = await invoke(route, 'expert.creation.update', {
    ...updateBase, expectedRevision: contentUpdatedValue.revision,
    avatar: defaultDraft, expectedAvatarRevision: second.revision,
  }, 'owner');
  assert.equal(restored.ok, true);
  const restoredValue = restored.value as {
    revision: string; avatarRevision: string | null;
    avatar: { status: string; avatar: unknown }; defaultAvatar: unknown;
  };
  assert.equal(restoredValue.revision, contentUpdatedValue.revision);
  assert.equal(restoredValue.avatarRevision, null);
  assert.equal(restoredValue.avatar.status, 'default');
  assert.deepEqual(restoredValue.avatar.avatar, avatarDefaultPreview.value);
  assert.deepEqual(restoredValue.defaultAvatar, avatarDefaultPreview.value);

  const combined = await invoke(route, 'expert.creation.update', {
    ...updateBase, expectedRevision: contentUpdatedValue.revision, agentMd: '# Combined role',
    avatar: firstDraft, expectedAvatarRevision: null,
  }, 'owner');
  assert.equal(combined.ok, true);
  const combinedValue = combined.value as {
    revision: string; avatarRevision: string | null;
    avatar: { status: string; avatar: { revision: string; assetId?: string } };
  };
  assert.notEqual(combinedValue.revision, contentUpdatedValue.revision);
  assert.equal(combinedValue.avatarRevision, first.revision);
  assert.equal(combinedValue.avatar.status, 'ready');
  assert.equal(combinedValue.avatar.avatar.assetId, first.assetId);

  const staleContent = await invoke(route, 'expert.creation.update', {
    ...updateBase, expectedRevision: contentUpdatedValue.revision, agentMd: '# Combined role',
    avatar: firstDraft, expectedAvatarRevision: first.revision,
  }, 'owner');
  assert.equal(staleContent.error?.code, 'conflict');
  assert.equal(staleContent.error?.message, 'Expert changed since preview');
  const idempotent = await invoke(route, 'expert.creation.update', {
    ...updateBase, expectedRevision: combinedValue.revision, agentMd: '# Combined role',
    avatar: firstDraft, expectedAvatarRevision: first.revision,
  }, 'owner');
  assert.equal(idempotent.ok, true);
  assert.equal((idempotent.value as { revision: string }).revision, combinedValue.revision);
  assert.equal((idempotent.value as { avatarRevision: string }).avatarRevision, first.revision);
  assert.equal((await invoke(route, 'expert.creation.update', {
    ...updateBase, expectedRevision: combinedValue.revision, agentMd: '# Combined role',
    avatar: firstDraft, expectedAvatarRevision: first.revision,
  }, 'remote')).error?.code, 'remote-access/denied');
  assert.equal(await readFile(join(root, 'dsh-connect', 'generated-experts', 'avatar-mentor',
    'agents', 'agent.md'), 'utf8'), '# Combined role');
});
