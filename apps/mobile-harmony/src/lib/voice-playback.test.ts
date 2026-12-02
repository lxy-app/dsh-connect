import assert from 'node:assert/strict';
import test from 'node:test';

import { shouldUseHarmonyPcm, shouldUseStreamingPcm, systemSpeechCanPause, voiceControlAction, voicePlaybackStatusFromAudio, type VoicePlayback } from './voice-playback';

function playback(status: VoicePlayback['status'], canPause = true): VoicePlayback {
  return { key: 'turn-1', status, provider: 'volcengine', canPause };
}

test('Harmony uses native continuous PCM only when its module is installed', () => {
  assert.equal(shouldUseHarmonyPcm('harmony', true), true);
  assert.equal(shouldUseHarmonyPcm('harmony', false), false);
  assert.equal(shouldUseHarmonyPcm('ios', true), false);
  assert.equal(shouldUseHarmonyPcm('web', true), false);
});

test('Harmony avoids the Expo WAV playlist with audible segment gaps', () => {
  assert.equal(shouldUseStreamingPcm('harmony'), false);
  assert.equal(shouldUseStreamingPcm('web'), false);
  assert.equal(shouldUseStreamingPcm('ios'), true);
  assert.equal(shouldUseStreamingPcm('android'), true);
});

test('idle and a different message start a new playback', () => {
  assert.equal(voiceControlAction(null, 'turn-1'), 'start');
  assert.equal(voiceControlAction(playback('playing'), 'turn-2'), 'start');
});

test('preparing playback can be cancelled instead of queued again', () => {
  assert.equal(voiceControlAction(playback('preparing'), 'turn-1'), 'cancel');
});

test('cloud playback toggles between pause and resume', () => {
  assert.equal(voiceControlAction(playback('playing'), 'turn-1'), 'pause');
  assert.equal(voiceControlAction(playback('paused'), 'turn-1'), 'resume');
});

test('system speech pause capability excludes both Android and HarmonyOS', () => {
  assert.equal(systemSpeechCanPause('ios'), true);
  assert.equal(systemSpeechCanPause('web'), true);
  assert.equal(systemSpeechCanPause('android'), false);
  assert.equal(systemSpeechCanPause('harmony'), false);
});

test('Android system TTS exposes stop when pause is unavailable', () => {
  assert.equal(voiceControlAction(playback('playing', false), 'turn-1'), 'stop');
});

test('audio waiting does not look like a user pause', () => {
  const waiting = { playing: false, timeControlStatus: 'waitingToPlayAtSpecifiedRate' };
  assert.equal(voicePlaybackStatusFromAudio(waiting, 'playing'), null);
  assert.equal(voicePlaybackStatusFromAudio(waiting, 'preparing'), null);
});

test('only explicit paused events pause active playback', () => {
  const paused = { playing: false, timeControlStatus: 'paused' };
  assert.equal(voicePlaybackStatusFromAudio(paused, 'playing'), 'paused');
  assert.equal(voicePlaybackStatusFromAudio(paused, 'preparing'), null);
  assert.equal(voicePlaybackStatusFromAudio({ playing: true, timeControlStatus: 'playing' }, 'paused'), 'playing');
});
