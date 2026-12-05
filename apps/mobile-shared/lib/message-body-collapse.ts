/** A fixed reading viewport that does not depend on Markdown block or line structure. */
export const MESSAGE_BODY_PREVIEW_HEIGHT = 320;

/** Only completed content that actually overflows the viewport can be collapsed. */
export function messageBodyOverflows(contentHeight: number, streaming: boolean): boolean {
  return !streaming && contentHeight > MESSAGE_BODY_PREVIEW_HEIGHT + 1;
}
