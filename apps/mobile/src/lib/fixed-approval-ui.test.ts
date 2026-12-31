import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import * as interactionFeedback from '@shared/lib/interaction-feedback';
import * as presentation from '@shared/lib/session-interaction-presentation';
import type { MobileInteraction, MobileInteractionAnswer } from '@shared/types/mobile';

type ElementNode = { type: unknown; props: Record<string, unknown> };
type Decision = { decision?: 'allow-once' | 'reject'; answers?: MobileInteractionAnswer[] };
type ComponentFn = (props: Record<string, unknown>) => unknown;

const here = dirname(fileURLToPath(import.meta.url));
const futureExpiry = () => new Date(Date.now() + 60_000).toISOString();

function isElementNode(value: unknown): value is ElementNode {
  return typeof value === 'object' && value !== null && 'type' in value && 'props' in value;
}

function findAll(root: unknown, predicate: (node: ElementNode) => boolean): ElementNode[] {
  if (Array.isArray(root)) {
    return root.flatMap((child) => findAll(child, predicate));
  }
  if (!isElementNode(root)) return [];
  return [
    ...(predicate(root) ? [root] : []),
    ...findAll(root.props.children, predicate),
  ];
}

function textContent(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(textContent).join('');
  if (isElementNode(value)) return textContent(value.props.children);
  return '';
}

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function createHookRuntime() {
  let slots: { value: unknown }[] = [];
  let cursor = 0;
  const reactModule = {
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const index = cursor++;
      if (index >= slots.length) {
        slots[index] = { value: typeof initial === 'function' ? (initial as () => T)() : initial };
      }
      const slot = slots[index] as { value: T };
      return [slot.value, (next) => {
        slot.value = typeof next === 'function' ? (next as (prev: T) => T)(slot.value) : next;
      }];
    },
    useRef<T>(initial: T): { current: T } {
      const index = cursor++;
      if (index >= slots.length) slots[index] = { value: { current: initial } };
      return (slots[index] as { value: { current: T } }).value;
    },
    useCallback<T>(fn: T): T { cursor++; return fn; },
    useMemo<T>(fn: () => T): T { cursor++; return fn(); },
    useEffect(fn: () => void | (() => void)): void {
      const index = cursor++;
      if (index >= slots.length) {
        slots[index] = { value: undefined };
        fn();
      }
    },
  };
  const jsxRuntime = {
    jsx: (type: unknown, props: Record<string, unknown>): ElementNode => ({ type, props }),
    jsxs: (type: unknown, props: Record<string, unknown>): ElementNode => ({ type, props }),
    Fragment: 'Fragment',
  };
  return { reactModule, jsxRuntime, render: <T>(fn: () => T): T => { cursor = 0; return fn(); } };
}

function loadComponent(relativePath: string, exportName: string, runtime: ReturnType<typeof createHookRuntime>): ComponentFn {
  const source = readFileSync(join(here, relativePath), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  });
  const theme = new Proxy({}, { get: () => '#123456' });
  const reactNative = {
    KeyboardAvoidingView: 'KeyboardAvoidingView',
    Modal: 'Modal',
    Pressable: 'Pressable',
    ScrollView: 'ScrollView',
    StyleSheet: { create: <T,>(styles: T): T => styles },
    Text: 'Text',
    TextInput: 'TextInput',
    View: 'View',
  };
  const modules: Record<string, unknown> = {
    '@shared/lib/interaction-feedback': interactionFeedback,
    '../lib/interaction-feedback': interactionFeedback,
    '@shared/lib/session-interaction-presentation': presentation,
    '../lib/session-interaction-presentation': presentation,
    '@/components/action-button': { ActionButton: 'ActionButton' },
    '@/constants/theme': { Typography: { body: 14, caption: 12, control: 15, reading: 16, secondary: 13 } },
    '@/hooks/use-app-theme': { useAppTheme: () => theme },
  };
  const exports: Record<string, unknown> = {};
  runInNewContext(outputText, {
    exports,
    require: (id: string) => {
      if (id === 'react') return runtime.reactModule;
      if (id === 'react/jsx-runtime') return runtime.jsxRuntime;
      if (id === 'react-native') return reactNative;
      if (id in modules) return modules[id];
      throw new Error(`Unexpected module in ${relativePath}: ${id}`);
    },
    console,
    Error,
    TypeError,
    Promise,
    Map,
    Set,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    setTimeout: (callback: () => void) => { callback(); return 1; },
    clearTimeout: () => {},
    setInterval: () => 2,
    clearInterval: () => {},
  });
  const component = exports[exportName];
  assert.equal(typeof component, 'function', `${relativePath} exports ${exportName}`);
  return component as ComponentFn;
}

