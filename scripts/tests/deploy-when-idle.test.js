import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  collectCgroupPids,
  evaluateBackendRestart,
  evaluateIdleSnapshot,
  parseCliArgs,
  parseSystemdShowOutput,
  readLatestChatEventMs,
  runDeployWhenIdle,
} from '../deploy-when-idle.mjs';

function createFakeAdapter(overrides = {}) {
  const logs = [];
  const statuses = [];
  const runningMarkers = [];
  let nowMs = 1_800_000_000_000;

  const state = {
    builds: {
      clientBuild: { slot: 'a', sourceId: 'client-hash-123456', mtimeMs: nowMs - 10_000, exists: true },
      serverBuild: { sourceId: 'server-hash-abcdef', mtimeMs: nowMs - 5_000, exists: true },
    },
    service: {
      mainPid: 190120,
      activeState: 'active',
      subState: 'running',
      controlGroup: '/user.slice/cloudcli.service',
      startTimeMs: nowMs - 60_000,
    },
    runningMarker: null,
    idleSnapshots: [{ idle: true, selfInServiceCgroup: false, activeWorkers: [], recentChatActivity: false, chatEventAgeMs: 30_000 }],
    deployCalls: [],
    restarts: 0,
    rollbackSaved: 0,
    rollbackRestored: 0,
    queuedCalls: 0,
    healthyPid: 290500,
    failFirstVerify: false,
  };

  let snapshotIndex = 0;

  const adapter = {
    appRoot: '/repo',
    statusFile: '/repo/.local-build/idle-deploy.json',
    runningMarkerFile: '/repo/.local-build/running-server.json',
    readBuildState: () => state.builds,
    readRunningMarker: () => state.runningMarker,
    writeRunningMarker: (marker) => {
      state.runningMarker = marker;
      runningMarkers.push(marker);
    },
    writeStatus: (entry) => {
      statuses.push(entry);
    },
    inspectService: () => state.service,
    inspectIdle: () => {
      const item = state.idleSnapshots[Math.min(snapshotIndex, state.idleSnapshots.length - 1)];
      snapshotIndex += 1;
      return item;
    },
    runLocalDeploy: (opts) => {
      state.deployCalls.push(opts);
    },
    saveRollbackSnapshot: () => {
      state.rollbackSaved += 1;
    },
    restoreRollbackSnapshot: () => {
      state.rollbackRestored += 1;
      return true;
    },
    withPublishLock: (fn) => fn(),
    enqueueDetachedWatcher: () => {
      state.queuedCalls += 1;
      return { alreadyQueued: false, watcherUnit: 'cloudcli-idle-restart.service' };
    },
    restartService: () => {
      state.restarts += 1;
      state.service = {
        ...state.service,
        mainPid: state.healthyPid,
        startTimeMs: nowMs,
      };
    },
    waitUntilHealthy: async () => {
      if (state.failFirstVerify) {
        state.failFirstVerify = false;
        throw new Error('/health returned HTTP 502.');
      }
      return state.service;
    },
    sleep: async (ms) => {
      nowMs += ms;
    },
    now: () => nowMs,
    log: (msg) => logs.push(msg),
    ...overrides,
  };

  return { adapter, state, logs, statuses, runningMarkers };
}

