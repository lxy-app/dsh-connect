import { Image, Pressable, StyleSheet, Text, View } from 'react-native';

const tiles = [
  { source: 'camera', label: '拍照', icon: require('../assets/attachment-icons/camera.png') },
  { source: 'library', label: '选择照片', icon: require('../assets/attachment-icons/library.png') },
  { source: 'document', label: '添加文件', icon: require('../assets/attachment-icons/document.png') },
] as const;

type Props = {
  colors: { surfaceMuted: string; border: string; accent: string; text: string };
  captionSize: number;
  disabled: boolean;
  onPick: (source: (typeof tiles)[number]['source']) => void;
};

export function AttachmentPickerGrid({ colors, captionSize, disabled, onPick }: Props) {
  return (
    <View style={styles.grid}>
      {tiles.map(({ source, label, icon }) => (
        <Pressable
          key={source}
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={{ disabled }}
          disabled={disabled}
          onPress={() => onPick(source)}
          style={({ pressed }) => [
            styles.tile,
            { backgroundColor: colors.surfaceMuted, borderColor: colors.border },
            disabled ? styles.disabled : pressed && styles.pressed,
          ]}
        >
          <Image accessible={false} source={icon} resizeMode="contain" tintColor={colors.accent} style={styles.icon} />
          <Text style={{ color: colors.text, fontSize: captionSize, fontWeight: '600' }}>{label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  grid: { flexDirection: 'row', gap: 8 },
  tile: {
    flex: 1,
    minHeight: 74,
    borderRadius: 16,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
  },
  icon: { width: 24, height: 24 },
  disabled: { opacity: 0.45 },
  pressed: { opacity: 0.75 },
});
