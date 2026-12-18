import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * A session's turn ends while its agents, workflow or backgrounded command are
 * still going. The run registry marks the run completed at the turn's
 * `complete`, but the runtime keeps producing events through that run's
 * writer — task progress, and the turn the CLI pushes when the task reports.
 * A tab opened during that work has to attach to the run to see them, and the
 * run has to still be there to attach to.
 */

const SESSION_ID = 'held-session';
const FIVE_MINUTES = 5 * 60 * 1000;

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: Array<Record<string, unknown>>;
    send: (data: string) => void;
  };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(JSON.parse(data) as Record<string, unknown>);
  return socket;
}

async function withIsolatedDatabase(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-background-subscribe-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory);
    await runTest();
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    chatRunRegistry.setRetentionGuard(() => false);
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** Starts a run for the session and ends its turn, leaving the run completed but registered. */
function startAndCompleteRun(connection: ReturnType<typeof createFakeSocket>) {
  const run = chatRunRegistry.startRun({
    appSessionId: SESSION_ID,
    provider: 'claude',
    providerSessionId: 'native-1',
    connection: connection as never,
    userId: 1,
  });
  assert.ok(run);
  run.writer.send({ kind: 'complete', provider: 'claude', sessionId: 'native-1', exitCode: 0 });
  assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);
  return run;
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 30); });

test('a tab that subscribes during background work receives the run\'s later events', async () => {
  await withIsolatedDatabase(async () => {
    const run = startAndCompleteRun(createFakeSocket());

    const newTab = createFakeSocket();
    handleChatConnection(
      newTab as never,
      { user: { id: 1 } } as never,
      { runtime: { hasBackgroundWork: (sessionId: string) => sessionId === SESSION_ID, getPendingApprovalsForSession: () => [] } as never },
    );
    newTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] }));
    await settle();

    // Not processing — the composer stays usable — but attached.
    assert.equal(newTab.frames[0]?.kind, 'chat_subscribed');
    assert.equal(newTab.frames[0]?.isProcessing, false);

    run.writer.send({ kind: 'task_status', provider: 'claude', sessionId: 'native-1', event: 'notification', taskId: 't1', status: 'completed' } as never);
    assert.ok(
      newTab.frames.some((frame) => frame.kind === 'task_status'),
      'the task event must reach the tab that subscribed after the turn ended',
    );
  });
});

test('a tab that subscribes to an idle session is not attached to its old run', async () => {
  await withIsolatedDatabase(async () => {
    const run = startAndCompleteRun(createFakeSocket());

    const newTab = createFakeSocket();
    handleChatConnection(
      newTab as never,
      { user: { id: 1 } } as never,
      { runtime: { hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never },
    );
    newTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] }));
    await settle();

    run.writer.send({ kind: 'task_status', provider: 'claude', sessionId: 'native-1', event: 'notification', taskId: 't1', status: 'completed' } as never);
    assert.ok(!newTab.frames.some((frame) => frame.kind === 'task_status'));
  });
});

test('a completed run stays registered while its session still has background work', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withIsolatedDatabase(async () => {
      let working = true;
      chatRunRegistry.setRetentionGuard((sessionId) => sessionId === SESSION_ID && working);
      startAndCompleteRun(createFakeSocket());

      mock.timers.tick(FIVE_MINUTES);
      assert.ok(chatRunRegistry.getRun(SESSION_ID), 'the run must outlive the retention window while work is outstanding');

      working = false;
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), undefined, 'once the work is gone the run is evicted as before');
    });
  } finally {
    mock.timers.reset();
  }
});

test('a retained run\'s eviction timer cannot evict the session\'s next run early', async () => {
  // Run one completes with work outstanding and is re-armed at five minutes;
  // run two takes the slot and completes with two minutes of retention to
  // go. Run one's timer firing on the slot alone would evict run two.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withIsolatedDatabase(async () => {
      let working = true;
      chatRunRegistry.setRetentionGuard((sessionId) => sessionId === SESSION_ID && working);
      const first = startAndCompleteRun(createFakeSocket());
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), first);

      working = false;
      mock.timers.tick(FIVE_MINUTES - 2 * 60 * 1000);
      const second = startAndCompleteRun(createFakeSocket());
      assert.equal(chatRunRegistry.getRun(SESSION_ID), second);

      // Run one's re-armed timer fires now; run two's has two minutes left.
      mock.timers.tick(2 * 60 * 1000);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), second, 'run two keeps its own retention window');
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), undefined);
    });
  } finally {
    mock.timers.reset();
  }
});

