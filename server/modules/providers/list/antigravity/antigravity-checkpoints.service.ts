import { readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  antigravityCheckpointsDb,
  sessionsDb,
  type AntigravityEditCheckpointRow,
} from '@/modules/database/index.js';
import { AntigravityForkProvider } from '@/modules/providers/list/antigravity/antigravity-fork.provider.js';
import { cleanAntigravityUserPrompt } from '@/modules/providers/list/antigravity/antigravity-items.provider.js';
import { resolveAntigravityTranscriptPath } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import {
  parseFilesInputTag,
  parseImagesInputTag,
  readObjectRecord,
  readOptionalString,
  sanitizeLeafDirectoryName,
} from '@/shared/index.js';

export const MAX_ANTIGRAVITY_EDIT_CHECKPOINTS = 3;

const inFlightCheckpointSessions = new Set<string>();

type ForkProviderLike = {
  forkSession(input: {
    providerSessionId: string;
    jsonlPath: string;
    projectPath: string;
    upToAnchorId?: string;
    title?: string;
  }): Promise<{ providerSessionId: string; jsonlPath: string }>;
};

/**
 * Counts visible user turns in an Antigravity transcript file using the exact
 * same filtering rules as `AntigravitySessionsProvider`, so checkpoint turn
 * ordinals align 1:1 with rendered user message anchors.
 */
export async function countAntigravityUserTurns(transcriptPath: string): Promise<number> {
  try {
    const content = await readFile(transcriptPath, 'utf8');
    let count = 0;
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let step: Record<string, unknown> | null = null;
      try {
        step = readObjectRecord(JSON.parse(trimmed));
      } catch {
        continue;
      }
      if (!step || readOptionalString(step.type) !== 'USER_INPUT') {
        continue;
      }
      const cleaned = cleanAntigravityUserPrompt(typeof step.content === 'string' ? step.content : '');
      const parsedImages = parseImagesInputTag(cleaned);
      const parsedFiles = parseFilesInputTag(parsedImages.text);
      if (parsedFiles.text || parsedImages.attachments.length > 0 || parsedFiles.attachments.length > 0) {
        count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

/**
 * Removes on-disk brain directories for pruned or discarded checkpoint sessions.
 * Strictly scopes deletions to `~/.gemini/antigravity-cli/brain/<sessionId>`.
 */
export async function cleanupAntigravityCheckpointArtifacts(
  rows: AntigravityEditCheckpointRow[],
  homeDirectory = os.homedir(),
): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  const cliBrainRoot = path.resolve(homeDirectory, '.gemini', 'antigravity-cli', 'brain');
  for (const row of rows) {
    try {
      const safeId = sanitizeLeafDirectoryName(row.checkpoint_provider_session_id, 'checkpoint session id');
      const brainDir = path.resolve(cliBrainRoot, safeId);
      if (path.dirname(brainDir) === cliBrainRoot) {
        await rm(brainDir, { recursive: true, force: true });
      }
    } catch {
      // Ignore cleanup failures so editing and pruning stay resilient.
    }
  }
}

/**
 * Captures a hidden ACP fork checkpoint immediately after an Antigravity turn
 * completes so the *next* user message sent in this session can later be edited
 * by rewinding to this exact native state.
 */
export async function captureAntigravityTurnCheckpoint(
  sessionId: string,
  options?: {
    forkProvider?: ForkProviderLike;
    maxCheckpoints?: number;
    homeDirectory?: string;
  },
): Promise<void> {
  if (inFlightCheckpointSessions.has(sessionId)) {
    return;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session || session.provider !== 'antigravity' || !session.provider_session_id) {
    return;
  }

  const transcriptPath = session.jsonl_path
    ?? await resolveAntigravityTranscriptPath(session.provider_session_id, options?.homeDirectory);
  if (!transcriptPath) {
    return;
  }

  const completedUserTurns = await countAntigravityUserTurns(transcriptPath);
  if (completedUserTurns < 1) {
    return;
  }

  inFlightCheckpointSessions.add(sessionId);
  try {
    const forkProvider = options?.forkProvider ?? new AntigravityForkProvider();
    const forked = await forkProvider.forkSession({
      providerSessionId: session.provider_session_id,
      jsonlPath: transcriptPath,
      projectPath: session.project_path ?? '',
    });

    // Re-check that the session has not been rewound or deleted while the RPC was in flight.
    const latest = sessionsDb.getSessionById(sessionId);
    if (!latest || latest.provider_session_id !== session.provider_session_id) {
      await cleanupAntigravityCheckpointArtifacts(
        [{
          id: 0,
          session_id: sessionId,
          turn_ordinal: completedUserTurns,
          checkpoint_provider_session_id: forked.providerSessionId,
          checkpoint_jsonl_path: forked.jsonlPath,
          created_at: '',
        }],
        options?.homeDirectory,
      );
      return;
    }

    const replaced = antigravityCheckpointsDb.upsert({
      sessionId,
      turnOrdinal: completedUserTurns,
      checkpointProviderSessionId: forked.providerSessionId,
      checkpointJsonlPath: forked.jsonlPath,
    });
    const pruned = antigravityCheckpointsDb.pruneExcess(
      sessionId,
      options?.maxCheckpoints ?? MAX_ANTIGRAVITY_EDIT_CHECKPOINTS,
    );

    const toCleanup = [...(replaced ? [replaced] : []), ...pruned];
    if (toCleanup.length > 0) {
      await cleanupAntigravityCheckpointArtifacts(toCleanup, options?.homeDirectory);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[AntigravityCheckpoints] Failed to capture post-turn edit checkpoint:', {
      sessionId,
      error: message,
    });
  } finally {
    inFlightCheckpointSessions.delete(sessionId);
  }
}

/**
 * Used by the websocket module after an Antigravity turn completes to capture a
 * hidden pre-turn checkpoint in the background without blocking the response.
 */
export function scheduleAntigravityTurnCheckpoint(sessionId: string): void {
  void captureAntigravityTurnCheckpoint(sessionId);
}

/**
 * Removes all persisted checkpoint rows and brain directories owned by a
 * session when that session is permanently deleted.
 */
export async function cleanupAntigravityCheckpointsForSession(
  sessionId: string,
  homeDirectory = os.homedir(),
): Promise<void> {
  const removed = antigravityCheckpointsDb.deleteAllForSession(sessionId);
  await cleanupAntigravityCheckpointArtifacts(removed, homeDirectory);
}
