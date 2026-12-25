/**
 * Open-Core Offline Release Gate (B-10, Opus Round 3):
 *
 * Proves that the MIT ELO Drill core (pool parsing, linting, 3PL-IRT/FSRS-6
 * adaptive selection & updates, exam countdown, /20 readiness prediction,
 * frozen mock exams, permanent mistake notebook, v2 backup/restore, Anki TSV,
 * printable cheat sheet, SVG ability card, and modular prompt builder) works
 * 100% offline with ZERO network requests.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  applyAnswerToProgress,
  buildExamAnswerSnapshot,
  buildMockExamForm,
  commitMockExamSubmission,
  computeChapterOverviews,
  computeMasteryDiagnostics,
  createInitialProgress,
  selectNextQuestion,
  syncProgressWithPool,
} from '../src/engine/adaptiveEngine';
import {
  buildBackup,
  parseBackup,
  selfCheckBackupJson,
} from '../src/engine/backup';
import { createDefaultTelemetry } from '../src/engine/behaviorTelemetry';
import {
  emptyMistakeStore,
  questionKey,
  recordAnswer,
} from '../src/engine/mistakeNotebook';
import { parseQuestionsJson } from '../src/engine/poolParser';
import {
  buildDeckPackV1,
  checkDeckFeatureGate,
  isDeckPublishable,
} from '../src/engine/deckPack';
import {
  buildCalibrationBlockPayload,
  buildLinkedCalibrationForms,
} from '../src/engine/calibrationBlock';
import { createCloudPort, DEFAULT_CLOUD_PORT } from '../src/engine/cloudPort';
import {
  computeExamReadinessPrediction,
  DEFAULT_UNCALIBRATED_EXAM_OPTIONS,
} from '../src/engine/psychometrics';
import {
  composeModularPrompt,
  DEFAULT_PROMPT_OPTIONS,
} from '../src/prompts/promptBuilder';
import { computeExamCountdown } from '../src/utils/examCountdown';
import { lintParsedPool } from '../src/utils/poolLinter';
import { analyzePoolQuestions } from '../src/utils/poolQuality';
import { buildAbilityCardSvg, buildAbilityShareText } from '../src/utils/shareCard';
import {
  buildAnkiTsv,
  buildPrintableCheatSheetHtml,
  selectWeakQuestionsForExport,
} from '../src/utils/studyExports';

test('B-10 offline release gate: full parse -> practice -> predict -> exam -> export -> CloudPort flow makes zero network calls', async () => {
  const originalFetch = globalThis.fetch;
  let networkAttempts = 0;

  globalThis.fetch = ((..._args: Parameters<typeof fetch>) => {
    networkAttempts += 1;
    throw new Error('NETWORK_FORBIDDEN_IN_OFFLINE_GATE');
  }) as typeof fetch;

  try {
    // 1. Parse, lint & analyze a real community starter pool from disk
    const rawPool = readFileSync(
      new URL('../public/community/systemes-c-linux-fr.json', import.meta.url),
      'utf8'
    );
    const parsed = parseQuestionsJson(rawPool);
    assert.equal(parsed.errors.length, 0);
    assert.ok(parsed.questions.length >= 20);

    const lint = lintParsedPool(parsed);
    assert.deepEqual(lint.blocking, []);

    const quality = analyzePoolQuestions(parsed.questions);
    assert.equal(quality.questionCount, parsed.questions.length);

    // 2. Run 10 adaptive practice rounds + mistake notebook updates
    let progress = syncProgressWithPool(createInitialProgress([]), parsed.questions);
    let mistakes = emptyMistakeStore();
    const baseNow = 1_760_000_000_000;

    for (let step = 0; step < 10; step++) {
      const rendered = selectNextQuestion(parsed.questions, progress, null, 'adaptive');
      assert.ok(rendered, `expected selection at step ${step}`);
      const isCorrect = step % 3 !== 0;
      const chosen = isCorrect
        ? [...rendered.correctIndices]
        : [rendered.options.findIndex((_, idx) => !rendered.correctIndices.includes(idx))];

      const tel = {
        ...createDefaultTelemetry(14_000),
        hoverCount: 3,
        uniqueOptionsHovered: 2,
      };
      const atMs = baseNow + step * 120_000;
      const res = applyAnswerToProgress(progress, rendered, chosen, tel, { nowMs: atMs });
      progress = res.nextProgress;
      mistakes = recordAnswer(mistakes, {
        questionKey: questionKey(
          rendered.source.question,
          [...rendered.source.options],
          rendered.source.codeSnippet ?? undefined
        ),
        conceptId: rendered.source.conceptId,
        topic: rendered.source.topic,
        questionText: rendered.source.question,
        selectedOptions: chosen.map((idx) => rendered.options[idx]),
        isCorrect,
        atMs,
      });
    }

    // 3. Compute /20 predictions (today, +7d, J-X countdown) & diagnostics
    const countdown = computeExamCountdown('2027-01-15', new Date('2027-01-05T10:00:00'));
    assert.ok(countdown && countdown.daysUntilExam === 10);

    const examNow = computeExamReadinessPrediction(
      parsed.questions,
      progress,
      0,
      DEFAULT_UNCALIBRATED_EXAM_OPTIONS
    );
    const examIn7d = computeExamReadinessPrediction(
      parsed.questions,
      progress,
      7,
      DEFAULT_UNCALIBRATED_EXAM_OPTIONS
    );
    const examOnDay = computeExamReadinessPrediction(
      parsed.questions,
      progress,
      countdown.predictionDays,
      DEFAULT_UNCALIBRATED_EXAM_OPTIONS
    );
    const diag = computeMasteryDiagnostics(
      parsed.questions,
      progress,
      DEFAULT_UNCALIBRATED_EXAM_OPTIONS
    );
    assert.equal(diag.examPrediction.expectedGrade20, examNow.expectedGrade20);
    assert.ok(examOnDay.pmf.length > 1);

    // 4. Frozen mock exam build + snapshot + commit
    const formNow = baseNow + 2_000_000;
    const form = buildMockExamForm(parsed.questions, progress, {
      targetN: 10,
      nowMs: formNow,
    });
    assert.ok(form && form.questions.length === 10);
    const snapshots = form.questions.map((rq, i) =>
      buildExamAnswerSnapshot(
        rq,
        i % 2 === 0 ? [...rq.correctIndices] : [0],
        12_000,
        formNow + (i + 1) * 15_000,
        formNow + i * 15_000
      )
    );
    const commit = commitMockExamSubmission(progress, form, snapshots);
    assert.equal(commit.alreadyCommitted, false);
    assert.equal(commit.appliedCount, 10);
    progress = commit.progress;

    // 5. All local exports & modular prompt builder
    const backup = buildBackup({
      pool: {
        questions: parsed.questions,
        sources: [],
        chapterNotes: parsed.chapterNotes,
      },
      progress,
      savedDecks: [],
      activeDeckId: null,
      subjectCategories: ['Systèmes'],
      mistakes,
      deckProgress: null,
    });
    const backupJson = JSON.stringify(backup.backup);
    assert.equal(selfCheckBackupJson(backupJson), true);
    assert.equal(parseBackup(backupJson).kind, 'v2');

    const weakSel = selectWeakQuestionsForExport(parsed.questions, progress, mistakes);
    const tsv = buildAnkiTsv(weakSel.questions, {
      lang: 'fr',
      includeHeaders: true,
      includeHint: true,
      mistakeKeys: weakSel.mistakeKeys,
    });
    assert.ok(tsv.includes('#separator:tab'));

    const cheatHtml = buildPrintableCheatSheetHtml({
      pool: parsed.questions,
      progress,
      mistakeStore: mistakes,
      chapterNotes: parsed.chapterNotes,
      examPrediction: examNow,
      lang: 'fr',
      title: 'Systèmes & C',
    });
    assert.match(cheatHtml, /^<!doctype html>/i);

    const chapters = computeChapterOverviews(parsed.questions, progress);
    const svg = buildAbilityCardSvg({
      poolTitle: 'Systèmes & C',
      examNow,
      examIn7d,
      chapters,
      totalAnswered: progress.totalAnswered,
      lang: 'fr',
    });
    assert.ok(svg.startsWith('<svg'));
    assert.ok(
      buildAbilityShareText({
        poolTitle: 'Systèmes & C',
        examNow,
        examIn7d,
        chapters,
        totalAnswered: progress.totalAnswered,
        lang: 'fr',
      }).includes('/20')
    );

    const baseFr = readFileSync(
      new URL('../src/prompts/authoring-fr.txt', import.meta.url),
      'utf8'
    );
    const readMod = (name: string) =>
      readFileSync(new URL(`../src/prompts/modules/${name}`, import.meta.url), 'utf8');
    const prompt = composeModularPrompt(
      baseFr,
      {
        estimatedTime: readMod('estimated-time-fr.txt'),
        glossary: readMod('glossary-fr.txt'),
        noTwins: readMod('no-twins-fr.txt'),
        noHints: readMod('no-hints-fr.txt'),
        noOptionExplanations: readMod('no-option-explanations-fr.txt'),
        noChapterNotes: readMod('no-chapter-notes-fr.txt'),
        pastPaper: readMod('past-paper-fr.txt'),
      },
      { ...DEFAULT_PROMPT_OPTIONS, includeGlossary: true },
      { poolSeed: 'offline01', questionCount: 20, categoryLine: '- category: "Systèmes"' }
    );
    assert.ok(prompt.length > 200);

    // 6. DeckPack v1 round-trip + CloudPort / NullCloudPort zero-network check
    const exportedPack = buildDeckPackV1({
      questions: parsed.questions,
      title: 'Systèmes & C',
      meta: {
        origin: 'community',
        shareable: true,
        license: 'CC-BY-4.0',
        languages: ['fr'],
        ext: { customTag: 'offline-gate' },
      },
      chapterNotes: parsed.chapterNotes,
    });
    const reparsedPack = parseQuestionsJson(JSON.stringify(exportedPack));
    assert.equal(reparsedPack.errors.length, 0);
    assert.equal(reparsedPack.deckPackMeta?.sourceKind, 'deckpack-v1');
    assert.equal(reparsedPack.deckPackMeta?.ext.customTag, 'offline-gate');
    assert.equal(isDeckPublishable(reparsedPack.deckPackMeta), true);
    assert.equal(checkDeckFeatureGate('local_backup', { shareable: false }).allowed, true);

    assert.equal(DEFAULT_CLOUD_PORT.isConfigured(), false);
    assert.deepEqual(DEFAULT_CLOUD_PORT.getCapabilities(), {
      calibrationSubmit: false,
      communityCatalogue: false,
      deckPublish: false,
    });
    const nullPort = createCloudPort(null);
    const catRes = await nullPort.fetchCommunityCatalogue();
    assert.equal(catRes.ok, false);
    const pubRes = await nullPort.publishDeckPack(exportedPack, true);
    assert.equal(pubRes.ok, false);

    // 7. CalibrationBlockV1 local build + NullCloudPort submit -> 0 network calls
    const calSuite = buildLinkedCalibrationForms(parsed.questions, exportedPack.deckId, {
      shareable: true,
    });
    if (calSuite.eligible) {
      const form = calSuite.suite.forms[0];
      const builtBlock = buildCalibrationBlockPayload({
        deckId: exportedPack.deckId,
        deckShareable: true,
        form,
        answers: form.questions.map((q, pos) => ({
          position: pos,
          selectedCanonicalIndices: [...q.correctIndices],
        })),
        consent: { enabled: true, distractorOptIn: false },
      });
      assert.equal(builtBlock.ok, true);
      if (builtBlock.ok) {
        const subRes = await nullPort.submitCalibrationBlock(builtBlock.payload);
        assert.equal(subRes.ok, false);
        if (!subRes.ok) assert.equal(subRes.reason, 'offline_null_port');
      }
    }

    assert.equal(networkAttempts, 0, 'MIT core attempted a network request in offline mode');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
