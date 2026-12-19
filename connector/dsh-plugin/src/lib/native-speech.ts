import { randomUUID } from 'node:crypto';
import type {
  HostReadAloud,
  HostReadAloudStatus,
  HostReadingPlan,
  HostSpeechCatalog,
  HostSpeechController,
} from '../host-api.js';
import type { UnknownRecord } from '../types.js';
import { isRecord } from '../types.js';
import type { CommandContext } from './command-handler.js';
import { protocolError, ProtocolError } from './request-cache.js';
import type { WorkspacePolicy } from './workspace-policy.js';

export const NATIVE_SPEECH_METHODS = [
  'speech.catalog',
  'speech.asr.start',
  'speech.asr.chunk',
  'speech.asr.finish',
  'speech.asr.cancel',
  'speech.tts.start',
  'speech.tts.next',
  'speech.tts.stop',
] as const;

export type NativeSpeechMethod = (typeof NATIVE_SPEECH_METHODS)[number];
export const NATIVE_SPEECH_MAX_CHUNK_BYTES = 16 * 1024;
const MAX_UPLOADS = 4;
const MAX_PLAYBACKS = 2;
const UPLOAD_IDLE_MS = 5 * 60_000;
const PLAYBACK_IDLE_MS = 2 * 60_000;
const MAX_PCM_FRAME_BYTES = 24 * 1024;
const MAX_TTS_RESPONSE_PCM_BYTES = 24 * 1024;

interface UploadState {
  readonly workspaceId: string;
  readonly ownerId: string;
  readonly speech: HostSpeechController;
  readonly language?: string;
  readonly chunks: string[];
  readonly maxPcmBytes: number;
  readonly maxDurationSeconds: number;
  readonly providerId: string;
  readonly controller: AbortController;
  bytes: number;
  touchedAt: number;
  finishing: boolean;
}

interface PlaybackState {
  readonly workspaceId: string;
  readonly ownerId: string;
  readonly reader: HostReadAloud;
  readonly sessionId: string;
  readonly messageId: string;
  readonly plan: HostReadingPlan;
  readonly controller: AbortController;
  segmentIndex: number;
  iterator: AsyncIterator<{ readonly pcm: string }> | null;
  busy: boolean;
  touchedAt: number;
}

export interface NativeSpeechBridgeOptions {
  readonly policy: WorkspacePolicy;
  readonly speechController?: HostSpeechController | (() => HostSpeechController | undefined) | undefined;
  readonly readAloud?: HostReadAloud | (() => HostReadAloud | undefined) | undefined;
  readonly authorizeSession: (sessionId: string, workspaceId: string) => Promise<string>;
  readonly now?: () => number;
}

/** Owner-authorized, memory-only adaptation of DSH's experimental speech services. */
export class NativeSpeechBridge {
  readonly #policy: WorkspacePolicy;
  readonly #speechController: NativeSpeechBridgeOptions['speechController'];
  readonly #readAloud: NativeSpeechBridgeOptions['readAloud'];
  readonly #authorizeSession: NativeSpeechBridgeOptions['authorizeSession'];
  readonly #now: () => number;
  readonly #uploads = new Map<string, UploadState>();
  readonly #playbacks = new Map<string, PlaybackState>();
  readonly #sweeper: NodeJS.Timeout;

  constructor(options: NativeSpeechBridgeOptions) {
    this.#policy = options.policy;
    this.#speechController = options.speechController;
    this.#readAloud = options.readAloud;
    this.#authorizeSession = options.authorizeSession;
    this.#now = options.now ?? Date.now;
    this.#sweeper = setInterval(() => this.#prune(), 30_000);
    this.#sweeper.unref();
  }

  async execute(method: string, params: UnknownRecord, context: CommandContext): Promise<unknown> {
    this.#prune();
    owner(params);
    switch (method) {
      case 'speech.catalog': return await this.#catalog(params, context.signal);
      case 'speech.asr.start': return this.#startAsr(params);
      case 'speech.asr.chunk': return this.#chunk(params);
      case 'speech.asr.finish': return await this.#finish(params, context.signal);
      case 'speech.asr.cancel': return this.#cancelAsr(params);
      case 'speech.tts.start': return await this.#startTts(params, context.signal);
      case 'speech.tts.next': return await this.#next(params, context.signal);
      case 'speech.tts.stop': return this.#stop(params);
      default: throw protocolError('method_not_found', `Unsupported method: ${method}`);
    }
  }

