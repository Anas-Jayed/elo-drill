# ELO Drill

Adaptive MCQ training web app (EN/FR) that runs completely in your browser. Built during L2 Computer Science at the University of Strasbourg to study for exams without paying for study-app subscriptions or getting stuck with static PDF past papers.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![CI](https://github.com/Anas-Jayed/elo-drill/actions/workflows/ci.yml/badge.svg)](https://github.com/Anas-Jayed/elo-drill/actions/workflows/ci.yml)

---

## Why I built it this way

Most study websites bake in a small, heavily rate-limited AI and charge a monthly subscription for it. Meanwhile, most students already use ChatGPT, Claude, Gemini, or university-hosted models every day.

ELO Drill splits the problem in two:
1. **Generate or share open JSON question pools** from your lecture notes using whatever AI you already have (or load a community pool).
2. **Practice locally in the browser** with zero backend, zero login, and an adaptive engine that tracks what you actually know vs. what you guessed or skipped while distracted.

---

## What's inside

### Adaptive engine (runs in < 1 ms in pure TypeScript)
- **FSRS-5 spaced repetition (`src/engine/fsrs.ts`)**: Uses the 19 published open-source FSRS-5 parameters to track stability, difficulty, and forgetting curves per concept.
- **3PL-IRT + tiny pretrained neural net (`src/engine/neuralPredictor.ts`, `src/engine/pretrainedWeights.ts`)**:
  - Guessing-adjusted IRT prior (`c = 0.25` for 4-option single-select, `c = 0.067` for multi-select).
  - A small `14 -> 16 -> 2` SiLU residual MLP (3.4 KB static weights) pretrained offline on Stanford ASSISTments 2009 (`scripts/train-assistments.ts`, student-disjoint split: 3,025 train / 856 held-out test students).
  - Online personalization with mini-batch replay (`batch_size = 8`) and a live **Brier drift guard** that dials the neural residual back toward IRT if a noisy session hurts calibration.
- **Distraction vs. struggle detection (`src/engine/behaviorTelemetry.ts`, `src/hooks/useQuestionTelemetry.ts`)**: Tracks focused time (pauses when you switch tabs), idle gaps, mouse hover switches across options, selection changes, and hint usage. Each answer is classified (`mastered_fluent`, `struggling_engaged`, `hesitant_uncertain`, `distracted_away`, `rushed_guess`) so getting distracted doesn't tank your ELO and a lucky rushed click doesn't inflate it.
- **Reworded concept twins & shuffling**: Missing a question schedules a differently worded twin sharing the same `conceptId` 3–5 questions later. Options are Fisher-Yates shuffled on every render so you can't memorize letter positions.

### Practical student features
- **Forgiving JSON parser (`src/engine/poolParser.ts`)**: Strips markdown fences, fixes trailing commas, and repairs broken LLM backslash escapes (`\d+`, `\alpha`, Windows paths).
- **JSON-native hints & trap explanations**: Optional `hint` and `optionExplanations` fields work completely offline.
- **Weak/strong topic analytics & local history**: Saves up to 500 answers in `localStorage` with filtering and JSON export (plus `scripts/eval-real-history.ts` to evaluate exported sessions offline).
- **Pool validator & generator CLI (`scripts/validate-pool.ts`, `scripts/generate-pool.ts`)**:
  - `validate-pool` checks JSON pools, concept-twin coverage, ELO balance, duplicate IDs, broken LLM escapes (`--fix`), and `public/community/index.json` metadata in CI.
  - `generate-pool` chunks long lecture notes into ready-to-paste prompts, detects orphan concepts in an existing pool that still need a reworded twin, and optionally calls any OpenAI-compatible `/chat/completions` endpoint (Ollama, university-hosted models, or an official API via `LLM_API_KEY` env var) with automatic validation and a 1-pass schema self-repair loop.
- **Seeded L2 CS pool**: Comes with a 182-question / 88-concept Software Engineering pool (`public/community/software-engineering-mcq.json`), EN/FR UI, and keyboard shortcuts (`1-4`, `Enter`, `S`, `A`, `H`, `Esc`).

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

**Known limitation:** The pretrained weights come from ASSISTments 2009 math problems, not 4-option CS MCQs. Gathering real anonymized `answerHistory` exports from students and running `scripts/eval-real-history.ts` is the next step for domain-specific fine-tuning.

---

## Run locally

Requires Node.js 20+.

```bash
git clone https://github.com/Anas-Jayed/elo-drill.git
cd elo-drill
npm install
npm run dev
```

Then open `http://localhost:3000`.

### Useful commands

```bash
npm run lint                                                     # TypeScript check
npm test                                                         # Unit tests (engine, parser, validator)
npm run build                                                    # Static build into dist/
npm run benchmark                                                # Adaptive engine benchmark
npm run validate-pool -- public/community/index.json --strict    # Validate community index & all listed pools
npm run validate-pool -- path/to/pool.json --fix                 # Auto-repair broken escapes & format JSON
npm run generate-pool -- notes.md --existing pool.json --lang fr # Chunk notes & build prompts (no API key needed)
npm run generate-pool -- notes.md --api-url http://localhost:11434/v1 --model qwen2.5 --out out.json # Optional OpenAI-compatible API + validation loop
```

---

## Pool JSON schema

```json
[
  {
    "id": "gcc-flags-01a",
    "conceptId": "gcc-include-vs-lib-flags",
    "topic": "Compilation & Libraries",
    "elo": 1150,
    "isMultiSelect": false,
    "question": "Which `gcc` flag adds a directory to the search path for header files?",
    "codeSnippet": null,
    "options": ["`-I`", "`-L`", "`-l`", "`-E`"],
    "correctIndices": [0],
    "explanation": "`-I` adds a header search directory; `-L` sets library search paths and `-l` links a library by name.",
    "hint": "Separate header search paths from library search paths.",
    "optionExplanations": [
      "Correct: `-I` adds an include directory for headers.",
      "Trap: `-L` is for library directories, not headers.",
      "Trap: `-l` links a library by name.",
      "Trap: `-E` only runs the preprocessor."
    ]
  }
]
```

See [public/README.md](./public/README.md) for the full authoring guide and prompt, or [CONTRIBUTING.md](./CONTRIBUTING.md) if you want to submit a course pool.

---

## What I want to build next

- **3-stage grounded MCQ pipeline (CLI / optional backend)**:
  1. Clean & structure raw lecture notes / OCR text;
  2. Generate exam-calibrated JSON pools conditioned on example past-exam questions (including reworded concept twins);
  3. Run a verification/grounding pass against the original notes + `validate-pool --strict` so bad or hallucinated questions get caught before reaching students.
- **Gamified lecture mode**: Turn dense courses into short interactive quests/challenges (chapter progression, timed code-tracing drills, visual mastery map) instead of endless flat quizzes.
- **Community pool hub & empirical ELO**: Let students from different universities publish pools and calibrate question ELO from anonymized pass rates, then fine-tune the small knowledge-tracing net on real MCQ data.

---

## License

[MIT](./LICENSE)
