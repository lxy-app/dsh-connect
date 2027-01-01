import type { SessionAddress, SessionPageRequest, TurnWindow } from '../host-api.js';
import type { MessageFeedbackCategory, MessageFeedbackRating } from '../types.js';
import { isRecord } from '../types.js';
import { protocolError } from './request-cache.js';

export interface PromptInputParams {
  readonly sessionId: unknown;
  readonly mode?: 'queue' | 'steer';
  readonly content?: unknown;
  readonly clientTimeZone?: string;
}

export interface PageInputParams {
  readonly sessionId: unknown;
  readonly throughSeq?: unknown;
  readonly beforeSeq?: unknown;
  readonly cursor?: unknown;
  readonly maxMessages?: unknown;
  readonly limit?: unknown;
  readonly turnWindow?: TurnWindow;
}

export interface SessionSyncInputParams {
  readonly sessionId: unknown;
  readonly workspaceId?: unknown;
  readonly afterSeq?: unknown;
  readonly limit?: unknown;
}

export interface SessionSyncInput {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly afterSeq?: number;
  readonly limit: number;
}

export const SESSION_SYNC_DEFAULT_LIMIT = 100;
export const SESSION_SYNC_MAX_LIMIT = 200;

export const SESSION_MESSAGE_FETCH_DEFAULT_LIMIT = 32_768;
export const SESSION_MESSAGE_FETCH_MIN_LIMIT = 1_024;
export const SESSION_MESSAGE_FETCH_MAX_LIMIT = 49_152;

export interface SessionMessageFetchInputParams {
  readonly sessionId?: unknown;
  readonly workspaceId?: unknown;
  readonly seq?: unknown;
  readonly offsetBytes?: unknown;
  readonly limitBytes?: unknown;
}

export interface SessionMessageFetchInput {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly seq: number;
  readonly offsetBytes: number;
  readonly limitBytes: number;
}

/** Strict v1 `session.message.fetch` params: real JSON integers only, never coerced strings. */
export function sessionMessageFetchInput(params: unknown): SessionMessageFetchInput {
  if (!isRecord(params) || Array.isArray(params)) {
    throw protocolError('invalid_request', 'command params must be an object');
  }
  assertAllowedKeys(params, ['sessionId', 'workspaceId', 'seq', 'offsetBytes', 'limitBytes']);
  const sessionId = sessionAddress(params.sessionId).sessionId;
  const workspaceId = requiredText(params.workspaceId, 'workspaceId', 128);
  const seq = strictNonNegativeInt(params.seq, 'seq');
  const offsetBytes = params.offsetBytes === undefined
    ? 0
    : strictNonNegativeInt(params.offsetBytes, 'offsetBytes');
  let limitBytes = SESSION_MESSAGE_FETCH_DEFAULT_LIMIT;
  if (params.limitBytes !== undefined) {
    if (typeof params.limitBytes !== 'number' || !Number.isSafeInteger(params.limitBytes)
      || params.limitBytes < SESSION_MESSAGE_FETCH_MIN_LIMIT || params.limitBytes > SESSION_MESSAGE_FETCH_MAX_LIMIT) {
      throw protocolError('invalid_request', `limitBytes must be an integer between ${SESSION_MESSAGE_FETCH_MIN_LIMIT} and ${SESSION_MESSAGE_FETCH_MAX_LIMIT}`);
    }
    limitBytes = params.limitBytes;
  }
  return { sessionId, workspaceId, seq, offsetBytes, limitBytes };
}

function strictNonNegativeInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw protocolError('invalid_request', `${name} must be a non-negative safe integer`);
  }
  return value;
}

/**
 * Strict v1 `session.sync` params: only sessionId, workspaceId, afterSeq and limit.
 * `afterSeq` and `limit` must be real JSON integers (never coerced from strings or booleans).
 */
