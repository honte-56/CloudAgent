#!/usr/bin/env node
// Build and publish from this checkout, then restart cloudcli.service once all
// active chat/shell workers in its cgroup have exited.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_APP_ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_UNIT = 'cloudcli.service';
const DEFAULT_WATCHER_UNIT = 'cloudcli-idle-restart.service';

export function parseCliArgs(argv) {
  const options = {
    pull: false,
    status: false,
    once: false,
    foreground: false,
    waitRestartOnly: false,
    unit: DEFAULT_UNIT,
    watcherUnit: DEFAULT_WATCHER_UNIT,
    pollSeconds: 5,
    stableChecks: 3,
    chatGraceSeconds: 15,
    timeoutSeconds: 0,
  };

  for (const arg of argv) {
    if (arg === '--pull') {
      options.pull = true;
    } else if (arg === '--status') {
      options.status = true;
    } else if (arg === '--once') {
      options.once = true;
    } else if (arg === '--foreground') {
      options.foreground = true;
    } else if (arg === '--wait-restart-only') {
      options.waitRestartOnly = true;
    } else if (arg.startsWith('--unit=')) {
      options.unit = requireValue(arg);
    } else if (arg.startsWith('--watcher-unit=')) {
      options.watcherUnit = requireValue(arg);
    } else if (arg.startsWith('--poll-seconds=')) {
      options.pollSeconds = parsePositiveNumber(arg, { allowZero: false });
    } else if (arg.startsWith('--stable-checks=')) {
      options.stableChecks = parsePositiveInteger(arg, { min: 1 });
    } else if (arg.startsWith('--chat-grace-seconds=')) {
      options.chatGraceSeconds = parsePositiveNumber(arg, { allowZero: true });
    } else if (arg.startsWith('--timeout-seconds=')) {
      options.timeoutSeconds = parsePositiveNumber(arg, { allowZero: true });
    } else {
      throw new Error(
        'Usage: npm run deploy:idle [-- --pull] [--status] [--once] [--foreground] '
        + '[--unit=cloudcli.service] [--poll-seconds=5] [--stable-checks=3] '
        + '[--chat-grace-seconds=15] [--timeout-seconds=0]',
      );
    }
  }

  if (options.status && (options.pull || options.once || options.waitRestartOnly)) {
    throw new Error('--status cannot be combined with --pull, --once, or --wait-restart-only.');
  }

  return options;
}

function requireValue(arg) {
  const value = arg.slice(arg.indexOf('=') + 1).trim();
  if (!value) throw new Error(`Missing value for ${arg}`);
  return value;
}

function parsePositiveNumber(arg, { allowZero }) {
  const raw = requireValue(arg);
  const value = Number(raw);
  if (!Number.isFinite(value) || (allowZero ? value < 0 : value <= 0)) {
    throw new Error(`Invalid numeric option: ${arg}`);
  }
  return value;
}

function parsePositiveInteger(arg, { min }) {
  const raw = requireValue(arg);
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || String(value) !== raw || value < min) {
    throw new Error(`Invalid integer option: ${arg}`);
  }
  return value;
}

function readTrimmed(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return '';
  }
}

function readJsonIfExists(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, filePath);
}

export function parseSystemdShowOutput(output) {
  const fields = {};
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const separator = line.indexOf('=');
    if (separator === -1) continue;
    fields[line.slice(0, separator)] = line.slice(separator + 1);
  }

  const mainPid = Number.parseInt(fields.MainPID ?? '0', 10) || 0;
  const rawTimestamp = fields.ExecMainStartTimestamp ?? '';
  let startTimeMs = null;
  if (rawTimestamp.startsWith('@')) {
    const unixSeconds = Number.parseInt(rawTimestamp.slice(1), 10);
    if (Number.isFinite(unixSeconds) && unixSeconds > 0) {
      startTimeMs = unixSeconds * 1000;
    }
  } else if (rawTimestamp) {
    const parsed = Date.parse(rawTimestamp);
    if (Number.isFinite(parsed)) {
      startTimeMs = parsed;
    }
  }

  return {
    mainPid,
    activeState: fields.ActiveState ?? 'unknown',
    subState: fields.SubState ?? 'unknown',
    controlGroup: fields.ControlGroup ?? '',
    startTimeMs,
  };
}

