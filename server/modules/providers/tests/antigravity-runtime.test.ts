import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ANTIGRAVITY_PREDEFINED_MODELS,
  AntigravityProviderModels,
} from '@/modules/providers/list/antigravity/antigravity-models.provider.js';
import type { ProviderRuntimeContext } from '@/shared/types.js';

process.env.ANTIGRAVITY_TOOL_APPROVAL_TIMEOUT_MS = '1500';
const { antigravityRuntime } = await import('@/modules/providers/list/antigravity/antigravity-runtime.provider.js');

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/fake-agy-acp.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');

type Frame = Record<string, any>;

let tempRoot = '';
let binDir = '';
let projectDir = '';
let agyPath = '';
let logCounter = 0;
const savedEnv: Record<string, string | undefined> = {};

const findEnvKey = (name: string) =>
  Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase()) || name;

const setEnv = (name: string, value: string | undefined) => {
  if (!(name in savedEnv)) {
    savedEnv[name] = process.env[name];
  }
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
};

function collectFrames() {
  const frames: Frame[] = [];
  const sessionIds: string[] = [];
  const writer = {
    isWebSocketWriter: true,
    userId: null,
    send(payload: unknown) {
      frames.push(typeof payload === 'string' ? JSON.parse(payload) : (payload as Frame));
    },
    setSessionId(id: string) {
      sessionIds.push(id);
    },
  };
  return { frames, sessionIds, writer };
}

function makeContext(overrides: Partial<ProviderRuntimeContext> = {}): ProviderRuntimeContext {
  return {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async (_sessionId, requestedModel) => requestedModel ?? undefined,
    getProviderModels: async () => ANTIGRAVITY_PREDEFINED_MODELS,
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
    ...overrides,
  };
}

function nextLogFile(): string {
  logCounter += 1;
  return path.join(tempRoot, `acp-log-${logCounter}.jsonl`);
}

async function readRpcLog(logFile: string): Promise<Array<{ method: string; params: Record<string, any> }>> {
  const raw = await readFile(logFile, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { method: string; params: Record<string, any> });
}

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'antigravity-runtime-test-'));
  binDir = path.join(tempRoot, 'bin');
  projectDir = path.join(tempRoot, 'project');
  await Promise.all([mkdir(binDir), mkdir(projectDir)]);

  if (process.platform === 'win32') {
    agyPath = path.join(binDir, 'agy.cmd');
    await writeFile(
      agyPath,
      `@echo off\r\nset TSX_TSCONFIG_PATH=\r\n"${process.execPath}" --import "${TSX_LOADER}" "${FIXTURE_PATH}" %*\r\n`,
      'utf8',
    );
    const pathExtKey = findEnvKey('PATHEXT');
    const pathExt = process.env[pathExtKey];
    setEnv(pathExtKey, pathExt?.toUpperCase().includes('.CMD') ? pathExt : `.COM;.EXE;.BAT;.CMD${pathExt ? `;${pathExt}` : ''}`);
  } else {
    agyPath = path.join(binDir, 'agy');
    await writeFile(
      agyPath,
      `#!/bin/sh\nunset TSX_TSCONFIG_PATH\nexec "${process.execPath}" --import "${TSX_LOADER}" "${FIXTURE_PATH}" "$@"\n`,
      'utf8',
    );
    await chmod(agyPath, 0o755);
  }

  const pathKey = findEnvKey('PATH');
  setEnv(pathKey, `${binDir}${path.delimiter}${process.env[pathKey] || ''}`);
  setEnv('CLOUDCLI_ANTIGRAVITY_PATH', agyPath);
  setEnv('HOME', tempRoot);
  setEnv('USERPROFILE', tempRoot);
});

after(async () => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  await rm(tempRoot, { recursive: true, force: true });
});

