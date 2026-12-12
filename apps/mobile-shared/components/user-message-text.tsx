import { StyleSheet, Text, type StyleProp, type TextStyle } from 'react-native';

import { projectUserMessage } from '../lib/expert-message';
import type { MobileMessage } from '../types/mobile';

export type UserMessageTextProps = {
  message: MobileMessage;
  color: string;
  style?: StyleProp<TextStyle>;
  streaming?: boolean;
};

/** Shared iOS/Android/Harmony projection; raw text remains on the message DTO. */
export function UserMessageText({ message, color, style, streaming = false }: UserMessageTextProps) {
  const projection = projectUserMessage(message);
  return (
    <Text style={[style, { color }]} selectable>
      {projection.kind === 'expert' ? (
        <>
          <Text style={[styles.expertLabel, { borderColor: color }]}>{projection.label}</Text>
          {projection.body ? `\n${projection.body}` : ''}
        </>
      ) : (
        projection.text
      )}
      {projection.kind === 'unavailable' ? `\n${projection.hint}` : ''}
      {streaming ? ' ▍' : ''}
    </Text>
  );
}

const styles = StyleSheet.create({
  expertLabel: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 5,
    fontWeight: '600',
  },
});
