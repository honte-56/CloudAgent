import fsSync from 'node:fs';
import { access, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { antigravityCheckpointsDb, sessionsDb } from '@/modules/database/index.js';
import { cleanAntigravityUserPrompt } from '@/modules/providers/list/antigravity/antigravity-items.provider.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import type { AnyRecord } from '@/shared/types.js';
import {
  findTopmostGitRoot,
  normalizeProjectPath,
  normalizeSessionName,
  readFileTimestamps,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

type AntigravityHistoryEntry = {
  cwd?: string;
  title?: string;
};

type AntigravitySummaryDbRow = {
  conversation_id: string | null;
  title: string | null;
  workspace_uris: string | null;
};

const VALID_CONVERSATION_DIR_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;

function unwrapArgString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === 'string' ? parsed : trimmed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function isWithinDirectory(resolvedPath: string, directoryPath: string): boolean {
  const normalizedDir = path.resolve(directoryPath);
  return resolvedPath === normalizedDir || resolvedPath.startsWith(`${normalizedDir}${path.sep}`);
}

function isInternalOrTempPath(candidate: string, geminiRoot: string): boolean {
  const resolved = path.resolve(candidate);
  if (isWithinDirectory(resolved, geminiRoot)) {
    return true;
  }
  if (isWithinDirectory(resolved, path.join(os.homedir(), '.cloudcli'))) {
    return true;
  }
  return isWithinDirectory(resolved, os.tmpdir());
}

function extractWorkspacePathFromUris(rawWorkspaceUris: unknown): string | undefined {
  const raw = readOptionalString(rawWorkspaceUris);
  if (!raw) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return undefined;
    }
    for (const item of parsed) {
      const uri = readOptionalString(item);
      if (!uri) {
        continue;
      }
      if (uri.startsWith('file://')) {
        try {
          return fileURLToPath(uri);
        } catch {
          continue;
        }
      }
      if (path.isAbsolute(uri)) {
        return uri;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function readSummaryDbLookup(
  dbPaths: string[],
  targetSessionId?: string,
): Map<string, AntigravityHistoryEntry> {
  const map = new Map<string, AntigravityHistoryEntry>();
  for (const dbPath of dbPaths) {
    if (!fsSync.existsSync(dbPath)) {
      continue;
    }
    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      const rows = (targetSessionId
        ? db
            .prepare(
              'SELECT conversation_id, title, workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1',
            )
            .all(targetSessionId)
        : db
            .prepare('SELECT conversation_id, title, workspace_uris FROM conversation_summaries')
            .all()) as AntigravitySummaryDbRow[];

      for (const row of rows) {
        const id = readOptionalString(row.conversation_id);
        if (!id || map.has(id)) {
          continue;
        }
        const cwd = extractWorkspacePathFromUris(row.workspace_uris);
        const title = readOptionalString(row.title);
        if (cwd || title) {
          map.set(id, { cwd, title });
        }
      }
    } catch {
      // Optional SQLite index; older or brand-new installs may not have it yet.
    } finally {
      db?.close();
    }
  }
  return map;
}

function mergeHistoryEntry(
  primary?: AntigravityHistoryEntry,
  fallback?: AntigravityHistoryEntry,
): AntigravityHistoryEntry | undefined {
  if (!primary && !fallback) {
    return undefined;
  }
  return {
    cwd: primary?.cwd ?? fallback?.cwd,
    title: primary?.title ?? fallback?.title,
  };
}

async function resolveProjectRootForCandidate(candidatePath: string): Promise<string | null> {
  const resolved = path.resolve(candidatePath);
  try {
    await access(resolved);
  } catch {
    return null;
  }
  const gitRoot = await findTopmostGitRoot(resolved);
  if (gitRoot) {
    return normalizeProjectPath(gitRoot);
  }
  return normalizeProjectPath(path.extname(resolved) ? path.dirname(resolved) : resolved);
}

async function readHistoryLookup(historyPath: string): Promise<Map<string, AntigravityHistoryEntry>> {
  const map = new Map<string, AntigravityHistoryEntry>();
  try {
    const content = await readFile(historyPath, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        const record = readObjectRecord(JSON.parse(trimmed));
        const id = readOptionalString(record?.conversationId)
          ?? readOptionalString(record?.sessionId)
          ?? readOptionalString(record?.id);
        if (!id) {
          continue;
        }
        map.set(id, {
          cwd: readOptionalString(record?.cwd) ?? readOptionalString(record?.workspacePath) ?? readOptionalString(record?.projectPath),
          title: readOptionalString(record?.title) ?? readOptionalString(record?.displayName) ?? readOptionalString(record?.summary),
        });
      } catch {
        // Ignore malformed history rows.
      }
    }
  } catch {
    // Optional index file.
  }
  return map;
}

async function discoverTranscriptFiles(brainRoot: string, since?: Date): Promise<Array<{ sessionId: string; filePath: string }>> {
  const discovered: Array<{ sessionId: string; filePath: string }> = [];
  let entries;
  try {
    entries = await readdir(brainRoot, { withFileTypes: true });
  } catch {
    return discovered;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || !VALID_CONVERSATION_DIR_PATTERN.test(entry.name)) {
      continue;
    }
    const transcriptPath = path.join(brainRoot, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const timestamps = await readFileTimestamps(transcriptPath);
      if (since && timestamps.updatedAt && new Date(timestamps.updatedAt).getTime() < since.getTime()) {
        continue;
      }
      discovered.push({ sessionId: entry.name, filePath: transcriptPath });
    } catch {
      // Missing transcript for this brain directory.
    }
  }
  return discovered;
}

/**
 * Session synchronizer indexing Antigravity CLI and desktop brain transcripts
 * into `sessionsDb`.
 */
export class AntigravitySessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'antigravity' as const;

  private getGeminiDir(): string {
    return path.join(os.homedir(), '.gemini');
  }

  private getBrainRoots(): string[] {
    const geminiDir = this.getGeminiDir();
    return [
      path.join(geminiDir, 'antigravity-cli', 'brain'),
      path.join(geminiDir, 'antigravity', 'brain'),
    ];
  }

  private getSummaryDbPaths(): string[] {
    const geminiDir = this.getGeminiDir();
    return [
      path.join(geminiDir, 'antigravity-cli', 'conversation_summaries.db'),
      path.join(geminiDir, 'antigravity', 'conversation_summaries.db'),
    ];
  }

  async synchronize(since?: Date): Promise<number> {
    const summaryMap = readSummaryDbLookup(this.getSummaryDbPaths());
    const historyMap = await readHistoryLookup(path.join(this.getGeminiDir(), 'antigravity-cli', 'history.jsonl'));
    const seenSessionIds = new Set<string>();
    let processed = 0;

    for (const root of this.getBrainRoots()) {
      const files = await discoverTranscriptFiles(root, since);
      for (const { sessionId, filePath } of files) {
        if (seenSessionIds.has(sessionId)) {
          continue;
        }
        seenSessionIds.add(sessionId);
        const historyEntry = mergeHistoryEntry(summaryMap.get(sessionId), historyMap.get(sessionId));
        const synced = await this.upsertTranscript(sessionId, filePath, historyEntry);
        if (synced) {
          processed += 1;
        }
      }
    }

    return processed;
  }

  async synchronizeFile(filePath: string): Promise<string | null> {
    const normalized = path.resolve(filePath);
    if (path.basename(normalized) !== 'transcript.jsonl') {
      return null;
    }

    const logsDir = path.dirname(normalized);
    const systemDir = path.dirname(logsDir);
    const sessionDir = path.dirname(systemDir);
    const brainRoot = path.dirname(sessionDir);
    const sessionId = path.basename(sessionDir);

    if (
      path.basename(logsDir) !== 'logs'
      || path.basename(systemDir) !== '.system_generated'
      || !this.getBrainRoots().some((root) => path.resolve(root) === brainRoot)
      || sessionId.startsWith('.')
      || !VALID_CONVERSATION_DIR_PATTERN.test(sessionId)
    ) {
      return null;
    }

    const summaryMap = readSummaryDbLookup(this.getSummaryDbPaths(), sessionId);
    const historyMap = await readHistoryLookup(path.join(this.getGeminiDir(), 'antigravity-cli', 'history.jsonl'));
    const historyEntry = mergeHistoryEntry(summaryMap.get(sessionId), historyMap.get(sessionId));
    return this.upsertTranscript(sessionId, normalized, historyEntry);
  }

  private async upsertTranscript(
    sessionId: string,
    filePath: string,
    historyEntry?: AntigravityHistoryEntry,
  ): Promise<string | null> {
    if (
      sessionsDb.isProviderSessionSuperseded(sessionId, this.provider)
      || antigravityCheckpointsDb.isCheckpointProviderSession(sessionId)
    ) {
      return null;
    }

    const parsed = await this.parseTranscriptMetadata(sessionId, filePath, historyEntry);
    if (!parsed) {
      return null;
    }

    const timestamps = await readFileTimestamps(filePath);
    return sessionsDb.createSession(
      parsed.sessionId,
      this.provider,
      parsed.projectPath,
      parsed.sessionName,
      timestamps.createdAt,
      timestamps.updatedAt,
      filePath,
      {
        nameSource: parsed.nameSource ?? null,
      },
    );
  }

  private async parseTranscriptMetadata(
    sessionId: string,
    filePath: string,
    historyEntry?: AntigravityHistoryEntry,
  ): Promise<{ sessionId: string; projectPath: string; sessionName: string; nameSource?: 'provider' | 'initial' | null } | null> {
    let content: string;
    try {
      content = await readFile(filePath, 'utf8');
    } catch {
      return null;
    }

    const existing = sessionsDb.getSessionByProviderSessionId(sessionId)
      ?? sessionsDb.getSessionById(sessionId);
    const isAppOwnedSession = Boolean(existing && existing.session_id !== sessionId && existing.project_path);
    const authoritativePath = historyEntry?.cwd ? normalizeProjectPath(historyEntry.cwd) : null;
    // App-created sessions keep their chosen workspace; CLI-indexed sessions
    // prefer Antigravity's own workspace index, then an already-recorded path,
    // and only inspect tool-call file arguments as a last-resort fallback.
    let projectPath: string | null = isAppOwnedSession
      ? existing!.project_path
      : (authoritativePath ?? existing?.project_path ?? null);

    const geminiDir = this.getGeminiDir();
    let firstPrompt = '';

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

      if (!firstPrompt && step.type === 'USER_INPUT' && typeof step.content === 'string') {
        firstPrompt = cleanAntigravityUserPrompt(step.content);
      }

      if (!projectPath && Array.isArray(step.tool_calls)) {
        for (const rawCall of step.tool_calls) {
          const call = readObjectRecord(rawCall);
          const args = readObjectRecord(call?.args);
          if (!args) {
            continue;
          }
          const rawCandidate = unwrapArgString(args.Path ?? args.file_path ?? args.path ?? args.cwd);
          if (!rawCandidate || !path.isAbsolute(rawCandidate) || isInternalOrTempPath(rawCandidate, geminiDir)) {
            continue;
          }
          const resolvedRoot = await resolveProjectRootForCandidate(rawCandidate);
          if (resolvedRoot) {
            projectPath = resolvedRoot;
            break;
          }
        }
      }

      if (firstPrompt && projectPath) {
        break;
      }
    }

    if (!projectPath) {
      return null;
    }

    const existingName = existing?.custom_name;
    const isInitialPlaceholder = existing?.name_source === 'initial';
    const providerTitle = historyEntry?.title?.trim() || undefined;

    if (isInitialPlaceholder && providerTitle) {
      return {
        sessionId,
        projectPath,
        sessionName: normalizeSessionName(providerTitle, 'Antigravity Session'),
        nameSource: 'provider',
      };
    }

    const sessionName = existingName && existingName !== 'Antigravity Session'
      ? existingName
      : normalizeSessionName(providerTitle ?? firstPrompt, 'Antigravity Session');

    return {
      sessionId,
      projectPath,
      sessionName,
      nameSource: !existingName && providerTitle ? 'provider' : null,
    };
  }
}
