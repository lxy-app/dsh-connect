import { Alert } from 'react-native';

import { ChatIcon } from '@/components/chat-icon';
import { useAppTheme } from '@/hooks/use-app-theme';
import { voiceControlAction } from '@/lib/voice-playback';
import { useVoice } from '@/providers/voice-provider';
import { ReplyVoiceButton } from '@shared/components/reply-voice-button';
import type { MobileSpeechTarget } from '@shared/types/mobile';

export function ReadAloudButton({ text, playbackKey, target, disabled = false }: {
  text: string;
  playbackKey: string;
  target?: MobileSpeechTarget;
  disabled?: boolean;
}) {
  const theme = useAppTheme();
  const { hydrated, settings, playback, speak, pauseSpeaking, resumeSpeaking, stopSpeaking } = useVoice();
  const action = voiceControlAction(playback, playbackKey);
  const dsh = settings.ttsProvider === 'dsh';
  const startsAudio = action === 'start' || action === 'resume';

  return (
    <ReplyVoiceButton
      action={action}
      disabled={!hydrated || (disabled && startsAudio) || (action === 'start' && dsh && !target)}
      onStart={() => speak(text, { key: playbackKey, ...(dsh && target ? { target } : {}) })}
      onPause={pauseSpeaking}
      onResume={resumeSpeaking}
      onStop={stopSpeaking}
      colors={theme}
      Icon={ChatIcon}
      notify={Alert.alert}
    />
  );
}
