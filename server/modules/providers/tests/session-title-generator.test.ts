import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  appConfigDb,
  closeConnection,
  initializeDatabase,
  sessionsDb,
} from '@/modules/database/index.js';
import {
  cleanGeneratedSessionTitle,
  normalizeChatCompletionsUrl,
  scheduleFallbackTitleGeneration,
} from '@/modules/providers/services/session-title-generator.service.js';
import { ClaudeSessionSynchronizer } from '@/modules/providers/list/claude/claude-session-synchronizer.provider.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'session-title-gen-db-'));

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

test('normalizeChatCompletionsUrl appends /chat/completions when omitted', () => {
  assert.equal(
    normalizeChatCompletionsUrl('https://api.openai.com/v1/'),
    'https://api.openai.com/v1/chat/completions',
  );
  assert.equal(
    normalizeChatCompletionsUrl('https://example.com/v1/chat/completions'),
    'https://example.com/v1/chat/completions',
  );
});

test('cleanGeneratedSessionTitle strips thinking tags, quotes, prefixes and punctuation', () => {
  assert.equal(
    cleanGeneratedSessionTitle('<think>internal reasoning</think>\n标题：「修复登录 401 问题。」'),
    '修复登录 401 问题',
  );
});

test('fallback lightweight API upgrades initial codex sessions and skips legacy or user-renamed sessions', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    appConfigDb.setTitleGenerationSettings({
      enabled: true,
      baseUrl: 'https://llm.example.test/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test-key',
    });

    sessionsDb.createAppSession('new-codex', 'codex', '/tmp/project', '初始占位', { nameSource: 'initial' });
    sessionsDb.createAppSession('legacy-codex', 'codex', '/tmp/project', '历史会话标题');
    sessionsDb.createAppSession('renamed-codex', 'codex', '/tmp/project', '手动命名', { nameSource: 'user' });

    const calledEndpoints: string[] = [];
    const fakeFetch = async (url: string) => {
      calledEndpoints.push(url);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '优化会话标题与分支提示' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    scheduleFallbackTitleGeneration(
      { sessionId: 'new-codex', provider: 'codex', userMessage: '优化聊天标题和分支显示' },
      { graceDelayMs: 0, fetchImpl: fakeFetch },
    );
    scheduleFallbackTitleGeneration(
      { sessionId: 'legacy-codex', provider: 'codex', userMessage: '历史会话' },
      { graceDelayMs: 0, fetchImpl: fakeFetch },
    );
    scheduleFallbackTitleGeneration(
      { sessionId: 'renamed-codex', provider: 'codex', userMessage: '手动命名' },
      { graceDelayMs: 0, fetchImpl: fakeFetch },
    );

    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.deepEqual(calledEndpoints, ['https://llm.example.test/v1/chat/completions']);
    assert.equal(sessionsDb.getSessionById('new-codex')?.custom_name, '优化会话标题与分支提示');
    assert.equal(sessionsDb.getSessionById('new-codex')?.name_source, 'ai');
    assert.equal(sessionsDb.getSessionById('legacy-codex')?.custom_name, '历史会话标题');
    assert.equal(sessionsDb.getSessionById('renamed-codex')?.custom_name, '手动命名');
  });
});

test('fallback lightweight API skips when a provider-native title arrives during the grace window', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    appConfigDb.setTitleGenerationSettings({
      enabled: true,
      baseUrl: 'https://llm.example.test/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test-key',
    });

    sessionsDb.createAppSession('claude-app-1', 'claude', '/tmp/project', '初始占位', { nameSource: 'initial' });
    let apiCallCount = 0;
    const fakeFetch = async () => {
      apiCallCount += 1;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '不应触发的兜底标题' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    scheduleFallbackTitleGeneration(
      { sessionId: 'claude-app-1', provider: 'claude', userMessage: '分析性能瓶颈' },
      { graceDelayMs: 30, fetchImpl: fakeFetch },
    );

    // Native provider title lands before grace timer expires.
    const upgraded = sessionsDb.updateSessionTitleIfUnlocked('claude-app-1', 'Claude Native Title', 'provider');
    assert.equal(upgraded, true);

    await new Promise((resolve) => setTimeout(resolve, 70));

    assert.equal(apiCallCount, 0);
    assert.equal(sessionsDb.getSessionById('claude-app-1')?.custom_name, 'Claude Native Title');
    assert.equal(sessionsDb.getSessionById('claude-app-1')?.name_source, 'provider');
  });
});

test('Claude synchronizer upgrades initial placeholder with ai-title but preserves user renames', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'claude-sync-title-'));
    try {
      const jsonlPath = path.join(tempDir, 'native-1.jsonl');
      await writeFile(
        jsonlPath,
        [
          JSON.stringify({ sessionId: 'native-1', cwd: '/tmp/claude-proj', gitBranch: 'feat/titles' }),
          JSON.stringify({ type: 'ai-title', sessionId: 'native-1', aiTitle: 'Investigate session titles' }),
        ].join('\n'),
      );

      sessionsDb.createAppSession('app-claude-1', 'claude', '/tmp/claude-proj', '初始占位', {
        nameSource: 'initial',
      });
      sessionsDb.assignProviderSessionId('app-claude-1', 'native-1');

      const synchronizer = new ClaudeSessionSynchronizer();
      await synchronizer.synchronizeFile(jsonlPath);

      const upgraded = sessionsDb.getSessionById('app-claude-1');
      assert.equal(upgraded?.custom_name, 'Investigate session titles');
      assert.equal(upgraded?.name_source, 'provider');
      assert.equal(upgraded?.git_branch, 'feat/titles');

      // Manual rename locks the title against later provider syncs.
      sessionsDb.updateSessionCustomName('app-claude-1', 'My Manual Title', 'user');
      await synchronizer.synchronizeFile(jsonlPath);
      const locked = sessionsDb.getSessionById('app-claude-1');
      assert.equal(locked?.custom_name, 'My Manual Title');
      assert.equal(locked?.name_source, 'user');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
