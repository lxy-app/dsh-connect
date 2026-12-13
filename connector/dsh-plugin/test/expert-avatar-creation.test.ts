import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

/**
 * Node-only interaction coverage for the real creation manager and avatar picker.
 * The tiny React/host renderer below is not a browser or a DOM acceptance test.
 */

const FRAGMENT = Symbol('React.Fragment');
const CHANNEL = '/dsh-connect';
const SAVE_ENDPOINT = 'expert.creation.save';
const UPDATE_ENDPOINT = 'expert.creation.update';

type Translate = (key: string) => string;
interface AvatarItem {
  readonly assetId: string;
  readonly theme: string;
  readonly genderPresentation: 'male' | 'female';
  readonly revision: string;
  readonly dataUrl: string;
}

interface DefaultPreview {
  readonly revision: string;
  readonly text: string;
  readonly backgroundColor: string;
  readonly foregroundColor: string;
}

interface CreationDetail {
  readonly pluginJson: string;
  readonly agentMd: string;
  readonly revision: string;
  readonly avatar: {
    readonly status: 'ready';
    readonly avatar: {
      readonly source: 'builtin';
      readonly assetId: string;
      readonly revision: string;
      readonly dataUrl: string;
    };
  };
  readonly defaultAvatar: DefaultPreview;
}

interface RpcCall {
  readonly channel: string;
  readonly endpoint: string;
  readonly payload: unknown;
}

interface ManagerContext {
  readonly connection: {
    readonly rpc: {
      call(channel: string, endpoint: string, payload: unknown, signal: AbortSignal): Promise<unknown>;
    };
  };
}

interface ManagerProps {
  readonly ctx: ManagerContext;
  readonly t: Translate;
}

type ElementComponent = (props: Record<string, unknown>) => unknown;
type ElementType = string | symbol | ElementComponent;
type ElementProps = Record<string, unknown> & { children?: unknown };

interface TestElement {
  readonly type: ElementType;
  props: ElementProps;
  focus(): void;
  scrollIntoView(options?: unknown): void;
}

type ManagerComponent = (props: ManagerProps) => unknown;

function isElement(input: unknown): input is TestElement {
  return typeof input === 'object' && input !== null && 'type' in input && 'props' in input;
}

function nodes(input: unknown): TestElement[] {
  if (Array.isArray(input)) return input.flatMap(nodes);
  if (!isElement(input)) return [];
  return [input, ...nodes(input.props.children)];
}

function textContent(input: unknown): string {
  if (typeof input === 'string' || typeof input === 'number') return String(input);
  if (Array.isArray(input)) return input.map(textContent).join('');
  if (!isElement(input)) return '';
  return textContent(input.props.children);
}

class FakeDialog {
  props: ElementProps = {};
  open = false;
  showModalCalls = 0;
  closeCalls = 0;

  showModal(): void {
    this.showModalCalls += 1;
    this.open = true;
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.closeCalls += 1;
    const onClose = this.props.onClose;
    if (typeof onClose === 'function') (onClose as () => void)();
  }

  querySelector(selector: string): TestElement | null {
    const candidates = nodes(this.props.children);
    if (selector === '[data-avatar-selected="true"]') {
      return candidates.find((node) => node.props['data-avatar-selected'] === true) ?? null;
    }
    if (selector === '[data-avatar-choice]') {
      return candidates.find((node) => node.props['data-avatar-choice'] === true) ?? null;
    }
    throw new Error(`Unexpected dialog selector: ${selector}`);
  }
}

interface StateSlot {
  readonly kind: 'state';
  value: unknown;
}

interface RefSlot {
  readonly kind: 'ref';
  readonly value: { current: unknown };
}

interface EffectSlot {
  readonly kind: 'effect';
  readonly deps: readonly unknown[] | undefined;
  cleanup?: () => void;
}

type HookSlot = StateSlot | RefSlot | EffectSlot;

interface ComponentInstance {
  readonly type: ElementComponent;
  readonly hooks: HookSlot[];
  cursor: number;
  mounted: boolean;
}

interface PendingEffect {
  readonly instance: ComponentInstance;
  readonly index: number;
  readonly effect: () => unknown;
  readonly deps: readonly unknown[] | undefined;
}

