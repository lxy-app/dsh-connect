import type { MobileTurnInfo } from '../types/mobile';

function isClosed(info: MobileTurnInfo): boolean {
  return info.endSeq !== undefined;
}

/**
 * Combines two observations of the same DSH turn. A closed observation
 * (`endSeq` known) never downgrades to an open one, and optional fields
 * missing on the preferred observation are filled from the other.
 */
export function combineTurnInfo(a: MobileTurnInfo, b: MobileTurnInfo): MobileTurnInfo {
  let primary = a;
  let secondary = b;
  const closedA = isClosed(a);
  const closedB = isClosed(b);
  if (!closedA && closedB) {
    primary = b;
    secondary = a;
  } else if (closedA === closedB) {
    const keyA = closedA ? (a.endSeq ?? 0) : (a.startSeq ?? -1);
    const keyB = closedB ? (b.endSeq ?? 0) : (b.startSeq ?? -1);
    if (keyB > keyA) {
      primary = b;
      secondary = a;
    }
  }
  return {
    turn: primary.turn,
    ...((primary.startSeq ?? secondary.startSeq) !== undefined ? { startSeq: primary.startSeq ?? secondary.startSeq } : {}),
    ...((primary.startTime ?? secondary.startTime) !== undefined ? { startTime: primary.startTime ?? secondary.startTime } : {}),
    ...((primary.endSeq ?? secondary.endSeq) !== undefined ? { endSeq: primary.endSeq ?? secondary.endSeq } : {}),
    ...((primary.endTime ?? secondary.endTime) !== undefined ? { endTime: primary.endTime ?? secondary.endTime } : {}),
    ...((primary.reason ?? secondary.reason) !== undefined ? { reason: primary.reason ?? secondary.reason } : {}),
    ...((primary.durationMs ?? secondary.durationMs) !== undefined ? { durationMs: primary.durationMs ?? secondary.durationMs } : {}),
    ...((primary.errorMessage ?? secondary.errorMessage) !== undefined ? { errorMessage: primary.errorMessage ?? secondary.errorMessage } : {}),
  };
}

/** Merges turn lifecycle facts by turn ordinal, returned in ascending turn order. */
export function mergeTurnInfoList(
  existing: readonly MobileTurnInfo[],
  incoming: readonly MobileTurnInfo[],
): MobileTurnInfo[] {
  const map = new Map<number, MobileTurnInfo>();
  for (const info of [...existing, ...incoming]) {
    if (!Number.isSafeInteger(info.turn) || info.turn <= 0) continue;
    const prev = map.get(info.turn);
    map.set(info.turn, prev ? combineTurnInfo(prev, info) : info);
  }
  return [...map.values()].sort((left, right) => left.turn - right.turn);
}

/** Auto-play only for normally completed turns (or legacy turns without explicit reason). */
export function turnReasonAllowsAutoPlay(reason: string | undefined): boolean {
  return reason === undefined || reason === 'completed';
}

/** DSH-aligned turn status header label (`TurnProcessNodeView` wording). */
export function turnHeaderLabel(
  group: { running: boolean; startedAt: number; endedAt: number; durationMs?: number; endReason?: string },
  elapsed: string,
): string {
  if (group.running) return `深度求索中 · ${elapsed}`;
  if (group.endReason === 'aborted' || group.endReason === 'interrupted') return '已停止';
  if (group.endReason === 'error') return '处理失败';
  if (group.durationMs !== undefined || group.endedAt > group.startedAt) return `已完成，用时 ${elapsed}`;
  return '已完成';
}

/** Secondary status line for token-limit endings or safe error summaries. */
export function turnStatusNotice(group: { endReason?: string; endErrorMessage?: string }): string | undefined {
  if (group.endReason === 'max-tokens') return '已达到输出 token 上限';
  if (group.endErrorMessage && group.endErrorMessage.trim()) return group.endErrorMessage;
  return undefined;
}
