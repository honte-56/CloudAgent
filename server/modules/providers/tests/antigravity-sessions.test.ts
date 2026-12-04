import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { AntigravitySessionSynchronizer } from '@/modules/providers/list/antigravity/antigravity-session-synchronizer.provider.js';
import { AntigravitySessionsProvider } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { createProviderTokenUsageService } from '@/modules/providers/services/provider-token-usage.service.js';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as any).homedir = () => nextHomeDir;
  return () => {
    (os as any).homedir = original;
  };
};

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'antigravity-provider-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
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

function buildSampleTranscript(workspacePath: string): string {
  const targetFile = path.join(workspacePath, 'src', 'app.ts');
  return [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-06-01T10:00:00.000Z',
      content: '<ADDITIONAL_METADATA>ignored metadata</ADDITIONAL_METADATA>\n<USER_REQUEST>\nInspect app.ts\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-06-01T10:00:01.000Z',
      model: 'gemini-4-neon',
      input_tokens: 120,
      cache_read_tokens: 80,
      output_tokens: 35,
      thinking: 'Check the entry file first.',
      content: 'Reading app.ts now.',
      tool_calls: [
        { name: 'read_file', args: { Path: JSON.stringify(targetFile), StartLine: 1, EndLine: 10 } },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-06-01T10:00:02.000Z',
      content: 'export const app = true;',
    }),
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-06-01T10:00:02.500Z',
      content: 'Created At: 2026-06-01T10:00:02Z\nOrphan internal output that must stay hidden',
    }),
    JSON.stringify({
      step_index: 4,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-06-01T10:00:02.800Z',
      content: '[Notice] Internal system notice',
    }),
    JSON.stringify({
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-06-01T10:00:03.000Z',
      model: 'gemini-4-neon',
      input_tokens: 210,
      cache_read_tokens: 90,
      output_tokens: 40,
      response: 'app.ts exports `app`.',
    }),
  ].join('\n');
}

test('AntigravitySessionsProvider parses transcript steps, pairs tool calls, strips XML envelopes, and paginates', { concurrency: false }, async () => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), 'ag-sessions-home-'));
  const workspacePath = path.join(tempHome, 'repo');
  const sessionId = 'conv-cli-101';
  const transcriptPath = path.join(
    tempHome,
    '.gemini',
    'antigravity-cli',
    'brain',
    sessionId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  await mkdir(path.dirname(transcriptPath), { recursive: true });
  await mkdir(path.join(workspacePath, 'src'), { recursive: true });
  await writeFile(path.join(workspacePath, 'src', 'app.ts'), 'export const app = true;', 'utf8');
  await writeFile(transcriptPath, buildSampleTranscript(workspacePath), 'utf8');

  const restoreHome = patchHomeDir(tempHome);
  try {
    await withIsolatedDatabase(async () => {
      const sessionsProvider = new AntigravitySessionsProvider();
      const history = await sessionsProvider.fetchHistory(sessionId, { limit: 50, offset: 0 });

      assert.equal(history.total, 5);
      assert.equal(history.hasMore, false);
      assert.deepEqual(
        history.messages.map((msg) => ({
          kind: msg.kind,
          role: msg.role,
          toolName: msg.toolName,
          toolId: msg.toolId,
          content: msg.content,
        })),
        [
          { kind: 'text', role: 'user', toolName: undefined, toolId: undefined, content: 'Inspect app.ts' },
          { kind: 'thinking', role: undefined, toolName: undefined, toolId: undefined, content: 'Check the entry file first.' },
          { kind: 'text', role: 'assistant', toolName: undefined, toolId: undefined, content: 'Reading app.ts now.' },
          { kind: 'tool_use', role: undefined, toolName: 'Read', toolId: `antigravity:${sessionId}:step:1:tool:0`, content: undefined },
          { kind: 'text', role: 'assistant', toolName: undefined, toolId: undefined, content: 'app.ts exports `app`.' },
        ],
      );
      assert.deepEqual(history.messages[3]?.toolInput, {
        file_path: path.join(workspacePath, 'src', 'app.ts'),
        offset: 1,
        limit: 10,
      });
      assert.deepEqual(history.messages[3]?.toolResult, {
        content: 'export const app = true;',
        isError: false,
      });
      assert.deepEqual(
        sessionsProvider.normalizeMessage({ source: 'MODEL', type: 'GENERIC', content: 'Created At: hidden' }, sessionId),
        [],
      );

      assert.deepEqual(history.tokenUsage, {
        used: 375,
        inputTokens: 300,
        outputTokens: 75,
        cacheReadTokens: 90,
        breakdown: { input: 300, output: 75 },
      });

      const countOnly = await sessionsProvider.fetchHistory(sessionId, { limit: 0, offset: 0 });
      assert.equal(countOnly.messages.length, 0);
      assert.equal(countOnly.total, 5);
      assert.equal(countOnly.hasMore, true);

      const page = await sessionsProvider.fetchHistory(sessionId, { limit: 2, offset: 1 });
      assert.equal(page.hasMore, true);
      assert.deepEqual(page.messages.map((msg) => msg.kind), ['text', 'tool_use']);
      assert.equal(page.messages[1]?.toolResult?.content, 'export const app = true;');

      sessionsDb.createSession(sessionId, 'antigravity', workspacePath, 'Test AG', undefined, undefined, transcriptPath);
      const tokenService = createProviderTokenUsageService();
      const usage = await tokenService.getSessionTokenUsage(sessionId);
      assert.equal(usage?.used, 375);
      assert.equal(usage?.inputTokens, 300);
      assert.equal(usage?.outputTokens, 75);
      assert.equal(usage?.cacheReadTokens, 90);
    });
  } finally {
    restoreHome();
    await rm(tempHome, { recursive: true, force: true });
  }
});

