import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MARKDOWN_TABLE_MAX_COLUMN_WIDTH,
  MARKDOWN_TABLE_MIN_COLUMN_WIDTH,
  resolveMarkdownTableLayout,
} from '@shared/lib/markdown-table-layout';

const FONT_SIZE = 14;

function total(widths: readonly number[]): number {
  return widths.reduce((sum, width) => sum + width, 0);
}

test('wide Markdown tables preserve readable natural widths and enable horizontal overflow', () => {
  const rows = [
    ['序号', '项目', '类型', '状态', '数量', '备注'],
    ['1', '示例项目名称', '数据治理', '已完成', '12', '这是一段用于验证宽表格的较长备注内容'],
  ];
  const layout = resolveMarkdownTableLayout(rows, 320, FONT_SIZE);

  assert.equal(layout.overflows, true);
  assert.ok(layout.contentWidth > 320);
  assert.equal(layout.columnWidths.length, 6);
  assert.equal(total(layout.columnWidths), layout.contentWidth);
  for (const width of layout.columnWidths) {
    assert.ok(width >= MARKDOWN_TABLE_MIN_COLUMN_WIDTH);
    assert.ok(width <= MARKDOWN_TABLE_MAX_COLUMN_WIDTH);
  }
});

test('narrow tables expand proportionally to fill the measured viewport without scrolling', () => {
  const rows = [['科目', '用时'], ['听力', '100 分钟']];
  const natural = resolveMarkdownTableLayout(rows, 0, FONT_SIZE);
  const fitted = resolveMarkdownTableLayout(rows, 320, FONT_SIZE);

  assert.ok(natural.contentWidth < 320);
  assert.equal(natural.overflows, false);
  assert.equal(fitted.contentWidth, 320);
  assert.equal(fitted.overflows, false);
  assert.ok(fitted.columnWidths[0]! > natural.columnWidths[0]!);
  assert.ok(fitted.columnWidths[1]! > natural.columnWidths[1]!);
  assert.ok(Math.abs(total(fitted.columnWidths) - 320) < 0.000_001);
});

test('ordinary long remarks retain their natural width for horizontal reading', () => {
  const text = '这是一段用于演示普通长备注单行展示的内容';
  const layout = resolveMarkdownTableLayout([['备注'], [text]], 280, FONT_SIZE);

  assert.equal(layout.columnWidths[0], Array.from(text).length * FONT_SIZE + 24);
  assert.ok(layout.contentWidth > 280);
  assert.equal(layout.overflows, true);
});

test('long unbroken and CJK content is capped instead of creating unbounded columns', () => {
  const layout = resolveMarkdownTableLayout([
    ['短列', '长内容'],
    ['A', '超长无空格内容'.repeat(40)],
    ['B', 'https://example.com/'.concat('segment/'.repeat(40))],
  ], 320, FONT_SIZE);

  assert.equal(layout.columnWidths[1], MARKDOWN_TABLE_MAX_COLUMN_WIDTH);
  assert.equal(layout.overflows, true);
  assert.ok(layout.contentWidth <= MARKDOWN_TABLE_MIN_COLUMN_WIDTH + MARKDOWN_TABLE_MAX_COLUMN_WIDTH);
});

test('unmeasured and empty tables remain stable without reporting false overflow', () => {
  const unmeasured = resolveMarkdownTableLayout([['表头'], ['内容']], 0, FONT_SIZE);
  assert.equal(unmeasured.overflows, false);
  assert.ok(unmeasured.contentWidth >= MARKDOWN_TABLE_MIN_COLUMN_WIDTH);

  const negative = resolveMarkdownTableLayout([['表头'], ['内容']], -1, FONT_SIZE);
  assert.deepEqual(negative, unmeasured);

  assert.deepEqual(resolveMarkdownTableLayout([], 320, FONT_SIZE), {
    columnWidths: [], contentWidth: 0, overflows: false,
  });
});

test('subpixel viewport changes never shrink columns or reverse content-width growth', () => {
  const rows = [['A', 'B']];
  const natural = resolveMarkdownTableLayout(rows, 0, FONT_SIZE);
  assert.equal(natural.contentWidth, 144);

  const layouts = [142.4, 143.5, 144, 144.5, 145.5].map(
    (width) => resolveMarkdownTableLayout(rows, width, FONT_SIZE),
  );
  assert.deepEqual(layouts.map((layout) => layout.contentWidth), [144, 144, 144, 144, 145]);
  assert.deepEqual(layouts.map((layout) => layout.overflows), [true, true, false, false, false]);

  for (const layout of layouts) {
    assert.equal(total(layout.columnWidths), layout.contentWidth);
    for (const width of layout.columnWidths) {
      assert.ok(width >= MARKDOWN_TABLE_MIN_COLUMN_WIDTH);
      assert.equal(Number.isInteger(width), true);
    }
  }
});
