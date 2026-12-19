import type { MobileSpeechAsrStart } from '../types/mobile';

export const DSH_ASR_CHUNK_BYTES = 16 * 1024;
export const DSH_ASR_MAX_PENDING_BYTES = 512 * 1024;

export interface DshAsrUploadTransport {
  start(signal: AbortSignal): Promise<MobileSpeechAsrStart>;
  upload(uploadId: string, seq: number, pcm: Uint8Array, signal: AbortSignal): Promise<void>;
  finish(uploadId: string, requestId: string, signal: AbortSignal): Promise<string>;
  cancel(uploadId: string): Promise<void>;
}

/** Memory-bounded sequential PCM upload with one paid, idempotent finalization. */
export class DshAsrUploadSession {
  private readonly controller = new AbortController();
  private readonly finishRequestId: string;
  private readonly transport: DshAsrUploadTransport;
  private limits: MobileSpeechAsrStart | null = null;
  private buffered = new Uint8Array(0);
  private queue: Promise<void> = Promise.resolve();
  private uploadId: string | null = null;
  private nextSeq = 0;
  private totalBytes = 0;
  private pendingBytes = 0;
  private stopped = false;
  private cancelled = false;
  private finishPromise: Promise<string> | null = null;

  constructor(transport: DshAsrUploadTransport, finishRequestId: string) {
    this.transport = transport;
    this.finishRequestId = finishRequestId;
  }

  get signal(): AbortSignal { return this.controller.signal; }
  get activeUploadId(): string | null { return this.uploadId; }

  async start(): Promise<void> {
    const limits = await this.transport.start(this.controller.signal);
    if (this.cancelled) {
      if (limits.uploadId) await this.transport.cancel(limits.uploadId).catch(() => undefined);
      throw new Error('录音已取消。');
    }
    if (limits.maxChunkBytes < 2 || limits.maxChunkBytes > DSH_ASR_CHUNK_BYTES || limits.maxPcmBytes < 2 || limits.maxDurationSeconds <= 0) {
      throw new Error('桌面返回了无效的语音识别上限。');
    }
    this.limits = limits;
    this.uploadId = limits.uploadId;
  }

  push(pcm: Uint8Array): void {
    const limits = this.limits;
    if (!limits || !this.uploadId || this.stopped || this.cancelled) throw new Error('录音上传尚未开始或已经结束。');
    if (pcm.byteLength === 0) return;
    if (pcm.byteLength % 2 !== 0) throw new Error('麦克风返回了不完整的 PCM 采样。');
    this.totalBytes += pcm.byteLength;
    if (this.totalBytes > limits.maxPcmBytes || this.totalBytes / 32_000 > limits.maxDurationSeconds) {
      throw new Error('录音超过桌面语音识别时长或大小上限。');
    }
    const joined = new Uint8Array(this.buffered.byteLength + pcm.byteLength);
    joined.set(this.buffered, 0);
    joined.set(pcm, this.buffered.byteLength);
    this.buffered = joined;
    const chunkBytes = Math.min(DSH_ASR_CHUNK_BYTES, limits.maxChunkBytes);
    while (this.buffered.byteLength >= chunkBytes) {
      this.enqueue(this.buffered.slice(0, chunkBytes));
      this.buffered = this.buffered.slice(chunkBytes);
    }
  }

  async finish(): Promise<string> {
    if (this.cancelled) throw new Error('录音已取消。');
    if (this.finishPromise) return this.finishPromise;
    const limits = this.limits;
    const uploadId = this.uploadId;
    if (!limits || !uploadId) throw new Error('录音上传尚未开始。');
    this.stopped = true;
    if (this.buffered.byteLength > 0) {
      this.enqueue(this.buffered);
      this.buffered = new Uint8Array(0);
    }
    this.finishPromise = (async () => {
      await this.queue;
      if (this.cancelled) throw new Error('录音已取消。');
      if (this.totalBytes === 0) throw new Error('没有识别到录音内容。');
      const text = await this.transport.finish(uploadId, this.finishRequestId, this.controller.signal);
      if (this.cancelled) throw new Error('录音已取消。');
      return text;
    })();
    return this.finishPromise;
  }

  async cancel(): Promise<void> {
    if (this.cancelled) return;
    this.cancelled = true;
    this.stopped = true;
    this.controller.abort();
    const uploadId = this.uploadId;
    if (uploadId) await this.transport.cancel(uploadId).catch(() => undefined);
    await this.queue.catch(() => undefined);
  }

  private enqueue(pcm: Uint8Array): void {
    const uploadId = this.uploadId;
    if (!uploadId) throw new Error('录音上传尚未开始。');
    if (this.pendingBytes + pcm.byteLength > DSH_ASR_MAX_PENDING_BYTES) {
      throw new Error('网络上载过慢，请检查连接后重新录音。');
    }
    const seq = this.nextSeq++;
    const bytes = pcm.slice();
    this.pendingBytes += bytes.byteLength;
    this.queue = this.queue.then(async () => {
      if (this.cancelled) throw new Error('录音已取消。');
      await this.transport.upload(uploadId, seq, bytes, this.controller.signal);
    }).finally(() => {
      this.pendingBytes -= bytes.byteLength;
    });
    // Rejections remain observable through finish() while this handler prevents
    // an abandoned recording from producing an unhandled Promise rejection.
    void this.queue.catch(() => undefined);
  }
}
