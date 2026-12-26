import { useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/use-app-theme';
import {
  contextWindowLabel,
  findCatalogModel,
  MODEL_CONTEXT_WINDOW_OPTIONS,
  modelBadgeText,
  modelLabel,
  modelRouteKey,
  sameModelSelection,
  selectionForRoute,
  selectionInCatalog,
  selectionKey,
} from '@shared/lib/session-model';
import type { SessionModelPending } from '@/features/session/session-model-provider';
import { useResponsiveLayout } from '@shared/hooks/use-responsive-layout';
import type { MobileModelSelection, MobileSessionModelCatalog } from '@shared/types/mobile';

type ModelSheetPage = 'catalog' | 'configuration' | 'effort' | 'context';

export function ModelSheet({
  visible,
  catalog,
  loading,
  refreshing,
  error,
  pending,
  canSelect,
  onClose,
  onRefresh,
  onSelect,
}: {
  visible: boolean;
  catalog: MobileSessionModelCatalog | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  pending: SessionModelPending | null;
  canSelect: boolean;
  onClose: () => void;
  onRefresh: (silent?: boolean) => Promise<void>;
  onSelect: (selection: MobileModelSelection) => void;
}) {
  const theme = useAppTheme();
  const insets = useSafeAreaInsets();
  const layout = useResponsiveLayout();
  const [page, setPage] = useState<ModelSheetPage>('catalog');
  const [contextDrafts, setContextDrafts] = useState<Record<string, number>>({});
  const migrationRequired = catalog?.projectionKind === 'migration-required';
  const newSessionDraft = catalog?.projectionKind === 'new-session';
  const effectiveUnavailable = catalog !== null && !selectionInCatalog(catalog, catalog.effective);
  const effectiveModel = catalog ? findCatalogModel(catalog, catalog.effective.provider, catalog.effective.model) : null;
  const routeKey = catalog ? modelRouteKey(catalog.effective) : '';
  const contextWindow = contextDrafts[routeKey] ?? 300_000;
  const effortName = catalog?.effective.reasoningEffort === undefined
    ? '自动'
    : effectiveModel?.reasoning?.efforts.find((effort) => effort.id === catalog.effective.reasoningEffort)?.name
      ?? catalog.effective.reasoningEffort;

  const canAttempt = (selection: MobileModelSelection): boolean => {
    if (!canSelect || migrationRequired) return false;
    if (pending?.status === 'submitting') return false;
    if (pending?.status === 'uncertain') return selectionKey(pending.selection) === selectionKey(selection);
    return true;
  };
  const attempt = (selection: MobileModelSelection | null): void => {
    if (selection && canAttempt(selection)) onSelect(selection);
  };
  const close = () => {
    setPage('catalog');
    onClose();
  };
  const goBack = () => setPage(page === 'configuration' ? 'catalog' : 'configuration');
  const title = page === 'catalog'
    ? '选择模型'
    : page === 'configuration'
      ? '模型配置'
      : page === 'effort' ? '思考强度' : '上下文窗口';

  const notices = (
    <>
      {pending ? (
        <View style={[styles.notice, { backgroundColor: pending.status === 'uncertain' ? theme.warningSoft : theme.accentSoft }]}>
          <Text style={[styles.noticeText, { color: pending.status === 'uncertain' ? theme.warning : theme.accent }]}>
            {pending.status === 'uncertain'
              ? '上次切换结果未确认。点击同一模型与强度可安全重试，其他选择已暂时锁定。'
              : `正在切换为 ${modelLabel(catalog, pending.selection)}…`}
          </Text>
        </View>
      ) : null}
      {migrationRequired ? (
        <View style={[styles.notice, { backgroundColor: theme.warningSoft }]}>
          <Text style={[styles.noticeText, { color: theme.warning }]}>当前模型信息来自缓存，可能已过期。请先在桌面打开会话并完成迁移。</Text>
        </View>
      ) : null}
      {!canSelect ? <Text style={[styles.readOnlyHint, { color: theme.textSecondary }]}>当前授权只允许查看模型，不能切换。</Text> : null}
      {effectiveUnavailable && catalog ? (
        <View style={[styles.notice, { backgroundColor: theme.dangerSoft }]}>
          <Text style={[styles.noticeText, { color: theme.danger }]}>当前选择 {modelLabel(catalog, catalog.effective)} 已不在可用目录中。发送前请重新选择可用模型。</Text>
        </View>
      ) : null}
      {error ? (
        <View style={[styles.errorRow, { borderColor: theme.danger }]}>
          <Text style={[styles.errorText, { color: theme.danger }]}>{error}</Text>
          <Pressable accessibilityRole="button" onPress={() => void onRefresh()}>
            <Text style={[styles.retry, { color: theme.accent }]}>重试</Text>
          </Pressable>
        </View>
      ) : null}
    </>
  );

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={close}>
      <View style={[styles.overlay, layout.isExpanded && styles.expandedOverlay]}>
        <Pressable accessibilityLabel="关闭模型选择" style={styles.backdrop} onPress={close} />
        <View style={[styles.sheet, layout.isExpanded && { width: '100%', maxWidth: layout.sheetMaxWidth, borderRadius: 24 }, { backgroundColor: theme.surface, paddingBottom: layout.isExpanded ? 12 : Math.max(insets.bottom, 12) }]}>
          <View style={[styles.handle, { backgroundColor: theme.border }]} />
          <View style={styles.heading}>
            {page !== 'catalog' ? (
              <Pressable accessibilityRole="button" accessibilityLabel={page === 'configuration' ? '返回模型列表' : '返回模型配置'} onPress={goBack} style={styles.headerButton}>
                <Text style={[styles.backIcon, { color: theme.textSecondary }]}>‹</Text>
              </Pressable>
            ) : null}
            <Text style={[styles.title, { color: theme.text }]}>{title}</Text>
            <View style={styles.headingSpacer} />
            {page === 'catalog' && refreshing ? <ActivityIndicator color={theme.accent} size="small" /> : null}
            {page === 'catalog' && catalog && effectiveModel ? (
              <Pressable accessibilityRole="button" accessibilityLabel="模型配置" onPress={() => setPage('configuration')} style={({ pressed }) => [styles.headerButton, pressed && styles.pressed]}>
                <Text style={[styles.settingsIcon, { color: theme.textSecondary }]}>⚙</Text>
              </Pressable>
            ) : null}
            <Pressable accessibilityRole="button" accessibilityLabel="关闭模型选择" onPress={close} style={({ pressed }) => [styles.headerButton, pressed && styles.pressed]}>
              <Text style={[styles.closeIcon, { color: theme.textSecondary }]}>×</Text>
            </Pressable>
          </View>

          {page === 'catalog' ? (
            <>
              {notices}
              {loading && !catalog ? (
                <View style={styles.centerState}><ActivityIndicator color={theme.accent} /><Text style={[styles.stateText, { color: theme.textSecondary }]}>正在加载模型目录…</Text></View>
              ) : null}
              {!loading && !catalog && !error ? (
                <View style={styles.centerState}><Text style={[styles.stateText, { color: theme.textSecondary }]}>模型目录暂时不可用。</Text></View>
              ) : null}
              {catalog ? (
                <ScrollView style={styles.catalog} contentContainerStyle={styles.catalogContent} nestedScrollEnabled>
                  {catalog.groups.map((group) => (
                    <View key={group.id} style={styles.group}>
                      {catalog.groups.length > 1 ? <Text style={[styles.groupTitle, { color: theme.textSecondary }]}>{group.name}</Text> : null}
                      {group.models.map((model) => {
                        const route = { provider: group.id, model: model.id };
                        const candidate = selectionForRoute(catalog, catalog.effective, route);
                        const selected = sameModelSelection(catalog.effective, candidate);
                        const routeBusy = pending?.selection.provider === group.id && pending.selection.model === model.id;
                        return (
                          <Pressable
                            key={model.id}
                            accessibilityRole="button"
                            accessibilityLabel={`选择 ${group.name} ${model.name}`}
                            accessibilityState={{ disabled: !candidate || !canAttempt(candidate), selected, busy: routeBusy }}
                            disabled={!candidate || !canAttempt(candidate)}
                            onPress={() => attempt(candidate)}
                            style={({ pressed }) => [styles.modelRow, { backgroundColor: pressed ? theme.surfaceMuted : 'transparent' }, (!candidate || !canAttempt(candidate)) && styles.disabled]}
                          >
                            <View style={[styles.providerMark, { backgroundColor: theme.surfaceMuted }]}>
                              <Text style={[styles.providerMarkText, { color: theme.text }]}>{group.name.slice(0, 1).toUpperCase()}</Text>
                            </View>
                            <Text numberOfLines={1} style={[styles.modelName, { color: theme.text }]}>{model.name}</Text>
                            {model.badge ? (
                              <View style={[styles.badge, { backgroundColor: theme.accentSoft }]}>
                                <Text numberOfLines={1} style={[styles.badgeText, { color: theme.success }]}>{modelBadgeText(model.badge.text)}</Text>
                              </View>
                            ) : null}
                            <View style={styles.modelTrailing}>
                              {routeBusy ? <ActivityIndicator color={theme.accent} size="small" /> : selected ? <Text style={[styles.selected, { color: theme.success }]}>✓</Text> : null}
                            </View>
                          </Pressable>
                        );
                      })}
                    </View>
                  ))}
                  {catalog.failures.map((failure) => (
                    <View key={failure.id} style={[styles.failure, { borderColor: theme.border }]}>
                      <Text style={[styles.failureTitle, { color: theme.warning }]}>{failure.name} 不可用</Text>
                      <Text style={[styles.failureMessage, { color: theme.textSecondary }]}>{failure.message}</Text>
                    </View>
                  ))}
                  {catalog.groups.every((group) => group.models.length === 0) && catalog.failures.length === 0 ? (
                    <View style={styles.centerState}><Text style={[styles.stateText, { color: theme.textSecondary }]}>暂无可用模型，请先在桌面 DSH 中配置提供方。</Text></View>
                  ) : null}
                </ScrollView>
              ) : null}
              <Text style={[styles.footerHint, { color: theme.textSecondary }]}>
                {newSessionDraft ? '仅对新会话生效，不修改桌面默认模型。' : '仅对当前会话生效，不修改桌面默认模型。'}
              </Text>
            </>
          ) : null}

          {page !== 'catalog' && (!catalog || !effectiveModel) ? (
            <View style={styles.centerState}><Text style={[styles.stateText, { color: theme.textSecondary }]}>当前模型已不在目录中，请返回重新选择。</Text></View>
          ) : null}

          {page === 'configuration' && catalog && effectiveModel ? (
            <>
              <Text style={[styles.currentModel, { color: theme.textSecondary }]}>当前模型：{modelLabel(catalog, catalog.effective)}</Text>
              <View style={[styles.settingsCard, { backgroundColor: theme.surfaceMuted }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="设置思考强度"
                  accessibilityState={{ disabled: !effectiveModel.reasoning || !canSelect }}
                  disabled={!effectiveModel.reasoning || !canSelect}
                  onPress={() => setPage('effort')}
                  style={({ pressed }) => [styles.settingRow, pressed && styles.pressed, (!effectiveModel.reasoning || !canSelect) && styles.disabled]}
                >
                  <Text style={[styles.settingLabel, { color: theme.text }]}>思考强度</Text>
                  <Text style={[styles.settingValue, { color: theme.textSecondary }]}>{effectiveModel.reasoning ? effortName : '不支持'}</Text>
                  <Text style={[styles.chevron, { color: theme.textSecondary }]}>›</Text>
                </Pressable>
                <View style={[styles.settingDivider, { backgroundColor: theme.border }]} />
                <Pressable accessibilityRole="button" accessibilityLabel="设置上下文窗口" onPress={() => setPage('context')} style={({ pressed }) => [styles.settingRow, pressed && styles.pressed]}>
                  <Text style={[styles.settingLabel, { color: theme.text }]}>上下文窗口</Text>
                  <Text style={[styles.settingValue, { color: theme.textSecondary }]}>{contextWindowLabel(contextWindow)}</Text>
                  <Text style={[styles.chevron, { color: theme.textSecondary }]}>›</Text>
                </Pressable>
              </View>
              <Text style={[styles.configHint, { color: theme.textSecondary }]}>思考强度会保存到当前会话。上下文窗口为界面草稿，实际请求仍使用桌面 DSH 的模型配置。</Text>
            </>
          ) : null}

          {page === 'effort' && catalog && effectiveModel ? (
            <ScrollView style={styles.options} contentContainerStyle={styles.optionsContent}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="思考强度自动"
                accessibilityState={{ selected: catalog.effective.reasoningEffort === undefined, disabled: !canAttempt({ provider: catalog.effective.provider, model: catalog.effective.model }) }}
                disabled={!canAttempt({ provider: catalog.effective.provider, model: catalog.effective.model })}
                onPress={() => {
                  attempt({ provider: catalog.effective.provider, model: catalog.effective.model });
                  setPage('configuration');
                }}
                style={({ pressed }) => [styles.optionRow, { backgroundColor: pressed ? theme.surfaceMuted : 'transparent' }]}
              >
                <View style={styles.optionCopy}><Text style={[styles.optionTitle, { color: theme.text }]}>自动</Text><Text style={[styles.optionDescription, { color: theme.textSecondary }]}>使用模型提供商的默认思考强度</Text></View>
                {catalog.effective.reasoningEffort === undefined ? <Text style={[styles.selected, { color: theme.success }]}>✓</Text> : null}
              </Pressable>
              {effectiveModel.reasoning?.efforts.map((effort) => {
                const selection = selectionForRoute(catalog, catalog.effective, catalog.effective, effort.id);
                const active = catalog.effective.reasoningEffort === effort.id;
                return (
                  <Pressable
                    key={effort.id}
                    accessibilityRole="button"
                    accessibilityLabel={`思考强度 ${effort.name}`}
                    accessibilityState={{ selected: active, disabled: !selection || !canAttempt(selection) }}
                    disabled={!selection || !canAttempt(selection)}
                    onPress={() => {
                      attempt(selection);
                      setPage('configuration');
                    }}
                    style={({ pressed }) => [styles.optionRow, { backgroundColor: pressed ? theme.surfaceMuted : 'transparent' }, (!selection || !canAttempt(selection)) && styles.disabled]}
                  >
                    <View style={styles.optionCopy}><Text style={[styles.optionTitle, { color: theme.text }]}>{effort.name}</Text>{effort.description ? <Text style={[styles.optionDescription, { color: theme.textSecondary }]}>{effort.description}</Text> : null}</View>
                    {active ? <Text style={[styles.selected, { color: theme.success }]}>✓</Text> : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          {page === 'context' && catalog && effectiveModel ? (
            <View>
              {MODEL_CONTEXT_WINDOW_OPTIONS.map((value) => (
                <Pressable
                  key={value}
                  accessibilityRole="button"
                  accessibilityLabel={`上下文窗口 ${contextWindowLabel(value)}`}
                  accessibilityState={{ selected: contextWindow === value }}
                  onPress={() => {
                    setContextDrafts((current) => ({ ...current, [routeKey]: value }));
                    setPage('configuration');
                  }}
                  style={({ pressed }) => [styles.optionRow, { backgroundColor: pressed ? theme.surfaceMuted : 'transparent' }]}
                >
                  <Text style={[styles.optionTitle, { color: theme.text }]}>{contextWindowLabel(value)}</Text>
                  {contextWindow === value ? <Text style={[styles.selected, { color: theme.success }]}>✓</Text> : null}
                </Pressable>
              ))}
              <Text style={[styles.configHint, { color: theme.textSecondary }]}>此选项仅用于展示配置效果，不会改写桌面模型或会话请求。</Text>
            </View>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.62)' },
  expandedOverlay: { justifyContent: 'center', alignItems: 'center', padding: 32 },
  backdrop: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  sheet: { maxHeight: '82%', minHeight: 260, borderTopLeftRadius: 28, borderTopRightRadius: 28, paddingHorizontal: 20, paddingTop: 10 },
  handle: { alignSelf: 'center', width: 42, height: 5, borderRadius: 3, marginBottom: 12 },
  heading: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 4, marginBottom: 8 },
  headingSpacer: { flex: 1 },
  headerButton: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 20, lineHeight: 28, fontWeight: '700' },
  backIcon: { fontSize: 34, lineHeight: 36, marginTop: -3 },
  closeIcon: { fontSize: 30, lineHeight: 32, fontWeight: '300' },
  settingsIcon: { fontSize: 23, lineHeight: 26 },
  notice: { borderRadius: 10, paddingHorizontal: 11, paddingVertical: 9, marginBottom: 10 },
  noticeText: { fontSize: Typography.secondary, lineHeight: 19 },
  readOnlyHint: { fontSize: Typography.caption, lineHeight: 18, marginBottom: 10 },
  errorRow: { borderWidth: 1, borderRadius: 10, padding: 10, marginBottom: 10, flexDirection: 'row', alignItems: 'center', gap: 10 },
  errorText: { flex: 1, fontSize: Typography.secondary, lineHeight: 19 },
  retry: { fontSize: Typography.body, lineHeight: 20, fontWeight: '700' },
  catalog: { flexGrow: 0, flexShrink: 1 },
  catalogContent: { paddingBottom: 8, gap: 8 },
  group: { gap: 2 },
  groupTitle: { fontSize: Typography.caption, lineHeight: 18, fontWeight: '600', paddingHorizontal: 4, marginVertical: 4 },
  modelRow: { minHeight: 58, borderRadius: 12, paddingHorizontal: 2, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', gap: 10 },
  providerMark: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  providerMarkText: { fontSize: Typography.control, lineHeight: 20, fontWeight: '700' },
  modelName: { flexShrink: 1, fontSize: 16, lineHeight: 22, fontWeight: '500' },
  modelTrailing: { marginLeft: 'auto', width: 24, alignItems: 'flex-end' },
  badge: { borderRadius: 5, paddingHorizontal: 6, paddingVertical: 2, maxWidth: 110 },
  badgeText: { fontSize: 11, lineHeight: 16, fontWeight: '600' },
  selected: { fontSize: 22, lineHeight: 26, fontWeight: '700' },
  failure: { borderWidth: 1, borderRadius: 10, padding: 10, gap: 3 },
  failureTitle: { fontSize: Typography.secondary, lineHeight: 19, fontWeight: '600' },
  failureMessage: { fontSize: Typography.caption, lineHeight: 17 },
  centerState: { minHeight: 120, alignItems: 'center', justifyContent: 'center', gap: 10, paddingHorizontal: 20 },
  stateText: { fontSize: Typography.body, lineHeight: 21, textAlign: 'center' },
  footerHint: { fontSize: Typography.caption, lineHeight: 18, textAlign: 'center', paddingHorizontal: 6, paddingTop: 10 },
  currentModel: { fontSize: Typography.body, lineHeight: 21, marginBottom: 20, paddingHorizontal: 8 },
  settingsCard: { borderRadius: 18, paddingHorizontal: 16, overflow: 'hidden' },
  settingRow: { minHeight: 64, flexDirection: 'row', alignItems: 'center', gap: 10 },
  settingLabel: { flex: 1, fontSize: 17, lineHeight: 24, fontWeight: '500' },
  settingValue: { fontSize: 16, lineHeight: 22 },
  settingDivider: { height: StyleSheet.hairlineWidth, marginLeft: 0 },
  chevron: { fontSize: 28, lineHeight: 30, marginTop: -2 },
  configHint: { fontSize: Typography.caption, lineHeight: 19, paddingHorizontal: 8, paddingTop: 16 },
  options: { flexGrow: 0 },
  optionsContent: { paddingBottom: 12 },
  optionRow: { minHeight: 58, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 10, flexDirection: 'row', alignItems: 'center', gap: 12 },
  optionCopy: { flex: 1, gap: 3 },
  optionTitle: { flex: 1, fontSize: 16, lineHeight: 22, fontWeight: '500' },
  optionDescription: { fontSize: Typography.caption, lineHeight: 18 },
  disabled: { opacity: 0.42 },
  pressed: { opacity: 0.65 },
});
