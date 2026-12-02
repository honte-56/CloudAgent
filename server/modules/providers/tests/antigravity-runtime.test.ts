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
      model: 'antigravity/gemini-4-carbon',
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
    && entry.params.value === 'gemini-4-carbon'));
  assert.ok(rpcCalls.some((entry) =>
    entry.method === 'session/set_config_option'
    && entry.params.configId === 'thought_level'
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

test('AntigravityProviderModels separates base models from thinking effort and falls back to predefined catalog', async () => {
  const liveModels = new AntigravityProviderModels();
  const catalog = await liveModels.getSupportedModels();
  assert.equal(catalog.DEFAULT, 'gemini-4-neon');
  assert.deepEqual(
    catalog.OPTIONS.map((opt) => ({
      value: opt.value,
      label: opt.label,
      defaultEffort: opt.effort?.default,
      efforts: opt.effort?.values.map((level) => level.value),
    })),
    [
      {
        value: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        defaultEffort: 'high',
        efforts: ['low', 'medium', 'high', 'xhigh'],
      },
      {
        value: 'gemini-4-carbon',
        label: 'Gemini 4 Carbon',
        defaultEffort: undefined,
        efforts: ['low', 'medium', 'high'],
      },
      {
        value: 'gemini-pro-orchestrator-neon',
        label: 'Orchestrator (Neon)',
        defaultEffort: undefined,
        efforts: undefined,
      },
    ],
  );

  // CLI settings storing a legacy flattened model id normalize to the base model.
  const settingsDir = path.join(tempRoot, '.gemini', 'antigravity-cli');
  await mkdir(settingsDir, { recursive: true });
  await writeFile(path.join(settingsDir, 'settings.json'), JSON.stringify({ model: 'gemini-4-neon-high' }), 'utf8');
  assert.deepEqual(await liveModels.getCurrentActiveModel(), { model: 'gemini-4-neon' });

  const fallbackModels = new AntigravityProviderModels(async () => null);
  const fallbackCatalog = await fallbackModels.getSupportedModels();
  assert.deepEqual(fallbackCatalog, ANTIGRAVITY_PREDEFINED_MODELS);
});

test('skips thought_level config when the selected model does not support the requested effort', async () => {
  const logFile = nextLogFile();
  const { writer } = collectFrames();

  await antigravityRuntime.run(
    'Run orchestrator',
    {
      cwd: projectDir,
      model: 'gemini-pro-orchestrator-neon',
      effort: 'high',
      environment: { ...process.env, FAKE_AGY_LOG_FILE: logFile },
    },
    writer,
    makeContext(),
  );

  const rpcCalls = await readRpcLog(logFile);
  assert.ok(rpcCalls.some((entry) =>
    entry.method === 'session/set_config_option'
    && entry.params.configId === 'model'
    && entry.params.value === 'gemini-pro-orchestrator-neon'));
  assert.equal(
    rpcCalls.some((entry) => entry.method === 'session/set_config_option' && entry.params.configId === 'thought_level'),
    false,
  );
});

test('steers an active turn live via session/prompt handoff and completes only once', async () => {
  const logFile = nextLogFile();
  const { frames, writer } = collectFrames();

  const running = antigravityRuntime.run(
    '[WAIT_FOR_STEER] initial task',
    {
      sessionId: 'app-steer-session',
      cwd: projectDir,
      environment: { ...process.env, FAKE_AGY_LOG_FILE: logFile },
    },
    writer,
    makeContext(),
  );

  for (let i = 0; i < 60 && !antigravityRuntime.canSteer('app-steer-session'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(antigravityRuntime.canSteer('app-steer-session'), true);

  await antigravityRuntime.steer('app-steer-session', 'change direction now');
  await running;

  assert.equal(antigravityRuntime.canSteer('app-steer-session'), false);
  assert.equal(frames.filter((frame) => frame.kind === 'complete').length, 1);
  assert.ok(frames.some((frame) => frame.kind === 'text' && frame.content === 'Steered:change direction now'));

  const rpcCalls = await readRpcLog(logFile);
  assert.equal(rpcCalls.filter((entry) => entry.method === 'session/prompt').length, 2);
});

test('native queue supports multiple entries, cancellation, sendNow steering, and sequential drain', async () => {
  const logFile = nextLogFile();
  const { frames, writer } = collectFrames();

  const running = antigravityRuntime.run(
    '[WAIT_FOR_STEER] first turn',
    {
      sessionId: 'app-queue-session',
      cwd: projectDir,
      environment: { ...process.env, FAKE_AGY_LOG_FILE: logFile },
    },
    writer,
    makeContext(),
  );

  for (let i = 0; i < 60 && !antigravityRuntime.canSteer('app-queue-session'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  const first = await antigravityRuntime.queue.add('app-queue-session', 'cancel me', [], '11111111-1111-4111-8111-111111111111');
  const duplicate = await antigravityRuntime.queue.add('app-queue-session', 'cancel me', [], '11111111-1111-4111-8111-111111111111');
  assert.deepEqual(duplicate, first);
  const second = await antigravityRuntime.queue.add('app-queue-session', 'steer immediately', [], '22222222-2222-4222-8222-222222222222');
  const third = await antigravityRuntime.queue.add('app-queue-session', '[ECHO_PROMPT] follow-up after steer', [], '33333333-3333-4333-8333-333333333333');

  assert.equal((await antigravityRuntime.queue.list('app-queue-session')).length, 3);
  assert.equal(await antigravityRuntime.queue.cancel('app-queue-session', first.id), true);
  assert.deepEqual((await antigravityRuntime.queue.list('app-queue-session')).map((entry) => entry.id), [second.id, third.id]);

  await antigravityRuntime.queue.sendNow('app-queue-session', second.id);
  await running;

  assert.equal((await antigravityRuntime.queue.list('app-queue-session')).length, 0);
  const userEchoes = frames.filter((frame) => frame.kind === 'text' && frame.role === 'user');
  assert.deepEqual(
    userEchoes.map((frame) => ({ id: frame.id, content: frame.content })),
    [
      { id: second.id, content: 'steer immediately' },
      { id: third.id, content: '[ECHO_PROMPT] follow-up after steer' },
    ],
  );
  assert.ok(frames.some((frame) => frame.kind === 'text' && frame.role === 'assistant' && frame.content === 'Steered:steer immediately'));
  assert.ok(frames.some((frame) => frame.kind === 'text' && frame.role === 'assistant' && frame.content === 'Echo:[ECHO_PROMPT] follow-up after steer'));
  assert.equal(frames.filter((frame) => frame.kind === 'complete').length, 1);
});

test('advertises elicitation form support and bridges ask_question elicitation/create onto AskUserQuestion', async () => {
  const logFile = nextLogFile();
  const { frames, writer } = collectFrames();

  const running = antigravityRuntime.run(
    '[ASK_QUESTION_ELICITATION]',
    {
      sessionId: 'app-question-session',
      cwd: projectDir,
      permissionMode: 'bypassPermissions',
      environment: { ...process.env, FAKE_AGY_LOG_FILE: logFile },
    },
    writer,
    makeContext(),
  );

  let pendingList = antigravityRuntime.permissions.listPending('app-question-session');
  for (let i = 0; i < 60 && pendingList.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    pendingList = antigravityRuntime.permissions.listPending('app-question-session');
  }

  assert.equal(pendingList.length, 1);
  assert.equal(pendingList[0].toolName, 'AskUserQuestion');
  assert.deepEqual(pendingList[0].context, { answerFormat: 'label-lists' });
  assert.deepEqual(pendingList[0].input, {
    questions: [
      {
        question: 'Pick a layout',
        options: [{ label: 'Compact' }, { label: 'Detailed' }],
        multiSelect: false,
        custom: true,
      },
      {
        question: 'Pick extras',
        options: [{ label: 'Quota' }, { label: 'Tokens' }],
        multiSelect: true,
        custom: true,
      },
    ],
  });

  antigravityRuntime.permissions.resolve(pendingList[0].requestId, {
    allow: true,
    updatedInput: {
      answers: [['Compact'], ['Quota', 'Custom note']],
    },
  });

  await running;

  const rpcCalls = await readRpcLog(logFile);
  const initCall = rpcCalls.find((entry) => entry.method === 'initialize');
  assert.deepEqual(initCall?.params?.clientCapabilities?.elicitation, { form: true });

  const finalText = frames.find((frame) => frame.kind === 'text' && frame.role === 'assistant')?.content ?? '';
  assert.equal(
    finalText,
    'elicited={"action":"accept","content":{"q1":"Compact","q2":["Quota"],"q2_other":"Custom note"}}',
  );

  const completedQuestionCard = frames
    .filter((frame) => frame.kind === 'tool_use' && frame.toolName === 'AskUserQuestion')
    .at(-1);
  assert.deepEqual(completedQuestionCard?.toolInput?.answers, {
    'Pick a layout': 'Compact',
    'Pick extras': 'Quota, Custom note',
  });
});
