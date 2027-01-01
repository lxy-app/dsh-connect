import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  SessionEventsPage as TargetEventsPage,
  SessionListRequest as TargetListRequest,
  SessionPageRequest as TargetPageRequest,
  SessionFollowFrame as TargetFollowFrame,
  SessionFollowRequest as TargetFollowRequest,
  SessionPromptRequest as TargetPromptRequest,
  SessionSummary as TargetSessionSummary,
  SessionUpdateQueueRequest as TargetQueueRequest,
  SessionUpdateQueueValue as TargetQueueValue,
} from '@deepseek-ai/dsh-api-session-controller';
import type { SessionController as TargetSessionController } from '@deepseek-ai/dsh-api-session-controller';
import type {
  ModelCatalog as TargetModelCatalog,
  ModelController as TargetModelController,
} from '@deepseek-ai/dsh-api-settings-controller';
import type { Workspace as TargetWorkspace } from '@deepseek-ai/dsh-workspace';
import type { PromptSection as TargetPromptSection } from '@deepseek-ai/dsh-system-prompt';
import type {
  HostWorkspace,
  HostModelController,
  ModelCatalog,
  SessionController,
  SessionListRequest,
  SessionPage,
  SessionPageRequest,
  SessionSummary,
} from '../src/host-api.js';
import { pageInput } from '../src/lib/input-validation.js';
import { workspaceMainDirectory } from '../src/lib/workspace-directory.js';
import { fixtureWorkspace, fixtureWorkspaceRegistry } from './workspace-fixture.js';

type Assert<Value extends true> = Value;
type TargetPromptAssembleContext = Parameters<Exclude<TargetPromptSection['text'], string>>[0];

/** Compile-time guards against the exact DSH 0.4.1-alpha.1 development contracts. */
export type WorkspaceRemainsReadable = Assert<TargetWorkspace extends HostWorkspace ? true : false>;
export type RemovedWorkspacePathStaysRemoved = Assert<'path' extends keyof TargetWorkspace ? false : true>;
export type PromptAgentRemainsAvailable = Assert<'agent' extends keyof TargetPromptAssembleContext ? true : false>;
export type SessionListMatches = Assert<TargetListRequest extends SessionListRequest ? true : false>;
export type RemovedWorkspaceHintStaysRemoved = Assert<'workspaceIds' extends keyof TargetListRequest ? false : true>;
export type RemovedSessionCatalogStaysRemoved = Assert<'modelCatalog' extends keyof TargetSessionController ? false : true>;
export type PageCutMatches = Assert<TargetPageRequest['throughSeq'] extends SessionPageRequest['throughSeq'] ? true : false>;
export type PageCursorMatches = Assert<TargetEventsPage['cursor'] extends SessionPage['cursor'] ? true : false>;
export type SummaryRemainsReadable = Assert<TargetSessionSummary extends SessionSummary ? true : false>;
export type SessionListCallable = Assert<TargetSessionController['list'] extends SessionController['list'] ? true : false>;
export type SessionCreateCallable = Assert<TargetSessionController['create'] extends SessionController['create'] ? true : false>;
export type SessionEventsInputMatches = Assert<SessionPageRequest extends Omit<TargetPageRequest, 'address'> ? true : false>;
export type SessionEventsOutputMatches = Assert<Awaited<ReturnType<TargetSessionController['events']>> extends SessionPage ? true : false>;
export type SessionPromptInputMatches = Assert<import('../src/host-api.js').SessionPromptRequest extends Omit<TargetPromptRequest, 'requestId' | 'sessionId' | 'content'> ? true : false>;
export type SessionPromptTextMatches = Assert<Extract<TargetPromptRequest['content'][number], { readonly type: 'text' }> extends Extract<import('../src/host-api.js').HostPromptContentPart, { readonly type: 'text' }> ? true : false>;
export type SessionPromptFileMatches = Assert<Extract<TargetPromptRequest['content'][number], { readonly type: 'file' }> extends { readonly type: 'file'; readonly receiptId: string & {} } ? true : false>;
export type SessionPromptOutputMatches = Assert<Awaited<ReturnType<TargetSessionController['prompt']>> extends Awaited<ReturnType<SessionController['prompt']>> ? true : false>;
export type SessionProjectionsCallable = Assert<TargetSessionController['projections'] extends SessionController['projections'] ? true : false>;
export type SessionAgentCallable = Assert<TargetSessionController['resolveAgent'] extends SessionController['resolveAgent'] ? true : false>;
export type SessionCancelCallable = Assert<TargetSessionController['cancel'] extends SessionController['cancel'] ? true : false>;
export type SessionFollowInputMatches = Assert<import('../src/host-api.js').SessionFollowRequest extends Omit<TargetFollowRequest, 'address'> ? true : false>;
export type SessionFollowOutputMatches = Assert<TargetFollowFrame extends import('../src/host-api.js').SessionFollowFrame ? true : false>;
export type SessionStateCallable = Assert<NonNullable<TargetSessionController['state']> extends NonNullable<SessionController['state']> ? true : false>;
export type SessionQueueInputMatches = Assert<Parameters<NonNullable<SessionController['updateQueue']>>[0] extends Omit<TargetQueueRequest, 'itemId' | 'sessionId'> ? true : false>;
export type SessionQueueOutputMatches = Assert<TargetQueueValue extends Awaited<ReturnType<NonNullable<SessionController['updateQueue']>>> ? true : false>;
export type ModelCatalogMovedToModelController = Assert<TargetModelController['catalog'] extends HostModelController['catalog'] ? true : false>;
export type ModelCatalogRemainsReadable = Assert<TargetModelCatalog extends ModelCatalog ? true : false>;