function mount(component: ComponentFn, props: Record<string, unknown>, runtime: ReturnType<typeof createHookRuntime>) {
  const view = () => runtime.render(() => component(props)) as ElementNode;
  view(); // mount effects (e.g. deadline kickoff)
  return { view, runtime };
}

function press(node: ElementNode, runtime: ReturnType<typeof createHookRuntime>): void {
  const onPress = node.props.onPress as (() => void) | undefined;
  if (typeof onPress !== 'function') throw new Error('expected pressable node');
  runtime.render(() => onPress());
}

function checked(node: ElementNode): unknown {
  return (node.props.accessibilityState as { checked?: unknown } | undefined)?.checked;
}

function optionNodes(tree: unknown): ElementNode[] {
  return findAll(tree, (node) => node.type === 'Pressable' && node.props.accessibilityRole === 'radio');
}

function optionLabel(node: ElementNode): string {
  const texts = findAll(node.props.children, (child) => child.type === 'Text');
  return texts[0] ? textContent(texts[0]) : '';
}

function findOption(tree: unknown, label: string): ElementNode {
  const found = optionNodes(tree).find((node) => optionLabel(node) === label);
  assert.ok(found, `option ${label} should be rendered`);
  return found;
}

function actionButton(tree: unknown, label: string): ElementNode {
  const found = findAll(tree, (node) => node.type === 'ActionButton' && node.props.label === label)[0];
  assert.ok(found, `ActionButton ${label} should be rendered`);
  return found;
}

function footerButton(tree: unknown, label: string): ElementNode {
  const found = findAll(tree, (node) => node.type === 'Pressable'
    && node.props.accessibilityRole === 'button' && textContent(node) === label)[0];
  assert.ok(found, `footer button ${label} should be rendered`);
  return found;
}

function interactionWith(questions: unknown, overrides: Record<string, unknown> = {}): MobileInteraction {
  return {
    interactionId: 'int-ui-1',
    kind: 'question',
    deviceId: 'dev-1',
    deviceName: 'Desktop',
    workspaceId: 'ws-1',
    workspaceName: 'Workspace',
    sessionId: 'sess-1',
    title: 'Allow computer use to control Chrome?',
    detail: undefined,
    questions: questions as MobileInteraction['questions'],
    createdAt: new Date(Date.now() - 5_000).toISOString(),
    expiresAt: futureExpiry(),
    ...overrides,
  } as MobileInteraction;
}

const labels2 = ['Allow for this session', 'Deny'];
const labels4 = ['Allow for this session', 'Deny', 'Always allow', 'Always deny'];
const valid2Question = {
  id: 'q1',
  question: 'Allow computer use to control Chrome?',
  detail: 'Scope detail',
  options: labels2.map((label) => ({ label })),
  approval: { approve: labels2[0], reject: labels2[1] },
};
const valid4Question = {
  id: 'q1',
  question: 'Allow computer use to control Chrome?',
  detail: 'Scope detail',
  options: labels4.map((label) => ({ label })),
  approval: {
    approve: labels2[0],
    reject: labels2[1],
    remember: { approve: labels4[2], reject: labels4[3] },
  },
};

