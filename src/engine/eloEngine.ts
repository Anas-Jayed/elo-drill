/**
 * eloEngine is now a facade over the Phase-1 neural-hybrid adaptive engine.
 *
 * All historical exports keep their exact signatures (plus optional new
 * parameters), so existing callers keep working seamlessly while gaining the
 * full Glicko-inspired RD + behavioral + online-neural power.
 *
 * `selectNextQuestionLegacy` and `applyAnswerToProgressLegacy` expose the old
 * plain-Elo behavior for fair A/B benchmarking.
 */
export {
  applyAnswerToProgress,
  applyAnswerToProgressLegacy,
  applySkipToProgress,
  computeChapterOverviews,
  computeExpectedScore,
  computeMasteryDiagnostics,
  conceptRetrievability,
  createDefaultConceptStats,
  createInitialProgress,
  ensureProgressShape,
  extractTopics,
  selectBoundedSessionQuestion,
  selectNextQuestion,
  selectNextQuestionLegacy,
  shuffleQuestionForRender,
  syncProgressWithPool,
} from './adaptiveEngine';
export type {
  ConceptDiagnostic,
  MasteryDiagnostics,
  TopicDiagnostic,
} from './adaptiveEngine';