type TargetSessionState = Awaited<ReturnType<NonNullable<TargetSessionController['state']>>>;
type TargetPromptValue = Awaited<ReturnType<TargetSessionController['prompt']>>;
/** DSH 0.4.1 splits step admission from the pending inbox and enriches passive state. */
export type StateCursorPresent = Assert<TargetSessionState['cursor'] extends number ? true : false>;
export type StateActivePresent = Assert<TargetSessionState['active'] extends boolean ? true : false>;
export type StatePendingInputPresent = Assert<TargetSessionState['pendingInput'] extends readonly unknown[] ? true : false>;
export type PromptAdmittedPresent = Assert<'admitted' extends keyof TargetPromptValue ? true : false>;
export type FollowActivatePresent = Assert<'activate' extends keyof TargetFollowRequest ? true : false>;

test('DSH 0.4 list has no workspace filter; Connector filters the full result locally', () => {
  const request: SessionListRequest = {};
  // @ts-expect-error The unsupported Host hint would make the call less restrictive, not more.
  const invalid: SessionListRequest = { workspaceIds: ['workspace-1'] };
  assert.deepEqual(request, {});
  assert.ok(invalid);
});

test('DSH 0.4 history keeps an optional request cut and required response cursor', () => {
  const request = pageInput({ sessionId: 'session-1' });
  assert.equal(request.throughSeq, undefined);

  const targetPage: TargetEventsPage = { cursor: 0, records: [], hasMore: false };
  const page: SessionPage = targetPage;
  assert.equal(page.cursor, 0);
});

test('DSH 0.4 workspace paths resolve through the default Environment only', () => {
  const workspace = fixtureWorkspace({ id: 'ws-1', path: '/work/from-environment', title: 'One' });
  const registry = fixtureWorkspaceRegistry([workspace]);
  assert.equal(workspaceMainDirectory(registry, workspace), '/work/from-environment');
  assert.throws(() => workspaceMainDirectory(registry, { ...workspace, defaultEnvironmentId: 'missing' }),
    /Unknown test environment/);
});