test('parses systemd unix timestamp properties and nested cgroup.procs files', () => {
  const parsed = parseSystemdShowOutput([
    'MainPID=190120',
    'ExecMainStartTimestamp=@1796176387',
    'ActiveState=active',
    'SubState=running',
    'ControlGroup=/user.slice/user-1002.slice/app.slice/cloudcli.service',
  ].join('\n'));

  assert.equal(parsed.mainPid, 190120);
  assert.equal(parsed.startTimeMs, 1796176387 * 1000);
  assert.equal(parsed.activeState, 'active');

  const root = mkdtempSync(join(tmpdir(), 'cloudcli-cgroup-'));
  try {
    mkdirSync(join(root, 'leaf'));
    writeFileSync(join(root, 'cgroup.procs'), '190120\n270079\n');
    writeFileSync(join(root, 'leaf', 'cgroup.procs'), '270079\n270555\n');
    assert.deepEqual([...collectCgroupPids(root)].sort((a, b) => a - b), [190120, 270079, 270555]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('detects restart needed when dist-server/.source-id is newer than MainPID start second', () => {
  const service = { activeState: 'active', mainPid: 190120, startTimeMs: 1_796_176_387_000 };

  assert.deepEqual(
    evaluateBackendRestart({
      serverBuild: { exists: true, sourceId: 'hash-a', mtimeMs: 1_796_187_515_916 },
      service,
      runningMarker: null,
    }),
    { required: true, reason: 'dist-server-newer-than-process' },
  );

  // Same Unix second does not trigger a false-positive restart.
  assert.deepEqual(
    evaluateBackendRestart({
      serverBuild: { exists: true, sourceId: 'hash-a', mtimeMs: 1_796_176_387_850 },
      service,
      runningMarker: null,
    }),
    { required: false, reason: 'process-started-after-dist-server' },
  );

  // Verified running marker overrides mtime comparison in both directions.
  assert.deepEqual(
    evaluateBackendRestart({
      serverBuild: { exists: true, sourceId: 'hash-b', mtimeMs: 1_796_100_000_000 },
      service,
      runningMarker: { pid: 190120, sourceId: 'hash-a' },
    }),
    { required: true, reason: 'source-id-changed' },
  );
});

test('evaluates idle state from cgroup workers, plugin exclusions, and read-only chat_events', () => {
  const temp = mkdtempSync(join(tmpdir(), 'cloudcli-chat-db-'));
  try {
    const dbPath = join(temp, 'auth.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE chat_events(session_id TEXT, event_key TEXT, seq INTEGER, payload TEXT, created_at INTEGER)');
    db.prepare('INSERT INTO chat_events VALUES (?, ?, ?, ?, ?)').run('s1', 'e1', 1, '{}', 1_800_000_005_000);
    db.close();

    const latestMs = readLatestChatEventMs(dbPath);
    assert.equal(latestMs, 1_800_000_005_000);

    const busyByWorker = evaluateIdleSnapshot({
      cgroupPids: new Set([190120, 270079, 280000]),
      mainPid: 190120,
      selfPid: 999999,
      inspectPid: (pid) => (pid === 280000
        ? { ignored: true, reason: 'plugin-daemon', pid, comm: 'node' }
        : { ignored: false, pid, comm: 'agy' }),
      latestChatEventMs: 1_800_000_000_000,
      nowMs: 1_800_000_030_000,
      chatGraceMs: 15_000,
    });
    assert.equal(busyByWorker.idle, false);
    assert.deepEqual(busyByWorker.activeWorkers, [{ pid: 270079, comm: 'agy' }]);

    const busyByRecentChat = evaluateIdleSnapshot({
      cgroupPids: new Set([190120]),
      mainPid: 190120,
      selfPid: 999999,
      inspectPid: () => null,
      latestChatEventMs: latestMs,
      nowMs: 1_800_000_010_000,
      chatGraceMs: 15_000,
    });
    assert.equal(busyByRecentChat.idle, false);
    assert.equal(busyByRecentChat.recentChatActivity, true);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('detaches via systemd-run when invoked from inside cloudcli.service cgroup', async () => {
  const { adapter, state, statuses } = createFakeAdapter();
  state.idleSnapshots = [{
    idle: false,
    selfInServiceCgroup: true,
    activeWorkers: [{ pid: 270079, comm: 'agy' }],
    recentChatActivity: true,
    chatEventAgeMs: 200,
  }];

  const result = await runDeployWhenIdle(parseCliArgs(['--pull']), adapter);

  assert.deepEqual(state.deployCalls, [{ pull: true }]);
  assert.equal(result.status, 'queued');
  assert.equal(state.queuedCalls, 1);
  assert.equal(state.restarts, 0);
  assert.equal(statuses.at(-1).status, 'queued');
});

test('defers restart without blocking in --once mode while sessions are busy', async () => {
  const { adapter, state, statuses } = createFakeAdapter();
  state.idleSnapshots = [{
    idle: false,
    selfInServiceCgroup: false,
    activeWorkers: [{ pid: 270079, comm: 'agy' }],
    recentChatActivity: false,
    chatEventAgeMs: 60_000,
  }];

  const result = await runDeployWhenIdle(parseCliArgs(['--once']), adapter);

  assert.equal(result.status, 'deferred-busy');
  assert.equal(state.restarts, 0);
  assert.equal(statuses.at(-1).status, 'deferred-busy');
});

test('waits for consecutive idle checks, restarts, verifies health, and records running build', async () => {
  const { adapter, state, statuses, runningMarkers } = createFakeAdapter();
  state.idleSnapshots = [
    // Initial check + loop check 1: busy
    { idle: false, selfInServiceCgroup: false, activeWorkers: [{ pid: 270079, comm: 'agy' }], recentChatActivity: false, chatEventAgeMs: 60_000 },
    { idle: false, selfInServiceCgroup: false, activeWorkers: [{ pid: 270079, comm: 'agy' }], recentChatActivity: false, chatEventAgeMs: 60_000 },
    // Loop check 2, 3, 4 + locked final check: idle
    { idle: true, selfInServiceCgroup: false, activeWorkers: [], recentChatActivity: false, chatEventAgeMs: 60_000 },
    { idle: true, selfInServiceCgroup: false, activeWorkers: [], recentChatActivity: false, chatEventAgeMs: 60_000 },
    { idle: true, selfInServiceCgroup: false, activeWorkers: [], recentChatActivity: false, chatEventAgeMs: 60_000 },
    { idle: true, selfInServiceCgroup: false, activeWorkers: [], recentChatActivity: false, chatEventAgeMs: 60_000 },
  ];

  const result = await runDeployWhenIdle(
    parseCliArgs(['--wait-restart-only', '--poll-seconds=5', '--stable-checks=3']),
    adapter,
  );

  assert.equal(result.status, 'live');
  assert.equal(result.pid, 290500);
  assert.equal(state.restarts, 1);
  assert.equal(runningMarkers.at(-1).pid, 290500);
  assert.equal(runningMarkers.at(-1).sourceId, 'server-hash-abcdef');
  assert.equal(statuses.at(-1).status, 'live');
});

test('restores rollback snapshot and restarts back onto previous build if health check fails', async () => {
  const { adapter, state, statuses } = createFakeAdapter();
  state.failFirstVerify = true;

  await assert.rejects(
    runDeployWhenIdle(parseCliArgs(['--wait-restart-only', '--stable-checks=1']), adapter),
    /restored previous dist-server/,
  );

  assert.equal(state.rollbackRestored, 1);
  assert.equal(state.restarts, 2);
  assert.equal(statuses.at(-1).status, 'rolled-back');
});
