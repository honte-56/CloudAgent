import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionTimelineDb, sessionsDb } from '@/modules/database/index.js';
import { foldNormalizedMessagesToTimelineItems } from '@/shared/index.js';
import type { NormalizedMessage } from '@/shared/types.js';

async function withIsolatedDatabase(runTest: () => Promise<void> | void): Promise<void> {
  const prev = process.env.DATABASE_PATH;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'session-timeline-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  try {
    await runTest();
  } finally {
    closeConnection();
    if (prev === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prev;
    await rm(dir, { recursive: true, force: true });
  }
}

test('foldNormalizedMessagesToTimelineItems folds tools, subagents, compactions, task notifications, and plan envelopes', () => {
  const ts = '2026-12-18T00:00:00.000Z';
  const raw: NormalizedMessage[] = [
    { id: 'u1', sessionId: 's1', timestamp: ts, provider: 'codex', kind: 'text', role: 'user', content: 'Fix it', transcriptAnchorId: 'turn-1' },
    { id: 't1', sessionId: 's1', timestamp: ts, provider: 'codex', kind: 'tool_use', toolId: 'call-1', toolName: 'Agent', toolInput: { prompt: 'Check' } },
    { id: 'c1', sessionId: 's1', timestamp: ts, provider: 'codex', kind: 'tool_use', parentToolUseId: 'call-1', toolId: 'sub-1', toolName: 'Read', toolInput: { file_path: 'a.ts' } },
    { id: 'c2', sessionId: 's1', timestamp: ts, provider: 'codex', kind: 'tool_result', parentToolUseId: 'call-1', toolId: 'sub-1', content: 'ok' },
    { id: 'r1', sessionId: 's1', timestamp: ts, provider: 'codex', kind: 'tool_result', toolId: 'call-1', content: '<tool_use_error>boom</tool_use_error>', isError: true },
    { id: 'ts1', sessionId: 's1', timestamp: ts, provider: 'codex', kind: 'task_status', event: 'started', taskId: 'task-1', toolUseId: 'call-1', description: 'Check' },
    { id: 'ts2', sessionId: 's1', timestamp: ts, provider: 'codex', kind: 'task_status', event: 'updated', taskId: 'task-1', status: 'completed' },
    { id: 'sig', sessionId: 's1', timestamp: ts, provider: 'codex', kind: 'tool_use', toolId: 'sig-1', toolName: 'subAgentActivity' },
    { id: 'a1', sessionId: 's1', timestamp: ts, provider: 'codex', kind: 'text', role: 'assistant', content: '<proposed_plan>\n# Plan\n</proposed_plan>' },
    { id: 'cmp1', sessionId: 's1', timestamp: ts, provider: 'claude', kind: 'text', role: 'assistant', content: 'Compacting...', compact: { phase: 'running' } },
    { id: 'cmp2', sessionId: 's1', timestamp: ts, provider: 'claude', kind: 'text', role: 'assistant', content: 'Compacted 100k -> 20k', compact: { phase: 'done', preTokens: 100000, postTokens: 20000 } },
    { id: 'cmp3', sessionId: 's1', timestamp: ts, provider: 'claude', kind: 'text', role: 'assistant', content: 'Summary text', isCompactSummary: true },
    { id: 'cmp4', sessionId: 's1', timestamp: ts, provider: 'claude', kind: 'text', role: 'assistant', content: 'Compacted.' },
    { id: 'tn1', sessionId: 's1', timestamp: ts, provider: 'claude', kind: 'text', role: 'user', content: '<task-notification><status>completed</status><summary>Job done</summary><result>**All green**</result></task-notification>' },
  ];

  const items = foldNormalizedMessagesToTimelineItems(raw);
  assert.deepEqual(items.map((item) => item.kind), ['user', 'tool', 'assistant', 'compact', 'assistant', 'assistant']);
  assert.equal(items[0]?.editAnchorId, 'turn-1');
  assert.equal(items[1]?.id, 'tool:call-1');
  assert.equal(items[1]?.toolResult?.content, 'boom');
  assert.equal(items[1]?.toolResult?.isError, true);
  assert.equal(items[1]?.subagentActivity?.length, 1);
  assert.equal(items[1]?.subagentActivity?.[0]?.toolResult?.content, 'ok');
  assert.equal(items[1]?.taskStatus?.status, 'completed');
  assert.equal(items[2]?.content, '# Plan');
  assert.equal(items[3]?.compact?.phase, 'done');
  assert.equal(items[3]?.compactSummary, 'Summary text');
  assert.equal(items[4]?.isTaskNotification, true);
  assert.equal(items[4]?.content, 'Job done');
  assert.equal(items[5]?.content, '**All green**');
});