test('AntigravitySessionSynchronizer indexes CLI and desktop brain roots and deduplicates sessions', { concurrency: false }, async () => {
  const tempHome = await realpath(await mkdtemp(path.join(testDirectory, 'ag-sync-fixture-')));
  const cliWorkspace = path.join(tempHome, 'cli-repo');
  const desktopWorkspace = path.join(tempHome, 'desktop-repo');
  await mkdir(path.join(cliWorkspace, 'src'), { recursive: true });
  await mkdir(path.join(desktopWorkspace, '.git'), { recursive: true });
  await mkdir(path.join(desktopWorkspace, 'src'), { recursive: true });
  await writeFile(path.join(cliWorkspace, 'src', 'app.ts'), 'export const cli = 1;', 'utf8');
  await writeFile(path.join(desktopWorkspace, 'src', 'app.ts'), 'export const desktop = 1;', 'utf8');

  const cliTranscript = path.join(
    tempHome,
    '.gemini',
    'antigravity-cli',
    'brain',
    'cli-session-1',
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  const duplicateDesktopTranscript = path.join(
    tempHome,
    '.gemini',
    'antigravity',
    'brain',
    'cli-session-1',
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  const desktopTranscript = path.join(
    tempHome,
    '.gemini',
    'antigravity',
    'brain',
    'desktop-session-2',
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );

  await mkdir(path.dirname(cliTranscript), { recursive: true });
  await mkdir(path.dirname(duplicateDesktopTranscript), { recursive: true });
  await mkdir(path.dirname(desktopTranscript), { recursive: true });
  await mkdir(path.join(tempHome, '.gemini', 'antigravity-cli'), { recursive: true });

  await writeFile(cliTranscript, buildSampleTranscript(cliWorkspace), 'utf8');
  await writeFile(duplicateDesktopTranscript, buildSampleTranscript(cliWorkspace), 'utf8');
  await writeFile(desktopTranscript, buildSampleTranscript(desktopWorkspace), 'utf8');
  await writeFile(
    path.join(tempHome, '.gemini', 'antigravity-cli', 'history.jsonl'),
    `${JSON.stringify({ sessionId: 'cli-session-1', cwd: cliWorkspace, title: 'CLI Task From History' })}\n`,
    'utf8',
  );

  const restoreHome = patchHomeDir(tempHome);
  try {
    await withIsolatedDatabase(async () => {
      const synchronizer = new AntigravitySessionSynchronizer();
      const count = await synchronizer.synchronize();
      assert.equal(count, 2);

      const cliSession = sessionsDb.getSessionById('cli-session-1');
      assert.equal(cliSession?.provider, 'antigravity');
      assert.equal(cliSession?.custom_name, 'CLI Task From History');
      assert.equal(cliSession?.jsonl_path, cliTranscript);

      // When a sibling transcript_full.jsonl exists, fetchHistory prefers it
      // over the compact transcript.jsonl so long assistant replies are never
      // truncated with `<truncated N bytes>`.
      const cliFullTranscript = path.join(path.dirname(cliTranscript), 'transcript_full.jsonl');
      const fullReply = 'FULL_UNTRUNCATED_REPLY_'.repeat(300);
      await writeFile(
        cliFullTranscript,
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-06-01T10:00:00.000Z',
            content: '<USER_REQUEST>\nShow full reply\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-06-01T10:00:01.000Z',
            content: fullReply,
          }),
        ].join('\n'),
        'utf8',
      );
      const sessionsProvider = new AntigravitySessionsProvider();
      const fullHistory = await sessionsProvider.fetchHistory('cli-session-1');
      assert.equal(fullHistory.messages.find((msg) => msg.role === 'assistant')?.content, fullReply);

      const desktopSession = sessionsDb.getSessionById('desktop-session-2');
      assert.equal(desktopSession?.provider, 'antigravity');
      assert.equal(desktopSession?.custom_name, 'Inspect app.ts');
      assert.equal(desktopSession?.jsonl_path, desktopTranscript);
    });
  } finally {
    restoreHome();
    await rm(tempHome, { recursive: true, force: true });
  }
});

