import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { projectsDb, sessionTimelineDb, sessionsDb } from '@/modules/database/index.js';
import { broadcastSessionUpserted, chatRunRegistry } from '@/modules/websocket/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { cleanupAntigravityCheckpointsForSession } from '@/modules/providers/list/antigravity/antigravity-checkpoints.service.js';
import { resolveAntigravityTranscriptPath } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { listBusyClaudeCliSessions } from '@/modules/providers/services/claude-cli-liveness.service.js';
import { sessionExecutionService } from '@/modules/providers/services/session-execution.service.js';
import { foldNormalizedMessagesToTimelineItems, type TimelineSnapshot } from '@/shared/index.js';
import type {
  BackgroundTaskSummary,
  FetchHistoryOptions,
  FetchHistoryResult,
  LLMProvider,
  NormalizedMessage,
  WorkflowAgentActivity,
} from '@/shared/types.js';
import { AppError, readWorkspaceGitBranchSync } from '@/shared/utils.js';

const FILE_BACKED_PROVIDERS = new Set<LLMProvider>(['claude', 'codex', 'antigravity']);
const DB_PROVIDER_SYNC_TTL_MS = 5_000;
const inFlightTimelineSyncs = new Map<string, Promise<{ replaced: boolean; tokenUsage?: unknown }>>();

async function statSessionTranscriptFile(
  provider: LLMProvider,
  jsonlPath: string | null | undefined,
  providerSessionId?: string | null,
): Promise<{ path: string; mtimeMs: number; size: number } | null> {
  if (!FILE_BACKED_PROVIDERS.has(provider)) {
    return null;
  }
  let candidatePath = jsonlPath ?? null;
  if (!candidatePath && provider === 'antigravity' && providerSessionId) {
    try {
      candidatePath = await resolveAntigravityTranscriptPath(providerSessionId);
    } catch {
      candidatePath = null;
    }
  }
  if (!candidatePath) {
    return null;
  }
  if (provider === 'antigravity' && path.basename(candidatePath) === 'transcript.jsonl') {
    const fullSibling = path.join(path.dirname(candidatePath), 'transcript_full.jsonl');
    try {
      const fullStat = await fsp.stat(fullSibling);
      if (fullStat.isFile()) {
        return { path: fullSibling, mtimeMs: Math.trunc(fullStat.mtimeMs), size: fullStat.size };
      }
    } catch {
      // Fall back to transcript.jsonl below.
    }
  }
  try {
    const stat = await fsp.stat(candidatePath);
    return stat.isFile()
      ? { path: candidatePath, mtimeMs: Math.trunc(stat.mtimeMs), size: stat.size }
      : null;
  } catch {
    return null;
  }
}

/**
 * One session the running-sessions poll reports as busy.
 *
 * A chat run in progress is listed as before. A session whose turn has ended
 * but whose background tasks are still outstanding is listed with
 * `background: true` and `canInterrupt: true`: the composer stays usable
 * (the runtime appends a follow-up without replacing its process). Stop can
 * close the owned process, or stop one task by id through `chat.stop-task`. `tasks`
 * rides along on both kinds whenever the session has any.
 *
 * A CloudCLI terminal shares ownership and can be stopped or handed off.
 * An external CLI is visible but has `canInterrupt: false`, since this server
 * does not own that process. `statusText` identifies where work is happening.
 */
type RunningSessionEntry = {
  sessionId: string;
  provider: LLMProvider;
  startedAt: number;
  lastSeq: number;
  background?: true;
  canInterrupt?: boolean;
  statusText?: string;
  tasks?: BackgroundTaskSummary[];
};

type CreateAppSessionResult = {
  sessionId: string;
  provider: LLMProvider;
  projectPath: string;
  sessionName: string;
};

type ArchivedSessionListItem = {
  sessionId: string;
  provider: LLMProvider;
  projectId: string | null;
  projectPath: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  gitBranch: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isProjectArchived: boolean;
};

type RecentSessionListItem = Pick<
  ArchivedSessionListItem,
  'sessionId' | 'provider' | 'projectId' | 'projectDisplayName' | 'sessionTitle' | 'gitBranch' | 'lastActivity'
>;

type RecentSessionsPage = {
  conversations: RecentSessionListItem[];
  total: number;
  hasMore: boolean;
};

