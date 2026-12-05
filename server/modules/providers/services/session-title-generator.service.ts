import { appConfigDb, sessionsDb } from '@/modules/database/index.js';
import { broadcastSessionUpserted } from '@/modules/websocket/index.js';
import type { LLMProvider, TitleGenerationSettings } from '@/shared/types.js';

type TitleGenerationInput = {
  sessionId: string;
  provider: LLMProvider;
  userMessage: string;
  assistantPreview?: string;
};

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const PROVIDERS_WITH_NATIVE_TITLES = new Set<LLMProvider>([
  'claude',
  'antigravity',
  'opencode',
]);

const NATIVE_TITLE_GRACE_MS = 8_000;
const API_TIMEOUT_MS = 12_000;
const MAX_PROMPT_CHARS = 800;
const MAX_ASSISTANT_PREVIEW_CHARS = 500;
const MAX_GENERATED_TITLE_VISUAL_WIDTH = 40;

const inFlightSessions = new Set<string>();
const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Normalizes a user-provided OpenAI-compatible base URL into a chat completions
 * endpoint URL.
 */
export function normalizeChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return '';
  }
  if (/\/chat\/completions$/i.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

function getCharacterVisualWidth(char: string): number {
  const codePoint = char.codePointAt(0) ?? 0;
  return codePoint > 0x2e7f ? 2 : 1;
}

function truncateVisualWidth(text: string, maxWidth: number): string {
  const chars = Array.from(text);
  let width = 0;
  for (let index = 0; index < chars.length; index += 1) {
    const nextWidth = width + getCharacterVisualWidth(chars[index]!);
    if (nextWidth > maxWidth) {
      return `${chars.slice(0, index).join('').trimEnd()}…`;
    }
    width = nextWidth;
  }
  return text;
}

/**
 * Strips thinking tags, surrounding quotes, markdown formatting, and trailing
 * sentence punctuation from an LLM-generated session title.
 */
export function cleanGeneratedSessionTitle(raw: string): string {
  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, ' ').trim();
  const firstLine = withoutThink
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? '';

  const cleaned = firstLine
    .replace(/^(?:标题|Title)\s*[:：]\s*/i, '')
    .replace(/^["'`「『《【]+/, '')
    .replace(/["'`」』》】]+$/, '')
    .replace(/[。！？.!?]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return '';
  }

  return truncateVisualWidth(cleaned, MAX_GENERATED_TITLE_VISUAL_WIDTH);
}

function extractChatCompletionText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') {
    return '';
  }
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return '';
  }
  const message = (choices[0] as { message?: { content?: unknown } })?.message;
  const content = message?.content;
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : ''))
      .join(' ');
  }
  return '';
}

function buildUserContent(userMessage: string, assistantPreview?: string): string {
  const trimmedUser = userMessage.trim().slice(0, MAX_PROMPT_CHARS);
  const trimmedAssistant = assistantPreview?.trim().slice(0, MAX_ASSISTANT_PREVIEW_CHARS) ?? '';
  if (!trimmedAssistant) {
    return `User message:\n${trimmedUser}`;
  }
  return `User message:\n${trimmedUser}\n\nAssistant reply excerpt:\n${trimmedAssistant}`;
}

/**
 * Calls the configured OpenAI-compatible lightweight API to generate a concise
 * work-focused title for a conversation.
 */
