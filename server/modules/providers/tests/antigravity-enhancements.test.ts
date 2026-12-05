import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  sessionsDb,
} from '@/modules/database/index.js';
import { AntigravityForkProvider } from '@/modules/providers/list/antigravity/antigravity-fork.provider.js';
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

test('Antigravity capabilities expose whole-session forking while keeping mid-turn editing disabled', () => {
  const caps = providerCapabilitiesService.getProviderCapabilities('antigravity');
  assert.equal(caps.supportsSessionForking, true);
  assert.equal(caps.supportsMessageEditing, false);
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
