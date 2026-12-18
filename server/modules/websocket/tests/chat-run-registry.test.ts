import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionTimelineDb, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';
import type { TimelineItem } from '@/shared/types.js';

class FakeConnection {
  readyState = 1;
  frames: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }
}

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'chat-run-registry-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('live events are projected into timeline_upsert frames with app session id and seq', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-1', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-1',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: 'user-1',
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'provider-id-9', content: 'hello' });
    run.writer.send({ kind: 'text', provider: 'claude', sessionId: 'provider-id-9', content: 'hello world' });

    assert.equal(connection.frames.length, 2);
    assert.equal(connection.frames[0]?.kind, 'timeline_upsert');
    assert.equal(connection.frames[0]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[0]?.seq, 1);
    assert.equal((connection.frames[0]?.item as TimelineItem).isStreaming, true);
    assert.equal(connection.frames[1]?.kind, 'timeline_upsert');
    assert.equal(connection.frames[1]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[1]?.seq, 2);
    assert.equal((connection.frames[1]?.item as TimelineItem).content, 'hello world');
    assert.equal((connection.frames[1]?.item as TimelineItem).isStreaming, undefined);
  });
});

test('session_created is swallowed and persisted as the provider-id mapping', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-run-2', 'cursor', '/workspace/demo');
    const connection = new FakeConnection();
    connectedClients.add(connection as never);
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-2',
      provider: 'cursor',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({
      kind: 'session_created',
      provider: 'cursor',
      sessionId: 'cursor-native-7',
      newSessionId: 'cursor-native-7',
    });

    await new Promise((resolve) => { setTimeout(resolve, 0); });

    const sessionUpserts = connection.frames.filter((frame) => frame.kind === 'session_upserted');
    assert.equal(sessionUpserts.length, 1);
    assert.equal(sessionUpserts[0]?.sessionId, 'app-run-2');
    assert.equal(sessionUpserts[0]?.providerSessionId, 'cursor-native-7');
    assert.equal(run.providerSessionId, 'cursor-native-7');
    assert.equal(sessionsDb.getSessionById('app-run-2')?.provider_session_id, 'cursor-native-7');
  });
});

test('complete marks the run finished and duplicate completes are dropped', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-3', 'codex', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-3',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-3', exitCode: 0 });
    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-3', exitCode: 1 });

    const completes = connection.frames.filter((frame) => frame.kind === 'complete');
    assert.equal(completes.length, 1);
    assert.equal(completes[0]?.actualSessionId, 'app-run-3');
    assert.equal(chatRunRegistry.isProcessing('app-run-3'), false);

    chatRunRegistry.completeRun('app-run-3', { exitCode: 1 });
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);
  });
});

test('a finished run\'s safety net cannot complete the session\'s next run', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-9', 'codex', '/workspace/demo');
    const connection = new FakeConnection();

    const firstRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-9',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(firstRun);
    firstRun.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-9', exitCode: 0 });

    const secondRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-9',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(secondRun);

    chatRunRegistry.completeRunIfCurrent(firstRun, { exitCode: 1 });
    assert.equal(chatRunRegistry.isProcessing('app-run-9'), true);
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);

    chatRunRegistry.completeRunIfCurrent(secondRun, { exitCode: 1 });
    assert.equal(chatRunRegistry.isProcessing('app-run-9'), false);
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 2);
  });
});

test('listRunningRuns returns only currently running app sessions', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-7', 'claude', '/workspace/demo');
    sessionsDb.createAppSession('app-run-8', 'codex', '/workspace/demo');
    const connection = new FakeConnection();

    assert.ok(chatRunRegistry.startRun({
      appSessionId: 'app-run-7',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    }));
    assert.ok(chatRunRegistry.startRun({
      appSessionId: 'app-run-8',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    }));

    chatRunRegistry.completeRun('app-run-7', { exitCode: 0 });

    const runningSessions = chatRunRegistry.listRunningRuns();
    assert.deepEqual(runningSessions.map((session) => session.sessionId), ['app-run-8']);
    assert.equal(runningSessions[0]?.provider, 'codex');
  });
});