interface FakeTimers {
  readonly setTimeout: (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => number;
  readonly clearTimeout: (id: number) => void;
  readonly setInterval: () => number;
  readonly clearInterval: () => void;
}

/** A dependency-aware hook renderer with component-local slots and native refs. */
function createReactRuntime(): {
  readonly react: Record<string, unknown>;
  readonly dialog: FakeDialog;
  readonly focused: TestElement[];
  readonly scrolled: { readonly node: TestElement; readonly options: unknown }[];
  readonly timers: FakeTimers;
  mount(component: ManagerComponent, props: ManagerProps): void;
  tree(): TestElement;
  runTimeouts(): void;
} {
  const instances = new Map<string, ComponentInstance>();
  const componentIds = new WeakMap<ElementComponent, number>();
  const focused: TestElement[] = [];
  const scrolled: { node: TestElement; options: unknown }[] = [];
  const dialog = new FakeDialog();
  const timeouts = new Map<number, { callback: (...args: unknown[]) => void; args: unknown[] }>();
  let nextComponentId = 0;
  let nextTimerId = 0;
  let currentInstance: ComponentInstance | undefined;
  let pendingEffects: PendingEffect[] = [];
  let mounted: ManagerComponent | undefined;
  let mountedProps: ManagerProps | undefined;
  let currentTree: TestElement | undefined;
  let running = false;
  let dirty = false;

  const cleanupInstance = (instance: ComponentInstance): void => {
    instance.mounted = false;
    for (const slot of instance.hooks) {
      if (slot?.kind === 'effect') slot.cleanup?.();
    }
  };

  const renderValue = (input: unknown, path: string, visited: Set<string>): unknown => {
    if (Array.isArray(input)) {
      return input.flatMap((child, index) => {
        const rendered = renderValue(child, `${path}.${index}`, visited);
        return Array.isArray(rendered) ? rendered : [rendered];
      }).filter((child) => child !== null && child !== undefined && typeof child !== 'boolean');
    }
    if (typeof input === 'string' || typeof input === 'number') return input;
    if (!isElement(input)) return null;
    if (input.type === FRAGMENT) return renderValue(input.props.children, `${path}.fragment`, visited);
    if (typeof input.type === 'function') {
      let componentId = componentIds.get(input.type);
      if (componentId === undefined) {
        componentId = ++nextComponentId;
        componentIds.set(input.type, componentId);
      }
      const key = `${path}.component-${componentId}.${String(input.props.key ?? '')}`;
      let instance = instances.get(key);
      if (!instance) {
        instance = { type: input.type, hooks: [], cursor: 0, mounted: true };
        instances.set(key, instance);
      }
      instance.mounted = true;
      instance.cursor = 0;
      visited.add(key);
      const previousInstance = currentInstance;
      currentInstance = instance;
      let output: unknown;
      try {
        output = input.type(input.props);
      } finally {
        currentInstance = previousInstance;
      }
      return renderValue(output, `${key}.return`, visited);
    }

    const children = renderValue(input.props.children, `${path}.children`, visited);
    input.props = { ...input.props, children: Array.isArray(children) ? children : [children] };
    const ref = input.props.ref;
    if (typeof ref === 'object' && ref !== null && 'current' in ref) {
      (ref as { current: unknown }).current = input.type === 'dialog' ? dialog : input;
    }
    if (input.type === 'dialog') dialog.props = input.props;
    return input;
  };

  const render = (): void => {
    if (running) {
      dirty = true;
      return;
    }
    assert.ok(mounted && mountedProps);
    running = true;
    try {
      do {
        dirty = false;
        const visited = new Set<string>();
        const scheduled: PendingEffect[] = [];
        pendingEffects = scheduled;
        const rendered = renderValue({ type: mounted, props: mountedProps }, '$root', visited);
        assert.ok(isElement(rendered));
        currentTree = rendered;
        for (const [key, instance] of instances) {
          if (!visited.has(key)) {
            cleanupInstance(instance);
            instances.delete(key);
          }
        }
        for (const pending of scheduled) {
          if (!pending.instance.mounted) continue;
          const previous = pending.instance.hooks[pending.index];
          if (previous?.kind === 'effect') previous.cleanup?.();
          const cleanup = pending.effect();
          const slot: EffectSlot = { kind: 'effect', deps: pending.deps };
          if (typeof cleanup === 'function') slot.cleanup = cleanup as () => void;
          pending.instance.hooks[pending.index] = slot;
        }
      } while (dirty);
    } finally {
      running = false;
      pendingEffects = [];
    }
  };

  const react = {
    Fragment: FRAGMENT,
    createElement(type: ElementType, raw: ElementProps | null, ...children: unknown[]): TestElement {
      const props: ElementProps = { ...(raw ?? {}), children };
      const element: TestElement = {
        type,
        props,
        focus() { focused.push(element); },
        scrollIntoView(options?: unknown) { scrolled.push({ node: element, options }); },
      };
      return element;
    },
    useState(initial: unknown): [unknown, (next: unknown) => void] {
      assert.ok(currentInstance);
      const instance = currentInstance;
      const index = instance.cursor++;
      let slot = instance.hooks[index];
      if (slot === undefined) {
        slot = { kind: 'state', value: initial };
        instance.hooks[index] = slot;
      }
      assert.equal(slot.kind, 'state');
      const state = slot;
      return [state.value, (next: unknown) => {
        if (!instance.mounted) return;
        const value = typeof next === 'function'
          ? (next as (previous: unknown) => unknown)(state.value)
          : next;
        if (Object.is(value, state.value)) return;
        state.value = value;
        render();
      }];
    },
    useRef(initial: unknown): { current: unknown } {
      assert.ok(currentInstance);
      const instance = currentInstance;
      const index = instance.cursor++;
      let slot = instance.hooks[index];
      if (slot === undefined) {
        slot = { kind: 'ref', value: { current: initial } };
        instance.hooks[index] = slot;
      }
      assert.equal(slot.kind, 'ref');
      return slot.value;
    },
    useEffect(effect: () => unknown, deps?: readonly unknown[]): void {
      assert.ok(currentInstance);
      const instance = currentInstance;
      const index = instance.cursor++;
      const previous = instance.hooks[index];
      const previousEffect = previous?.kind === 'effect' ? previous : undefined;
      const changed = previousEffect === undefined || deps === undefined || previousEffect.deps === undefined
        || deps.length !== previousEffect.deps.length
        || deps.some((value, position) => !Object.is(value, previousEffect.deps?.[position]));
      if (changed) pendingEffects.push({ instance, index, effect, deps });
    },
    useCallback(callback: unknown): unknown { return callback; },
  };

  const timers: FakeTimers = {
    setTimeout(callback, _delay = 0, ...args) {
      const id = ++nextTimerId;
      timeouts.set(id, { callback, args });
      return id;
    },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval() { return ++nextTimerId; },
    clearInterval() {},
  };

  return {
    react,
    dialog,
    focused,
    scrolled,
    timers,
    mount(component, props) {
      mounted = component;
      mountedProps = props;
      render();
    },
    tree() {
      assert.ok(currentTree);
      return currentTree;
    },
    runTimeouts() {
      const due = [...timeouts.values()];
      timeouts.clear();
      for (const timer of due) timer.callback(...timer.args);
    },
  };
}

interface ModuleDefinition {
  factory(require: (id: string) => unknown): { apply(ctx: unknown): void };
}

interface Sandbox {
  readonly window: {
    readonly __ModuleLoader__: { load(definition: ModuleDefinition): void };
  };
  __creationManager?: ManagerComponent;
}

/** Execute the real client factory and expose the manager at its existing sibling anchor. */
async function loadManager(runtime: ReturnType<typeof createReactRuntime>): Promise<{
  component: ManagerComponent;
  t: Translate;
}> {
  const client = await readFile(new URL('../../src/client.ts', import.meta.url), 'utf8');
  const anchor = '    function AssetInventoryPanel';
  assert.equal(client.split(anchor).length - 1, 1, 'the test-only manager anchor must be unique');
  const injected = client.replace(anchor,
    '    globalThis.__creationManager = ExpertCreationManager;\n\n    function AssetInventoryPanel');
  const source = ts.transpileModule(injected, {
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
  }).outputText.replace(/^export\s*\{\s*\};?\s*$/m, '');
  let definition: ModuleDefinition | undefined;
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const addEventListener = (type: string, listener: (event: unknown) => void): void => {
    const entries = listeners.get(type) ?? new Set<(event: unknown) => void>();
    entries.add(listener);
    listeners.set(type, entries);
  };
  const removeEventListener = (type: string, listener: (event: unknown) => void): void => {
    listeners.get(type)?.delete(listener);
  };
  const sandbox: Sandbox = {
    window: { __ModuleLoader__: { load(value) { definition = value; } } },
  };
  vm.runInNewContext(source, Object.assign(sandbox, {
    window: {
      __ModuleLoader__: sandbox.window.__ModuleLoader__,
      confirm: () => true,
      addEventListener,
      removeEventListener,
    },
    document: {
      createElement: () => ({ textContent: '', remove() {} }),
      head: { appendChild() {} },
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    AbortSignal,
    TextEncoder,
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000125' },
    console,
    setTimeout: runtime.timers.setTimeout,
    clearTimeout: runtime.timers.clearTimeout,
    setInterval: runtime.timers.setInterval,
    clearInterval: runtime.timers.clearInterval,
  }));
  assert.ok(definition);
  const clientModule = definition.factory((id) => {
    if (id === 'react') return runtime.react;
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return {};
    throw new Error(`Unexpected Client dependency: ${id}`);
  });
  const component = sandbox.__creationManager;
  assert.ok(component);

  const zh: Record<string, string> = {};
  let translate: Translate | undefined;
  clientModule.apply({
    effect(register: () => unknown) { register(); },
    inputTriggers: { registerSource: () => () => {} },
    locale: {
      register(_namespace: string, locale: string, dictionary: Record<string, string>) {
        if (locale === 'zh') Object.assign(zh, dictionary);
        return () => {};
      },
      bind() {
        translate = (key) => zh[key] ?? key;
        return translate;
      },
      subscribe: () => () => {},
    },
    slots: { inject() {} },
  });
  assert.ok(translate);
  assert.equal(translate('creationAvatarPending'), '头像待保存');
  return { component, t: translate };
}

const DEFAULT_PREVIEW: DefaultPreview = {
  revision: 'default-v1-test-revision',
  text: '测',
  backgroundColor: '#E3F2FD',
  foregroundColor: '#0D47A1',
};
const CURRENT_AVATAR: AvatarItem = {
  assetId: 'builtin-v1-engineering-male',
  theme: 'engineering',
  genderPresentation: 'male',
  revision: 'avatar-v1-engineering-male',
  dataUrl: 'data:image/png;base64,Y3VycmVudC1hdmF0YXItZGF0YS11cmw=',
};
const NEXT_AVATAR: AvatarItem = {
  assetId: 'builtin-v1-design-female',
  theme: 'design',
  genderPresentation: 'female',
  revision: 'avatar-v1-design-female',
  dataUrl: 'data:image/png;base64,bmV4dC1hdmF0YXItZGF0YS11cmw=',
};
const CATALOG = {
  catalogRevision: 'catalog-v1',
  items: [CURRENT_AVATAR, NEXT_AVATAR],
  unavailable: [],
} as const;
const NEW_PLUGIN_JSON = JSON.stringify({
  name: 'avatar-creation-test',
  displayName: '测试专家',
  description: '验证头像草稿',
  profession: '质量保障',
});
const NEW_AGENT_MD = '# 新专家角色\n只处理质量评审。';
const EXISTING_PLUGIN_JSON = JSON.stringify({
  name: 'existing-avatar-expert',
  displayName: '既有专家',
  description: '编辑已有专家',
  profession: '研究洞察',
});
const EXISTING_AGENT_MD = '# 既有角色\n角色正文必须保持不变。';
const EXISTING_DETAIL: CreationDetail = {
  pluginJson: EXISTING_PLUGIN_JSON,
  agentMd: EXISTING_AGENT_MD,
  revision: 'a'.repeat(64),
  avatar: {
    status: 'ready',
    avatar: {
      source: 'builtin',
      assetId: CURRENT_AVATAR.assetId,
      revision: CURRENT_AVATAR.revision,
      dataUrl: CURRENT_AVATAR.dataUrl,
    },
  },
  defaultAvatar: DEFAULT_PREVIEW,
};

async function settle(runtime: ReturnType<typeof createReactRuntime>): Promise<void> {
  for (let turn = 0; turn < 8; turn += 1) {
    runtime.runTimeouts();
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

interface HarnessOptions {
  readonly existing?: boolean;
  readonly saveConflict?: boolean;
}

interface Harness {
  readonly t: Translate;
  readonly calls: RpcCall[];
  readonly focused: TestElement[];
  all(): TestElement[];
  tree(): TestElement;
  settle(): Promise<void>;
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const runtime = createReactRuntime();
  const { component, t } = await loadManager(runtime);
  const calls: RpcCall[] = [];
  const ctx: ManagerContext = {
    connection: { rpc: { call: async (channel, endpoint, payload, _signal) => {
      calls.push({
        channel,
        endpoint,
        payload: JSON.parse(JSON.stringify(payload ?? null)) as unknown,
      });
      const success = (value: unknown): { ok: true; value: unknown } => ({ ok: true, value });
      if (endpoint === 'expert.creation.model') {
        return success({
          default: { provider: 'test', model: 'test-model' },
          options: [{ provider: 'test', model: 'test-model', providerName: '测试提供方', modelName: '测试模型', available: true }],
          unavailableProviders: [],
        });
      }
      if (endpoint === 'expert.creation.list') {
        return success({
          items: options.existing ? [{
            name: 'existing-avatar-expert', displayName: '既有专家', description: '编辑已有专家', profession: '研究洞察',
          }] : [],
          unavailable: [],
        });
      }
      if (endpoint === 'expert.avatar.default.get') return success(DEFAULT_PREVIEW);
      if (endpoint === 'expert.avatar.builtin.list') return success(CATALOG);
      if (endpoint === 'expert.creation.start') return success({ jobId: 'creation-job-125' });
      if (endpoint === 'expert.creation.status') {
        return success({ status: 'done', pluginJson: NEW_PLUGIN_JSON, agentMd: NEW_AGENT_MD });
      }
      if (endpoint === 'expert.creation.get') return success(EXISTING_DETAIL);
      if (endpoint === SAVE_ENDPOINT) {
        if (options.saveConflict) return { ok: false, error: { code: 'conflict', message: 'Expert changed since preview' } };
        return success({ name: 'avatar-creation-test' });
      }
      if (endpoint === UPDATE_ENDPOINT) return success({ revision: 'b'.repeat(64), avatarRevision: NEXT_AVATAR.revision });
      throw new Error(`Unexpected RPC: ${endpoint}`);
    } } },
  };
  runtime.mount(component, { ctx, t });
  await settle(runtime);
  return {
    t,
    calls,
    focused: runtime.focused,
    all: () => nodes(runtime.tree()),
    tree: runtime.tree,
    settle: () => settle(runtime),
  };
}

function callsFor(harness: Harness, endpoint: string): RpcCall[] {
  return harness.calls.filter((call) => call.endpoint === endpoint);
}

function assertNoPersistence(harness: Harness): void {
  assert.equal(callsFor(harness, SAVE_ENDPOINT).length, 0);
  assert.equal(callsFor(harness, UPDATE_ENDPOINT).length, 0);
  assert.ok(harness.calls.every((call) => call.channel === CHANNEL));
}

function buttonIn(root: unknown, label: string): TestElement {
  const matches = nodes(root).filter((node) => node.type === 'button' && textContent(node) === label);
  assert.equal(matches.length, 1, `expected one native button labeled ${label}`);
  return matches[0]!;
}

function button(harness: Harness, label: string): TestElement {
  return buttonIn(harness.tree(), label);
}

function activate(nativeButton: TestElement): void {
  assert.equal(nativeButton.type, 'button');
  assert.equal(nativeButton.props.type, 'button');
  assert.notEqual(nativeButton.props.disabled, true);
  const onClick = nativeButton.props.onClick;
  assert.equal(typeof onClick, 'function');
  (onClick as () => void)();
}

function change(field: TestElement, value: string): void {
  const onChange = field.props.onChange;
  assert.equal(typeof onChange, 'function');
  (onChange as (event: { target: { value: string } }) => void)({ target: { value } });
}

function field(harness: Harness, id: string): TestElement {
  const found = harness.all().find((node) => node.props.id === id);
  assert.ok(found, `missing field ${id}`);
  return found;
}

function avatarGroup(harness: Harness): TestElement {
  const found = harness.all().find((node) => node.props.role === 'group'
    && node.props['aria-label'] === harness.t('creationAvatarTitle'));
  assert.ok(found, 'missing expert avatar preview card');
  return found;
}

function mainPreview(harness: Harness): TestElement {
  const found = nodes(avatarGroup(harness)).find((node) => node.props.className === 'dsc-creation-avatar-image'
    || node.props.className === 'dsc-creation-avatar-image dsc-avatar-default');
  assert.ok(found, 'missing main avatar preview');
  return found;
}

function smallPreview(harness: Harness): TestElement {
  const found = nodes(avatarGroup(harness)).find((node) => node.props.className === 'dsc-creation-avatar-small-image'
    || node.props.className === 'dsc-creation-avatar-small-image dsc-avatar-default');
  assert.ok(found, 'missing small avatar preview');
  return found;
}

function avatarState(harness: Harness): string {
  const found = nodes(avatarGroup(harness)).find((node) => node.props.className === 'dsc-creation-avatar-state');
  assert.ok(found);
  return textContent(found);
}

function pickerDialog(harness: Harness): TestElement {
  const dialogs = harness.all().filter((node) => node.type === 'dialog');
  assert.equal(dialogs.length, 1);
  return dialogs[0]!;
}

function candidateLabel(harness: Harness, item: AvatarItem): string {
  return `${harness.t(`avatarTheme_${item.theme}`)} · ${harness.t(`avatarGender_${item.genderPresentation}`)}`;
}

function candidate(harness: Harness, item: AvatarItem): TestElement {
  const found = nodes(pickerDialog(harness)).find((node) => node.props['data-avatar-choice'] === true
    && node.props['aria-label'] === candidateLabel(harness, item));
  assert.ok(found, `missing candidate ${candidateLabel(harness, item)}`);
  return found;
}

async function generateDraft(harness: Harness): Promise<void> {
  change(field(harness, 'dsc-creation-description'), '创建一个用于头像交互测试的专家');
  activate(button(harness, harness.t('creationGenerate')));
  await harness.settle();
  assert.equal(field(harness, 'dsc-creation-json').props.value, NEW_PLUGIN_JSON);
  assert.equal(field(harness, 'dsc-creation-md').props.value, NEW_AGENT_MD);
  assert.equal(callsFor(harness, 'expert.creation.start').length, 1);
  assert.equal(callsFor(harness, 'expert.creation.status').length, 1);
}

async function editExisting(harness: Harness): Promise<void> {
  activate(button(harness, harness.t('creationEdit')));
  await harness.settle();
  assert.equal(field(harness, 'dsc-creation-json').props.value, EXISTING_PLUGIN_JSON);
  assert.equal(field(harness, 'dsc-creation-md').props.value, EXISTING_AGENT_MD);
}

async function openPicker(harness: Harness): Promise<void> {
  const triggers = harness.all().filter((node) => node.type === 'button'
    && [harness.t('creationAvatarChoose'), harness.t('creationAvatarChange')].includes(textContent(node)));
  assert.equal(triggers.length, 1);
  activate(triggers[0]!);
  await harness.settle();
  assert.ok(pickerDialog(harness));
}

async function applyPicker(harness: Harness): Promise<void> {
  activate(buttonIn(pickerDialog(harness), harness.t('avatarApply')));
  await harness.settle();
  assert.equal(harness.all().some((node) => node.type === 'dialog'), false);
}

async function cancelPicker(harness: Harness): Promise<void> {
  activate(buttonIn(pickerDialog(harness), harness.t('cancel')));
  await harness.settle();
  assert.equal(harness.all().some((node) => node.type === 'dialog'), false);
}

async function chooseAndApply(harness: Harness, item: AvatarItem): Promise<void> {
  activate(candidate(harness, item));
  const pickerPreview = nodes(pickerDialog(harness)).find((node) => node.props.className === 'dsc-avatar-preview-image');
  assert.ok(pickerPreview);
  assert.equal(pickerPreview.props.src, item.dataUrl);
  await applyPicker(harness);
}

function assertSaveCleanup(harness: Harness): void {
  assert.equal(harness.all().some((node) => node.props.id === 'dsc-creation-json'), false);
  assert.equal(harness.all().some((node) => node.props.role === 'group'
    && node.props['aria-label'] === harness.t('creationAvatarTitle')), false);
  assert.equal(field(harness, 'dsc-creation-description').props.value, '');
  assert.ok(harness.all().some((node) => node.props.role === 'status' && textContent(node) === harness.t('creationSaved')));
}

test('新生成草稿获得默认头像卡，不自动读取图库、生成图像或保存', async () => {
  const harness = await createHarness();
  await generateDraft(harness);

  assert.equal(mainPreview(harness).type, 'span');
  assert.equal(mainPreview(harness).props.role, 'img');
  assert.equal(textContent(mainPreview(harness)), DEFAULT_PREVIEW.text);
  assert.equal(textContent(smallPreview(harness)), DEFAULT_PREVIEW.text);
  const style = mainPreview(harness).props.style as Record<string, unknown>;
  assert.equal(style.backgroundColor, DEFAULT_PREVIEW.backgroundColor);
  assert.equal(style.color, DEFAULT_PREVIEW.foregroundColor);
  assert.equal(avatarState(harness), harness.t('creationAvatarCurrent'));
  assert.deepEqual(callsFor(harness, 'expert.avatar.default.get').map((call) => call.payload), [{
    name: 'avatar-creation-test', displayName: '测试专家',
  }]);
  assert.equal(callsFor(harness, 'expert.avatar.builtin.list').length, 0);
  assertNoPersistence(harness);
});

test('选用内置头像更新预览URL和头像待保存状态，最终确认前无保存RPC', async () => {
  const harness = await createHarness();
  await generateDraft(harness);
  await openPicker(harness);
  await chooseAndApply(harness, NEXT_AVATAR);

  assert.equal(mainPreview(harness).type, 'img');
  assert.equal(mainPreview(harness).props.src, NEXT_AVATAR.dataUrl);
  assert.equal(smallPreview(harness).props.src, NEXT_AVATAR.dataUrl);
  assert.equal(avatarState(harness), '头像待保存');
  assert.equal(harness.focused.at(-1)?.type, 'button');
  assert.equal(textContent(harness.focused.at(-1)), harness.t('creationAvatarChange'));
  assertNoPersistence(harness);
});

test('确认保存只发送builtin source assetId revision且成功后清理草稿', async () => {
  const harness = await createHarness();
  await generateDraft(harness);
  await openPicker(harness);
  await chooseAndApply(harness, NEXT_AVATAR);
  assertNoPersistence(harness);

  activate(button(harness, harness.t('creationSave')));
  await harness.settle();
  const saves = callsFor(harness, SAVE_ENDPOINT);
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0]!.payload, {
    pluginJson: NEW_PLUGIN_JSON,
    agentMd: NEW_AGENT_MD,
    avatar: { source: 'builtin', assetId: NEXT_AVATAR.assetId, revision: NEXT_AVATAR.revision },
  });
  assert.equal(JSON.stringify(saves[0]!.payload).includes('dataUrl'), false);
  assert.equal(JSON.stringify(saves[0]!.payload).includes(NEXT_AVATAR.dataUrl), false);
  assert.equal(callsFor(harness, UPDATE_ENDPOINT).length, 0);
  assertSaveCleanup(harness);
});

test('编辑载入当前builtin，取消选择器后文字更新不携带头像字段', async () => {
  const harness = await createHarness({ existing: true });
  await editExisting(harness);
  assert.equal(mainPreview(harness).props.src, CURRENT_AVATAR.dataUrl);
  assert.equal(avatarState(harness), harness.t('creationAvatarCurrent'));

  await openPicker(harness);
  assert.equal(candidate(harness, CURRENT_AVATAR).props['aria-pressed'], true);
  const pickerPreview = nodes(pickerDialog(harness)).find((node) => node.props.className === 'dsc-avatar-preview-image');
  assert.equal(pickerPreview?.props.src, CURRENT_AVATAR.dataUrl);
  await cancelPicker(harness);
  const revisedBody = `${EXISTING_AGENT_MD}\n仅修改文字。`;
  change(field(harness, 'dsc-creation-md'), revisedBody);
  activate(button(harness, harness.t('creationEditSave')));
  await harness.settle();

  const updates = callsFor(harness, UPDATE_ENDPOINT);
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0]!.payload, {
    name: 'existing-avatar-expert',
    expectedRevision: EXISTING_DETAIL.revision,
    pluginJson: EXISTING_PLUGIN_JSON,
    agentMd: revisedBody,
  });
  const payload = updates[0]!.payload as Record<string, unknown>;
  assert.equal('avatar' in payload, false);
  assert.equal('expectedAvatarRevision' in payload, false);
  assert.equal(callsFor(harness, SAVE_ENDPOINT).length, 0);
  assertSaveCleanup(harness);
});