const cardFiles: readonly [string, string][] = [
  ['Mobile', '../features/interactions/interaction-card.tsx'],
  ['Harmony', '../../../mobile-harmony/src/features/interactions/interaction-card.tsx'],
];

for (const [shell, relativePath] of cardFiles) {
  test(`${shell} InteractionCard shows exact fixed approval options without TextInput and requires one choice`, () => {
    const decisions: Decision[] = [];
    const runtime = createHookRuntime();
    const InteractionCard = loadComponent(relativePath, 'InteractionCard', runtime);
    const view = mount(InteractionCard, {
      interaction: interactionWith([valid4Question]),
      busy: false,
      onDecision: (decision: Decision) => { decisions.push(plain(decision)); },
    }, runtime);

    let tree = view.view();
    assert.equal(findAll(tree, (node) => node.type === 'TextInput').length, 0);
    assert.ok(textContent(tree).includes('权限审批'));
    assert.deepEqual(optionNodes(tree).map(optionLabel), labels4);
    const initialSubmit = actionButton(tree, '提交决定');
    assert.equal(initialSubmit.props.disabled, true);

    press(initialSubmit, view.runtime);
    press(actionButton(view.view(), '提交决定'), view.runtime);
    assert.equal(decisions.length, 0, 'submit before selection must not send a decision');

    press(findOption(view.view(), 'Always allow'), view.runtime);
    tree = view.view();
    assert.equal(checked(findOption(tree, 'Always allow')), true);
    assert.equal(actionButton(tree, '提交决定').props.disabled, false);

    // Switching to another action keeps a single selection, never multi-select.
    press(findOption(tree, 'Deny'), view.runtime);
    tree = view.view();
    assert.equal(checked(findOption(tree, 'Always allow')), false);
    assert.equal(checked(findOption(tree, 'Deny')), true);
    press(actionButton(tree, '提交决定'), view.runtime);

    assert.equal(decisions.length, 1);
    assert.deepEqual(decisions[0], { answers: [{ id: 'q1', selected: ['Deny'] }] });
    assert.equal(decisions[0]?.answers?.[0] && 'custom' in decisions[0].answers[0], false);
  });

  test(`${shell} InteractionCard renders both 2-action and remember 4-action approvals with all options`, () => {
    for (const [question, labels] of [[valid2Question, labels2], [valid4Question, labels4]] as const) {
      const decisions: Decision[] = [];
      const runtime = createHookRuntime();
      const InteractionCard = loadComponent(relativePath, 'InteractionCard', runtime);
      const view = mount(InteractionCard, {
        interaction: interactionWith([question]),
        busy: false,
        onDecision: (decision: Decision) => { decisions.push(plain(decision)); },
      }, runtime);
      const tree = view.view();
      assert.deepEqual(optionNodes(tree).map(optionLabel), [...labels]);
      assert.equal(findAll(tree, (node) => node.type === 'TextInput').length, 0);
      const approve = labels[0]!;
      press(findOption(tree, approve), view.runtime);
      press(actionButton(view.view(), '提交决定'), view.runtime);
      assert.deepEqual(decisions, [{ answers: [{ id: 'q1', selected: [approve] }] }]);
    }
  });

  test(`${shell} InteractionCard fails closed on malformed approval shapes without free-text input`, () => {
    const malformedQuestions = [
      { ...valid2Question, options: labels4.map((label) => ({ label })) },
      { ...valid2Question, multiSelect: true },
      { ...valid2Question, approval: { approve: labels2[0], reject: '' } },
      { ...valid2Question, approval: null },
      { ...valid2Question, options: [{ label: 'Allow' }, { label: 'Deny' }] },
      { ...valid2Question, detail: undefined },
      { ...valid2Question, detail: '' },
      { ...valid2Question, detail: 'd'.repeat(4_097) },
    ];
    for (const question of malformedQuestions) {
      const decisions: Decision[] = [];
      const runtime = createHookRuntime();
      const InteractionCard = loadComponent(relativePath, 'InteractionCard', runtime);
      const view = mount(InteractionCard, {
        interaction: interactionWith([question]),
        busy: false,
        onDecision: (decision: Decision) => { decisions.push(plain(decision)); },
      }, runtime);
      let tree = view.view();
      assert.equal(findAll(tree, (node) => node.type === 'TextInput').length, 0);
      assert.equal(actionButton(tree, '提交决定').props.disabled, true);
      press(actionButton(tree, '提交决定'), view.runtime);

      // Even if a stale/forged option handler fires, submission stays blocked.
      const option = optionNodes(tree)[0];
      if (option) press(option, view.runtime);
      tree = view.view();
      press(actionButton(tree, '提交决定'), view.runtime);
      assert.equal(decisions.length, 0);
    }
  });

  test(`${shell} InteractionCard keeps ordinary questions and top-level approvals unchanged`, () => {
    const decisions: Decision[] = [];
    const runtime = createHookRuntime();
    const InteractionCard = loadComponent(relativePath, 'InteractionCard', runtime);
    const ordinaryView = mount(InteractionCard, {
      interaction: interactionWith([{ id: 'plain', question: 'Why this color?', options: [{ label: 'Blue' }] }]),
      busy: false,
      onDecision: (decision: Decision) => { decisions.push(plain(decision)); },
    }, runtime);
    let tree = ordinaryView.view();
    assert.ok(textContent(tree).includes('需要回答'));
    const inputs = findAll(tree, (node) => node.type === 'TextInput');
    assert.equal(inputs.length, 1);
    assert.equal(actionButton(tree, '提交回答').props.disabled, false);
    (inputs[0]!.props.onChangeText as (text: string) => void)('Because blue');
    press(actionButton(ordinaryView.view(), '提交回答'), ordinaryView.runtime);
    assert.deepEqual(decisions, [{ answers: [{ id: 'plain', selected: [], custom: 'Because blue' }] }]);

    const topDecisions: Decision[] = [];
    const topRuntime = createHookRuntime();
    const TopCard = loadComponent(relativePath, 'InteractionCard', topRuntime);
    const topView = mount(TopCard, {
      interaction: interactionWith([], { kind: 'approval', toolName: 'bash' }),
      busy: false,
      onDecision: (decision: Decision) => { topDecisions.push(plain(decision)); },
    }, topRuntime);
    tree = topView.view();
    assert.ok(textContent(tree).includes('工具审批'));
    assert.equal(findAll(tree, (node) => node.type === 'TextInput').length, 0);
    press(actionButton(tree, '允许一次'), topView.runtime);
    press(actionButton(topView.view(), '拒绝'), topView.runtime);
    assert.deepEqual(topDecisions, [{ decision: 'allow-once' }, { decision: 'reject' }]);
  });
}

