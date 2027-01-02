import { Image } from 'react-native';

// Reply-action glyphs are trimmed to a 2px transparent safety margin. `size`
// is their visible box height; each trimmed aspect ratio preserves the same
// optical height for copy, ratings and the wider linear speaker.
const CHAT_ICONS = {
  sessions: { source: require('../../assets/tab-icons/sessions.png'), aspect: 1 },
  desktop: { source: require('../../assets/tab-icons/devices.png'), aspect: 1 },
  folder: { source: require('../../assets/chat-icons/workspace-folder.png'), aspect: 1 },
  folderFilled: { source: require('../../assets/chat-icons/workspace-folder-filled.png'), aspect: 1 },
  newSession: { source: require('../../assets/chat-icons/new-session.png'), aspect: 1 },
  refresh: { source: require('../../assets/chat-icons/refresh.png'), aspect: 1 },
  voice: { source: require('../../assets/chat-icons/voice-input.png'), aspect: 59 / 66 },
  keyboard: { source: require('../../assets/chat-icons/keyboard-input.png'), aspect: 67 / 56 },
  read: { source: require('../../assets/chat-icons/read-aloud.png'), aspect: 23 / 17 },
  copy: { source: require('../../assets/chat-icons/copy.png'), aspect: 1 },
  check: { source: require('../../assets/chat-icons/check.png'), aspect: 1 },
  thumbUp: { source: require('../../assets/chat-icons/thumbUp.png'), aspect: 81 / 85 },
  thumbDown: { source: require('../../assets/chat-icons/thumbDown.png'), aspect: 81 / 85 },
  play: { source: require('../../assets/chat-icons/play.png'), aspect: 1 },
  stop: { source: require('../../assets/chat-icons/stop.png'), aspect: 1 },
} as const;

export type ChatIconName = keyof typeof CHAT_ICONS;

export function ChatIcon({ name, color, size = 18 }: { name: ChatIconName; color: string; size?: number }) {
  const icon = CHAT_ICONS[name];
  return (
    <Image
      source={icon.source}
      tintColor={color}
      resizeMode="contain"
      style={{ width: Math.round(size * icon.aspect), height: size }}
    />
  );
}