  dispose(error: unknown = protocolError('connector_stopped', 'Connector stopped')): void {
    clearInterval(this.#sweeper);
    for (const upload of this.#uploads.values()) upload.controller.abort(error);
    for (const playback of this.#playbacks.values()) this.#closePlayback(playback, error);
    this.#playbacks.clear();
    this.#uploads.clear();
  }

  async #catalog(params: UnknownRecord, signal: AbortSignal): Promise<UnknownRecord> {
    const { workspaceId } = keys(params, ['workspaceId', 'ownerId']);
    this.#policy.authorize(text(workspaceId, 'workspaceId'), 'speech');
    const speech = this.#speechService();
    let asr: UnknownRecord = { state: 'unavailable', maxPcmBytes: 0, maxDurationSeconds: 0 };
    if (speech) {
      const catalog = speech.catalog();
      const selected = catalog.providers.find((provider) => provider.id === catalog.selection.providerId);
      asr = {
        state: asrState(catalog, selected?.preparation.phase),
        maxPcmBytes: Math.max(0, catalog.maxAudioBytes - 44),
        maxDurationSeconds: catalog.maxDurationSeconds,
        providerId: catalog.selection.providerId,
        language: catalog.selection.language,
        ...(selected ? { providerName: selected.name, providerLocation: selected.location } : {}),
      };
    }
    let tts: UnknownRecord = { state: 'unavailable' };
    const reader = this.#readAloudService();
    if (reader) {
      const status = await firstFollowStatus(reader, signal);
      tts = {
        state: status.state,
        ...(status.synthesis ? {
          voices: status.synthesis.voices,
          voice: status.synthesis.voice,
          sampleRate: status.synthesis.sampleRate,
        } : {}),
      };
    }
    return { asr, tts };
  }

  #startAsr(params: UnknownRecord): UnknownRecord {
    const input = keys(params, ['workspaceId', 'ownerId', 'language']);
    const workspaceId = text(input.workspaceId, 'workspaceId');
    this.#policy.authorize(workspaceId, 'speech');
    const controller = this.#requireSpeech();
    const catalog = controller.catalog();
    assertAsrReady(catalog);
    if (this.#uploads.size >= MAX_UPLOADS) throw protocolError('rate_limited', 'Too many active speech uploads', true);
    const language = input.language === undefined ? catalog.selection.language : text(input.language, 'language', 32);
    const uploadId = `asr_${randomUUID()}`;
    this.#uploads.set(uploadId, {
      workspaceId,
      ownerId: owner(input),
      speech: controller,
      ...(language === undefined ? {} : { language }),
      chunks: [],
      maxPcmBytes: Math.max(0, catalog.maxAudioBytes - 44),
      maxDurationSeconds: catalog.maxDurationSeconds,
      providerId: catalog.selection.providerId,
      controller: new AbortController(),
      bytes: 0,
      touchedAt: this.#now(),
      finishing: false,
    });
    return {
      uploadId,
      maxChunkBytes: NATIVE_SPEECH_MAX_CHUNK_BYTES,
      maxPcmBytes: Math.max(0, catalog.maxAudioBytes - 44),
      maxDurationSeconds: catalog.maxDurationSeconds,
    };
  }