test('只更换头像也可保存，update同时携带内容和头像revision且正文不变', async () => {
  const harness = await createHarness({ existing: true });
  await editExisting(harness);
  await openPicker(harness);
  await chooseAndApply(harness, NEXT_AVATAR);

  assert.equal(field(harness, 'dsc-creation-md').props.value, EXISTING_AGENT_MD);
  assert.equal(field(harness, 'dsc-creation-json').props.value, EXISTING_PLUGIN_JSON);
  assert.equal(avatarState(harness), harness.t('creationAvatarPending'));
  const save = button(harness, harness.t('creationEditSave'));
  assert.notEqual(save.props.disabled, true);
  activate(save);
  await harness.settle();

  const updates = callsFor(harness, UPDATE_ENDPOINT);
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0]!.payload, {
    name: 'existing-avatar-expert',
    expectedRevision: EXISTING_DETAIL.revision,
    pluginJson: EXISTING_PLUGIN_JSON,
    agentMd: EXISTING_AGENT_MD,
    avatar: { source: 'builtin', assetId: NEXT_AVATAR.assetId, revision: NEXT_AVATAR.revision },
    expectedAvatarRevision: CURRENT_AVATAR.revision,
  });
  assert.equal(JSON.stringify(updates[0]!.payload).includes('dataUrl'), false);
  assert.equal(callsFor(harness, SAVE_ENDPOINT).length, 0);
  assertSaveCleanup(harness);
});

