import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { QuestionTelemetry } from '../types/quiz';

/**
 * src/hooks/useQuestionTelemetry.ts — per-question behavioral telemetry.
 *
 * Tracks focused active time, wall time, tab blurs, idle gaps, time to first
 * interaction, per-option hover dwell, hover switches, and selection changes
 * for the currently displayed question. All state lives in mutable refs and
 * live display seconds are published via a tiny external-store subscription so
 * the 500ms tick re-renders ONLY leaf timer displays, never `App` or
 * `QuestionCard`. The whole record resets cleanly whenever `instanceKey` changes.
 */

const IDLE_GAP_THRESHOLD_MS = 8_000;
const MAX_IDLE_MS = 600_000;
const MAX_ACTIVE_MS = 3_600_000;
const MAX_WALL_MS = 7_200_000;
const TICK_MS = 500;

export type ActiveSecondsSubscriber = (listener: () => void) => () => void;

export interface QuestionTelemetryHandle {
  /** Read the current focused-active seconds without subscribing the caller to re-renders. */
  getActiveSeconds: () => number;
  /** Subscribe a leaf display component (via `useLiveActiveSeconds`) to 1s display ticks. */
  subscribeActiveSeconds: ActiveSecondsSubscriber;
  onOptionHoverStart: (idx: number) => void;
  onOptionHoverEnd: (idx: number) => void;
  recordSelectionChange: () => void;
  /** Flush active hovers/segments and return a complete, NaN-free snapshot. */
  getSnapshot: () => QuestionTelemetry;
}

const NOOP_SUBSCRIBE: ActiveSecondsSubscriber = () => () => {};

/**
 * Subscribe a tiny leaf component to focused-active seconds without re-rendering
 * parent components (`App`, `QuestionCard`, `TopEloBar`). Falls back cleanly to
 * a static `fallbackSeconds` value for tests / SSR renders.
 */
export function useLiveActiveSeconds(
  subscribe?: ActiveSecondsSubscriber,
  getSnapshot?: () => number,
  fallbackSeconds = 0
): number {
  const safeSubscribe = subscribe ?? NOOP_SUBSCRIBE;
  const safeGetSnapshot = useCallback(
    () => (getSnapshot ? getSnapshot() : fallbackSeconds),
    [getSnapshot, fallbackSeconds]
  );
  return useSyncExternalStore(safeSubscribe, safeGetSnapshot, safeGetSnapshot);
}

interface TelemetryState {
  /** Accumulated focused-active ms (excluding the currently open segment). */
  activeMs: number;
  /** Timestamp when the current active segment began, or null when paused. */
  segmentStart: number | null;
  wallStart: number;
  tabBlurCount: number;
  lastBlurAt: number;
  idleMs: number;
  lastActivityAt: number;
  timeToFirstInteractionMs: number | null;
  hoverCount: number;
  hoverSwitches: number;
  uniqueHovered: Set<number>;
  optionHoverMs: [number, number, number, number];
  selectionChanges: number;
  lastHoveredIdx: number | null;
  hoverStartIdx: number | null;
  hoverStartAt: number;
}

function createState(): TelemetryState {
  const now = Date.now();
  return {
    activeMs: 0,
    segmentStart: null,
    wallStart: now,
    tabBlurCount: 0,
    lastBlurAt: 0,
    idleMs: 0,
    lastActivityAt: now,
    timeToFirstInteractionMs: null,
    hoverCount: 0,
    hoverSwitches: 0,
    uniqueHovered: new Set<number>(),
    optionHoverMs: [0, 0, 0, 0],
    selectionChanges: 0,
    lastHoveredIdx: null,
    hoverStartIdx: null,
    hoverStartAt: 0,
  };
}

function safeMs(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(value, max));
}

