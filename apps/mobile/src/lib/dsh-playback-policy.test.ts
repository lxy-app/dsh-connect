import assert from 'node:assert/strict';
import test from 'node:test';

import { dshPlaybackBufferFiles } from '@shared/lib/dsh-playback-policy';

test('DSH playback follows Host dispatch look-ahead with one playing WAV', () => {
  assert.equal(dshPlaybackBufferFiles(15_000), 16);
  assert.equal(dshPlaybackBufferFiles(14_100), 16);
});

test('DSH playback queue remains bounded for unusual Host pacing values', () => {
  assert.equal(dshPlaybackBufferFiles(0), 4);
  assert.equal(dshPlaybackBufferFiles(1_000), 4);
  assert.equal(dshPlaybackBufferFiles(300_000), 32);
});
