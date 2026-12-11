# ELO Drill — Compatible JSON Pool Guide

This app is an adaptive ELO MCQ trainer that runs 100% locally in your browser. To practice, upload or paste a compatible `.json` question pool.

---

## 1. Exact JSON Schema

Your file must be a **JSON array** of question objects (each with **exactly 4 options**):

```json
[
  {
    "id": "unique-id-1a",
    "conceptId": "same-concept-slug",
    "topic": "Git",
    "elo": 1200,
    "isMultiSelect": false,
    "question": "Which command removes a file from Git's staging index without deleting it from disk?",
    "codeSnippet": null,
    "options": [
      "git rm --cached <filename>",
      "git remove --cached <filename>",
      "git rm --index <filename>",
      "git reset --hard <filename>"
    ],
    "correctIndices": [0],
    "explanation": "git rm --cached removes the file from the index while leaving it in your working directory. Plain git rm deletes it from disk as well."
  }
]
```

### Field Rules (Validated on Import)
- **`id`** *(string, required)*: Unique identifier per question (uploading multiple files merges and deduplicates by `id`).
- **`conceptId`** *(string, required)*: Shared slug across twin questions testing the same concept. When you miss a question, the app schedules an unseen twin with the same `conceptId` 3–5 questions later.
- **`topic`** *(string, required)*: Broad section name (keep to **5–8 broad topics** like `Git`, `Compilation & Libraries`, `Makefiles`, `GDB & Valgrind`, `Unit Testing`, `GitLab CI` so the top ELO bar stays clean).
- **`elo`** *(integer, `200`–`3000`, recommended `850`–`1550`)*:
  - `850`: basic definitions / core concepts
  - `1000`: standard CLI flags & syntax
  - `1200`: look-alike traps & subtle distinctions
  - `1400`: multi-select or edge cases
  - `1550`: short code / command / config tracing
- **`isMultiSelect`** *(boolean)*: `false` if `correctIndices` has 1 index, `true` if 2 or more.
- **`question`** *(string, required)*: Clear, concise question stem.
- **`codeSnippet`** *(string or `null`)*: Optional code/command/YAML block displayed in a monospace box (`null` if not needed).
- **`options`** *(array of **exactly 4** non-empty strings)*: Do **not** include a 5th option (it will be rejected on import). Options are shuffled automatically on every render.
- **`correctIndices`** *(array of 0-based integers `0`–`3`)*: Sorted indices of the right option(s) in `options`.
- **`explanation`** *(string)*: Concise 1–2 sentence explanation shown after submitting.

---

## 2. Ready-to-Use AI Prompt

Attach your lecture slides / notes (and optionally a past exam as a style reference) to ChatGPT, Claude, or Gemini and paste this prompt:

```text
Using ONLY my attached lecture notes as the knowledge source, generate a valid raw JSON array of 30 high-quality MCQs (15 distinct concepts, with 2 differently worded twin questions sharing the same `conceptId` for each concept).

### Rules
- Cover the ENTIRE material, especially middle/late slides, edge cases, and subtle flags/syntax.
- Use at most 5–7 broad, consistent `topic` names across the whole pool (all questions sharing a `conceptId` must share the same `topic`).
- Every question MUST have EXACTLY 4 options in `options` (never 5).
- No joke or obviously false distractors: every wrong option must be a plausible near-miss (wrong flag from the same tool, swapped syntax, closely related command).
- Keep all 4 options roughly equal in length and technical specificity.
- Spread `elo` ratings: 850 (basic), 1000 (standard syntax), 1200 (traps), 1400 (multi-select / edge cases), 1550 (code/command tracing with `codeSnippet`).
- Audit every question for zero ambiguity and verify `correctIndices` (0–3) matches `isMultiSelect` (true iff >1 correct index).

### Output Format (Return ONLY valid raw JSON, no markdown commentary)
[
  {
    "id": "unique-id-1a",
    "conceptId": "same-concept-slug",
    "topic": "Broad Topic Name",
    "elo": 1200,
    "isMultiSelect": false,
    "question": "...",
    "codeSnippet": null,
    "options": ["...", "...", "...", "..."],
    "correctIndices": [0],
    "explanation": "Concise 2-sentence explanation."
  }
]
```

Save the AI's output as `pool.json` (or copy it directly) and import it at [ELO Drill](https://jayed.is-a.dev/elo-drill/).
