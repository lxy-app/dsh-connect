import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import { Colors, Typography } from '../constants/theme';
import type * as Grid from '@shared/components/attachment-picker-grid';

const load = createRequire(import.meta.url);
const file = new URL('../../../mobile-shared/components/attachment-picker-grid.tsx', import.meta.url);
const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
});
const grid = {} as typeof Grid;
runInNewContext(outputText, {
  exports: grid,
  require: (id: string) => {
    if (id.endsWith('.png')) return readFileSync(new URL(id, file));
    return load(id === 'react-native' ? 'react-native-web' : id);
  },
});

test('attachment tiles keep the matching themed icon, label and picker action in both color schemes', () => {
  const { StyleSheet, Image } = load('react-native-web');
  const actions = [['camera', '拍照'], ['library', '选择照片'], ['document', '添加文件']] as const;
  for (const [colors, disabled] of [[Colors.light, false], [Colors.dark, true]] as const) {
    const picked: string[] = [];
    const row = grid.AttachmentPickerGrid({
      colors, captionSize: Typography.caption, disabled, onPick: (source) => picked.push(source),
    });
    const buttons = row.props.children;
    assert.equal(buttons.length, actions.length);
    for (const [index, [source, label]] of actions.entries()) {
      const button = buttons[index].props;
      assert.equal(button.accessibilityLabel, label);
      assert.equal(button.disabled, disabled);
      assert.equal(button.accessibilityState.disabled, disabled);
      const [icon, caption] = button.children;
      assert.equal(caption.props.children, label);
      assert.equal(icon.type, Image);
      assert.equal(icon.props.accessible, false);
      assert.equal(icon.props.tintColor, colors.accent);
      assert.deepEqual(icon.props.source, readFileSync(new URL(`../assets/attachment-icons/${source}.png`, file)));
      const style = StyleSheet.flatten(icon.props.style);
      assert.equal(style.width, 24);
      assert.equal(style.height, 24);
      if (!disabled) button.onPress();
    }
    if (!disabled) assert.deepEqual(picked, ['camera', 'library', 'document']);
  }
});
