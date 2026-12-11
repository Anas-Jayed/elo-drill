import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { mergeQuestionPools, parseQuestionsJson } from '../src/engine/poolParser';
import type { PoolQuestion } from '../src/types/quiz';
import { analyzePoolText } from './validate-pool';

export interface PromptOptions {
  notesText: string;
  count: number;
  topicsHint?: string;
  orphanConcepts?: Array<{ conceptId: string; topic: string; sampleQuestion: string }>;
  exampleQuestions?: PoolQuestion[];
  language?: 'en' | 'fr';
}

/** Splits long lecture notes into clean character-bounded chunks at paragraph boundaries. */
export function chunkNotes(text: string, maxChars = 8000): string[] {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const paragraphs = normalized.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = '';

  for (const para of paragraphs) {
    if (para.length > maxChars) {
      if (current) {
        chunks.push(current.trim());
        current = '';
      }
      for (let i = 0; i < para.length; i += maxChars) {
        chunks.push(para.slice(i, i + maxChars).trim());
      }
      continue;
    }

    const next = current ? `${current}\n\n${para}` : para;
    if (next.length > maxChars) {
      chunks.push(current.trim());
      current = para;
    } else {
      current = next;
    }
  }

  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

/** Finds concepts in an existing pool that only have 1 question (missing a reworded twin). */
export function findOrphanConcepts(
  questions: PoolQuestion[]
): Array<{ conceptId: string; topic: string; sampleQuestion: string }> {
  const counts = new Map<string, PoolQuestion[]>();
  for (const q of questions) {
    const list = counts.get(q.conceptId) ?? [];
    list.push(q);
    counts.set(q.conceptId, list);
  }

  const orphans: Array<{ conceptId: string; topic: string; sampleQuestion: string }> = [];
  for (const [conceptId, list] of counts.entries()) {
    if (list.length === 1) {
      orphans.push({
        conceptId,
        topic: list[0].topic,
        sampleQuestion: list[0].question,
      });
    }
  }
  return orphans;
}

/** Builds a tight, schema-locked prompt for generating or pairing ELO Drill MCQs. */
export function buildGenerationPrompt(opts: PromptOptions): string {
  const langLabel = opts.language === 'fr' ? 'French' : 'English';
  const lines: string[] = [
    `Generate a valid JSON array of ${opts.count} university-level MCQs in ${langLabel} strictly grounded in the lecture notes below.`,
    '',
    'Requirements:',
    '- Return ONLY a raw JSON array (no prose before or after).',
    '- Each item must have: id, conceptId, topic, elo (850-1550), isMultiSelect, question, codeSnippet (string or null), options (exactly 4 plausible choices of similar length), correctIndices (0-3), explanation, hint (short nudge without spoiling), optionExplanations (array of 4 strings).',
    '- Pair questions by conceptId (2 differently worded twin questions testing the same concept) so spaced retries test understanding instead of memorization.',
    '- Spread ELO across Easy (850-1000), Medium/Exam (1100-1250), and Hard/code-tracing (1350-1550).',
    '- Never invent facts outside the provided notes. Escape backslashes properly inside JSON strings.',
  ];

  if (opts.topicsHint) {
    lines.push(`- Restrict "topic" values to: ${opts.topicsHint}.`);
  }

  if (opts.orphanConcepts && opts.orphanConcepts.length > 0) {
    lines.push('', 'Priority: write a differently worded twin question for each of these existing single-question concepts (reuse the exact conceptId and topic):');
    for (const c of opts.orphanConcepts.slice(0, 15)) {
      lines.push(`- conceptId="${c.conceptId}" (topic="${c.topic}") — existing phrasing to avoid repeating: "${c.sampleQuestion}"`);
    }
  }

  if (opts.exampleQuestions && opts.exampleQuestions.length > 0) {
    const sample = opts.exampleQuestions.slice(0, 2).map((q) => ({
      id: q.id,
      conceptId: q.conceptId,
      topic: q.topic,
      elo: q.elo,
      isMultiSelect: q.isMultiSelect,
      question: q.question,
      codeSnippet: q.codeSnippet,
      options: q.options,
      correctIndices: q.correctIndices,
      explanation: q.explanation,
    }));
    lines.push('', 'Style / difficulty reference from existing pool:', JSON.stringify(sample, null, 2));
  }

  lines.push('', '--- LECTURE NOTES ---', opts.notesText.trim());
  return lines.join('\n');
}

export function buildRepairPrompt(badOutput: string, errors: string[]): string {
  return [
    'The previous JSON array failed ELO Drill schema validation. Fix ONLY the reported issues and return the corrected raw JSON array (no markdown or commentary).',
    '',
    'Validation errors:',
    ...errors.slice(0, 12).map((e) => `- ${e}`),
    '',
    'Previous output:',
    badOutput.slice(0, 12000),
  ].join('\n');
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string } }>;
}