  #chunk(params: UnknownRecord): UnknownRecord {
    const input = keys(params, ['workspaceId', 'ownerId', 'uploadId', 'seq', 'audioBase64']);
    const workspaceId = text(input.workspaceId, 'workspaceId');
    this.#policy.authorize(workspaceId, 'speech');
    const upload = this.#upload(input.uploadId, workspaceId, owner(input));
    if (upload.finishing) throw protocolError('conflict', 'The recording is already being transcribed');
    const seq = integer(input.seq, 'seq', 0, 10_000);
    const encoded = text(input.audioBase64, 'audioBase64', (NATIVE_SPEECH_MAX_CHUNK_BYTES / 3 + 2) * 4);
    const bytes = decodeCanonicalBase64(encoded, NATIVE_SPEECH_MAX_CHUNK_BYTES);
    if (bytes.byteLength === 0 || bytes.byteLength % 2 !== 0) {
      throw protocolError('speech_invalid_audio', 'PCM chunks must contain whole 16-bit samples');
    }
    if (seq < upload.chunks.length) {
      if (upload.chunks[seq] !== encoded) throw protocolError('idempotency_conflict', 'A speech chunk sequence was reused with different audio');
      return { accepted: true, nextSeq: upload.chunks.length, bufferedBytes: upload.bytes };
    }
    if (seq !== upload.chunks.length) throw protocolError('invalid_request', 'Speech chunks must arrive in sequence');
    if (upload.bytes + bytes.byteLength > upload.maxPcmBytes) {
      throw protocolError('speech_audio_too_large', 'The recording exceeds the Host speech limit');
    }
    upload.chunks.push(encoded);
    upload.bytes += bytes.byteLength;
    upload.touchedAt = this.#now();
    return { accepted: true, nextSeq: upload.chunks.length, bufferedBytes: upload.bytes };
  }

  async #finish(params: UnknownRecord, signal: AbortSignal): Promise<UnknownRecord> {
    const input = keys(params, ['workspaceId', 'ownerId', 'uploadId']);
    const workspaceId = text(input.workspaceId, 'workspaceId');
    this.#policy.authorize(workspaceId, 'speech');
    const upload = this.#upload(input.uploadId, workspaceId, owner(input));
    if (upload.bytes === 0) throw protocolError('speech_invalid_audio', 'The recording is empty');
    if (upload.finishing) throw protocolError('conflict', 'This recording is already being transcribed; retry with the original requestId');
    upload.finishing = true;
    upload.touchedAt = this.#now();
    try {
      const pcm = Buffer.allocUnsafe(upload.bytes);
      let offset = 0;
      for (const chunk of upload.chunks) {
        const bytes = Buffer.from(chunk, 'base64');
        bytes.copy(pcm, offset);
        offset += bytes.byteLength;
      }
      const duration = upload.bytes / (16_000 * 2);
      if (duration > upload.maxDurationSeconds) throw protocolError('speech_audio_too_large', 'The recording exceeds the Host duration limit');
      const result = await upload.speech.transcribe({
        audioBase64: wrapWav(pcm).toString('base64'),
        providerId: upload.providerId,
        ...(upload.language === undefined ? {} : { language: upload.language }),
      }, AbortSignal.any([upload.controller.signal, signal]));
      if (signal.aborted) throw signal.reason;
      if (upload.controller.signal.aborted) throw upload.controller.signal.reason;
      if (typeof result.text !== 'string' || Buffer.byteLength(result.text) > 48 * 1024 || !Number.isFinite(result.audioSeconds) || !Number.isFinite(result.inferenceSeconds)) {
        throw protocolError('invalid_response', 'Host returned an invalid speech transcript');
      }
      return { uploadId: text(input.uploadId, 'uploadId'), text: result.text, audioSeconds: result.audioSeconds, inferenceSeconds: result.inferenceSeconds };
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (upload.controller.signal.aborted) throw upload.controller.signal.reason;
      throw speechFailure(error, 'transcription');
    } finally {
      this.#uploads.delete(text(input.uploadId, 'uploadId'));
    }
  }

  #cancelAsr(params: UnknownRecord): UnknownRecord {
    const input = keys(params, ['workspaceId', 'ownerId', 'uploadId']);
    const workspaceId = text(input.workspaceId, 'workspaceId');
    const uploadId = text(input.uploadId, 'uploadId');
    const upload = this.#uploads.get(uploadId);
    if (!upload) return { cancelled: true, absent: true };
    if (upload.workspaceId !== workspaceId) throw protocolError('workspace_mismatch', 'The speech upload belongs to another workspace');
    if (upload.ownerId !== owner(input)) throw protocolError('permission_denied', 'The speech upload belongs to another mobile login');
    upload.controller.abort(protocolError('speech_cancelled', 'Speech transcription was cancelled'));
    this.#uploads.delete(uploadId);
    return { cancelled: true, absent: false };
  }

  async #startTts(params: UnknownRecord, signal: AbortSignal): Promise<UnknownRecord> {
    const input = keys(params, ['workspaceId', 'ownerId', 'sessionId', 'messageId']);
    const workspaceId = text(input.workspaceId, 'workspaceId');
    this.#policy.authorize(workspaceId, 'speech');
    const sessionId = text(input.sessionId, 'sessionId');
    const messageId = text(input.messageId, 'messageId');
    await this.#authorizeSession(sessionId, workspaceId);
    const readAloud = this.#readAloudService();
    if (!readAloud) throw protocolError('speech_unavailable', 'DSH read-aloud is not available on this Host');
    if (this.#playbacks.size >= MAX_PLAYBACKS) throw protocolError('rate_limited', 'Too many active speech playbacks', true);
    let plan: HostReadingPlan;
    try {
      plan = await readAloud.plan({ sessionId, messageId }, signal);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw speechFailure(error, 'synthesis');
    }
    if (!validPlan(plan)) throw protocolError('invalid_response', 'Host returned an invalid read-aloud plan');
    if (plan.segments.length === 0) throw protocolError('speech_empty', 'This reply has no readable speech content');
    const playbackId = `tts_${randomUUID()}`;
    this.#playbacks.set(playbackId, {
      workspaceId,
      ownerId: owner(input),
      reader: readAloud,
      sessionId,
      messageId,
      plan,
      controller: new AbortController(),
      segmentIndex: 0,
      iterator: null,
      busy: false,
      touchedAt: this.#now(),
    });
    return {
      playbackId,
      sampleRate: plan.sampleRate,
      segmentCount: plan.segments.length,
      dispatchBelowMs: plan.dispatchBelowMs,
      voice: plan.voice,
    };
  }

  async #next(params: UnknownRecord, signal: AbortSignal): Promise<UnknownRecord> {
    const input = keys(params, ['workspaceId', 'ownerId', 'playbackId', 'maxFrames']);
    const workspaceId = text(input.workspaceId, 'workspaceId');
    this.#policy.authorize(workspaceId, 'speech');
    const playback = this.#playback(input.playbackId, workspaceId, owner(input));
    await this.#authorizeSession(playback.sessionId, workspaceId);
    if (playback.busy) throw protocolError('conflict', 'A speech frame request is already in flight');
    const maxFrames = input.maxFrames === undefined ? 1 : integer(input.maxFrames, 'maxFrames', 1, 2);
    playback.busy = true;
    playback.touchedAt = this.#now();
    const abort = () => {
      this.#closePlayback(playback, signal.reason);
      this.#playbacks.delete(text(input.playbackId, 'playbackId'));
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const frames: string[] = [];
      let responseBytes = 0;
      let done = false;
      while (frames.length < maxFrames && !done) {
        if (signal.aborted) throw signal.reason;
        if (!playback.iterator) playback.iterator = this.#openSegment(playback);
        const result = await playback.iterator.next();
        if (result.done) {
          playback.iterator = null;
          playback.segmentIndex += 1;
          if (playback.segmentIndex >= playback.plan.segments.length) {
            done = true;
          }
          continue;
        }
        const pcm = result.value?.pcm;
        if (typeof pcm !== 'string') throw protocolError('invalid_response', 'Host returned an invalid speech frame');
        decodeCanonicalBase64(pcm, MAX_PCM_FRAME_BYTES);
        responseBytes += Buffer.from(pcm, 'base64').byteLength;
        if (responseBytes > MAX_TTS_RESPONSE_PCM_BYTES) throw protocolError('speech_audio_too_large', 'Speech frames exceed the Connector response limit');
        frames.push(pcm);
      }
      playback.touchedAt = this.#now();
      if (done) {
        this.#closePlayback(playback, protocolError('speech_finished', 'Speech playback finished'));
        this.#playbacks.delete(text(input.playbackId, 'playbackId'));
      }
      return { frames, done, segmentIndex: playback.segmentIndex };
    } catch (error) {
      this.#closePlayback(playback, error);
      this.#playbacks.delete(text(input.playbackId, 'playbackId'));
      if (signal.aborted) throw signal.reason;
      throw speechFailure(error, 'synthesis');
    } finally {
      signal.removeEventListener('abort', abort);
      playback.busy = false;
    }
  }

  #stop(params: UnknownRecord): UnknownRecord {
    const input = keys(params, ['workspaceId', 'ownerId', 'playbackId']);
    const workspaceId = text(input.workspaceId, 'workspaceId');
    const playbackId = text(input.playbackId, 'playbackId');
    const playback = this.#playbacks.get(playbackId);
    if (!playback) return { stopped: true, absent: true };
    if (playback.workspaceId !== workspaceId) throw protocolError('workspace_mismatch', 'The speech playback belongs to another workspace');
    if (playback.ownerId !== owner(input)) throw protocolError('permission_denied', 'The speech playback belongs to another mobile login');
    this.#closePlayback(playback, protocolError('speech_cancelled', 'Speech playback was cancelled'));
    this.#playbacks.delete(playbackId);
    return { stopped: true, absent: false };
  }

  #openSegment(playback: PlaybackState): AsyncIterator<{ readonly pcm: string }> {
    const segment = playback.plan.segments[playback.segmentIndex];
    if (!segment) throw protocolError('speech_finished', 'Speech playback is complete');
    return playback.reader.synthesize({
      sessionId: playback.sessionId,
      messageId: playback.messageId,
      seq: playback.plan.seq,
      voice: playback.plan.voice,
      start: segment.start,
      end: segment.end,
    }, playback.controller.signal)[Symbol.asyncIterator]();
  }

  #closePlayback(playback: PlaybackState, reason: unknown): void {
    if (!playback.controller.signal.aborted) playback.controller.abort(reason);
    const iterator = playback.iterator;
    playback.iterator = null;
    if (iterator?.return) void iterator.return().catch(() => undefined);
  }

  #requireSpeech(): HostSpeechController {
    const service = this.#speechService();
    if (!service) throw protocolError('speech_unavailable', 'DSH speech recognition is not available on this Host');
    return service;
  }

  #speechService(): HostSpeechController | undefined {
    return typeof this.#speechController === 'function' ? this.#speechController() : this.#speechController;
  }

  #readAloudService(): HostReadAloud | undefined {
    return typeof this.#readAloud === 'function' ? this.#readAloud() : this.#readAloud;
  }

  #upload(value: unknown, workspaceId: string, ownerId: string): UploadState {
    const uploadId = text(value, 'uploadId');
    const upload = this.#uploads.get(uploadId);
    if (!upload) throw protocolError('speech_upload_not_found', 'The speech upload is no longer active');
    if (upload.workspaceId !== workspaceId) throw protocolError('workspace_mismatch', 'The speech upload belongs to another workspace');
    if (upload.ownerId !== ownerId) throw protocolError('permission_denied', 'The speech upload belongs to another mobile login');
    return upload;
  }

  #playback(value: unknown, workspaceId: string, ownerId: string): PlaybackState {
    const playbackId = text(value, 'playbackId');
    const playback = this.#playbacks.get(playbackId);
    if (!playback) throw protocolError('speech_playback_not_found', 'The speech playback is no longer active');
    if (playback.workspaceId !== workspaceId) throw protocolError('workspace_mismatch', 'The speech playback belongs to another workspace');
    if (playback.ownerId !== ownerId) throw protocolError('permission_denied', 'The speech playback belongs to another mobile login');
    return playback;
  }

  #prune(): void {
    const now = this.#now();
    for (const [id, upload] of this.#uploads) {
      if (!upload.finishing && now - upload.touchedAt > UPLOAD_IDLE_MS) this.#uploads.delete(id);
    }
    for (const [id, playback] of this.#playbacks) {
      if (!playback.busy && now - playback.touchedAt > PLAYBACK_IDLE_MS) {
        this.#closePlayback(playback, protocolError('speech_playback_not_found', 'Speech playback expired'));
        this.#playbacks.delete(id);
      }
    }
  }
}

