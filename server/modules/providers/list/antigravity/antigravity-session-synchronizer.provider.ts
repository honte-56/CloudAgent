import { access, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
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

function isInternalOrTempPath(candidate: string, geminiRoot: string): boolean {
  const resolved = path.resolve(candidate);
  const normalizedGemini = path.resolve(geminiRoot);
  if (resolved === normalizedGemini || resolved.startsWith(`${normalizedGemini}${path.sep}`)) {
    return true;
  }
  const tmpDir = path.resolve(os.tmpdir());
  return resolved === tmpDir || resolved.startsWith(`${tmpDir}${path.sep}`);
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

  async synchronize(since?: Date): Promise<number> {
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
        const synced = await this.upsertTranscript(sessionId, filePath, historyMap);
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

    const historyMap = await readHistoryLookup(path.join(this.getGeminiDir(), 'antigravity-cli', 'history.jsonl'));
    return this.upsertTranscript(sessionId, normalized, historyMap);
  }

  private async upsertTranscript(
    sessionId: string,
    filePath: string,
    historyMap: Map<string, AntigravityHistoryEntry>,
  ): Promise<string | null> {
    if (sessionsDb.isProviderSessionSuperseded(sessionId, this.provider)) {
      return null;
    }

    const parsed = await this.parseTranscriptMetadata(sessionId, filePath, historyMap.get(sessionId));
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
    );
  }

  private async parseTranscriptMetadata(
    sessionId: string,
    filePath: string,
    historyEntry?: AntigravityHistoryEntry,
  ): Promise<{ sessionId: string; projectPath: string; sessionName: string } | null> {
    let content: string;
    try {
      content = await readFile(filePath, 'utf8');
    } catch {
      return null;
    }

    const geminiDir = this.getGeminiDir();
    let firstPrompt = '';
    let inferredPath: string | null = historyEntry?.cwd ? normalizeProjectPath(historyEntry.cwd) : null;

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

      if (!inferredPath && Array.isArray(step.tool_calls)) {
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
            inferredPath = resolvedRoot;
            break;
          }
        }
      }

      if (firstPrompt && inferredPath) {
        break;
      }
    }

    const existing = sessionsDb.getSessionByProviderSessionId(sessionId)
      ?? sessionsDb.getSessionById(sessionId);
    const projectPath = inferredPath ?? existing?.project_path ?? null;
    if (!projectPath) {
      return null;
    }

    const existingName = existing?.custom_name;
    const sessionName = existingName && existingName !== 'Antigravity Session'
      ? existingName
      : normalizeSessionName(historyEntry?.title ?? firstPrompt, 'Antigravity Session');

    return {
      sessionId,
      projectPath,
      sessionName,
    };
  }
}