async function callOpenAiCompatible(params: {
  baseUrl: string;
  apiKey?: string;
  model: string;
  prompt: string;
}): Promise<string> {
  const endpoint = `${params.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (params.apiKey) {
    headers.Authorization = `Bearer ${params.apiKey}`;
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: params.model,
      temperature: 0.3,
      messages: [
        {
          role: 'system',
          content:
            'You are a careful computer-science exam author. Output strictly valid JSON matching the requested schema and never fabricate facts outside the supplied notes.',
        },
        { role: 'user', content: params.prompt },
      ],
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`API ${res.status} from ${endpoint}: ${body.slice(0, 300)}`);
  }

  const data = (await res.json()) as ChatCompletionResponse;
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error('Empty completion content returned by API.');
  return content;
}

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const resolvedEntry = path.resolve(entry);
    const resolvedSelf = fileURLToPath(import.meta.url);
    if (process.platform === 'win32') {
      return resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase();
    }
    return pathToFileURL(resolvedEntry).href === import.meta.url;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(
      [
        'Usage: npm run generate-pool -- <notes.md> [options]',
        '',
        'Modes:',
        '  Default (no --api-url): prints chunked, ready-to-paste prompts so any student can',
        '  use ChatGPT, Claude, Gemini, France Student IA, or university Open WebUI without an API key.',
        '',
        '  With --api-url <url> --model <name> (reads optional LLM_API_KEY from env):',
        '  calls an OpenAI-compatible /chat/completions endpoint (Ollama, Unistra, official API),',
        '  validates output with poolParser + validate-pool, runs one auto-repair pass on errors,',
        '  and writes the merged JSON pool to --out.',
        '',
        'Options:',
        '  --existing <pool.json>  Find orphan concepts missing twins & reuse pool style',
        '  --count <n>             Questions per chunk (default: 12)',
        '  --max-chars <n>         Max chars per note chunk (default: 8000)',
        '  --lang <en|fr>          Output language (default: en)',
        '  --topics <list>         Comma-separated topic constraint',
        '  --api-url <url>         OpenAI-compatible base URL (e.g. http://localhost:11434/v1)',
        '  --model <name>          Model ID for --api-url',
        '  --out <file.json>       Destination file when using --api-url (default: generated-pool.json)',
      ].join('\n')
    );
    process.exit(0);
  }

  const notesFile = args.find((a) => !a.startsWith('--'));
  if (!notesFile) {
    console.error('Missing input notes file.');
    process.exit(2);
  }

  const resolvedNotes = path.resolve(process.cwd(), notesFile);
  if (!fs.existsSync(resolvedNotes)) {
    console.error(`Notes file not found: ${notesFile}`);
    process.exit(1);
  }

  const count = Number(getArgValue(args, '--count') ?? 12);
  const maxChars = Number(getArgValue(args, '--max-chars') ?? 8000);
  const lang = getArgValue(args, '--lang') === 'fr' ? 'fr' : 'en';
  const topicsHint = getArgValue(args, '--topics');
  const existingPath = getArgValue(args, '--existing');
  const apiUrl = getArgValue(args, '--api-url') ?? process.env.LLM_API_URL;
  const model = getArgValue(args, '--model') ?? process.env.LLM_MODEL;
  const outFile = getArgValue(args, '--out') ?? 'generated-pool.json';

  let existingQuestions: PoolQuestion[] = [];
  if (existingPath) {
    const resolvedExisting = path.resolve(process.cwd(), existingPath);
    if (!fs.existsSync(resolvedExisting)) {
      console.error(`Existing pool not found: ${existingPath}`);
      process.exit(1);
    }
    const parsedExisting = parseQuestionsJson(fs.readFileSync(resolvedExisting, 'utf-8'));
    existingQuestions = parsedExisting.questions;
  }

  const orphans = findOrphanConcepts(existingQuestions);
  const chunks = chunkNotes(fs.readFileSync(resolvedNotes, 'utf-8'), maxChars);
  if (chunks.length === 0) {
    console.error('Notes file is empty.');
    process.exit(1);
  }

  if (!apiUrl) {
    console.log(`Prepared ${chunks.length} chunk prompt(s) (${orphans.length} orphan concept(s) detected).\n`);
    chunks.forEach((chunk, i) => {
      console.log(`================ CHUNK ${i + 1}/${chunks.length} ================`);
      console.log(
        buildGenerationPrompt({
          notesText: chunk,
          count,
          topicsHint,
          orphanConcepts: i === 0 ? orphans : undefined,
          exampleQuestions: existingQuestions,
          language: lang,
        })
      );
      console.log('');
    });
    return;
  }

  if (!model) {
    console.error('--model (or LLM_MODEL env var) is required when --api-url is set.');
    process.exit(2);
  }

  const apiKey = process.env.LLM_API_KEY;
  let merged = [...existingQuestions];

  for (let i = 0; i < chunks.length; i++) {
    console.log(`[${i + 1}/${chunks.length}] Generating ${count} questions via ${model}...`);
    const prompt = buildGenerationPrompt({
      notesText: chunks[i],
      count,
      topicsHint,
      orphanConcepts: i === 0 ? orphans : undefined,
      exampleQuestions: existingQuestions,
      language: lang,
    });

    let rawOutput = await callOpenAiCompatible({ baseUrl: apiUrl, apiKey, model, prompt });
    let report = analyzePoolText(rawOutput, `chunk-${i + 1}`);

    if (report.errors.length > 0 || report.validCount === 0) {
      console.log(`  Schema issues (${report.errors.length}) — running 1 self-repair pass...`);
      const repairPrompt = buildRepairPrompt(rawOutput, report.errors);
      rawOutput = await callOpenAiCompatible({ baseUrl: apiUrl, apiKey, model, prompt: repairPrompt });
      report = analyzePoolText(rawOutput, `chunk-${i + 1}-repaired`);
    }

    if (report.validCount === 0) {
      console.error(`  Chunk ${i + 1} produced 0 valid questions; skipping.`);
      continue;
    }

    const res = mergeQuestionPools(merged, report.questions);
    merged = res.merged;
    console.log(`  Accepted ${report.validCount} questions (+${res.added} added, ${res.updated} updated, twin coverage ${report.twinCoveragePct}%).`);
  }

  const outResolved = path.resolve(process.cwd(), outFile);
  fs.writeFileSync(outResolved, JSON.stringify(merged, null, 2) + '\n', 'utf-8');
  console.log(`Wrote ${merged.length} validated questions to ${outFile}`);
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