export async function requestGeneratedSessionTitle(
  settings: TitleGenerationSettings,
  input: { userMessage: string; assistantPreview?: string },
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const endpoint = normalizeChatCompletionsUrl(settings.baseUrl);
  if (!endpoint || !settings.model.trim() || !settings.apiKey.trim()) {
    throw new Error('Title generation API configuration is incomplete.');
  }

  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.apiKey.trim()}`,
    },
    body: JSON.stringify({
      model: settings.model.trim(),
      temperature: 0.2,
      max_tokens: 60,
      messages: [
        {
          role: 'system',
          content:
            'Generate a concise work-focused chat session title (6-16 Chinese characters or 3-7 English words) matching the language of the user message. Describe the concrete task or topic. Output ONLY the title with no quotes, prefix, markdown, or trailing punctuation.',
        },
        {
          role: 'user',
          content: buildUserContent(input.userMessage, input.assistantPreview),
        },
      ],
    }),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    const snippet = errorBody.trim().slice(0, 200);
    throw new Error(`Title API returned HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`);
  }

  const payload = await response.json();
  const title = cleanGeneratedSessionTitle(extractChatCompletionText(payload));
  if (!title) {
    throw new Error('Title API returned an empty title.');
  }

  return title;
}

/**
 * Used by the settings module to verify a lightweight title-generation API
 * configuration before or after saving.
 */
export async function testTitleGenerationApi(
  settings: TitleGenerationSettings,
  fetchImpl: FetchLike = fetch,
): Promise<{ title: string }> {
  const title = await requestGeneratedSessionTitle(
    settings,
    {
      userMessage: '帮我排查登录接口返回 401 的原因并修复 token 刷新逻辑',
      assistantPreview: '我先检查认证中间件和 token 刷新路由的实现。',
    },
    fetchImpl,
  );
  return { title };
}

async function runFallbackTitleGeneration(
  input: TitleGenerationInput,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  if (inFlightSessions.has(input.sessionId)) {
    return;
  }

  const current = sessionsDb.getSessionById(input.sessionId);
  if (!current || current.name_source !== 'initial') {
    return;
  }

  const settings = appConfigDb.getTitleGenerationSettings();
  if (!settings.enabled || !settings.baseUrl || !settings.model || !settings.apiKey) {
    return;
  }

  inFlightSessions.add(input.sessionId);
  try {
    const title = await requestGeneratedSessionTitle(
      settings,
      {
        userMessage: input.userMessage,
        assistantPreview: input.assistantPreview,
      },
      fetchImpl,
    );
    const updated = sessionsDb.updateSessionTitleIfUnlocked(input.sessionId, title, 'ai');
    if (updated) {
      await broadcastSessionUpserted(input.sessionId);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[SessionTitleGenerator] Fallback title generation skipped:', {
      sessionId: input.sessionId,
      provider: input.provider,
      error: message,
    });
  } finally {
    inFlightSessions.delete(input.sessionId);
  }
}

/**
 * Used by the websocket module after a chat turn completes to schedule
 * lightweight-API title generation when a new session still has only its
 * initial prompt placeholder.
 *
 * Providers that generate native titles get a short grace window so their own
 * title wins without an extra API call; Codex and Cursor trigger immediately.
 */
export function scheduleFallbackTitleGeneration(
  input: TitleGenerationInput,
  options?: { graceDelayMs?: number; fetchImpl?: FetchLike },
): void {
  const trimmedPrompt = input.userMessage.trim();
  if (!trimmedPrompt) {
    return;
  }

  const current = sessionsDb.getSessionById(input.sessionId);
  if (!current || current.name_source !== 'initial') {
    return;
  }

  const settings = appConfigDb.getTitleGenerationSettings();
  if (!settings.enabled || !settings.baseUrl || !settings.model || !settings.apiKey) {
    return;
  }

  if (inFlightSessions.has(input.sessionId) || pendingTimers.has(input.sessionId)) {
    return;
  }

  const delayMs = options?.graceDelayMs
    ?? (PROVIDERS_WITH_NATIVE_TITLES.has(input.provider) ? NATIVE_TITLE_GRACE_MS : 0);

  if (delayMs <= 0) {
    void runFallbackTitleGeneration(input, options?.fetchImpl);
    return;
  }

  const timer = setTimeout(() => {
    pendingTimers.delete(input.sessionId);
    void runFallbackTitleGeneration(input, options?.fetchImpl);
  }, delayMs);
  timer.unref?.();
  pendingTimers.set(input.sessionId, timer);
}
