import assert from 'node:assert/strict';
import test from 'node:test';

import {
  pcm16LeToFloat32,
  PCM_SAMPLE_ALIGN_MAX_BYTES,
  PcmSampleAligner,
  PcmStreamChunker,
  PCM_STREAM_BUFFER_BYTES,
  wrapPcmInWav,
} from '@shared/lib/pcm-stream';

test('PCM sample aligner emits complete samples immediately without coalescing to a playback block', () => {
  const aligner = new PcmSampleAligner();
  const first = aligner.push(new Uint8Array([10, 20, 30]));
  assert.deepEqual(first.map((chunk) => [...chunk]), [[10, 20]]);

  const second = aligner.push(new Uint8Array([40, 50, 60]));
  assert.deepEqual(second.map((chunk) => [...chunk]), [[30, 40, 50, 60]]);

  const thirdInput = new Uint8Array(100_001).map((_, index) => index % 251);
  const third = aligner.push(thirdInput);
  assert.deepEqual(third.map((chunk) => chunk.byteLength), [PCM_SAMPLE_ALIGN_MAX_BYTES, 100_000 - PCM_SAMPLE_ALIGN_MAX_BYTES]);
  for (const chunk of third) assert.equal(chunk.byteLength % 2, 0);

  const fourth = aligner.push(new Uint8Array([99]));
  assert.deepEqual(fourth.map((chunk) => [...chunk]), [[thirdInput[thirdInput.length - 1], 99]]);
  aligner.flush();

  const expected = Buffer.concat([
    Buffer.from([10, 20, 30, 40, 50, 60]),
    Buffer.from(thirdInput),
    Buffer.from([99]),
  ]);
  const emitted = Buffer.concat([...first, ...second, ...third, ...fourth].map((chunk) => Buffer.from(chunk)));
  assert.ok(emitted.equals(expected));
});

test('PCM sample aligner rejects a terminal half sample', () => {
  const aligner = new PcmSampleAligner();
  aligner.push(new Uint8Array([1]));
  assert.throws(() => aligner.flush(), /半个采样/);
});

test('PCM chunker preserves sample alignment and emits bounded buffers', () => {
  const chunker = new PcmStreamChunker();
  const input = new Uint8Array(PCM_STREAM_BUFFER_BYTES * 2 + 4).map((_, index) => index % 255);
  const first = chunker.push(input.slice(0, 1));
  assert.equal(first.length, 0);
  const chunks = chunker.push(input.slice(1));
  assert.deepEqual(chunks.map((chunk) => chunk.byteLength), [PCM_STREAM_BUFFER_BYTES, PCM_STREAM_BUFFER_BYTES]);
  assert.equal(chunks[0]![0], 0);
  assert.equal(chunks[0]![1], 1);
  const tail = chunker.flush();
  assert.deepEqual([...(tail ?? [])], [...input.slice(-4)]);
  const emitted = Buffer.concat([...chunks, ...(tail ? [tail] : [])].map((chunk) => Buffer.from(chunk)));
  assert.ok(emitted.equals(Buffer.from(input)));
  assert.equal(chunker.flush(), null);
});

test('PCM chunker coalesces DSH 200 ms frames and flushes the final partial buffer', () => {
  const chunker = new PcmStreamChunker(48_000);
  for (let index = 0; index < 5; index += 1) {
    const chunks = chunker.push(new Uint8Array(9_600).fill(index + 1));
    if (index < 4) assert.deepEqual(chunks, []);
    else assert.deepEqual(chunks.map((chunk) => chunk.byteLength), [48_000]);
  }
  assert.deepEqual(chunker.push(new Uint8Array(9_600).fill(6)), []);
  const tail = chunker.flush();
  assert.equal(tail?.byteLength, 9_600);
  assert.equal(tail?.[0], 6);
  assert.equal(chunker.flush(), null);
});

test('PCM chunker rejects a terminal half sample', () => {
  const chunker = new PcmStreamChunker();
  chunker.push(new Uint8Array([1]));
  assert.throws(() => chunker.flush(), /半个采样/);
});

test('signed little-endian PCM converts to normalized float samples', () => {
  const bytes = new Uint8Array(8);
  const view = new DataView(bytes.buffer);
  view.setInt16(0, -32768, true);
  view.setInt16(2, 0, true);
  view.setInt16(4, 16384, true);
  view.setInt16(6, 32767, true);
  const samples = pcm16LeToFloat32(bytes);
  assert.deepEqual([...samples.slice(0, 3)], [-1, 0, 0.5]);
  assert.equal(samples[3], 32767 / 32768);
  assert.throws(() => pcm16LeToFloat32(new Uint8Array(1)), /偶数/);
});

test('WAV wrapper preserves PCM payload and writes a valid little-endian header', () => {
  const pcm = new Uint8Array([1, 2, 3, 4]);
  const wav = wrapPcmInWav(pcm);
  const view = new DataView(wav.buffer);
  assert.equal(new TextDecoder().decode(wav.slice(0, 4)), 'RIFF');
  assert.equal(new TextDecoder().decode(wav.slice(8, 12)), 'WAVE');
  assert.equal(view.getUint32(24, true), 24000);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getUint32(40, true), pcm.byteLength);
  assert.deepEqual([...wav.slice(44)], [...pcm]);
});
