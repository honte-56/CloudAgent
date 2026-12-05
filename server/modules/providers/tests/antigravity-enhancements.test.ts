import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  antigravityCheckpointsDb,
  closeConnection,
  initializeDatabase,
  sessionsDb,
} from '@/modules/database/index.js';
import { captureAntigravityTurnCheckpoint } from '@/modules/providers/list/antigravity/antigravity-checkpoints.service.js';
import { AntigravityForkProvider } from '@/modules/providers/list/antigravity/antigravity-fork.provider.js';
import { AntigravitySessionSynchronizer } from '@/modules/providers/list/antigravity/antigravity-session-synchronizer.provider.js';
import { AntigravitySessionsProvider } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { searchConversations } from '@/modules/providers/services/session-conversations-search.service.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'antigravity-enhancements-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('Antigravity capabilities expose both session forking and checkpoint-backed message editing', () => {
  const caps = providerCapabilitiesService.getProviderCapabilities('antigravity');
  assert.equal(caps.supportsSessionForking, true);
  assert.equal(caps.supportsMessageEditing, true);
});

test('AntigravityForkProvider forks a whole session via ACP session/fork and closes the client', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let initialized = false;
  let closed = false;

  const provider = new AntigravityForkProvider(
    () => ({
      async initialize() {
        initialized = true;
      },
      async call(method, params) {
        calls.push({ method, params });
        return { sessionId: 'forked-agy-session-123' };
      },
      close() {
        closed = true;
      },
    }),
    async () => '/tmp/forked-transcript.jsonl',
  );

  const result = await provider.forkSession({
    providerSessionId: 'source-agy-session-1',
    jsonlPath: '/tmp/source-transcript.jsonl',
    projectPath: '/workspace/demo',
  });

  assert.equal(initialized, true);
  assert.equal(closed, true);
  assert.deepEqual(calls, [
    {
      method: 'session/fork',
      params: {
        sessionId: 'source-agy-session-1',
        cwd: '/workspace/demo',
        mcpServers: [],
      },
    },
  ]);
  assert.deepEqual(result, {
    providerSessionId: 'forked-agy-session-123',
    jsonlPath: '/tmp/forked-transcript.jsonl',
  });
});

test('AntigravityForkProvider rejects mid-transcript cut points cleanly', async () => {
  const provider = new AntigravityForkProvider();
  await assert.rejects(
    () =>
      provider.forkSession({
        providerSessionId: 'source-agy-session-1',
        jsonlPath: '/tmp/source-transcript.jsonl',
        projectPath: '/workspace/demo',
        upToAnchorId: 'step-3',
      }),
    (error: unknown) => {
      const typed = error as { code?: string; statusCode?: number };
      return typed.code === 'FORK_POINT_NOT_SUPPORTED' && typed.statusCode === 409;
    },
  );
});

