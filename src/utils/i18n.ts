import type { BatchValues } from '../prompts/batchPlan';

export type Lang = 'en' | 'fr';

const LANG_STORAGE_KEY = 'elo_drill_lang_v1';

export function loadPersistedLang(): Lang {
  try {
    const saved = window.localStorage.getItem(LANG_STORAGE_KEY);
    if (saved === 'fr' || saved === 'en') return saved;
  } catch {
    // Ignore storage errors
  }
  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.language === 'string' &&
    navigator.language.toLowerCase().startsWith('fr')
  ) {
    return 'fr';
  }
  return 'en';
}

export function savePersistedLang(lang: Lang): void {
  try {
    window.localStorage.setItem(LANG_STORAGE_KEY, lang);
  } catch {
    // Ignore storage errors
  }
}

export const UI_TEXT = {
  en: {
    answeredZero: '0 answered',
    seenLabel: (seen: number, total: number) => `${seen}/${total} seen`,
    focusPrefix: 'Focus:',
    topicsBtn: (n: number) => `Topics (${n})`,
    retryQueue: 'Retry Queue',
    poolImport: 'Main Menu',
    activeBadge: 'Active',
    retryTwin: 'Retry (Twin)',
    retryShuffled: 'Retry',
    review: 'Review',
    multiAnswer: 'Multiple answers possible',
    singleChoice: 'Single choice',
    correct: 'Correct',
    missed: 'Missed',
    incorrect: 'Incorrect',
    retryInQs: (n: number) => `· Retry in ${n} Qs`,
    skip: 'Skip',
    toggle: 'toggle',
    select: 'select',
    next: 'next',
    submit: 'submit',
    submitBtn: 'Submit',
    nextQuestionBtn: 'Next Question',
    managePoolTitle: 'Question Pool',
    poolSubtitle:
      'Upload .json files or paste raw JSON. Files merge automatically and stay saved in your browser.',
    needJsonPrefix: 'Need a compatible JSON pool? See',
    needJsonSuffix: 'for format rules and a prompt template.',
    tabUpload: 'Upload .json',
    tabPaste: 'Paste JSON',
    tabSaved: (n: number) => `Saved (${n})`,
    tabCommunity: 'Community',
    dropTitle: 'Drop one or more .json question pools here',
    dropSubtitle: 'Multiple files merge automatically (deduplicated by id).',
    chooseFilesBtn: 'Choose .json Files',
    pastePlaceholder:
      'Paste a JSON array of questions here: [{"id": "...", "conceptId": "...", "topic": "...", "elo": 1100, ...}]',
    pasteHint: 'Paste a JSON array directly. Merges into your current pool.',
    mergeBtn: 'Merge JSON into Pool',
    hideSchema: 'Hide expected JSON schema',
    viewSchema: 'View expected JSON schema',
    copied: 'Copied',
    copyExample: 'Copy Example',
    activePoolHeading: (qs: number, topics: number) =>
      `Active Pool (${qs} Questions · ${topics} Topics)`,
    importsMerged: (n: number) => `${n} import${n === 1 ? '' : 's'} merged`,
    colTopic: 'Topic',
    colQs: 'Qs',
    colConcepts: 'Concepts',
    colUnseen: 'Unseen',
    resetConfirmText: 'Reset all Elo & history?',
    confirm: 'Confirm',
    cancel: 'Cancel',
    clearProgress: 'Clear Progress',
    deletePoolConfirmText: 'Delete entire pool?',
    deleteBtn: 'Delete',
    clearPool: 'Clear Pool',
    resumeQuiz: 'Resume Quiz',
    progressClearedMsg: 'Progress cleared. All topic Elos reset to 1000.',
    mergedSuccess: (added: number, updated: number) =>
      `Merged ${added} new${updated > 0 ? `, ${updated} updated` : ''} question${added + updated === 1 ? '' : 's'} into pool.`,
    importFailedTitle: 'No valid questions imported.',
    pasteFailedTitle: 'Could not import pasted JSON.',
    jsonFormatReminder:
      'Double-check that you copied the entire JSON array from [ to ] without cut-off lines, and that every question has 4 options and valid correctIndices (0–3). Click "View expected JSON schema" below or open the JSON Guide.',
    communitySubtitle: 'Ready-to-play open-source pools shared by students — 100% local, no login.',
    communityUploadSoon: 'Submit a Pool (GitHub)',
    heroPitch: 'Adaptive active recall powered by FSRS-6, 3PL-IRT, distraction-aware telemetry, and open JSON pools — 100% local in your browser.',
    guideLinkLabel: 'JSON Authoring Guide',
    tryNowBtn: 'Try now',
    communityLoading: 'Loading community pools...',
    communityEmpty: 'No community pools available right now.',
    communityFetchError: 'Could not load community pool.',
    savedSubtitle: 'Pools you uploaded or pasted are kept here so you can switch back anytime without re-uploading.',
    savedEmpty: 'No saved pools yet. Upload or paste a JSON pool and it will appear here automatically.',
    loadDeckBtn: 'Load',
    mergeDeckBtn: 'Merge',
    loadedPoolSuccess: (name: string, count: number) => `Loaded "${name}" (${count} questions).`,
    topicsHoverLabel: 'Topics:',
    diffEasy: 'Easy',
    diffMedium: 'Medium',
    diffHard: 'Hard',
    levelLabel: (tier: string) => `Level: ${tier}`,
    avgLevelLabel: (tier: string) => `Avg level: ${tier}`,
    levelNew: 'New',
    difficultyModeLabel: 'Question selection',
    questionsShort: (n: number) => `${n} Qs`,
    footerGuide: 'JSON Guide',
    footerPrivacyData: (enabled: boolean) =>
      enabled ? 'Usage Data & Privacy (ON)' : 'Usage Data & Privacy (OFF)',

    // --- Phase 3: Difficulty modes ---
    modeAdaptive: 'Adaptive',
    modeEasy: 'Easy',
    modeMedium: 'Medium',
    modeHard: 'Hard',
    // --- Phase 3: Navigation tabs / buttons ---
    tabAnalytics: 'Analytics',
    tabHistory: 'History',
    backToPractice: 'Back to Practice',
    // --- Phase 3: Selection reasons ---
    reasonRetryWeak: 'Weak Concept',
    reasonSpacedReview: 'Spaced Review',
    reasonZpdMatch: 'ZPD Match',
    reasonCalibrationProbe: 'Calibration Probe',
    reasonDifficultyMatch: 'Difficulty Match',
    reasonRecycled: 'Recycled',
    // --- Phase 3: Behavioral states + short notes ---
    behaviorFluent: 'Fluent',
    behaviorSlow: 'Deliberate',
    behaviorStruggling: 'Struggling',
    behaviorHesitant: 'Hesitant',
    behaviorDistracted: 'Distracted',
    behaviorRushed: 'Rushed Guess',
    behaviorNoteFluent: 'Smooth, focused solve — full rating impact.',
    behaviorNoteSlow: 'Careful, methodical solve — full rating impact.',
    behaviorNoteStruggling: 'Deep struggle — concept prioritized for review.',
    behaviorNoteHesitant: 'Hesitation detected — rating impact softened.',
    behaviorNoteDistracted: 'Distracted detected — rating impact cushioned.',
    behaviorNoteRushed: 'Rushed guess — rating gain discounted.',
    // --- Phase 3: Analytics panel ---
    kpiReadiness: 'Exam Readiness',
    kpiAccuracy: 'Overall Accuracy',
    kpiFocus: 'Focus Quality',
    weakPoints: 'Weak Points',
    strongPoints: 'Strong Points',
    weakestTopics: 'Weakest Topics',
    strongestTopics: 'Strongest Topics',
    weakestConcepts: 'Weakest Concepts',
    drillBtn: 'Drill',
    drillTopicBtn: 'Drill Topic',
    samplesTrained: 'Samples Trained',
    behavioralBreakdown: 'Behavioral Breakdown',
    studyPlan: 'Study Plan',
    focusFluentPct: 'Fluent',
    masteryLabel: 'Mastery',
    attemptsLabel: 'Attempts',
    recallLabel: 'Recall',
    forgetRiskLabel: 'Forgetting risk',
    // --- Phase 3: History panel ---
    historyTitle: 'Answer History',
    historyAll: 'All',
    historyMissed: 'Missed',
    historyStruggled: 'Struggled',
    historyDistracted: 'Distracted',
    filterByTopic: 'Filter by topic',
    allTopics: 'All topics',
    exportJson: 'Export JSON',
    historyEmpty:
      'No answers recorded yet. Practice a few questions and your history will appear here.',
    predictedVsActual: 'Predicted vs actual',
    activeTimeLabel: (secs: number) => `${secs}s active`,
    yourAnswer: 'Your Answer',
    correctAnswer: 'Correct Answer',
    // --- Idea #4: Mistake notebook + Most-missed rollup (Opus ruling 2026-12-24) ---
    notebookTitle: 'Mistake Notebook',
    notebookScopePool: 'This pool',
    notebookScopeAll: 'All decks',
    notebookShowResolved: 'Show resolved',
    notebookClear: 'Clear notebook',
    notebookEmpty: 'No mistakes recorded for this scope yet.',
    notebookMissesLabel: (n: number) => `${n}× missed`,
    notebookLastMissed: 'Last missed',
    notebookResolvedBadge: 'Resolved',
    notebookResolvedOn: 'Resolved on',
    notebookOutOfPool: 'Not in the active pool',
    mostMissedTitle: 'Most missed',
    mostMissedEmpty: 'No misses recorded for this pool yet.',
    mostMissedCountLabel: (n: number) => `${n} ${n === 1 ? 'miss' : 'misses'}`,
    // --- JSON-native pedagogical hints (zero-API, shipped inside the pool JSON) ---
    showHint: 'Show Hint',
    hintLabel: 'Hint',
    hintUsedNote: 'Hint used',
    irtBrierShort: 'IRT',
    // --- Copyable AI prompt guide for pool authoring (no API needed) ---
    aiPromptHeading: 'Copyable AI prompt (ChatGPT / Gemini / Claude / Qwen)',
    aiPromptDesc:
      'Paste this prompt into any LLM together with your course notes, then upload or paste the JSON output below. Rich Socratic hints and per-option trap explanations are generated right inside the JSON — no API setup, no keys.',
    copyPrompt: 'Copy Prompt',
    copyFollowUpPrompt: 'Next Batch',
    // --- Idea #6: question count control (slider + numeric input) ---
    batchCountLabel: 'Questions per batch:',
    batchCountSummary: (questionCount: number, v: BatchValues) =>
      `${questionCount} questions = ${v.pairCount} ${
        v.pairCount === 1 ? 'pair' : 'pairs'
      } (${v.easyPairs} easy, ${v.mediumPairs} medium, ${v.hardPairs} hard)`,
    batchCountTruncationHint:
      'Large batches may be truncated by some AI assistants — 20 questions or fewer is safer.',
    courseFullyCoveredTitle: 'Course fully covered ✓',
    courseFullyCoveredDesc:
      'All concepts in your notes have been covered by earlier batches — nothing left to import.',
    copyFixPrompt: 'Copy Fix Prompt',
    // --- Phase 3: Keyboard shortcut hints ---
    kbdHintSkip: 'Skip',
    kbdHintAnalytics: 'Analytics',
    kbdHintHistory: 'History',
    // --- Phase 3: Misc ---
    streakBadge: (n: number) => `${n} focus chain`,
    colDifficulty: 'Difficulty',
    // --- Course Map, Bounded Sessions & Breakthroughs ---
    tabCourseMap: 'Course Map',
    courseMapTitle: 'Course Map & FSRS-6 Memory Shields',
    courseMapSubtitle: 'Track chapter mastery and catch decaying concepts before they fade.',
    tierNew: 'New',
    tierLearning: 'In Progress',
    tierReady: 'Exam-Ready',
    tierMastered: 'Mastered',
    memoryShieldOk: (pct: number) => `Memory shield ${pct}%`,
    memoryShieldDecay: (n: number) => `${n} concept${n === 1 ? '' : 's'} fading`,
    stabilizeBtn: (n: number) => `Stabilize ${n} (~2 min)`,
    ficheExpressToggle: '60s Recap',
    sessionFree: 'Adaptive',
    sessionSprint: 'Sprint 10',
    sessionCodeBlitz: 'Code Blitz',
    sessionExamSim: 'Mock /20',
    sessionProgress: (cur: number, total: number) => `${cur} / ${total}`,
    parTimeLabel: (secs: number) => `Par ${secs}s`,
    debriefTitleSprint: 'Sprint Complete',
    debriefTitleCode: 'Code Blitz Complete',
    debriefTitleExam: 'Mock Exam Results',
    debriefGradeLabel: 'Estimated Grade',
    debriefFocusLabel: 'Focus Quality',
    debriefEloDelta: 'Net Elo',
    debriefRescued: 'Concepts Rescued',
    debriefDrillMissed: 'Drill Missed Topics',
    debriefBackAdaptive: 'Back to Adaptive Mode',
    debriefRetrySession: 'Run Another Session',
    breakthroughBadge: (fromStatus: string, toStatus: string) =>
      `Breakthrough · ${fromStatus} → ${toStatus}`,
    conceptStatusLabels: {
      unseen: 'Unseen',
      promising: 'Promising',
      needs_review: 'Needs review',
      priority_review: 'Priority review',
      recovered_assisted: 'Needs confirmation',
      recovered: 'Recovered',
      retained: 'Retained',
    },
    colConceptStatus: 'Status',
    conceptStatusPrefix: 'Concept',
    conceptsDemonstrated: (n: number, total: number) => `${n}/${total} demonstrated`,
    conceptsToReview: (n: number) => `${n} to review`,
    telemetryLine: (secs: number, hovers: number, predPct: number, isTouch: boolean) =>
      isTouch
        ? `${secs}s · touch · ${predPct}% pred`
        : `${secs}s · ${hovers} ${hovers === 1 ? 'hover' : 'hovers'} · ${predPct}% pred`,
    exportBackupBtn: 'Backup Progress',
    importBackupBtn: 'Restore Backup',
    backupRestoredMsg: 'Progress restored from backup file.',
    backupInvalidMsg: 'Could not restore backup — invalid JSON file.',
    // Idea #7 — backup/restore v2 confirm dialog + failure messaging
    backupConfirmTitle: 'Replace all local data?',
    backupConfirmV2Line: (date: string, decks: number, mistakes: number) =>
      `Backup from ${date} — ${decks} deck${decks === 1 ? '' : 's'}, ${mistakes} notebook entr${
        mistakes === 1 ? 'y' : 'ies'
      }. Restoring REPLACES your pool, progress, decks, categories and notebook.`,
    backupConfirmV1Line: (date: string) =>
      `Older backup from ${date}. Restoring REPLACES your progress and MERGES the notebook; pool, decks and categories stay untouched.`,
    backupConfirmCloseTabs: 'Close other ELO Drill tabs before restoring.',
    backupConfirmExportFirst: 'Tip: use "Backup Progress" first to export your current data.',
    backupConfirmBtn: 'Restore & reload',
    backupCancelBtn: 'Cancel',
    backupRolledBackMsg: 'Restore failed — nothing was changed, your data is intact.',
    backupAbortMsg:
      'Restore could not start — storage could not be read. Nothing was changed, your data is intact.',
    backupRescueMsg:
      'Restore failed and automatic recovery did not complete. Download the rescue file, then stop using this tab.',
    backupRescueDownloadBtn: 'Download rescue file',
    backupRejectMalformedVersion: 'Could not restore — unreadable backup version.',
    backupRejectFutureVersion:
      'Could not restore — this backup was made by a newer version of ELO Drill.',
    backupRejectMissingKeys: 'Could not restore — backup is incomplete (missing data sections).',
    backupRejectInvalidPayload: 'Could not restore — backup contains invalid data.',
    backupRejectNotProgress: 'Could not restore — file is not an ELO Drill backup or progress file.',
    backupDateUnknown: 'unknown date',
    // Reviewer 2026-12-24 — export self-check + dropped-item warnings
    // (title stays neutral: it also fronts backupExportFailed, so it must
    // never imply the export succeeded)
    backupExportWarnTitle: 'Backup warning',
    backupSelfCheckWarn:
      'The exported file failed self-validation and may not be restorable — it is still offered because it may be your only copy.',
    backupDroppedWarn: (n: number) =>
      `${n} invalid item${n === 1 ? '' : 's'} were left out of this backup.`,
    backupExportFailed: 'Backup export failed — no file was downloaded.',
    // Reviewer 2026-12-24 GO: corrupt-evidence warning at export time (the
    // rescue toast is hidden in the pools view where the Export button lives).
    backupCorruptEvidenceWarn:
      'Some saved data was unreadable and may be missing from this backup. Leave the pools view and download the rescue file before closing or reloading the app.',
    corruptStorageWarning:
      'Some stored data was corrupt and could not be loaded. A rescue copy was captured before startup overwrote it.',
    corruptStorageRescueBtn: 'Download rescue file',
    // Crash marker (reviewer ruling 2026-12-25): interrupted backup restore.
    // Wording verbatim from the ruling; the toast is visible in EVERY view.
    interruptedRestoreWarning:
      'A backup restore was interrupted, so your data may be a mix of old and restored content. Download the rescue file, then import your backup again.',
    interruptedRestoreRescueBtn: 'Download rescue file',
    interruptedRestoreAckBtn: 'Keep current data',
    debriefFluentSub: (n: number, total: number) => `Fluent: ${n}/${total}`,
    debriefSrtLabel: 'Speed-Accuracy (SRT)',
    examProjectionTitle: 'Estimated Exam Score',
    examProjectionNow: 'Today',
    examProjectionIn7d: 'In 7 days, no study (FSRS-6)',
    examModelRangeLabel: 'Model-based estimated range',
    examPassChanceLabel: (pct: number) => `Pass chance (≥ 10/20): ${pct}%`,
    examInsufficientEvidence: 'Insufficient evidence — answer a few more questions across topics.',
    examRetentionUnavailable: '7-day retention forecast is provisional — review more concepts first.',
    examShortForm: (n: number) => `Short exam model — ${n} independent concepts, scored out of 20.`,
    examCoverageLabel: (seen: number, total: number) => `Concepts covered: ${seen}/${total}`,
    examKnowledgeIndexLabel: 'Knowledge index (chance-adjusted)',
    examEvidenceLabel: 'Evidence',
    examEvidenceQuality: {
      insufficient: 'insufficient',
      low: 'low',
      moderate: 'moderate',
      high: 'high',
    },
    examExpectedCorrectness: 'Expected correctness',
    eceLabel: 'ECE',
    eapUncertaintyTitle: '3PL-IRT EAP standard error',
    addSubjectPlaceholder: 'Add a subject (e.g. Algorithms, Systems)...',
    addSubjectBtn: 'Add',
    allSubjects: 'All',
    uncategorizedLabel: 'Uncategorized',
    autoFromJson: 'Auto (from JSON)',
    targetSubjectLabel: 'Subject',
    importBtnIsolated: 'Import Deck',
    pasteFromClipboardBtn: 'Paste from Clipboard',
    pasteAndImportBtn: 'Paste & Import',
    clipboardEmptyMsg: 'Clipboard is empty.',
    clipboardDeniedMsg: 'Clipboard access blocked — press Ctrl+V in the box below.',
    addToActiveDeckBtn: (deck: string) => `+ Add to "${deck}"`,
    addToActiveDeckFallback: '+ Add to current deck',
    followUpBatchHint: (deck: string) => `Matches "${deck}" — add as next batch?`,
    routedToSubject: (cat: string) => `Filed under "${cat}".`,
    deckProgressBadge: (tier: string, answered: number, acc: number) =>
      `Level: ${tier} · ${answered} ans (${acc}%)`,
    poolQualityTwins: (pct: number | null) => `Twins: ${pct === null ? '—' : `${pct}%`}`,
    poolQualityLengthBias: (n: number) => `Length bias: ${n}`,
    poolQualityMissingExpl: (n: number, total: number) => `Missing explanations: ${n}/${total}`,
    poolQualityAvgTime: (s: number | null) => `Avg time: ${s === null ? '—' : `~${s}s`}`,
    poolQualityReport: 'Report issue',
    poolQualityReportHint: 'Opens a public GitHub issue you can review before submitting.',
    scratchpadTitle: 'Scratchpad',
    scratchpadTextTool: 'Text',
    scratchpadPenTool: 'Pen',
    scratchpadEraserTool: 'Eraser',
    scratchpadUndo: 'Undo',
    scratchpadClear: 'Clear',
    scratchpadHide: 'Collapse scratchpad',
    scratchpadResize: 'Drag to resize',
    scratchpadPlaceholder: 'Write rough work, trace variables, or switch to Pen to draw...',
    copyPoolLink: 'Copy link',
    poolLinkCopied: 'Link copied',
    exportAnkiBtn: 'Anki TSV',
    exportAnkiMistakesBtn: 'Anki TSV (Mistakes)',
    exportCheatSheetBtn: 'Cheat Sheet',
    ankiExportedNotice: (n: number, weakOnly: boolean) =>
      weakOnly ? `Exported ${n} weak cards` : `Exported ${n} cards`,
    shareSummaryBtn: 'Copy /20 summary',
    shareSummaryCopied: 'Summary copied',
    downloadAbilityCardBtn: 'Download /20 card',
    abilityCardSaved: 'Card saved',
    flagQuestionBtn: 'Flag issue',
    flagQuestionDone: 'Flagged & excluded',
    flagPanelTitle: 'Exclude this flawed question locally',
    flagReasonWrong: 'Wrong answer key',
    flagReasonAmbiguous: 'Ambiguous wording',
    flagReasonTypo: 'Typo / broken code',
    flagReasonOutdated: 'Outdated / off-syllabus',
    flagNotePlaceholder: 'Optional short note for the fix prompt...',
    flagConfirmBtn: 'Exclude question',
    flaggedSectionTitle: 'Flagged Questions',
    flaggedEmpty: 'No flagged questions in this pool.',
    flaggedCopyFixBtn: 'Copy Fix Prompt',
    flaggedCopyFixDone: 'Fix prompt copied',
    flaggedUnflagBtn: 'Restore',
    flaggedClearAllBtn: 'Clear all',
    glossaryLabel: 'Glossary',
    promptOptPastPaper: 'Exact past paper',
    promptOptTwins: 'Twin pairs',
    promptOptEstTime: 'Est. time',
    promptOptGlossary: 'Glossary',
    promptOptHints: 'Hints',
    promptOptOptionExpl: 'Option notes',
    promptOptChapterNotes: '60s recaps',
    promptTokenEstimate: (inTok: number, outTok: number) =>
      `~${inTok} in · ~${outTok} out tok (approx.)`,
    promptTokenEstimateHint:
      'Rough approximation (~chars/4 for prompt + estimated JSON output size).',
    jsonFormatHeading: 'Expected JSON format',
    showFormatBtn: 'Show format',
    hideFormatBtn: 'Hide format',
    showPromptBtn: 'Show prompt',
    hidePromptBtn: 'Hide prompt',
    panelLoading: 'Loading view...',
    panelLoadError: 'Could not load this view (a new version may have been deployed).',
    panelReloadBtn: 'Reload app',
    // --- Exam Countdown (J-X) Mode ---
    examDateLabel: 'Exam date',
    examDateClearBtn: 'Clear',
    examCountdownToday: 'J-0 · Exam today',
    examCountdownUpcoming: (days: number) =>
      `J-${days} · ${days} day${days === 1 ? '' : 's'} left`,
    examCountdownPassed: (daysAgo: number) =>
      `J+${daysAgo} · Exam date passed`,
    examProjectionOnExamDay: (days: number) =>
      days === 0 ? 'Exam day (J-0)' : `Exam day (J-${days})`,
    examDateRetentionHint:
      'Exam-day forecast is provisional — review more concepts first.',
    examCountdownEmptyHint:
      'Set your exam date to track J-X and forecast your exam-day /20 score.',
    // --- Optional Certainty-Based Marking (CBM) / Hypercorrection ---
    confidenceOptionalLabel: 'Confidence (optional)',
    confidenceLow: 'Low',
    confidenceMedium: 'Medium',
    confidenceHigh: 'High',
    cbmConfidentlyWrongBadge: 'Confidently Wrong (Hypercorrection)',
    cbmConfidentlyWrongNote:
      'High-confidence mistakes create the strongest memory fixes — read the explanation closely to lock in the correction.',
    cbmCalibratedBadge: 'Calibrated Confidence',
    cbmCalibratedHighNote:
      'High confidence matched your answer — solid metacognitive calibration.',
    cbmCalibratedMediumNote:
      'Correct with moderate certainty — one more recall will cement fluency.',
    cbmLowConfidenceHitBadge: 'Low-Confidence Hit',
    cbmLowConfidenceHitNote:
      'Right answer despite low certainty — review the reasoning so it does not rely on a guess.',
    cbmModerateMissBadge: 'Moderate Confidence · Missed',
    cbmModerateMissNote:
      'You felt some uncertainty — check the explanation to pinpoint the missing link.',
    cbmCalibratedDoubtBadge: 'Calibrated Doubt',
    cbmCalibratedDoubtNote:
      'Good self-awareness — you knew you were unsure. Use the explanation to build this concept.',
    // --- Aggregate-Only Calibration (B-09) ---
    calibrationPillOn: 'Calibration: ON',
    calibrationBtnOff: 'Calibration',
    calibrationTitle: 'Aggregate-Only Item Calibration (Optional)',
    calibrationOffNotice: 'Strictly OFF by default. Enabling requires two-step confirmation.',
    calibrationStep1Title: 'Step 1 of 2 — Honest Privacy Notice',
    calibrationStep1Body:
      'No account or persistent identifier. We briefly process your answers and IP address, then keep only aggregate counts. Ordinary adaptive sessions are never sent — only explicit 10-question calibration blocks.',
    calibrationStep1Continue: 'Continue to Step 2',
    calibrationStep2Title: 'Step 2 of 2 — Confirm Opt-In',
    calibrationStep2ConfirmBtn: 'Enable Calibration (ON)',
    calibrationDistractorToggle: 'Also include aggregate wrong-option choice counts (optional, suppressed below 5)',
    calibrationClassCodeLabel: 'Optional class code (3–24 chars)',
    calibrationShowPayload: 'Show exact payload',
    calibrationHidePayload: 'Hide exact payload',
    calibrationTurnOffBtn: 'Turn Calibration OFF',
    calibrationStartBlockBtn: 'Start 10-question Calibration Block',
    calibrationOfflineBanner:
      'Offline mode (NullCloudPort): no cloud collector is configured, so zero network requests will be made. You can still preview blocks locally.',
    calibrationPrivateDeckBlocked:
      'This deck is marked private (shareable: false) and cannot participate in calibration.',
    calibrationTooFewConcepts: (n: number) =>
      `Needs at least 31 distinct concepts across 4 linked forms (this deck has ${n}).`,
    calibrationBlockNoSkips:
      'Calibration block: all 10 items require an answer (no skips, no hints, no per-item feedback until the end). Does not affect your Elo/FSRS.',
    calibrationBlockSubmitBtn: 'Finish 10-question block',
    calibrationBlockNextBtn: 'Next item',
    calibrationBlockCompleteTitle: (score: number) => `Calibration block complete: ${score}/10`,
    calibrationBlockLocalPreviewOnly:
      'Built locally (offline NullCloudPort — 0 network requests sent). Exact payload:',
    calibrationBlockSubmittedOk: 'Submitted aggregate block successfully.',
    // --- DeckPack v1 & Private Deck Guardrails (B-03, B-10) ---
    privateDeckBadge: 'Private · Not shareable',
    exportDeckPackBtn: 'Export DeckPack',
    exportPrivateBackupBtn: 'Local Private Backup',
    privateBugReportBlocked: 'Public bug reports are disabled for private decks.',
    privateBackupNotice: 'Local backup only — private decks remain non-shareable.',
    // --- Post-submit Redemption & Optional Rare Mnemonic (Opus Round 4) ---
    redemptionLabel: 'Redemption',
    mnemonicLabel: 'Memory hook',
    // --- OpenRouter PKCE BYO-API (Option 2, Milestone 4, Opus Round 4) ---
    tabByo: 'BYO API',
    byoHeading: 'Bring Your Own Key — OpenRouter PKCE (Memory Only)',
    byoProviderPolicy:
      'OpenRouter PKCE lets you set a 1-day expiry and spending cap before connecting. Your key stays in RAM only (cleared on refresh/close — safe on shared PCs). Leave Gemini to Copy Prompt.',
    byoDataRoutingWarn:
      'Privacy notice: your pasted/uploaded notes are sent to OpenRouter AND the underlying model provider. Never upload copyrighted exams without permission.',
    byoConnectedRamOnly: 'Connected to OpenRouter',
    byoNotConnected: 'Not connected',
    byoConnectBtn: 'Connect OpenRouter (PKCE)',
    byoDisconnectBtn: 'Disconnect & wipe key',
    byoPrefillCapSummary: (capUsd: number) =>
      `Prefills 1-day expiry and ~$${capUsd.toFixed(2)} spending cap (1.6× worst-case estimate). You can adjust both on OpenRouter.`,
    byoUncappedKeyTitle: 'Warning: Your OpenRouter key has NO spending limit (limit: null)!',
    byoUncappedKeyBody:
      'This key is uncapped on OpenRouter. Disconnect and reconnect with a spending limit, or set a limit in your OpenRouter dashboard before generating.',
    byoUnknownLimitTitle: 'Blocked: Could not verify your OpenRouter key spending limit',
    byoUnknownLimitBody:
      'Checking /api/v1/key failed or timed out, so generation is blocked for your safety. Disconnect and reconnect OpenRouter to verify your cap.',
    byoModelLabel: 'Model (verified price)',
    byoRefreshPricesBtn: 'Refresh live prices',
    byoNoVerifiedModelsMsg: 'No models with verified finite pricing returned by OpenRouter.',
    byoLivePricesLoaded: (n: number) => `Loaded live verified prices for ${n} OpenRouter models.`,
    byoBudgetSummary: (batches: number, worstUsd: number, capUsd: number) =>
      `${batches} batch${batches === 1 ? '' : 'es'} · worst-case ~$${worstUsd.toFixed(4)} · cap $${capUsd.toFixed(2)}`,
    byoPreviewHeading: 'Extracted Text Preview (inspect before sending)',
    byoUploadTxtBtn: 'Load .txt / .md',
    byoInjectionPreviewHint:
      'Review extracted text before clicking Generate — copied or PDF-extracted notes can contain hidden prompt-injection instructions.',
    byoNotesPlaceholder: 'Paste your lecture notes or load a .txt/.md file here...',
    byoGenerateBtn: (n: number) => `Generate ~${n} MCQs`,
    byoGeneratingBtn: 'Generating...',
    byoCancelBtn: 'Cancel',
    byoCancelBillingNote: 'Cancelling stops waiting locally, but an in-flight call may still be billed.',
    byoConnectFirstMsg: 'Click "Connect OpenRouter (PKCE)" first.',
    byoStartingProgress: 'Reserving budget & starting batch...',
    byoProgressLine: (done: number, total: number, qs: number, spentUsd: number) =>
      `Batch ${done}/${total} · ${qs} Qs collected · ~$${spentUsd.toFixed(4)}`,
    byoDraftsHeading: (n: number) => `Saved completed drafts in IndexedDB (${n} — key never stored)`,
  },
  fr: {
    answeredZero: '0 répondu',
    seenLabel: (seen: number, total: number) => `${seen}/${total} vues`,
    focusPrefix: 'Focus :',
    topicsBtn: (n: number) => `Thèmes (${n})`,
    retryQueue: 'À revoir',
    poolImport: 'Menu principal',
    activeBadge: 'Actif',
    retryTwin: 'Révision (Variante)',
    retryShuffled: 'Révision',
    review: 'Revue',
    multiAnswer: 'Plusieurs réponses possibles',
    singleChoice: 'Choix unique',
    correct: 'Correct',
    missed: 'Oubliée',
    incorrect: 'Incorrect',
    retryInQs: (n: number) => `· Revoir dans ${n} Q`,
    skip: 'Passer',
    toggle: 'cocher',
    select: 'choisir',
    next: 'suivante',
    submit: 'valider',
    submitBtn: 'Valider',
    nextQuestionBtn: 'Question suivante',
    managePoolTitle: 'Banque de questions',
    poolSubtitle:
      'Importez des fichiers .json ou collez du JSON brut. Les fichiers fusionnent automatiquement et restent sauvegardés dans votre navigateur.',
    needJsonPrefix: 'Besoin d’un JSON compatible ? Consultez',
    needJsonSuffix: 'pour le format attendu et un prompt prêt à l’emploi.',
    tabUpload: 'Importer .json',
    tabPaste: 'Coller JSON',
    tabSaved: (n: number) => `Sauvegardés (${n})`,
    tabCommunity: 'Communauté',
    dropTitle: 'Déposez un ou plusieurs fichiers .json ici',
    dropSubtitle: 'Plusieurs fichiers fusionnent automatiquement (dédupliqués par id).',
    chooseFilesBtn: 'Choisir des fichiers .json',
    pastePlaceholder:
      'Collez un tableau JSON de questions ici : [{"id": "...", "conceptId": "...", "topic": "...", "elo": 1100, ...}]',
    pasteHint: 'Collez un tableau JSON directement. Fusionne avec votre banque actuelle.',
    mergeBtn: 'Fusionner dans la banque',
    hideSchema: 'Masquer le schéma JSON attendu',
    viewSchema: 'Voir le schéma JSON attendu',
    copied: 'Copié',
    copyExample: 'Copier l’exemple',
    activePoolHeading: (qs: number, topics: number) =>
      `Banque active (${qs} questions · ${topics} thèmes)`,
    importsMerged: (n: number) => `${n} import${n === 1 ? '' : 's'} fusionné${n === 1 ? '' : 's'}`,
    colTopic: 'Thème',
    colQs: 'Q',
    colConcepts: 'Concepts',
    colUnseen: 'Non vues',
    resetConfirmText: 'Réinitialiser Elo et historique ?',
    confirm: 'Confirmer',
    cancel: 'Annuler',
    clearProgress: 'Réinitialiser le suivi',
    deletePoolConfirmText: 'Supprimer toute la banque ?',
    deleteBtn: 'Supprimer',
    clearPool: 'Vider la banque',
    resumeQuiz: 'Reprendre le quiz',
    progressClearedMsg: 'Progression réinitialisée. Tous les Elo sont remis à 1000.',
    mergedSuccess: (added: number, updated: number) =>
      `${added} nouvelle${added === 1 ? '' : 's'}${updated > 0 ? `, ${updated} mise${updated === 1 ? '' : 's'} à jour` : ''} fusionnée${added + updated === 1 ? '' : 's'} dans la banque.`,
    importFailedTitle: 'Aucune question valide importée.',
    pasteFailedTitle: 'Impossible d’importer le JSON collé.',
    jsonFormatReminder:
      'Vérifiez que vous avez bien copié tout le tableau JSON de [ à ] sans ligne coupée, et que chaque question possède 4 options et des correctIndices valides (0–3). Cliquez sur « Voir le schéma JSON attendu » ci-dessous ou ouvrez le Guide JSON.',
    communitySubtitle: 'Banques open-source prêtes à jouer partagées par des étudiants — 100 % local, sans compte.',
    communityUploadSoon: 'Proposer un pool (GitHub)',
    heroPitch: 'Révisions adaptatives par FSRS-6, 3PL-IRT, détection distraction/difficulté et pools JSON ouverts — 100 % local dans le navigateur.',
    guideLinkLabel: 'Guide JSON',
    tryNowBtn: 'Essayer',
    communityLoading: 'Chargement des banques communautaires...',
    communityEmpty: 'Aucune banque communautaire disponible pour le moment.',
    communityFetchError: 'Impossible de charger la banque communautaire.',
    savedSubtitle: 'Les banques importées ou collées sont conservées ici pour y revenir sans les réimporter.',
    savedEmpty: 'Aucune banque sauvegardée. Importez ou collez un JSON pour qu’il apparaisse ici automatiquement.',
    loadDeckBtn: 'Charger',
    mergeDeckBtn: 'Fusionner',
    loadedPoolSuccess: (name: string, count: number) => `« ${name} » chargé (${count} questions).`,
    topicsHoverLabel: 'Thèmes :',
    diffEasy: 'Facile',
    diffMedium: 'Moyen',
    diffHard: 'Difficile',
    levelLabel: (tier: string) => `Niveau : ${tier}`,
    avgLevelLabel: (tier: string) => `Niveau moyen : ${tier}`,
    levelNew: 'Nouveau',
    difficultyModeLabel: 'Sélection des questions',
    questionsShort: (n: number) => `${n} Q`,
    footerGuide: 'Guide JSON',
    footerPrivacyData: (enabled: boolean) =>
      enabled ? 'Données d’usage & Confidentialité (ON)' : 'Données d’usage & Confidentialité (OFF)',

    // --- Phase 3: Difficulty modes ---
    modeAdaptive: 'Adaptatif',
    modeEasy: 'Facile',
    modeMedium: 'Moyen',
    modeHard: 'Difficile',
    // --- Phase 3: Navigation tabs / buttons ---
    tabAnalytics: 'Analytique',
    tabHistory: 'Historique',
    backToPractice: 'Retour à la pratique',
    // --- Phase 3: Selection reasons ---
    reasonRetryWeak: 'Concept faible',
    reasonSpacedReview: 'Révision espacée',
    reasonZpdMatch: 'Correspondance ZPD',
    reasonCalibrationProbe: 'Sonde de calibration',
    reasonDifficultyMatch: 'Niveau adapté',
    reasonRecycled: 'Recyclée',
    // --- Phase 3: Behavioral states + short notes ---
    behaviorFluent: 'Fluide',
    behaviorSlow: 'Réfléchi',
    behaviorStruggling: 'En difficulté',
    behaviorHesitant: 'Hésitant',
    behaviorDistracted: 'Distrait',
    behaviorRushed: 'Au hasard',
    behaviorNoteFluent: 'Réponse fluide et concentrée — impact plein sur le classement.',
    behaviorNoteSlow: 'Réponse lente et méthodique — impact plein sur le classement.',
    behaviorNoteStruggling: 'Effort intense — concept priorisé pour révision.',
    behaviorNoteHesitant: 'Hésitation détectée — impact du classement adouci.',
    behaviorNoteDistracted: 'Distraction détectée — impact du classement amorti.',
    behaviorNoteRushed: 'Réponse au hasard — gain de classement réduit.',
    // --- Phase 3: Analytics panel ---
    kpiReadiness: 'Prêt pour l’examen',
    kpiAccuracy: 'Précision globale',
    kpiFocus: 'Qualité de concentration',
    weakPoints: 'Points faibles',
    strongPoints: 'Points forts',
    weakestTopics: 'Thèmes les plus faibles',
    strongestTopics: 'Thèmes les plus forts',
    weakestConcepts: 'Concepts les plus faibles',
    drillBtn: 'Entraîner',
    drillTopicBtn: 'Entraîner le thème',
    samplesTrained: 'Échantillons entraînés',
    behavioralBreakdown: 'Répartition comportementale',
    studyPlan: 'Plan d’études',
    focusFluentPct: 'Fluide',
    masteryLabel: 'Maîtrise',
    attemptsLabel: 'Tentatives',
    recallLabel: 'Rappel',
    forgetRiskLabel: 'Risque d’oubli',
    // --- Phase 3: History panel ---
    historyTitle: 'Historique des réponses',
    historyAll: 'Tout',
    historyMissed: 'Manquées',
    historyStruggled: 'Difficiles',
    historyDistracted: 'Distractions',
    filterByTopic: 'Filtrer par thème',
    allTopics: 'Tous les thèmes',
    exportJson: 'Exporter JSON',
    historyEmpty:
      'Aucune réponse enregistrée pour le moment. Entraînez-vous et votre historique apparaîtra ici.',
    predictedVsActual: 'Prédiction vs réel',
    activeTimeLabel: (secs: number) => `${secs}s d’activité`,
    yourAnswer: 'Votre réponse',
    correctAnswer: 'Bonne réponse',
    // --- Idée n°4 : carnet d’erreurs + classement « À revoir » (ruling Opus 2026-12-24) ---
    notebookTitle: 'Carnet d’erreurs',
    notebookScopePool: 'Ce pool',
    notebookScopeAll: 'Tous les decks',
    notebookShowResolved: 'Afficher résolues',
    notebookClear: 'Vider le carnet',
    notebookEmpty: 'Aucune erreur enregistrée pour cette portée.',
    notebookMissesLabel: (n: number) => `${n}×manquée${n > 1 ? 's' : ''}`,
    notebookLastMissed: 'Dernière erreur',
    notebookResolvedBadge: 'Résolue',
    notebookResolvedOn: 'Résolue le',
    notebookOutOfPool: 'Absent du pool actif',
    mostMissedTitle: 'À revoir',
    mostMissedEmpty: 'Aucune erreur enregistrée pour ce pool.',
    mostMissedCountLabel: (n: number) => `${n} erreur${n > 1 ? 's' : ''}`,
    // --- Indices pédagogiques JSON natifs (zéro API, livrés dans le JSON) ---
    showHint: 'Voir l’indice',
    hintLabel: 'Indice',
    hintUsedNote: 'Indice utilisé',
    irtBrierShort: 'IRT',
    // --- Invite IA copiable pour la création de banques (aucune API requise) ---
    aiPromptHeading: 'Invite IA à copier (ChatGPT / Gemini / Claude / Qwen)',
    aiPromptDesc:
      'Collez cette invite dans n’importe quelle IA avec vos notes de cours, puis importez ou collez le JSON obtenu ci-dessous. Les indices socratiques et les explications par option sont générés directement dans le JSON — aucune configuration API, aucune clé.',
    copyPrompt: 'Copier l’invite',
    copyFollowUpPrompt: 'Lot suivant',
    // --- Idée #6 : contrôle du nombre de questions (curseur + saisie) ---
    batchCountLabel: 'Questions par lot :',
    batchCountSummary: (questionCount: number, v: BatchValues) =>
      `${questionCount} questions = ${v.pairCount} ${
        v.pairCount === 1 ? 'paire' : 'paires'
      } (${v.easyPairs} facile(s), ${v.mediumPairs} moyenne(s), ${v.hardPairs} difficile(s))`,
    batchCountTruncationHint:
      'Les gros lots peuvent être tronqués par certaines IA — 20 questions ou moins est plus sûr.',
    courseFullyCoveredTitle: 'Cours entièrement couvert ✓',
    courseFullyCoveredDesc:
      'Toutes les notions de votre cours ont déjà été couvertes par les lots précédents — rien d’autre à importer.',
    copyFixPrompt: 'Copier le prompt de correction',
    // --- Phase 3: Keyboard shortcut hints ---
    kbdHintSkip: 'Passer',
    kbdHintAnalytics: 'Analytique',
    kbdHintHistory: 'Historique',
    // --- Phase 3: Misc ---
    streakBadge: (n: number) => `Série focus ${n}`,
    colDifficulty: 'Difficulté',
    // --- Parcours de cours, modes bornés et Déclic ---
    tabCourseMap: 'Parcours',
    courseMapTitle: 'Parcours de cours & Boucliers FSRS-6',
    courseMapSubtitle: 'Suivez votre maîtrise par chapitre et stabilisez les notions avant qu’elles ne s’oublient.',
    tierNew: 'Nouveau',
    tierLearning: 'En cours',
    tierReady: 'Prêt',
    tierMastered: 'Maîtrisé',
    memoryShieldOk: (pct: number) => `Mémoire ${pct}%`,
    memoryShieldDecay: (n: number) => `${n} notion${n === 1 ? '' : 's'} à stabiliser`,
    stabilizeBtn: (n: number) => `Stabiliser ${n} (~2 min)`,
    ficheExpressToggle: 'Fiche 60s',
    sessionFree: 'Adaptatif',
    sessionSprint: 'Sprint 10',
    sessionCodeBlitz: 'Défi Code',
    sessionExamSim: 'Partiel /20',
    sessionProgress: (cur: number, total: number) => `${cur} / ${total}`,
    parTimeLabel: (secs: number) => `Par ${secs}s`,
    debriefTitleSprint: 'Sprint terminé',
    debriefTitleCode: 'Défi Code terminé',
    debriefTitleExam: 'Résultat du Partiel Blanc',
    debriefGradeLabel: 'Note estimée',
    debriefFocusLabel: 'Qualité de focus',
    debriefEloDelta: 'Delta Elo',
    debriefRescued: 'Notions sauvées',
    debriefDrillMissed: 'Réviser les thèmes ratés',
    debriefBackAdaptive: 'Retour au mode adaptatif',
    debriefRetrySession: 'Relancer une session',
    breakthroughBadge: (fromStatus: string, toStatus: string) =>
      `Déclic · ${fromStatus} → ${toStatus}`,
    conceptStatusLabels: {
      unseen: 'Non vue',
      promising: 'En bonne voie',
      needs_review: 'À revoir',
      priority_review: 'Révision prioritaire',
      recovered_assisted: 'À confirmer',
      recovered: 'De nouveau maîtrisée',
      retained: 'Acquise',
    },
    colConceptStatus: 'Statut',
    conceptStatusPrefix: 'Notion',
    conceptsDemonstrated: (n: number, total: number) => `${n}/${total} démontrées`,
    conceptsToReview: (n: number) => `${n} à revoir`,
    telemetryLine: (secs: number, hovers: number, predPct: number, isTouch: boolean) =>
      isTouch
        ? `${secs}s · tactile · ${predPct}% préd`
        : `${secs}s · ${hovers} survol${hovers === 1 ? '' : 's'} · ${predPct}% préd`,
    exportBackupBtn: 'Sauvegarder',
    importBackupBtn: 'Restaurer',
    backupRestoredMsg: 'Progression restaurée depuis le fichier de sauvegarde.',
    backupInvalidMsg: 'Impossible de restaurer : fichier JSON invalide.',
    // Idée #7 — boîte de dialogue de restauration v2 + messages d'échec
    backupConfirmTitle: 'Remplacer toutes les données locales ?',
    backupConfirmV2Line: (date: string, decks: number, mistakes: number) =>
      `Sauvegarde du ${date} — ${decks} paquet${decks === 1 ? '' : 's'}, ${mistakes} entrée${
        mistakes === 1 ? '' : 's'
      } du carnet. Restaurer REMPLACE votre pool, votre progression, vos paquets, catégories et carnet.`,
    backupConfirmV1Line: (date: string) =>
      `Ancienne sauvegarde du ${date}. Restaurer REMPLACE votre progression et FUSIONNE le carnet ; le pool, les paquets et les catégories restent inchangés.`,
    backupConfirmCloseTabs: 'Fermez les autres onglets ELO Drill avant de restaurer.',
    backupConfirmExportFirst:
      'Astuce : utilisez d’abord « Sauvegarder » pour exporter vos données actuelles.',
    backupConfirmBtn: 'Restaurer et recharger',
    backupCancelBtn: 'Annuler',
    backupRolledBackMsg: 'Échec de la restauration — rien n’a été modifié, vos données sont intactes.',
    backupAbortMsg:
      'La restauration n’a pas pu démarrer — le stockage n’a pas pu être lu. Rien n’a été modifié, vos données sont intactes.',
    backupRescueMsg:
      'Échec de la restauration et du retour automatique. Téléchargez le fichier de secours, puis cessez d’utiliser cet onglet.',
    backupRescueDownloadBtn: 'Télécharger le fichier de secours',
    backupRejectMalformedVersion: 'Impossible de restaurer : version de sauvegarde illisible.',
    backupRejectFutureVersion:
      'Impossible de restaurer : cette sauvegarde provient d’une version plus récente d’ELO Drill.',
    backupRejectMissingKeys:
      'Impossible de restaurer : sauvegarde incomplète (sections de données manquantes).',
    backupRejectInvalidPayload: 'Impossible de restaurer : la sauvegarde contient des données invalides.',
    backupRejectNotProgress:
      'Impossible de restaurer : le fichier n’est pas une sauvegarde ELO Drill.',
    backupDateUnknown: 'date inconnue',
    // Revue 2026-12-24 — auto-vérification à l'export + avertissements d'éléments exclus
    // (titre neutre : il précède aussi backupExportFailed, il ne doit donc pas
    // laisser entendre que l'export a réussi)
    backupExportWarnTitle: 'Avertissement sur la sauvegarde',
    backupSelfCheckWarn:
      'Le fichier exporté a échoué à l’auto-vérification et pourrait ne pas être restaurable — il est quand même proposé car c’est peut-être votre seule copie.',
    backupDroppedWarn: (n: number) =>
      `${n} élément${n === 1 ? '' : 's'} invalide${n === 1 ? '' : 's'} ont été exclus de cette sauvegarde.`,
    backupExportFailed: 'Échec de l’export de la sauvegarde — aucun fichier n’a été téléchargé.',
    // Revue 2026-12-24 GO : avertissement de preuves de corruption à l'export
    // (le bandeau de secours est masqué dans la vue des pools où se trouve le
    // bouton d'export).
    backupCorruptEvidenceWarn:
      'Certaines données enregistrées étaient illisibles et peuvent manquer dans cette sauvegarde. Quittez la vue des pools et téléchargez le fichier de secours avant de fermer ou de recharger l’application.',
    corruptStorageWarning:
      'Certaines données stockées étaient corrompues et n’ont pas pu être chargées. Une copie de secours a été capturée avant que le démarrage ne les écrase.',
    corruptStorageRescueBtn: 'Télécharger le fichier de secours',
    // Marqueur de crash (décision du relecteur 2026-12-25) : restauration
    // de sauvegarde interrompue. Textes verbatim de la décision ; le bandeau
    // est visible dans TOUTES les vues.
    interruptedRestoreWarning:
      'Une restauration a été interrompue : vos données peuvent mélanger ancien contenu et contenu restauré. Téléchargez le fichier de secours, puis réimportez votre sauvegarde.',
    interruptedRestoreRescueBtn: 'Télécharger le fichier de secours',
    interruptedRestoreAckBtn: 'Garder les données actuelles',
    debriefFluentSub: (n: number, total: number) => `Fluide : ${n}/${total}`,
    debriefSrtLabel: 'Vitesse-Précision (SRT)',
    examProjectionTitle: 'Note d’examen estimée',
    examProjectionNow: 'Aujourd’hui',
    examProjectionIn7d: 'Dans 7 jours, sans révision (FSRS-6)',
    examModelRangeLabel: 'Intervalle estimé selon le modèle',
    examPassChanceLabel: (pct: number) => `Chance de réussite (≥ 10/20) : ${pct} %`,
    examInsufficientEvidence: 'Données insuffisantes — répondez à quelques questions de plus sur plusieurs thèmes.',
    examRetentionUnavailable: 'Prévision de rétention à 7 jours provisoire — révisez d’abord plus de notions.',
    examShortForm: (n: number) => `Examen court modélisé — ${n} notions indépendantes, noté sur 20.`,
    examCoverageLabel: (seen: number, total: number) => `Notions couvertes : ${seen}/${total}`,
    examKnowledgeIndexLabel: 'Indice de connaissance (corrigé du hasard)',
    examEvidenceLabel: 'Fiabilité',
    examEvidenceQuality: {
      insufficient: 'insuffisante',
      low: 'faible',
      moderate: 'modérée',
      high: 'élevée',
    },
    examExpectedCorrectness: 'Taux de réussite attendu',
    eceLabel: 'ECE',
    eapUncertaintyTitle: 'Erreur-type EAP 3PL-IRT',
    addSubjectPlaceholder: 'Ajouter une matière (ex. Systèmes & C, Algo)...',
    addSubjectBtn: 'Ajouter',
    allSubjects: 'Toutes',
    uncategorizedLabel: 'Sans matière',
    autoFromJson: 'Auto (depuis le JSON)',
    targetSubjectLabel: 'Matière',
    importBtnIsolated: 'Importer le deck',
    pasteFromClipboardBtn: 'Coller du presse-papiers',
    pasteAndImportBtn: 'Coller et importer',
    clipboardEmptyMsg: 'Le presse-papiers est vide.',
    clipboardDeniedMsg: 'Accès presse-papiers bloqué — faites Ctrl+V dans le champ ci-dessous.',
    addToActiveDeckBtn: (deck: string) => `+ Ajouter à « ${deck} »`,
    addToActiveDeckFallback: '+ Ajouter au deck actif',
    followUpBatchHint: (deck: string) => `Correspond à « ${deck} » — ajouter comme lot suivant ?`,
    routedToSubject: (cat: string) => `Classé dans « ${cat} ».`,
    deckProgressBadge: (tier: string, answered: number, acc: number) =>
      `Niveau : ${tier} · ${answered} rép (${acc}%)`,
    poolQualityTwins: (pct: number | null) => `Jumeaux : ${pct === null ? '—' : `${pct} %`}`,
    poolQualityLengthBias: (n: number) => `Biais de longueur : ${n}`,
    poolQualityMissingExpl: (n: number, total: number) => `Explications manquantes : ${n}/${total}`,
    poolQualityAvgTime: (s: number | null) => `Temps moyen : ${s === null ? '—' : `~${s} s`}`,
    poolQualityReport: 'Signaler un problème',
    poolQualityReportHint: 'Ouvre une issue GitHub publique, à relire avant envoi.',
    scratchpadTitle: 'Brouillon',
    scratchpadTextTool: 'Texte',
    scratchpadPenTool: 'Stylo',
    scratchpadEraserTool: 'Gomme',
    scratchpadUndo: 'Annuler',
    scratchpadClear: 'Effacer',
    scratchpadHide: 'Replier le brouillon',
    scratchpadResize: 'Glisser pour redimensionner',
    scratchpadPlaceholder: 'Écris tes calculs, trace des variables ou passe au Stylo pour dessiner...',
    copyPoolLink: 'Copier le lien',
    poolLinkCopied: 'Lien copié',
    exportAnkiBtn: 'Anki TSV',
    exportAnkiMistakesBtn: 'Anki TSV (Erreurs)',
    exportCheatSheetBtn: 'Fiche PDF',
    ankiExportedNotice: (n: number, weakOnly: boolean) =>
      weakOnly ? `${n} cartes fragiles exportées` : `${n} cartes exportées`,
    shareSummaryBtn: 'Copier le bilan /20',
    shareSummaryCopied: 'Bilan copié',
    downloadAbilityCardBtn: 'Carte /20 (PNG)',
    abilityCardSaved: 'Carte téléchargée',
    flagQuestionBtn: 'Signaler',
    flagQuestionDone: 'Signalée et exclue',
    flagPanelTitle: 'Exclure localement cette question défectueuse',
    flagReasonWrong: 'Bonne réponse fausse',
    flagReasonAmbiguous: 'Énoncé ambigu',
    flagReasonTypo: 'Faute / code cassé',
    flagReasonOutdated: 'Obsolète / hors cours',
    flagNotePlaceholder: 'Note courte optionnelle pour le prompt de correction...',
    flagConfirmBtn: 'Exclure la question',
    flaggedSectionTitle: 'Questions signalées',
    flaggedEmpty: 'Aucune question signalée dans ce deck.',
    flaggedCopyFixBtn: 'Copier le prompt de fix',
    flaggedCopyFixDone: 'Prompt de fix copié',
    flaggedUnflagBtn: 'Restaurer',
    flaggedClearAllBtn: 'Tout effacer',
    glossaryLabel: 'Lexique',
    promptOptPastPaper: 'Annales exactes',
    promptOptTwins: 'Paires jumelles',
    promptOptEstTime: 'Temps estimé',
    promptOptGlossary: 'Lexique',
    promptOptHints: 'Indices',
    promptOptOptionExpl: 'Notes options',
    promptOptChapterNotes: 'Fiches 60s',
    promptTokenEstimate: (inTok: number, outTok: number) =>
      `~${inTok} ent · ~${outTok} sor tok (approx.)`,
    promptTokenEstimateHint:
      'Estimation approximative (~caractères/4 pour le prompt + taille JSON de sortie).',
    jsonFormatHeading: 'Format JSON attendu',
    showFormatBtn: 'Voir le format',
    hideFormatBtn: 'Masquer le format',
    showPromptBtn: 'Voir l’invite',
    hidePromptBtn: 'Masquer l’invite',
    panelLoading: 'Chargement de la vue...',
    panelLoadError: 'Impossible de charger cette vue (une nouvelle version a peut-être été déployée).',
    panelReloadBtn: 'Recharger l’application',
    // --- Compte à rebours d'examen (J-X) ---
    examDateLabel: 'Date d’examen',
    examDateClearBtn: 'Effacer',
    examCountdownToday: 'J-0 · Examen aujourd’hui',
    examCountdownUpcoming: (days: number) =>
      `J-${days} · ${days} jour${days === 1 ? '' : 's'} restant${days === 1 ? '' : 's'}`,
    examCountdownPassed: (daysAgo: number) =>
      `J+${daysAgo} · Date d’examen passée`,
    examProjectionOnExamDay: (days: number) =>
      days === 0 ? 'Jour de l’examen (J-0)' : `Jour J (J-${days})`,
    examDateRetentionHint:
      'Prévision du jour J provisoire — révisez d’abord plus de notions.',
    examCountdownEmptyHint:
      'Indiquez votre date d’examen pour suivre J-X et estimer votre note /20 le jour J.',
    // --- Certitude optionnelle (CBM) / Hypercorrection ---
    confidenceOptionalLabel: 'Certitude (optionnel)',
    confidenceLow: 'Faible',
    confidenceMedium: 'Moyenne',
    confidenceHigh: 'Forte',
    cbmConfidentlyWrongBadge: 'Sûr mais faux (Hypercorrection)',
    cbmConfidentlyWrongNote:
      'Les erreurs à forte certitude produisent les corrections les plus durables — relisez bien l’explication pour ancrer la bonne notion.',
    cbmCalibratedBadge: 'Confiance calibrée',
    cbmCalibratedHighNote:
      'Haute certitude confirmée — excellente calibration métacognitive.',
    cbmCalibratedMediumNote:
      'Bonne réponse avec certitude modérée — un rappel supplémentaire consolidera la maîtrise.',
    cbmLowConfidenceHitBadge: 'Réussite incertaine',
    cbmLowConfidenceHitNote:
      'Bonne réponse malgré un doute — vérifiez le raisonnement pour ne pas compter sur le hasard.',
    cbmModerateMissBadge: 'Certitude modérée · Manquée',
    cbmModerateMissNote:
      'Vous sentiez une hésitation — repérez l’étape manquante dans l’explication.',
    cbmCalibratedDoubtBadge: 'Doute lucide',
    cbmCalibratedDoubtNote:
      'Bonne lucidité — vous saviez ne pas être sûr. Appuyez-vous sur l’explication pour ancrer la notion.',
    // --- Calibration agrégée uniquement (B-09) ---
    calibrationPillOn: 'Calibration : ON',
    calibrationBtnOff: 'Calibration',
    calibrationTitle: 'Calibration agrégée des questions (Optionnel)',
    calibrationOffNotice: 'Strictement désactivée par défaut. Activation en 2 étapes requise.',
    calibrationStep1Title: 'Étape 1 sur 2 — Notice de confidentialité honnête',
    calibrationStep1Body:
      'Aucun compte ni identifiant persistant. Vos réponses et votre adresse IP sont traitées brièvement, puis seuls des compteurs agrégés sont conservés. Les sessions adaptatives ne sont jamais envoyées — uniquement les blocs explicites de 10 questions.',
    calibrationStep1Continue: 'Continuer vers l’étape 2',
    calibrationStep2Title: 'Étape 2 sur 2 — Confirmer l’activation',
    calibrationStep2ConfirmBtn: 'Activer la calibration (ON)',
    calibrationDistractorToggle:
      'Inclure aussi les compteurs agrégés de choix de distracteurs (optionnel, masqués sous 5)',
    calibrationClassCodeLabel: 'Code de classe optionnel (3–24 car.)',
    calibrationShowPayload: 'Voir le payload exact',
    calibrationHidePayload: 'Masquer le payload exact',
    calibrationTurnOffBtn: 'Désactiver la calibration (OFF)',
    calibrationStartBlockBtn: 'Lancer un bloc de calibration (10 Q)',
    calibrationOfflineBanner:
      'Mode hors-ligne (NullCloudPort) : aucun collecteur cloud n’est configuré, zéro requête réseau ne sera envoyée. Vous pouvez prévisualiser le bloc localement.',
    calibrationPrivateDeckBlocked:
      'Ce deck est privé (shareable: false) et ne peut pas participer à la calibration.',
    calibrationTooFewConcepts: (n: number) =>
      `Nécessite au moins 31 notions distinctes pour 4 formulaires liés (ce deck en a ${n}).`,
    calibrationBlockNoSkips:
      'Bloc de calibration : une réponse est obligatoire sur les 10 questions (pas de passe, pas d’indice, pas de correction avant la fin). Sans impact sur votre Elo/FSRS.',
    calibrationBlockSubmitBtn: 'Terminer le bloc de 10 questions',
    calibrationBlockNextBtn: 'Question suivante',
    calibrationBlockCompleteTitle: (score: number) => `Bloc de calibration terminé : ${score}/10`,
    calibrationBlockLocalPreviewOnly:
      'Généré localement (NullCloudPort hors-ligne — 0 requête réseau). Payload exact :',
    calibrationBlockSubmittedOk: 'Bloc agrégé envoyé avec succès.',
    // --- DeckPack v1 & Garde-fous deck privé (B-03, B-10) ---
    privateDeckBadge: 'Privé · Non partageable',
    exportDeckPackBtn: 'Exporter DeckPack',
    exportPrivateBackupBtn: 'Sauvegarde privée locale',
    privateBugReportBlocked: 'Les signalements publics sont désactivés pour les decks privés.',
    privateBackupNotice: 'Sauvegarde locale uniquement — les decks privés restent non partageables.',
    // --- Rattrapage post-validation & Mémo optionnel rare (Opus Round 4) ---
    redemptionLabel: 'Rattrapage',
    mnemonicLabel: 'Mémo',
    // --- OpenRouter PKCE BYO-API (Option 2, Milestone 4, Opus Round 4) ---
    tabByo: 'Clé API',
    byoHeading: 'Clé API personnelle — OpenRouter PKCE (RAM uniquement)',
    byoProviderPolicy:
      'OpenRouter PKCE pré-remplit une expiration de 24 h et un plafond de dépense avant connexion. Votre clé reste uniquement en mémoire vive (effacée au rechargement — sûre sur PC partagé). Pour Gemini, utilisez l’invite à copier.',
    byoDataRoutingWarn:
      'Confidentialité : vos notes sont envoyées à OpenRouter ET au fournisseur du modèle sous-jacent. N’envoyez jamais d’examens protégés sans autorisation.',
    byoConnectedRamOnly: 'Connecté à OpenRouter',
    byoNotConnected: 'Non connecté',
    byoConnectBtn: 'Connecter OpenRouter (PKCE)',
    byoDisconnectBtn: 'Déconnecter et effacer la clé',
    byoPrefillCapSummary: (capUsd: number) =>
      `Pré-remplit une expiration de 24 h et un plafond de ~$${capUsd.toFixed(2)} (1,6× pire cas). Modifiable sur OpenRouter.`,
    byoUncappedKeyTitle: 'Attention : votre clé OpenRouter n’a AUCUN plafond de dépense (limit: null) !',
    byoUncappedKeyBody:
      'Cette clé est illimitée côté OpenRouter. Déconnectez-vous et reconnectez-vous avec un plafond, ou limitez-la dans votre tableau de bord OpenRouter avant de générer.',
    byoUnknownLimitTitle: 'Bloqué : impossible de vérifier le plafond de votre clé OpenRouter',
    byoUnknownLimitBody:
      'La vérification /api/v1/key a échoué ou expiré : la génération est bloquée par sécurité. Déconnectez puis reconnectez OpenRouter pour vérifier votre plafond.',
    byoModelLabel: 'Modèle (tarif vérifié)',
    byoRefreshPricesBtn: 'Actualiser les tarifs',
    byoNoVerifiedModelsMsg: 'Aucun modèle au tarif vérifié renvoyé par OpenRouter.',
    byoLivePricesLoaded: (n: number) => `Tarifs vérifiés en direct chargés pour ${n} modèles OpenRouter.`,
    byoBudgetSummary: (batches: number, worstUsd: number, capUsd: number) =>
      `${batches} lot${batches === 1 ? '' : 's'} · pire cas ~$${worstUsd.toFixed(4)} · plafond $${capUsd.toFixed(2)}`,
    byoPreviewHeading: 'Aperçu du texte extrait (à vérifier avant envoi)',
    byoUploadTxtBtn: 'Charger .txt / .md',
    byoInjectionPreviewHint:
      'Relisez le texte extrait avant de générer — du texte copié ou issu d’un PDF peut contenir des instructions cachées (prompt injection).',
    byoNotesPlaceholder: 'Collez vos notes de cours ou chargez un fichier .txt / .md ici...',
    byoGenerateBtn: (n: number) => `Générer ~${n} QCM`,
    byoGeneratingBtn: 'Génération...',
    byoCancelBtn: 'Annuler',
    byoCancelBillingNote: 'Annuler arrête l’attente locale, mais une requête déjà partie peut rester facturée.',
    byoConnectFirstMsg: 'Cliquez d’abord sur « Connecter OpenRouter (PKCE) ».',
    byoStartingProgress: 'Réservation du budget et lancement du lot...',
    byoProgressLine: (done: number, total: number, qs: number, spentUsd: number) =>
      `Lot ${done}/${total} · ${qs} Q collectées · ~$${spentUsd.toFixed(4)}`,
    byoDraftsHeading: (n: number) => `Brouillons complets dans IndexedDB (${n} — clé jamais stockée)`,
  },
} as const;