test('a reconnecting subscriber receives flushed stream snapshot and filtered tool items', async () => {
  await withIsolatedDatabase(async () => {
    const oldTab = createFakeSocket();
    const run = chatRunRegistry.startRun({ appSessionId: SESSION_ID, provider: 'claude', providerSessionId: 'native-1', connection: oldTab as never, userId: 1 })!;
    run.writer.send({ kind: 'stream_delta', messageKey: 'answer', id: 'answer', content: 'hello ', provider: 'claude' });
    run.writer.flush();
    run.writer.send({ kind: 'stream_delta', messageKey: 'answer', id: 'answer', content: 'world', provider: 'claude' });

    const newTab = createFakeSocket();
    handleChatConnection(newTab as never, { user: { id: 1 } } as never, { runtime: { hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never });
    newTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 1, revision: 1 }] }));
    await settle();

    assert.equal(newTab.frames[0]?.kind, 'chat_subscribed');
    assert.equal(newTab.frames[0]?.resyncRequired, false);
    const upserts = newTab.frames.filter((frame) => frame.kind === 'timeline_upsert');
    assert.equal(upserts.length, 1);
    assert.equal((upserts[0]?.item as { content?: string })?.content, 'hello world');
  });
});

test('projection filters legacy Codex subagent tool frames while folding real failed commands', async () => {
  await withIsolatedDatabase(async () => {
    const id = 'codex-lifecycle';
    sessionsDb.createAppSession(id, 'codex', '/tmp');
    const run = chatRunRegistry.startRun({ appSessionId: id, provider: 'codex', providerSessionId: null, connection: createFakeSocket() as never, userId: 1 })!;
    run.writer.send({ kind: 'tool_use', provider: 'codex', id: 'old-signal', toolId: 'old-signal', toolName: 'subAgentActivity' });
    run.writer.send({ kind: 'tool_use', provider: 'codex', id: 'real-command', toolId: 'real-command', toolName: 'Bash' });
    run.writer.send({ kind: 'tool_result', provider: 'codex', id: 'real-result', toolId: 'real-command', isError: true, content: 'test failed' });

    const tab = createFakeSocket();
    handleChatConnection(tab as never, { user: { id: 1 } } as never, { runtime: { hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never });
    tab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: id, lastSeq: 1, revision: 1 }] }));
    await settle();

    const items = tab.frames
      .filter((frame) => frame.kind === 'timeline_upsert')
      .map((frame) => frame.item as { toolName?: string; toolId?: string; toolResult?: { isError?: boolean } });
    assert(!items.some((item) => item.toolName === 'subAgentActivity'));
    assert(items.some((item) => item.toolId === 'real-command' && item.toolResult?.isError === true));
  });
});

test('fresh subscriptions request snapshot sync while matching-revision reconnects replay incremental upserts', async () => {
  await withIsolatedDatabase(async () => {
    const first = chatRunRegistry.startRun({ appSessionId: SESSION_ID, provider: 'claude', providerSessionId: null, connection: null, userId: 1 })!;
    first.writer.send({ kind: 'text', id: 'old-reply', provider: 'claude', content: 'Previous turn' });
    first.writer.send({ kind: 'text', id: 'old-tail', provider: 'claude', content: 'Previous turn finished' });
    first.writer.sendComplete({ exitCode: 0 });
    const next = chatRunRegistry.startRun({ appSessionId: SESSION_ID, provider: 'claude', providerSessionId: null, connection: null, userId: 1 })!;
    next.writer.send({ kind: 'text', id: 'new-reply', provider: 'claude', content: 'Current turn' });

    // Fresh open (lastSeq: 0) signals resyncRequired so client loads bounded HTTP snapshot.
    const freshTab = createFakeSocket();
    handleChatConnection(freshTab as never, { user: { id: 1 } } as never, {
      runtime: { hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never,
    });
    freshTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] }));
    await settle();
    assert.equal(freshTab.frames[0]?.resyncRequired, true);
    assert.equal(freshTab.frames.filter((frame) => frame.kind === 'timeline_upsert').length, 0);

    // Matching revision + known lastSeq replays only changed items, even after run eviction.
    chatRunRegistry.clearAll();
    const reconnectTab = createFakeSocket();
    handleChatConnection(reconnectTab as never, { user: { id: 1 } } as never, {
      runtime: { hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never,
    });
    reconnectTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 1, revision: 1 }] }));
    await settle();
    assert.equal(reconnectTab.frames[0]?.resyncRequired, false);
    assert.deepEqual(
      reconnectTab.frames
        .filter((frame) => frame.kind === 'timeline_upsert')
        .map((frame) => (frame.item as { id?: string }).id),
      ['old-tail', 'new-reply'],
    );
  });
});
