# ELO Drill

Adaptive MCQ training web app (`EN`/`FR`) that runs completely in your browser. Built during L2 Computer Science at the University of Strasbourg to study for exams without paying for study-app subscriptions or getting stuck with static PDF past papers.

[![Live Demo](https://img.shields.io/badge/Live%20Demo-jayed.is--a.dev%2Felo--drill-38BDF8.svg)](https://jayed.is-a.dev/elo-drill/)
[![French L2 Demo](https://img.shields.io/badge/D%C3%A9mo%20L2%20FR-Syst%C3%A8mes%20%26%20C-10B981.svg)](https://jayed.is-a.dev/elo-drill/?pool=unistra-l2-c-systemes-fr)
[![CI](https://github.com/Anas-Jayed/elo-drill/actions/workflows/ci.yml/badge.svg)](https://github.com/Anas-Jayed/elo-drill/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

---

## Why I built it this way

Most study websites bake in a small, rate-limited AI and charge a monthly subscription for it. Meanwhile, most students already use ChatGPT, Claude, Gemini, France Student IA, or university-hosted models every day.

ELO Drill splits authoring from practice:

```mermaid
flowchart LR
  Notes["Lecture Notes (.md / .txt)"] --> CLI["CLI Pool Tools (Optional)<br/>generate-pool + validate-pool --strict"]
  CLI --> JSON["Open JSON Pool<br/>(conceptId twins, hints, traps, chapterNotes)"]
  Community["Community Pools (FR & EN)<br/>PR-validated in CI"] --> JSON
  JSON --> Browser["100% Static Browser App (0 ms, 0 €)<br/>FSRS-5 · 3PL-IRT · 3.4 KB MLP · Telemetry"]
```

No runtime LLM calls, no accounts, no tracking, and zero server cost while studying.

---

## What's inside

### Adaptive engine (runs in < 1 ms in pure TypeScript)
- **FSRS-5 spaced repetition (`src/engine/fsrs.ts`)**: Uses the 19 published open-source FSRS-5 parameters with both intra-session and cross-day wall-clock decay tracking.
- **3PL-IRT + tiny pretrained neural net (`src/engine/neuralPredictor.ts`, `src/engine/pretrainedWeights.ts`)**:
  - Guessing-adjusted IRT prior (`c = 0.25` single-select, `c = 0.067` multi-select).
  - Compact `14 -> 16 -> 2` SiLU residual MLP (3.4 KB static weights) pretrained offline on Stanford ASSISTments 2009 (`scripts/train-assistments.ts`, student-disjoint split: 3,025 train / 856 held-out test students).
  - Online personalization with mini-batch replay (`batch_size = 8`) and a live **Brier drift guard** that attenuates the neural residual back toward IRT if a noisy session hurts calibration.
- **Distraction vs. struggle detection (`src/engine/behaviorTelemetry.ts`, `src/hooks/useQuestionTelemetry.ts`)**: Tracks focused time (pauses when you switch tabs), idle gaps, mouse hovers (with touch-device fallback so mobile readers aren't penalized), selection changes, and hint usage. Classifies each answer (`mastered_fluent`, `struggling_engaged`, `hesitant_uncertain`, `distracted_away`, `rushed_guess`) so distractions don't tank your ELO and lucky clicks don't inflate it.
- **Reworded concept twins & shuffling**: Missing a question schedules a differently worded twin sharing the same `conceptId` 3–5 questions later. Options and per-option trap explanations are Fisher-Yates shuffled on every render.

### Gamified Course Map & Study Modes
- **Course Map (`Parcours`, shortcut `M`) with FSRS-5 Memory Shields**: Visualizes per-chapter coverage, Topic Elo, mastery tier (`New -> In Progress -> Exam-Ready -> Mastered`), live memory decay alerts with 1-click **"Stabilize (~2 min)"** drills, and collapsible **60s Recap (*Fiche Express*)** bullet sheets.
- **Bounded Session Modes**: Switch anytime between **Adaptive** (open-ended), **Sprint 10** (~5 min high-ROI drill), **Code Blitz** (5 code-tracing questions with a calm Par Time bar), and **Mock Exam (`/20`)** (stratified across topics with an estimated French `/20` score and post-session debrief).
- **Anti-Cheese Focus Chain & Breakthroughs (*Déclic*)**: Streaks only advance on genuine recall (never `rushed_guess`), and recovering a previously missed concept via its reworded twin triggers a mastery-jump callout.

### Open JSON Pool Ecosystem & CLI Tools
- **Forgiving JSON parser (`src/engine/poolParser.ts`)**: Strips markdown fences, fixes trailing commas, and repairs broken LLM backslash escapes (`\d+`, `\alpha`, Windows paths).
- **Pool validator CLI (`scripts/validate-pool.ts`)**: Checks schema validity, duplicate IDs, cross-topic `conceptId` drift, option length-bias, concept-twin coverage, ELO bucket alignment, and `public/community/index.json` metadata in CI.
- **Lecture-to-pool generator CLI (`scripts/generate-pool.ts`)**: Chunks long lecture notes, detects orphan concepts missing reworded twins, runs local PII checks, supports `--dry-run` (token/call estimate with 0 API calls) and `--max-calls` safety caps, and optionally calls any OpenAI-compatible `/chat/completions` endpoint (Ollama, university-hosted models, or an official API via local `LLM_API_KEY` env var) with automatic validation and a 1-pass schema self-repair loop.
- **Seeded Community Pools (`FR` & `EN`)**:
  - **Systèmes & Programmation C (L2, FR)**: 40 questions / 20 concepts (100% twins, 100% Socratic hints, 100% per-option explanations, 33% code snippets, and 60s chapter recaps).
  - **Software Engineering MCQ (L2, EN)**: 182 questions / 88 concepts (100% twins) covering Git, GCC, Makefiles, GDB/Valgrind, Doxygen/tar, Unit Testing, and GitLab CI.
- **Portability & Privacy**: Zero login, `localStorage` persistence, deep links (`?pool=<id>`), JSON answer history export, `.elo-backup.json` progress backup/restore, and keyboard shortcuts (`1-4`, `Enter`, `S`, `M`, `A`, `H`, `Esc`).

---

## Benchmarks (and limitations)

### Held-out real students — Stanford ASSISTments 2009 (`scripts/train-assistments.ts`)
Evaluated on 856 unseen students (117,567 interactions, student-disjoint):

| Model | AUC-ROC | Log-Loss | Brier |
|---|---:|---:|---:|
| Plain Elo (`K = 40`) | 0.7921 | 0.4914 | 0.1659 |
| 3PL-IRT + FSRS-5 Prior | 0.7836 | 0.5008 | 0.1689 |
| Pretrained Neural-Hybrid (zero-shot) | **0.8374** | **0.4348** | **0.1451** |
| Neural-Hybrid + Online Personalization | 0.8353 | 0.4374 | 0.1461 |

### Synthetic SE MCQ benchmark (`scripts/benchmark.ts`)
182-question pool, 5 simulated student profiles x 5 seeds x 80 questions (2,000 answers per engine):

| Metric | Legacy Elo | Neural-Hybrid |
|---|---:|---:|
| Prediction Brier | **0.2179** | 0.2183 |
| Ability RMSE | 144.3 | **142.7** |
| ZPD Alignment | 26.7% | **36.0%** |
| Weak-Concept Remediation | 62.4% | **78.1%** |

**Known limitation:** Pretrained weights come from ASSISTments 2009 math problems, not 4-option CS MCQs. Gathering real anonymized `answerHistory` exports from students and running `scripts/eval-real-history.ts` is the next step for domain-specific fine-tuning.

---

## Run locally

Requires Node.js 20+.

```bash
git clone https://github.com/Anas-Jayed/elo-drill.git
cd elo-drill
npm install
npm run dev
```

Open `http://localhost:3000` (or jump straight into the French C/Systems pool via `http://localhost:3000/?pool=unistra-l2-c-systemes-fr`).

### Useful commands

```bash
npm run lint                                                      # TypeScript check
npm test                                                          # 65 unit tests (engine, FSRS-5, parser, validator, generator)
npm run build                                                     # Static build into dist/
npm run benchmark                                                 # Adaptive engine benchmark
npm run validate-pool -- public/community/index.json --strict     # Validate community index & all listed pools
npm run validate-pool -- path/to/pool.json --fix                  # Repair broken escapes & format JSON
npm run generate-pool -- --dry-run --lang fr notes.md             # Preview chunks, token estimate & call cap (0 API calls)
npm run generate-pool -- --lang fr notes.md --existing pool.json  # Print ready-to-paste prompts (no API key needed)
```

---

## Roadmap

- **Stage 3 Grounding Verifier in `generate-pool`**: Batched verification pass checking each generated question against the source notes to reject ambiguities or hallucinations before merging.
- **Moodle XML import & Anki TSV export**: Direct import of French university Moodle quizzes and export of weak concepts to Anki / printable study sheets.
- **Empirical ELO calibration & domain fine-tuning**: Aggregate opt-in anonymized histories to calibrate question ELO from real pass rates and fine-tune the 3.4 KB MLP on university MCQ traces.
- **Playwright E2E tests in CI** and more open French university pools (Algorithms, Databases, Discrete Math, Networks).

---

## License

[MIT](./LICENSE)
