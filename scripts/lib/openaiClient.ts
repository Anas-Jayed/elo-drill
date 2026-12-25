/**
 * Reusable OpenAI-compatible `/chat/completions` client for CLI tooling
 * (`scripts/generate-pool.ts` and future Arm B pipeline scripts — NB-05).
 *
 * Strictly Node-side CLI utility; never bundled into browser `dist/`.
 */

export interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface OpenAiCompatibleParams {
  baseUrl: string;
  apiKey?: string;
  model: string;
  prompt: string;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  /** Optional bounded retries on transient 429 / 5xx responses (default: 0). */
  maxRetries?: number;
  /** Injectable fetch implementation for deterministic offline unit tests. */
  fetchImpl?: typeof fetch;
}

export interface OpenAiCompatibleResult {
  content: string;
  promptTokens: number;
  completionTokens: number;
  attempts: number;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

export const DEFAULT_OPENAI_SYSTEM_PROMPT =
  'You are a careful university exam author. Output strictly valid JSON matching the requested schema and never fabricate facts outside the supplied notes.';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_RETRY_CAP = 3;

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function callOpenAiCompatible(
  params: OpenAiCompatibleParams
): Promise<OpenAiCompatibleResult> {
  const endpoint = `${params.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (params.apiKey) {
    headers.Authorization = `Bearer ${params.apiKey}`;
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const timeoutMs =
    typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? params.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const maxRetries = Math.max(
    0,
    Math.min(
      MAX_RETRY_CAP,
      typeof params.maxRetries === 'number' && Number.isFinite(params.maxRetries)
        ? Math.floor(params.maxRetries)
        : 0
    )
  );

  const messages: OpenAiChatMessage[] = [
    {
      role: 'system',
      content: params.systemPrompt ?? DEFAULT_OPENAI_SYSTEM_PROMPT,
    },
    { role: 'user', content: params.prompt },
  ];

  const payload: Record<string, unknown> = {
    model: params.model,
    temperature:
      typeof params.temperature === 'number' && Number.isFinite(params.temperature)
        ? params.temperature
        : 0.3,
    messages,
  };
  if (typeof params.maxTokens === 'number' && Number.isFinite(params.maxTokens) && params.maxTokens > 0) {
    payload.max_tokens = Math.floor(params.maxTokens);
  }

  let attempts = 0;
  let lastError: Error | null = null;

  while (attempts <= maxRetries) {
    attempts += 1;
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const err = new Error(`API ${res.status} from ${endpoint}: ${body.slice(0, 300)}`);
      if (isRetryableStatus(res.status) && attempts <= maxRetries) {
        lastError = err;
        await sleep(Math.min(4000, 250 * 2 ** (attempts - 1)));
        continue;
      }
      throw err;
    }

    const data = (await res.json()) as ChatCompletionResponse;
    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error('Empty completion content returned by API.');
    }
    return {
      content,
      promptTokens: data.usage?.prompt_tokens ?? 0,
      completionTokens: data.usage?.completion_tokens ?? 0,
      attempts,
    };
  }

  throw lastError ?? new Error(`Request failed after ${attempts} attempt(s).`);
}
