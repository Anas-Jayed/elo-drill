# ELO Drill Architecture

ELO Drill is a 100% client-side, static React + TypeScript application paired with optional Node CLI tools for authoring, validating, and benchmarking MCQ pools.

```mermaid
flowchart TD
  subgraph Static["Browser App (100% Local, Zero Network Required)"]
    UI["React UI (src/App.tsx + Lazy Panels)<br/>QuestionCard · CourseMapPanel · AnalyticsPanel · HistoryPanel · PoolManagerModal"]
    Prompts["Modular Prompt Builder<br/>src/prompts/*.txt (?raw fragments)"]
    Utils["Pure Utilities (src/utils/)<br/>poolLinter · poolQuality · examCountdown · confidenceMarking · shareCard · studyExports · glossary · communityUrl"]
    Engine["Adaptive & Storage Core (src/engine/)<br/>psychometrics (3PL-IRT EAP + GH quadrature) · fsrs (FSRS-6) · adaptiveEngine · behaviorTelemetry · backup (v2) · mistakeNotebook · flaggedQuestions · poolParser · questionRules"]
    LS[("Browser localStorage<br/>pools · progress · mistakes · flagged · examDates")]

    UI --> Utils
    UI --> Prompts
    UI --> Engine
    Engine <--> LS
  end

  subgraph CLI["Optional Node CLI & CI Gates (Never Bundled in dist/)"]
    Val["scripts/validate-pool.ts<br/>--strict / --pipeline / --fix"]
    Gen["scripts/generate-pool.ts + scripts/lib/openaiClient.ts"]
    Bench["scripts/benchmark.ts<br/>Offline CAT / MMI / sigmaB Simulation"]
    Dist["scripts/check-dist.mjs<br/>No neural leaks, stale terms, or source maps"]
  end

  Pools["public/community/*.json<br/>CC BY 4.0 Starter Packs"] --> Val
  Pools -. "Same-origin ?pool=<id>" .-> UI
```

---

## Directory Map

| Path | Responsibility |
|---|---|
| `src/engine/psychometrics.ts` | 41-node 3PL-IRT Bayesian EAP quadrature, `sigmaB` + outermost `sigmaShift` 3-point Gauss-Hermite marginalization, MI/KL/MMI selection, blueprint `/20` predictive PMF, ECE & Brier decomposition. |
| `src/engine/fsrs.ts` | 21-parameter FSRS-6 spaced-repetition scheduler (with preserved FSRS-5 legacy helpers). |
| `src/engine/adaptiveEngine.ts` | Unified session orchestrator (`selectNextQuestion`, `applyAnswerToProgress`, twin spacing & 12h feedback separation, frozen mock exam forms, mastery diagnostics). `eloEngine.ts` re-exports its public facade. |
| `src/engine/behaviorTelemetry.ts` | Expected-time heuristics, RTE Focus, van der Linden lognormal speed `τ`, Maris & van der Maas SRT, behavioral states (`slow_deliberate` vs. `struggling_engaged`). |
| `src/engine/poolParser.ts` & `questionRules.ts` | Forgiving LLM JSON recovery (`repairInvalidEscapes`) + canonical single-source-of-truth record validator shared by `backup.ts` and `poolLinter.ts`. |
| `src/engine/backup.ts`, `storage.ts`, `mistakeNotebook.ts`, `flaggedQuestions.ts` | Atomic v2 backup/restore with rollback & crash-marker protection, permanent mistake notebook (survives 500-entry history cap), local flagged-question exclusion. |
| `src/components/` | `TopEloBar`, `QuestionCard` (CBM + post-answer glossary + flag drawer), `SessionModeBar`, `SessionDebriefCard`, `ScratchpadDrawer`, and `React.lazy`-split `CourseMapPanel`, `AnalyticsPanel`, `HistoryPanel`, `PoolManagerModal`. |
| `src/prompts/` | Bilingual `?raw` prompt templates & modular fragments assembled by `promptBuilder.ts` and `batchPlan.ts`. |
| `src/utils/` | `examCountdown.ts`, `confidenceMarking.ts`, `communityUrl.ts`, `poolLinter.ts`, `poolQuality.ts`, `shareCard.ts`, `studyExports.ts`, `strengthSummary.ts`, `glossary.ts`, `tierLabel.ts`, `i18n.ts`. |
| `scripts/` | Node-only tooling: `validate-pool.ts`, `generate-pool.ts`, `lib/openaiClient.ts`, `benchmark.ts`, `check-dist.mjs`, `train-assistments.ts`, `eval-real-history.ts`. |
| `tests/` | 28 Node test suites including SHA-256-pinned backup fixtures (`tests/fixtures/*.json`) and the zero-network offline release gate (`tests/offlineGate.test.ts`). |

---

## Key Design Boundaries

- **Single source of truth for validation:** `src/engine/questionRules.ts` is shared between `backup.ts` and `poolLinter.ts` so imported records and exported backups can never drift.
- **Strict bundle hygiene:** Heavy panels are lazy-loaded via `React.lazy` + `LazyPanelErrorBoundary` (`src/App.tsx`); offline research modules (`neuralPredictor.ts`, `pretrainedWeights.ts`) and Node CLI scripts are verified absent from `dist/` on every CI build (`scripts/check-dist.mjs`).
- **Open-core & offline guarantee:** Every core practice, prediction, and export flow runs without touching the network (`tests/offlineGate.test.ts`).
