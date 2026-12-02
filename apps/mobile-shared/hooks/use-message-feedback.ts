import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import {
  INITIAL_MESSAGE_FEEDBACK_STATE,
  MessageFeedbackController,
  type MessageFeedbackClient,
  type MessageFeedbackDraft,
} from '../lib/message-feedback';

type Options = {
  sessionKey: string;
  enabled: boolean;
  client: MessageFeedbackClient;
  createRequestId: () => string;
  describeError: (error: unknown) => string;
  notify: (title: string, message: string) => void;
};

/** Lazy, session-scoped list loading plus serialized, retry-safe mutations. */
export function useMessageFeedback(options: Options) {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const controller = useMemo(() => options.enabled
    ? new MessageFeedbackController(options.client, () => optionsRef.current.createRequestId())
    : null, [options.sessionKey, options.enabled, options.client]);
  const controllerRef = useRef<MessageFeedbackController | null>(null);
  controllerRef.current = controller;

  useEffect(() => {
    if (!controller) return;
    void controller.load();
    return () => controller.dispose();
  }, [controller]);

  const subscribe = useCallback((listener: () => void) => {
    if (!controller) return () => undefined;
    return controller.subscribe(listener);
  }, [controller]);
  const getSnapshot = useCallback(() => controller?.snapshot ?? INITIAL_MESSAGE_FEEDBACK_STATE, [controller]);
  const state = useSyncExternalStore(subscribe, getSnapshot);

  const submit = useCallback(async (draft: MessageFeedbackDraft): Promise<boolean> => {
    if (!controller) return false;
    const result = await controller.put(draft);
    if (controllerRef.current !== controller || (!result.ok && result.reason === 'busy')) return false;
    if (result.ok) {
      optionsRef.current.notify('评价已提交', draft.rating === 'positive' ? '已点赞这条回复。' : '已点踩这条回复。');
      return true;
    }
    if (result.error !== undefined) {
      const suffix = result.refreshed ? ' 已重新读取最新评价，可核对后重试。' : '';
      optionsRef.current.notify('评价提交失败', `${optionsRef.current.describeError(result.error)}${suffix}`);
    } else if (result.reason === 'unavailable' || result.reason === 'missing') {
      optionsRef.current.notify('评价暂不可用', '尚未读取到这条回复的最新评价，请关闭表单后重试。');
    }
    return false;
  }, [controller]);

  const remove = useCallback(async (messageId: string): Promise<boolean> => {
    if (!controller) return false;
    const result = await controller.delete(messageId);
    if (controllerRef.current !== controller || (!result.ok && result.reason === 'busy')) return false;
    if (result.ok) {
      optionsRef.current.notify('评价已撤销', '已恢复为未评价状态。');
      return true;
    }
    if (result.error !== undefined) {
      const suffix = result.refreshed ? ' 已重新读取最新评价，可核对后重试。' : '';
      optionsRef.current.notify('评价撤销失败', `${optionsRef.current.describeError(result.error)}${suffix}`);
    } else if (result.reason === 'unavailable' || result.reason === 'missing') {
      optionsRef.current.notify('评价暂不可用', '最新评价已变化，请重新读取后再操作。');
    }
    return false;
  }, [controller]);

  const refresh = useCallback(async (): Promise<boolean> => controller?.load() ?? false, [controller]);

  return { state, submit, remove, refresh };
}
