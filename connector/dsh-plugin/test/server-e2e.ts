import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import type { RawData } from 'ws';
import type {
  AskUserQuestionAnswer,
  HostMessageFeedbackItem,
  HostMessageFeedbackService,
  HostQueueItem,
  ModelSelection,
  RuntimeHostContext,
  SessionCreateRequest,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionPageRequest,
  SessionPromptRequest,
} from '../src/host-api.js';
import type { UnknownRecord } from '../src/types.js';
import { isRecord } from '../src/types.js';
import { FileStateStore } from '../src/lib/file-state-store.js';
import { ConnectorRuntime } from '../src/lib/runtime.js';
import { GeneratedExpertPresentation } from '../src/lib/generated-expert-presentation.js';
import type { GeneratedExpertService, GeneratedExpertSummary } from '../src/lib/host-session-adapter.js';
import { fixtureWorkspace, fixtureWorkspaceRegistry } from './workspace-fixture.js';

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const root = resolve(pluginDir, '../..');
const serverDir = join(root, 'server-rs');
// Only an E2E-specific URL may reuse an existing database. Ambient development
// settings must never make this suite read or write the developer's database.
const configuredDatabaseURL = process.env.DSH_CONNECT_E2E_DATABASE_URL ?? '';
if (configuredDatabaseURL && !/^postgres(?:ql)?:\/\//.test(configuredDatabaseURL)) {
  throw new Error('DSH_CONNECT_E2E_DATABASE_URL must be a PostgreSQL URL');
}
const temp = await mkdtemp(join(tmpdir(), 'dsh-connect-e2e-'));
let databaseURL = /^postgres(?:ql)?:\/\//.test(configuredDatabaseURL) ? configuredDatabaseURL : '';
let postgresContainer = '';
if (!databaseURL) {
  const started = await startTemporaryPostgres();
  databaseURL = started.dsn;
  postgresContainer = started.name;
}
const port = await availablePort();
const serverUrl = `http://127.0.0.1:${port}`;
const token = 'e2e-bootstrap-token-that-is-not-for-production';
const promptRequestId = `prompt-e2e-${Date.now()}-${process.pid}`;
const createRequestId = `create-e2e-${Date.now()}-${process.pid}`;
const mobilePromptRequestId = `mobile-prompt-e2e-${Date.now()}-${process.pid}`;
const mobileAttachmentPromptRequestId = `mobile-attachment-prompt-e2e-${Date.now()}-${process.pid}`;
const mobileCreateRequestId = `mobile-create-e2e-${Date.now()}-${process.pid}`;
const mobileModelRequestId = `mobile-model-e2e-${Date.now()}-${process.pid}`;
const mobileNewSessionModelRequestId = `mobile-new-session-model-e2e-${Date.now()}-${process.pid}`;
const mobileFeedbackPutRequestId = `mobile-feedback-put-e2e-${Date.now()}-${process.pid}`;
const mobileFeedbackDeleteRequestId = `mobile-feedback-delete-e2e-${Date.now()}-${process.pid}`;
const generatedExpertRevision = 'c'.repeat(64);
const generatedExpertRequestId = `mobile-generated-expert-e2e-${Date.now()}-${process.pid}`;
const existingSessionId = `existing-session-${Date.now()}-${process.pid}`;
// A prebuilt Rust Server can be selected without changing protocol assertions.
const configuredServerBinary = process.env.DSH_CONNECT_E2E_SERVER_BINARY ?? '';
const binary = configuredServerBinary
  ? resolve(root, configuredServerBinary)
  : join(serverDir, 'target', 'debug', process.platform === 'win32' ? 'dsh-connect-server.exe' : 'dsh-connect-server');
const serverConfigPath = join(temp, 'server.toml');
let server: ChildProcess | null = null;
let runtime: ConnectorRuntime | null = null;
let personalRuntime: ConnectorRuntime | null = null;
let pairedDeviceId: string | undefined;
let pairedPersonalDeviceId: string | undefined;
let mobileUserId = '';
const serverLog: string[] = [];

interface DevicesResponse {
  readonly devices: { readonly deviceId: string; readonly status: string }[];
}

interface SessionListResponse {
  readonly sessions: { readonly sessionId: string }[];
}

interface PromptResponse {
  readonly status: string;
  readonly requestId: string;
}

interface MobileFeedbackItem {
  readonly messageId: string;
  readonly rating: 'positive' | 'negative';
  readonly note?: string;
  readonly category?: string;
  readonly version: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

async function main(): Promise<void> {
  try {
    if (!configuredServerBinary) {
      execFileSync('cargo', ['build', '--locked', '-p', 'dsh-connect-server'], {
        cwd: serverDir,
        stdio: 'inherit',
      });
    }
    await writeFile(serverConfigPath, [
      `bootstrap_token = ${JSON.stringify(token)}`,
      `database_url = ${JSON.stringify(databaseURL)}`,
      `listen_addr = ${JSON.stringify(`127.0.0.1:${port}`)}`,
      `server_url = ${JSON.stringify(serverUrl)}`,
      'api_enabled = true',
      'run_migrations = true',
      'attachments_mode = "readwrite"',
      `attachment_dir = ${JSON.stringify(join(temp, 'attachments'))}`,
      'owner_email = "e2e-owner@example.com"',
      'owner_password = "e2e-owner-password-not-for-production"',
      'owner_name = "E2E Owner"',
      '',
    ].join('\n'));
    server = spawn(binary, ['--config', serverConfigPath], { env: { ...process.env } });
    server.stdout?.on('data', (data: Buffer) => serverLog.push(data.toString()));
    server.stderr?.on('data', (data: Buffer) => serverLog.push(data.toString()));
    const pairing = await waitForServer();
    const workspaceRoot = join(temp, 'workspace');
    await mkdir(workspaceRoot, { recursive: true });
    const attachmentPath = join(workspaceRoot, 'diagram.png');
    const attachmentBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    await writeFile(attachmentPath, attachmentBytes);
    const host = createHost(workspaceRoot, attachmentPath, attachmentBytes);
    const store = new FileStateStore(join(temp, 'connector-state.json'));
    const persist = store.setMany.bind(store);
    store.setMany = async (values) => {
      if (values.workspaces) await delay(200);
      return persist(values);
    };
    const generatedExpert: GeneratedExpertSummary = {
      name: 'e2e-reviewer', displayName: 'E2E 审查', description: '审查改动',
      profession: '工程师', revision: generatedExpertRevision,
      command: `/dshc-expert-e2e-reviewer-${generatedExpertRevision.slice(0, 12)}`,
    };
    const generatedExperts: GeneratedExpertService = {
      async list() {
        return { experts: [generatedExpert], unavailableCount: 0 };
      },
      async check(name, revision) {
        if (name !== generatedExpert.name || revision !== generatedExpertRevision) {
          throw Object.assign(new Error('Expert revision has changed'), { code: 'expert_changed' });
        }
        return { revision };
      },
      rejection: () => null,
    };
    runtime = new ConnectorRuntime({
      ctx: host.ctx,
      store,
      serverUrl,
      connectorVersion: '0.1.0-e2e',
      logger: { warn(...args: unknown[]) { serverLog.push(`connector: ${args.join(' ')}\n`); } },
      expertPresentation: new GeneratedExpertPresentation({
        async presentation() { return { displayName: 'E2E 质量导师', revision: 'a'.repeat(64) }; },
        subscribe() { return () => {}; },
      }),
      generatedExperts,
    });

    const challenge = await runtime.pairing.startPairing({ pairingCode: pairing.code, deviceName: 'E2E Desktop' });
    assert.equal(challenge.deviceId.startsWith('dev_'), true);
    // Authenticated-only control methods must not send a pre-pairing request
    // that disconnects the pending challenge.
    await assert.rejects(runtime.interactionAudience('ws-1'), { code: 'not_paired' });
    assert.equal(runtime.transport.connected, true);
    assert.equal(runtime.pairing.state, 'waiting_desktop_authorization');
    assert.equal(runtime.pairing.publicChallenge()?.deviceId, challenge.deviceId);
    const authorizing = runtime.authorize({
      workspaces: [{ id: 'ws-1', name: 'E2E Workspace', path: workspaceRoot }],
      scopes: ['read', 'prompt', 'cancel', 'approve'],
    });
    const deviceId = challenge.deviceId;
    pairedDeviceId = deviceId;
    let listed: SessionListResponse | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const current = await request<DevicesResponse>('/v1/devices');
      if (current.devices.find((device) => device.deviceId === deviceId)?.status === 'online') {
        // Issue a command before authorize() finishes its delayed grant write.
        listed = await request<SessionListResponse>(`/v1/sessions?deviceId=${deviceId}`);
        break;
      }
      await delay(10);
    }
    await authorizing;
    const pairingLogs = serverLog.join('');
    assert.equal(pairingLogs.includes(pairing.code), false, 'server logs must not contain the pairing code');
    assert.ok(listed, 'session.list must complete after pairing');
    assert.equal(listed.sessions[0]?.sessionId, existingSessionId);
    const devices = await request<DevicesResponse>('/v1/devices');
    assert.equal(devices.devices.find((device) => device.deviceId === deviceId)?.status, 'online');
    const createBody = { requestId: createRequestId, deviceId, workspaceId: 'ws-1' };
    const created = await request<{ readonly sessionId: string }>('/v1/sessions', {
      method: 'POST', body: createBody,
    });
    const sessionId = created.sessionId;
    assert.equal(sessionId, 'created-session');
    const createReplay = await request<{ readonly sessionId: string }>('/v1/sessions', {
      method: 'POST', body: createBody,
    });
    assert.deepEqual(createReplay, created);
    assert.equal(host.createCalls, 1, 'duplicate create requestId must not reach Host twice');

    const events = new EventClient(`${serverUrl.replace('http:', 'ws:')}/v1/events/ws?deviceId=${deviceId}&sessionId=${sessionId}&cursor=0`, token);
    await events.open();
    await events.waitFor((message) => message.kind === 'session.snapshot');

    const promptBody = {
      requestId: promptRequestId, deviceId, mode: 'queue',
      content: [{ type: 'text', text: 'Run the P0 integration test' }], clientTimeZone: 'Asia/Shanghai',
    };
    const accepted = await request<PromptResponse>(`/v1/sessions/${sessionId}/prompt`, { method: 'POST', body: promptBody });
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.requestId, promptRequestId);
    await events.waitFor((message) => message.kind === 'assistant.stream');
    await events.waitFor((message) => message.kind === 'session.event' && message.seq === 3);

    const replay = await request<PromptResponse>(`/v1/sessions/${sessionId}/prompt`, { method: 'POST', body: promptBody });
    assert.deepEqual(replay, accepted);
    assert.equal(host.promptCalls, 1, 'duplicate requestId must not reach Host twice');

    const page = await request<{ readonly items: { readonly event: { readonly sessionId: string } }[] }>(`/v1/sessions/${sessionId}/page?deviceId=${deviceId}&limit=50`);
    assert.equal(page.items[0]?.event.sessionId, sessionId);
    const cancelled = await request<{ readonly accepted: boolean }>(`/v1/sessions/${sessionId}/cancel`, {
      method: 'POST', body: { requestId: 'cancel-e2e-1', deviceId },
    });
    assert.equal(cancelled.accepted, true);
    events.close();
    await waitFor(() => host.followAborted(sessionId), 'Host unfollow after App disconnect');

