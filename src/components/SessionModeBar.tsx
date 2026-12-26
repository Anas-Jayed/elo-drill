import { Code2, GraduationCap, Infinity as InfinityIcon, Zap } from 'lucide-react';
import { motion } from 'motion/react';
import {
  useLiveActiveSeconds,
  type ActiveSecondsSubscriber,
} from '../hooks/useQuestionTelemetry';
import type { StudySessionMode } from '../types/quiz';
import { UI_TEXT, type Lang } from '../utils/i18n';

export interface ActiveSessionBarState {
  mode: StudySessionMode;
  targetCount: number;
  results: boolean[];
  /** Optional static fallback seconds (prefer live subscription props below). */
  liveSeconds?: number;
  parSeconds: number | null;
}

interface SessionModeBarProps {
  session: ActiveSessionBarState;
  subscribeActiveSeconds?: ActiveSecondsSubscriber;
  getActiveSeconds?: () => number;
  hasCodeQuestions: boolean;
  onSelectMode: (mode: StudySessionMode) => void;
  lang: Lang;
}

function CodeBlitzParBar({
  parSeconds,
  subscribeActiveSeconds,
  getActiveSeconds,
  fallbackSeconds,
  label,
}: {
  parSeconds: number;
  subscribeActiveSeconds?: ActiveSecondsSubscriber;
  getActiveSeconds?: () => number;
  fallbackSeconds: number;
  label: string;
}) {
  const liveSeconds = useLiveActiveSeconds(
    subscribeActiveSeconds,
    getActiveSeconds,
    fallbackSeconds
  );
  const parPct = Math.min(100, Math.round((liveSeconds / parSeconds) * 100));
  return (
    <div className="mt-2 flex items-center gap-2.5 px-1">
      <span className="font-mono text-[10px] text-[#64748B] tabular-nums">
        {label}
      </span>
      <div className="h-1 flex-1 overflow-hidden rounded-full bg-[#182130]">
        <div
          className={`h-full rounded-full transition-all duration-500 ${
            parPct >= 100 ? 'bg-[#F59E0B]' : 'bg-[#38BDF8]'
          }`}
          style={{ width: `${parPct}%` }}
        />
      </div>
    </div>
  );
}

export function SessionModeBar({
  session,
  subscribeActiveSeconds,
  getActiveSeconds,
  hasCodeQuestions,
  onSelectMode,
  lang,
}: SessionModeBarProps) {
  const t = UI_TEXT[lang];
  const modes: Array<{ id: StudySessionMode; label: string; icon: typeof Zap }> = [
    { id: 'free', label: t.sessionFree, icon: InfinityIcon },
    { id: 'sprint', label: t.sessionSprint, icon: Zap },
    { id: 'code_blitz', label: t.sessionCodeBlitz, icon: Code2 },
    { id: 'exam_sim', label: t.sessionExamSim, icon: GraduationCap },
  ];

  const isBounded = session.mode !== 'free';
  const showParBar =
    session.mode === 'code_blitz' && session.parSeconds !== null && session.parSeconds > 0;

  return (
    <div className="mx-auto mb-5 w-full max-w-3xl">
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[#1B2434] bg-[#0F1522]/85 px-3 py-2 backdrop-blur-xs">
        {/* Mode pills */}
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Study mode">
          {modes.map((m) => {
            const Icon = m.icon;
            const active = session.mode === m.id;
            const disabled = m.id === 'code_blitz' && !hasCodeQuestions;
            return (
              <button
                key={m.id}
                type="button"
                disabled={disabled}
                onClick={() => onSelectMode(m.id)}
                aria-pressed={active}
                className={`relative inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                  active
                    ? 'text-[#F8FAFC]'
                    : 'text-[#94A3B8] hover:bg-[#172033] hover:text-[#E2E8F0]'
                }`}
              >
                {active && (
                  <motion.span
                    layoutId="active-session-pill"
                    transition={{ type: 'spring', stiffness: 420, damping: 32 }}
                    className="absolute inset-0 rounded-lg border border-[#38BDF8]/40 bg-[#15243A]"
                  />
                )}
                <Icon className={`relative z-10 h-3.5 w-3.5 ${active ? 'text-[#38BDF8]' : ''}`} />
                <span className="relative z-10">{m.label}</span>
              </button>
            );
          })}
        </div>

        {/* Bounded session progress pips + optional Code Blitz Par bar */}
        {isBounded && (
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1" aria-label="Session progress">
              {Array.from({ length: session.targetCount }).map((_, i) => {
                const outcome = session.results[i];
                const isCurrent = i === session.results.length;
                let pipClass = 'bg-[#1E293B]';
                if (outcome === true) pipClass = 'bg-[#10B981]';
                else if (outcome === false) pipClass = 'bg-[#EF4444]';
                else if (isCurrent) pipClass = 'bg-[#38BDF8] ring-2 ring-[#38BDF8]/30';
                return (
                  <span
                    key={i}
                    className={`h-2 rounded-full transition-all duration-200 ${
                      session.targetCount > 12 ? 'w-1.5' : 'w-2.5'
                    } ${pipClass}`}
                  />
                );
              })}
            </div>
            <span className="font-mono text-[11px] font-semibold text-[#94A3B8] tabular-nums">
              {t.sessionProgress(
                Math.min(session.results.length + 1, session.targetCount),
                session.targetCount
              )}
            </span>
          </div>
        )}
      </div>

      {/* Subtle Par Time pacing bar in Code Blitz mode (leaf component isolates 1s ticks) */}
      {showParBar && session.parSeconds && (
        <CodeBlitzParBar
          parSeconds={session.parSeconds}
          subscribeActiveSeconds={subscribeActiveSeconds}
          getActiveSeconds={getActiveSeconds}
          fallbackSeconds={session.liveSeconds ?? 0}
          label={t.parTimeLabel(session.parSeconds)}
        />
      )}
    </div>
  );
}
