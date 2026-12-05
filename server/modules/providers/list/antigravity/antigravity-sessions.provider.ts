import { access, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { antigravityCheckpointsDb, sessionsDb } from '@/modules/database/index.js';
import {
  cleanupAntigravityCheckpointArtifacts,
  cleanupAntigravityCheckpointsForSession,
} from '@/modules/providers/list/antigravity/antigravity-checkpoints.service.js';
import { AntigravityForkProvider } from '@/modules/providers/list/antigravity/antigravity-fork.provider.js';
import {
  cleanAntigravityUserPrompt,
  normalizeAntigravityToolCall,
} from '@/modules/providers/list/antigravity/antigravity-items.provider.js';
import type {
  AnyRecord,
  FetchHistoryOptions,
  FetchHistoryResult,
  IProviderSessions,
  NormalizedMessage,
} from '@/shared/index.js';
import {
  AppError,
  createNormalizedMessage,
  generateMessageId,
  normalizeProviderTimestamp,
  parseFilesInputTag,
  parseImagesInputTag,
  prepareTranscriptMessages,
  readObjectRecord,
  readOptionalString,
  sanitizeLeafDirectoryName,
  sliceTailPage,
} from '@/shared/index.js';

const PROVIDER = 'antigravity';
const ANTIGRAVITY_TURN_ANCHOR_PREFIX = 'agy-turn:';

function formatAntigravityTurnAnchor(turnOrdinal: number): string {
  return `${ANTIGRAVITY_TURN_ANCHOR_PREFIX}${turnOrdinal}`;
}

function parseAntigravityTurnAnchor(anchorId: string): number | null {
  if (!anchorId.startsWith(ANTIGRAVITY_TURN_ANCHOR_PREFIX)) {
    return null;
  }
  const raw = anchorId.slice(ANTIGRAVITY_TURN_ANCHOR_PREFIX.length);
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export type AntigravityTokenUsageSnapshot = {
  used: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  breakdown: {
    input: number;
    output: number;
  };
};

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the Antigravity transcript path for a provider session id across
 * both CLI and desktop brain roots, preferring `transcript_full.jsonl` over
 * the compact `transcript.jsonl` (which truncates long messages).
 *
 * Used by `AntigravitySessionsProvider` and `provider-token-usage.service.ts`.
 */
export async function resolveAntigravityTranscriptPath(
  providerSessionId: string,
  homeDirectory = os.homedir(),
): Promise<string | null> {
  const safeId = sanitizeLeafDirectoryName(providerSessionId, 'antigravity session id');
  const candidates = [
    path.join(homeDirectory, '.gemini', 'antigravity-cli', 'brain', safeId, '.system_generated', 'logs', 'transcript_full.jsonl'),
    path.join(homeDirectory, '.gemini', 'antigravity-cli', 'brain', safeId, '.system_generated', 'logs', 'transcript.jsonl'),
    path.join(homeDirectory, '.gemini', 'antigravity', 'brain', safeId, '.system_generated', 'logs', 'transcript_full.jsonl'),
    path.join(homeDirectory, '.gemini', 'antigravity', 'brain', safeId, '.system_generated', 'logs', 'transcript.jsonl'),
  ];

  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function preferFullTranscriptSibling(transcriptPath: string): Promise<string> {
  if (path.basename(transcriptPath) !== 'transcript.jsonl') {
    return transcriptPath;
  }
  const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  return (await fileExists(fullPath)) ? fullPath : transcriptPath;
}

/**
 * Aggregates token usage across `MODEL` steps in an Antigravity `transcript.jsonl` file.
 *
 * Used by `antigravity-sessions.provider.ts` and `provider-token-usage.service.ts`.
 */
export function summarizeAntigravityTokenUsageFromContent(
  content: string,
): AntigravityTokenUsageSnapshot | undefined {
  let latestContextInput = 0;
  let totalOutputTokens = 0;
  let latestCacheReadTokens = 0;

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let parsed: AnyRecord | null = null;
    try {
      parsed = readObjectRecord(JSON.parse(trimmed));
    } catch {
      continue;
    }
    if (!parsed || parsed.source !== 'MODEL') {
      continue;
    }

    const inputTokens = Number(parsed.input_tokens ?? 0);
    const cacheReadTokens = Number(parsed.cache_read_tokens ?? 0);
    const outputTokens = Number(parsed.output_tokens ?? 0);
    if (Number.isFinite(inputTokens) || Number.isFinite(cacheReadTokens)) {
      const turnContextInput = (Number.isFinite(inputTokens) ? inputTokens : 0)
        + (Number.isFinite(cacheReadTokens) ? cacheReadTokens : 0);
      if (turnContextInput > 0) {
        latestContextInput = turnContextInput;
        latestCacheReadTokens = Number.isFinite(cacheReadTokens) ? cacheReadTokens : 0;
      }
    }
    if (Number.isFinite(outputTokens) && outputTokens > 0) {
      totalOutputTokens += outputTokens;
    }
  }

  const used = latestContextInput + totalOutputTokens;
  if (used <= 0) {
    return undefined;
  }

  return {
    used,
    inputTokens: latestContextInput,
    outputTokens: totalOutputTokens,
    cacheReadTokens: latestCacheReadTokens,
    breakdown: {
      input: latestContextInput,
      output: totalOutputTokens,
    },
  };
}

function parseAntigravityTranscriptSteps(
  content: string,
  sessionId: string,
  editableTurnOrdinals: ReadonlySet<number> = new Set(),
): {
  messages: NormalizedMessage[];
  tokenUsage?: AntigravityTokenUsageSnapshot;
} {
  const messages: NormalizedMessage[] = [];
  const pendingToolCalls: NormalizedMessage[] = [];
  let userTurnOrdinal = 0;

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let step: AnyRecord | null = null;
    try {
      step = readObjectRecord(JSON.parse(trimmed));
    } catch {
      continue;
    }
    if (!step) {
      continue;
    }

    const stepIndex = typeof step.step_index === 'number' ? step.step_index : messages.length;
    const timestamp = normalizeProviderTimestamp(step.created_at);
    const type = readOptionalString(step.type) ?? '';

    if (type === 'USER_INPUT') {
      pendingToolCalls.length = 0;
      const cleaned = cleanAntigravityUserPrompt(typeof step.content === 'string' ? step.content : '');
      const parsedImages = parseImagesInputTag(cleaned);
      const parsedFiles = parseFilesInputTag(parsedImages.text);
      if (parsedFiles.text || parsedImages.attachments.length > 0 || parsedFiles.attachments.length > 0) {
        const currentTurnOrdinal = userTurnOrdinal;
        userTurnOrdinal += 1;
        const canEditTurn = currentTurnOrdinal === 0 || editableTurnOrdinals.has(currentTurnOrdinal);
        messages.push(createNormalizedMessage({
          id: `antigravity:${sessionId}:step:${stepIndex}:user`,
          sessionId,
          timestamp,
          provider: PROVIDER,
          kind: 'text',
          role: 'user',
          content: parsedFiles.text,
          ...(canEditTurn ? { transcriptAnchorId: formatAntigravityTurnAnchor(currentTurnOrdinal) } : {}),
          ...(parsedImages.attachments.length > 0 ? { images: parsedImages.attachments } : {}),
          ...(parsedFiles.attachments.length > 0 ? { files: parsedFiles.attachments } : {}),
        }));
      }
      continue;
    }

    if (type === 'GENERIC') {
      if (pendingToolCalls.length > 0) {
        const toolCallMessage = pendingToolCalls.shift()!;
        const status = readOptionalString(step.status) ?? '';
        const resultText = typeof step.content === 'string' ? step.content : '';
        toolCallMessage.toolResult = {
          content: resultText,
          isError: status === 'ERROR' || status === 'FAILED',
        };
      }
      continue;
    }

    if (type === 'ERROR') {
      const errorContent = readOptionalString(step.content) ?? 'Antigravity error';
      messages.push(createNormalizedMessage({
        id: `antigravity:${sessionId}:step:${stepIndex}:error`,
        sessionId,
        timestamp,
        provider: PROVIDER,
        kind: 'error',
        content: errorContent,
      }));
      continue;
    }

    // Antigravity transcripts record both model responses (`PLANNER_RESPONSE`)
    // and tool results (`GENERIC`) with `source: "MODEL"`. Only planner
    // responses (or legacy untyped MODEL entries) carry user-facing thinking,
    // tool calls, and assistant replies.
    if (type === 'PLANNER_RESPONSE' || (step.source === 'MODEL' && !type)) {
      pendingToolCalls.length = 0;
      const model = readOptionalString(step.model);
      const thinking = typeof step.thinking === 'string' ? step.thinking.trim() : '';
      if (thinking) {
        messages.push(createNormalizedMessage({
          id: `antigravity:${sessionId}:step:${stepIndex}:thinking`,
          sessionId,
          timestamp,
          provider: PROVIDER,
          kind: 'thinking',
          content: thinking,
        }));
      }

      // Emit assistant text before tool calls to match the model's actual
      // `thinking -> text -> tool_calls` turn order during live streaming.
      const responseText = readOptionalString(step.response)
        ?? readOptionalString(step.content)
        ?? '';
      if (responseText) {
        messages.push(createNormalizedMessage({
          id: `antigravity:${sessionId}:step:${stepIndex}:text`,
          sessionId,
          timestamp,
          provider: PROVIDER,
          kind: 'text',
          role: 'assistant',
          content: responseText,
          ...(model ? { model } : {}),
        }));
      }

      const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      toolCalls.forEach((rawCall, index) => {
        const call = readObjectRecord(rawCall);
        if (!call) {
          return;
        }
        const toolId = `antigravity:${sessionId}:step:${stepIndex}:tool:${index}`;
        const canonical = normalizeAntigravityToolCall({
          name: call.name,
          rawInput: call.args,
        });
        const toolMessage = createNormalizedMessage({
          id: toolId,
          messageKey: toolId,
          sessionId,
          timestamp,
          provider: PROVIDER,
          kind: 'tool_use',
          toolName: canonical.toolName,
          toolInput: canonical.toolInput,
          toolId,
        });
        pendingToolCalls.push(toolMessage);
        messages.push(toolMessage);
      });
      continue;
    }
  }

  return {
    messages: prepareTranscriptMessages(messages),
    tokenUsage: summarizeAntigravityTokenUsageFromContent(content),
  };
}

/**
 * Used by `antigravity.provider.ts` and provider tests to normalize live events
 * and load unified Antigravity brain JSONL session history.
 */
export class AntigravitySessionsProvider implements IProviderSessions {
  constructor(
    private readonly forkProvider: Pick<AntigravityForkProvider, 'forkSession'> = new AntigravityForkProvider(),
  ) {}

  normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const raw = readObjectRecord(rawMessage);
    if (!raw) {
      return [];
    }

    if (raw.provider === PROVIDER && typeof raw.kind === 'string') {
      return [raw as NormalizedMessage];
    }

    const resolvedSessionId = sessionId ?? 'antigravity-session';
    const timestamp = normalizeProviderTimestamp(raw.created_at ?? raw.timestamp);
    const id = readOptionalString(raw.id) ?? generateMessageId('antigravity');

    if (raw.type === 'USER_INPUT') {
      return [createNormalizedMessage({
        id,
        sessionId: resolvedSessionId,
        timestamp,
        provider: PROVIDER,
        kind: 'text',
        role: 'user',
        content: cleanAntigravityUserPrompt(typeof raw.content === 'string' ? raw.content : ''),
      })];
    }

    const rawType = readOptionalString(raw.type) ?? '';
    if (rawType === 'GENERIC' || rawType === 'SYSTEM_MESSAGE') {
      return [];
    }

    if (rawType === 'PLANNER_RESPONSE' || (raw.source === 'MODEL' && !rawType)) {
      const emitted: NormalizedMessage[] = [];
      if (typeof raw.thinking === 'string' && raw.thinking.trim()) {
        emitted.push(createNormalizedMessage({
          id: `${id}:thinking`,
          sessionId: resolvedSessionId,
          timestamp,
          provider: PROVIDER,
          kind: 'thinking',
          content: raw.thinking.trim(),
        }));
      }
      const responseText = readOptionalString(raw.response) ?? readOptionalString(raw.content);
      if (responseText) {
        emitted.push(createNormalizedMessage({
          id: `${id}:text`,
          sessionId: resolvedSessionId,
          timestamp,
          provider: PROVIDER,
          kind: 'text',
          role: 'assistant',
          content: responseText,
          ...(readOptionalString(raw.model) ? { model: readOptionalString(raw.model) } : {}),
        }));
      }
      return emitted;
    }

    return [];
  }

  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    const normalizedOffset = Math.max(0, offset);
    const normalizedLimit = limit === null ? null : Math.max(0, limit);

    const sessionRow = sessionsDb.getSessionById(sessionId);
    const providerSessionId = options.providerSessionId ?? sessionRow?.provider_session_id ?? sessionId;
    let transcriptPath = sessionRow?.jsonl_path && await fileExists(sessionRow.jsonl_path)
      ? await preferFullTranscriptSibling(sessionRow.jsonl_path)
      : null;

    if (!transcriptPath) {
      try {
        transcriptPath = await resolveAntigravityTranscriptPath(providerSessionId);
      } catch {
        transcriptPath = null;
      }
    }

    if (!transcriptPath) {
      return {
        messages: [],
        total: 0,
        hasMore: false,
        offset: normalizedOffset,
        limit: normalizedLimit,
      };
    }

    try {
      const content = await readFile(transcriptPath, 'utf8');
      let editableTurnOrdinals: ReadonlySet<number> = new Set();
      try {
        editableTurnOrdinals = antigravityCheckpointsDb.listTurnOrdinalsForSession(sessionId);
      } catch {
        editableTurnOrdinals = new Set();
      }
      const { messages: allMessages, tokenUsage } = parseAntigravityTranscriptSteps(
        content,
        sessionId,
        editableTurnOrdinals,
      );
      const total = allMessages.length;

      if (normalizedLimit === 0) {
        return {
          messages: [],
          total,
          hasMore: total > 0,
          offset: normalizedOffset,
          limit: 0,
          ...(tokenUsage ? { tokenUsage } : {}),
        };
      }

      const { page, hasMore } = sliceTailPage(allMessages, normalizedLimit, normalizedOffset);
      return {
        messages: page,
        total,
        hasMore,
        offset: normalizedOffset,
        limit: normalizedLimit,
        ...(tokenUsage ? { tokenUsage } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[AntigravityProvider] Failed to load session ${sessionId}:`, message);
      return {
        messages: [],
        total: 0,
        hasMore: false,
        offset: normalizedOffset,
        limit: normalizedLimit,
      };
    }
  }

  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null }> {
    const turnOrdinal = parseAntigravityTurnAnchor(anchorId);
    if (turnOrdinal === null) {
      return { found: false, resumeThroughId: null };
    }

    const session = sessionsDb.getSessionById(sessionId);
    if (!session?.provider_session_id) {
      return { found: false, resumeThroughId: null };
    }

    // Turn 0 is the first prompt: editing it detaches and starts a fresh ACP session.
    if (turnOrdinal === 0) {
      return { found: true, resumeThroughId: null };
    }

    const checkpoint = antigravityCheckpointsDb.getBySessionAndTurn(sessionId, turnOrdinal);
    if (!checkpoint) {
      return { found: false, resumeThroughId: null };
    }

    return {
      found: true,
      resumeThroughId: formatAntigravityTurnAnchor(turnOrdinal),
    };
  }

  /**
   * Rewinds an Antigravity conversation to the hidden pre-turn ACP checkpoint
   * captured before the edited message, supersedes the abandoned provider
   * session, and cleans up checkpoints for turns after the cut point.
   */
  async rewindSession(sessionId: string, keepThroughId: string | null): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    const supersededProviderId = session?.provider_session_id;
    if (!session || !supersededProviderId) {
      throw new AppError('This session has not produced a transcript yet.', {
        code: 'EDIT_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }

    if (keepThroughId === null) {
      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: supersededProviderId,
        provider: PROVIDER,
        sessionId,
        jsonlPath: session.jsonl_path ?? null,
      });
      await cleanupAntigravityCheckpointsForSession(sessionId);
      sessionsDb.detachProviderSession(sessionId);
      return;
    }

    const turnOrdinal = parseAntigravityTurnAnchor(keepThroughId);
    if (turnOrdinal === null || turnOrdinal === 0) {
      throw new AppError('Invalid Antigravity edit checkpoint anchor.', {
        code: 'EDIT_CHECKPOINT_INVALID',
        statusCode: 400,
      });
    }

    const checkpoint = antigravityCheckpointsDb.getBySessionAndTurn(sessionId, turnOrdinal);
    if (!checkpoint) {
      throw new AppError('该消息的编辑检查点已过期或不存在，无法回退编辑。', {
        code: 'EDIT_CHECKPOINT_NOT_FOUND',
        statusCode: 409,
      });
    }

    // Fork from the saved checkpoint so the checkpoint itself stays intact in
    // case the user wants to edit this same turn again later.
    const forked = await this.forkProvider.forkSession({
      providerSessionId: checkpoint.checkpoint_provider_session_id,
      jsonlPath: checkpoint.checkpoint_jsonl_path ?? '',
      projectPath: session.project_path ?? '',
    });

    sessionsDb.markProviderSessionSuperseded({
      providerSessionId: supersededProviderId,
      provider: PROVIDER,
      sessionId,
      jsonlPath: session.jsonl_path ?? null,
    });
    const discarded = antigravityCheckpointsDb.deleteAfterTurn(sessionId, turnOrdinal);
    if (discarded.length > 0) {
      void cleanupAntigravityCheckpointArtifacts(discarded);
    }

    sessionsDb.repointSessionToProviderSession(sessionId, {
      providerSessionId: forked.providerSessionId,
      jsonlPath: forked.jsonlPath,
    });
  }
}
