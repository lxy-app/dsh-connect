import * as Clipboard from 'expo-clipboard';

/** Shell-owned native capability; shared reply UI never imports Expo. */
export function copyReplyText(text: string): Promise<boolean> {
  return Clipboard.setStringAsync(text);
}