test('sessionTimelineDb pages by user turns and before cursor without skipping or duplicating items', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('paged', 'claude', '/tmp');
    for (let turn = 1; turn <= 15; turn += 1) {
      sessionTimelineDb.upsertItem('paged', {
        id: `u${turn}`,
        kind: 'user',
        timestamp: `2026-12-18T00:${String(turn).padStart(2, '0')}:00.000Z`,
        content: `Question ${turn}`,
      });
      sessionTimelineDb.upsertItem('paged', {
        id: `a${turn}`,
        kind: 'assistant',
        timestamp: `2026-12-18T00:${String(turn).padStart(2, '0')}:01.000Z`,
        content: `Answer ${turn}`,
      });
    }

    const latest = sessionTimelineDb.readSnapshot('paged', { maxUserTurns: 5 });
    assert.equal(latest.total, 30);
    assert.equal(latest.hasMore, true);
    assert.deepEqual(latest.items.map((item) => item.id), ['u11', 'a11', 'u12', 'a12', 'u13', 'a13', 'u14', 'a14', 'u15', 'a15']);
    assert.equal(latest.oldestPosition, 21);

    const older = sessionTimelineDb.readSnapshot('paged', { before: latest.oldestPosition, maxUserTurns: 5 });
    assert.equal(older.hasMore, true);
    assert.deepEqual(older.items.map((item) => item.id), ['u6', 'a6', 'u7', 'a7', 'u8', 'a8', 'u9', 'a9', 'u10', 'a10']);

    const oldest = sessionTimelineDb.readSnapshot('paged', { before: older.oldestPosition, maxUserTurns: 10 });
    assert.equal(oldest.hasMore, false);
    assert.deepEqual(oldest.items.map((item) => item.id), ['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4', 'u5', 'a5']);
  });
});

test('reconcileFromDisk protects live-captured history against lagging or truncated disk transcripts', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('agy-safe', 'antigravity', '/tmp');
    sessionTimelineDb.upsertItem('agy-safe', { id: 'u1', kind: 'user', timestamp: '2026-12-18T00:00:00Z', content: 'Turn 1' });
    sessionTimelineDb.upsertItem('agy-safe', { id: 'a1', kind: 'assistant', timestamp: '2026-12-18T00:00:01Z', content: 'Detailed answer 1 with lots of useful context' });
    sessionTimelineDb.upsertItem('agy-safe', { id: 'u2', kind: 'user', timestamp: '2026-12-18T00:01:00Z', content: 'Turn 2' });
    sessionTimelineDb.upsertItem('agy-safe', { id: 'a2', kind: 'assistant', timestamp: '2026-12-18T00:01:01Z', content: 'Detailed answer 2' });

    // Lagging disk file only has Turn 1: must NOT wipe Turn 2.
    const lagging = sessionTimelineDb.reconcileFromDisk('agy-safe', [
      { id: 'disk-u1', position: 1, kind: 'user', timestamp: '2026-12-18T00:00:00Z', content: 'Turn 1', editAnchorId: 'agy-turn:0' },
      { id: 'disk-a1', position: 2, kind: 'assistant', timestamp: '2026-12-18T00:00:01Z', content: 'Detailed answer 1 with lots of useful context' },
    ], { tokenUsage: { used: 12000 } });
    assert.equal(lagging.replaced, false);
    assert.equal(sessionTimelineDb.countItems('agy-safe'), 4);
    assert.deepEqual(sessionTimelineDb.readSnapshot('agy-safe').tokenUsage, { used: 12000 });

    // Complete disk file with anchors safely replaces and bumps revision.
    const complete = sessionTimelineDb.reconcileFromDisk('agy-safe', [
      { id: 'disk-u1', position: 1, kind: 'user', timestamp: '2026-12-18T00:00:00Z', content: 'Turn 1', editAnchorId: 'agy-turn:0' },
      { id: 'disk-a1', position: 2, kind: 'assistant', timestamp: '2026-12-18T00:00:01Z', content: 'Detailed answer 1 with lots of useful context' },
      { id: 'disk-u2', position: 3, kind: 'user', timestamp: '2026-12-18T00:01:00Z', content: 'Turn 2', editAnchorId: 'agy-turn:1' },
      { id: 'disk-a2', position: 4, kind: 'assistant', timestamp: '2026-12-18T00:01:01Z', content: 'Detailed answer 2' },
    ]);
    assert.equal(complete.replaced, true);
    assert.equal(complete.revision, 2);
    assert.equal(sessionTimelineDb.readSnapshot('agy-safe').items[2]?.editAnchorId, 'agy-turn:1');
  });
});
