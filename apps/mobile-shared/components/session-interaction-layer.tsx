import { useEffect, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { interactionFeedbackText, type InteractionFeedback } from '../lib/interaction-feedback';
import {
  fixedApprovalAnswer,
  interactionApprovalInvalid,
  interactionBrief,
  interactionCanSubmit,
  interactionHasFixedApproval,
  interactionQuestionIncomplete,
  interactionQuestionSelectionReady,
  interactionTimeLabel,
  prioritizedInteractions,
  supportedInteractionKind,
} from '../lib/session-interaction-presentation';
import type { MobileInteraction, MobileInteractionAnswer } from '../types/mobile';

type Colors = {
  background: string;
  surface: string;
  surfaceMuted: string;
  text: string;
  textSecondary: string;
  border: string;
  accent: string;
  accentSoft: string;
  onAccent: string;
  danger: string;
  warning: string;
};

type Decision = { decision?: 'allow-once' | 'reject'; answers?: MobileInteractionAnswer[] };

type Props = {
  sessionKey: string;
  interactions: readonly MobileInteraction[];
  feedback: Readonly<Record<string, InteractionFeedback>>;
  busyId: string | null;
  colors: Colors;
  bottomInset: number;
  keyboardInset?: number;
  keyboardBehavior?: 'height' | 'padding';
  expanded?: boolean;
  sheetMaxWidth?: number;
  onDecision: (interaction: MobileInteraction, decision: Decision) => Promise<void>;
};

type QuestionDraft = { selected: string[]; custom: string };
type InteractionDrafts = Record<string, Record<string, QuestionDraft>>;

/** A compact session entry; only the single sheet scrolls long details. */
export function SessionInteractionLayer({
  sessionKey,
  interactions,
  feedback,
  busyId,
  colors,
  bottomInset,
  keyboardInset = 0,
  keyboardBehavior,
  expanded = false,
  sheetMaxWidth = 640,
  onDecision,
}: Props) {
  const [now, setNow] = useState(Date.now());
  const [open, setOpen] = useState<{ sessionKey: string; id: string } | null>(null);
  const [drafts, setDrafts] = useState<{ sessionKey: string; items: InteractionDrafts }>({ sessionKey, items: {} });
  const [localError, setLocalError] = useState<{ sessionKey: string; id: string; message: string } | null>(null);
  const [submitting, setSubmitting] = useState<{ sessionKey: string; id: string } | null>(null);
  const submitLock = useRef<{ sessionKey: string; id: string } | null>(null);
  const lockedIds = useRef(new Set<string>());
  const activeKey = useRef(sessionKey);
  activeKey.current = sessionKey;

  useEffect(() => {
    setOpen(null);
    setDrafts({ sessionKey, items: {} });
    setLocalError(null);
    setSubmitting(null);
    submitLock.current = null;
    lockedIds.current.clear();
  }, [sessionKey]);
  useEffect(() => {
    if (interactions.length === 0) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [interactions.length]);

  const pending = prioritizedInteractions(interactions, feedback, busyId, now);
  const actionableCount = pending.filter((item) => interactionCanSubmit(item, undefined, busyId, now)
    && !lockedIds.current.has(item.interactionId)).length;
  const firstBusy = busyId !== null && pending[0]?.interactionId === busyId;
  const lastTerminal = interactions.find((item) => feedback[item.interactionId] !== undefined);
  const selected = open?.sessionKey === sessionKey
    ? interactions.find((item) => item.interactionId === open.id) : undefined;
  const selectedFeedback = selected ? feedback[selected.interactionId] : undefined;
  const selectedKind = selected ? supportedInteractionKind(selected.kind) : 'unsupported';
  const incompleteQuestion = selected ? interactionQuestionIncomplete(selected) : false;
  const hasFixedApproval = selected ? interactionHasFixedApproval(selected) : false;
  const approvalInvalid = selected ? interactionApprovalInvalid(selected) : false;
  const globalBusy = busyId !== null || submitting?.sessionKey === sessionKey || submitLock.current?.sessionKey === sessionKey;
  const selectionLocked = selected ? lockedIds.current.has(selected.interactionId) : false;
  const canSubmit = selected !== undefined && interactionCanSubmit(selected, selectedFeedback, busyId, now)
    && !globalBusy && !selectionLocked;
  const selectionError = selected && localError?.sessionKey === sessionKey && localError.id === selected.interactionId
    ? localError.message : undefined;
  const answerDrafts = drafts.sessionKey === sessionKey && selected ? drafts.items[selected.interactionId] : undefined;
  const selectionReady = selected !== undefined && interactionQuestionSelectionReady(selected,
    Object.fromEntries(Object.entries(answerDrafts ?? {}).map(([id, draft]) => [id, draft.selected])));
  const canSubmitAnswers = canSubmit && selectionReady;

  const updateAnswer = (interactionId: string, questionId: string, next: QuestionDraft): void => {
    setDrafts((current) => {
      const items = current.sessionKey === sessionKey ? current.items : {};
      return {
        sessionKey,
        items: {
          ...items,
          [interactionId]: { ...items[interactionId], [questionId]: next },
        },
      };
    });
  };

  const decide = async (interaction: MobileInteraction, decision: Decision): Promise<void> => {
    if (activeKey.current !== sessionKey || submitLock.current !== null || lockedIds.current.has(interaction.interactionId)
      || !interactionCanSubmit(interaction, feedback[interaction.interactionId], busyId, Date.now())) return;
    submitLock.current = { sessionKey, id: interaction.interactionId };
    lockedIds.current.add(interaction.interactionId);
    setSubmitting(submitLock.current);
    try {
      await onDecision(interaction, decision);
      // The Provider owns authoritative feedback; no optimistic success message.
    } catch {
      // A rejected/aborted call can already have reached the Server. Never send a new decision ID blindly.
      if (activeKey.current === sessionKey) {
        setLocalError({ sessionKey, id: interaction.interactionId, message: '结果待确认，请核对两端状态；不要重复提交。' });
      }
    } finally {
      if (submitLock.current?.sessionKey === sessionKey && submitLock.current.id === interaction.interactionId) {
        submitLock.current = null;
      }
      if (activeKey.current === sessionKey) setSubmitting(null);
    }
  };

  const submitAnswers = (): void => {
    if (!selected || selectedKind !== 'question' || !canSubmitAnswers) return;
    const answers: MobileInteractionAnswer[] = [];
    for (const question of selected.questions ?? []) {
      if (question.approval !== undefined) {
        const fixed = fixedApprovalAnswer(question, answerDrafts?.[question.id]?.selected);
        if (!fixed) return;
        answers.push(fixed);
      } else {
        const answer = answerDrafts?.[question.id];
        const custom = answer?.custom.trim();
        answers.push({
          id: question.id,
          selected: custom && !question.multiSelect ? [] : answer?.selected ?? [],
          ...(custom ? { custom } : {}),
        });
      }
    }
    void decide(selected, { answers });
  };

  const safeBottom = Number.isFinite(bottomInset) ? Math.max(12, bottomInset) : 12;
  const keyboardOffset = !keyboardBehavior && Number.isFinite(keyboardInset) ? Math.max(0, keyboardInset) : 0;

  return (
    <>
      {pending.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${actionableCount > 0 ? `${actionableCount} 项可处理` : '暂无法处理的请求'}，${interactionBrief(pending[0]!)}，查看详情`}
          onPress={() => setOpen({ sessionKey, id: pending[0]!.interactionId })}
          style={[styles.banner, { backgroundColor: colors.surface, borderColor: colors.accent }]}
        >
          <View style={styles.bannerCopy}>
            <Text style={[styles.bannerHeading, { color: colors.text }]} numberOfLines={1}>
              {firstBusy ? '正在提交' : actionableCount === 0 ? '暂无法处理的请求'
                : actionableCount === 1 && pending.length === 1
                  ? supportedInteractionKind(pending[0]!.kind) === 'approval' ? '工具审批'
                    : interactionHasFixedApproval(pending[0]!) ? '权限审批' : '需要回答'
                  : `待处理 ${actionableCount} 项`}
            </Text>
            <Text style={[styles.bannerDetail, { color: colors.textSecondary }]} numberOfLines={1}>
              {interactionTimeLabel(pending[0]!.expiresAt, now)} · {interactionBrief(pending[0]!)}
            </Text>
          </View>
          <Text style={[styles.bannerAction, { color: colors.accent }]}>{firstBusy ? '查看状态' : actionableCount > 0 ? '查看并处理' : '查看详情'} ›</Text>
        </Pressable>
      ) : lastTerminal ? (
        <View style={[styles.banner, { backgroundColor: colors.surfaceMuted, borderColor: colors.border }]}>
          <Text style={[styles.terminalText, { color: colors.textSecondary }]}>
            {interactionFeedbackText(feedback[lastTerminal.interactionId]!)}
          </Text>
        </View>
      ) : null}

      <Modal visible={selected !== undefined} transparent animationType="slide" onRequestClose={() => setOpen(null)}>
        <KeyboardAvoidingView
          behavior={keyboardBehavior}
          style={[styles.overlay, expanded && styles.expandedOverlay, { paddingBottom: keyboardOffset }]}
        >
          <Pressable accessibilityLabel="关闭处理弹层" style={styles.backdrop} onPress={() => setOpen(null)} />
          {selected ? (
            <View
              style={[
                styles.sheet,
                expanded && styles.expandedSheet,
                { backgroundColor: colors.surface, borderColor: colors.border,
                  paddingBottom: expanded ? 16 : safeBottom, maxWidth: expanded ? sheetMaxWidth : undefined },
              ]}
            >
              <View style={styles.header}>
                <View style={styles.headerCopy}>
                  <Text style={[styles.sheetHeading, { color: colors.text }]} numberOfLines={2}>
                    {selectedKind === 'approval' ? '工具审批'
                      : selectedKind === 'question' ? (hasFixedApproval ? '权限审批' : '需要回答') : '无法处理的请求'}
                  </Text>
                  <Text style={[styles.sheetStatus, { color: selectedFeedback || !canSubmit ? colors.warning : colors.textSecondary }]}
                    accessibilityLiveRegion={selectedFeedback || selectionError || incompleteQuestion || approvalInvalid || selectedKind === 'unsupported'
                      || Date.parse(selected.expiresAt) <= now ? 'polite' : 'none'}>
                    {selectedFeedback ? interactionFeedbackText(selectedFeedback)
                      : selectedKind === 'unsupported' ? '当前版本无法处理，请在桌面处理'
                      : incompleteQuestion ? '题目未同步，当前无法回答，请在桌面查看'
                        : approvalInvalid ? '审批选项异常，当前无法提交，请在桌面处理'
                          : selectionError ?? (globalBusy ? '正在提交，请勿重复操作…' : interactionTimeLabel(selected.expiresAt, now))}
                  </Text>
                </View>
                <Pressable accessibilityRole="button" accessibilityLabel="关闭处理弹层" onPress={() => setOpen(null)} style={styles.close}>
                  <Text style={[styles.closeText, { color: colors.textSecondary }]}>×</Text>
                </Pressable>
              </View>

              <ScrollView
                style={styles.body}
                contentContainerStyle={styles.bodyContent}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="on-drag"
                showsVerticalScrollIndicator
              >
                <Text style={[styles.requestTitle, { color: colors.text }]}>{selected.title || interactionBrief(selected)}</Text>
                <Text style={[styles.meta, { color: colors.textSecondary }]}>
                  {[selected.deviceName, selected.workspaceName].filter(Boolean).join(' · ') || '桌面 DSH'}
                </Text>
                {selected.reason ? <Text style={[styles.reason, { color: colors.textSecondary }]}>{selected.reason}</Text> : null}
                {selectedKind === 'question' ? (selected.questions ?? []).map((question, index) => {
                  const answer = answerDrafts?.[question.id] ?? { selected: [], custom: '' };
                  const labels = question.options ?? [];
                  return (
                    <View key={question.id} style={[styles.question, { borderColor: colors.border }]}>
                      {question.header && question.header !== selected.title ? (
                        <Text style={[styles.questionHeader, { color: colors.textSecondary }]}>{question.header}</Text>
                      ) : null}
                      <Text style={[styles.questionTitle, { color: colors.text }]}>{index + 1}. {question.question}</Text>
                      {question.detail ? <Text style={[styles.reason, { color: colors.textSecondary }]}>{question.detail}</Text> : null}
                      {labels.map((option) => {
                        const chosen = answer.selected.includes(option.label);
                        return (
                          <Pressable
                            key={option.label}
                            accessibilityRole={question.multiSelect ? 'checkbox' : 'radio'}
                            accessibilityState={{ checked: chosen, disabled: !canSubmit }}
                            accessibilityLabel={[question.question, option.label, option.description].filter(Boolean).join('，')}
                            disabled={!canSubmit}
                            onPress={() => updateAnswer(selected.interactionId, question.id, {
                              ...answer,
                              selected: question.multiSelect
                                ? chosen ? answer.selected.filter((value) => value !== option.label) : [...answer.selected, option.label]
                                : chosen ? [] : [option.label],
                            })}
                            style={[styles.option, { borderColor: chosen ? colors.accent : colors.border,
                              backgroundColor: chosen ? colors.accentSoft : colors.background }]}
                          >
                            <Text style={[styles.optionLabel, { color: colors.text }]}>{option.label}</Text>
                            {option.description ? <Text style={[styles.optionHelp, { color: colors.textSecondary }]}>{option.description}</Text> : null}
                          </Pressable>
                        );
                      })}
                      {question.approval === undefined ? (
                        <TextInput
                          accessibilityLabel={`自定义回答：${question.question}`}
                          editable={canSubmit}
                          multiline
                          scrollEnabled
                          maxLength={4_096}
                          placeholder="输入你的答案（可选）"
                          placeholderTextColor={colors.textSecondary}
                          value={answer.custom}
                          onChangeText={(custom) => updateAnswer(selected.interactionId, question.id, {
                            selected: custom.trim() && !question.multiSelect ? [] : answer.selected, custom,
                          })}
                          style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.background }]}
                        />
                      ) : null}
                    </View>
                  );
                }) : null}
                {incompleteQuestion ? (
                  <Text style={[styles.unsupported, { color: colors.warning }]}>题目未同步，当前无法回答；请在桌面查看。</Text>
                ) : null}
                {approvalInvalid ? (
                  <Text style={[styles.unsupported, { color: colors.warning }]}>审批选项异常，当前无法提交；请在桌面处理。</Text>
                ) : null}
                {selectedKind === 'unsupported' ? (
                  <Text style={[styles.unsupported, { color: colors.warning }]}>当前版本无法处理此类请求，请在桌面继续。</Text>
                ) : null}
              </ScrollView>

              <View style={[styles.footer, { borderColor: colors.border }]}>
                {pending.length > 1 || pending.length > 0 && !pending.some((item) => item.interactionId === selected.interactionId) ? (
                  <View style={styles.pageRow}>
                    <Text style={[styles.pageLabel, { color: colors.textSecondary }]}>
                      {pending.findIndex((item) => item.interactionId === selected.interactionId) < 0
                        ? `还有 ${pending.length} 项待处理`
                        : `${pending.findIndex((item) => item.interactionId === selected.interactionId) + 1} / ${pending.length}`}
                    </Text>
                    <Pressable accessibilityRole="button" accessibilityLabel="下一条待处理"
                      accessibilityState={{ disabled: globalBusy }}
                      disabled={globalBusy}
                      onPress={() => {
                      const index = pending.findIndex((item) => item.interactionId === selected.interactionId);
                      const next = pending[(index + 1) % pending.length];
                      if (next) setOpen({ sessionKey, id: next.interactionId });
                    }} style={styles.nextButton}>
                      <Text style={[styles.pageLabel, { color: colors.accent }]}>
                        {pending.some((item) => item.interactionId === selected.interactionId) ? '下一条 ›' : '处理下一项 ›'}
                      </Text>
                    </Pressable>
                  </View>
                ) : null}
                {selectedKind === 'approval' ? (
                  <View style={styles.actionRow}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ disabled: !canSubmit }}
                      disabled={!canSubmit}
                      onPress={() => void decide(selected, { decision: 'reject' })}
                      style={[styles.action, { borderColor: colors.danger, backgroundColor: colors.surface }]}
                    >
                      <Text style={[styles.actionText, { color: colors.danger }]}>拒绝</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ disabled: !canSubmit }}
                      disabled={!canSubmit}
                      onPress={() => void decide(selected, { decision: 'allow-once' })}
                      style={[styles.action, { borderColor: colors.accent, backgroundColor: colors.accent, opacity: canSubmit ? 1 : 0.5 }]}
                    >
                      <Text style={[styles.actionText, { color: colors.onAccent }]}>允许一次</Text>
                    </Pressable>
                  </View>
                ) : selectedKind === 'question' ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: !canSubmitAnswers }}
                    disabled={!canSubmitAnswers}
                    onPress={submitAnswers}
                    style={[styles.action, styles.fullAction, { borderColor: colors.accent, backgroundColor: colors.accent,
                      opacity: canSubmitAnswers ? 1 : 0.5 }]}
                  >
                    <Text style={[styles.actionText, { color: colors.onAccent }]}>{hasFixedApproval ? '提交决定' : '提交回答'}</Text>
                  </Pressable>
                ) : (
                  <Text style={[styles.unsupported, { color: colors.warning }]}>当前版本无法提交，请在桌面处理。</Text>
                )}
              </View>
            </View>
          ) : null}
        </KeyboardAvoidingView>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  banner: { marginHorizontal: 16, marginBottom: 8, borderWidth: 1, borderRadius: 16, minHeight: 72,
    paddingHorizontal: 14, paddingVertical: 10, flexDirection: 'row', alignItems: 'center', gap: 12 },
  bannerCopy: { flex: 1, minWidth: 0, gap: 4 },
  bannerHeading: { fontSize: 16, fontWeight: '700' },
  bannerDetail: { fontSize: 13 },
  bannerAction: { fontSize: 14, fontWeight: '700' },
  terminalText: { fontSize: 13, lineHeight: 20 },
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.5)' },
  expandedOverlay: { justifyContent: 'center', alignItems: 'center', paddingHorizontal: 24 },
  backdrop: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  sheet: { width: '100%', maxHeight: '85%', borderWidth: 1, borderTopLeftRadius: 24, borderTopRightRadius: 24,
    paddingTop: 14, overflow: 'hidden' },
  expandedSheet: { borderRadius: 24 },
  header: { paddingHorizontal: 18, paddingBottom: 12, flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  headerCopy: { flex: 1, gap: 4 },
  sheetHeading: { fontSize: 19, fontWeight: '700', lineHeight: 26 },
  sheetStatus: { fontSize: 14, lineHeight: 20 },
  close: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  closeText: { fontSize: 28, lineHeight: 32 },
  body: { flexShrink: 1, minHeight: 0 },
  bodyContent: { paddingHorizontal: 18, paddingBottom: 20, gap: 12 },
  requestTitle: { fontSize: 18, lineHeight: 26, fontWeight: '700' },
  meta: { fontSize: 13, lineHeight: 18 },
  reason: { fontSize: 15, lineHeight: 23 },
  question: { gap: 10, borderWidth: 1, borderRadius: 14, padding: 12 },
  questionHeader: { fontSize: 13, fontWeight: '600' },
  questionTitle: { fontSize: 16, fontWeight: '600', lineHeight: 23 },
  option: { minHeight: 48, padding: 12, borderWidth: 1, borderRadius: 12, justifyContent: 'center', gap: 3 },
  optionLabel: { fontSize: 15, lineHeight: 21 },
  optionHelp: { fontSize: 13, lineHeight: 19 },
  input: { borderWidth: 1, borderRadius: 12, minHeight: 56, maxHeight: 120, padding: 10,
    fontSize: 16, textAlignVertical: 'top' },
  unsupported: { fontSize: 13, lineHeight: 19 },
  footer: { paddingTop: 12, paddingHorizontal: 18, borderTopWidth: 1, gap: 10 },
  actionRow: { flexDirection: 'row', gap: 10 },
  action: { minHeight: 50, flex: 1, paddingHorizontal: 14, borderWidth: 1, borderRadius: 12,
    alignItems: 'center', justifyContent: 'center' },
  fullAction: { flex: 0 },
  actionText: { fontSize: 16, fontWeight: '700' },
  pageRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  pageLabel: { fontSize: 13, fontWeight: '600' },
  nextButton: { minHeight: 32, justifyContent: 'center', paddingHorizontal: 6 },
});
