# ELO Drill

**Zero backend, zero API key, zero accounts** — bring any course notes and drill with **41-node 3PL-IRT Bayesian EAP + FSRS-6 spaced repetition**, completely in your browser (`EN` / `FR`). Built during L2 Computer Science at the University of Strasbourg to study seriously without subscription paywalls or static PDF past papers.

[![Live Demo](https://img.shields.io/badge/Live%20Demo-jayed.is--a.dev%2Felo--drill-38BDF8.svg)](https://jayed.is-a.dev/elo-drill/)
[![Demo FR: C & Systèmes](https://img.shields.io/badge/D%C3%A9mo%20L2%20FR-Syst%C3%A8mes%20%26%20C-10B981.svg)](https://jayed.is-a.dev/elo-drill/?pool=unistra-l2-c-systemes-fr)
[![CI](https://github.com/Anas-Jayed/elo-drill/actions/workflows/ci.yml/badge.svg)](https://github.com/Anas-Jayed/elo-drill/actions/workflows/ci.yml)
[![Code License: MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](./LICENSE)
[![Decks License: CC BY 4.0](https://img.shields.io/badge/Starter%20Decks-CC%20BY%204.0-lightgrey.svg)](./public/community/LICENSE-DECKS.md)

<p align="center">
  <img src="./docs/demo.gif" alt="ELO Drill silent demo: starter packs, adaptive 3PL-IRT quiz with hypercorrection feedback, Course Map with FSRS-6 memory shields, and OpenRouter PKCE BYO-API" width="880" />
</p>

---

## Why it's built this way

Most study apps bundle a rate-limited AI behind a monthly subscription. Meanwhile, students already have access to ChatGPT, Claude, Gemini, or university-hosted models.

ELO Drill cleanly separates **authoring** from **adaptive practice**:

```mermaid
flowchart LR
  Notes["Lecture Notes / Slides"] --> Builder["Modular Prompt Builder (in-app) or CLI<br/>generate-pool + validate-pool --strict"]
  Builder --> JSON["Open JSON Pool<br/>(conceptId twins, hints, traps, glossary, recaps)"]
  Community["Community Starter Packs (FR & EN)<br/>CC BY 4.0 · CI-validated"] --> JSON
  JSON --> Browser["100% Static Browser App (0 ms, 0 €, Offline-Verified)<br/>41-Node 3PL-IRT EAP · FSRS-6 · RTE Telemetry"]
```

No runtime LLM calls, no accounts, no tracking, and **zero network requests** required to practice, forecast, or export (enforced by our offline CI gate).

---

## Where We'd Love PRs & Student Suggestions

Solo assumptions have blind spots — real students and instructors often spot better study workflows, edge cases, and course traps than one author ever could. We actively welcome **pull requests, critiques, and ideas** in these exact areas (see [CONTRIBUTING.md](./CONTRIBUTING.md) for quick commands):

1. **University Starter Packs (`public/community/`):** Add a validated open-license deck for your own university course (Networks, Discrete Math, OS, Linear Algebra, Biology, Law, etc.). CI runs `validate-pool --strict` automatically on every PR — original questions only (CC BY 4.0, never copyrighted past exams).
2. **Study UX, Ergonomics & Flow Suggestions:** Ideas that make long revision sessions clearer, calmer, faster on mobile, or more motivating without polluting psychometric accuracy. Open a [Student Suggestion](.github/ISSUE_TEMPLATE/student-suggestion.md) even if you don't write code.
3. **Translations (`src/utils/i18n.ts`):** Sharpening EN/FR academic phrasing or adding a new language.
4. **Prompt & Linter Rules (`src/prompts/`, `scripts/validate-pool.ts`):** Catching new LLM authoring failure modes, length/position biases, or domain-specific prompt modules.
5. **Psychometrics & Offline Benchmarks (`scripts/benchmark.ts`):** Testing alternative CAT selection strategies (e.g. Chen 2025 MMI vs. Posterior MI), FSRS updates, or calibration diagnostics.

---

## What's inside

### Adaptive Engine (`src/engine/`, < 1 ms in pure TypeScript)
- **41-node 3PL-IRT Bayesian EAP + Uncertainty Quadrature (`psychometrics.ts`)**:
  - Exact base-10 Elo logistic slope (`a = ln(10)/2` on `ELO_SCALE = 200`, matching `173.72 Elo/logit`), format-aware guessing floors (`c = 0.25` single-select, `c = 0.10` multi-select), idle-time variance-preserving posterior diffusion, Shannon Mutual Information / KL / Chen (2025) MaxiMin Information (MMI) selection.
  - **Uncalibrated LLM uncertainty (`sigmaB` + outermost `sigmaShift`):** 3-point probabilists' Gauss-Hermite quadrature marginalizes both independent per-item LLM difficulty noise (`100` Elo SD) and shared deck-wide practice-to-exam shift (`100` Elo SD) so `/20` **prediction intervals** stay honest instead of overconfident.
  - Blueprint-stratified `/20` exam predictive PMF (exact per-node Binomial mixing + cross-topic convolution) and ECE + Murphy (1973) Brier decomposition.
- **FSRS-6 Spaced Repetition (`fsrs.ts`)**: 21-parameter memory model with power-law decay (`w20`), same-day stability (`w17..w19`), and incremental retention projections over any exam horizon.
- **Behavioral Telemetry & Expected Time (`behaviorTelemetry.ts`, `useQuestionTelemetry.ts`)**: Continuous Response Time Effort (RTE Focus), van der Linden lognormal RT speed `τ`, Maris & van der Maas Signed Residual Time (SRT), `slow_deliberate` vs. `struggling_engaged` separation (time alone never triggers struggling), and 24h/7d identical-item measurement cooldowns.
- **Twin Spacing & Independence**: Concept twins (`conceptId`) enforce spacing floors and 12-hour post-feedback evidence separation; options and `optionExplanations` are Fisher-Yates shuffled on every render.
- **Research reference only (NOT shipped in `dist/`):** `neuralPredictor.ts` + `pretrainedWeights.ts` (3.4 KB ASSISTments 2009 residual MLP) stay in the repo strictly for offline benchmarks and legacy tests; `scripts/check-dist.mjs` verifies zero neural code enters the production bundle.

### Study Modes, Metacognition & Exports (`src/components/`, `src/utils/`)
- **Course Map (`Parcours`, shortcut `M`) & Exam Countdown (`J-X`)**: Per-deck exam date picker with live `J-X` countdown badge, Today / +7d / Exam-day `/20` prediction intervals, FSRS-6 memory decay shields with 1-click **"Stabilize (~2 min)"** drills, consolidated Weak/Strong summaries, and collapsible 60s chapter recaps.
- **Optional Certainty-Based Marking (CBM) / Hypercorrection**: Neutral by default (0 extra clicks, 0 EAP/FSRS side effects) — surfaces *"Confidently Wrong (Hypercorrection)"* and *"Calibrated Confidence"* callouts when toggled.
- **Post-Answer Glossary Tooltips**: Strictly gated behind `submitted === true` so abbreviations never leak answers or pollute pre-answer hover telemetry.
- **Permanent Mistake Notebook & Local Flagged Questions**: Mistakes live in a dedicated compact store (`elo_drill_mistakes_v1`) that survives the 500-entry `answerHistory` cap; broken items can be flagged/excluded locally with a 1-click AI fix prompt.
- **Modular Prompt Builder (`src/prompts/`)**: Zero inline prompt strings in TS (`?raw` fragments only), adjustable question count, 7 modular toggles (including private **Exact past paper** mode), and live approximate token estimates.
- **DeckPack v1, Privacy Guardrails & Open-Core Contract (`deckPack.ts`, `cloudPort.ts`, `calibrationBlock.ts`)**: Versioned `.deckpack.json` format with per-question provenance and `shareable: false` leak guards for private past papers; strict 2-step OFF-by-default aggregate calibration block preview (`CalibrationBlockV1`, verified offline via 500-rep recovery simulation); and a zero-network `NullCloudPort` default.
- **Direct Browser BYO-API (`openRouterByo.ts`, `ByoGeneratePanel.tsx`)**: Optional OpenRouter PKCE tab (RAM-only key, prefilled 1-day expiry + `1.6×` spend cap, loud uncapped-key alert, verified-price ledger, Web Lock, zero tools, build-time `<meta>` CSP, and static/runtime deck XSS audit).
- **Post-Submit Engagement (`redemption.ts`)**: Post-submit-only **Redemption** callout on non-rushed twin recoveries (never claims mastery, disabled in Mock `/20` & calibration) and optional rare post-answer `mnemonic` (`≤ 140` chars).
- **Exports & Crash-Safe v2 Backups**: Anki TSV export (prioritizing weak/unresolved mistakes), printable HTML/PDF weak-concepts cheat sheet, shareable `/20` SVG/PNG ability card, JSON history export, and atomic v2 `.elo-backup.json` restore with rollback + interrupted-restore crash marker.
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
npm test                                                          # 396 unit, XSS-audit & offline-gate tests
npm run build                                                     # Static build into dist/ (lazy-split panels + production CSP)
npm run check-dist                                                # Dist hygiene gate: CSP, no neural leaks, stale terms, or source maps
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
- **Empirical psychometric refinements once real student logs exist** (cross-topic `/20` correlation, Yen's `Q3` twin local-dependence checks, and FSRS-7 dual-stability tracking).

---

## Scientific References

- **FSRS-6 (21-parameter memory model):** Ye, J. et al. (2022–2025), *A Stochastic Shortest Path Algorithm for Optimizing Spaced Repetition Scheduling* (KDD '22) & Open Spaced Repetition FSRS-6 specification.
- **3PL-IRT Bayesian EAP:** Bock, R. D. & Mislevy, R. J. (1982), *Adaptive EAP Estimation of Ability in a Microcomputer Environment*, Applied Psychological Measurement.
- **Kullback-Leibler & MaxiMin CAT Selection:** Chang, H.-H. & Ying, Z. (1996), *A Global Information Approach to Computerized Adaptive Testing*; Chen (2025), MaxiMin Information CAT selection.
- **Response Time Effort (RTE) & Gaming Detection:** Wise, S. L. & Kong, X. (2005); Baker, R. S. et al. (2004).
- **Lognormal RT & Signed Residual Time:** van der Linden, W. J. (2006); Maris, G. & van der Maas, H. (2012).
- **Hypercorrection & Calibration:** Butterfield & Metcalfe (2001); Wilson, R. C. et al. (2019); Murphy, A. H. (1973).

---

## License

- **Source code:** [MIT](./LICENSE)
- **Community starter decks (`public/community/`):** [CC BY 4.0](./public/community/LICENSE-DECKS.md)