const layerProps = (interaction: MobileInteraction, decisions: { interaction: MobileInteraction; decision: Decision }[]) => ({
  sessionKey: 'sess-1',
  interactions: [interaction],
  feedback: {},
  busyId: null,
  colors: {
    background: '#000', surface: '#111', surfaceMuted: '#222', text: '#fff', textSecondary: '#aaa',
    border: '#333', accent: '#0f0', accentSoft: '#030', onAccent: '#000', danger: '#f00', warning: '#fc0',
  },
  bottomInset: 12,
  onDecision: async (item: MobileInteraction, decision: Decision) => {
    decisions.push({ interaction: plain(item), decision: plain(decision) });
  },
});

function openFirstBanner(view: ReturnType<typeof mount>): ElementNode {
  const banner = findAll(view.view(), (node) => node.type === 'Pressable'
    && typeof node.props.accessibilityLabel === 'string'
    && node.props.accessibilityLabel.includes('查看'))[0];
  assert.ok(banner, 'pending banner should be rendered');
  press(banner, view.runtime);
  return view.view();
}

test('cards allow selecting fixed approvals with 3000-code-point emoji detail and 300-code-point emoji labels', () => {
  const emojiApprove = '🔐'.repeat(300);
  const emojiReject = '🚫'.repeat(300);
  const emojiQuestion = {
    id: 'emoji-q',
    question: 'Allow emoji scope?',
    detail: '😀'.repeat(3_000),
    options: [{ label: emojiApprove }, { label: emojiReject }],
    approval: { approve: emojiApprove, reject: emojiReject },
  };
  for (const [shell, relativePath] of cardFiles) {
    const decisions: Decision[] = [];
    const runtime = createHookRuntime();
    const Card = loadComponent(relativePath, 'InteractionCard', runtime);
    const view = mount(Card, {
      interaction: interactionWith([emojiQuestion]),
      busy: false,
      onDecision: (decision: Decision) => { decisions.push(plain(decision)); },
    }, runtime);
    assert.deepEqual(optionNodes(view.view()).map(optionLabel), [emojiApprove, emojiReject]);
    assert.equal(findAll(view.view(), (node) => node.type === 'TextInput').length, 0);
    press(findOption(view.view(), emojiReject), view.runtime);
    press(actionButton(view.view(), '提交决定'), view.runtime);
    assert.deepEqual(decisions, [{ answers: [{ id: 'emoji-q', selected: [emojiReject] }] }], shell);
  }
});