type SessionDetails = {
  /** Canonical app-facing session id (may differ from the looked-up id when a provider-native id was given). */
  sessionId: string;
  provider: LLMProvider;
  summary: string;
  gitBranch: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isArchived: boolean;
  project: {
    projectId: string;
    path: string;
    fullPath: string;
    displayName: string;
    isStarred: boolean;
    isArchived: boolean;
  } | null;
};

const MAX_INITIAL_SESSION_NAME_VISUAL_WIDTH = 36;

const RUNTIME_CONTEXT_BLOCK_REGEX = /<cloudcli_runtime_context>[\s\S]*?<\/cloudcli_runtime_context>/gi;
const FENCED_CODE_BLOCK_REGEX = /```[\s\S]*?```/g;
const LEADING_MARKDOWN_REGEX = /^(?:[#>\-*+]+\s+|\d+\.\s+)+/;
const COURTESY_PREFIX_REGEX = /^(?:(?:你好|您好|嗨|哈喽|请问|麻烦你?|请帮我|帮我看一下|帮我看看|帮我查一下|帮我|帮忙)[，,：:\s]*|(?:hi|hello|hey|please\s+(?:help\s+me\s+)?|can\s+you\s+|could\s+you\s+)[,:\s]*)+/i;

function getCharacterVisualWidth(char: string): number {
  const codePoint = char.codePointAt(0) ?? 0;
  return codePoint > 0x2e7f ? 2 : 1;
}

function truncateByVisualWidth(text: string, maxWidth: number): string {
  const chars = Array.from(text);
  let width = 0;
  let lastWordBreakIndex = -1;
  let hasWideChar = false;

  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!;
    const charWidth = getCharacterVisualWidth(char);
    if (charWidth > 1) {
      hasWideChar = true;
    }
    const nextWidth = width + charWidth;
    if (nextWidth > maxWidth) {
      // For space-delimited Latin text, prefer breaking at the last word boundary
      // when it keeps at least half the budget so words are not awkwardly sliced.
      const sliceEnd = !hasWideChar && lastWordBreakIndex >= Math.floor(index * 0.5)
        ? lastWordBreakIndex
        : index;
      const truncated = chars.slice(0, sliceEnd).join('').trimEnd();
      return truncated ? `${truncated}…` : `${chars.slice(0, index).join('')}…`;
    }
    width = nextWidth;
    if (char === ' ') {
      lastWordBreakIndex = index;
    }
  }

  return text;
}

/**
 * Cleans and shortens the first user message into a readable placeholder title
 * before provider-native or AI-generated titles become available.
 */
function buildCloudCliSessionName(initialMessage: string): string {
  const withoutBlocks = initialMessage
    .replace(RUNTIME_CONTEXT_BLOCK_REGEX, ' ')
    .replace(FENCED_CODE_BLOCK_REGEX, ' ')
    .replace(/`([^`]+)`/g, '$1');

  const firstMeaningfulLine = withoutBlocks
    .split(/\r?\n/)
    .map((line) => line.trim().replace(LEADING_MARKDOWN_REGEX, '').trim())
    .find(Boolean) ?? '';

  const collapsed = firstMeaningfulLine.replace(/\s+/g, ' ').trim();
  if (!collapsed) {
    return 'Untitled Session';
  }

  const stripped = collapsed.replace(COURTESY_PREFIX_REGEX, '').trim();
  const candidate = stripped || collapsed;
  return truncateByVisualWidth(candidate, MAX_INITIAL_SESSION_NAME_VISUAL_WIDTH) || 'Untitled Session';
}

/**
 * Removes one file if it exists.
 */
async function removeFileIfExists(filePath: string): Promise<boolean> {
  try {
    await fsp.unlink(filePath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/**
 * Archive rows need a stable project label even when the owning project is not
 * part of the active sidebar payload. This lightweight resolver keeps the
 * archive API self-contained while still matching the project's stored display
 * name when one exists.
 */
function resolveProjectDisplayName(
  projectPath: string | null,
  customProjectName: string | null | undefined,
): string {
  const trimmedCustomName = typeof customProjectName === 'string' ? customProjectName.trim() : '';
  if (trimmedCustomName.length > 0) {
    return trimmedCustomName;
  }

  if (!projectPath) {
    return 'Unknown Project';
  }

  return path.basename(projectPath) || projectPath;
}

/**
 * Application service for provider-backed session message operations.
 *
 * Callers pass a provider id and this service resolves the concrete provider
 * class, keeping normalization/history call sites decoupled from implementation
 * file layout.
 */
export const sessionsService = {
  /**
   * Lists provider ids that can load session history and normalize live messages.
   */
  listProviderIds(): LLMProvider[] {
    return providerRegistry.listProviders().map((provider) => provider.id);
  },

  /**
   * Returns app-facing ids for provider runs that are currently processing,
   * plus every session whose background work outlived its turn.
   *
   * This is intentionally status-only: callers that only need sidebar activity
   * indicators should not attach to chat streams or request replayed messages.
   */
  async listRunningSessions(): Promise<RunningSessionEntry[]> {
    const entries: RunningSessionEntry[] = chatRunRegistry.listRunningRuns();
    const runningById = new Map(entries.map((entry) => [entry.sessionId, entry]));

    for (const provider of providerRegistry.listProviders()) {
      for (const { sessionId, tasks } of provider.runtime.listBackgroundWork?.() ?? []) {
        const running = runningById.get(sessionId);
        if (running) {
          running.tasks = tasks;
          continue;
        }
        entries.push({
          sessionId,
          provider: provider.id,
          startedAt: Math.min(...tasks.map((task) => task.startedAt)),
          // The completed run stays in the registry for a while, and a client
          // that subscribes with its lastSeq replays the tail it missed.
          lastSeq: chatRunRegistry.getRun(sessionId)?.lastSeq ?? 0,
          background: true,
          canInterrupt: true,
          tasks,
        });
        runningById.set(sessionId, entries[entries.length - 1]);
      }
    }

    // The chat-run registry only knows about turns CloudCLI drives itself, so
    // without this a session working under the Claude CLI — including one
    // CloudCLI spawned for its own Shell view — looks idle. A session already
    // listed above keeps its richer entry.
    for (const live of await listBusyClaudeCliSessions()) {
      const session = sessionsDb.getSessionByProviderSessionId(live.providerSessionId);
      if (!session || runningById.has(session.session_id)) {
        continue;
      }

      entries.push({
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        startedAt: live.startedAt,
        lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
        // Managed terminals share stop/takeover with chat. External CLI
        // processes remain report-only because CloudCLI does not own them.
        canInterrupt: sessionExecutionService.get(session.session_id)?.kind === 'terminal',
        statusText: 'Running in the Claude CLI',
      });
      runningById.set(session.session_id, entries[entries.length - 1]);
    }

    return entries;
  },

  /**
   * Returns the active conversation feed in true global activity order.
   */
  listRecentSessions(limit: number, offset: number): RecentSessionsPage {
    const page = sessionsDb.getRecentSessionsPage(limit, offset);
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();
    const conversations = page.sessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        gitBranch: session.git_branch ?? null,
        lastActivity: session.updated_at ?? session.created_at ?? null,
      };
    });

    return {
      conversations,
      total: page.total,
      hasMore: offset + conversations.length < page.total,
    };
  },

  /**
   * Resolves the provider-native session id a runtime needs for resume.
   *
   * Callers hand provider runtimes the stable app session id; the provider
   * CLIs/SDKs only understand their own native id, which lives on the session
   * row. Ids without a row are assumed to be provider-native already (direct
   * API callers that reference sessions the watcher has not indexed yet).
   */
  resolveProviderSessionId(sessionId: string | null | undefined): string | null {
    if (!sessionId) {
      return null;
    }

    const session = sessionsDb.getSessionById(sessionId);
    return session ? session.provider_session_id : sessionId;
  },

  /**
   * Normalizes one provider-native event into frontend session message events.
   */
  normalizeMessage(
    providerName: string,
    raw: unknown,
    sessionId: string | null,
  ): NormalizedMessage[] {
    return providerRegistry.resolveProvider(providerName).sessions.normalizeMessage(raw, sessionId);
  },

  /**
   * Allocates a stable app-facing session id before any provider run happens.
   *
   * This is the entry point of the session gateway: the frontend calls this
   * (via `POST /api/providers/sessions`) when the user starts a brand-new
   * chat, navigates to the returned id immediately, and the id never changes
   * for the lifetime of the conversation. The provider-native id is mapped to
   * this row later, when the provider runtime announces it mid-run. Its title
   * comes directly from the first visible CloudCLI message and is limited to
   * four whole words before any provider-owned storage exists.
   */
  createAppSession(
    provider: LLMProvider,
    projectPath: string,
    initialMessage: string,
  ): CreateAppSessionResult {
    const normalizedProjectPath = projectPath.trim();
    if (!normalizedProjectPath) {
      throw new AppError('projectPath is required.', {
        code: 'PROJECT_PATH_REQUIRED',
        statusCode: 400,
      });
    }

    const sessionId = randomUUID();
    const sessionName = buildCloudCliSessionName(initialMessage);
    const gitBranch = readWorkspaceGitBranchSync(normalizedProjectPath);
    sessionsDb.createAppSession(sessionId, provider, normalizedProjectPath, sessionName, {
      nameSource: 'initial',
      gitBranch,
    });

    return {
      sessionId,
      provider,
      projectPath: normalizedProjectPath,
      sessionName,
    };
  },

  /**
   * Branches a session into an independent one containing its conversation up
   * to `upToAnchorId` (the whole thing when omitted).
   *
   * The source is left completely untouched — this is the "try two approaches"
   * action, not a destructive one.
   */
  async forkSessionById(
    sessionId: string,
    options: { upToAnchorId?: string; title?: string } = {},
  ): Promise<CreateAppSessionResult> {
    const source = sessionsDb.getSessionById(sessionId);
    if (!source) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = source.provider as LLMProvider;
    const fork = providerRegistry.resolveProvider(provider).fork;
    if (!fork) {
      throw new AppError(`Sessions cannot be forked for provider "${provider}".`, {
        code: 'FORK_NOT_SUPPORTED',
        statusCode: 409,
      });
    }

    // A session that has never run has no transcript to copy, so there is
    // nothing a fork of it could resume from. Antigravity forks via ACP RPC by
    // provider_session_id even before its log mirror path is indexed.
    if (!source.provider_session_id || (!source.jsonl_path && provider !== 'antigravity')) {
      throw new AppError('This session has not produced a transcript yet.', {
        code: 'FORK_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }

    let forkAnchorId = options.upToAnchorId;
    if (provider === 'antigravity') {
      if (forkAnchorId) {
        throw new AppError('Antigravity 目前仅支持从侧边栏分支整个会话，暂不支持从中间消息截断分支。', {
          code: 'FORK_POINT_NOT_SUPPORTED',
          statusCode: 409,
        });
      }
    } else {
      const history = await sessionsService.fetchHistory(sessionId, { limit: null });
      const forkPoints = history.messages.filter(message => message.forkAnchorId);
      if (forkAnchorId) {
        const selected = history.messages.find(message => message.forkAnchorId === forkAnchorId || message.transcriptAnchorId === forkAnchorId);
        if (!selected?.forkAnchorId) {
          throw new AppError('该位置尚未形成完整回复，请等待本轮结束后再创建分支。', { code: 'FORK_POINT_NOT_READY', statusCode: 409 });
        }
        forkAnchorId = selected.forkAnchorId;
      } else if (forkPoints.length) {
        forkAnchorId = forkPoints.at(-1)!.forkAnchorId;
      } else {
        throw new AppError('还没有可用于分支的完整回复，请等待回复完成后重试。', { code: 'FORK_POINT_NOT_READY', statusCode: 409 });
      }
    }
    const latest = sessionsDb.getSessionById(sessionId);
    if (latest?.provider_session_id !== source.provider_session_id || latest?.jsonl_path !== source.jsonl_path) {
      throw new AppError('原会话在创建分支期间发生了变化，请重试。', { code: 'FORK_SOURCE_CHANGED', statusCode: 409 });
    }

    const sessionName = options.title?.trim()
      || `${source.custom_name?.trim() || 'Session'} (fork)`;

    const forked = await fork.forkSession({
      providerSessionId: source.provider_session_id,
      jsonlPath: source.jsonl_path ?? '',
      projectPath: source.project_path ?? '',
      upToAnchorId: forkAnchorId,
      title: sessionName,
    });

    const forkSessionId = randomUUID();
    sessionsDb.createForkedSession({
      sessionId: forkSessionId,
      provider,
      projectPath: source.project_path ?? '',
      customName: sessionName,
      providerSessionId: forked.providerSessionId,
      jsonlPath: forked.jsonlPath,
      forkedFromSessionId: sessionId,
      // A fork that silently dropped to the catalog default would answer
      // differently from the conversation it was branched from.
      model: source.model,
      effort: source.effort,
    });

    await broadcastSessionUpserted(forkSessionId);

    return {
      sessionId: forkSessionId,
      provider,
      projectPath: source.project_path ?? '',
      sessionName,
    };
  },

  /**
   * Resolves the provider-native id only for an explicit user copy action.
   * Normal session payloads continue to expose only the stable app id.
   */
  getProviderSessionId(sessionId: string): string {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!session.provider_session_id) {
      throw new AppError('This session ID is not available yet.', {
        code: 'PROVIDER_SESSION_ID_NOT_AVAILABLE',
        statusCode: 409,
      });
    }

    return session.provider_session_id;
  },

  /**
   * Fetches persisted history by app session id.
   *
   * Provider and provider-specific lookup hints are resolved from the indexed
   * session metadata in the database. The provider adapter receives the
   * provider-native session id (the one written into transcripts on disk),
   * and every returned message is remapped back to the app session id so
   * provider ids never reach the frontend.
   */
  /**
   * Resolves where a conversation must resume from so that one already-sent
   * message, and everything after it, is replaced.
   *
   * Returns `null` when the provider cannot do this at all, which is how the
   * chat gateway knows to refuse the request rather than silently sending the
   * edit as a new message at the end of the conversation.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null } | null> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    if (!sessions.resolveEditAnchor) {
      return null;
    }

    return sessions.resolveEditAnchor(sessionId, anchorId);
  },

  /**
   * Whether editing a message on this session's provider means rewinding it on
   * disk first, rather than handing the anchor to the runtime as a resume
   * option.
   *
   * Answering this without doing anything is the point: the rewind moves the
   * session onto a different provider transcript and cannot be undone, so the
   * gateway has to know which shape the run takes before it commits to one.
   */
  providerRewindsForEdit(sessionId: string): boolean {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    return Boolean(providerRegistry.resolveProvider(session.provider as LLMProvider).sessions.rewindSession);
  },

  /**
   * Rewinds a session on disk so `keepThroughId` is the last row it holds.
   *
   * Only call this once the run is admitted — see `providerRewindsForEdit`.
   */
  async rewindSessionForEdit(sessionId: string, keepThroughId: string | null): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    await sessions.rewindSession?.(sessionId, keepThroughId);
  },

  async fetchHistory(
    sessionId: string,
    options: Pick<FetchHistoryOptions, 'limit' | 'offset' | 'before'> = {},
  ): Promise<FetchHistoryResult> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    // App-created sessions that never produced a provider transcript yet
    // (e.g. first message still streaming) simply have no history.
    if (!session.provider_session_id) {
      return {
        messages: [],
        total: 0,
        hasMore: false,
        offset: options.offset ?? 0,
        limit: options.limit ?? null,
      };
    }

    const provider = session.provider as LLMProvider;
    const providerSessions = providerRegistry.resolveProvider(provider).sessions;
    const result = await providerSessions.fetchHistory(sessionId, {
      limit: options.limit ?? null,
      offset: options.offset ?? 0,
      projectPath: session.project_path ?? '',
      providerSessionId: session.provider_session_id,
    });

    return {
      ...result,
      messages: result.messages.map((message) => ({
        ...message,
        sessionId,
      })),
    };
  },

  /**
   * Imports or reconciles a session's provider-native disk/DB transcript into
   * the unified SQLite `session_timeline_items` projection. Guards against
   * concurrent live writes and edit truncations using a `(seq, revision)` CAS.
   */
  async syncTimelineFromDisk(
    sessionId: string,
    options: { forceReplace?: boolean; allowWhileRunning?: boolean } = {},
  ): Promise<{ replaced: boolean; tokenUsage?: unknown }> {
    const existingSync = inFlightTimelineSyncs.get(sessionId);
    if (existingSync && !options.forceReplace) {
      return existingSync;
    }

    const syncPromise = (async () => {
      if (!options.allowWhileRunning && chatRunRegistry.isProcessing(sessionId)) {
        return { replaced: false };
      }

      const session = sessionsDb.getSessionById(sessionId);
      if (!session?.provider_session_id) {
        return { replaced: false };
      }

      const startCursor = sessionTimelineDb.getCursor(sessionId);
      const provider = session.provider as LLMProvider;
      const providerSessions = providerRegistry.resolveProvider(provider).sessions;
      const fileStat = await statSessionTranscriptFile(provider, session.jsonl_path, session.provider_session_id);
      const history = await providerSessions.fetchHistory(sessionId, {
        limit: null,
        offset: 0,
        projectPath: session.project_path ?? '',
        providerSessionId: session.provider_session_id,
      });

      if (!options.allowWhileRunning && chatRunRegistry.isProcessing(sessionId)) {
        return { replaced: false, tokenUsage: history.tokenUsage };
      }

      const projectedItems = foldNormalizedMessagesToTimelineItems(history.messages);
      const result = sessionTimelineDb.reconcileFromDisk(sessionId, projectedItems, {
        sourcePath: fileStat?.path ?? session.jsonl_path ?? null,
        sourceMtimeMs: fileStat?.mtimeMs ?? null,
        sourceSize: fileStat?.size ?? null,
        tokenUsage: history.tokenUsage,
        expectedCursor: startCursor,
        forceReplace: options.forceReplace,
      });

      return { replaced: result.replaced, tokenUsage: history.tokenUsage };
    })();

    inFlightTimelineSyncs.set(sessionId, syncPromise);
    try {
      return await syncPromise;
    } finally {
      if (inFlightTimelineSyncs.get(sessionId) === syncPromise) {
        inFlightTimelineSyncs.delete(sessionId);
      }
    }
  },

  /**
   * Returns a bounded turn-window snapshot (or the full timeline when `full`
   * is true) from SQLite. Cold or externally modified sessions are imported
   * from the provider's native transcript once and cached by `(mtime, size)`.
   */
  async fetchTimeline(
    sessionId: string,
    options: { before?: number | null; full?: boolean; forceSync?: boolean } = {},
  ): Promise<TimelineSnapshot> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (chatRunRegistry.isProcessing(sessionId)) {
      chatRunRegistry.flushSessionStreams(sessionId);
      return sessionTimelineDb.readSnapshot(sessionId, options);
    }

    if (session.provider_session_id) {
      const provider = session.provider as LLMProvider;
      const state = sessionTimelineDb.getState(sessionId);
      const itemCount = sessionTimelineDb.countItems(sessionId);

      let needsSync = Boolean(options.forceSync) || itemCount === 0 || !state;
      if (!needsSync && state && FILE_BACKED_PROVIDERS.has(provider)) {
        const fileStat = await statSessionTranscriptFile(provider, session.jsonl_path, session.provider_session_id);
        if (
          fileStat
          && (
            state.sourcePath !== fileStat.path
            || state.sourceMtimeMs !== fileStat.mtimeMs
            || state.sourceSize !== fileStat.size
          )
        ) {
          needsSync = true;
        }
      } else if (!needsSync && state && !FILE_BACKED_PROVIDERS.has(provider)) {
        if (Date.now() - state.updatedAt > DB_PROVIDER_SYNC_TTL_MS) {
          needsSync = true;
        }
      }

      if (needsSync) {
        await this.syncTimelineFromDisk(sessionId, { forceReplace: Boolean(options.forceSync) });
      }
    }

    return sessionTimelineDb.readSnapshot(sessionId, options);
  },

  /**
   * Post-turn or history-changed reconciliation: enriches anchors, disk-only
   * metadata, and token usage, returning whether the projected items changed.
   */
  async reconcileTimelineFromDisk(
    sessionId: string,
    options: { allowWhileRunning?: boolean } = {},
  ): Promise<{ replaced: boolean; snapshot: TimelineSnapshot; tokenUsage?: unknown }> {
    const { replaced, tokenUsage } = await this.syncTimelineFromDisk(sessionId, options);
    const snapshot = sessionTimelineDb.readSnapshot(sessionId);
    return { replaced, snapshot, tokenUsage };
  },

  /**
   * Reads what one agent of a workflow run did, for the card that opened it.
   *
   * Not found covers both a provider that spawns no workflow agents and a run
   * that left no transcript for this agent: either way there is nothing to
   * show, and the card says so in one line.
   */
  async readWorkflowAgentActivity(sessionId: string, runId: string, agentId: string): Promise<WorkflowAgentActivity> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    const activity = await sessions.readWorkflowAgentActivity?.(sessionId, runId, agentId);
    if (!activity) {
      throw new AppError(`Workflow agent "${agentId}" was not found.`, {
        code: 'WORKFLOW_AGENT_NOT_FOUND',
        statusCode: 404,
      });
    }

    return activity;
  },

  /**
   * Resolves one session (by app id, falling back to the provider-native id)
   * to its metadata plus the owning project.
   *
   * This backs deep links like `/session/:sessionId`: the frontend's paginated
   * project payloads only carry each project's first session page, so a
   * session opened directly by URL may not be present client-side at all —
   * this lookup is the authoritative way to learn which project owns it.
   */
  getSessionDetailsById(sessionId: string): SessionDetails {
    const session =
      sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const projectPath = session.project_path?.trim() ? session.project_path : null;
    const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;

    return {
      sessionId: session.session_id,
      provider: session.provider as LLMProvider,
      summary: session.custom_name?.trim() || '',
      gitBranch: session.git_branch ?? null,
      createdAt: session.created_at ?? null,
      updatedAt: session.updated_at ?? null,
      lastActivity: session.updated_at ?? session.created_at ?? null,
      isArchived: Boolean(session.isArchived),
      project: project && projectPath
        ? {
            projectId: project.project_id,
            path: projectPath,
            fullPath: projectPath,
            displayName: resolveProjectDisplayName(projectPath, project.custom_project_name),
            isStarred: Boolean(project.isStarred),
            isArchived: Boolean(project.isArchived),
          }
        : null,
    };
  },

  /**
   * Returns archived sessions with enough project metadata for the sidebar to
   * group, filter, open, and restore them without a per-row follow-up query.
   */
  listArchivedSessions(): ArchivedSessionListItem[] {
    const archivedSessions = sessionsDb.getArchivedSessions();
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();

    return archivedSessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectPath,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        gitBranch: session.git_branch ?? null,
        createdAt: session.created_at ?? null,
        updatedAt: session.updated_at ?? null,
        lastActivity: session.updated_at ?? session.created_at ?? null,
        isProjectArchived: Boolean(project?.isArchived),
      };
    });
  },

  /**
   * Archives or permanently deletes one persisted session row by id.
   *
   * Soft-delete mirrors the project behavior by toggling `isArchived` so the
   * row disappears from active lists but remains restorable. Force-delete
   * optionally removes the transcript file before deleting the database row.
   */
  async deleteOrArchiveSessionById(
    sessionId: string,
    options: {
      force?: boolean;
      deletedFromDisk?: boolean;
    } = {},
  ): Promise<{ sessionId: string; action: 'archived' | 'deleted'; deletedFromDisk: boolean }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!options.force) {
      sessionsDb.updateSessionIsArchived(sessionId, true);
      return {
        sessionId,
        action: 'archived',
        deletedFromDisk: false,
      };
    }

    let removedFromDisk = false;
    if (options.deletedFromDisk) {
      // Every file the conversation has lived in, not just the one the row
      // points at now: editing a message on a provider that rewinds by
      // branching moves the session onto a copy and leaves the earlier
      // transcript behind. Deleting only the current one would leave the
      // replaced turns on disk, and unreachable through the app.
      const transcripts = [
        ...(session.jsonl_path ? [session.jsonl_path] : []),
        ...sessionsDb.getSupersededTranscriptPaths(sessionId),
      ];
      for (const transcript of transcripts) {
        removedFromDisk = (await removeFileIfExists(transcript)) || removedFromDisk;
      }
    }

    if (session.provider === 'antigravity') {
      await cleanupAntigravityCheckpointsForSession(sessionId);
    }
    sessionTimelineDb.clearSession(sessionId);
    sessionsDb.clearSupersededProviderSessions(sessionId);
    const deleted = sessionsDb.deleteSessionById(sessionId);
    if (!deleted) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    return {
      sessionId,
      action: 'deleted',
      deletedFromDisk: removedFromDisk,
    };
  },

  /**
   * Restores one archived session back into the active sidebar lists.
   */
  restoreSessionById(sessionId: string): { sessionId: string; isArchived: false } {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionIsArchived(sessionId, false);
    return { sessionId, isArchived: false };
  },

  /**
   * Renames one session by id without requiring the caller to pass provider.
   */
  renameSessionById(sessionId: string, summary: string): { sessionId: string; summary: string } {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionCustomName(sessionId, summary);
    return { sessionId, summary };
  },
};
