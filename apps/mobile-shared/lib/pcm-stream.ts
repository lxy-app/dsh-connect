export const PCM_STREAM_BUFFER_SAMPLES = 2_400;
export const PCM_STREAM_BUFFER_BYTES = PCM_STREAM_BUFFER_SAMPLES * 2;
export const PCM_SAMPLE_ALIGN_MAX_BYTES = 64 * 1024;

/**
 * Align arbitrary network chunks to whole 16-bit samples and emit immediately.
 * For continuous PCM renderers that already buffer natively, never hold data back to fill a playback block.
 */
export class PcmSampleAligner {
  private pendingByte: number | null = null;

  push(input: Uint8Array): Uint8Array[] {
    if (input.byteLength === 0) return [];
    let bytes = input;
    if (this.pendingByte !== null) {
      bytes = new Uint8Array(input.byteLength + 1);
      bytes[0] = this.pendingByte;
      bytes.set(input, 1);
      this.pendingByte = null;
    }
    const completeBytes = bytes.byteLength - (bytes.byteLength % 2);
    if (completeBytes !== bytes.byteLength) this.pendingByte = bytes[bytes.byteLength - 1] ?? null;
    const result: Uint8Array[] = [];
    for (let offset = 0; offset < completeBytes; offset += PCM_SAMPLE_ALIGN_MAX_BYTES) {
      result.push(bytes.slice(offset, Math.min(offset + PCM_SAMPLE_ALIGN_MAX_BYTES, completeBytes)));
    }
    return result;
  }

  flush(): void {
    if (this.pendingByte !== null) throw new Error('PCM 音频流以半个采样字节结束。');
  }
}

/** Aggregate arbitrary network chunks into signed-16 LE playback buffers without dropping tails. */
export class PcmStreamChunker {
  private pending = new Uint8Array(0);
  constructor(private readonly bufferBytes = PCM_STREAM_BUFFER_BYTES) {}

  push(input: Uint8Array): Uint8Array[] {
    if (input.byteLength === 0) return [];
    const result: Uint8Array[] = [];
    let offset = 0;
    if (this.pending.byteLength > 0) {
      const needed = this.bufferBytes - this.pending.byteLength;
      if (input.byteLength < needed) {
        const combined = new Uint8Array(this.pending.byteLength + input.byteLength);
        combined.set(this.pending);
        combined.set(input, this.pending.byteLength);
        this.pending = combined;
        return result;
      }
      const first = new Uint8Array(this.bufferBytes);
      first.set(this.pending);
      first.set(input.subarray(0, needed), this.pending.byteLength);
      result.push(first);
      offset = needed;
      this.pending = new Uint8Array(0);
    }
    for (; offset + this.bufferBytes <= input.byteLength; offset += this.bufferBytes) {
      result.push(input.slice(offset, offset + this.bufferBytes));
    }
    this.pending = input.slice(offset);
    return result;
  }

  flush(): Uint8Array | null {
    if (this.pending.byteLength % 2 !== 0) throw new Error('PCM 音频流以半个采样字节结束。');
    if (this.pending.byteLength === 0) return null;
    const tail = this.pending;
    this.pending = new Uint8Array(0);
    return tail;
  }
}

export function pcm16LeToFloat32(bytes: Uint8Array): Float32Array<ArrayBuffer> {
  if (bytes.byteLength % 2 !== 0) throw new Error('PCM 音频字节数必须为偶数。');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = new Float32Array(new ArrayBuffer(bytes.byteLength * 2));
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getInt16(index * 2, true) / 32_768;
  }
  return samples;
}

export function wrapPcmInWav(pcm: Uint8Array, sampleRate = 24_000): Uint8Array {
  if (pcm.byteLength % 2 !== 0) throw new Error('PCM 音频字节数必须为偶数。');
  const bytes = new Uint8Array(44 + pcm.byteLength);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) bytes[offset + index] = value.charCodeAt(index);
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + pcm.byteLength, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, pcm.byteLength, true);
  bytes.set(pcm, 44);
  return bytes;
}