export function collectCgroupPids(cgroupDir) {
  const pids = new Set();
  if (!cgroupDir || !fs.existsSync(cgroupDir)) return pids;

  const pending = [cgroupDir];
  while (pending.length > 0) {
    const current = pending.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }

    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(fullPath);
      } else if (entry.name === 'cgroup.procs') {
        try {
          const text = fs.readFileSync(fullPath, 'utf8');
          for (const token of text.split(/\s+/)) {
            if (!token) continue;
            const pid = Number.parseInt(token, 10);
            if (pid > 0) pids.add(pid);
          }
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
    }
  }

  return pids;
}

function inspectProcess(pid, { procRoot = '/proc', pluginsRoot }) {
  const procDir = path.join(procRoot, String(pid));
  try {
    const statText = fs.readFileSync(path.join(procDir, 'stat'), 'utf8');
    const closeParen = statText.lastIndexOf(')');
    const comm = statText.slice(statText.indexOf('(') + 1, closeParen);
    const state = statText.slice(closeParen + 2).trim().split(/\s+/)[0] ?? '';
    if (state === 'Z') {
      return { ignored: true, reason: 'zombie', pid, comm };
    }

    if (pluginsRoot) {
      const normalizedPluginsRoot = pluginsRoot.endsWith(path.sep) ? pluginsRoot : `${pluginsRoot}${path.sep}`;
      try {
        const cwd = fs.realpathSync(path.join(procDir, 'cwd'));
        if (cwd === pluginsRoot || cwd.startsWith(normalizedPluginsRoot)) {
          return { ignored: true, reason: 'plugin-daemon', pid, comm };
        }
      } catch {
        // Ignore transient permission/lookup errors on /proc/<pid>/cwd.
      }
    }

    return { ignored: false, pid, comm: comm || 'unknown' };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') {
      return null;
    }
    throw error;
  }
}

export function readLatestChatEventMs(databasePath) {
  if (!databasePath || databasePath === ':memory:' || !fs.existsSync(databasePath)) {
    return null;
  }

  let database;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
    const row = database.prepare('SELECT MAX(created_at) AS latest FROM chat_events').get();
    const latest = Number(row?.latest ?? 0);
    return Number.isFinite(latest) && latest > 0 ? latest : null;
  } catch {
    // Missing table or transient initialization is non-fatal for idle detection.
    return null;
  } finally {
    database?.close();
  }
}

export function evaluateBackendRestart({ serverBuild, service, runningMarker }) {
  if (!serverBuild?.exists || !serverBuild.sourceId) {
    throw new Error('Backend build is missing dist-server/.source-id. Run npm run deploy:local first.');
  }

  if (service.activeState !== 'active' || service.mainPid <= 0) {
    return { required: true, reason: 'service-not-active' };
  }

  if (runningMarker?.pid === service.mainPid && typeof runningMarker.sourceId === 'string' && runningMarker.sourceId) {
    if (runningMarker.sourceId !== serverBuild.sourceId) {
      return { required: true, reason: 'source-id-changed' };
    }
    return { required: false, reason: 'source-id-matches' };
  }

  if (service.startTimeMs != null) {
    const buildSecond = Math.floor(serverBuild.mtimeMs / 1000);
    const startSecond = Math.floor(service.startTimeMs / 1000);
    if (buildSecond > startSecond) {
      return { required: true, reason: 'dist-server-newer-than-process' };
    }
    return { required: false, reason: 'process-started-after-dist-server' };
  }

  return { required: true, reason: 'unknown-process-build' };
}

export function evaluateIdleSnapshot({
  cgroupPids,
  mainPid,
  selfPid = process.pid,
  inspectPid,
  latestChatEventMs,
  nowMs = Date.now(),
  chatGraceMs = 15_000,
}) {
  const selfInServiceCgroup = cgroupPids.has(selfPid);
  const activeWorkers = [];

  for (const pid of [...cgroupPids].sort((a, b) => a - b)) {
    if (pid === mainPid || pid === selfPid) continue;
    const info = inspectPid(pid);
    if (!info || info.ignored) continue;
    activeWorkers.push({ pid: info.pid, comm: info.comm });
  }

  const chatEventAgeMs = latestChatEventMs != null ? Math.max(0, nowMs - latestChatEventMs) : null;
  const recentChatActivity = chatEventAgeMs != null && chatEventAgeMs < chatGraceMs;

  return {
    idle: activeWorkers.length === 0 && !recentChatActivity,
    selfInServiceCgroup,
    activeWorkers,
    latestChatEventMs,
    chatEventAgeMs,
    recentChatActivity,
  };
}