test('选择器cancel不改变父层头像和文字草稿，并恢复触发按钮焦点', async () => {
  const harness = await createHarness();
  await generateDraft(harness);
  await openPicker(harness);
  await chooseAndApply(harness, CURRENT_AVATAR);
  const originalBody = field(harness, 'dsc-creation-md').props.value;

  await openPicker(harness);
  assert.equal(candidate(harness, CURRENT_AVATAR).props['aria-pressed'], true);
  activate(candidate(harness, NEXT_AVATAR));
  assert.equal(candidate(harness, NEXT_AVATAR).props['aria-pressed'], true);
  await cancelPicker(harness);

  assert.equal(mainPreview(harness).props.src, CURRENT_AVATAR.dataUrl);
  assert.equal(avatarState(harness), harness.t('creationAvatarPending'));
  assert.equal(field(harness, 'dsc-creation-md').props.value, originalBody);
  assert.equal(harness.focused.at(-1)?.type, 'button');
  assert.equal(textContent(harness.focused.at(-1)), harness.t('creationAvatarChange'));

  await openPicker(harness);
  assert.equal(candidate(harness, CURRENT_AVATAR).props['aria-pressed'], true);
  assert.equal(candidate(harness, NEXT_AVATAR).props['aria-pressed'], false);
  await cancelPicker(harness);
  assertNoPersistence(harness);
});