    // The persisted device credential must authenticate a fresh outbound WSS.
    runtime.stop();
    await delay(150);
    await runtime.start();
    await waitFor(() => runtime?.transport.connected === true, 'Connector reconnect');
    const relisted = await request<SessionListResponse>(`/v1/sessions?deviceId=${deviceId}`);
    assert.equal(relisted.sessions.length, 2);

    // Mobile access comes only from the owner's user policy intersected with
    // the desktop's current grants; logging in a phone adds no permission.
    const mobileEmail = `e2e-mobile-${Date.now()}-${process.pid}@example.com`;
    const mobilePassword = 'e2e-mobile-password-not-for-production';
    const mobileUser = await request<{ readonly id: string }>('/v1/admin/users', {
      method: 'POST',
      body: {
        email: mobileEmail,
        displayName: 'E2E Mobile User',
        password: mobilePassword,
        role: 'member',
      },
    });
    mobileUserId = mobileUser.id;
    await request('/v1/admin/policies', {
      method: 'POST',
      body: {
        name: `E2E mobile policy ${Date.now()}-${process.pid}`,
        memberIds: [mobileUser.id],
        rules: [{ deviceId, workspaceIds: ['ws-1'], scopes: ['read', 'prompt', 'cancel', 'approve'] }],
      },
    });
    const phone = await mobileRequest<{ readonly accessToken: string }>('/v1/mobile/auth/login', '', {
      method: 'POST',
      body: {
        email: mobileEmail,
        password: mobilePassword,
        deviceName: 'E2E iPhone',
        platform: 'ios',
        appVersion: '0.1.0',
      },
    });
    const access = await mobileRequest<{
      readonly desktops: readonly {
        readonly deviceId: string;
        readonly availableWorkspaces: readonly { readonly id: string; readonly scopes?: readonly string[] }[];
        readonly availableScopes: readonly string[];
      }[];
    }>('/v1/mobile/access', phone.accessToken);
    const desktopAccess = access.desktops.find((desktop) => desktop.deviceId === deviceId);
    assert.ok(desktopAccess, 'user policy exposes the paired desktop');
    assert.ok(desktopAccess.availableWorkspaces.some((workspace) => workspace.id === 'ws-1'));
    assert.ok(desktopAccess.availableWorkspaces.find((workspace) => workspace.id === 'ws-1')?.scopes?.includes('prompt'));
    assert.ok(desktopAccess.availableScopes.includes('read'));
    assert.ok(desktopAccess.availableScopes.includes('prompt'));
    assert.ok(desktopAccess.availableScopes.includes('approve'));

    const priorOrdinaryPrompts = host.promptCalls;

    // Mobile selects a local AI-created expert by exact name/revision; the
    // Connector builds the command and Host admission still sees the raw token.
    const directory = await mobileRequest<{ readonly experts: readonly GeneratedExpertSummary[]; readonly unavailableCount: number }>(
      `/v1/mobile/devices/${deviceId}/generated-experts?workspaceId=ws-1`, phone.accessToken,
    );
    assert.deepEqual(directory, { experts: [generatedExpert], unavailableCount: 0 });
    const expertPromptBody = {
      requestId: generatedExpertRequestId, deviceId, workspaceId: 'ws-1', mode: 'queue',
      text: '请审查这段代码', expert: { name: 'e2e-reviewer', revision: generatedExpertRevision },
    };
    await mobileRequest(`/v1/mobile/sessions/${existingSessionId}/prompt`, phone.accessToken,
      { method: 'POST', body: expertPromptBody });
    assert.equal(host.promptCalls, priorOrdinaryPrompts + 1, 'expert prompt reaches Host exactly once');
    assert.deepEqual(host.prompts.at(-1)?.content, [{
      type: 'text', text: `/dshc-expert-e2e-reviewer-${generatedExpertRevision.slice(0, 12)} 请审查这段代码`,
    }]);
    await mobileRequest(`/v1/mobile/sessions/${existingSessionId}/prompt`, phone.accessToken,
      { method: 'POST', body: expertPromptBody });
    assert.equal(host.promptCalls, priorOrdinaryPrompts + 1, 'expert requestId replay must not reach Host twice');
    await assert.rejects(mobileRequest(`/v1/mobile/sessions/${existingSessionId}/prompt`, phone.accessToken, {
      method: 'POST',
      body: {
        requestId: `${generatedExpertRequestId}-changed`, deviceId, workspaceId: 'ws-1', mode: 'queue',
        text: '请审查这段代码', expert: { name: 'e2e-reviewer', revision: 'd'.repeat(64) },
      },
    }), /409 expert_changed/);
    assert.equal(host.promptCalls, priorOrdinaryPrompts + 1, 'changed expert must not reach Host admission');

