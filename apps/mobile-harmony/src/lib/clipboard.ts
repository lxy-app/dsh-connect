import * as Clipboard from 'expo-clipboard';

/** HarmonyOS uses the matching @expo-harmony/expo-clipboard native autolink. */
export function copyReplyText(text: string): Promise<boolean> {
  return Clipboard.setStringAsync(text);
}