test('保存conflict保留文字和头像草稿且不自动重试', async () => {
  const harness = await createHarness({ saveConflict: true });
  await generateDraft(harness);
  await openPicker(harness);
  await chooseAndApply(harness, NEXT_AVATAR);
  const conflictBody = `${NEW_AGENT_MD}\n冲突后仍保留这段文字。`;
  change(field(harness, 'dsc-creation-md'), conflictBody);

  activate(button(harness, harness.t('creationSave')));
  await harness.settle();
  await harness.settle();

  assert.equal(callsFor(harness, SAVE_ENDPOINT).length, 1);
  assert.equal(callsFor(harness, UPDATE_ENDPOINT).length, 0);
  assert.equal(callsFor(harness, 'expert.creation.list').length, 1, 'failed save must not refresh as though it succeeded');
  assert.equal(field(harness, 'dsc-creation-json').props.value, NEW_PLUGIN_JSON);
  assert.equal(field(harness, 'dsc-creation-md').props.value, conflictBody);
  assert.equal(mainPreview(harness).props.src, NEXT_AVATAR.dataUrl);
  assert.equal(avatarState(harness), harness.t('creationAvatarPending'));
  assert.ok(harness.all().some((node) => node.props.role === 'alert'
    && textContent(node) === harness.t('creationSaveConflict')));
  assert.notEqual(button(harness, harness.t('creationSave')).props.disabled, true);
});

