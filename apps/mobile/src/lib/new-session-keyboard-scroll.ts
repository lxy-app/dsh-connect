export type NewSessionPromptScrollMetrics = {
  promptTop: number;
  promptHeight: number;
  viewportHeight: number;
  contentHeight: number;
  offsetY: number;
  margin?: number;
  preferBottom?: boolean;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Return the nearest offset that reveals the prompt, or null when no scroll is needed.
 * All measurements belong to the same ScrollView content coordinate space.
 */
export function newSessionPromptScrollOffset({
  promptTop,
  promptHeight,
  viewportHeight,
  contentHeight,
  offsetY,
  margin = 8,
  preferBottom = false,
}: NewSessionPromptScrollMetrics): number | null {
  const values = [promptTop, promptHeight, viewportHeight, contentHeight, offsetY, margin];
  if (values.some((value) => !Number.isFinite(value))
    || promptTop < 0
    || promptHeight <= 0
    || viewportHeight <= 0
    || contentHeight <= 0) {
    return null;
  }

  const safeMargin = Math.min(Math.max(margin, 0), viewportHeight / 2);
  const maxOffset = Math.max(0, contentHeight - viewportHeight);
  const currentOffset = clamp(offsetY, 0, maxOffset);
  const promptBottom = promptTop + promptHeight;
  const topAlignedOffset = promptTop - safeMargin;
  const bottomAlignedOffset = promptBottom + safeMargin - viewportHeight;

  let targetOffset: number;
  if (bottomAlignedOffset > topAlignedOffset) {
    // A prompt taller than the viewport can fill it at a range of offsets. Keep
    // the current position when possible instead of bouncing between both ends.
    // While its content grows, prefer the bottom where the append caret usually is.
    if (preferBottom && currentOffset < bottomAlignedOffset) {
      targetOffset = bottomAlignedOffset;
    } else {
      if (currentOffset >= topAlignedOffset && currentOffset <= bottomAlignedOffset) return null;
      targetOffset = currentOffset < bottomAlignedOffset ? bottomAlignedOffset : topAlignedOffset;
    }
  } else {
    const visibleTop = currentOffset + safeMargin;
    const visibleBottom = currentOffset + viewportHeight - safeMargin;
    if (promptTop >= visibleTop && promptBottom <= visibleBottom) return null;
    targetOffset = promptTop < visibleTop ? topAlignedOffset : bottomAlignedOffset;
  }

  return clamp(targetOffset, 0, maxOffset);
}
