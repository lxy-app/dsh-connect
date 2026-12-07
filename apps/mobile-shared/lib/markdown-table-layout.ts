export const MARKDOWN_TABLE_CELL_HORIZONTAL_PADDING = 12;
export const MARKDOWN_TABLE_MIN_COLUMN_WIDTH = 72;
export const MARKDOWN_TABLE_MAX_COLUMN_WIDTH = 480;

export type MarkdownTableLayout = {
  columnWidths: number[];
  contentWidth: number;
  overflows: boolean;
};

function estimatedTextWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (/\s/.test(character)) {
      width += fontSize * 0.35;
    } else if (
      (codePoint >= 0x2e80 && codePoint <= 0x9fff)
      || (codePoint >= 0xf900 && codePoint <= 0xfaff)
      || (codePoint >= 0xff00 && codePoint <= 0xffef)
      || codePoint >= 0x1f000
    ) {
      width += fontSize;
    } else if (/[A-Z0-9]/.test(character)) {
      width += fontSize * 0.62;
    } else if (codePoint < 0x80) {
      width += fontSize * 0.55;
    } else {
      width += fontSize * 0.8;
    }
  }
  return width;
}

/**
 * Gives every column a readable content-driven width. Narrow tables expand to
 * fill the measured viewport; wider tables keep their natural widths so the
 * surrounding ScrollView can pan horizontally instead of squeezing every cell.
 */
export function resolveMarkdownTableLayout(
  rows: readonly (readonly string[])[],
  availableWidth: number,
  fontSize: number,
): MarkdownTableLayout {
  const columnCount = rows.reduce((maximum, row) => Math.max(maximum, row.length), 0);
  if (columnCount === 0) return { columnWidths: [], contentWidth: 0, overflows: false };

  const naturalWidths = Array.from({ length: columnCount }, (_, columnIndex) => {
    const textWidth = rows.reduce(
      (maximum, row) => Math.max(maximum, estimatedTextWidth(row[columnIndex] ?? '', fontSize)),
      0,
    );
    const preferredWidth = Math.ceil(textWidth + MARKDOWN_TABLE_CELL_HORIZONTAL_PADDING * 2);
    return Math.min(
      MARKDOWN_TABLE_MAX_COLUMN_WIDTH,
      Math.max(MARKDOWN_TABLE_MIN_COLUMN_WIDTH, preferredWidth),
    );
  });
  const naturalWidth = naturalWidths.reduce((total, width) => total + width, 0);
  const hasViewport = Number.isFinite(availableWidth) && availableWidth > 0;

  if (!hasViewport || naturalWidth > availableWidth) {
    return {
      columnWidths: naturalWidths,
      contentWidth: naturalWidth,
      overflows: hasViewport,
    };
  }

  const fittedWidth = Math.max(naturalWidth, Math.floor(availableWidth));
  const scale = fittedWidth / naturalWidth;
  const columnWidths = naturalWidths.map((width, index) => {
    if (index === naturalWidths.length - 1) return width;
    return Math.floor(width * scale);
  });
  const assignedWidth = columnWidths.slice(0, -1).reduce((total, width) => total + width, 0);
  columnWidths[columnWidths.length - 1] = fittedWidth - assignedWidth;

  return { columnWidths, contentWidth: fittedWidth, overflows: false };
}