function readBuildState(appRoot) {
  const localBuildDir = path.join(appRoot, '.local-build');
  const currentSlot = readTrimmed(path.join(localBuildDir, 'current'));
  const clientDir = currentSlot ? path.join(localBuildDir, `client-${currentSlot}`) : null;
  const clientStampPath = clientDir ? path.join(clientDir, '.source-id') : null;
  let clientBuild = { slot: currentSlot || null, sourceId: null, mtimeMs: null, exists: false };
  if (clientDir && clientStampPath && fs.existsSync(clientStampPath) && fs.existsSync(path.join(clientDir, 'index.html'))) {
    const stat = fs.statSync(clientStampPath);
    clientBuild = {
      slot: currentSlot,
      sourceId: readTrimmed(clientStampPath),
      mtimeMs: stat.mtimeMs,
      exists: true,
    };
  }

  const serverEntry = path.join(appRoot, 'dist-server', 'server', 'index.js');
  const serverStamp = path.join(appRoot, 'dist-server', '.source-id');
  let serverBuild = { sourceId: null, mtimeMs: null, exists: false };
  if (fs.existsSync(serverEntry) && fs.existsSync(serverStamp)) {
    const stat = fs.statSync(serverStamp);
    serverBuild = {
      sourceId: readTrimmed(serverStamp),
      mtimeMs: stat.mtimeMs,
      exists: true,
    };
  }

  return { clientBuild, serverBuild };
}

