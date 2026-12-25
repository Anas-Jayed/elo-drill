# Contributing to ELO Drill

Thank you for helping make **ELO Drill** better for students! Good ideas from fellow students, TAs, and teachers often catch study-flow flaws and domain traps that a single developer misses — whether you open an issue with a UX suggestion or send a full pull request, you are welcome here.

---

## High-Impact Ways to Contribute

### 1. Add a University Course Starter Pack (Easiest & Highest Impact)
Add an open-source MCQ pool for your course under `public/community/` so other students can start drilling in one click (`?pool=<id>`).

1. Author **original** practice questions (never verbatim copyrighted past exams or professor slides — decks in `public/community/` are licensed under [CC BY 4.0](./public/community/LICENSE-DECKS.md)).
2. Aim for **concept twins** (`>= 2` differently worded questions sharing each `conceptId`), Socratic `hint`s, per-option `optionExplanations`, and post-answer `glossary` terms for acronyms.
3. Add your JSON file under `public/community/<your-pool>.json` and register it in `public/community/index.json` (use a relative `file` path with no leading `/`).
4. Validate locally before opening your PR:
   ```bash
   npm run validate-pool -- public/community/index.json --strict
   # Optional stricter length-bias check (<= 35% strictly-longest correct options):
   npm run validate-pool -- public/community/<your-pool>.json --pipeline
   ```

### 2. Propose Study UX, Ergonomics & Engagement Improvements
If you study with ELO Drill before exams and notice friction — confusing wording, mobile layout hiccups, missing keyboard shortcuts, or smarter ways to stay focused — open a [Student Suggestion](.github/ISSUE_TEMPLATE/student-suggestion.md) issue or PR.

### 3. Translations & Academic Phrasing (`src/utils/i18n.ts`)
Help polish EN/FR wording or add a new locale. All UI copy lives cleanly in `src/utils/i18n.ts`.

### 4. Prompt Engineering & Pool Linter Rules (`src/prompts/`, `scripts/validate-pool.ts`)
Spot a recurring LLM authoring trap (answer leakage, bad distractors, raw markup)? Improve the `?raw` fragments in `src/prompts/` or add a check + unit test in `src/utils/poolQuality.ts` / `scripts/validate-pool.ts`.

### 5. Psychometrics & Offline Benchmarks (`src/engine/`, `scripts/benchmark.ts`)
Explore CAT item-selection rules, calibration diagnostics, or FSRS-6 modeling and benchmark them offline on `scripts/benchmark.ts` with paired common random numbers.

---

## Local Development Setup

Requires **Node.js 20+**.

```bash
npm install
npm run dev
```

Before opening a PR, run the exact CI verification suite:

```bash
npm run lint
npm test
npm run validate-pool -- public/community/index.json --strict
npm run build
npm run check-dist
```

---

## Core Project Invariants (Please Don't Break These)

1. **Canonical 41-node 3PL-IRT EAP stays the truth:** `neuralPredictor.ts` is kept strictly for offline benchmarks and legacy tests — never import it into runtime UI code (`npm run check-dist` fails if neural code enters `dist/`).
2. **100% offline MIT core:** Practice, selection, prediction, backup, and exports must make **zero network calls** (`tests/offlineGate.test.ts` enforces this in CI).
3. **No inline prompt strings in TypeScript:** Runtime/UI prompts live strictly in `src/prompts/*.txt` and `src/prompts/modules/*.txt` imported via `?raw`.
4. **Post-answer glossary isolation:** Glossary tooltips stay strictly hidden until `submitted === true` so terms never leak answers or pollute pre-answer hover telemetry.
5. **Never edit frozen backup fixtures (`tests/fixtures/*.json`):** They are SHA-256-pinned to guarantee backward compatibility for old student backups. If a fixture test fails, fix the migration code, not the fixture.
6. **Zero psychometric pollution from UX polish:** Pure engagement overlays (CBM confidence toggles, badges, visual feedback) must never write into EAP posteriors or FSRS-6 states unless explicitly designed and benchmarked as a psychometric model change.
7. **Same-origin security:** Keep `?pool=` deep-link loading strictly same-origin (`src/utils/communityUrl.ts`) and never ship API keys in static bundles.
