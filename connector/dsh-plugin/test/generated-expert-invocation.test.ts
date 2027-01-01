import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { apply } from '../src/index.js';
import type { HostContext, SessionController, SessionFollowFrame, WebRoute } from '../src/host-api.js';
import { FileStateStore } from '../src/lib/file-state-store.js';
import { fixtureWorkspaceRegistry } from './workspace-fixture.js';

const metadata = JSON.stringify({ name: 'quality-mentor', expertType: 'agent', displayName: '质量导师',
  description: '审阅方案', profession: '质量顾问' });

type RpcResult = { ok: boolean; value?: unknown; error?: { code: string; message: string } };
type PreStep = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>;

function controller(): SessionController {
  return { async list() { return { items: [] }; }, async create() { return { sessionId: 'unused' }; },
    async events() { return { cursor: 0, records: [], hasMore: false }; },
    async prompt() { return { accepted: true }; },
    async projections() { return null; },
    async resolveAgent() { return { error: { code: 'session/not-found', message: 'not found' } }; },
    cancel() { return { accepted: true }; }, async *follow(): AsyncGenerator<SessionFollowFrame, void, unknown> {},
  };
}

async function invoke(route: WebRoute, endpoint: string, payload: unknown, principal: 'owner' | 'remote'): Promise<RpcResult> {
  const req = Object.assign(Readable.from([JSON.stringify({ type: 'client-request', rpcId: 'rpc-one', method: endpoint, payload })]),
    { method: 'POST', url: `/dsh-connect/${endpoint}`, headers: { 'content-type': 'application/json' }, aborted: false,
      principal }) as unknown as IncomingMessage;
  let body = '';
  const res = { writeHead() {}, end(value?: string) { body = value ?? ''; } } as unknown as ServerResponse;
  await route.handler(req, res);
  return (JSON.parse(body) as { result: RpcResult }).result;
}

interface FakeHost {
  invoke(endpoint: string, payload: unknown, principal?: 'owner' | 'remote'): Promise<RpcResult>;
  preStep(messages: readonly unknown[]): Promise<unknown>;
  preStepOptions: unknown;
  resolved: string[];
}

/** A Host double with a real generated-expert directory and a minimal Skill registry. */
async function host(t: TestContext, options: { skills: boolean; listen: boolean }): Promise<FakeHost> {
  const root = await mkdtemp(join(tmpdir(), 'dsc-invocation-'));
  const stateFile = join(root, 'connector.json');
  const previousHome = process.env.DSH_HOME;
  const previousState = process.env.DSH_CONNECT_STATE_FILE;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    if (previousState === undefined) delete process.env.DSH_CONNECT_STATE_FILE;
    else process.env.DSH_CONNECT_STATE_FILE = previousState;
    // apply() persists Host diagnostics in the background; drain that queue before removing its directory.
    await new FileStateStore(stateFile).all();
    await rm(root, { recursive: true, force: true });
  });
  process.env.DSH_HOME = root;
  process.env.DSH_CONNECT_STATE_FILE = stateFile;
  let route: WebRoute | undefined;
  const listeners: { name: string; listener: PreStep; options: unknown }[] = [];
  const providers: { name: string; list(lookup: unknown): Promise<unknown>; get(candidate: unknown, lookup: unknown): Promise<unknown> }[] = [];
  const resolved: string[] = [];
  const skills = {
    registerProvider(create: (control: { signal: AbortSignal; invalidate(): void }) => typeof providers[number]): () => void {
      providers.push(create({ signal: new AbortController().signal, invalidate() {} }));
      return () => {};
    },
    async get(name: string, lookup: unknown): Promise<unknown> {
      resolved.push(name);
      for (const provider of providers) {
        const listed = await provider.list(lookup) as { candidates: readonly { name: string }[] };
        const candidate = listed.candidates.find((item) => item.name === name);
        if (candidate !== undefined) return provider.get(candidate, lookup);
      }
      return undefined;
    },
  };
  const ctx: HostContext = {
    sessionController: controller(),
    modelController: {
      async catalog() {
        return { default: { provider: 'test', model: 'test-model' }, routableProviders: [], groups: [], failures: [] };
      },
    },
    llm: { listProviders: () => [], async listModels() { return []; }, async resolveCallConfig() { return {}; } },
    workspaceRegistry: fixtureWorkspaceRegistry(),
    connection: { admit(req) { return { peer: { principal: { kind: (req as unknown as { principal: string }).principal } } }; } },
    webServer: { register(value) { route = value; return () => {}; } },
    get(name) {
      if (name === 'skills') return options.skills ? skills : undefined;
      if (name === 'workingDirectory') return { get: () => '/work' };
      return undefined;
    },
    ...(options.listen ? { on(name: string, listener: (...args: never[]) => unknown, listenerOptions?: { prepend?: boolean }) {
      listeners.push({ name, listener: listener as unknown as PreStep, options: listenerOptions });
      return () => {};
    } } : {}),
    provide() {}, effect(register) { register(); }, logger: { warn() {} },
  };
  apply(ctx);
  assert.ok(route);
  const registered = route;
  const guard = listeners.find((entry) => entry.name === 'agent/pre-step' && (entry.options as { prepend?: boolean } | undefined)?.prepend === true);
  return {
    invoke: (endpoint, payload, principal = 'owner') => invoke(registered, endpoint, payload, principal),
    preStep(messages) {
      assert.ok(guard, 'the model-boundary guard must be registered ahead of DSH skill injection');
      const agent = { id: 'session-1', session: { id: 'session-1', header: { cwd: '/work' } } };
      return guard.listener({ agent, messages, signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages }));
    },
    preStepOptions: guard?.options,
    resolved,
  };
}