test('searchConversations indexes and matches Antigravity transcript user and model steps', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'agy-search-transcript-'));
    try {
      const logsDir = path.join(tempDir, '.system_generated', 'logs');
      await mkdir(logsDir, { recursive: true });
      const transcriptPath = path.join(logsDir, 'transcript.jsonl');
      const fullTranscriptPath = path.join(logsDir, 'transcript_full.jsonl');

      await writeFile(transcriptPath, JSON.stringify({ type: 'USER_INPUT', content: 'compact' }) + '\n');
      await writeFile(
        fullTranscriptPath,
        [
          JSON.stringify({
            type: 'USER_INPUT',
            content: '<cloudcli_runtime_context>meta</cloudcli_runtime_context>\n排查 bilibili 压制队列卡死的问题',
            timestamp: '2026-12-05T10:00:00.000Z',
          }),
          JSON.stringify({
            source: 'MODEL',
            content: '已定位到 deferred_windows 未清理导致的队列阻塞。',
            timestamp: '2026-12-05T10:00:05.000Z',
          }),
        ].join('\n') + '\n',
      );

      sessionsDb.createSession(
        'agy-search-1',
        'antigravity',
        '/workspace/bellaris-studio',
        '排查压制队列',
        '2026-12-05T10:00:00.000Z',
        '2026-12-05T10:00:05.000Z',
        transcriptPath,
      );

      const response = await searchConversations('deferred_windows', 20);
      assert.equal(response.results.length, 1);
      assert.equal(response.results[0]?.sessions.length, 1);
      const sessionMatch = response.results[0]!.sessions[0]!;
      assert.equal(sessionMatch.provider, 'antigravity');
      assert.equal(sessionMatch.sessionId, 'agy-search-1');
      assert.equal(sessionMatch.matches.length, 1);
      assert.equal(sessionMatch.matches[0]?.role, 'assistant');
      assert.match(sessionMatch.matches[0]!.snippet, /deferred_windows/);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

test('Antigravity checkpoints prune old artifacts, stay hidden from sync, and power rewind editing', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'agy-checkpoint-home-'));
    try {
      const cliBrainRoot = path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain');
      const liveLogsDir = path.join(cliBrainRoot, 'live-provider-1', '.system_generated', 'logs');
      await mkdir(liveLogsDir, { recursive: true });
      const liveTranscriptPath = path.join(liveLogsDir, 'transcript.jsonl');

      const writeTurns = async (turns: string[]) => {
        const lines: string[] = [];
        turns.forEach((text, index) => {
          lines.push(JSON.stringify({ step_index: index * 2, type: 'USER_INPUT', content: text }));
          lines.push(JSON.stringify({ step_index: index * 2 + 1, type: 'PLANNER_RESPONSE', source: 'MODEL', response: `reply-${index}` }));
        });
        await writeFile(liveTranscriptPath, `${lines.join('\n')}\n`);
      };

      sessionsDb.createAppSession('app-agy-edit', 'antigravity', '/workspace/demo', 'Edit test', { nameSource: 'initial' });
      sessionsDb.repointSessionToProviderSession('app-agy-edit', {
        providerSessionId: 'live-provider-1',
        jsonlPath: liveTranscriptPath,
      });

      // Capture 4 checkpoints while maxCheckpoints=2 so the oldest 2 get pruned from DB and disk.
      let forkCounter = 0;
      const forkProvider = {
        async forkSession() {
          forkCounter += 1;
          const cpId = `cp-provider-${forkCounter}`;
          const cpLogs = path.join(cliBrainRoot, cpId, '.system_generated', 'logs');
          await mkdir(cpLogs, { recursive: true });
          const cpTranscript = path.join(cpLogs, 'transcript.jsonl');
          await writeFile(cpTranscript, JSON.stringify({ type: 'USER_INPUT', content: `cp-${forkCounter}` }) + '\n');
          return { providerSessionId: cpId, jsonlPath: cpTranscript };
        },
      };

      await writeTurns(['turn 0']);
      await captureAntigravityTurnCheckpoint('app-agy-edit', { forkProvider, maxCheckpoints: 2, homeDirectory: fakeHome });
      await writeTurns(['turn 0', 'turn 1']);
      await captureAntigravityTurnCheckpoint('app-agy-edit', { forkProvider, maxCheckpoints: 2, homeDirectory: fakeHome });
      await writeTurns(['turn 0', 'turn 1', 'turn 2']);
      await captureAntigravityTurnCheckpoint('app-agy-edit', { forkProvider, maxCheckpoints: 2, homeDirectory: fakeHome });

      // Only turn ordinals 2 and 3 remain (cp-provider-1 was pruned and deleted from disk).
      assert.deepEqual(
        antigravityCheckpointsDb.listBySession('app-agy-edit').map((row) => row.turn_ordinal),
        [2, 3],
      );
      await assert.rejects(() => access(path.join(cliBrainRoot, 'cp-provider-1')));

      // Synchronizer must ignore hidden checkpoint sessions.
      const synchronizer = new AntigravitySessionSynchronizer();
      const synced = await synchronizer.synchronizeFile(
        path.join(cliBrainRoot, 'cp-provider-2', '.system_generated', 'logs', 'transcript.jsonl'),
      );
      assert.equal(synced, null);
      assert.equal(sessionsDb.getSessionByProviderSessionId('cp-provider-2'), null);

      // History exposes transcriptAnchorId on turn 0 and checkpointed turn 2, but not pruned turn 1.
      const sessionsProvider = new AntigravitySessionsProvider({
        async forkSession(input) {
          return {
            providerSessionId: `rewound-from-${input.providerSessionId}`,
            jsonlPath: path.join(cliBrainRoot, `rewound-from-${input.providerSessionId}`, '.system_generated', 'logs', 'transcript.jsonl'),
          };
        },
      });
      const history = await sessionsProvider.fetchHistory('app-agy-edit');
      const userAnchors = history.messages
        .filter((msg) => msg.role === 'user')
        .map((msg) => msg.transcriptAnchorId ?? null);
      assert.deepEqual(userAnchors, ['agy-turn:0', null, 'agy-turn:2']);

      // Rewinding to turn 2 forks from cp-provider-2, supersedes live-provider-1, and discards turn 3 checkpoint.
      const anchor = await sessionsProvider.resolveEditAnchor('app-agy-edit', 'agy-turn:2');
      assert.deepEqual(anchor, { found: true, resumeThroughId: 'agy-turn:2' });
      await sessionsProvider.rewindSession('app-agy-edit', anchor.resumeThroughId);

      const updated = sessionsDb.getSessionById('app-agy-edit');
      assert.equal(updated?.provider_session_id, 'rewound-from-cp-provider-2');
      assert.equal(sessionsDb.isProviderSessionSuperseded('live-provider-1', 'antigravity'), true);
      assert.deepEqual(
        antigravityCheckpointsDb.listBySession('app-agy-edit').map((row) => row.turn_ordinal),
        [2],
      );

      // Rewinding to turn 0 detaches the provider session and clears all checkpoints.
      const firstAnchor = await sessionsProvider.resolveEditAnchor('app-agy-edit', 'agy-turn:0');
      assert.deepEqual(firstAnchor, { found: true, resumeThroughId: null });
      await sessionsProvider.rewindSession('app-agy-edit', null);
      assert.equal(sessionsDb.getSessionById('app-agy-edit')?.provider_session_id, null);
      assert.deepEqual(antigravityCheckpointsDb.listBySession('app-agy-edit'), []);
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }
  });
});
