# ELO Drill

**Zero backend, zero API key, zero accounts** — bring any course notes and drill with **41-node 3PL-IRT Bayesian EAP + FSRS-6 spaced repetition**, completely in your browser (`EN` / `FR`). Built during L2 Computer Science at the University of Strasbourg to study seriously without subscription paywalls or static PDF past papers.

[![Live Demo](https://img.shields.io/badge/Live%20Demo-jayed.is--a.dev%2Felo--drill-38BDF8.svg)](https://jayed.is-a.dev/elo-drill/)
[![Demo FR: C & Systèmes](https://img.shields.io/badge/D%C3%A9mo%20L2%20FR-Syst%C3%A8mes%20%26%20C-10B981.svg)](https://jayed.is-a.dev/elo-drill/?pool=unistra-l2-c-systemes-fr)
[![Status: v1.0.0-rc.1 Review](https://img.shields.io/badge/v1.0.0--rc.1-Open%20for%20Human%20Review-F59E0B.svg)](#to-be-reviewed--v10-human-review-checklist)
[![CI](https://github.com/Anas-Jayed/elo-drill/actions/workflows/ci.yml/badge.svg)](https://github.com/Anas-Jayed/elo-drill/actions/workflows/ci.yml)
[![Code License: MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](./LICENSE)
[![Decks License: CC BY 4.0](https://img.shields.io/badge/Starter%20Decks-CC%20BY%204.0-lightgrey.svg)](./public/community/LICENSE-DECKS.md)

<p align="center">
  <img src="./docs/demo.gif" alt="ELO Drill silent demo: starter packs, adaptive 3PL-IRT quiz with hypercorrection feedback, Course Map with FSRS-6 memory shields, and OpenRouter PKCE BYO-API" width="880" />
</p>

---

## Architecture at a Glance

Most study apps bundle a rate-limited AI behind a monthly subscription. Meanwhile, students already have access to ChatGPT, Claude, Gemini, or university-hosted models.

ELO Drill cleanly separates **authoring** from **adaptive practice**: generate or import a structured JSON deck once, then drill offline in milliseconds with zero server dependencies, zero accounts, and **zero runtime network requests** (enforced by our `NullCloudPort` offline CI gate and build-time `<meta>` CSP).

<p align="center">
  <img src="./docs/architecture.svg" alt="ELO Drill 4-layer static browser architecture: authoring inputs, parser/validator/security boundary, pure-TypeScript psychometric & memory core, and React 19 UI with crash-safe storage" width="920" />
</p>

---

## How the Adaptive Loop Works

Every answer flows through a deterministic, pure-TypeScript psychometric pipeline (`< 10 ms` per update in the browser) before persisting safely to `localStorage`:

<p align="center">
  <img src="./docs/adaptive-loop.svg" alt="ELO Drill adaptive runtime loop: load and reconcile state, select next item via 3PL-IRT and FSRS-6, measure telemetry, update EAP posterior and memory stability, persist safely, and feed derived dashboards" width="920" />
</p>

1. **Hydrate & Reconcile (`storage.ts`):** On startup, `pickProgress` compares the per-deck progress record against the global progress copy, recovering newer answers if a prior `QuotaExceededError` blocked the per-deck map write—while strictly preventing cross-deck leakage.
2. **Select Next Question (`adaptiveEngine.ts`):** Filters out locally flagged items, respects twin-spacing floors and 12-hour post-feedback cooldowns, balances FSRS-6 memory urgency against 3PL-IRT information gain (Posterior MI / KL / Chen 2025 MMI), and Fisher-Yates shuffles options plus `optionExplanations` on every render.
3. **Measure Behavior Without UI Jank (`useQuestionTelemetry.ts`, `behaviorTelemetry.ts`):** Tracks active time, hover switches, selection changes, and tab blurs inside ref-backed leaf subscribers (`useSyncExternalStore`) so the 1-second clock never re-renders the main quiz tree. Classifies submissions (`mastered_fluent`, `slow_deliberate`, `struggling_engaged`, `rushed_guess`, etc.) using outcome-independent validity weights.
4. **Update Posterior & Memory (`psychometrics.ts`, `fsrs.ts`):** Updates the 41-node 3PL-IRT Bayesian EAP posterior (with format-aware guessing floors `c = 0.25` single-select / `0.10` multi-select, idle-time diffusion, and `sigmaB` uncertainty marginalization) alongside 21-parameter FSRS-6 stability & retrievability (`schedulerVersion: 'fsrs-6'`).
5. **Persist & Project (`storage.ts`, `backup.ts`, `CourseMapPanel.tsx`):** Persists progress atomically (aborting deck switches on flush/pool quota errors before touching `activeDeckId`), feeds the permanent Mistake Notebook, and projects Today / +7d / Exam-day `/20` prediction intervals via 21-node Gaussian shift quadrature.

---

## Project Directory Tree

```text
elo-drill/
├── public/
│   └── community/                  # 4 CC BY 4.0 starter packs (286 Qs, 100% twins) + index.json
├── docs/                           # README visuals (demo.gif, architecture.svg, adaptive-loop.svg, evolution-timeline.svg)
├── src/
│   ├── App.tsx                     # Root orchestrator, state hydration, session modes, lazy panel splits
│   ├── types/quiz.ts               # Core TypeScript contracts (PoolQuestion, UserProgress, telemetry, sessions)
│   ├── engine/                     # Pure-TypeScript psychometric, memory, storage & privacy core
│   │   ├── psychometrics.ts        # 41-node 3PL-IRT EAP, KL/MI/MMI selection, 21-node Gaussian /20 PMF
│   │   ├── fsrs.ts                 # FSRS-6 21-parameter power-law spaced repetition & projections
│   │   ├── adaptiveEngine.ts       # Main selection, scoring, twin spacing, cooldowns & session logic
│   │   ├── behaviorTelemetry.ts    # RTE Focus, van der Linden speed τ, Signed Residual Time (SRT)
│   │   ├── calibrationBlock.ts     # Aggregate-only 10-Q calibration block builder (0 person rows)
│   │   ├── calibrationEstimator.ts # MAP Rest-Score EM item difficulty recovery & parametric bootstrap
│   │   ├── deckPack.ts             # DeckPack v1 (.deckpack.json) provenance, SPDX & shareable:false guards
│   │   ├── cloudPort.ts            # Open-core HTTP boundary + zero-network NullCloudPort default
│   │   ├── storage.ts              # localStorage persistence, pickProgress hydration & persistDeckSwitch
│   │   ├── backup.ts               # Atomic v2 backup/restore with rollback & interrupted-restore crash marker
│   │   ├── mistakeNotebook.ts      # Permanent compact mistake store (survives 500-entry history cap)
│   │   ├── flaggedQuestions.ts     # Local broken-question flag & exclusion store
│   │   ├── poolParser.ts           # Strict JSON / DeckPack v1 parser + category matcher
│   │   ├── questionRules.ts        # Shared canonical question predicate (linter & backup parity)
│   │   └── neuralPredictor.ts      # Offline-only ASSISTments research reference (CI-banned from dist/)
│   ├── components/                 # React 19 + Tailwind UI (lazy-split secondary panels)
│   │   ├── QuestionCard.tsx        # Quiz canvas, leaf LiveActiveClock, CBM, hints, post-submit glossary
│   │   ├── SessionModeBar.tsx      # Adaptive / Sprint 10 / Code Blitz (leaf par bar) / Mock /20 bar
│   │   ├── TopEloBar.tsx           # Topic Elo strip, J-X countdown badge, view tabs & lang toggle
│   │   ├── CourseMapPanel.tsx      # Exam countdown, /20 intervals, FSRS memory shields & 60s recaps
│   │   ├── PoolManagerModal.tsx    # Community packs, saved decks, modular prompt builder, backups
│   │   ├── ByoGeneratePanel.tsx    # Optional OpenRouter PKCE BYO-API generator (RAM-only key)
│   │   ├── CalibrationModal.tsx    # 2-step OFF-by-default calibration opt-in & exact payload preview
│   │   ├── AnalyticsPanel.tsx      # Calibration ECE/Brier, topic profiles & timing diagnostics
│   │   ├── HistoryPanel.tsx        # Answer history, permanent Mistake Notebook & exports
│   │   ├── SessionDebriefCard.tsx  # End-of-set debrief, shareable SVG/PNG /20 card & retry CTA
│   │   └── ScratchpadDrawer.tsx    # Inline paper-style scratchpad (shortcut B)
│   ├── hooks/
│   │   └── useQuestionTelemetry.ts # Ref-backed telemetry tracker + leaf active-seconds subscription
│   ├── prompts/                    # Zero inline prompt strings in TS (?raw EN/FR templates & modules)
│   │   ├── authoring-{en,fr}.txt   # Base EN/FR authoring prompts with structural difficulty rubric
│   │   ├── followup-{en,fr}.txt    # Multi-batch follow-up prompts
│   │   ├── modules/                # 7 optional toggles (past-paper, glossary, no-twins, fix-prompt, ...)
│   │   ├── batchPlan.ts            # Question count scaling & placeholder substitution
│   │   └── promptBuilder.ts        # Modular prompt composer + live token estimator
│   └── utils/                      # Pure UI/format/security helpers
│       ├── openRouterByo.ts        # OpenRouter PKCE OAuth, RAM-only key, spend ledger & Web Lock
│       ├── formatCodeText.tsx      # Safe inline code/flag token renderer (Safari <16.4 safe, no lookbehind)
│       ├── poolQuality.ts          # Length-bias, central-length cue & EN/FR IWF [INFO] analyzer
│       ├── poolLinter.ts           # Blocking + non-blocking import linter
│       ├── studyExports.ts         # Anki TSV, printable HTML/PDF cheat sheet & JSON exports
│       ├── shareCard.ts            # Shareable /20 SVG/PNG ability card generator
│       ├── redemption.ts           # Post-submit twin recovery callout (never claims mastery)
│       ├── confidenceMarking.ts    # Optional CBM / Hypercorrection callout helper
│       ├── examCountdown.ts        # Per-deck exam date persistence & J-X countdown math
│       ├── glossary.ts             # Post-answer abbreviation tooltip matcher
│       └── i18n.ts                 # Full EN/FR academic UI dictionary
├── scripts/                        # CLI tools, CI gates & offline research benchmarks
│   ├── validate-pool.ts            # --strict / --pipeline / --length-policy=strict / --fix pool validator
│   ├── generate-pool.ts            # Optional chunked CLI deck generator (--dry-run token estimator)
│   ├── check-dist.mjs              # Production bundle gate (CSP, 0 neural leaks, 0 lookbehinds, 0 sourcemaps)
│   ├── e2e-smoke.mjs               # Headless Chromium Playwright smoke test against built dist/
│   ├── benchmark.ts                # Offline 3PL-IRT / MMI / sigmaB CAT simulator
│   ├── sim-calibration-recovery.ts # 500-rep Monte Carlo verification of aggregate calibration recovery
│   └── train-assistments.ts        # Offline Stanford ASSISTments 2009 benchmark reference
└── tests/                          # 443 node:test unit, fixture, XSS-audit & offline-gate tests
```

---

## How the Project Evolved

ELO Drill grew iteratively through five concrete engineering phases, verified by deterministic tests, offline psychometric simulations, and multi-round code audits:

<p align="center">
  <img src="./docs/evolution-timeline.svg" alt="ELO Drill 5-phase evolution timeline from initial static quiz MVP to hardened v1.0 release" width="920" />
</p>

- **Phase 1 — Decoupled Static MVP:** Built the zero-backend React + Vite browser app, strict JSON schema, Fisher-Yates option shuffling, and initial modular prompt workflow.
- **Phase 2 — Scientific Psychometric Core:** Replaced simple Elo updates with a **41-node 3PL-IRT Bayesian EAP** engine, **FSRS-6** 21-parameter memory model, **RTE / lognormal `τ` / SRT** telemetry, concept-twin spacing rules, and offline CAT benchmarks.
- **Phase 3 — Crash-Safe Storage & Study Ergonomics:** Added atomic v2 backup/restore with rollback & interrupted-restore crash markers, permanent Mistake Notebook, Course Map (`J-X` countdown & memory shields), CBM Hypercorrection, Anki/cheat-sheet exports, and 4 validated CC BY 4.0 starter packs.
- **Phase 4 — Open-Core, Privacy & BYO-API:** Introduced **DeckPack v1** (`shareable: false` leak guards for private past papers), **OpenRouter PKCE** BYO-API (RAM-only key, spend ledger, Web Lock, `<meta>` CSP, XSS audit), zero-network `NullCloudPort`, and a 500-rep verified aggregate calibration estimator (`CalibrationBlockV1`).
- **Phase 5 — Pre-v1 Hardening & Audit:** Upgraded `/20` shift quadrature to **21 normalized Gaussian nodes**, persisted explicit `schedulerVersion: 'fsrs-6'`, added deterministic EN/FR Item-Writing Flaw (`IWF`) `[INFO]` advisories, eliminated the sole Safari `< 16.4` regex lookbehind (CI-enforced in `check-dist`), isolated the 1-second telemetry clock into leaf components, and hardened quota-safe hydration (`pickProgress`) + atomic deck switching (`persistDeckSwitch`).

---

## To Be Reviewed — v1.0 Human Review Checklist

> **Current status (`v1.0.0-rc.1`):** Automated checks pass (`443/443` unit/XSS/offline tests, `8/8` Playwright E2E smoke tests, `check-dist`, and strict community pool validation). We are now conducting a **manual human review** before locking final `v1.0.0`. Tick items off as each file and invariant is verified by hand.

### Track 1 — Data Safety, Storage & Crash Recovery *(Highest Priority)*
- [ ] [`src/engine/storage.ts`](./src/engine/storage.ts) — Verify `pickProgress` newest-wins hydration (no cross-deck bleed) and `persistDeckSwitch` abort-on-quota ordering.
- [ ] [`src/engine/backup.ts`](./src/engine/backup.ts) — Verify v2 atomic backup/restore, exact raw rollback on quota failure, and interrupted-restore crash marker.
- [ ] [`src/engine/mistakeNotebook.ts`](./src/engine/mistakeNotebook.ts) — Verify permanent mistake retention beyond the 500-entry `answerHistory` cap and per-pool vs. global reset semantics.
- [ ] [`tests/backup.test.ts`](./tests/backup.test.ts) & [`tests/storageHydration.test.ts`](./tests/storageHydration.test.ts) — Confirm edge cases match real browser failure modes.

### Track 2 — Privacy, Security & Open-Core Boundaries
- [ ] [`src/engine/deckPack.ts`](./src/engine/deckPack.ts) — Verify `shareable: false` leak guards across merges, exports, links, and calibration for private past papers.
- [ ] [`src/utils/openRouterByo.ts`](./src/utils/openRouterByo.ts) — Verify PKCE RAM-only API key lifetime, uncapped-key alert, spend ledger, Web Lock, and zero background requests.
- [ ] [`src/engine/cloudPort.ts`](./src/engine/cloudPort.ts) & [`src/engine/calibrationBlock.ts`](./src/engine/calibrationBlock.ts) — Verify `NullCloudPort` zero-network default and aggregate-only `CalibrationBlockV1` payload (no person IDs).
- [ ] [`scripts/check-dist.mjs`](./scripts/check-dist.mjs), [`tests/xssAudit.test.ts`](./tests/xssAudit.test.ts), [`tests/offlineGate.test.ts`](./tests/offlineGate.test.ts) — Verify `<meta>` CSP, zero HTML injection sinks, zero neural leaks, and zero JS regex lookbehinds.

### Track 3 — Psychometrics, FSRS-6 & Adaptive Selection
- [ ] [`src/engine/psychometrics.ts`](./src/engine/psychometrics.ts) — Spot-check 41-node 3PL-IRT Bayes update, `c = 0.25 / 0.10`, `sigmaB`, and 21-node Gaussian shift `/20` PMF convolution on paper.
- [ ] [`src/engine/fsrs.ts`](./src/engine/fsrs.ts) — Verify FSRS-6 power-law retrievability (`w20`), `schedulerVersion: 'fsrs-6'`, and multi-day exam projections.
- [ ] [`src/engine/adaptiveEngine.ts`](./src/engine/adaptiveEngine.ts) & [`src/engine/behaviorTelemetry.ts`](./src/engine/behaviorTelemetry.ts) — Verify twin spacing, 12-hour post-feedback evidence freeze, and outcome-independent telemetry weights.
- [ ] [`src/engine/calibrationEstimator.ts`](./src/engine/calibrationEstimator.ts) — Review offline MAP Rest-Score EM recovery logic (`scripts/sim-calibration-recovery.ts`).

### Track 4 — Authoring Prompts, Validation & Live UI Break-Testing
- [ ] [`src/prompts/authoring-en.txt`](./src/prompts/authoring-en.txt), [`src/prompts/authoring-fr.txt`](./src/prompts/authoring-fr.txt), [`src/prompts/promptBuilder.ts`](./src/prompts/promptBuilder.ts) — Verify EN/FR wording, length-bias neutrality, and modular toggles.
- [ ] [`scripts/validate-pool.ts`](./scripts/validate-pool.ts) & [`src/utils/poolQuality.ts`](./src/utils/poolQuality.ts) — Verify strict schema rules, length bands, and EN/FR IWF `[INFO]` advisories.
- [ ] [`src/components/PoolManagerModal.tsx`](./src/components/PoolManagerModal.tsx), [`src/components/QuestionCard.tsx`](./src/components/QuestionCard.tsx), [`src/components/CourseMapPanel.tsx`](./src/components/CourseMapPanel.tsx), [`src/components/CalibrationModal.tsx`](./src/components/CalibrationModal.tsx) — Live manual QA: hostile JSON paste, 1-click clipboard import, EN/FR switching, mobile viewport, and Usage Data & Privacy opt-in/off flow.

---

## Human Code Review Guide (Risk-Ordered)

If you are auditing or contributing to ELO Drill for the first time, read the codebase in **risk order** (highest user-impact invariants first):

| Priority | Focus Area | Key Files to Inspect | Automated Gates |
| :--- | :--- | :--- | :--- |
| **1. Data Safety** | Can a student lose answers, corrupt `localStorage`, or hit quota mid-switch? | [`storage.ts`](./src/engine/storage.ts), [`backup.ts`](./src/engine/backup.ts), [`mistakeNotebook.ts`](./src/engine/mistakeNotebook.ts) | `backup.test.ts`, `backupFixtures.test.ts`, `storageHydration.test.ts` |
| **2. Security & Privacy** | Can a malicious deck run XSS, leak a private past paper, or phone home? | [`openRouterByo.ts`](./src/utils/openRouterByo.ts), [`deckPack.ts`](./src/engine/deckPack.ts), [`cloudPort.ts`](./src/engine/cloudPort.ts), [`check-dist.mjs`](./scripts/check-dist.mjs) | `xssAudit.test.ts`, `offlineGate.test.ts`, `openRouterByo.test.ts`, `deckPack.test.ts` |
| **3. Psychometrics** | Are EAP updates, `/20` prediction intervals, twin cooldowns & FSRS-6 sound? | [`psychometrics.ts`](./src/engine/psychometrics.ts), [`fsrs.ts`](./src/engine/fsrs.ts), [`adaptiveEngine.ts`](./src/engine/adaptiveEngine.ts), [`calibrationEstimator.ts`](./src/engine/calibrationEstimator.ts) | `psychometrics.test.ts`, `engine.test.ts`, `twinSpacing.test.ts`, `calibrationEstimator.test.ts` |
| **4. Authoring & UI** | Are prompts, validators, keyboard controls & study views clean and fast? | [`src/prompts/`](./src/prompts/), [`validate-pool.ts`](./scripts/validate-pool.ts), [`App.tsx`](./src/App.tsx), [`QuestionCard.tsx`](./src/components/QuestionCard.tsx) | `validator.test.ts`, `poolQuality.test.ts`, `promptBuilder.test.ts`, `e2e-smoke.mjs` |

---

## Where We'd Love PRs & Student Suggestions

Solo assumptions have blind spots — real students and instructors often spot better study workflows, edge cases, and course traps than one author ever could. We actively welcome **pull requests, critiques, and ideas** in these exact areas (see [CONTRIBUTING.md](./CONTRIBUTING.md) for quick commands):

1. **University Starter Packs (`public/community/`):** Add a validated open-license deck for your own university course (Networks, Discrete Math, OS, Linear Algebra, Biology, Law, etc.). CI runs `validate-pool --strict` automatically on every PR — original questions only (CC BY 4.0, never copyrighted past exams).
2. **Study UX, Ergonomics & Flow Suggestions:** Ideas that make long revision sessions clearer, calmer, faster on mobile, or more motivating without polluting psychometric accuracy. Open a [Student Suggestion](.github/ISSUE_TEMPLATE/student-suggestion.md) even if you don't write code.
3. **Translations (`src/utils/i18n.ts`):** Sharpening EN/FR academic phrasing or adding a new language.
4. **Prompt & Linter Rules (`src/prompts/`, `scripts/validate-pool.ts`):** Catching new LLM authoring failure modes, length/position biases, or domain-specific prompt modules.
5. **Psychometrics & Offline Benchmarks (`scripts/benchmark.ts`):** Testing alternative CAT selection strategies (e.g. Chen 2025 MMI vs. Posterior MI), FSRS updates, or calibration diagnostics.

---

## What's Inside

### Adaptive Engine (`src/engine/`, < 10 ms in pure TypeScript)
- **41-node 3PL-IRT Bayesian EAP + Uncertainty Quadrature (`psychometrics.ts`)**:
  - Exact base-10 Elo logistic slope (`a = ln(10)/2` on `ELO_SCALE = 200`, matching `173.72 Elo/logit`), format-aware guessing floors (`c = 0.25` single-select, `c = 0.10` multi-select), idle-time variance-preserving posterior diffusion, Shannon Mutual Information / KL / Chen (2025) MaxiMin Information (MMI) selection.
  - **Uncalibrated LLM uncertainty (`sigmaB` + outermost `sigmaShift`):** 3-point Gauss-Hermite marginalization for independent item difficulty noise (`sigmaB`) and **21-node normalized Gaussian quadrature** (`[-4, +4]`) for shared practice-to-exam deck shift (`sigmaShift`) so `/20` **prediction intervals** remain unimodal and honest instead of overconfident.
  - Blueprint-stratified `/20` exam predictive PMF (exact per-node Binomial mixing + cross-topic convolution) and ECE + Murphy (1973) Brier decomposition.
- **FSRS-6 Spaced Repetition (`fsrs.ts`)**: 21-parameter memory model with power-law decay (`w20`), same-day stability (`w17..w19`), explicit `schedulerVersion: 'fsrs-6'` state stamping, and incremental retention projections over any exam horizon.
- **Behavioral Telemetry & Expected Time (`behaviorTelemetry.ts`, `useQuestionTelemetry.ts`)**: Continuous Response Time Effort (RTE Focus), van der Linden lognormal RT speed `τ`, Maris & van der Maas Signed Residual Time (SRT), `slow_deliberate` vs. `struggling_engaged` separation (time alone never triggers struggling), leaf-isolated 1-second timer subscriptions, and 24h/7d identical-item measurement cooldowns.
- **Twin Spacing & Independence**: Concept twins (`conceptId`) enforce spacing floors and 12-hour post-feedback evidence separation; options and `optionExplanations` are Fisher-Yates shuffled on every render.
- **Research reference only (NOT shipped in `dist/`):** `neuralPredictor.ts` + `pretrainedWeights.ts` (3.4 KB ASSISTments 2009 residual MLP) stay in the repo strictly for offline benchmarks and legacy tests; `scripts/check-dist.mjs` verifies zero neural code, zero source maps, and zero JS regex lookbehinds enter the production bundle.

### Study Modes, Metacognition & Exports (`src/components/`, `src/utils/`)
- **Course Map (`Parcours`, shortcut `M`) & Exam Countdown (`J-X`)**: Per-deck exam date picker with live `J-X` countdown badge, Today / +7d / Exam-day `/20` prediction intervals, FSRS-6 memory decay shields with 1-click **"Stabilize (~2 min)"** drills, consolidated Weak/Strong summaries, and collapsible 60s chapter recaps.
- **Optional Certainty-Based Marking (CBM) / Hypercorrection**: Neutral by default (0 extra clicks, 0 EAP/FSRS side effects) — surfaces *"Confidently Wrong (Hypercorrection)"* and *"Calibrated Confidence"* callouts when toggled.
- **Post-Answer Glossary Tooltips**: Strictly gated behind `submitted === true` so abbreviations never leak answers or pollute pre-answer hover telemetry; safe bare-token parser (`formatCodeText.tsx`) runs cleanly across all Safari versions.
- **Permanent Mistake Notebook & Local Flagged Questions**: Mistakes live in a dedicated compact store (`elo_drill_mistakes_v1`) that survives the 500-entry `answerHistory` cap; broken items can be flagged/excluded locally with a 1-click AI fix prompt.
- **Modular Prompt Builder & Quality Linter (`src/prompts/`, `poolQuality.ts`)**: Zero inline prompt strings in TS (`?raw` fragments only), adjustable question count, 7 modular toggles (including private **Exact past paper** mode), live approximate token estimates, and deterministic EN/FR Item-Writing Flaw (`IWF`: absolute terms, `all/none of the above`, negation stems) + two-sided length advisories.
- **DeckPack v1, Privacy Guardrails & Open-Core Contract (`deckPack.ts`, `cloudPort.ts`, `calibrationBlock.ts`)**: Versioned `.deckpack.json` format with per-question provenance and `shareable: false` leak guards for private past papers; strict 2-step OFF-by-default aggregate calibration block preview (`CalibrationBlockV1`, verified offline via 500-rep recovery simulation); and a zero-network `NullCloudPort` default.
- **Direct Browser BYO-API (`openRouterByo.ts`, `ByoGeneratePanel.tsx`)**: Optional OpenRouter PKCE tab (RAM-only key, prefilled 1-day expiry + `1.6×` spend cap, loud uncapped-key alert, verified-price ledger, Web Lock, zero tools, build-time `<meta>` CSP, and static/runtime deck XSS audit).
- **Post-Submit Engagement (`redemption.ts`)**: Post-submit-only **Redemption** callout on non-rushed twin recoveries (never claims mastery, disabled in Mock `/20` & calibration) and optional rare post-answer `mnemonic` (`≤ 140` chars).
- **Exports & Crash-Safe Storage (`storage.ts`, `backup.ts`)**: Anki TSV export (prioritizing weak/unresolved mistakes), printable HTML/PDF weak-concepts cheat sheet, shareable `/20` SVG/PNG ability card, JSON history export, quota-safe hydration & deck switching, and atomic v2 `.elo-backup.json` restore with rollback + interrupted-restore crash marker.
- **Bounded Session Modes & Shortcuts**: **Adaptive**, **Sprint 10**, **Code Blitz** (SRT-scored), **Mock Exam (`/20`)**, inline Scratchpad (`B`), and keyboard-first controls (`1–4`, `Enter`, `S`, `M`, `A`, `H`, `B`, `Esc`).

### Seeded Community Starter Packs (CC BY 4.0 — 286 Questions, 100% Twins, 0 Warnings)
All 4 packs live in `public/community/`, are deep-linkable via `?pool=<id>`, and pass both `validate-pool --strict` and `--pipeline` (`≤ 35%` strictly-longest key gate, 0 warnings):
- **Systèmes & Programmation C (`unistra-l2-c-systemes-fr`)** — 40 Qs / 20 concepts (FR, hints, option traps, 60s recaps).
- **Software Engineering MCQ (`unistra-l2-se-2025`)** — 182 Qs / 88 concepts (EN: Git, GCC, Makefiles, GDB/Valgrind, Doxygen, Testing, GitLab CI).
- **Algorithmes & Structures de Données (`unistra-l2-algo-structures-fr`)** — 32 Qs / 16 concepts (FR, post-answer glossary).
- **Bases de Données & SQL (`unistra-l2-bdd-sql-fr`)** — 32 Qs / 16 concepts (FR, post-answer glossary).

---

## Benchmarks (and Honest Limitations)

### Offline Adaptive Simulation (`scripts/benchmark.ts`)
182-question Software Engineering pool (`7` topics, `88` concepts; 5 simulated student profiles × 5 seeds with paired common random numbers and a 30-min/item simulated clock):
- **80Q Adaptive CAT (Chen 2025 MMI vs. Posterior MI):** MMI reduced Ability RMSE **`141.4 → 130.6` Elo** (`-10.8` Elo) and raised weak-concept remediation **`45.7% → 54.2%`**.
- **10Q Cold-Start CAT:** MMI reduced Ability RMSE **`198.9 → 189.6` Elo**.
- **Noisy LLM Tag Stress Test (`100` Elo noise + `80` Elo hard-item compression, 1,000 samples/arm):** enabling `sigmaB = 0.50` improved Log-Loss (`0.6833 → 0.6818`) and Brier (`0.2426 → 0.2423`) while honestly widening Posterior SE (`174.7 → 177.7` Elo).

### Held-Out Real Students — Stanford ASSISTments 2009 (`scripts/train-assistments.ts`)
856 unseen students (117,567 interactions, student-disjoint; kept as an offline benchmark reference):

| Model | AUC-ROC | Log-Loss | Brier |
|---|---:|---:|---:|
| Plain Elo (`K = 40`) | 0.7921 | 0.4914 | 0.1659 |
| 3PL-IRT + FSRS-5 Prior | 0.7836 | 0.5008 | 0.1689 |
| Offline Neural-Hybrid Reference *(not shipped)* | **0.8374** | **0.4348** | **0.1451** |

**Known limitation:** No live university exam validation cohort has been published yet. A preregistered, ethics-reviewed student validation study comparing ELO Drill `/20` predictions against real exam grades (and prior-grade / self-prediction baselines) is planned for the next exam session.

---

## Run Locally

Requires Node.js 20+.

```bash
git clone https://github.com/Anas-Jayed/elo-drill.git
cd elo-drill
npm install
npm run dev
```

Open `http://localhost:3000` (or jump straight into a starter pack via `http://localhost:3000/?pool=unistra-l2-c-systemes-fr`).

### Useful Commands

```bash
npm run lint                                                      # TypeScript type-check
npm test                                                          # 443 unit, XSS-audit, hydration & offline-gate tests
npm run build                                                     # Static build into dist/ (lazy-split panels + production CSP)
npm run check-dist                                                # Dist hygiene gate: CSP, 0 neural leaks, 0 lookbehinds, 0 sourcemaps
npm run test:e2e                                                  # Headless Chromium production smoke test against dist/ (Playwright)
npm run benchmark                                                 # Offline 3PL-IRT / MMI / sigmaB benchmark
npm run validate-pool -- public/community/index.json --strict     # Validate community index & all starter pools
npm run validate-pool -- public/community/index.json --pipeline   # Enforce strict + <=35% strictly-longest deck gate (0 warnings)
npm run validate-pool -- path/to/pool.json --fix                  # Repair broken escapes while preserving wrapper & glossary
npm run generate-pool -- --dry-run --lang fr notes.md             # Preview chunks, token estimate & call cap (0 API calls)
```

---

## Roadmap

- **Preregistered university exam validation study** (ethics-reviewed cohort comparing `/20` prediction intervals against real exam grades and prior-grade / self-prediction baselines).
- **More open CC BY 4.0 starter packs** from student and instructor contributors across CS, math, physics, medicine, and law.
- **Optional self-hostable aggregate calibration collector** implementing the versioned `CloudPort` contract (zero person rows, monthly waves `≥ 20` blocks, option suppression `< 5`).
- **Empirical psychometric refinements once real student logs exist** (cross-topic `/20` correlation, Yen's `Q3` twin local-dependence checks, and FSRS-7 dual-stability evaluation on real MCQ LogLoss).

---

## Scientific References

- **FSRS-6 (21-parameter memory model):** Ye, J. et al. (2022–2025), *A Stochastic Shortest Path Algorithm for Optimizing Spaced Repetition Scheduling* (KDD '22) & Open Spaced Repetition FSRS-6 specification.
- **3PL-IRT Bayesian EAP:** Bock, R. D. & Mislevy, R. J. (1982), *Adaptive EAP Estimation of Ability in a Microcomputer Environment*, Applied Psychological Measurement.
- **Kullback-Leibler & MaxiMin CAT Selection:** Chang, H.-H. & Ying, Z. (1996), *A Global Information Approach to Computerized Adaptive Testing*; Chen (2025), MaxiMin Information CAT selection.
- **Response Time Effort (RTE) & Gaming Detection:** Wise, S. L. & Kong, X. (2005); Baker, R. S. et al. (2004).
- **Lognormal RT & Signed Residual Time:** van der Linden, W. J. (2006); Maris, G. & van der Maas, H. (2012).
- **Hypercorrection & Calibration:** Butterfield & Metcalfe (2001); Wilson, R. C. et al. (2019); Murphy, A. H. (1973).
- **Item-Writing Flaw Taxonomy:** Haladyna, T. M., Downing, S. M., & Rodriguez, M. C. (2002), *A Review of Multiple-Choice Item-Writing Guidelines for Classroom Assessment*.

---

## License

- **Source code:** [MIT](./LICENSE)
- **Community starter decks (`public/community/`):** [CC BY 4.0](./public/community/LICENSE-DECKS.md)
