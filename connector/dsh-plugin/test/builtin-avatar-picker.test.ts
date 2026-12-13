import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const LIST_ENDPOINT = 'expert.avatar.builtin.list';
const FRAGMENT = Symbol('React.Fragment');
const THEMES = [
  'engineering',
  'product',
  'design',
  'data',
  'architecture',
  'quality',
  'research',
  'operations',
  'security',
  'writing',
  'support',
  'leadership',
] as const;
const GENDERS = ['male', 'female'] as const;
const DEFAULT_PREVIEW = {
  revision: 'default-v1-test-revision',
  text: '测',
  backgroundColor: '#E3F2FD',
  foregroundColor: '#0D47A1',
} as const;

type Gender = typeof GENDERS[number];
type Translate = (key: string) => string;
type Draft =
  | { readonly source: 'default'; readonly revision: string }
  | { readonly source: 'builtin'; readonly assetId: string; readonly revision: string };

interface AvatarItem {
  readonly assetId: string;
  readonly theme: string;
  readonly genderPresentation: Gender;
  readonly revision: string;
  readonly dataUrl: string;
}

interface AvatarCatalog {
  readonly catalogRevision: string;
  readonly items: readonly AvatarItem[];
  readonly unavailable: readonly string[];
}

interface RpcCall {
  readonly channel: string;
  readonly endpoint: string;
  readonly payload: unknown;
}

interface PickerContext {
  readonly connection: {
    readonly rpc: {
      call(channel: string, endpoint: string, payload: unknown, signal: AbortSignal): Promise<unknown>;
    };
  };
}

interface PickerProps {
  readonly ctx: PickerContext;
  readonly t: Translate;
  readonly displayName: string;
  readonly defaultPreview: typeof DEFAULT_PREVIEW;
  readonly initialDraft: Draft;
  readonly currentPreviewUrl?: string;
  readonly onApply: (draft: Draft) => void;
  readonly onCancel: () => void;
}

type ElementComponent = (props: Record<string, unknown>) => unknown;
type ElementType = string | symbol | ElementComponent;
type ElementProps = Record<string, unknown> & { children?: unknown };

interface TestElement {
  readonly type: ElementType;
  readonly props: ElementProps;
  focus(): void;
  scrollIntoView(options?: unknown): void;
}

type PickerComponent = (props: PickerProps) => TestElement;

function isElement(input: unknown): input is TestElement {
  return typeof input === 'object' && input !== null && 'type' in input && 'props' in input;
}

/** Expand fragments and the production Button wrapper into inspectable native nodes. */
function nodes(input: unknown): TestElement[] {
  if (Array.isArray(input)) return input.flatMap(nodes);
  if (!isElement(input)) return [];
  if (typeof input.type === 'function') return nodes(input.type(input.props));
  if (input.type === FRAGMENT) return nodes(input.props.children);
  return [input, ...nodes(input.props.children)];
}

