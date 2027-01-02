import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import type * as PickerModule from '@shared/components/device-picker-sheet';
import type { AgentPresetBadge as PresetBadge } from '@shared/components/agent-preset-badge';
import type * as NewSessionModule from '@shared/components/new-session-controls';
import type * as HeaderModule from '@shared/components/session-header';
import type { ComponentProps } from 'react';

// Render the same shared TSX with React Native Web in the headless test process.
const load = createRequire(import.meta.url);
function loadComponent<T>(name: string): T {
  const source = readFileSync(new URL(`../../../mobile-shared/components/${name}.tsx`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {} as T;
  runInNewContext(outputText, {
    exports,
    require: (id: string) => {
      if (id === './session-header') return header;
      if (id === './agent-preset-picker') return loadComponent('agent-preset-picker');
      if (id === '../hooks/use-workspace-order') return { useWorkspaceOrder: () => ({ order: [] }) };
      if (id === '../lib/workspace-order') return load('../../../mobile-shared/lib/workspace-order');
      return load(id === 'react-native' ? 'react-native-web' : id);
    },
  });
  return exports;
}
const header = loadComponent<typeof HeaderModule>('session-header');
const { DevicePickerSheet } = loadComponent<typeof PickerModule>('device-picker-sheet');
const { AgentPresetBadge } = loadComponent<{ AgentPresetBadge: typeof PresetBadge }>('agent-preset-badge');
const { renderToStaticMarkup } = load('react-dom/server');
const defaults: ComponentProps<typeof header.SessionHeader> = {
  Icon: () => null,
  colors: { text: '#fff', textSecondary: '#999', surface: '#222', background: '#111', success: '#0c8', statusNeutral: '#777' },
  title: '评估产品付费方案', deviceName: '李伟的 Mac mini', workspaceName: 'memflow', online: true,
  refreshing: false, onOpenDrawer() {}, onCreate() {}, onRefresh() {},
};

function render(overrides: Partial<typeof defaults> = {}): string {
  return renderToStaticMarkup(load('react').createElement(header.SessionHeader, { ...defaults, ...overrides }));
}

test('compact header shows device before workspace and exposes distinct drawer, create and refresh actions', () => {
  const html = render();
  assert.match(html, />李伟的 Mac mini<.*>memflow</s);
  for (const label of ['打开会话侧边栏', '新建会话', '刷新对话', '评估产品付费方案，李伟的 Mac mini，设备在线，memflow']) {
    assert.ok(html.includes(`aria-label="${label}"`));
  }
});

test('workspace folder follows selection even when the current workspace is collapsed', () => {
  const { StyleSheet } = load('react-native-web');
  const colors = { accent: '#F4F6F8', accentSoft: '#353B43', textSecondary: '#9C9C9C' };
  for (const [selected, expanded, value] of [[false, false, '—'], [true, false, 120], [true, true, '…']] as const) {
    const button = header.WorkspaceDisclosureButton({
      Icon: () => null, colors, name: 'DSH Connect', count: value, selected, expanded, onPress() {},
    });
    const [folder, name, count, chevron] = button.props.children;
    const style = StyleSheet.flatten(button.props.style);
    assert.equal(style.gap, 8);
    assert.equal(style.backgroundColor, selected ? colors.accentSoft : undefined);
    assert.equal(folder.props.name, selected ? 'folderFilled' : 'folder');
    assert.equal(folder.props.size, 18);
    assert.equal(folder.props.color, selected ? colors.accent : colors.textSecondary);
    assert.equal(StyleSheet.flatten(name.props.style).color, folder.props.color);
    assert.equal(count.props.children, value);
    assert.equal(chevron.props.expanded, expanded);
    assert.equal(button.props.accessibilityState.selected, selected);
    assert.equal(button.props.accessibilityState.expanded, expanded);
  }
});

test('workspace disclosure centers a geometric chevron in both states', () => {
  const { StyleSheet } = load('react-native-web');
  const collapsed = header.WorkspaceDisclosureChevron({ expanded: false, color: '#777' });
  const expanded = header.WorkspaceDisclosureChevron({ expanded: true, color: '#777' });
  const collapsedStyle = StyleSheet.flatten(collapsed.props.style);
  const expandedStyle = StyleSheet.flatten(expanded.props.style);

  for (const element of [collapsed, expanded]) {
    const frameStyle = StyleSheet.flatten(element.props.style);
    const glyphStyle = StyleSheet.flatten(element.props.children.props.style);
    assert.equal(frameStyle.width, 18);
    assert.equal(frameStyle.height, 18);
    assert.equal(frameStyle.alignItems, 'center');
    assert.equal(frameStyle.justifyContent, 'center');
    assert.equal(glyphStyle.width, 6);
    assert.equal(glyphStyle.height, 6);
    assert.equal(glyphStyle.borderTopWidth, 1.5);
    assert.equal(glyphStyle.borderRightWidth, 1.5);
    assert.equal(glyphStyle.borderColor, '#777');
    assert.equal(glyphStyle.transform[0].rotate, '45deg');
  }
  assert.equal(collapsedStyle.transform, undefined);
  assert.equal(collapsedStyle.top, undefined);
  assert.equal(expandedStyle.transform[0].rotate, '90deg');
  assert.equal(expandedStyle.top, -1);
});

test('header reserves its second line for device and workspace, options show the read-only preset', () => {
  assert.doesNotMatch(render(), /运行中|等待中|空闲|传统模式|智能体模式|模式未获取/);
  assert.equal(header.SessionHeader(defaults).props.children[1].props.children[1].props.children[1].props.ellipsizeMode, 'middle');
  const { StyleSheet } = load('react-native-web');
  assert.equal(StyleSheet.flatten(header.SessionHeader(defaults).props.style).alignItems, 'center');
  const colors = { accentSoft: '#def', accent: '#345', surfaceMuted: '#333', textSecondary: '#999' };
  for (const [preset, loaded, label] of [
    ['standard', true, '传统模式'],
    ['cordis', true, '传统模式'],
    ['ptc', true, '智能体模式'],
    [undefined, false, '模式未获取'],
  ] as const) {
    const badge = AgentPresetBadge({ preset, loaded, colors });
    assert.equal(StyleSheet.flatten(badge.props.style).alignSelf, 'center');
    assert.match(renderToStaticMarkup(badge), new RegExp(label));
  }
});

test('permanent sidebar omits drawer action and unknown presence has no online or offline announcement', () => {
  const html = render({ onOpenDrawer: undefined, online: undefined, workspaceName: '' });
  assert.doesNotMatch(html, /打开会话侧边栏|memflow|设备在线|设备离线/);
  assert.match(html, /aria-label="评估产品付费方案，李伟的 Mac mini"/);
});

test('device picker identifies each authorized device, its presence and the current selection', () => {
  const desktop = { deviceId: 'a', deviceName: 'Office', online: true, connectorVersion: '', availableWorkspaces: [], availableScopes: [] };
  const props: ComponentProps<typeof DevicePickerSheet> = {
    devices: [desktop, { ...desktop, deviceId: 'b', deviceName: 'Home', online: false }],
    selectedId: 'b', loading: false, error: null, desktopIcon: null, bottomInset: 34,
    colors: { ...defaults.colors, border: '#333333', success: '#208A5B', textSecondary: '#777777' },
    onSelect() {}, onClose() {},
  };
  const renderPicker = (options: typeof props) => renderToStaticMarkup(load('react').createElement(DevicePickerSheet, options)) as string;
  const html = renderPicker(props);
  assert.match(html, /aria-label="关闭设备选择"/);
  const rows = html.match(/<button[^>]*>[\s\S]*?<\/button>/g) ?? [];
  const office = rows.find((row) => row.includes('aria-label="Office，在线"'));
  const home = rows.find((row) => row.includes('aria-label="Home，离线"'));
  assert.ok(office && home);
  assert.doesNotMatch(office, /✓/);
  assert.match(home, /✓/);
  assert.match(renderPicker({ ...props, devices: [] }), /暂无已授权设备/);
});

test('new session presents target, desktop default and the drawer entry without submitting', () => {
  const { NewSessionHeader, NewSessionIntro, NewSessionTarget, FirstPromptButton } =
    loadComponent<typeof NewSessionModule>('new-session-controls');
  const colors = { ...defaults.colors, accent: '#222', accentSoft: '#aaa', onAccent: '#fff', border: '#ccc' };
  const desktop = {
    deviceId: 'desk', deviceName: 'Liwei DSH Desktop Home', online: true,
    connectorVersion: '', availableWorkspaces: [], availableScopes: [],
  };
  const workspace = { id: 'connect', name: 'DSH Connect' };
  const { createElement, Fragment } = load('react');
  const noop = () => assert.fail('rendering an empty draft must not trigger actions');
  const html = renderToStaticMarkup(createElement(Fragment, null,
    createElement(NewSessionHeader, { colors, bottomInset: 0, disabled: false, onChange: noop, onOpenDrawer: noop }),
    createElement(NewSessionIntro, { colors, onContinue: noop, icon: null }),
    createElement(NewSessionTarget, {
      colors, bottomInset: 0, desktops: [desktop], desktop, workspace, disabled: false, onSelect: noop, icon: null,
    }),
    createElement(FirstPromptButton, { colors, busy: false, disabled: true, retry: false, onPress: noop }),
  ));
  assert.match(html, /打开会话侧边栏.*新会话.*跟随桌面默认.*想让 DSH 做什么？.*继续已有会话/s);
  assert.match(html, /选择工作区，DSH Connect，Liwei DSH Desktop Home，在线/);
  assert.match(html, /创建会话并发送首条指令/);
  assert.doesNotMatch(html, /返回会话|查找会话|发起一个桌面任务/);
});