async function firstFollowStatus(service: HostReadAloud, signal: AbortSignal): Promise<HostReadAloudStatus> {
  const iterator = service.follow(signal)[Symbol.asyncIterator]();
  try {
    const result = await iterator.next();
    if (result.done || !validReadAloudStatus(result.value)) throw protocolError('invalid_response', 'Host returned an invalid read-aloud status');
    return result.value;
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw speechFailure(error, 'synthesis');
  } finally {
    if (iterator.return) await iterator.return().catch(() => undefined);
  }
}

function validReadAloudStatus(value: HostReadAloudStatus): boolean {
  return value && ['ready', 'sign-in-required', 'unavailable'].includes(value.state)
    && (value.synthesis === undefined || (Number.isSafeInteger(value.synthesis.sampleRate) && value.synthesis.sampleRate > 0
      && Array.isArray(value.synthesis.voices) && typeof value.synthesis.voice === 'string'));
}

function validPlan(plan: HostReadingPlan): boolean {
  return plan && Number.isSafeInteger(plan.seq) && plan.seq >= 0
    && Number.isSafeInteger(plan.sampleRate) && plan.sampleRate > 0 && plan.sampleRate <= 192_000
    && typeof plan.voice === 'string' && plan.voice.length > 0 && plan.voice.length <= 128
    && Number.isFinite(plan.dispatchBelowMs) && plan.dispatchBelowMs >= 0
    && Array.isArray(plan.segments) && plan.segments.length <= 10_000
    && plan.segments.every((segment) => Number.isSafeInteger(segment.start) && Number.isSafeInteger(segment.end)
      && segment.start >= 0 && segment.end > segment.start);
}