function textContent(input: unknown): string {
  if (typeof input === 'string' || typeof input === 'number') return String(input);
  if (Array.isArray(input)) return input.map(textContent).join('');
  if (!isElement(input)) return '';
  if (typeof input.type === 'function') return textContent(input.type(input.props));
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

interface PendingEffect {
  readonly index: number;
  readonly effect: () => unknown;
  readonly deps: readonly unknown[] | undefined;
}

/** A tiny hook runtime with persistent state/ref slots and dependency-aware effects. */
function createReactRuntime(): {
  readonly react: Record<string, unknown>;
  readonly dialog: FakeDialog;
  readonly focused: TestElement[];
  readonly scrolled: { readonly node: TestElement; readonly options: unknown }[];
  mount(component: PickerComponent, props: PickerProps): void;
  tree(): TestElement;
} {
  const hooks: HookSlot[] = [];
  const focused: TestElement[] = [];
  const scrolled: { node: TestElement; options: unknown }[] = [];
  const dialog = new FakeDialog();
  let cursor = 0;
  let pendingEffects: PendingEffect[] = [];
  let mounted: PickerComponent | undefined;
  let mountedProps: PickerProps | undefined;
  let currentTree: TestElement | undefined;
  let rendering = false;
  let dirty = false;

  const render = (): void => {
    if (rendering) {
      dirty = true;
      return;
    }
    assert.ok(mounted && mountedProps);
    rendering = true;
    try {
      do {
        dirty = false;
        cursor = 0;
        const scheduled: PendingEffect[] = [];
        pendingEffects = scheduled;
        currentTree = mounted(mountedProps);
        pendingEffects = [];
        for (const pending of scheduled) {
          const previous = hooks[pending.index];
          if (previous?.kind === 'effect') previous.cleanup?.();
          const cleanup = pending.effect();
          const slot: EffectSlot = { kind: 'effect', deps: pending.deps };
          if (typeof cleanup === 'function') slot.cleanup = cleanup as () => void;
          hooks[pending.index] = slot;
        }
      } while (dirty);
    } finally {
      rendering = false;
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
      if (type === 'dialog') {
        dialog.props = props;
        const ref = raw?.ref;
        if (typeof ref === 'object' && ref !== null && 'current' in ref) {
          (ref as { current: unknown }).current = dialog;
        }
      }
      return element;
    },
    useState(initial: unknown): [unknown, (next: unknown) => void] {
      const index = cursor++;
      let slot = hooks[index];
      if (slot === undefined) {
        slot = { kind: 'state', value: initial };
        hooks[index] = slot;
      }
      assert.equal(slot.kind, 'state');
      const state = slot;
      return [state.value, (next: unknown) => {
        const value = typeof next === 'function'
          ? (next as (previous: unknown) => unknown)(state.value)
          : next;
        if (Object.is(value, state.value)) return;
        state.value = value;
        render();
      }];
    },
    useRef(initial: unknown): { current: unknown } {
      const index = cursor++;
      let slot = hooks[index];
      if (slot === undefined) {
        slot = { kind: 'ref', value: { current: initial } };
        hooks[index] = slot;
      }
      assert.equal(slot.kind, 'ref');
      return slot.value;
    },
    useEffect(effect: () => unknown, deps?: readonly unknown[]): void {
      const index = cursor++;
      const previous = hooks[index];
      const previousEffect = previous?.kind === 'effect' ? previous : undefined;
      const changed = previousEffect === undefined || deps === undefined || previousEffect.deps === undefined
        || deps.length !== previousEffect.deps.length
        || deps.some((value, position) => !Object.is(value, previousEffect.deps?.[position]));
      if (changed) pendingEffects.push({ index, effect, deps });
    },
    useCallback(callback: unknown): unknown { return callback; },
  };

  return {
    react,
    dialog,
    focused,
    scrolled,
    mount(component, props) {
      mounted = component;
      mountedProps = props;
      render();
    },
    tree() {
      assert.ok(currentTree);
      return currentTree;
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
  __avatarPicker?: PickerComponent;
}

/** Execute the real factory, exposing only the component at its existing anchor. */
async function loadPicker(react: Record<string, unknown>): Promise<{ component: PickerComponent; t: Translate }> {
  const client = await readFile(new URL('../../src/client.ts', import.meta.url), 'utf8');
  const anchor = 'function readCreationPresentation';
  assert.ok(client.includes(anchor), 'the test-only component anchor must exist');
  const injected = client.replace(anchor, 'globalThis.__avatarPicker = ExpertAvatarPicker;\n    function readCreationPresentation');
  const source = ts.transpileModule(injected, {
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
  }).outputText.replace(/^export\s*\{\s*\};?\s*$/m, '');
  let definition: ModuleDefinition | undefined;
  const sandbox: Sandbox = {
    window: { __ModuleLoader__: { load(value) { definition = value; } } },
  };
  vm.runInNewContext(source, Object.assign(sandbox, {
    document: {
      createElement: () => ({ textContent: '', remove() {} }),
      head: { appendChild() {} },
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    AbortSignal,
    console,
    setInterval: () => 1,
    clearInterval: () => {},
  }));
  assert.ok(definition);
  const clientModule = definition.factory((id) => {
    if (id === 'react') return react;
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return {};
    throw new Error(`Unexpected Client dependency: ${id}`);
  });
  const component = sandbox.__avatarPicker;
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
  return { component, t: translate };
}

function makeCatalog(): AvatarCatalog {
  return {
    catalogRevision: 'catalog-v1',
    items: THEMES.flatMap((theme, themeIndex) => GENDERS.map((genderPresentation, genderIndex) => {
      const assetId = `builtin-v1-${theme}-${genderPresentation}`;
      const revision = `avatar-v1-${themeIndex + 1}-${genderIndex + 1}`;
      const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const bytes = Buffer.concat([pngSignature, Buffer.from(`${assetId}@${revision}`)]);
      return {
        assetId,
        theme,
        genderPresentation,
        revision,
        dataUrl: `data:image/png;base64,${bytes.toString('base64')}`,
      };
    })),
    unavailable: [],
  };
}

async function flush(): Promise<void> {
  for (let turn = 0; turn < 4; turn += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

interface HarnessOptions {
  readonly catalog?: AvatarCatalog;
  readonly initialDraft?: Draft;
  readonly failList?: boolean;
}

interface Harness {
  readonly dialog: FakeDialog;
  readonly t: Translate;
  readonly calls: RpcCall[];
  readonly applied: Draft[];
  readonly cancelCount: number;
  readonly focused: TestElement[];
  readonly scrolled: { readonly node: TestElement; readonly options: unknown }[];
  all(): TestElement[];
  choices(): TestElement[];
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const runtime = createReactRuntime();
  const { component, t } = await loadPicker(runtime.react);
  const catalog = options.catalog ?? makeCatalog();
  const calls: RpcCall[] = [];
  const applied: Draft[] = [];
  let cancelCount = 0;
  const ctx: PickerContext = {
    connection: { rpc: { call: async (channel, endpoint, payload, _signal) => {
      calls.push({ channel, endpoint, payload });
      if (endpoint !== LIST_ENDPOINT) {
        return { ok: false, error: { code: 'unexpected_rpc', message: `Unexpected RPC: ${endpoint}` } };
      }
      if (options.failList) throw new Error('avatar package unavailable');
      return { ok: true, value: catalog };
    } } },
  };
  runtime.mount(component, {
    ctx,
    t,
    displayName: '测试专家',
    defaultPreview: DEFAULT_PREVIEW,
    initialDraft: options.initialDraft ?? { source: 'default', revision: DEFAULT_PREVIEW.revision },
    currentPreviewUrl: 'data:image/png;base64,current-avatar-must-not-leak-into-builtin-preview',
    onApply: (draft) => { applied.push(draft); },
    onCancel: () => { cancelCount += 1; },
  });
  await flush();
  return {
    dialog: runtime.dialog,
    t,
    calls,
    applied,
    get cancelCount() { return cancelCount; },
    focused: runtime.focused,
    scrolled: runtime.scrolled,
    all: () => nodes(runtime.tree()),
    choices: () => nodes(runtime.tree()).filter((node) => node.props['data-avatar-choice'] === true),
  };
}

function button(harness: Harness, label: string): TestElement {
  const matches = harness.all().filter((node) => node.type === 'button' && textContent(node) === label);
  assert.equal(matches.length, 1, `expected one native button labeled ${label}`);
  return matches[0]!;
}

function activate(nativeButton: TestElement): void {
  assert.equal(nativeButton.type, 'button');
  assert.equal(nativeButton.props.type, 'button');
  assert.notEqual(nativeButton.props.disabled, true);
  const onClick = nativeButton.props.onClick;
  assert.equal(typeof onClick, 'function');
  (onClick as () => void)();
}

function candidateLabel(harness: Harness, item: AvatarItem): string {
  return `${harness.t(`avatarTheme_${item.theme}`)} · ${harness.t(`avatarGender_${item.genderPresentation}`)}`;
}

function candidate(harness: Harness, item: AvatarItem): TestElement {
  const label = candidateLabel(harness, item);
  const found = harness.choices().find((node) => node.props['aria-label'] === label);
  assert.ok(found, `missing candidate ${label}`);
  return found;
}

function selectedChoices(harness: Harness): TestElement[] {
  return harness.choices().filter((node) => node.props['aria-pressed'] === true);
}

function preview(harness: Harness): TestElement {
  const found = harness.all().find((node) => node.props.className
    === 'dsc-avatar-preview-image' || node.props.className === 'dsc-avatar-preview-image dsc-avatar-default');
  assert.ok(found);
  return found;
}

function appliedDrafts(harness: Harness): Draft[] {
  // Spread into host-realm objects while preserving every enumerable key for exact assertions.
  return harness.applied.map((draft) => ({ ...draft }));
}

function assertOnlyListRpc(harness: Harness): void {
  assert.deepEqual(harness.calls.map((call) => [call.channel, call.endpoint]), [['/dsh-connect', LIST_ENDPOINT]]);
}

test('默认中文界面显示全部24个PNG候选，男女各12且AI/上传禁用', async () => {
  const catalog = makeCatalog();
  const harness = await createHarness({ catalog });
  assert.equal(harness.dialog.open, true);
  assert.equal(harness.dialog.showModalCalls, 1);
  assert.equal(harness.choices().length, 24);
  assert.ok(harness.all().some((node) => node.props.role === 'group'
    && node.props['aria-label'] === harness.t('avatarCandidates')));
  for (const item of catalog.items) {
    const choice = candidate(harness, item);
    assert.equal(choice.type, 'button');
    assert.equal(choice.props['aria-pressed'], false);
    const image = nodes(choice).find((node) => node.type === 'img');
    assert.ok(image);
    assert.equal(image.props.src, item.dataUrl);
    assert.ok(item.dataUrl.startsWith('data:image/png;base64,'));
  }
  const genderCount = (gender: Gender): number => harness.choices().filter((choice) => {
    const label = choice.props['aria-label'];
    return typeof label === 'string' && label.endsWith(` · ${harness.t(`avatarGender_${gender}`)}`);
  }).length;
  assert.equal(genderCount('male'), 12);
  assert.equal(genderCount('female'), 12);

  const builtin = button(harness, harness.t('avatarSourceBuiltin'));
  assert.equal(builtin.props['aria-pressed'], true);
  for (const key of ['avatarSourceAi', 'avatarSourceUpload']) {
    const source = button(harness, harness.t(key));
    assert.equal(source.props.disabled, true);
    assert.equal(source.props.title, harness.t('avatarSourceFuture'));
  }

  activate(button(harness, harness.t('avatarFilter_male')));
  assert.equal(harness.choices().length, 12);
  assert.equal(genderCount('male'), 12);
  assert.equal(genderCount('female'), 0);
  assert.equal(button(harness, harness.t('avatarFilter_male')).props['aria-pressed'], true);
  assert.equal(button(harness, harness.t('avatarFilter_all')).props['aria-pressed'], false);

  activate(button(harness, harness.t('avatarFilter_female')));
  assert.equal(harness.choices().length, 12);
  assert.equal(genderCount('male'), 0);
  assert.equal(genderCount('female'), 12);
  assertOnlyListRpc(harness);
});

test('单选更新预览和aria-pressed，筛选隐藏后仍保留原选择', async () => {
  const catalog = makeCatalog();
  const harness = await createHarness({ catalog });
  const item = catalog.items.find((value) => value.theme === 'engineering' && value.genderPresentation === 'male');
  assert.ok(item);
  activate(candidate(harness, item));
  assert.equal(candidate(harness, item).props['aria-pressed'], true);
  assert.equal(candidate(harness, item).props['data-avatar-selected'], true);
  assert.equal(selectedChoices(harness).length, 1);
  assert.equal(preview(harness).type, 'img');
  assert.equal(preview(harness).props.src, item.dataUrl);
  assert.equal(preview(harness).props.alt, '测试专家 的头像预览');

  activate(button(harness, harness.t('avatarFilter_female')));
  assert.equal(harness.choices().length, 12);
  assert.equal(harness.choices().some((node) => node.props['aria-label'] === candidateLabel(harness, item)), false);
  assert.equal(selectedChoices(harness).length, 0);
  assert.equal(preview(harness).props.src, item.dataUrl);
  assert.equal(button(harness, harness.t('avatarApply')).props.disabled, false);

  activate(button(harness, harness.t('avatarFilter_male')));
  assert.equal(candidate(harness, item).props['aria-pressed'], true);
  assert.equal(preview(harness).props.src, item.dataUrl);
  assert.equal(harness.applied.length, 0);
  assertOnlyListRpc(harness);
});

test('选用只提交精确的本地builtin草稿，不触发保存RPC', async () => {
  const catalog = makeCatalog();
  const harness = await createHarness({ catalog });
  const item = catalog.items.find((value) => value.theme === 'design' && value.genderPresentation === 'female');
  assert.ok(item);
  activate(candidate(harness, item));
  const apply = button(harness, harness.t('avatarApply'));
  activate(apply);
  assert.deepEqual(appliedDrafts(harness), [{
    source: 'builtin',
    assetId: item.assetId,
    revision: item.revision,
  }]);
  assert.equal(harness.cancelCount, 0);
  activate(apply);
  assert.equal(harness.applied.length, 1, 'the one-shot finish guard prevents duplicate application');
  assertOnlyListRpc(harness);
});

test('取消不产生onApply，恢复默认只返回default及默认revision', async () => {
  const catalog = makeCatalog();
  const cancelling = await createHarness({ catalog });
  activate(candidate(cancelling, catalog.items[0]!));
  activate(button(cancelling, cancelling.t('cancel')));
  assert.equal(cancelling.cancelCount, 1);
  assert.deepEqual(appliedDrafts(cancelling), []);
  assertOnlyListRpc(cancelling);

  const restoring = await createHarness({ catalog });
  activate(candidate(restoring, catalog.items[1]!));
  activate(button(restoring, restoring.t('avatarRestoreDefault')));
  assert.deepEqual(appliedDrafts(restoring), [{
    source: 'default',
    revision: DEFAULT_PREVIEW.revision,
  }]);
  assert.equal(restoring.cancelCount, 0);
  assertOnlyListRpc(restoring);
});

test('默认头像旧草稿统一归一为当前默认revision', async () => {
  const harness = await createHarness({
    catalog: makeCatalog(),
    initialDraft: { source: 'default', revision: 'default-v0-stale-revision' },
  });
  activate(button(harness, harness.t('avatarApply')));
  assert.deepEqual(appliedDrafts(harness), [{
    source: 'default',
    revision: DEFAULT_PREVIEW.revision,
  }]);
  assertOnlyListRpc(harness);
});

test('initialDraft按assetId和revision精确恢复，旧版本不会自动选中新版', async () => {
  const catalog = makeCatalog();
  const item = catalog.items.find((value) => value.theme === 'research' && value.genderPresentation === 'female');
  assert.ok(item);
  const exact = await createHarness({
    catalog,
    initialDraft: { source: 'builtin', assetId: item.assetId, revision: item.revision },
  });
  assert.deepEqual(selectedChoices(exact).map((node) => node.props['aria-label']), [candidateLabel(exact, item)]);
  assert.equal(preview(exact).type, 'img');
  assert.equal(preview(exact).props.src, item.dataUrl);
  assert.equal(button(exact, exact.t('avatarApply')).props.disabled, false);
  assert.equal(exact.focused.at(-1)?.props['data-avatar-selected'], true);

  const stale = await createHarness({
    catalog,
    initialDraft: { source: 'builtin', assetId: item.assetId, revision: 'avatar-v0-stale-revision' },
  });
  assert.deepEqual(selectedChoices(stale), []);
  assert.equal(candidate(stale, item).props['aria-pressed'], false);
  assert.equal(preview(stale).type, 'img');
  assert.equal(preview(stale).props.src, 'data:image/png;base64,current-avatar-must-not-leak-into-builtin-preview');
  assert.notEqual(preview(stale).props.src, item.dataUrl);
  assert.equal(button(stale, stale.t('avatarApply')).props.disabled, true);
  assert.deepEqual(appliedDrafts(stale), []);
  assertOnlyListRpc(exact);
  assertOnlyListRpc(stale);
});

test('unavailable仅禁用对应候选，整包失败显示中文错误且默认/取消仍可用', async () => {
  const complete = makeCatalog();
  const unavailableItem = complete.items[0]!;
  const catalog: AvatarCatalog = {
    ...complete,
    items: complete.items.slice(1),
    unavailable: [unavailableItem.assetId],
  };
  const partial = await createHarness({ catalog });
  assert.equal(partial.choices().length, 23);
  const unavailableLabel = `${candidateLabel(partial, unavailableItem)} · ${partial.t('avatarUnavailable')}`;
  const unavailable = partial.all().find((node) => node.type === 'button'
    && node.props['aria-label'] === unavailableLabel);
  assert.ok(unavailable);
  assert.equal(unavailable.props.disabled, true);
  assert.equal(unavailable.props.title, partial.t('avatarUnavailable'));
  const other = catalog.items[0]!;
  activate(candidate(partial, other));
  assert.equal(candidate(partial, other).props['aria-pressed'], true);
  assert.equal(preview(partial).props.src, other.dataUrl);
  assertOnlyListRpc(partial);

  const failedRestore = await createHarness({ failList: true });
  const alert = failedRestore.all().find((node) => node.props.role === 'alert');
  assert.ok(alert);
  assert.equal(textContent(alert), failedRestore.t('avatarLibraryUnavailable'));
  assert.equal(failedRestore.choices().length, 0);
  assert.equal(failedRestore.all().some((node) => node.props.role === 'group'
    && node.props['aria-label'] === failedRestore.t('avatarCandidates')), false);
  activate(button(failedRestore, failedRestore.t('avatarRestoreDefault')));
  assert.deepEqual(appliedDrafts(failedRestore), [{
    source: 'default',
    revision: DEFAULT_PREVIEW.revision,
  }]);
  assert.equal(failedRestore.cancelCount, 0);
  assertOnlyListRpc(failedRestore);

  const failedCancel = await createHarness({ failList: true });
  assert.equal(button(failedCancel, failedCancel.t('cancel')).props.disabled, undefined);
  failedCancel.dialog.close();
  assert.equal(failedCancel.cancelCount, 1);
  assert.deepEqual(appliedDrafts(failedCancel), []);
  assertOnlyListRpc(failedCancel);
});

test('任一图片onError后预览及对应候选均回退到默认文字头像', async () => {
  const catalog = makeCatalog();
  const harness = await createHarness({ catalog });
  const item = catalog.items[0]!;
  activate(candidate(harness, item));
  const choice = candidate(harness, item);
  const choiceImage = nodes(choice).find((node) => node.type === 'img'
    && node.props.className === 'dsc-avatar-choice-image');
  assert.ok(choiceImage);
  assert.equal(preview(harness).props.src, item.dataUrl);
  const onError = choiceImage.props.onError;
  assert.equal(typeof onError, 'function');
  (onError as () => void)();

  const fallback = preview(harness);
  assert.equal(fallback.type, 'span');
  assert.equal(fallback.props.role, 'img');
  assert.equal(fallback.props['aria-label'], '测试专家 的头像预览');
  assert.equal(textContent(fallback), DEFAULT_PREVIEW.text);
  const style = fallback.props.style as Record<string, unknown>;
  assert.equal(style.backgroundColor, DEFAULT_PREVIEW.backgroundColor);
  assert.equal(style.color, DEFAULT_PREVIEW.foregroundColor);
  const choiceFallback = nodes(candidate(harness, item)).find((node) => node.props.className
    === 'dsc-avatar-choice-image dsc-avatar-default');
  assert.ok(choiceFallback);
  assert.equal(choiceFallback.type, 'span');
  assert.equal(choiceFallback.props['aria-label'], harness.t('avatarDefault'));
  assert.equal(harness.all().some((node) => node.type === 'img' && node.props.src === item.dataUrl), false);
  assertOnlyListRpc(harness);
});

test('原生button焦点和中文aria-label支持激活，再次打开由父层draft恢复', async () => {
  const catalog = makeCatalog();
  const first = await createHarness({ catalog });
  const focused = first.focused.at(-1);
  assert.ok(focused);
  assert.equal(focused.type, 'button');
  assert.equal(focused.props.type, 'button');
  assert.equal(focused.props['aria-label'], '工程开发 · 男性');
  assert.equal(first.scrolled.at(-1)?.node, focused);
  assert.equal((first.scrolled.at(-1)?.options as { block?: unknown }).block, 'nearest');
  for (const node of first.all().filter((value) => value.type === 'button')) {
    assert.equal(node.props.type, 'button');
    if (node.props['data-avatar-choice'] === true) {
      assert.equal(typeof node.props['aria-label'], 'string');
      assert.ok(String(node.props['aria-label']).includes(' · '));
    }
  }

  // Native buttons synthesize click for Enter/Space; this invokes that click path without a DOM.
  activate(focused);
  assert.equal(candidate(first, catalog.items[0]!).props['aria-pressed'], true);
  activate(button(first, first.t('avatarApply')));
  const parentDraft = first.applied[0];
  assert.ok(parentDraft?.source === 'builtin');

  const reopened = await createHarness({ catalog, initialDraft: parentDraft });
  assert.deepEqual(appliedDrafts(reopened), []);
  assert.equal(reopened.cancelCount, 0);
  assert.equal(reopened.dialog.showModalCalls, 1);
  assert.deepEqual(selectedChoices(reopened).map((node) => node.props['aria-label']), [
    candidateLabel(reopened, catalog.items[0]!),
  ]);
  assert.equal(preview(reopened).props.src, catalog.items[0]!.dataUrl);
  assert.equal(reopened.focused.at(-1)?.props['data-avatar-selected'], true);
  assert.equal(reopened.focused.at(-1)?.props['aria-label'], '工程开发 · 男性');
  assert.equal((reopened.scrolled.at(-1)?.options as { block?: unknown }).block, 'nearest');
  assertOnlyListRpc(first);
  assertOnlyListRpc(reopened);
});
