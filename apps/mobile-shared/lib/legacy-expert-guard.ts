import type { SessionExpert } from '../types/mobile';

/** Legacy Expert is read-only. Never treat missing/unknown projection as ordinary. */
export function legacyExpertPromptBlocker(projection: SessionExpert | null, loaded: boolean): string | null {
  if (!loaded || !projection || projection.status !== 'ready') {
    return '无法确认旧专家会话状态。当前会话只读，请刷新后再试；如需普通指令，请新建会话。';
  }
  if (projection.current || projection.pending || projection.pendingClear === true) {
    return '此会话含旧专家状态或待切换请求，移动端已停止旧专家发送。请勿作为普通指令发送；可新建普通会话。';
  }
  return null;
}