export function sessionSyncInput(params: unknown): SessionSyncInput {
  if (!isRecord(params) || Array.isArray(params)) {
    throw protocolError('invalid_request', 'command params must be an object');
  }
  assertAllowedKeys(params, ['sessionId', 'workspaceId', 'afterSeq', 'limit']);
  const sessionId = sessionAddress(params.sessionId).sessionId;
  const workspaceId = requiredText(params.workspaceId, 'workspaceId', 128);
  let afterSeq: number | undefined;
  if (params.afterSeq !== undefined) {
    if (typeof params.afterSeq !== 'number' || !Number.isSafeInteger(params.afterSeq) || params.afterSeq < 0) {
      throw protocolError('invalid_request', 'afterSeq must be a non-negative safe integer');
    }
    afterSeq = params.afterSeq === 0 ? 0 : params.afterSeq;
  }
  let limit = SESSION_SYNC_DEFAULT_LIMIT;
  if (params.limit !== undefined) {
    if (typeof params.limit !== 'number' || !Number.isSafeInteger(params.limit)
      || params.limit < 1 || params.limit > SESSION_SYNC_MAX_LIMIT) {
      throw protocolError('invalid_request', `limit must be an integer between 1 and ${SESSION_SYNC_MAX_LIMIT}`);
    }
    limit = params.limit;
  }
  return {
    sessionId,
    workspaceId,
    ...(afterSeq === undefined ? {} : { afterSeq }),
    limit,
  };
}

export interface GeneratedExpertRefInput {
  readonly name: string;
  readonly revision: string;
}

const GENERATED_EXPERT_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const GENERATED_EXPERT_REVISION = /^[a-f0-9]{64}$/;

export function generatedExpertRefInput(value: unknown): GeneratedExpertRefInput {
  if (!isRecord(value)) throw protocolError('invalid_request', 'expert must contain name and revision');
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('name') || !keys.includes('revision')
    || typeof value.name !== 'string' || typeof value.revision !== 'string'
    || value.name.length === 0 || value.name.length > 64 || !GENERATED_EXPERT_NAME.test(value.name)
    || !GENERATED_EXPERT_REVISION.test(value.revision)) {
    throw protocolError('invalid_request', 'expert must contain a valid name and exact revision');
  }
  return { name: value.name, revision: value.revision };
}

export function generatedExpertListInput(params: unknown): { readonly workspaceId: string } {
  if (!isRecord(params) || Object.keys(params).some((key) => key !== 'workspaceId')) {
    throw protocolError('invalid_request', 'Generated expert list accepts only workspaceId');
  }
  return { workspaceId: requiredText(params.workspaceId, 'workspaceId', 128) };
}

export function sessionAddress(sessionId: unknown): SessionAddress {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw protocolError('invalid_request', 'sessionId is required');
  }
  return { kind: 'session', sessionId };
}

export interface PromptContentInput {
  readonly type: 'text';
  readonly text: string;
}

/** One attachment reference the Server verified before forwarding the prompt. */
export interface PromptAttachmentInput {
  readonly type: 'image' | 'file';
  readonly attachmentId: string;
  /** Server-owned display metadata; optional for compatibility with older Servers. */
  readonly name?: string;
  readonly mime?: string;
}

/** One Host prompt content part: text stays inline, attachments cite an id. */
export type PromptPartInput = PromptContentInput | PromptAttachmentInput;

/** Connector-side prompt request, still carrying attachment ids for admission. */
export interface PromptRequestInput {
  readonly requestId: string;
  readonly sessionId: string;
  readonly mode: 'queue' | 'steer';
  readonly content: readonly PromptPartInput[];
  readonly attachments?: readonly PromptAttachmentInput[];
  readonly clientTimeZone?: string;
}

