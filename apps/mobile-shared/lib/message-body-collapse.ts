/**
 * Reading viewport for a whole turn's visible replies before offering
 * "expand full text". Sized to several screens' worth of prose so normal
 * summaries (including ~500-1000 character replies) render in full without
 * a fold prompt; only genuinely long replies collapse.
 */
export const MESSAGE_BODY_PREVIEW_HEIGHT = 960;

/** Only completed content that actually overflows the viewport can be collapsed. */
export function messageBodyOverflows(contentHeight: number, streaming: boolean): boolean {
  return !streaming && contentHeight > MESSAGE_BODY_PREVIEW_HEIGHT + 1;
}