const user = (text: string, attachments: readonly { readonly type: string }[] = []) => ({
  role: 'user', source: { kind: 'user' }, content: [...attachments, { type: 'text', text }],
});
const injected = (name: string) => ({ role: 'user', source: { kind: 'skill-invocation', name }, content: [{ type: 'text', text: '<skill_content />' }] });

test('pre-send check is Owner-only, strict, and answers changed, unavailable or invalid without leaking detail', async (t) => {
  const fake = await host(t, { skills: true, listen: true });
  assert.equal((await fake.invoke('expert.creation.save', { pluginJson: metadata, agentMd: '# Role' })).ok, true);
  const detail = await fake.invoke('expert.creation.get', { name: 'quality-mentor' });
  const revision = (detail.value as { revision: string }).revision;
  assert.match(revision, /^[a-f0-9]{64}$/);

  assert.deepEqual((await fake.invoke('expert.invocation.check', { name: 'quality-mentor', revision })).value, { revision });
  assert.deepEqual(fake.resolved, [`dshc-expert-quality-mentor-${revision.slice(0, 12)}`]);
  assert.equal((await fake.invoke('expert.invocation.check', { name: 'quality-mentor', revision }, 'remote')).error?.code, 'remote-access/denied');
  const changed = await fake.invoke('expert.invocation.check', { name: 'quality-mentor', revision: 'b'.repeat(64) });
  assert.equal(changed.error?.code, 'expert_changed');
  const missing = await fake.invoke('expert.invocation.check', { name: 'missing-expert', revision });
  assert.equal(missing.error?.code, 'expert_unavailable');
  for (const payload of [{ name: 'Quality', revision }, { name: 'quality-mentor', revision: 'short' },
    { name: 'quality-mentor', revision, extra: true }, { name: 'quality-mentor' }]) {
    assert.equal((await fake.invoke('expert.invocation.check', payload)).error?.code, 'invalid_request');
  }
  assert.equal(JSON.stringify([changed, missing]).includes('Role'), false);
});