test('tool_use and tool_result fold into one projected tool item in SQLite', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-tool-1', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-tool-1',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    })!;

    run.writer.send({
      kind: 'tool_use',
      provider: 'claude',
      sessionId: 'x',
      toolId: 'call_42',
      toolName: 'Bash',
      toolInput: { command: 'echo hi' },
    });
    run.writer.send({
      kind: 'tool_result',
      provider: 'claude',
      sessionId: 'x',
      toolId: 'call_42',
      content: 'hi\n',
      isError: false,
    });

    const snapshot = sessionTimelineDb.readSnapshot('app-tool-1');
    assert.equal(snapshot.items.length, 1);
    assert.equal(snapshot.items[0]?.id, 'tool:call_42');
    assert.equal(snapshot.items[0]?.toolName, 'Bash');
    assert.equal(snapshot.items[0]?.toolResult?.content, 'hi\n');
    assert.equal(snapshot.items[0]?.toolStatus, 'completed');
  });
});

test('attachConnection adds a socket without cutting off existing watchers and drops closed sockets', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-5', 'opencode', '/workspace/demo');
    const firstConnection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-5',
      provider: 'opencode',
      providerSessionId: null,
      connection: firstConnection,
      userId: null,
    })!;

    run.writer.send({ kind: 'text', provider: 'opencode', sessionId: 'o', id: 'm1', content: 'before' });

    const secondConnection = new FakeConnection();
    assert.equal(chatRunRegistry.attachConnection('app-run-5', secondConnection), true);
    firstConnection.readyState = 3;
    run.writer.send({ kind: 'text', provider: 'opencode', sessionId: 'o', id: 'm2', content: 'after' });

    assert.equal(firstConnection.frames.length, 1);
    assert.equal((firstConnection.frames[0]?.item as TimelineItem).content, 'before');
    assert.equal(secondConnection.frames.length, 1);
    assert.equal((secondConnection.frames[0]?.item as TimelineItem).content, 'after');
  });
});

test('startRun rejects a second concurrent run and allows a new one after completion', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-6', 'opencode', '/workspace/demo');
    const connection = new FakeConnection();
    assert.ok(chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    }));
    assert.equal(chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    }), null);

    chatRunRegistry.completeRun('app-run-6', { exitCode: 0 });
    assert.ok(chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    }));
  });
});

test('live input reactivates the held writer and completes the follow-up once', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('held-input', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({ appSessionId: 'held-input', provider: 'claude', providerSessionId: null, connection, userId: null })!;
    run.writer.sendComplete({ exitCode: 0 });
    assert.equal(chatRunRegistry.isProcessing('held-input'), false);

    run.writer.send({ kind: 'status', provider: 'claude', text: 'Processing…', status: 'live_input' });
    assert.equal(chatRunRegistry.isProcessing('held-input'), true);
    assert.equal(chatRunRegistry.getRun('held-input'), run);

    run.writer.sendComplete({ exitCode: 0 });
    run.writer.sendComplete({ exitCode: 0 });
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 2);
    assert.equal(chatRunRegistry.isProcessing('held-input'), false);
  });
});

test('native-id replacement publishes one stable run and merges the watcher history before broadcast', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('replay-app', 'claude', '/workspace/demo');
    sessionsDb.assignProviderSessionId('replay-app', 'replay-old');
    sessionsDb.createSession('replay-old', 'claude', '/workspace/demo', undefined, undefined, undefined, '/old.jsonl');
    sessionsDb.createSession('replay-new', 'claude', '/workspace/demo', undefined, undefined, undefined, '/new.jsonl');
    const connection = new FakeConnection();
    connectedClients.add(connection as never);
    const run = chatRunRegistry.startRun({ appSessionId: 'replay-app', provider: 'claude', providerSessionId: 'replay-old', connection, userId: null })!;
    run.writer.setSessionId('replay-new');
    run.writer.send({ kind: 'text', provider: 'claude', sessionId: 'replay-new', content: 'still the same run' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(run.providerSessionId, 'replay-new');
    assert.equal(run.writer.getSessionId(), 'replay-new');
    assert.equal(sessionsDb.getSessionById('replay-app')?.jsonl_path, '/new.jsonl');
    assert.equal(sessionsDb.getSessionById('replay-new'), null);
    assert.deepEqual(chatRunRegistry.listRunningRuns().map((row) => row.sessionId), ['replay-app']);
    assert.ok(connection.frames.some((row) => row.kind === 'session_upserted' && row.sessionId === 'replay-app' && row.providerSessionId === 'replay-new'));
    assert.equal(connection.frames.find((row) => row.kind === 'timeline_upsert')?.sessionId, 'replay-app');
  });
});