function createSystemAdapter({
  appRoot = DEFAULT_APP_ROOT,
  homeDir = os.homedir(),
  cgroupRoot = '/sys/fs/cgroup',
  procRoot = '/proc',
  env = process.env,
} = {}) {
  const stateDir = path.join(appRoot, '.local-build');
  const statusFile = path.join(stateDir, 'idle-deploy.json');
  const runningMarkerFile = path.join(stateDir, 'running-server.json');
  const rollbackDir = path.join(stateDir, 'dist-server.rollback');
  const publishLockDb = path.join(stateDir, 'publish.sqlite');
  const serverMarkerFile = path.join(homeDir, '.cloudcli', 'local-server.json');
  const databasePath = env.DATABASE_PATH || path.join(homeDir, '.cloudcli', 'auth.db');
  const pluginsRoot = path.join(homeDir, '.cloudcli', 'plugins');

  const systemctl = (...args) =>
    execFileSync('systemctl', ['--user', ...args], {
      encoding: 'utf8',
      timeout: 90_000,
    }).trim();

  function inspectService(unit) {
    const output = systemctl(
      'show',
      '--timestamp=unix',
      unit,
      '-p',
      'MainPID',
      '-p',
      'ActiveState',
      '-p',
      'SubState',
      '-p',
      'ControlGroup',
      '-p',
      'ExecMainStartTimestamp',
    );
    const service = parseSystemdShowOutput(output);
    const serverMarker = readJsonIfExists(serverMarkerFile);
    if (service.startTimeMs == null && serverMarker?.pid === service.mainPid && serverMarker?.updatedAt) {
      const markerMs = Date.parse(serverMarker.updatedAt);
      if (Number.isFinite(markerMs)) service.startTimeMs = markerMs;
    }
    return { ...service, serverMarker };
  }

  function inspectIdle(service, chatGraceMs, nowMs = Date.now()) {
    const relativeGroup = service.controlGroup.replace(/^\/+/, '');
    const cgroupDir = relativeGroup ? path.join(cgroupRoot, relativeGroup) : '';
    const cgroupPids = collectCgroupPids(cgroupDir);
    const latestChatEventMs = readLatestChatEventMs(databasePath);
    return evaluateIdleSnapshot({
      cgroupPids,
      mainPid: service.mainPid,
      selfPid: process.pid,
      inspectPid: (pid) => inspectProcess(pid, { procRoot, pluginsRoot }),
      latestChatEventMs,
      nowMs,
      chatGraceMs,
    });
  }

  function runLocalDeploy({ pull }) {
    const deployArgs = [path.join(appRoot, 'scripts', 'deploy-local.mjs')];
    if (pull) deployArgs.push('--pull');
    execFileSync(process.execPath, deployArgs, {
      cwd: appRoot,
      env,
      stdio: 'inherit',
    });
  }

  function saveRollbackSnapshot() {
    const liveDistServer = path.join(appRoot, 'dist-server');
    if (!fs.existsSync(path.join(liveDistServer, 'server', 'index.js'))) return;
    fs.mkdirSync(stateDir, { recursive: true });
    const staging = `${rollbackDir}.next-${process.pid}`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.cpSync(liveDistServer, staging, { recursive: true });
    fs.rmSync(rollbackDir, { recursive: true, force: true });
    fs.renameSync(staging, rollbackDir);
  }

  function restoreRollbackSnapshot() {
    const liveDistServer = path.join(appRoot, 'dist-server');
    const failedDir = path.join(stateDir, 'dist-server.failed');
    if (!fs.existsSync(path.join(rollbackDir, 'server', 'index.js'))) return false;
    fs.rmSync(failedDir, { recursive: true, force: true });
    if (fs.existsSync(liveDistServer)) {
      fs.renameSync(liveDistServer, failedDir);
    }
    fs.cpSync(rollbackDir, liveDistServer, { recursive: true });
    fs.rmSync(failedDir, { recursive: true, force: true });
    return true;
  }

  function withPublishLock(callback) {
    fs.mkdirSync(stateDir, { recursive: true });
    const lock = new DatabaseSync(publishLockDb);
    lock.exec('PRAGMA busy_timeout = 30000');
    try {
      lock.exec('BEGIN IMMEDIATE');
      return callback();
    } finally {
      try {
        lock.exec('ROLLBACK');
      } catch {
        // Ignore rollback if transaction was not active.
      }
      lock.close();
    }
  }

  function watcherState(watcherUnit) {
    try {
      return systemctl('is-active', watcherUnit);
    } catch (error) {
      return String(error.stdout ?? '').trim() || 'inactive';
    }
  }

  function enqueueDetachedWatcher(options) {
    const active = watcherState(options.watcherUnit);
    if (active === 'active' || active === 'activating') {
      return { alreadyQueued: true, watcherUnit: options.watcherUnit };
    }
    if (active === 'failed') {
      try {
        systemctl('reset-failed', options.watcherUnit);
      } catch {
        // Ignore reset-failed races.
      }
    }

    const args = [
      '--user',
      '--collect',
      `--unit=${options.watcherUnit}`,
      `--working-directory=${appRoot}`,
    ];
    if (env.PATH) args.push(`--setenv=PATH=${env.PATH}`);
    if (env.DATABASE_PATH) args.push(`--setenv=DATABASE_PATH=${env.DATABASE_PATH}`);
    args.push(
      process.execPath,
      SCRIPT_PATH,
      '--wait-restart-only',
      `--unit=${options.unit}`,
      `--watcher-unit=${options.watcherUnit}`,
      `--poll-seconds=${options.pollSeconds}`,
      `--stable-checks=${options.stableChecks}`,
      `--chat-grace-seconds=${options.chatGraceSeconds}`,
      `--timeout-seconds=${options.timeoutSeconds}`,
    );

    execFileSync('systemd-run', args, { encoding: 'utf8', timeout: 30_000 });
    return { alreadyQueued: false, watcherUnit: options.watcherUnit };
  }

  async function verifyHealthy(unit) {
    const service = inspectService(unit);
    if (service.activeState !== 'active' || service.mainPid <= 0) {
      throw new Error(`Service ${unit} is ${service.activeState} (MainPID=${service.mainPid}).`);
    }

    const marker = service.serverMarker;
    if (!marker || marker.pid !== service.mainPid || !marker.url) {
      throw new Error(`Waiting for local-server.json to match MainPID ${service.mainPid}.`);
    }

    const origin = marker.url.replace(/\/+$/, '');
    const healthResponse = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(3_000) });
    if (healthResponse.status !== 200) {
      throw new Error(`/health returned HTTP ${healthResponse.status}.`);
    }
    const health = await healthResponse.json();
    if (health?.status !== 'ok') {
      throw new Error(`Unexpected /health payload: ${JSON.stringify(health)}`);
    }

    const authProbe = await fetch(`${origin}/api/file-tree/browse-filesystem`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (authProbe.status !== 401) {
      throw new Error(`Protected endpoint probe returned HTTP ${authProbe.status} (expected 401).`);
    }

    const { clientBuild } = readBuildState(appRoot);
    if (clientBuild.exists && clientBuild.slot) {
      const expectedIndex = fs.readFileSync(
        path.join(stateDir, `client-${clientBuild.slot}`, 'index.html'),
        'utf8',
      );
      const indexResponse = await fetch(`${origin}/index.html`, { signal: AbortSignal.timeout(3_000) });
      if (indexResponse.status !== 200) {
        throw new Error(`/index.html returned HTTP ${indexResponse.status}.`);
      }
      const servedIndex = await indexResponse.text();
      if (servedIndex !== expectedIndex) {
        throw new Error('Served /index.html does not match .local-build/current.');
      }
    }

    return service;
  }

  async function waitUntilHealthy(unit, { attempts = 40, delayMs = 1_000, sleep } = {}) {
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await verifyHealthy(unit);
      } catch (error) {
        lastError = error;
        if (attempt + 1 < attempts) {
          await sleep(delayMs);
        }
      }
    }
    throw lastError ?? new Error(`Service ${unit} failed health verification.`);
  }

  return {
    appRoot,
    statusFile,
    runningMarkerFile,
    readBuildState: () => readBuildState(appRoot),
    readRunningMarker: () => readJsonIfExists(runningMarkerFile),
    writeRunningMarker: (data) => writeJsonAtomic(runningMarkerFile, data),
    writeStatus: (data) => writeJsonAtomic(statusFile, { updatedAt: new Date().toISOString(), ...data }),
    inspectService,
    inspectIdle,
    runLocalDeploy,
    saveRollbackSnapshot,
    restoreRollbackSnapshot,
    withPublishLock,
    enqueueDetachedWatcher,
    restartService: (unit) => {
      systemctl('restart', unit);
    },
    waitUntilHealthy,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    log: (message) => console.log(message),
  };
}