export function useQuestionTelemetry(
  instanceKey: string | null,
  isActive: boolean
): QuestionTelemetryHandle {
  const stateRef = useRef<TelemetryState>(createState());
  const isActiveRef = useRef<boolean>(isActive);
  const activeSecondsRef = useRef<number>(0);
  const listenersRef = useRef<Set<() => void>>(new Set());

  const publishActiveSeconds = useCallback((nextSeconds: number): void => {
    if (activeSecondsRef.current === nextSeconds) return;
    activeSecondsRef.current = nextSeconds;
    for (const listener of listenersRef.current) {
      listener();
    }
  }, []);

  const getActiveSeconds = useCallback((): number => activeSecondsRef.current, []);

  const subscribeActiveSeconds = useCallback<ActiveSecondsSubscriber>((listener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const isDocumentActive = useCallback(
    (): boolean =>
      isActiveRef.current &&
      typeof document !== 'undefined' &&
      !document.hidden,
    []
  );

  /** Start/pause the active-time segment based on isActive && !document.hidden. */
  const syncActiveSegment = useCallback((): void => {
    const s = stateRef.current;
    const now = Date.now();
    if (isDocumentActive()) {
      if (s.segmentStart === null) s.segmentStart = now;
    } else if (s.segmentStart !== null) {
      s.activeMs += Math.max(0, now - s.segmentStart);
      s.segmentStart = null;
    }
  }, [isDocumentActive]);

  /** Flush the dwell time of the currently open option hover. */
  const flushHover = useCallback((): void => {
    const s = stateRef.current;
    if (s.hoverStartIdx !== null) {
      const idx = s.hoverStartIdx;
      if (idx >= 0 && idx <= 3) {
        s.optionHoverMs[idx] += Math.max(0, Date.now() - s.hoverStartAt);
      }
      s.hoverStartIdx = null;
    }
  }, []);

  const markInteraction = useCallback((): void => {
    const s = stateRef.current;
    if (s.timeToFirstInteractionMs === null) {
      s.timeToFirstInteractionMs = Math.max(0, Date.now() - s.wallStart);
    }
  }, []);

  // Clean reset whenever the question instance changes.
  useEffect(() => {
    stateRef.current = createState();
    publishActiveSeconds(0);
    syncActiveSegment();
  }, [instanceKey, publishActiveSeconds, syncActiveSegment]);

  // Re-sync the active segment when the caller toggles isActive.
  useEffect(() => {
    isActiveRef.current = isActive;
    syncActiveSegment();
  }, [isActive, syncActiveSegment]);

  // Visibility / blur / idle listeners (mounted once per hook lifetime).
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const recordBlurOnce = (): void => {
      const now = Date.now();
      if (now - stateRef.current.lastBlurAt > 400) {
        stateRef.current.tabBlurCount += 1;
        stateRef.current.lastBlurAt = now;
      }
    };
    const onVisibilityChange = (): void => {
      if (document.hidden) recordBlurOnce();
      syncActiveSegment();
    };
    const onWindowBlur = (): void => {
      recordBlurOnce();
    };
    const onActivity = (): void => {
      const s = stateRef.current;
      const now = Date.now();
      const gap = now - s.lastActivityAt;
      if (
        !document.hidden &&
        gap > IDLE_GAP_THRESHOLD_MS &&
        gap > s.idleMs
      ) {
        s.idleMs = Math.min(gap, MAX_IDLE_MS);
      }
      s.lastActivityAt = now;
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('pointermove', onActivity, { passive: true });
    window.addEventListener('keydown', onActivity);
    window.addEventListener('click', onActivity, { passive: true });
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('pointermove', onActivity);
      window.removeEventListener('keydown', onActivity);
      window.removeEventListener('click', onActivity);
    };
  }, [syncActiveSegment]);

  // 500ms tick: refresh live display seconds + catch growing idle gaps.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const id = window.setInterval(() => {
      const s = stateRef.current;
      const now = Date.now();

      if (typeof document !== 'undefined' && !document.hidden) {
        const gap = now - s.lastActivityAt;
        if (gap > IDLE_GAP_THRESHOLD_MS && gap > s.idleMs) {
          s.idleMs = Math.min(gap, MAX_IDLE_MS);
        }
      }

      const openSegmentMs =
        s.segmentStart !== null ? Math.max(0, now - s.segmentStart) : 0;
      const secs = Math.floor((s.activeMs + openSegmentMs) / 1000);
      publishActiveSeconds(secs);
    }, TICK_MS);
    return () => window.clearInterval(id);
  }, [instanceKey, publishActiveSeconds]);

  const onOptionHoverStart = useCallback(
    (idx: number): void => {
      const s = stateRef.current;
      if (idx < 0 || idx > 3) return;
      markInteraction();
      flushHover();
      if (s.lastHoveredIdx !== null && s.lastHoveredIdx !== idx) {
        s.hoverSwitches += 1;
      }
      s.hoverCount += 1;
      s.uniqueHovered.add(idx);
      s.lastHoveredIdx = idx;
      s.hoverStartIdx = idx;
      s.hoverStartAt = Date.now();
    },
    [flushHover, markInteraction]
  );

  const onOptionHoverEnd = useCallback((idx: number): void => {
    const s = stateRef.current;
    if (s.hoverStartIdx === idx) {
      if (idx >= 0 && idx <= 3) {
        s.optionHoverMs[idx] += Math.max(0, Date.now() - s.hoverStartAt);
      }
      s.hoverStartIdx = null;
    }
  }, []);

  const recordSelectionChange = useCallback((): void => {
    markInteraction();
    stateRef.current.selectionChanges += 1;
  }, [markInteraction]);

  const getSnapshot = useCallback((): QuestionTelemetry => {
    const s = stateRef.current;
    flushHover();
    syncActiveSegment();

    const now = Date.now();
    // Flush any currently open active segment so activeTimeMs includes time up to Submit
    if (s.segmentStart !== null) {
      s.activeMs += Math.max(0, now - s.segmentStart);
      s.segmentStart = isDocumentActive() ? now : null;
    }
    const gap = now - s.lastActivityAt;
    let idleMs = s.idleMs;
    if (
      typeof document === 'undefined' ||
      !document.hidden
    ) {
      if (gap > IDLE_GAP_THRESHOLD_MS && gap > idleMs) {
        idleMs = Math.min(gap, MAX_IDLE_MS);
      }
    }

    const totalWall = safeMs(
      Math.max(now - s.wallStart, s.activeMs),
      MAX_WALL_MS
    );

    const isTouchDevice =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches;

    return {
      activeTimeMs: safeMs(s.activeMs, MAX_ACTIVE_MS),
      totalWallTimeMs: totalWall,
      timeToFirstInteractionMs:
        s.timeToFirstInteractionMs === null
          ? null
          : safeMs(s.timeToFirstInteractionMs, MAX_ACTIVE_MS),
      hoverCount: s.hoverCount,
      hoverSwitches: s.hoverSwitches,
      uniqueOptionsHovered: s.uniqueHovered.size,
      optionHoverMs: s.optionHoverMs.map((v) => safeMs(v, MAX_ACTIVE_MS)) as [
        number,
        number,
        number,
        number,
      ],
      selectionChanges: s.selectionChanges,
      tabBlurCount: s.tabBlurCount,
      idleMs: safeMs(idleMs, MAX_ACTIVE_MS),
      inputMode: isTouchDevice ? 'touch' : 'mouse',
    };
  }, [flushHover, syncActiveSegment]);

  return useMemo(
    () => ({
      getActiveSeconds,
      subscribeActiveSeconds,
      onOptionHoverStart,
      onOptionHoverEnd,
      recordSelectionChange,
      getSnapshot,
    }),
    [
      getActiveSeconds,
      subscribeActiveSeconds,
      onOptionHoverStart,
      onOptionHoverEnd,
      recordSelectionChange,
      getSnapshot,
    ]
  );
}