function asrState(catalog: HostSpeechCatalog, phase: string | undefined): string {
  const selected = catalog.providers.find((provider) => provider.id === catalog.selection.providerId);
  if (selected?.preparation.phase === 'unavailable' && selected.preparation.reason === 'sign-in-required') return 'sign-in-required';
  if (phase === 'ready' || phase === 'standby' || phase === 'waking') return 'ready';
  if (phase === 'checking' || phase === 'downloading' || phase === 'loading' || phase === 'cancelling') return 'preparing';
  return 'unavailable';
}

function assertAsrReady(catalog: HostSpeechCatalog): void {
  if (asrState(catalog, catalog.providers.find((provider) => provider.id === catalog.selection.providerId)?.preparation.phase) !== 'ready') {
    throw protocolError('speech_unavailable', 'The selected DSH speech recognizer is not ready');
  }
}

function wrapWav(pcm: Buffer): Buffer {
  const wav = Buffer.allocUnsafe(44 + pcm.byteLength);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + pcm.byteLength, 4);
  wav.write('WAVEfmt ', 8, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(pcm.byteLength, 40);
  pcm.copy(wav, 44);
  return wav;
}

function decodeCanonicalBase64(value: string, maxBytes: number): Buffer {
  if (value.length > Math.ceil(maxBytes / 3) * 4) throw protocolError('speech_audio_too_large', 'Audio exceeds the configured limit');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw protocolError('speech_invalid_audio', 'Audio must use canonical base64 encoding');
  if (bytes.byteLength > maxBytes) throw protocolError('speech_audio_too_large', 'Audio exceeds the configured limit');
  return bytes;
}