export function promptInput(params: PromptInputParams, requestId: string): PromptRequestInput {
  if (params.mode !== undefined && params.mode !== 'queue' && params.mode !== 'steer') {
    throw protocolError('invalid_request', 'mode must be queue or steer');
  }
  if (!Array.isArray(params.content) || params.content.length === 0) {
    throw protocolError('invalid_request', 'At least one prompt content part is required');
  }
  const content = params.content.map((part: unknown): PromptPartInput => {
    if (!isRecord(part) || typeof part.type !== 'string') {
      throw protocolError('unsupported_content', 'Prompt content parts must be text or an attachment');
    }
    if (part.type === 'text') {
      if (typeof part.text !== 'string' || !part.text.trim()) {
        throw protocolError('unsupported_content', 'Text prompt parts must carry non-empty text');
      }
      return { type: 'text', text: part.text };
    }
    if (part.type === 'image' || part.type === 'file') {
      if (typeof part.attachmentId !== 'string' || !part.attachmentId.trim()) {
        throw protocolError('unsupported_content', 'Attachment parts must carry an attachmentId');
      }
      return {
        type: part.type,
        attachmentId: part.attachmentId,
        ...part.name === undefined ? {} : { name: requiredText(part.name, 'name', 256) },
        ...part.mime === undefined ? {} : { mime: requiredText(part.mime, 'mime', 128) },
      };
    }
    throw protocolError('unsupported_content', 'Prompt content parts must be text or an attachment');
  });
  const textBytes = content.reduce(
    (total, part) => total + (part.type === 'text' ? Buffer.byteLength(part.text) : 0),
    0,
  );
  if (textBytes > 64 * 1024) {
    throw protocolError('payload_too_large', 'Text prompts are limited to 64 KiB');
  }
  const attachments = content.filter((part): part is PromptAttachmentInput => part.type !== 'text');
  const hostContent = content.map((part) => (part.type === 'text' ? part : {
    type: part.type,
    attachmentId: part.attachmentId,
    ...part.name === undefined ? {} : { name: part.name },
    ...part.mime === undefined ? {} : { mime: part.mime },
  }));
  return {
    requestId,
    sessionId: sessionAddress(params.sessionId).sessionId,
    mode: params.mode ?? 'queue',
    content: hostContent,
    ...(attachments.length === 0 ? {} : { attachments }),
    clientTimeZone: params.clientTimeZone ?? 'UTC',
  };
}

export function pageInput(params: PageInputParams): SessionPageRequest {
  const input: {
    address: SessionAddress;
    throughSeq?: number;
    maxMessages: number;
    beforeSeq?: number;
    turnWindow?: TurnWindow;
  } = {
    address: sessionAddress(params.sessionId),
    maxMessages: Math.min(200, Math.max(1, Number(params.maxMessages ?? params.limit ?? 50))),
  };
  if (params.throughSeq !== undefined) {
    input.throughSeq = nonNegativeInteger(params.throughSeq, 'throughSeq', -1);
  }
  if (!Number.isSafeInteger(input.maxMessages)) {
    throw protocolError('invalid_request', 'maxMessages must be an integer');
  }
  const beforeSeq = params.beforeSeq ?? params.cursor;
  if (beforeSeq !== undefined) {
    input.beforeSeq = nonNegativeInteger(beforeSeq, 'beforeSeq');
  }
  if (params.turnWindow !== undefined) input.turnWindow = params.turnWindow;
  return input;
}

export interface SessionModelCatalogInputParams {
  readonly sessionId?: unknown;
  readonly workspaceId: unknown;
}

export interface SessionModelSelectInputParams extends SessionModelCatalogInputParams {
  readonly provider: unknown;
  readonly model: unknown;
  readonly reasoningEffort?: unknown;
}

export function modelCatalogInput(params: SessionModelCatalogInputParams): {
  readonly sessionId?: string;
  readonly workspaceId: string;
} {
  assertAllowedKeys(params, ['sessionId', 'workspaceId']);
  return {
    ...params.sessionId === undefined ? {} : { sessionId: sessionAddress(params.sessionId).sessionId },
    workspaceId: requiredText(params.workspaceId, 'workspaceId', 128),
  };
}

export function presetGetInput(params: SessionModelCatalogInputParams): {
  readonly sessionId: string;
  readonly workspaceId: string;
} {
  assertAllowedKeys(params, ['sessionId', 'workspaceId']);
  return {
    sessionId: sessionAddress(params.sessionId).sessionId,
    workspaceId: requiredText(params.workspaceId, 'workspaceId', 128),
  };
}

export function modelSelectInput(params: SessionModelSelectInputParams): {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
} {
  assertAllowedKeys(params, ['sessionId', 'workspaceId', 'provider', 'model', 'reasoningEffort']);
  return {
    sessionId: sessionAddress(params.sessionId).sessionId,
    workspaceId: requiredText(params.workspaceId, 'workspaceId', 128),
    provider: requiredText(params.provider, 'provider', 128),
    model: requiredText(params.model, 'model', 256),
    ...params.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: requiredText(params.reasoningEffort, 'reasoningEffort', 64) },
  };
}

export interface SessionFeedbackListInputParams {
  readonly sessionId: unknown;
  readonly workspaceId: unknown;
}