test('streams thoughts, plan TodoWrite, paired tools, and finalized text on a new ACP session', async () => {
  const logFile = nextLogFile();
  const { frames, sessionIds, writer } = collectFrames();

  await antigravityRuntime.run(
    'Inspect README and summarize',
    {
      cwd: projectDir,
      model: 'antigravity/gemini-4-carbon-high',
      permissionMode: 'acceptEdits',
      effort: 'medium',
      environment: { ...process.env, FAKE_AGY_LOG_FILE: logFile, FAKE_AGY_NEW_SESSION_ID: 'ag-new-session-42' },
    },
    writer,
    makeContext(),
  );

  assert.deepEqual(sessionIds, ['ag-new-session-42']);
  const created = frames.find((frame) => frame.kind === 'session_created');
  assert.equal(created?.newSessionId, 'ag-new-session-42');

  const thinkingFrames = frames.filter((frame) => frame.kind === 'thinking');
  assert.equal(thinkingFrames.at(-1)?.content, 'Analyzing request...');

  const todoUse = frames.find((frame) => frame.kind === 'tool_use' && frame.toolName === 'TodoWrite');
  assert.deepEqual(todoUse?.toolInput, {
    todos: [
      { content: 'Read workspace file', status: 'completed' },
      { content: 'Prepare final answer', status: 'in_progress' },
    ],
  });
  const todoResult = frames.find((frame) => frame.kind === 'tool_result' && frame.toolId === todoUse?.toolId);
  assert.ok(todoResult);

  const readUse = frames.find((frame) => frame.kind === 'tool_use' && frame.toolName === 'Read' && frame.status === 'completed');
  assert.deepEqual(readUse?.toolInput, { file_path: 'README.md', offset: 1, limit: 20 });
  const readResult = frames.find((frame) => frame.kind === 'tool_result' && frame.toolId === 'call-read-1');
  assert.equal(readResult?.content, 'README contents');
  assert.equal(readResult?.isError, false);

  const deltas = frames.filter((frame) => frame.kind === 'stream_delta');
  assert.equal(deltas.at(-1)?.content, 'Hello from Antigravity!');
  const finalizedText = frames.find((frame) => frame.kind === 'text');
  assert.equal(finalizedText?.content, 'Hello from Antigravity!');
  assert.equal(finalizedText?.id, deltas[0]?.id);
  assert.equal(finalizedText?.messageKey, deltas[0]?.messageKey);

  const complete = frames.find((frame) => frame.kind === 'complete');
  assert.equal(complete?.exitCode, 0);
  assert.equal(complete?.actualSessionId, 'ag-new-session-42');

  const rpcCalls = await readRpcLog(logFile);
  assert.ok(rpcCalls.some((entry) => entry.method === 'session/set_mode' && entry.params.modeId === 'accept-edits'));
  assert.ok(rpcCalls.some((entry) =>
    entry.method === 'session/set_config_option'
    && entry.params.configId === 'model'
    && entry.params.value === 'gemini-4-carbon-high'));
  assert.ok(rpcCalls.some((entry) =>
    entry.method === 'session/set_config_option'
    && entry.params.configId === 'effort'
    && entry.params.value === 'medium'));
});

test('loads existing ACP session on resume and suppresses replayed history chunks', async () => {
  const logFile = nextLogFile();
  const { frames, sessionIds, writer } = collectFrames();

  await antigravityRuntime.run(
    'Continue session',
    {
      sessionId: 'app-session-resume',
      cwd: projectDir,
      environment: { ...process.env, FAKE_AGY_LOG_FILE: logFile },
    },
    writer,
    makeContext({
      resolveProviderSessionId: () => 'ag-provider-existing-77',
    }),
  );

  assert.deepEqual(sessionIds, []);
  assert.equal(frames.some((frame) => frame.kind === 'session_created'), false);
  const allText = frames.map((frame) => String(frame.content ?? '')).join('\n');
  assert.equal(allText.includes('REPLAYED_HISTORY_SHOULD_BE_SUPPRESSED'), false);
  assert.ok(allText.includes('Hello from Antigravity!'));

  const rpcCalls = await readRpcLog(logFile);
  assert.ok(rpcCalls.some((entry) =>
    entry.method === 'session/load' && entry.params.sessionId === 'ag-provider-existing-77'));
  assert.equal(rpcCalls.some((entry) => entry.method === 'session/new'), false);
});