function speechFailure(error: unknown, kind: 'transcription' | 'synthesis'): ProtocolError {
  if (error instanceof ProtocolError) return error;
  const detailCode = isRecord(error) && isRecord(error.details) && typeof error.details.code === 'string'
    ? error.details.code
    : isRecord(error) && typeof error.code === 'string' ? error.code : '';
  if (detailCode === 'readAloud/message-not-found') return protocolError('speech_message_not_found', 'The assistant message is no longer available');
  if (detailCode === 'readAloud/stale-plan') return protocolError('speech_stale_plan', 'The read-aloud plan is stale; start again');
  const suffix = detailCode.includes('sign-in-required') ? 'sign_in_required'
    : detailCode.includes('api-key-invalid') ? 'api_key_invalid'
      : detailCode.includes('quota-exceeded') ? 'quota_exceeded'
        : detailCode.includes('rate-limited') ? 'rate_limited'
          : detailCode.includes('invalid-audio') || detailCode.includes('text-rejected') ? 'invalid_audio'
            : detailCode.includes('timeout') ? 'timeout'
              : kind === 'transcription' ? 'transcription_failed' : 'synthesis_failed';
  const retryable = suffix === 'rate_limited' || suffix === 'timeout';
  return protocolError(`speech_${suffix}`, `DSH speech ${kind} failed: ${suffix.replaceAll('_', ' ')}`, retryable);
}

function keys(params: UnknownRecord, allowed: readonly string[]): UnknownRecord {
  if (!isRecord(params) || Object.keys(params).some((key) => !allowed.includes(key))) {
    throw protocolError('invalid_request', `Expected only: ${allowed.join(', ')}`);
  }
  return params;
}

function owner(params: UnknownRecord): string {
  return text(params.ownerId, 'ownerId', 64);
}

function text(value: unknown, name: string, maxLength = 128): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength || /[\u0000\r\n]/.test(value)) {
    throw protocolError('invalid_request', `${name} is invalid`);
  }
  return value;
}

function integer(value: unknown, name: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw protocolError('invalid_request', `${name} must be an integer between ${min} and ${max}`);
  }
  return value as number;
}