function formatWorkers(workers) {
  if (workers.length === 0) return 'none';
  return workers.map((worker) => `${worker.pid} (${worker.comm})`).join(', ');
}

export async function runDeployWhenIdle(options, adapter = createSystemAdapter()) {
  const chatGraceMs = options.chatGraceSeconds * 1_000;
  const pollMs = options.pollSeconds * 1_000;
  const timeoutMs = options.timeoutSeconds > 0 ? options.timeoutSeconds * 1_000 : 0;

  if (options.status) {
    const builds = adapter.readBuildState();
    const service = adapter.inspectService(options.unit);
    const runningMarker = adapter.readRunningMarker();
    const restart = builds.serverBuild.exists
      ? evaluateBackendRestart({ serverBuild: builds.serverBuild, service, runningMarker })
      : { required: true, reason: 'missing-dist-server' };
    const idleState = service.mainPid > 0
      ? adapter.inspectIdle(service, chatGraceMs, adapter.now())
      : { idle: true, selfInServiceCgroup: false, activeWorkers: [], recentChatActivity: false, chatEventAgeMs: null };

    adapter.log(`Service: ${options.unit} (${service.activeState}, MainPID=${service.mainPid})`);
    adapter.log(
      `Frontend: ${builds.clientBuild.exists ? `live on slot "${builds.clientBuild.slot}" (${builds.clientBuild.sourceId.slice(0, 12)})` : 'not built'}`,
    );
    adapter.log(
      `Backend: ${builds.serverBuild.exists ? `built (${builds.serverBuild.sourceId.slice(0, 12)})` : 'not built'} — `
      + `${restart.required ? `restart required (${restart.reason})` : `up to date (${restart.reason})`}`,
    );
    adapter.log(
      `Idle state: ${idleState.idle ? 'idle' : 'busy'} `
      + `(workers: ${formatWorkers(idleState.activeWorkers)}`
      + `${idleState.recentChatActivity ? `, last chat event ${Math.round((idleState.chatEventAgeMs ?? 0) / 1_000)}s ago` : ''})`,
    );

    return {
      status: restart.required ? 'restart-required' : 'up-to-date',
      restartRequired: restart.required,
      reason: restart.reason,
      idle: idleState.idle,
      activeWorkers: idleState.activeWorkers,
    };
  }

  if (!options.waitRestartOnly) {
    // Snapshot the currently running build before deploy-local overwrites dist-server.
    const preDeployBuilds = adapter.readBuildState();
    const preDeployService = adapter.inspectService(options.unit);
    const preDeployMarker = adapter.readRunningMarker();
    if (
      preDeployBuilds.serverBuild.exists
      && preDeployService.activeState === 'active'
      && preDeployService.mainPid > 0
      && !evaluateBackendRestart({
        serverBuild: preDeployBuilds.serverBuild,
        service: preDeployService,
        runningMarker: preDeployMarker,
      }).required
    ) {
      adapter.saveRollbackSnapshot();
    }

    adapter.runLocalDeploy({ pull: options.pull });
  }

  const builds = adapter.readBuildState();
  const service = adapter.inspectService(options.unit);
  const runningMarker = adapter.readRunningMarker();
  const restart = evaluateBackendRestart({
    serverBuild: builds.serverBuild,
    service,
    runningMarker,
  });

  if (!restart.required) {
    adapter.writeRunningMarker({
      pid: service.mainPid,
      sourceId: builds.serverBuild.sourceId,
      verifiedAt: new Date(adapter.now()).toISOString(),
    });
    adapter.saveRollbackSnapshot();
    adapter.writeStatus({
      status: 'up-to-date',
      pid: service.mainPid,
      sourceId: builds.serverBuild.sourceId,
      frontendSlot: builds.clientBuild.slot,
    });
    adapter.log(`Frontend is live. Backend is already running current build (PID ${service.mainPid}); no restart needed.`);
    return { status: 'up-to-date', pid: service.mainPid, restartRequired: false };
  }

  const initialIdle = service.mainPid > 0
    ? adapter.inspectIdle(service, chatGraceMs, adapter.now())
    : { idle: true, selfInServiceCgroup: false, activeWorkers: [], recentChatActivity: false, chatEventAgeMs: null };

  if (options.once && (!initialIdle.idle || initialIdle.selfInServiceCgroup)) {
    const busyDetail = initialIdle.selfInServiceCgroup
      ? 'invoked from inside cloudcli.service cgroup'
      : `workers: ${formatWorkers(initialIdle.activeWorkers)}${initialIdle.recentChatActivity ? ', recent chat event' : ''}`;
    adapter.writeStatus({
      status: 'deferred-busy',
      pid: service.mainPid,
      targetSourceId: builds.serverBuild.sourceId,
      activeWorkers: initialIdle.activeWorkers,
      recentChatActivity: initialIdle.recentChatActivity,
    });
    adapter.log(`Backend restart deferred because sessions are active (${busyDetail}).`);
    return { status: 'deferred-busy', restartRequired: true, activeWorkers: initialIdle.activeWorkers };
  }

  if (initialIdle.selfInServiceCgroup && !options.waitRestartOnly) {
    if (options.foreground) {
      throw new Error(
        `Current process is inside ${options.unit} cgroup; omit --foreground so systemd-run can wait and restart safely outside ${options.unit}.`,
      );
    }
    const queued = adapter.enqueueDetachedWatcher(options);
    adapter.writeStatus({
      status: 'queued',
      watcherUnit: queued.watcherUnit,
      alreadyQueued: queued.alreadyQueued,
      previousPid: service.mainPid,
      targetSourceId: builds.serverBuild.sourceId,
    });
    adapter.log(
      queued.alreadyQueued
        ? `Build staged. Existing ${queued.watcherUnit} watcher will restart ${options.unit} once all sessions are idle.`
        : `Build staged. Queued ${queued.watcherUnit} to restart ${options.unit} once all sessions are idle (status: ${adapter.statusFile}).`,
    );
    return { status: 'queued', watcherUnit: queued.watcherUnit, alreadyQueued: queued.alreadyQueued };
  }

  const waitStartedMs = adapter.now();
  let stableIdleCount = 0;

  while (true) {
    const currentService = adapter.inspectService(options.unit);
    const currentBuilds = adapter.readBuildState();
    const currentRestart = evaluateBackendRestart({
      serverBuild: currentBuilds.serverBuild,
      service: currentService,
      runningMarker: adapter.readRunningMarker(),
    });
    if (!currentRestart.required) {
      adapter.writeStatus({
        status: 'up-to-date',
        pid: currentService.mainPid,
        sourceId: currentBuilds.serverBuild.sourceId,
      });
      adapter.log(`Service ${options.unit} (PID ${currentService.mainPid}) is already on the latest backend build.`);
      return { status: 'up-to-date', pid: currentService.mainPid, restartRequired: false };
    }

    const idleSnapshot = currentService.mainPid > 0
      ? adapter.inspectIdle(currentService, chatGraceMs, adapter.now())
      : { idle: true, activeWorkers: [], recentChatActivity: false, chatEventAgeMs: null };

    if (idleSnapshot.idle) {
      stableIdleCount += 1;
      adapter.writeStatus({
        status: 'waiting-for-idle',
        stableIdleChecks: stableIdleCount,
        requiredIdleChecks: options.stableChecks,
        activeWorkers: [],
        targetSourceId: currentBuilds.serverBuild.sourceId,
      });

      if (stableIdleCount >= options.stableChecks) {
        const readyToRestart = adapter.withPublishLock(() => {
          const lockedService = adapter.inspectService(options.unit);
          const lockedSnapshot = lockedService.mainPid > 0
            ? adapter.inspectIdle(lockedService, chatGraceMs, adapter.now())
            : { idle: true };
          if (!lockedSnapshot.idle) return null;
          return {
            previousPid: lockedService.mainPid,
            targetBuild: adapter.readBuildState().serverBuild,
          };
        });

        if (readyToRestart) {
          adapter.writeStatus({
            status: 'restarting',
            previousPid: readyToRestart.previousPid,
            targetSourceId: readyToRestart.targetBuild.sourceId,
          });
          adapter.log(`All sessions idle (${stableIdleCount}/${options.stableChecks} checks). Restarting ${options.unit}...`);

          try {
            adapter.restartService(options.unit);
            const verifiedService = await adapter.waitUntilHealthy(options.unit, { sleep: adapter.sleep });
            adapter.writeRunningMarker({
              pid: verifiedService.mainPid,
              sourceId: readyToRestart.targetBuild.sourceId,
              verifiedAt: new Date(adapter.now()).toISOString(),
            });
            adapter.saveRollbackSnapshot();
            adapter.writeStatus({
              status: 'live',
              pid: verifiedService.mainPid,
              previousPid: readyToRestart.previousPid,
              sourceId: readyToRestart.targetBuild.sourceId,
            });
            adapter.log(`Restarted and verified ${options.unit} (PID ${verifiedService.mainPid}).`);
            return {
              status: 'live',
              pid: verifiedService.mainPid,
              previousPid: readyToRestart.previousPid,
              sourceId: readyToRestart.targetBuild.sourceId,
            };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (adapter.restoreRollbackSnapshot()) {
              adapter.restartService(options.unit);
              await adapter.waitUntilHealthy(options.unit, { sleep: adapter.sleep });
              adapter.writeStatus({ status: 'rolled-back', reason: message });
              throw new Error(`New backend failed verification (${message}); restored previous dist-server.`);
            }
            adapter.writeStatus({ status: 'failed', reason: message });
            throw error;
          }
        }

        stableIdleCount = 0;
      }
    } else {
      stableIdleCount = 0;
      adapter.writeStatus({
        status: 'waiting-for-idle',
        stableIdleChecks: 0,
        requiredIdleChecks: options.stableChecks,
        activeWorkers: idleSnapshot.activeWorkers,
        recentChatActivity: idleSnapshot.recentChatActivity,
        targetSourceId: currentBuilds.serverBuild.sourceId,
      });
    }

    if (options.once) {
      // In --once mode, only continue waiting across the short confirmation window
      // once already idle; abort immediately if a worker appeared during confirmation.
      if (stableIdleCount === 0) {
        adapter.writeStatus({
          status: 'deferred-busy',
          pid: currentService.mainPid,
          targetSourceId: currentBuilds.serverBuild.sourceId,
          activeWorkers: idleSnapshot.activeWorkers,
        });
        adapter.log('Session activity started during idle confirmation; deferring restart.');
        return { status: 'deferred-busy', restartRequired: true, activeWorkers: idleSnapshot.activeWorkers };
      }
    }

    if (timeoutMs > 0 && adapter.now() - waitStartedMs >= timeoutMs) {
      adapter.writeStatus({
        status: 'timed-out',
        pid: currentService.mainPid,
        targetSourceId: currentBuilds.serverBuild.sourceId,
        activeWorkers: idleSnapshot.activeWorkers,
      });
      throw new Error(`Timed out after ${options.timeoutSeconds}s waiting for ${options.unit} sessions to become idle.`);
    }

    await adapter.sleep(pollMs);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  runDeployWhenIdle(parseCliArgs(process.argv.slice(2))).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