test('AntigravitySessionSynchronizer uses conversation_summaries.db workspace_uris and never relocates app sessions on cross-repo reads', { concurrency: false }, async () => {
  const tempHome = await realpath(await mkdtemp(path.join(testDirectory, 'ag-cross-repo-fixture-')));
  const primaryRepo = path.join(tempHome, 'bella-live-clip');
  const referencedRepo = path.join(tempHome, 'BiliUploadAuto');
  const cloudcliAssetPath = path.join(tempHome, '.cloudcli', 'assets', 'screenshot.png');

  await mkdir(path.join(primaryRepo, '.git'), { recursive: true });
  await mkdir(path.join(referencedRepo, '.git'), { recursive: true });
  await mkdir(path.join(referencedRepo, 'src'), { recursive: true });
  await mkdir(path.dirname(cloudcliAssetPath), { recursive: true });
  await writeFile(path.join(referencedRepo, 'src', 'policy.py'), 'RULES = []', 'utf8');
  await writeFile(cloudcliAssetPath, 'png', 'utf8');

  const summarySessionId = 'conv-summary-primary';
  const appNativeSessionId = 'conv-app-owned';
  const summaryTranscript = path.join(
    tempHome,
    '.gemini',
    'antigravity-cli',
    'brain',
    summarySessionId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  const appTranscript = path.join(
    tempHome,
    '.gemini',
    'antigravity-cli',
    'brain',
    appNativeSessionId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  await mkdir(path.dirname(summaryTranscript), { recursive: true });
  await mkdir(path.dirname(appTranscript), { recursive: true });

  const crossRepoTranscript = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-04T16:43:07.000Z',
      content: '<USER_REQUEST>\nPlan plugin changes referencing BiliUploadAuto\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-04T16:44:30.000Z',
      tool_calls: [
        { name: 'read_file', args: { Path: JSON.stringify(cloudcliAssetPath) } },
        { name: 'read_file', args: { Path: JSON.stringify(path.join(referencedRepo, 'src', 'policy.py')) } },
      ],
    }),
  ].join('\n');

  await writeFile(summaryTranscript, crossRepoTranscript, 'utf8');
  await writeFile(appTranscript, crossRepoTranscript, 'utf8');

  const summaryDbPath = path.join(tempHome, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
  const summaryDb = new Database(summaryDbPath);
  try {
    summaryDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL
      )
    `);
    summaryDb
      .prepare('INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)')
      .run(summarySessionId, 'Plugin Modification Plan', JSON.stringify([pathToFileURL(primaryRepo).href]));
  } finally {
    summaryDb.close();
  }

  const restoreHome = patchHomeDir(tempHome);
  try {
    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-bella-1', 'antigravity', primaryRepo, 'Plan plugin changes');
      sessionsDb.assignProviderSessionId('app-bella-1', appNativeSessionId);

      const synchronizer = new AntigravitySessionSynchronizer();
      await synchronizer.synchronize();

      const fromSummaryDb = sessionsDb.getSessionById(summarySessionId);
      assert.equal(fromSummaryDb?.project_path, primaryRepo);
      assert.equal(fromSummaryDb?.custom_name, 'Plugin Modification Plan');

      const appSession = sessionsDb.getSessionById('app-bella-1');
      assert.equal(appSession?.project_path, primaryRepo);
      assert.equal(appSession?.custom_name, 'Plan plugin changes');

      await synchronizer.synchronizeFile(appTranscript);
      assert.equal(sessionsDb.getSessionById('app-bella-1')?.project_path, primaryRepo);
    });
  } finally {
    restoreHome();
    await rm(tempHome, { recursive: true, force: true });
  }
});

test('AntigravitySessionsProvider unifies consecutive update_steps checklists, folds ask_question answers, and caps oversized tool output', { concurrency: false }, async () => {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), 'ag-unification-home-'));
  const sessionId = 'conv-cli-unify';
  const transcriptPath = path.join(
    tempHome,
    '.gemini',
    'antigravity-cli',
    'brain',
    sessionId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  await mkdir(path.dirname(transcriptPath), { recursive: true });

  const hugeOutput = 'X'.repeat(60_000);
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-06-01T10:00:00.000Z',
        content: '<USER_REQUEST>\nRefactor module\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-06-01T10:00:01.000Z',
        tool_calls: [
          {
            name: 'ask_question',
            args: {
              questions: JSON.stringify([
                { question: 'Scope?', options: ['Frontend', 'Both'] },
              ]),
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-06-01T10:00:05.000Z',
        content: 'Created At: 2026-06-01T10:00:01Z\nCompleted At: 2026-06-01T10:00:05Z\nA1: Both',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-06-01T10:00:06.000Z',
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: JSON.stringify([
                { title: 'Inspect files', status: 'in_progress' },
                { title: 'Run tests', status: 'pending' },
              ]),
            },
          },
          {
            name: 'update_steps',
            args: {
              steps: JSON.stringify([
                { title: 'Inspect files', status: 'done' },
                { title: 'Run tests', status: 'in_progress' },
              ]),
            },
          },
          {
            name: 'read_file',
            args: { Path: JSON.stringify('/repo/big.log') },
          },
        ],
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-06-01T10:00:06.100Z',
        content: 'OK',
      }),
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-06-01T10:00:06.200Z',
        content: 'OK',
      }),
      JSON.stringify({
        step_index: 6,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-06-01T10:00:06.300Z',
        content: hugeOutput,
      }),
    ].join('\n'),
    'utf8',
  );

  const restoreHome = patchHomeDir(tempHome);
  try {
    await withIsolatedDatabase(async () => {
      const sessionsProvider = new AntigravitySessionsProvider();
      const history = await sessionsProvider.fetchHistory(sessionId);

      // User prompt + AskUserQuestion + 1 kept TodoWrite (first superseded) + Read = 4 rows
      assert.equal(history.total, 4);
      assert.deepEqual(
        history.messages.map((msg) => msg.toolName ?? msg.role),
        ['user', 'AskUserQuestion', 'TodoWrite', 'Read'],
      );

      assert.deepEqual((history.messages[1]?.toolInput as { answers?: unknown })?.answers, {
        'Scope?': 'Both',
      });
      assert.deepEqual(history.messages[2]?.toolInput, {
        todos: [
          { content: 'Inspect files', status: 'completed' },
          { content: 'Run tests', status: 'in_progress' },
        ],
      });
      const readOutput = String(history.messages[3]?.toolResult?.content ?? '');
      assert.ok(readOutput.length < hugeOutput.length);
      assert.match(readOutput, /… 20000 more characters$/);
    });
  } finally {
    restoreHome();
    await rm(tempHome, { recursive: true, force: true });
  }
});