test('shared SessionInteractionLayer allows selecting 300-code-point emoji labels with 3000-emoji detail', async () => {
  const emojiApprove = '🔐'.repeat(300);
  const emojiReject = '🚫'.repeat(300);
  const emojiQuestion = {
    id: 'emoji-q',
    question: 'Allow emoji scope?',
    detail: '😀'.repeat(3_000),
    options: [{ label: emojiApprove }, { label: emojiReject }],
    approval: { approve: emojiApprove, reject: emojiReject },
  };
  const decisions: { interaction: MobileInteraction; decision: Decision }[] = [];
  const runtime = createHookRuntime();
  const Layer = loadComponent('../../../mobile-shared/components/session-interaction-layer.tsx', 'SessionInteractionLayer', runtime);
  const view = mount(Layer, layerProps(interactionWith([emojiQuestion]), decisions), runtime);
  let tree = openFirstBanner(view);
  assert.deepEqual(optionNodes(tree).map(optionLabel), [emojiApprove, emojiReject]);
  assert.equal(findAll(tree, (node) => node.type === 'TextInput').length, 0);
  press(findOption(tree, emojiApprove), view.runtime);
  tree = view.view();
  assert.equal(footerButton(tree, '提交决定').props.disabled, false);
  press(footerButton(tree, '提交决定'), view.runtime);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(decisions.map((item) => item.decision), [
    { answers: [{ id: 'emoji-q', selected: [emojiApprove] }] },
  ]);
});

test('shared SessionInteractionLayer renders exact fixed approval options, hides TextInput and sends no custom', async () => {
  for (const [question, labels] of [[valid2Question, labels2], [valid4Question, labels4]] as const) {
    const decisions: { interaction: MobileInteraction; decision: Decision }[] = [];
    const interaction = interactionWith([question]);
    const runtime = createHookRuntime();
    const Layer = loadComponent('../../../mobile-shared/components/session-interaction-layer.tsx', 'SessionInteractionLayer', runtime);
    const view = mount(Layer, layerProps(interaction, decisions), runtime);

    const bannerTree = view.view();
    assert.ok(textContent(bannerTree).includes('权限审批'));
    let tree = openFirstBanner(view);
    assert.ok(findAll(tree, (node) => node.type === 'Modal' && node.props.visible === true).length === 1);
    assert.equal(findAll(tree, (node) => node.type === 'TextInput').length, 0);
    assert.deepEqual(optionNodes(tree).map(optionLabel), [...labels]);
    assert.equal(footerButton(tree, '提交决定').props.disabled, true);

    // Options stay enabled so the user can pick; only submit is gated.
    for (const node of optionNodes(tree)) assert.equal(node.props.disabled, false);
    press(footerButton(tree, '提交决定'), view.runtime);
    assert.equal(decisions.length, 0);

    const chosen = labels[labels.length - 1]!;
    press(findOption(tree, labels[0]!), view.runtime);
    press(findOption(view.view(), chosen), view.runtime);
    tree = view.view();
    assert.equal(checked(findOption(tree, labels[0]!)), false);
    assert.equal(checked(findOption(tree, chosen)), true);
    assert.equal(footerButton(tree, '提交决定').props.disabled, false);

    press(footerButton(tree, '提交决定'), view.runtime);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0]?.interaction.kind, 'question');
    assert.deepEqual(decisions[0]?.decision, { answers: [{ id: 'q1', selected: [chosen] }] });
    assert.equal('custom' in decisions[0]!.decision.answers![0]!, false);
  }
});