    // An active, authorized phone is eligible even before its first poll. The
    // Host waterfall waits at Connector while either the local Owner panel or
    // the phone can decide this one shared request.
    const approval = host.requestApproval();
    type PendingApproval = { readonly interactionId: string; readonly kind: string; readonly sessionId: string;
      readonly createdAt: string; readonly expiresAt: string };
    let pendingApproval: PendingApproval | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const current = await mobileRequest<{ readonly interactions: readonly PendingApproval[] }>(
        '/v1/mobile/interactions', phone.accessToken,
      );
      pendingApproval = current.interactions.find((item) => item.kind === 'approval');
      if (pendingApproval) break;
      await delay(20);
    }
    assert.ok(pendingApproval, 'an authorized phone must receive the Host approval without a prior poll');
    assert.equal(pendingApproval.sessionId, existingSessionId);
    assert.equal(Date.parse(pendingApproval.expiresAt) - Date.parse(pendingApproval.createdAt), 599_000);
    assert.equal(host.approvalDesktopCalls, 0, 'native desktop waterfall must not bypass shared arbitration');
    const approvalDecision = await mobileRequest<{ readonly accepted: boolean; readonly interactionId: string }>(
      `/v1/mobile/interactions/${pendingApproval.interactionId}/decision`, phone.accessToken,
      { method: 'POST', body: { requestId: `approval-e2e-${Date.now()}-${process.pid}`, decision: 'allow-once' } },
    );
    assert.equal(approvalDecision.accepted, true);
    assert.equal(approvalDecision.interactionId, pendingApproval.interactionId);
    assert.equal(await approval, 'allowed-once');
    assert.equal(host.approvalDesktopCalls, 0, 'a phone decision must not also open a desktop approval');
    const afterApproval = await mobileRequest<{ readonly interactions: readonly PendingApproval[] }>(
      '/v1/mobile/interactions', phone.accessToken,
    );
    assert.ok(!afterApproval.interactions.some((item) => item.interactionId === pendingApproval.interactionId),
      'a consumed interaction must not remain answerable');

    const subagentApproval = host.requestSubagentApproval();
    let subagentPending: PendingApproval | undefined;
    await waitFor(async () => {
      const list = await mobileRequest<{ readonly interactions: readonly PendingApproval[] }>(
        '/v1/mobile/interactions', phone.accessToken,
      );
      subagentPending = list.interactions.find((item) => item.kind === 'approval'
        && item.sessionId === 'e2e-subagent-session');
      return subagentPending !== undefined;
    }, 'phone receives a subagent approval through its root workspace');
    assert.ok(subagentPending);
    await mobileRequest(
      `/v1/mobile/interactions/${subagentPending.interactionId}/decision`, phone.accessToken,
      { method: 'POST', body: {
        requestId: `subagent-approval-e2e-${Date.now()}-${process.pid}`, decision: 'allow-once',
      } },
    );
    assert.equal(await subagentApproval, 'allowed-once');
    assert.equal(host.approvalDesktopCalls, 0, 'subagent phone decision must not open the native answerer');

    // DSH 0.4 fixed/persistent permission approvals use the question waterfall.
    // Their minimal action metadata must survive Server projection, and the
    // exact selected label must round-trip without opening the native chain.
    const fixedApproval = host.requestFixedApproval();
    type PendingFixedApproval = PendingApproval & {
      readonly questions?: readonly {
        readonly id: string;
        readonly intent?: unknown;
        readonly approval?: { readonly approve: string; readonly reject: string;
          readonly remember?: { readonly approve: string; readonly reject: string } };
      }[];
    };
    let pendingFixed: PendingFixedApproval | undefined;
    await waitFor(async () => {
      const list = await mobileRequest<{ readonly interactions: readonly PendingFixedApproval[] }>(
        '/v1/mobile/interactions', phone.accessToken,
      );
      pendingFixed = list.interactions.find((item) => item.kind === 'question'
        && item.questions?.[0]?.approval !== undefined);
      return pendingFixed !== undefined;
    }, 'phone receives fixed approval metadata');
    assert.ok(pendingFixed);
    const fixedQuestion = pendingFixed.questions?.[0];
    assert.equal(fixedQuestion?.intent, undefined, 'Host presentation intent must not cross the wire');
    assert.deepEqual(fixedQuestion?.approval, {
      approve: 'Allow for this session', reject: 'Deny',
      remember: { approve: 'Always allow', reject: 'Always deny' },
    });
    await assert.rejects(mobileRequest(
      `/v1/mobile/interactions/${pendingFixed.interactionId}/decision`, phone.accessToken,
      { method: 'POST', body: {
        requestId: `fixed-approval-custom-e2e-${Date.now()}-${process.pid}`,
        answers: [{ id: 'cua-app-access', selected: ['Allow for this session'], custom: 'not allowed' }],
      } },
    ), /interaction_invalid/);
    await mobileRequest(
      `/v1/mobile/interactions/${pendingFixed.interactionId}/decision`, phone.accessToken,
      { method: 'POST', body: {
        requestId: `fixed-approval-e2e-${Date.now()}-${process.pid}`,
        answers: [{ id: 'cua-app-access', selected: ['Always allow'] }],
      } },
    );
    assert.deepEqual(await fixedApproval, { answers: [{ id: 'cua-app-access', selected: ['Always allow'] }] });
    assert.equal(host.approvalDesktopCalls, 0, 'fixed phone decision must not open the native answerer');

    const ownerFixedApproval = host.requestFixedApproval();
    const currentRuntime = runtime;
    assert.ok(currentRuntime !== null);
    let ownerFixedPending: ReturnType<ConnectorRuntime['pendingForDesktop']>[number] | undefined;
    await waitFor(async () => {
      ownerFixedPending = currentRuntime.pendingForDesktop().find((item) => item.kind === 'question'
        && item.questions?.[0]?.intent?.kind === 'approval');
      return ownerFixedPending !== undefined;
    }, 'Owner receives the fixed approval pending view');
    assert.ok(ownerFixedPending);
    assert.equal(currentRuntime.decideOnDesktop({
      interactionId: ownerFixedPending.interactionId, kind: 'question',
      answers: [{ id: 'cua-app-access', selected: ['Deny'] }],
    }).accepted, true);
    assert.deepEqual(await ownerFixedApproval, { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] });
    assert.equal(host.approvalDesktopCalls, 0, 'Owner fixed decision must not open the native answerer');

    // The same Host seam is also answerable from the desktop Owner panel while
    // the phone card exists. Desktop victory withdraws the Server copy, and a
    // late phone decision must never produce a second Host outcome.
    const desktopApproval = host.requestApproval();
    let desktopPending: ReturnType<ConnectorRuntime['pendingForDesktop']>[number] | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      desktopPending = runtime.pendingForDesktop().find((item) => item.kind === 'approval');
      if (desktopPending) break;
      await delay(20);
    }
    assert.ok(desktopPending, 'Owner panel must see the same pending approval without a phone poll');
    const sharedId = desktopPending.interactionId;
    await waitFor(async () => {
      const list = await mobileRequest<{ readonly interactions: readonly PendingApproval[] }>(
        '/v1/mobile/interactions', phone.accessToken,
      );
      return list.interactions.some((item) => item.interactionId === sharedId);
    }, 'phone shares pending approval with desktop');
    assert.equal(runtime.decideOnDesktop({ interactionId: sharedId, kind: 'approval', decision: 'reject' }).accepted, true);
    assert.equal(await desktopApproval, 'rejected');
    assert.equal(host.approvalDesktopCalls, 0, 'desktop panel decision must not launch a second native answerer');
    await assert.rejects(mobileRequest(
      `/v1/mobile/interactions/${sharedId}/decision`, phone.accessToken,
      { method: 'POST', body: { requestId: `late-approval-e2e-${Date.now()}-${process.pid}`, decision: 'allow-once' } },
    ), /interaction_(?:not_found|decided)/);
    await waitFor(async () => {
      const list = await mobileRequest<{ readonly interactions: readonly PendingApproval[] }>(
        '/v1/mobile/interactions', phone.accessToken,
      );
      return !list.interactions.some((item) => item.interactionId === sharedId);
    }, 'desktop decision withdraws phone copy');
    type ModelCatalogResponse = {
      readonly sessionId?: string;
      readonly projectionKind: string;
      readonly lastUsed: ModelSelection | null;
      readonly next: ModelSelection | null;
      readonly default: ModelSelection;
      readonly effective: ModelSelection;
      readonly groups: readonly { readonly id: string; readonly models: readonly { readonly id: string }[] }[];
    };
    const draftCatalog = await mobileRequest<ModelCatalogResponse>(
      `/v1/mobile/workspaces/ws-1/model?deviceId=${deviceId}`, phone.accessToken,
    );
    assert.equal(draftCatalog.sessionId, undefined, 'workspace catalog must not create or expose a draft Session');
    assert.equal(draftCatalog.projectionKind, 'new-session');
    assert.deepEqual(draftCatalog.default, host.defaultModel);
    assert.deepEqual(draftCatalog.effective, host.defaultModel);
    assert.equal(draftCatalog.lastUsed, null);
    assert.equal(draftCatalog.next, null);
    assert.equal(draftCatalog.groups[0]?.models.length, 2);
    assert.equal(host.modelSelectCalls, 0, 'workspace catalog must not resolve or mutate an Agent');

    const mobileCreateBody = { requestId: mobileCreateRequestId, deviceId, workspaceId: 'ws-1' };
    const mobileCreated = await mobileRequest<{ readonly sessionId: string; readonly workspaceId: string }>(
      '/v1/mobile/sessions', phone.accessToken, { method: 'POST', body: mobileCreateBody },
    );
    assert.equal(mobileCreated.sessionId, 'mobile-created-session-1');
    assert.equal(mobileCreated.workspaceId, 'ws-1');
    const mobileCreateReplay = await mobileRequest<{ readonly sessionId: string; readonly workspaceId: string }>(
      '/v1/mobile/sessions', phone.accessToken, { method: 'POST', body: mobileCreateBody },
    );
    assert.deepEqual(mobileCreateReplay, mobileCreated);
    assert.equal(host.createCalls, 2, 'mobile create replay must not reach Host twice');
    for (const agentPreset of ['standard', 'ptc'] as const) {
      const body = { requestId: `mobile-create-${agentPreset}-${Date.now()}-${process.pid}`, deviceId, workspaceId: 'ws-1', agentPreset };
      const created = await mobileRequest<{ readonly sessionId: string; readonly agentPreset?: string }>(
        '/v1/mobile/sessions', phone.accessToken, { method: 'POST', body },
      );
      assert.equal(created.agentPreset, agentPreset, 'Host-selected Session preset reaches the phone');
      assert.deepEqual(await mobileRequest('/v1/mobile/sessions', phone.accessToken, { method: 'POST', body }), created);
      assert.equal(host.createPresets.at(-1), agentPreset);
      await assert.rejects(mobileRequest('/v1/mobile/sessions', phone.accessToken, {
        method: 'POST', body: { ...body, agentPreset: agentPreset === 'standard' ? 'ptc' : 'standard' },
      }), /idempotency_conflict/);
    }
    assert.equal(host.createCalls, 4, 'preset replay and conflicting preset must not create another Session');
    assert.deepEqual(host.createPresets, [undefined, undefined, 'standard', 'ptc']);
    // DSH 0.4.1 retired the built-in cordis preset: the Server allowlist rejects it
    // before any Host create, so no Session is created for a mode that no longer exists.
    await assert.rejects(mobileRequest('/v1/mobile/sessions', phone.accessToken, {
      method: 'POST',
      body: { requestId: `mobile-create-cordis-${Date.now()}-${process.pid}`, deviceId, workspaceId: 'ws-1', agentPreset: 'cordis' },
    }), /invalid_request/);
    assert.equal(host.createCalls, 4, 'retired cordis preset must not reach Host create');
    const mobileWorkspaces = await mobileRequest<{ readonly workspaces: readonly { readonly workspace: { readonly id: string } }[] }>(
      '/v1/mobile/workspaces', phone.accessToken,
    );
    assert.equal(mobileWorkspaces.workspaces[0]?.workspace.id, 'ws-1');
    const mobileSessions = await mobileRequest<{ readonly sessions: readonly { readonly sessionId: string }[] }>(
      '/v1/mobile/sessions', phone.accessToken,
    );
    assert.ok(mobileSessions.sessions.some((session) => session.sessionId === existingSessionId));
    assert.ok(mobileSessions.sessions.some((session) => session.sessionId === mobileCreated.sessionId));
    const releaseBulk = host.addBulkSessions(560);
    try {
      const before = host.listCalls;
      const bulkList = await mobileRequest<{ readonly sessions: readonly {
        readonly sessionId: string; readonly title: string; readonly status: string; readonly updatedAt: string;
      }[]; readonly warnings: readonly unknown[] }>('/v1/mobile/sessions', phone.accessToken);
      assert.deepEqual(bulkList.warnings, []);
      assert.equal(bulkList.sessions.length, mobileSessions.sessions.length + 560);
      assert.equal(host.listCalls, before + 1, 'every Connector page must reuse one Host snapshot');
      const bulk = bulkList.sessions.filter((item) => item.sessionId.startsWith('e2e-bulk-'));
      assert.deepEqual(bulk.map((item) => item.sessionId), Array.from({ length: 560 }, (_, index) => `e2e-bulk-${index}`));
      for (let index = 1; index < bulkList.sessions.length; index += 1) {
        const previous = bulkList.sessions[index - 1];
        const current = bulkList.sessions[index];
        assert.ok(previous && current);
        assert.ok(Date.parse(previous.updatedAt) >= Date.parse(current.updatedAt), 'all pages retain global activity order');
      }
      assert.ok(bulk.every((item) => item.title === item.sessionId && item.status === 'idle'));
      assert.ok(Buffer.byteLength(JSON.stringify(bulkList.sessions)) > 64 * 1024, 'logical result must exceed one WSS frame');
    } finally {
      releaseBulk();
    }
    const mobileTranscript = await mobileRequest<{
      readonly messages: readonly {
        readonly role: string;
        readonly text: string;
        readonly expert?: { readonly command: string; readonly displayName?: string; readonly status: string };
        readonly attachments?: readonly { readonly attachmentId: string; readonly state: string; readonly name: string }[];
      }[];
      readonly turnEndSeq?: number;
    }>(
      `/v1/mobile/sessions/${existingSessionId}/messages?deviceId=${deviceId}&workspaceId=ws-1`, phone.accessToken,
    );
    assert.deepEqual(mobileTranscript.messages.map((message) => message.role), ['user', 'assistant']);
    assert.equal(mobileTranscript.messages[0]?.text, '/dshc-expert-quality-mentor-aaaaaaaaaaaa existing question');
    assert.deepEqual(mobileTranscript.messages[0]?.expert, {
      command: '/dshc-expert-quality-mentor-aaaaaaaaaaaa', displayName: 'E2E 质量导师', status: 'ready',
    });
    assert.equal(mobileTranscript.messages[1]?.expert, undefined);
    assert.equal(mobileTranscript.turnEndSeq, 5);
    const declared = mobileTranscript.messages[1]?.attachments?.[0];
    assert.equal(declared?.name, 'diagram.png');
    assert.equal(declared?.state, 'known');
    assert.ok(declared, 'present file must be projected into the mobile transcript');

    type MobileSync = {
      readonly mode: 'snapshot' | 'delta';
      readonly messages: readonly { readonly role: string }[];
      readonly throughSeq: number;
      readonly hasMore: boolean;
      readonly projectionVersion: number;
      readonly historyHasMore?: boolean;
    };
    const syncSnapshot = await mobileRequest<MobileSync>(
      `/v1/mobile/sessions/${existingSessionId}/sync?deviceId=${deviceId}&workspaceId=ws-1`, phone.accessToken,
    );
    assert.equal(syncSnapshot.mode, 'snapshot');
    assert.equal(syncSnapshot.throughSeq, 5);
    assert.equal(syncSnapshot.hasMore, false);
    assert.equal(syncSnapshot.projectionVersion, 3);
    assert.deepEqual(syncSnapshot.messages.map((message) => message.role), ['user', 'assistant']);
    assert.equal(syncSnapshot.historyHasMore ?? false, false);
    for (const afterSeq of [4, 5, 100]) {
      const delta = await mobileRequest<MobileSync>(
        `/v1/mobile/sessions/${existingSessionId}/sync?deviceId=${deviceId}&workspaceId=ws-1&afterSeq=${afterSeq}`,
        phone.accessToken,
      );
      assert.equal(delta.mode, 'delta');
      assert.equal(delta.throughSeq, 5, 'an empty delta or future-cursor repair must use the authoritative Host cut');
      assert.deepEqual(delta.messages, []);
      assert.equal(delta.hasMore, false);
    }
    const invalidSync = await fetch(
      `${serverUrl}/v1/mobile/sessions/${existingSessionId}/sync?deviceId=${deviceId}&workspaceId=ws-1&afterSeq=-1`,
      { headers: { Authorization: `Bearer ${phone.accessToken}` } },
    );
    assert.equal(invalidSync.status, 400);
    const unknownSync = await fetch(
      `${serverUrl}/v1/mobile/sessions/${existingSessionId}/sync?deviceId=${deviceId}&workspaceId=ws-1&cursor=unexpected`,
      { headers: { Authorization: `Bearer ${phone.accessToken}` } },
    );
    assert.equal(unknownSync.status, 400);

    // P1 turn lifecycle metadata and message-content byte slices relay through real Server WS/HTTP.
    type TurnFact = { readonly turn: number; readonly startSeq?: number; readonly endSeq?: number; readonly reason?: string; readonly durationMs?: number };
    const transcriptTurns = (mobileTranscript as unknown as { readonly turns?: readonly TurnFact[] }).turns;
    const syncTurns = (syncSnapshot as MobileSync & { readonly turns?: readonly TurnFact[] }).turns;
    for (const facts of [transcriptTurns, syncTurns]) {
      assert.ok(facts, 'turns lifecycle facts must survive Rust DTO serialization');
      const fact = facts.find((item) => item.turn === 1);
      assert.equal(fact?.startSeq, 2);
      assert.equal(fact?.endSeq, 5);
      assert.equal(fact?.reason, 'completed');
      assert.equal(fact?.durationMs, 1_500);
    }
    const contentBase = `/v1/mobile/sessions/${existingSessionId}/message-content?deviceId=${deviceId}&workspaceId=ws-1`;
    const contentSlice = await mobileRequest<{
      readonly sessionId: string; readonly seq: number; readonly offsetBytes: number;
      readonly nextOffsetBytes: number; readonly fullBytes: number; readonly done: boolean; readonly text: string;
    }>(`${contentBase}&seq=4&limitBytes=4096`, phone.accessToken);
    assert.deepEqual(contentSlice, {
      sessionId: existingSessionId, seq: 4, offsetBytes: 0, nextOffsetBytes: 15, fullBytes: 15, done: true, text: 'existing answer',
    });
    for (const badQuery of ['seq=-1', 'seq=abc', 'limitBytes=100', 'seq=4&unknown=1']) {
      await assert.rejects(
        mobileRequest(`${contentBase}&${badQuery}`, phone.accessToken),
        /400 invalid_request/,
        badQuery,
      );
    }
    await assert.rejects(mobileRequest(`${contentBase}&seq=4`, 'wrong-token'), /401/);
    await assert.rejects(
      mobileRequest(`/v1/mobile/sessions/${existingSessionId}/message-content?deviceId=${deviceId}&workspaceId=ws-2&seq=4`, phone.accessToken),
      /403 forbidden/,
    );
    // seq=2 is turn/start, not a transcript message -> Connector not_found -> HTTP 404.
    await assert.rejects(mobileRequest(`${contentBase}&seq=2`, phone.accessToken), /404 not_found/);

    // Message feedback is relayed through the controlled Host service. Server checks
    // the mobile prompt grant; Connector enforces real workspaceRegistry ownership.
    const feedbackListUrl = `/v1/mobile/sessions/${existingSessionId}/feedback?deviceId=${deviceId}&workspaceId=ws-1`;
    const feedbackItemUrl = `/v1/mobile/sessions/${existingSessionId}/messages/e2e-assistant/feedback?deviceId=${deviceId}&workspaceId=ws-1`;
    const emptyFeedback = await mobileRequest<{ readonly items: readonly MobileFeedbackItem[] }>(feedbackListUrl, phone.accessToken);
    assert.deepEqual(emptyFeedback.items, []);
    const feedbackPutBody = {
      requestId: mobileFeedbackPutRequestId,
      rating: 'positive',
      category: 'task-result',
      note: 'E2E feedback note must not enter audit logs',
      ifVersion: null,
    };
    const putFeedback = await mobileRequest<MobileFeedbackItem>(feedbackItemUrl, phone.accessToken, {
      method: 'PUT', body: feedbackPutBody,
    });
    assert.equal(putFeedback.messageId, 'e2e-assistant');
    assert.equal(putFeedback.rating, 'positive');
    assert.equal(putFeedback.category, 'task-result');
    assert.equal(Number.isSafeInteger(putFeedback.createdAt), true);
    assert.equal(Number.isSafeInteger(putFeedback.updatedAt), true);
    assert.deepEqual(await mobileRequest<MobileFeedbackItem>(feedbackItemUrl, phone.accessToken, {
      method: 'PUT', body: feedbackPutBody,
    }), putFeedback);
    assert.equal(host.feedbackPutCalls, 1, 'Connector process-cache replay must not reach Host twice');
    const listedFeedback = await mobileRequest<{ readonly items: readonly MobileFeedbackItem[] }>(feedbackListUrl, phone.accessToken);
    assert.deepEqual(listedFeedback.items, [putFeedback]);

    // Rebuilding the Connector drops its process request cache. Server has no
    // durable feedback result to replay, so Host CAS must reject the repeated
    // create-if-absent request without creating a second item.
    runtime.stop();
    await delay(150);
    await runtime.start();
    await waitFor(() => runtime?.transport.connected === true, 'Connector reconnect before feedback retry');
    const uncertainRetry = await fetch(`${serverUrl}${feedbackItemUrl}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${phone.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(feedbackPutBody),
    });
    const uncertainValue: unknown = await uncertainRetry.json();
    assert.equal(uncertainRetry.status, 409);
    assert.ok(isRecord(uncertainValue) && isRecord(uncertainValue.error));
    assert.equal(uncertainValue.error.code, 'conflict');
    assert.equal(host.feedbackPutCalls, 1, 'CAS retry must not create another feedback item');
    assert.deepEqual((await mobileRequest<{ readonly items: readonly MobileFeedbackItem[] }>(feedbackListUrl, phone.accessToken)).items, [putFeedback]);

    await assert.rejects(mobileRequest(
      `/v1/mobile/sessions/${existingSessionId}/feedback?deviceId=${deviceId}&workspaceId=ws-2`, phone.accessToken,
    ), /403 forbidden/);
    await assert.rejects(mobileRequest(
      `/v1/mobile/sessions/${existingSessionId}/messages/e2e-assistant/feedback?deviceId=${deviceId}&workspaceId=ws-2`,
      phone.accessToken,
      { method: 'PUT', body: { requestId: `${mobileFeedbackPutRequestId}-denied`, rating: 'negative', ifVersion: null } },
    ), /403 forbidden/);

    const conflictResponse = await fetch(`${serverUrl}${feedbackItemUrl}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${phone.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: `${mobileFeedbackPutRequestId}-conflict`, rating: 'negative', ifVersion: 'stale-version',
      }),
    });
    const conflictValue: unknown = await conflictResponse.json();
    assert.equal(conflictResponse.status, 409);
    assert.ok(isRecord(conflictValue) && isRecord(conflictValue.error));
    assert.equal(conflictValue.error.code, 'conflict');
    assert.equal('current' in conflictValue.error, false, 'version conflict need not expose the current item');

    const deleteFeedback = await mobileRequest<{ readonly absent: true }>(feedbackItemUrl, phone.accessToken, {
      method: 'DELETE', body: { requestId: mobileFeedbackDeleteRequestId, ifVersion: putFeedback.version },
    });
    assert.deepEqual(deleteFeedback, { absent: true });
    assert.deepEqual(await mobileRequest<{ readonly absent: true }>(feedbackItemUrl, phone.accessToken, {
      method: 'DELETE', body: { requestId: mobileFeedbackDeleteRequestId, ifVersion: putFeedback.version },
    }), deleteFeedback);
    assert.equal(host.feedbackDeleteCalls, 1, 'Connector process-cache delete replay must not reach Host twice');
    assert.deepEqual((await mobileRequest<{ readonly items: readonly MobileFeedbackItem[] }>(feedbackListUrl, phone.accessToken)).items, []);

    // After another cache rebuild, the same delete reaches Host again. This is
    // not a Server replay: Host's absent-on-delete postcondition makes it safe.
    runtime.stop();
    await delay(150);
    await runtime.start();
    await waitFor(() => runtime?.transport.connected === true, 'Connector reconnect before delete retry');
    assert.deepEqual(await mobileRequest<{ readonly absent: true }>(feedbackItemUrl, phone.accessToken, {
      method: 'DELETE', body: { requestId: mobileFeedbackDeleteRequestId, ifVersion: putFeedback.version },
    }), { absent: true });
    assert.equal(host.feedbackDeleteCalls, 2, 'cache-loss delete retry reaches Host once and remains absent');
    assert.deepEqual((await mobileRequest<{ readonly items: readonly MobileFeedbackItem[] }>(feedbackListUrl, phone.accessToken)).items, []);

    const mobileEvents = new EventClient(
      `${serverUrl.replace('http:', 'ws:')}/v1/mobile/events/ws?deviceId=${deviceId}&workspaceId=ws-1&sessionId=${existingSessionId}`,
      phone.accessToken,
    );
    await mobileEvents.open();
    // WS upgrade only acknowledges HTTP 101; wait for follow.result so Host follow
    // and snapshot baseline exist before model.select emits live events.
    await mobileEvents.waitFor((message) => message.type === 'follow.result');

    const modelUrl = `/v1/mobile/sessions/${existingSessionId}/model?deviceId=${deviceId}&workspaceId=ws-1`;
    const initialCatalog = await mobileRequest<ModelCatalogResponse>(modelUrl, phone.accessToken);
    assert.deepEqual(initialCatalog.default, host.defaultModel);
    assert.deepEqual(initialCatalog.effective, host.defaultModel);
    assert.equal(initialCatalog.groups[0]?.models.length, 2);
    assert.equal(host.modelSelectCalls, 0, 'read-only catalog must not resolve or mutate an Agent');
    const modelBody = {
      requestId: mobileModelRequestId,
      deviceId,
      workspaceId: 'ws-1',
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
    };
    const selected = await mobileRequest<{ readonly requestId: string; readonly selected: ModelSelection }>(
      `/v1/mobile/sessions/${existingSessionId}/model`, phone.accessToken, { method: 'POST', body: modelBody },
    );
    assert.equal(selected.requestId, mobileModelRequestId);
    assert.deepEqual(selected.selected, { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' });
    assert.deepEqual(host.currentModel(), selected.selected);
    assert.equal(host.modelSelectCalls, 1);
    await mobileEvents.waitFor((message) => message.kind === 'session.event'
      && isRecord(message.data) && message.data.type === 'model/selection');
    const modelReplay = await mobileRequest<{ readonly requestId: string; readonly selected: ModelSelection }>(
      `/v1/mobile/sessions/${existingSessionId}/model`, phone.accessToken, { method: 'POST', body: modelBody },
    );
    assert.deepEqual(modelReplay, selected);
    assert.equal(host.modelSelectCalls, 1, 'model requestId replay must not reach Host twice');
    const correctedCatalog = await mobileRequest<ModelCatalogResponse>(modelUrl, phone.accessToken);
    assert.deepEqual(correctedCatalog.effective, selected.selected);
    assert.deepEqual(correctedCatalog.default, host.defaultModel, 'Session selection must not change the deployment default');

    let downloaded: Uint8Array | undefined;
    for (let attempt = 0; attempt < 100 && !downloaded; attempt += 1) {
      const response = await fetch(`${serverUrl}/v1/mobile/attachments/${declared.attachmentId}`, {
        headers: { Authorization: `Bearer ${phone.accessToken}` },
      });
      const payload = new Uint8Array(await response.arrayBuffer());
      if (response.status === 200) {
        downloaded = payload;
        break;
      }
      if (response.status !== 202) throw new Error(`attachment download failed: ${response.status} ${new TextDecoder().decode(payload)}`);
      await delay(50);
    }
    if (!downloaded) {
      const debugTranscript = await mobileRequest<{
        readonly messages: readonly { readonly attachments?: readonly unknown[] }[];
      }>(`/v1/mobile/sessions/${existingSessionId}/messages?deviceId=${deviceId}&workspaceId=ws-1`, phone.accessToken);
      serverLog.push(`attachment did not become ready; reads=${host.attachmentReads}; state=${JSON.stringify(debugTranscript.messages[1]?.attachments)}\n`);
    }
    assert.deepEqual(downloaded, attachmentBytes, 'mobile must receive the exact Host-read bytes');
    assert.equal(host.attachmentReads, 1, 'concurrent pending downloads must share one Host read');
    await mobileEvents.waitFor((message) => message.kind === 'attachment.ready');
    mobileEvents.close();

    const newSessionModelBody = { ...modelBody, requestId: mobileNewSessionModelRequestId };
    assert.equal(host.prompts.some((prompt) => prompt.sessionId === mobileCreated.sessionId), false);
    const newSessionSelected = await mobileRequest<{ readonly requestId: string; readonly selected: ModelSelection }>(
      `/v1/mobile/sessions/${mobileCreated.sessionId}/model`, phone.accessToken,
      { method: 'POST', body: newSessionModelBody },
    );
    assert.equal(newSessionSelected.requestId, mobileNewSessionModelRequestId);
    assert.equal(host.modelSelectCalls, 2, 'new Session model is applied before its first prompt');
    const newSessionModelReplay = await mobileRequest<{ readonly requestId: string; readonly selected: ModelSelection }>(
      `/v1/mobile/sessions/${mobileCreated.sessionId}/model`, phone.accessToken,
      { method: 'POST', body: newSessionModelBody },
    );
    assert.deepEqual(newSessionModelReplay, newSessionSelected);
    assert.equal(host.modelSelectCalls, 2, 'new Session model replay must not reach Host twice');
    assert.deepEqual(host.defaultModel, initialCatalog.default, 'both Session selections preserve the deployment default');

    const mobilePrompt = await mobileRequest<{ readonly status: string }>(
      `/v1/mobile/sessions/${mobileCreated.sessionId}/prompt`, phone.accessToken,
      {
        method: 'POST',
        body: {
          requestId: mobilePromptRequestId, deviceId, workspaceId: 'ws-1', mode: 'queue', text: 'mobile follow-up',
        },
      },
    );
    assert.equal(mobilePrompt.status, 'accepted');

    // Phone uplink: exact bytes cross Server and Connector, then enter DSH as
    // an image receipt plus a file receipt without requiring a text part.
    const phoneFileBytes = new TextEncoder().encode('phone attachment\n');
    const uploadedImage = await uploadMobileAttachment(mobileCreated.sessionId, phone.accessToken, deviceId, '拍照 01.png', attachmentBytes);
    const uploadedFile = await uploadMobileAttachment(mobileCreated.sessionId, phone.accessToken, deviceId, 'notes.txt', phoneFileBytes);
    const attachmentPrompt = await mobileRequest<{ readonly status: string }>(
      `/v1/mobile/sessions/${mobileCreated.sessionId}/prompt`, phone.accessToken,
      {
        method: 'POST',
        body: {
          requestId: mobileAttachmentPromptRequestId, deviceId, workspaceId: 'ws-1', mode: 'queue', text: '',
          attachments: [
            { attachmentId: uploadedImage.attachmentId },
            { attachmentId: uploadedFile.attachmentId },
          ],
        },
      },
    );
    assert.equal(attachmentPrompt.status, 'accepted');
    assert.equal(host.uploads.length, 2);
    assert.equal(host.uploads[0]?.kind, 'image');
    assert.equal(host.uploads[0]?.name, '拍照 01.png');
    assert.equal(host.uploads[0]?.mime, 'image/png');
    assert.deepEqual(host.uploads[0]?.bytes, attachmentBytes);
    assert.equal(host.uploads[1]?.kind, 'file');
    assert.equal(host.uploads[1]?.name, 'notes.txt');
    assert.deepEqual(host.uploads[1]?.bytes, phoneFileBytes);
    const hostAttachmentPrompt = host.prompts.find((prompt) => prompt.requestId
      === mobileWireRequestId(mobileUser.id, mobileAttachmentPromptRequestId));
    assert.ok(hostAttachmentPrompt, 'attachment-only prompt must reach the Host');
    assert.deepEqual(hostAttachmentPrompt.content, [
      { type: 'file', receiptId: 'e2e-image-receipt' },
      { type: 'file', receiptId: 'e2e-file-receipt' },
    ]);

    const queueUrl = `/v1/mobile/sessions/${mobileCreated.sessionId}/queue`;
    const queueQuery = `?deviceId=${deviceId}&workspaceId=ws-1`;
    const readQueue = () => mobileRequest<{ items: { id: string; text: string; requestId?: string }[] }>(queueUrl + queueQuery, phone.accessToken);
    const { items } = await readQueue();
    assert.deepEqual(items.map((item) => item.text), ['mobile follow-up', '附件消息']);
    assert.deepEqual(items.map((item) => item.requestId), [mobilePromptRequestId, mobileAttachmentPromptRequestId],
      'queue projection must restore each mobile actor’s original requestId');
    const callsBeforeMutation = host.promptCalls;
    for (const [index, action] of ['steer', 'remove'].entries()) {
      const body = { requestId: `${mobilePromptRequestId}-${action}`, workspaceId: 'ws-1', deviceId, itemId: items[index]!.id, action };
      const mutate = (request = body) => mobileRequest(queueUrl, phone.accessToken, { method: 'POST', body: request });
      await assert.rejects(mutate({ ...body, requestId: body.requestId + '-denied', workspaceId: 'foreign' }), /403/);
      assert.deepEqual(await mutate(), { accepted: true });
      assert.deepEqual(await mutate(), { accepted: true });
      await assert.rejects(mutate({ ...body, requestId: body.requestId + '-stale' }), /409/);
    }
    assert.deepEqual((await readQueue()).items, []);
    assert.equal(host.promptCalls, callsBeforeMutation);

    // Removing the optional Host service and rebuilding the adapter is the E2E
    // old-capability path. It is not a real DSH installation/lifecycle test.
    // Keep it after attachment cases because grant replacement intentionally
    // rebuilds the Adapter and its in-memory attachment declaration index.
    host.setMessageFeedbackAvailable(false);
    await runtime.updateGrants({
      workspaces: [{ id: 'ws-1', name: 'E2E Workspace', path: workspaceRoot }],
      scopes: ['read', 'prompt', 'cancel', 'approve'],
    });
    const unsupportedResponse = await fetch(`${serverUrl}${feedbackListUrl}`, {
      headers: { Authorization: `Bearer ${phone.accessToken}` },
    });
    const unsupportedValue: unknown = await unsupportedResponse.json();
    assert.equal(unsupportedResponse.status, 502);
    assert.ok(isRecord(unsupportedValue) && isRecord(unsupportedValue.error));
    assert.equal(unsupportedValue.error.code, 'method_not_supported');
    await mobileRequest('/v1/mobile/auth/logout', phone.accessToken, { method: 'POST' });

    // A personal pairing code creates an owned desktop and owner access without
    // adding an AccessPolicy. Use a second real Connector and Host so the legacy
    // bootstrap device above remains an independent regression.
    type PolicyList = { readonly policies: readonly {
      readonly policyId: string;
      readonly memberIds: readonly string[];
      readonly rules: readonly { readonly deviceId: string }[];
    }[] };
    const policiesBeforePersonal = await request<PolicyList>('/v1/admin/policies');
    const mobileWebSession = await mobileRequest<{ readonly token: string; readonly user: { readonly id: string } }>(
      '/v1/admin/auth/login', '',
      { method: 'POST', body: { email: mobileEmail, password: mobilePassword } },
    );
    assert.equal(mobileWebSession.user.id, mobileUser.id);
    const personalPairing = await mobileRequest<{ readonly code: string }>('/v1/me/pairing-codes', mobileWebSession.token, {
      method: 'POST',
    });
    const personalWorkspaceRoot = join(temp, 'personal-workspace');
    await mkdir(personalWorkspaceRoot, { recursive: true });
    const personalHost = createHost(personalWorkspaceRoot, attachmentPath, attachmentBytes);
    personalRuntime = new ConnectorRuntime({
      ctx: personalHost.ctx,
      store: new FileStateStore(join(temp, 'personal-connector-state.json')),
      serverUrl,
      connectorVersion: '0.1.0-personal-e2e',
      logger: { warn(...args: unknown[]) { serverLog.push(`personal connector: ${args.join(' ')}\n`); } },
    });
    const personalChallenge = await personalRuntime.pairing.startPairing({
      pairingCode: personalPairing.code,
      deviceName: 'E2E Personal Desktop',
    });
    const personalDeviceId = personalChallenge.deviceId;
    pairedPersonalDeviceId = personalDeviceId;
    await personalRuntime.authorize({
      workspaces: [{ id: 'ws-1', name: 'E2E Personal Workspace', path: personalWorkspaceRoot }],
      scopes: ['read', 'prompt', 'cancel'],
    });
    await waitFor(() => personalRuntime?.transport.connected === true, 'personal Connector connection');

    const personalPhone = await mobileRequest<{ readonly accessToken: string }>('/v1/mobile/auth/login', '', {
      method: 'POST',
      body: {
        email: mobileEmail,
        password: mobilePassword,
        deviceName: 'E2E Personal iPhone',
        platform: 'ios',
        appVersion: '0.1.0',
      },
    });
    type OwnedDevices = { readonly devices: readonly {
      readonly deviceId: string;
      readonly visibleWorkspaceCount: number;
      readonly totalWorkspaceCount: number;
    }[] };
    const ownedBeforeHide = await mobileRequest<OwnedDevices>('/v1/mobile/devices', personalPhone.accessToken);
    assert.equal(ownedBeforeHide.devices.length, 1, 'only the personal desktop is owned by mobileUser');
    assert.equal(ownedBeforeHide.devices[0]?.deviceId, personalDeviceId);
    assert.equal(ownedBeforeHide.devices[0]?.visibleWorkspaceCount, 1);
    assert.equal(ownedBeforeHide.devices[0]?.totalWorkspaceCount, 1);
    type MobileAccess = { readonly desktops: readonly {
      readonly deviceId: string;
      readonly availableWorkspaces: readonly { readonly id: string; readonly scopes?: readonly string[] }[];
      readonly availableScopes: readonly string[];
    }[] };
    const personalAccess = await mobileRequest<MobileAccess>('/v1/mobile/access', personalPhone.accessToken);
    const ownedAccess = personalAccess.desktops.find((desktop) => desktop.deviceId === personalDeviceId);
    assert.ok(ownedAccess, 'ownership alone exposes the personal desktop');
    assert.deepEqual([...ownedAccess.availableScopes].sort(), ['cancel', 'prompt', 'read']);
    assert.equal(ownedAccess.availableWorkspaces.length, 1);
    assert.equal(ownedAccess.availableWorkspaces[0]?.id, 'ws-1');
    assert.deepEqual([...(ownedAccess.availableWorkspaces[0]?.scopes ?? [])].sort(), ['cancel', 'prompt', 'read']);
    assert.equal(ownedAccess.availableScopes.includes('approve'), false);

    const otherEmail = `e2e-no-policy-${Date.now()}-${process.pid}@example.com`;
    const otherPassword = 'e2e-no-policy-password-not-for-production';
    const otherUser = await request<{ readonly id: string }>('/v1/admin/users', {
      method: 'POST',
      body: { email: otherEmail, displayName: 'E2E No Policy User', password: otherPassword, role: 'member' },
    });
    const otherPhone = await mobileRequest<{ readonly accessToken: string }>('/v1/mobile/auth/login', '', {
      method: 'POST',
      body: {
        email: otherEmail,
        password: otherPassword,
        deviceName: 'E2E Other Android',
        platform: 'android',
        appVersion: '0.1.0',
      },
    });
    const otherOwned = await mobileRequest<OwnedDevices>('/v1/mobile/devices', otherPhone.accessToken);
    assert.deepEqual(otherOwned.devices, [], 'another user must not inherit the owned device');
    const otherAccess = await mobileRequest<MobileAccess>('/v1/mobile/access', otherPhone.accessToken);
    assert.equal(otherAccess.desktops.some((desktop) => desktop.deviceId === personalDeviceId), false,
      'another user must not inherit owner permissions');

    const policiesAfterPairing = await request<PolicyList>('/v1/admin/policies');
    assert.deepEqual(policiesAfterPairing, policiesBeforePersonal,
      'personal pairing and owner access must not create or modify AccessPolicies');
    assert.equal(policiesAfterPairing.policies.some((policy) => policy.memberIds.includes(mobileUser.id)
      && policy.rules.some((rule) => rule.deviceId === personalDeviceId)), false,
    'the owned device must not appear in a mobileUser policy');

    const visibilityPath = `/v1/me/desktop-devices/${personalDeviceId}/workspaces/ws-1/mobile-visibility`;
    const hidden = await mobileRequest<{ readonly visible: boolean }>(visibilityPath, mobileWebSession.token, {
      method: 'PUT', body: { visible: false },
    });
    assert.equal(hidden.visible, false);
    const hiddenAccess = await mobileRequest<MobileAccess>('/v1/mobile/access', personalPhone.accessToken);
    assert.equal(hiddenAccess.desktops.some((desktop) => desktop.deviceId === personalDeviceId), false,
      'hidden personal desktop must fail closed in access overview');
    type MobileWorkspaces = { readonly workspaces: readonly {
      readonly deviceId: string;
      readonly workspace: { readonly id: string };
    }[] };
    const hiddenWorkspaces = await mobileRequest<MobileWorkspaces>('/v1/mobile/workspaces', personalPhone.accessToken);
    assert.equal(hiddenWorkspaces.workspaces.some((item) => item.deviceId === personalDeviceId
      && item.workspace.id === 'ws-1'), false, 'hidden workspace must not remain listed');
    await assert.rejects(mobileRequest(
      `/v1/mobile/sessions?deviceId=${personalDeviceId}&workspaceId=ws-1`, personalPhone.accessToken,
    ), /403 forbidden/, 'hidden workspace direct session list must fail closed');
    await assert.rejects(mobileRequest(
      `/v1/mobile/sessions/${existingSessionId}/messages?deviceId=${personalDeviceId}&workspaceId=ws-1`,
      personalPhone.accessToken,
    ), /403 forbidden/, 'hidden workspace direct transcript must fail closed');
    await assert.rejects(mobileRequest(
      `/v1/mobile/sessions/${existingSessionId}/sync?deviceId=${personalDeviceId}&workspaceId=ws-1`,
      personalPhone.accessToken,
    ), /403 forbidden/, 'hidden workspace direct session sync must fail closed');
    const ownedAfterHide = await mobileRequest<OwnedDevices>('/v1/mobile/devices', personalPhone.accessToken);
    assert.equal(ownedAfterHide.devices.length, 1, 'hiding every workspace must retain the owned device');
    assert.equal(ownedAfterHide.devices[0]?.deviceId, personalDeviceId);
    assert.equal(ownedAfterHide.devices[0]?.visibleWorkspaceCount, 0);
    assert.equal(ownedAfterHide.devices[0]?.totalWorkspaceCount, 1);

    const restored = await mobileRequest<{ readonly visible: boolean }>(visibilityPath, mobileWebSession.token, {
      method: 'PUT', body: { visible: true },
    });
    assert.equal(restored.visible, true);
    const restoredAccess = await mobileRequest<MobileAccess>('/v1/mobile/access', personalPhone.accessToken);
    assert.ok(restoredAccess.desktops.some((desktop) => desktop.deviceId === personalDeviceId),
      'restoring visibility must restore owner access without a policy');
    const restoredWorkspaces = await mobileRequest<MobileWorkspaces>('/v1/mobile/workspaces', personalPhone.accessToken);
    assert.ok(restoredWorkspaces.workspaces.some((item) => item.deviceId === personalDeviceId
      && item.workspace.id === 'ws-1'), 'restored workspace must be listed again');
    const restoredSessions = await mobileRequest<SessionListResponse>(
      `/v1/mobile/sessions?deviceId=${personalDeviceId}&workspaceId=ws-1`, personalPhone.accessToken,
    );
    assert.ok(restoredSessions.sessions.some((session) => session.sessionId === existingSessionId));
    const restoredTranscript = await mobileRequest<{ readonly messages: readonly { readonly role: string }[] }>(
      `/v1/mobile/sessions/${existingSessionId}/messages?deviceId=${personalDeviceId}&workspaceId=ws-1`,
      personalPhone.accessToken,
    );
    assert.deepEqual(restoredTranscript.messages.map((message) => message.role), ['user', 'assistant']);
    const ownedAfterRestore = await mobileRequest<OwnedDevices>('/v1/mobile/devices', personalPhone.accessToken);
    assert.equal(ownedAfterRestore.devices[0]?.visibleWorkspaceCount, 1);
    assert.deepEqual(await request<PolicyList>('/v1/admin/policies'), policiesBeforePersonal,
      'hide and restore must not create or modify AccessPolicies');

    // Idempotency is scoped to the mobile actor, not the bare client requestId.
    // Once the other user receives an explicit policy, both actors must reach
    // the same real Connector independently with an identical client request body.
    await request('/v1/admin/policies', {
      method: 'POST',
      body: {
        name: `E2E personal actor isolation ${Date.now()}-${process.pid}`,
        memberIds: [otherUser.id],
        rules: [{ deviceId: personalDeviceId, workspaceIds: ['ws-1'], scopes: ['read', 'prompt'] }],
      },
    });
    const sharedPromptRequestId = `mobile-shared-actor-e2e-${Date.now()}-${process.pid}`;
    const sharedPromptBody = {
      requestId: sharedPromptRequestId,
      deviceId: personalDeviceId,
      workspaceId: 'ws-1',
      mode: 'queue',
      text: 'same requestId from two actors',
    };
    const personalSharedPrompt = await mobileRequest<PromptResponse>(
      `/v1/mobile/sessions/${existingSessionId}/prompt`, personalPhone.accessToken,
      { method: 'POST', body: sharedPromptBody },
    );
    const otherSharedPrompt = await mobileRequest<PromptResponse>(
      `/v1/mobile/sessions/${existingSessionId}/prompt`, otherPhone.accessToken,
      { method: 'POST', body: sharedPromptBody },
    );
    assert.equal(personalSharedPrompt.status, 'accepted');
    assert.equal(personalSharedPrompt.requestId, sharedPromptRequestId);
    assert.equal(otherSharedPrompt.status, 'accepted');
    assert.equal(otherSharedPrompt.requestId, sharedPromptRequestId);
    assert.equal(personalHost.promptCalls, 2,
      'identical requestIds from different actors must reach Host independently');
    const personalWireRequestId = mobileWireRequestId(mobileUser.id, sharedPromptRequestId);
    const otherWireRequestId = mobileWireRequestId(otherUser.id, sharedPromptRequestId);
    assert.notEqual(personalWireRequestId, otherWireRequestId);
    assert.equal(personalHost.prompts[0]?.requestId, personalWireRequestId);
    assert.equal(personalHost.prompts[1]?.requestId, otherWireRequestId);

    await mobileRequest('/v1/mobile/auth/logout', personalPhone.accessToken, { method: 'POST' });
    await mobileRequest('/v1/mobile/auth/logout', otherPhone.accessToken, { method: 'POST' });
    await mobileRequest('/v1/admin/auth/logout', mobileWebSession.token, { method: 'POST' });

    runtime.stop();
    runtime = null;
    await delay(200);
    await assert.rejects(
      request(`/v1/sessions?deviceId=${deviceId}`),
      /device_offline/,
    );

    console.log(JSON.stringify({
      ok: true,
      coverage: [
        'pair.start/challenge/authorize/complete + logs do not expose the pairing code',
        'session.list/create/page/prompt/follow/unfollow/cancel',
        'immediate command after pair.complete',
        'durable events and assistant stream',
        'Host unfollow after App disconnect',
        'create + prompt + model selection idempotency',
        'mobile Session preset standard/ptc + retired cordis refusal + Host echo + replay/conflict',
        'mobile workspace draft catalog + new Session model before first prompt + idempotent replay',
        'mobile model catalog + Session-only selection + model/selection event',
        'mobile generated expert directory + exact-revision prompt + replay and changed-revision rejection',
        'device token reconnect',
        'mobile email/password login + user-policy/desktop-grant intersection',
        'shared approval: authorized phone without presence poll → Server TTL → one-shot Host outcome',
        'subagent approval: complete root lineage → granted workspace → phone decision without native handoff',
        'fixed DSH approval: minimal action projection → free-text rejection → persistent phone and Owner label round-trips',
        'mobile workspaces/sessions/create/transcript/prompt',
        'mobile session.sync snapshot + empty delta + future-cursor repair + visibility fail-closed',
        'generated expert display projection preserves raw mobile transcript text',
        'personal Web pairing → independent owned Connector/device without AccessPolicy creation',
        'personal owner directory/access + unrelated-user isolation',
        'personal mobile visibility hide fail-closed + owned device count retained + restore',
        'personal same-requestId actor isolation reaches Host once per authorized user',
        'mobile feedback list/put/delete + process replay + cache-loss CAS/absent retry + forbidden + conflict + missing Host capability',
        'phone image/file upload → Connector download → Host receipts → attachment-only prompt',
        'present attachment → Host bytes → upload → mobile download + attachment.ready',
        'session.sync turns lifecycle metadata relay through Server + Mobile DTOs',
        'message-content full-text slices + 400/401/403/404 fail-closed through real Server WS',
        'offline fast failure',
      ],
      host: 'controlled Host simulation; real DSH smoke test remains separate',
    }, null, 2));
  } catch (error) {
    console.error(serverLog.join(''));
    throw error;
  } finally {
    personalRuntime?.stop();
    runtime?.stop();
    if (pairedDeviceId) {
      // The E2E may run against a developer database. Remove only the device it
      // created so repeated runs cannot pollute the device list.
      try {
        await request(`/v1/admin/devices/${pairedDeviceId}`, { method: 'DELETE' });
      } catch (error) {
        serverLog.push(`e2e cleanup failed: ${String(error)}\n`);
      }
    }
    if (pairedPersonalDeviceId) {
      try {
        await request(`/v1/admin/devices/${pairedPersonalDeviceId}`, { method: 'DELETE' });
      } catch (error) {
        serverLog.push(`personal e2e cleanup failed: ${String(error)}\n`);
      }
    }
    if (server && server.exitCode === null) {
      server.kill('SIGTERM');
      await Promise.race([new Promise((resolveExit) => server?.once('exit', resolveExit)), delay(3_000)]);
      if (server.exitCode === null) server.kill('SIGKILL');
    }
    if (postgresContainer) {
      try { execFileSync('docker', ['rm', '-f', postgresContainer], { stdio: 'ignore' }); }
      catch (error) { serverLog.push(`PostgreSQL E2E container cleanup failed: ${String(error)}\n`); }
    }
    await rm(temp, { recursive: true, force: true });
  }
}

