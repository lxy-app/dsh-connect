export {
  systemSpeechCanPause,
  voiceControlAction,
  voicePlaybackStatusFromAudio,
  type VoiceControlAction,
  type VoicePlayback,
  type VoicePlaybackStatus,
} from '@shared/lib/voice-playback';

export function shouldUseHarmonyPcm(platform: string, nativeAvailable: boolean): boolean {
  return platform === 'harmony' && nativeAvailable;
}

/** The Expo WAV playlist has audible gaps on Harmony; its native PCM renderer is selected separately. */
export function shouldUseStreamingPcm(platform: string): boolean {
  return platform !== 'web' && platform !== 'harmony';
}
