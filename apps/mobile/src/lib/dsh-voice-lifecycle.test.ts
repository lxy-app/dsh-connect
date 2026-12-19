import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('new-session DSH post-start failures cancel upload and stop recorder', () => {
  const source = readFileSync(new URL('../features/session/use-voice-transcription.ts', import.meta.url), 'utf8');
  const failure = source.slice(source.indexOf('const failCloudVoice'), source.indexOf('const { stream: audioStream }'));
  assert.match(failure, /stopCloudAudio\(\)/);
  assert.match(failure, /dshSessionRef\.current\?\.cancel\(\)/);
  assert.match(failure, /dshSessionRef\.current = null/);
  const start = source.slice(source.indexOf('const startDshVoice'), source.indexOf('const startVoice'));
  assert.ok(start.indexOf('await audioStream.start()') < start.indexOf('audioStream.sampleRate !== 16_000'));
  assert.match(source, /settings\.asrProvider === 'volcengine' \|\| settings\.asrProvider === 'dsh'\) failCloudVoice\(cause\)/);
});
