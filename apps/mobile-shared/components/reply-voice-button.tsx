import { memo, useEffect, useState } from 'react';
import { AccessibilityInfo, ActivityIndicator, Animated, Easing, Pressable, StyleSheet, View } from 'react-native';

import type { VoiceControlAction } from '../lib/voice-playback';
import type { ReplyActionIcon } from './reply-action-bar';

const controls = {
  start: { label: '朗读回复', hint: '朗读当前回复' },
  cancel: { label: '取消朗读准备', hint: '正在准备，点击取消' },
  pause: { label: '暂停朗读', hint: '正在朗读，点击暂停，长按停止' },
  resume: { label: '继续朗读', hint: '已暂停，点击继续，长按停止' },
  stop: { label: '停止朗读', hint: '当前语音不支持暂停，点击停止' },
};

type Props = {
  action: VoiceControlAction;
  disabled: boolean;
  onStart: () => Promise<void>;
  onPause: () => Promise<void>;
  onResume: () => Promise<void>;
  onStop: () => Promise<void>;
  colors: { text: string; textSecondary: string; accentSoft: string };
  Icon: ReplyActionIcon;
  notify: (title: string, message: string) => void;
};

export function ReplyVoiceButton({ action, disabled, onStart, onPause, onResume, onStop, colors, Icon, notify }: Props) {
  const { label, hint } = controls[action];
  const active = action !== 'start';
  const actions = { start: onStart, cancel: onStop, pause: onPause, resume: onResume, stop: onStop };
  const run = (operation: () => Promise<void>) => {
    if (disabled) return;
    void operation().catch((error: unknown) => {
      notify('语音播报失败', error instanceof Error ? error.message : '请稍后重试。');
    });
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled, busy: action === 'cancel', selected: active }}
      accessibilityActions={action === 'pause' || action === 'resume' ? [{ name: 'stop', label: '停止朗读' }] : []}
      onAccessibilityAction={({ nativeEvent }) => {
        if (nativeEvent.actionName === 'stop' && active) run(onStop);
      }}
      disabled={disabled}
      hitSlop={4}
      onPress={() => run(actions[action])}
      delayLongPress={550}
      // Keep this handler attached after stop so releasing the finger cannot start another playback.
      onLongPress={() => { if (active) run(onStop); }}
      style={({ pressed }) => [
        styles.button,
        active && { backgroundColor: colors.accentSoft },
        (pressed || disabled) && styles.pressed,
      ]}
    >
      {action === 'start' ? (
        <Icon name="read" color={colors.textSecondary} size={15} />
      ) : action === 'cancel' ? (
        <ActivityIndicator color={colors.text} size={16} />
      ) : action === 'resume' ? (
        <Icon name="play" color={colors.text} size={17} />
      ) : (
        <VoiceWave color={colors.text} />
      )}
    </Pressable>
  );
}

// One clock, five staggered envelopes. Matching endpoints keep the 920 ms loop seamless.
const bars = [
  [6, 11, 5, 8, 4, 6],
  [14, 7, 16, 8, 11, 14],
  [9, 18, 8, 15, 6, 9],
  [16, 9, 12, 6, 17, 16],
  [7, 4, 10, 5, 11, 7],
];

const VoiceWave = memo(function VoiceWave({ color }: { color: string }) {
  const [phase] = useState(() => new Animated.Value(0));
  useEffect(() => {
    const loop = Animated.loop(Animated.timing(phase, {
      toValue: 1, duration: 920, easing: Easing.linear, useNativeDriver: true, isInteraction: false,
    }));
    let pending = true;
    const update = (reduceMotion: boolean) => {
      pending = false;
      if (reduceMotion) {
        loop.stop();
        phase.setValue(0);
      } else {
        loop.reset();
        loop.start();
      }
    };
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', update);
    void AccessibilityInfo.isReduceMotionEnabled().then(
      (enabled) => { if (pending) update(enabled); },
      () => { if (pending) update(false); },
    );
    return () => {
      pending = false;
      subscription.remove();
      loop.stop();
    };
  }, [phase]);

  return (
    <View style={styles.wave} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {bars.map((heights, index) => (
        <Animated.View
          key={index}
          style={[styles.bar, {
            backgroundColor: color,
            transform: [{ scaleY: phase.interpolate({
              inputRange: [0, 0.2, 0.4, 0.6, 0.8, 1],
              outputRange: heights.map((height) => height / 18),
            }) }],
          }]}
        />
      ))}
    </View>
  );
});

const styles = StyleSheet.create({
  button: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: 0.45 },
  wave: { height: 18, flexDirection: 'row', alignItems: 'center', gap: 2 },
  bar: { height: 18, width: 2.3, borderRadius: 1.15 },
});