async function collectUploadBytes(data: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of data) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function uploadMobileAttachment(
  sessionId: string,
  accessToken: string,
  deviceId: string,
  name: string,
  bytes: Uint8Array,
): Promise<{ readonly attachmentId: string }> {
  const query = new URLSearchParams({ deviceId, workspaceId: 'ws-1' });
  const response = await fetch(`${serverUrl}/v1/mobile/sessions/${sessionId}/attachments?${query}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/octet-stream',
      'X-DSH-Attachment-Name': encodeURIComponent(name),
      'X-DSH-Attachment-Name-Encoding': 'url',
    },
    body: bytes as unknown as BodyInit,
  });
  const value: unknown = await response.json();
  if (!response.ok) throw new Error(`mobile upload failed: ${response.status} ${JSON.stringify(value)}`);
  assert.ok(isRecord(value) && typeof value.attachmentId === 'string');
  return { attachmentId: value.attachmentId };
}

async function mobileRequest<T = unknown>(
  path: string,
  accessToken: string,
  { method = 'GET', body }: { method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(`${serverUrl}${path}`, {
    method,
    headers: {
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = isRecord(value) && isRecord(value.error) ? value.error : undefined;
    throw new Error(`${response.status} ${String(error?.code)}: ${String(error?.message)}`);
  }
  return value as T;
}

function mobileWireRequestId(actorUserId: string, rawRequestId: string): string {
  if (!actorUserId) return rawRequestId;
  const digest = createHash('sha256').update(`${actorUserId}\0${rawRequestId}`).digest();
  return `mob_${digest.subarray(0, 16).toString('hex')}`;
}

async function request<T = unknown>(path: string, { method = 'GET', body }: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await fetch(`${serverUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const value: unknown = await response.json();
  if (!response.ok) {
    const error = isRecord(value) && isRecord(value.error) ? value.error : undefined;
    throw new Error(`${response.status} ${String(error?.code)}: ${String(error?.message)}`);
  }
  return value as T;
}

async function waitForServer(): Promise<{ readonly code: string }> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!server) throw new Error('Server was not started');
    if (server.exitCode !== null) throw new Error(`Server exited with ${server.exitCode}`);
    try {
      const response = await fetch(`${serverUrl}/v1/pairing/desktop-codes`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` },
      });
      if (response.ok) return await response.json() as { readonly code: string };
    } catch {
      // The listener may not be ready yet.
    }
    await delay(100);
  }
  throw new Error('Server did not become ready');
}

interface HostFixture {
  createCalls: number;
  readonly createPresets: (string | undefined)[];
  listCalls: number;
  addBulkSessions(count: number): () => void;
  promptCalls: number;
  attachmentReads: number;
  modelSelectCalls: number;
  approvalDesktopCalls: number;
  feedbackPutCalls: number;
  feedbackDeleteCalls: number;
  setMessageFeedbackAvailable(available: boolean): void;
  requestApproval(): Promise<string>;
  requestSubagentApproval(): Promise<string>;
  requestFixedApproval(): Promise<AskUserQuestionAnswer>;
  readonly uploads: { readonly kind: 'image' | 'file'; readonly name: string; readonly mime: string; readonly bytes: Uint8Array }[];
  readonly prompts: SessionPromptRequest[];
  readonly defaultModel: ModelSelection;
  currentModel(): ModelSelection;
  followAborted(sessionId: string): boolean;
  readonly ctx: RuntimeHostContext;
}

function createHost(workspaceRoot: string, attachmentPath: string, attachmentBytes: Uint8Array): HostFixture {
  const workspaces = [fixtureWorkspace({
    id: 'ws-1', path: workspaceRoot, title: 'E2E Workspace', sessionIds: [existingSessionId],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  })];
  const follows = new Map<string, FollowQueue>();
  const defaultModel: ModelSelection = { provider: 'deepseek', model: 'deepseek-chat' };
  const interactionListeners = new Map<string, (...args: never[]) => unknown>();
  let selectedModel = defaultModel;
  const pending = new Map<string, HostQueueItem[]>();
  const feedbackItems = new Map<string, HostMessageFeedbackItem>();
  let feedbackAvailable = true;
  let feedbackVersion = 0;
  const feedbackKey = (sessionId: string, messageId: string) => `${sessionId}\0${messageId}`;
  const feedbackSessionExists = (sessionId: string) => workspaces.some((workspace) => workspace.sessionIds.includes(sessionId));
  const messageFeedback: HostMessageFeedbackService = {
    async list({ sessionId }) {
      if (!feedbackSessionExists(sessionId)) return { ok: false, error: { code: 'session-not-found' } };
      return {
        ok: true,
        value: {
          items: [...feedbackItems.entries()]
            .filter(([key]) => key.startsWith(`${sessionId}\0`))
            .map(([, feedback]) => feedback),
        },
      };
    },
    async put(request) {
      if (!feedbackSessionExists(request.sessionId)) return { ok: false, error: { code: 'session-not-found' } };
      if (request.messageId !== 'e2e-assistant') return { ok: false, error: { code: 'target-not-found' } };
      const key = feedbackKey(request.sessionId, request.messageId);
      const existing = feedbackItems.get(key);
      if (request.ifVersion !== (existing?.version ?? null)) {
        return { ok: false, error: { code: 'version-conflict', current: existing ?? null } };
      }
      host.feedbackPutCalls += 1;
      const now = Date.now();
      const current: HostMessageFeedbackItem = {
        messageId: request.messageId,
        rating: request.rating,
        ...request.note === undefined ? {} : { note: request.note },
        ...request.category === undefined ? {} : { category: request.category },
        version: `feedback-version-${++feedbackVersion}`,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      feedbackItems.set(key, current);
      return { ok: true, value: current };
    },
    async delete(request) {
      if (!feedbackSessionExists(request.sessionId)) return { ok: false, error: { code: 'session-not-found' } };
      const key = feedbackKey(request.sessionId, request.messageId);
      const existing = feedbackItems.get(key);
      if (existing && request.ifVersion !== existing.version) {
        return { ok: false, error: { code: 'version-conflict', current: existing } };
      }
      host.feedbackDeleteCalls += 1;
      feedbackItems.delete(key);
      return { ok: true, value: { absent: true as const } };
    },
  };
  const host: HostFixture = {
    createCalls: 0,
    createPresets: [],
    listCalls: 0,
    addBulkSessions(count) {
      const workspace = workspaces[0];
      assert.ok(workspace);
      const ids = workspace.sessionIds as string[];
      const start = ids.length;
      ids.push(...Array.from({ length: count }, (_, index) => `e2e-bulk-${index}`));
      return () => { ids.splice(start, count); };
    },
    promptCalls: 0,
    attachmentReads: 0,
    modelSelectCalls: 0,
    approvalDesktopCalls: 0,
    feedbackPutCalls: 0,
    feedbackDeleteCalls: 0,
    setMessageFeedbackAvailable(available) { feedbackAvailable = available; },
    requestApproval() {
      const listener = interactionListeners.get('approval/request');
      assert.ok(listener, 'Connector must register the Host approval seam');
      const request = { agent: { id: existingSessionId }, toolName: 'bash', callId: 'approval-e2e-call',
        reason: 'test remote approval', displayReason: { en: 'Test remote approval' } };
      const next = () => {
        host.approvalDesktopCalls += 1;
        return Promise.resolve('rejected');
      };
      return listener(...([request, next] as never[])) as Promise<string>;
    },
    requestSubagentApproval() {
      const listener = interactionListeners.get('approval/request');
      assert.ok(listener, 'Connector must register the Host approval seam');
      const request = { agent: { id: 'e2e-subagent-session' }, toolName: 'bash',
        reason: 'subagent package approval' };
      const next = () => {
        host.approvalDesktopCalls += 1;
        return Promise.resolve('rejected');
      };
      return listener(...([request, next] as never[])) as Promise<string>;
    },
    requestFixedApproval() {
      const listener = interactionListeners.get('user-questions/request');
      assert.ok(listener, 'Connector must register the Host question seam');
      const request = {
        agent: { id: existingSessionId },
        questions: [{
          id: 'cua-app-access', header: 'CUA 应用权限', question: 'Allow computer use to control Chrome?',
          detail: 'Allow this session to control Chrome',
          options: [{ label: 'Allow for this session' }, { label: 'Deny' }, { label: 'Always allow' }, { label: 'Always deny' }],
          intent: {
            kind: 'approval', approve: 'Allow for this session', reject: 'Deny',
            remember: { approve: 'Always allow', reject: 'Always deny' },
            subject: { name: 'Chrome', icon: 'https://example.test/icon.png' },
          },
        }],
      };
      const next = () => {
        host.approvalDesktopCalls += 1;
        return Promise.resolve({ answers: [] });
      };
      return listener(...([request, next] as never[])) as Promise<AskUserQuestionAnswer>;
    },
    uploads: [],
    prompts: [],
    defaultModel,
    currentModel: () => selectedModel,
    followAborted: (sessionId) => follows.get(sessionId)?.signal.aborted ?? false,
    ctx: {
      get(name) {
        return name === 'messageFeedback' && feedbackAvailable ? messageFeedback : undefined;
      },
      modelController: {
        async catalog() {
          return {
            default: defaultModel,
            routableProviders: ['deepseek'],
            groups: [{
              id: 'deepseek',
              name: 'DeepSeek',
              models: [
                { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                {
                  id: 'deepseek-reasoner',
                  name: 'DeepSeek Reasoner',
                  reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
                },
              ],
            }],
            failures: [],
          };
        },
      },
      on(name, listener) {
        interactionListeners.set(name, listener);
        return () => { if (interactionListeners.get(name) === listener) interactionListeners.delete(name); };
      },
      llm: {
        listProviders: () => [{ id: 'deepseek' }],
        async listModels(provider) {
          return [
            { provider, id: 'deepseek-chat' },
            { provider, id: 'deepseek-reasoner' },
          ];
        },
        async resolveCallConfig(selection) {
          if (selection.reasoningEffort !== undefined && selection.model !== 'deepseek-reasoner') {
            throw new Error('reasoning effort is unsupported');
          }
          return selection;
        },
      },
      workspaceRegistry: fixtureWorkspaceRegistry(workspaces),
      sessionQuery: {
        async traceSession(_sessionId) {
          return {
            complete: true,
            ancestors: [{ header: { id: existingSessionId } }],
            root: { header: { id: existingSessionId } },
          };
        },
      },
      workspaceFiles: {
        async scopeOf(sessionId) {
          assert.equal(sessionId, existingSessionId);
          return { sessionId, roots: [{ host: { kind: 'local' as const }, rootDir: workspaceRoot }] };
        },
        async readBytes(scope, location, options, signal) {
          host.attachmentReads += 1;
          try {
            assert.deepEqual(scope, {
              sessionId: existingSessionId,
              roots: [{ host: { kind: 'local' }, rootDir: workspaceRoot }],
            });
            assert.deepEqual(location, { path: await realpath(attachmentPath) });
            assert.equal(signal.aborted, false);
            // Match DSH 0.2.2-rc.5: one ranged window is 2 MiB, while a complete file
            // may be 32 MiB. This catches an invalid 20 MiB window request.
            if (options.range && (options.range.length ?? 2_097_152) > 2_097_152) {
              throw Object.assign(new Error('window too large'), { code: 'workspace-file/too-large' });
            }
            if (!options.range && attachmentBytes.byteLength > 33_554_432) {
              throw Object.assign(new Error('file too large'), { code: 'workspace-file/too-large' });
            }
            return { data: attachmentBytes, offset: 0, eof: true, bytes: attachmentBytes.byteLength };
          } catch (error) {
            serverLog.push(`attachment Host read failed: ${String(error)}\n`);
            throw error;
          }
        },
        async stat(_scope, location) {
          return { absolutePath: location.path, version: '1', bytes: attachmentBytes.byteLength };
        },
      },
      fileUploads: {
        async uploadImageStream({ name, mediaType, data }) {
          const bytes = await collectUploadBytes(data);
          host.uploads.push({
            kind: 'image', name: name ?? '', mime: mediaType, bytes,
          });
          return { receiptId: 'e2e-image-receipt' };
        },
        async uploadStream({ name, data }) {
          const bytes = await collectUploadBytes(data);
          host.uploads.push({
            kind: 'file', name: name ?? '', mime: 'application/octet-stream', bytes,
          });
          return { receiptId: 'e2e-file-receipt' };
        },
      },
      sessionController: {
        async list() {
          host.listCalls++;
          return {
            items: workspaces.flatMap((workspace) => workspace.sessionIds.map((sessionId, index) => ({
              sessionId, updatedAt: Date.now() - index * 1_000, running: false, blank: false, agentAvailable: true,
              projections: { kind: 'sequenced', asOfSeq: 1, values: { title: sessionId } },
            }))),
          };
        },
        async create({ workspaceId, agentPreset }: SessionCreateRequest) {
          assert.equal(workspaceId, 'ws-1');
          host.createCalls += 1;
          host.createPresets.push(agentPreset);
          const workspace = workspaces[0];
          assert.ok(workspace);
          const sessionId = host.createCalls === 1 ? 'created-session' : `mobile-created-session-${host.createCalls - 1}`;
          (workspace.sessionIds as string[]).push(sessionId);
          return { sessionId, agentPreset: agentPreset ?? 'desktop-default' };
        },
        async events(request: SessionPageRequest) {
          assert.equal(request.throughSeq, undefined, 'rc5 resolves the exact history cut');
          return {
            cursor: 5,
            records: [
              { type: 'event' as const, event: { type: 'user/message', seq: 1, time: 1_000, data: { id: 'e2e-user', role: 'user', content: [{ type: 'text', text: '/dshc-expert-quality-mentor-aaaaaaaaaaaa existing question' }] } } },
              { type: 'event' as const, event: { type: 'turn/start', seq: 2, time: 1_500, data: { turn: 1 } } },
              { type: 'event' as const, event: { type: 'deliverables/presented', seq: 3, time: 1_750, data: { turn: 1, callId: 'present-1', files: [{ path: attachmentPath, description: 'E2E diagram' }] } } },
              { type: 'event' as const, event: { type: 'assistant/message', seq: 4, time: 2_000, data: { message: { id: 'e2e-assistant', content: [{ type: 'text', text: 'existing answer' }] } } } },
              { type: 'event' as const, event: { type: 'turn/end', seq: 5, time: 3_000, data: { reason: 'completed' } } },
            ],
            hasMore: false,
          };
        },
        async state({ sessionId }) { return { queue: pending.get(sessionId) ?? [] }; },
        async updateQueue({ sessionId, itemId, action }) {
          const items = pending.get(sessionId) ?? [];
          assert.ok(items.some((item) => item.id === itemId));
          assert.ok(action.kind === 'remove' || action.kind === 'steer');
          pending.set(sessionId, items.filter((item) => item.id !== itemId));
          return { accepted: true };
        },
        async prompt(request: SessionPromptRequest) {
          if (request.requestId === mobileWireRequestId(mobileUserId, mobilePromptRequestId)
            || request.requestId === mobileWireRequestId(mobileUserId, mobileAttachmentPromptRequestId)) {
            const items = pending.get(request.sessionId) ?? [];
            items.push({ id: request.requestId + '-occurrence', rpcId: request.requestId, placement: 'queued', content: request.content });
            pending.set(request.sessionId, items);
          }
          host.promptCalls += 1;
          host.prompts.push(request);
          if (request.requestId === promptRequestId) {
            assert.equal(request.requestId, promptRequestId);
            const follow = follows.get(request.sessionId);
            assert.ok(follow, 'prompt requires an active follow fixture');
            follow.push({ type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, chunk: { type: 'text-delta', text: 'working' } } });
            follow.push({ type: 'event', event: { type: 'user/message', seq: 2, time: 2_000, data: { source: { rpcId: request.requestId } } } });
            follow.push({ type: 'event', event: { type: 'turn/end', seq: 3, time: 3_000, data: { reason: 'completed' } } });
          }
          return { accepted: true };
        },
        async projections() {
          return {
            kind: 'sequenced' as const,
            asOfSeq: 1,
            values: {
              modelSelection: {
                lastUsed: null,
                next: selectedModel === defaultModel ? null : selectedModel,
              },
            },
          };
        },
        async resolveAgent(sessionId) {
          return {
            agent: {
              id: sessionId,
              model: {
                select(selection: ModelSelection) {
                  host.modelSelectCalls += 1;
                  selectedModel = selection;
                  follows.get(sessionId)?.push({
                    type: 'event',
                    event: { type: 'model/selection', seq: 2, time: 4_000, data: selection },
                  });
                },
              },
            },
          };
        },
        cancel() { return { accepted: true }; },
        follow(request: SessionFollowRequest, signal: AbortSignal) {
          assert.equal(request.address.kind, 'session');
          const follow = new FollowQueue(request.address.sessionId, signal);
          follows.set(request.address.sessionId, follow);
          return follow.iterable();
        },
      },
    },
  };
  return host;
}

class FollowQueue {
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly #queue: (SessionFollowFrame | null)[] = [];
  #waiter: ((frame: SessionFollowFrame | null) => void) | null = null;

  constructor(sessionId: string, signal: AbortSignal) {
    this.sessionId = sessionId;
    this.signal = signal;
    signal.addEventListener('abort', () => this.push(null), { once: true });
  }

  push(frame: SessionFollowFrame | null): void {
    if (this.#waiter) {
      this.#waiter(frame);
      this.#waiter = null;
    } else this.#queue.push(frame);
  }

  async *iterable(): AsyncGenerator<SessionFollowFrame> {
    yield {
      type: 'snapshot',
      header: { id: this.sessionId, createdAt: 500, version: 1, isSeeded: false },
      cursor: 1, records: [], hasMore: false, projections: { asOfSeq: 1, values: {} },
    };
    while (!this.signal.aborted) {
      const frame = this.#queue.length
        ? this.#queue.shift()
        : await new Promise<SessionFollowFrame | null>((resolveFrame) => { this.#waiter = resolveFrame; });
      if (!frame) return;
      yield frame;
    }
  }
}

class EventClient {
  readonly messages: UnknownRecord[] = [];
  readonly #ws: WebSocket;

  constructor(url: string, authToken: string) {
    this.#ws = new WebSocket(url, { headers: { Authorization: `Bearer ${authToken}` } });
    this.#ws.on('message', (data: RawData) => {
      const value: unknown = JSON.parse(data.toString());
      if (isRecord(value)) this.messages.push(value);
    });
  }

  open(): Promise<void> {
    return new Promise((resolveOpen, reject) => {
      this.#ws.once('open', resolveOpen);
      this.#ws.once('error', reject);
    });
  }

  waitFor(predicate: (message: UnknownRecord) => boolean): Promise<void> {
    return waitFor(() => this.messages.some(predicate), 'expected WebSocket event');
  }

  close(): void {
    this.#ws.close();
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, description: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await predicate()) return;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function startTemporaryPostgres(): Promise<{ readonly name: string; readonly dsn: string }> {
  const requestedPort = process.env.DSH_CONNECT_E2E_PG_PORT ?? '';
  if (requestedPort && (!/^\d+$/.test(requestedPort) || Number(requestedPort) < 1 || Number(requestedPort) > 65_535)) {
    throw new Error('DSH_CONNECT_E2E_PG_PORT must be a valid TCP port');
  }
  const port = requestedPort ? Number(requestedPort) : await availablePort();
  const name = `dsh-connect-e2e-${process.pid}-${Date.now()}`;
  const image = process.env.DSH_CONNECT_TEST_PG_IMAGE ?? 'docker.m.daocloud.io/library/postgres:18';
  try {
    execFileSync('docker', [
      'run', '-d', '--rm', '--name', name,
      '-e', 'POSTGRES_USER=dsh', '-e', 'POSTGRES_PASSWORD=dsh', '-e', 'POSTGRES_DB=postgres',
      '-p', `127.0.0.1:${port}:5432`, image,
    ], { stdio: 'inherit' });
    for (let attempt = 0; attempt < 240; attempt += 1) {
      try {
        execFileSync('docker', ['exec', name, 'pg_isready', '-U', 'dsh', '-d', 'postgres'], { stdio: 'ignore' });
        console.log(`PostgreSQL E2E uses isolated container ${name} on 127.0.0.1:${port}`);
        return { name, dsn: `postgres://dsh:dsh@127.0.0.1:${port}/postgres?sslmode=disable` };
      } catch {
        await delay(250);
      }
    }
    throw new Error(`PostgreSQL container ${name} did not become ready within 60 seconds`);
  } catch (error) {
    try { execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' }); } catch { /* Best-effort cleanup. */ }
    throw error;
  }
}

function availablePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const listener = createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const address = listener.address() as AddressInfo | string | null;
      if (!address || typeof address === 'string') {
        listener.close();
        reject(new Error('TCP listener did not expose a port'));
        return;
      }
      const { port: available } = address;
      listener.close(() => resolvePort(available));
    });
  });
}

await main();