test('handles interactive permission prompts, rememberEntry always-allow, and plan-mode write protection', async () => {
  const { frames, writer } = collectFrames();

  const turnPromise = antigravityRuntime.run(
    '[ASK_PERMISSION]',
    {
      sessionId: 'app-perm-session',
      cwd: projectDir,
      permissionMode: 'default',
    },
    writer,
    makeContext(),
  );

  let pendingList = antigravityRuntime.permissions.listPending('app-perm-session');
  for (let i = 0; i < 40 && pendingList.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    pendingList = antigravityRuntime.permissions.listPending('app-perm-session');
  }
  assert.equal(pendingList.length, 1);
  assert.equal(pendingList[0].toolName, 'Bash');

  antigravityRuntime.permissions.resolve(pendingList[0].requestId, {
    allow: true,
    rememberEntry: true,
  });

  await turnPromise;

  // Only the first call prompted; the second identical tool/kind was auto-allowed via rememberEntry.
  const permissionRequests = frames.filter((frame) => frame.kind === 'permission_request');
  const permissionResolved = frames.filter((frame) => frame.kind === 'permission_resolved');
  assert.equal(permissionRequests.length, 1);
  assert.equal(permissionResolved.length, 1);
  const finalText = frames.find((frame) => frame.kind === 'text')?.content;
  assert.equal(finalText, 'perm1=allow_always;perm2=allow_once');

  // Verify bypassPermissions auto-approves without emission.
  const bypassCollector = collectFrames();
  await antigravityRuntime.run(
    '[ASK_PERMISSION]',
    {
      sessionId: 'app-bypass-session',
      cwd: projectDir,
      permissionMode: 'bypassPermissions',
    },
    bypassCollector.writer,
    makeContext(),
  );
  assert.equal(bypassCollector.frames.some((frame) => frame.kind === 'permission_request'), false);
  assert.equal(bypassCollector.frames.find((frame) => frame.kind === 'text')?.content, 'perm1=allow_always;perm2=allow_always');

  // Verify plan mode blocks reverse-RPC fs/write_text_file while allowing fs/read_text_file.
  await writeFile(path.join(projectDir, 'input.txt'), 'plan-input-ok', 'utf8');
  const planCollector = collectFrames();
  await antigravityRuntime.run(
    '[FS_ROUNDTRIP]',
    {
      sessionId: 'app-plan-session',
      cwd: projectDir,
      permissionMode: 'plan',
    },
    planCollector.writer,
    makeContext(),
  );
  const planText = planCollector.frames.find((frame) => frame.kind === 'text')?.content;
  assert.match(planText, /^read=plan-input-ok;write=File writes are disabled in plan mode\.$/);
});

test('aborts an active turn with session/cancel and settles pending prompts without duplicate completion', async () => {
  const logFile = nextLogFile();
  const { frames, writer } = collectFrames();

  const turnPromise = antigravityRuntime.run(
    '[WAIT_FOR_CANCEL] [WITH_PERMISSION]',
    {
      sessionId: 'app-abort-session',
      cwd: projectDir,
      environment: { ...process.env, FAKE_AGY_LOG_FILE: logFile },
    },
    writer,
    makeContext(),
  );

  let pendingList = antigravityRuntime.permissions.listPending('app-abort-session');
  for (let i = 0; i < 40 && pendingList.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    pendingList = antigravityRuntime.permissions.listPending('app-abort-session');
  }
  assert.equal(pendingList.length, 1);

  const aborted = await antigravityRuntime.abort('app-abort-session');
  assert.equal(aborted, true);
  await turnPromise;

  assert.equal(frames.some((frame) => frame.kind === 'permission_cancelled'), true);
  assert.equal(frames.some((frame) => frame.kind === 'complete'), false);

  const rpcCalls = await readRpcLog(logFile);
  assert.ok(rpcCalls.some((entry) => entry.method === 'session/cancel'));
});

test('AntigravityProviderModels discovers ACP models on PATH and falls back to predefined catalog', async () => {
  const liveModels = new AntigravityProviderModels();
  const catalog = await liveModels.getSupportedModels();
  assert.equal(catalog.DEFAULT, 'gemini-4-carbon-high');
  assert.deepEqual(
    catalog.OPTIONS.map((opt) => opt.value),
    ['gemini-4-carbon-high', 'gemini-3-flash'],
  );

  const fallbackModels = new AntigravityProviderModels(async () => null);
  const fallbackCatalog = await fallbackModels.getSupportedModels();
  assert.deepEqual(fallbackCatalog, ANTIGRAVITY_PREDEFINED_MODELS);
});