export interface SessionFeedbackPutInputParams extends SessionFeedbackListInputParams {
  readonly messageId: unknown;
  readonly rating: unknown;
  readonly category?: unknown;
  readonly note?: unknown;
  readonly ifVersion?: unknown;
}

export interface SessionFeedbackDeleteInputParams extends SessionFeedbackListInputParams {
  readonly messageId: unknown;
  readonly ifVersion?: unknown;
}

export interface FeedbackListInput {
  readonly sessionId: string;
  readonly workspaceId: string;
}

export interface FeedbackPutInput extends FeedbackListInput {
  readonly messageId: string;
  readonly rating: MessageFeedbackRating;
  readonly category?: MessageFeedbackCategory;
  readonly note?: string;
  readonly ifVersion: string | null;
}

export interface FeedbackDeleteInput extends FeedbackListInput {
  readonly messageId: string;
  readonly ifVersion: string;
}

const FEEDBACK_CATEGORIES: ReadonlySet<string> = new Set([
  'task-result',
  'instruction-following',
  'product-interaction',
  'service-stability',
  'resource-cost',
  'security-privacy-permission',
  'other',
]);

export function feedbackListInput(params: SessionFeedbackListInputParams): FeedbackListInput {
  assertAllowedKeys(params, ['sessionId', 'workspaceId']);
  return feedbackAddress(params);
}

function feedbackAddress(params: SessionFeedbackListInputParams): FeedbackListInput {
  return {
    sessionId: sessionAddress(params.sessionId).sessionId,
    workspaceId: requiredText(params.workspaceId, 'workspaceId', 128),
  };
}

export function feedbackPutInput(params: SessionFeedbackPutInputParams): FeedbackPutInput {
  assertAllowedKeys(params, ['sessionId', 'workspaceId', 'messageId', 'rating', 'category', 'note', 'ifVersion']);
  if (params.rating !== 'positive' && params.rating !== 'negative') {
    throw protocolError('invalid_request', 'rating must be positive or negative');
  }
  if (params.category !== undefined && (typeof params.category !== 'string' || !FEEDBACK_CATEGORIES.has(params.category))) {
    throw protocolError('invalid_request', 'category is not a supported message feedback category');
  }
  if (params.note !== undefined && (typeof params.note !== 'string' || params.note.trim().length === 0)) {
    throw protocolError('invalid_request', 'note must be a non-blank string when supplied');
  }
  if (!Object.hasOwn(params, 'ifVersion')
    || (params.ifVersion !== null && !isFeedbackVersion(params.ifVersion))) {
    throw protocolError('invalid_request', 'ifVersion must be an opaque version string or null');
  }
  return {
    ...feedbackAddress(params),
    messageId: requiredText(params.messageId, 'messageId', 128),
    rating: params.rating,
    ...params.category === undefined ? {} : { category: params.category as MessageFeedbackCategory },
    ...params.note === undefined ? {} : { note: params.note as string },
    ifVersion: params.ifVersion as string | null,
  };
}

export function feedbackDeleteInput(params: SessionFeedbackDeleteInputParams): FeedbackDeleteInput {
  assertAllowedKeys(params, ['sessionId', 'workspaceId', 'messageId', 'ifVersion']);
  if (!Object.hasOwn(params, 'ifVersion') || !isFeedbackVersion(params.ifVersion)) {
    throw protocolError('invalid_request', 'ifVersion must be an opaque version string');
  }
  return {
    ...feedbackAddress(params),
    messageId: requiredText(params.messageId, 'messageId', 128),
    ifVersion: params.ifVersion,
  };
}

function isFeedbackVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && !value.includes('\0');
}

function assertAllowedKeys(value: unknown, allowed: readonly string[]): void {
  if (!isRecord(value)) throw protocolError('invalid_request', 'command params must be an object');
  const accepted = new Set(allowed);
  const unknown = Object.keys(value).find((key) => !accepted.has(key));
  if (unknown !== undefined) throw protocolError('invalid_request', `Unsupported parameter: ${unknown}`);
}

function requiredText(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
    throw protocolError('invalid_request', `${name} must be a non-empty string of at most ${maxLength} characters`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, name: string, minimum = 0): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum) {
    throw protocolError('invalid_request', `${name} must be a safe integer greater than or equal to ${minimum}`);
  }
  return number;
}