test('a rejected mapping never changes the writer or running registry identity', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('owner', 'claude', '/workspace/demo');
    sessionsDb.assignProviderSessionId('owner', 'owned-native');
    sessionsDb.createAppSession('requester', 'claude', '/workspace/demo');
    const run = chatRunRegistry.startRun({ appSessionId: 'requester', provider: 'claude', providerSessionId: null, connection: null, userId: null })!;
    assert.throws(() => run.writer.setSessionId('owned-native'), /another app session/);
    assert.equal(run.writer.getSessionId(), null);
    assert.equal(run.providerSessionId, null);
    assert.equal(sessionsDb.getSessionById('requester')?.provider_session_id, null);
  });
});

test('streaming deltas coalesce cleanly, survive eviction, and edit truncation emits timeline_reset', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('durable-stream', 'claude', '/workspace/demo');
    const conn = new FakeConnection();
    const first = chatRunRegistry.startRun({ appSessionId: 'durable-stream', provider: 'claude', providerSessionId: null, connection: conn, userId: null })!;
    first.writer.send({ id: 'reply', messageKey: 'reply', kind: 'stream_delta', provider: 'claude', content: '你' });
    first.writer.send({ id: 'reply', messageKey: 'reply', kind: 'stream_delta', provider: 'claude', content: '好' });
    chatRunRegistry.flushSessionStreams('durable-stream');

    const replay = sessionTimelineDb.listItemsSinceSeq('durable-stream', 0);
    assert.equal(replay.items.length, 1);
    assert.equal(replay.items[0]?.content, '你好');
    assert.equal(replay.items[0]?.isStreaming, true);

    chatRunRegistry.completeRun('durable-stream', { exitCode: 0 });
    const afterComplete = sessionTimelineDb.readSnapshot('durable-stream');
    assert.equal(afterComplete.items[0]?.isStreaming, undefined);

    // Edit truncation deletes from anchor onward and bumps revision.
    sessionTimelineDb.upsertItem('durable-stream', {
      id: 'q1',
      kind: 'user',
      timestamp: new Date().toISOString(),
      content: 'old question',
      editAnchorId: 'anchor-1',
    });
    const next = chatRunRegistry.startRun({ appSessionId: 'durable-stream', provider: 'claude', providerSessionId: null, connection: conn, userId: null })!;
    next.writer.send({ kind: 'text', id: 'obsolete', provider: 'claude', content: 'old reply' });
    next.writer.send({ kind: 'history_truncated', provider: 'claude', anchorId: 'anchor-1' });

    const reset = conn.frames.find((frame) => frame.kind === 'timeline_reset');
    assert.ok(reset);
    const snap = sessionTimelineDb.readSnapshot('durable-stream');
    assert.equal(snap.items.some((item) => item.id === 'q1' || item.id === 'obsolete'), false);
    assert.equal(snap.revision, 2);
  });
});

test('startRun preserves open subscriber connections from the previous completed run', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('multi-tab-session', 'antigravity', '/workspace/demo');
    const tabOne = new FakeConnection();
    const tabTwo = new FakeConnection();

    const turnOne = chatRunRegistry.startRun({
      appSessionId: 'multi-tab-session',
      provider: 'antigravity',
      providerSessionId: 'ag-1',
      connection: tabOne,
      userId: null,
    })!;
    chatRunRegistry.attachConnection('multi-tab-session', tabTwo);
    turnOne.writer.send({ kind: 'text', role: 'assistant', provider: 'antigravity', sessionId: 'ag-1', content: 'Turn 1 done' });
    turnOne.writer.sendComplete({ exitCode: 0 });

    const turnTwo = chatRunRegistry.startRun({
      appSessionId: 'multi-tab-session',
      provider: 'antigravity',
      providerSessionId: 'ag-1',
      connection: tabTwo,
      userId: null,
    })!;
    turnTwo.writer.send({ kind: 'tool_use', provider: 'antigravity', sessionId: 'ag-1', toolName: 'Read', toolId: 'call_1' });

    assert.equal(
      tabOne.frames.some((frame) => frame.kind === 'timeline_upsert' && (frame.item as TimelineItem).toolId === 'call_1'),
      true,
    );
    assert.equal(
      tabTwo.frames.some((frame) => frame.kind === 'timeline_upsert' && (frame.item as TimelineItem).toolId === 'call_1'),
      true,
    );
  });
});