test('shared SessionInteractionLayer fails closed on invalid approval shapes and allows no custom text', () => {
  const malformedQuestions = [
    { ...valid2Question, options: labels4.map((label) => ({ label })) },
    { ...valid2Question, multiSelect: true },
    { ...valid2Question, approval: null },
    { ...valid2Question, detail: undefined },
    { ...valid2Question, detail: '  ' },
    { ...valid2Question, detail: 'd'.repeat(4_097) },
  ];
  for (const question of malformedQuestions) {
    const decisions: { interaction: MobileInteraction; decision: Decision }[] = [];
    const runtime = createHookRuntime();
    const Layer = loadComponent('../../../mobile-shared/components/session-interaction-layer.tsx', 'SessionInteractionLayer', runtime);
    const view = mount(Layer, layerProps(interactionWith([question]), decisions), runtime);
    assert.ok(textContent(view.view()).includes('暂无法处理的请求'));

    const tree = openFirstBanner(view);
    assert.equal(findAll(tree, (node) => node.type === 'TextInput').length, 0);
    assert.ok(textContent(tree).includes('审批选项异常，当前无法提交'));
    const submit = footerButton(tree, '提交决定');
    assert.equal(submit.props.disabled, true);
    for (const node of optionNodes(tree)) assert.equal(node.props.disabled, true);
    press(submit, view.runtime);
    press(submit, view.runtime);
    assert.equal(decisions.length, 0);
  }
});

test('shared SessionInteractionLayer keeps ordinary question custom and top-level approval behavior', async () => {
  const decisions: { interaction: MobileInteraction; decision: Decision }[] = [];
  const runtime = createHookRuntime();
  const Layer = loadComponent('../../../mobile-shared/components/session-interaction-layer.tsx', 'SessionInteractionLayer', runtime);
  const ordinaryView = mount(Layer, layerProps(interactionWith([
    { id: 'plain', question: 'Open question?', options: [{ label: 'A' }, { label: 'B' }] },
  ]), decisions), runtime);
  let tree = openFirstBanner(ordinaryView);
  const input = findAll(tree, (node) => node.type === 'TextInput')[0];
  assert.ok(input);
  assert.equal(footerButton(tree, '提交回答').props.disabled, false);
  (input.props.onChangeText as (text: string) => void)('Free text answer');
  tree = ordinaryView.view();
  press(footerButton(tree, '提交回答'), ordinaryView.runtime);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(decisions.map((item) => item.decision), [
    { answers: [{ id: 'plain', selected: [], custom: 'Free text answer' }] },
  ]);

  const topDecisions: { interaction: MobileInteraction; decision: Decision }[] = [];
  const topRuntime = createHookRuntime();
  const TopLayer = loadComponent('../../../mobile-shared/components/session-interaction-layer.tsx', 'SessionInteractionLayer', topRuntime);
  const topView = mount(TopLayer, layerProps(interactionWith([], { kind: 'approval' }), topDecisions), topRuntime);
  tree = openFirstBanner(topView);
  press(footerButton(tree, '允许一次'), topView.runtime);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(topDecisions.map((item) => item.decision), [{ decision: 'allow-once' }]);
});