test('the model-boundary guard is prepended and only lets a step through when its expert was injected', async (t) => {
  const fake = await host(t, { skills: true, listen: true });
  await fake.invoke('expert.creation.save', { pluginJson: metadata, agentMd: '# Role' });
  const revision = (await fake.invoke('expert.creation.get', { name: 'quality-mentor' })).value as { revision: string };
  const gesture = `/dshc-expert-quality-mentor-${revision.revision.slice(0, 12)}`;
  const name = gesture.slice(1);
  assert.deepEqual(fake.preStepOptions, { prepend: true });

  const entered = await fake.preStep([user(`${gesture} 审阅方案`), injected(name)]);
  assert.deepEqual(entered, { kind: 'enter', messages: [user(`${gesture} 审阅方案`), injected(name)] });
  assert.deepEqual((await fake.invoke('expert.invocation.status', { sessionId: 'session-1' })).value, { rejected: null });

  const attachmentOnly = await fake.preStep([user(gesture, [{ type: 'image' }, { type: 'file' }]), injected(name)]);
  assert.equal((attachmentOnly as { kind: string }).kind, 'enter');

  for (const [messages, reason] of [
    [[user(`${gesture} 审阅方案`)], 'not-injected'],
    [[user(`${gesture} 审阅方案`), injected('another-skill')], 'not-injected'],
    [[user('/dshc-expert-invalid 审阅方案'), injected(name)], 'malformed'],
    [[user(gesture), injected(name)], 'malformed'],
    [[user(`${gesture} 审阅 ${gesture} 再审阅`), injected(name)], 'ambiguous'],
  ] as const) {
    assert.deepEqual(await fake.preStep(messages), { kind: 'reject' }, `expected ${reason}`);
    const status = await fake.invoke('expert.invocation.status', { sessionId: 'session-1' });
    assert.equal((status.value as { rejected: { reason: string } }).rejected.reason, reason);
  }

  // A later accepted invocation retires the explanation; dismissal retires it too.
  assert.equal((await fake.preStep([user(`${gesture} 审阅方案`), injected(name)]) as { kind: string }).kind, 'enter');
  assert.deepEqual((await fake.invoke('expert.invocation.status', { sessionId: 'session-1' })).value, { rejected: null });
  await fake.preStep([user(`${gesture} 审阅方案`)]);
  assert.equal((await fake.invoke('expert.invocation.dismiss', { sessionId: 'session-1' })).ok, true);
  assert.deepEqual((await fake.invoke('expert.invocation.status', { sessionId: 'session-1' })).value, { rejected: null });
  assert.equal((await fake.invoke('expert.invocation.status', { sessionId: '' })).error?.code, 'invalid_request');
  assert.equal((await fake.invoke('expert.invocation.status', { sessionId: 'session-1' }, 'remote')).error?.code, 'remote-access/denied');

  // An edited expert no longer resolves under the gesture the message carries.
  const updated = await fake.invoke('expert.creation.update', { name: 'quality-mentor', expectedRevision: revision.revision,
    pluginJson: metadata, agentMd: '# Role v2' });
  assert.equal(updated.ok, true);
  assert.deepEqual(await fake.preStep([user(`${gesture} 审阅方案`), injected(name)]), { kind: 'reject' });
  assert.equal(((await fake.invoke('expert.invocation.status', { sessionId: 'session-1' })).value as { rejected: { reason: string } }).rejected.reason, 'unavailable');
});

test('without a Skill registry the guard still refuses, and the pre-send check reports the expert unavailable', async (t) => {
  const fake = await host(t, { skills: false, listen: true });
  await fake.invoke('expert.creation.save', { pluginJson: metadata, agentMd: '# Role' });
  const revision = ((await fake.invoke('expert.creation.get', { name: 'quality-mentor' })).value as { revision: string }).revision;
  const gesture = `/dshc-expert-quality-mentor-${revision.slice(0, 12)}`;
  assert.deepEqual(await fake.preStep([user(`${gesture} 审阅方案`), injected(gesture.slice(1))]), { kind: 'reject' });
  const status = await fake.invoke('expert.invocation.status', { sessionId: 'session-1' });
  assert.equal((status.value as { rejected: { reason: string } }).rejected.reason, 'unavailable');
  assert.equal((await fake.invoke('expert.invocation.check', { name: 'quality-mentor', revision })).error?.code, 'expert_unavailable');
  // Ordinary messages never consult the guard.
  assert.deepEqual(await fake.preStep([user('普通消息')]), { kind: 'enter', messages: [user('普通消息')] });
});

test('a Host that cannot listen registers no guard and refuses the pre-send check', async (t) => {
  const fake = await host(t, { skills: true, listen: false });
  await fake.invoke('expert.creation.save', { pluginJson: metadata, agentMd: '# Role' });
  const revision = ((await fake.invoke('expert.creation.get', { name: 'quality-mentor' })).value as { revision: string }).revision;
  assert.equal((await fake.invoke('expert.invocation.check', { name: 'quality-mentor', revision })).error?.code, 'expert_unavailable');
});