test('主预览图片失败回退默认文字，恢复默认清除builtin预览但仍不保存', async () => {
  const harness = await createHarness();
  await generateDraft(harness);
  await openPicker(harness);
  await chooseAndApply(harness, NEXT_AVATAR);
  const image = mainPreview(harness);
  assert.equal(image.type, 'img');
  const onError = image.props.onError;
  assert.equal(typeof onError, 'function');
  (onError as () => void)();

  assert.equal(mainPreview(harness).type, 'span');
  assert.equal(textContent(mainPreview(harness)), DEFAULT_PREVIEW.text);
  assert.equal(mainPreview(harness).props.role, 'img');
  assert.equal(avatarState(harness), harness.t('creationAvatarPending'));

  activate(button(harness, harness.t('avatarRestoreDefault')));
  assert.equal(mainPreview(harness).type, 'span');
  assert.equal(smallPreview(harness).type, 'span');
  assert.equal(textContent(mainPreview(harness)), DEFAULT_PREVIEW.text);
  assert.equal(textContent(smallPreview(harness)), DEFAULT_PREVIEW.text);
  assert.equal(harness.all().some((node) => node.type === 'img' && node.props.src === NEXT_AVATAR.dataUrl), false);
  assert.equal(avatarState(harness), harness.t('creationAvatarPending'));
  assertNoPersistence(harness);
});
