/**
 * Stand-in `agy` CLI implementing `--version` and `agy acp` (newline-delimited
 * JSON-RPC 2.0 over stdio) for deterministic Antigravity runtime and model tests.
 */
import fs from 'node:fs';
import readline from 'node:readline';

type JsonRecord = Record<string, any>;

const versionText = process.env.FAKE_AGY_VERSION ?? 'Antigravity CLI 0.2.1';
const logFile = process.env.FAKE_AGY_LOG_FILE || '';

function appendLog(entry: JsonRecord): void {
  if (!logFile) {
    return;
  }
  fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`, 'utf8');
}

function writeMessage(payload: JsonRecord): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sendResult(id: string | number, result: JsonRecord): void {
  writeMessage({ jsonrpc: '2.0', id, result });
}

function sendNotification(method: string, params: JsonRecord): void {
  writeMessage({ jsonrpc: '2.0', method, params });
}

const command = process.argv[2];
if (command === '--version') {
  process.stdout.write(`${versionText}\n`);
  process.exit(0);
}

if (command !== 'acp') {
  process.stderr.write(`Unexpected fake agy arguments: ${process.argv.slice(2).join(' ')}\n`);
  process.exit(2);
}

let nextClientRequestId = 1;
const pendingClientResponses = new Map<number, {
  resolve: (result: JsonRecord) => void;
  reject: (error: Error) => void;
}>();
const activePromptCancels = new Map<string, () => void>();
const activeSteerWaiters = new Map<string, (steeredText: string) => void>();
const sessionModels = new Map<string, string>();
const sessionEfforts = new Map<string, string>();

const MODEL_EFFORTS: Record<string, { defaultEffort?: string; options: Array<{ value: string; name: string }> }> = {
  'gemini-4-neon': {
    defaultEffort: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra' },
    ],
  },
  'gemini-4-carbon': {
    defaultEffort: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  },
  'gemini-pro-orchestrator-neon': {
    options: [],
  },
};

function normalizeFixtureModel(rawModel: string): string {
  const stripped = rawModel.replace(/-(low|medium|high|xhigh)$/i, '');
  return MODEL_EFFORTS[stripped] ? stripped : rawModel;
}

function buildConfigOptions(modelId: string, effort?: string): JsonRecord[] {
  const effortSpec = MODEL_EFFORTS[modelId];
  const options: JsonRecord[] = [
    {
      id: 'model',
      category: 'model',
      currentValue: modelId,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      ],
    },
  ];
  if (effortSpec && effortSpec.options.length > 0) {
    options.push({
      id: 'thought_level',
      category: 'thought_level',
      currentValue: effort && effortSpec.options.some((entry) => entry.value === effort)
        ? effort
        : effortSpec.defaultEffort ?? effortSpec.options[0].value,
      options: effortSpec.options,
    });
  }
  return options;
}

function callClient(method: string, params: JsonRecord): Promise<JsonRecord> {
  const id = nextClientRequestId++;
  return new Promise((resolve, reject) => {
    pendingClientResponses.set(id, { resolve, reject });
    writeMessage({ jsonrpc: '2.0', id, method, params });
  });
}

function buildSessionPayload(sessionId: string): JsonRecord {
  const currentModel = sessionModels.get(sessionId) ?? 'gemini-4-neon';
  const currentEffort = sessionEfforts.get(sessionId) ?? 'high';
  return {
    sessionId,
    modes: {
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'accept-edits', name: 'Accept Edits' },
        { id: 'plan', name: 'Plan' },
        { id: 'yolo', name: 'YOLO' },
      ],
    },
    models: {
      currentModelId: `${currentModel}-${currentEffort}`,
      availableModels: [
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', description: 'Flagship model' },
        { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)', description: 'Flagship model' },
        { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)', description: 'Flagship model' },
        { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)', description: 'Flagship model' },
        { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)', description: 'Carbon model' },
        { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)', description: 'Carbon model' },
        { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)', description: 'Carbon model' },
        { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', description: 'Orchestrator model' },
      ],
    },
    configOptions: buildConfigOptions(currentModel, currentEffort),
  };
}

async function handlePrompt(id: string | number, params: JsonRecord): Promise<void> {
  const sessionId = String(params.sessionId || '');
  const promptBlocks = Array.isArray(params.prompt) ? params.prompt : [];
  const promptText = promptBlocks
    .filter((block: JsonRecord) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: JsonRecord) => block.text)
    .join('\n');

  const pendingSteer = activeSteerWaiters.get(sessionId);
  if (pendingSteer) {
    activeSteerWaiters.delete(sessionId);
    // Mirror real `agy acp`: resolve the superseded prompt immediately and
    // continue streaming under the newly received prompt request.
    pendingSteer(promptText);
    await new Promise((resolve) => setTimeout(resolve, 25));
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Steered:${promptText}` },
      },
    });
    sendResult(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('[WAIT_FOR_STEER]')) {
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Working on initial task...' },
      },
    });
    await new Promise<void>((resolve) => {
      activeSteerWaiters.set(sessionId, () => resolve());
      activePromptCancels.set(sessionId, () => {
        activeSteerWaiters.delete(sessionId);
        resolve();
      });
    });
    const cancelled = !activePromptCancels.has(sessionId);
    activePromptCancels.delete(sessionId);
    sendResult(id, { stopReason: cancelled ? 'cancelled' : 'end_turn' });
    return;
  }

  if (promptText.includes('[ECHO_PROMPT]')) {
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Echo:${promptText}` },
      },
    });
    sendResult(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('[WAIT_FOR_CANCEL]')) {
    if (promptText.includes('[WITH_PERMISSION]')) {
      void callClient('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: 'perm-wait-1',
          name: 'run_command',
          kind: 'execute',
          rawInput: { CommandLine: 'sleep 10' },
        },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
        ],
      }).catch(() => {});
    }

    await new Promise<void>((resolve) => {
      activePromptCancels.set(sessionId, resolve);
    });
    sendResult(id, { stopReason: 'cancelled' });
    return;
  }

  if (promptText.includes('[FS_ROUNDTRIP]')) {
    const readRes = await callClient('fs/read_text_file', { path: 'input.txt' });
    let writeStatus = 'ok';
    try {
      await callClient('fs/write_text_file', { path: 'output.txt', content: 'written-by-acp' });
    } catch (error) {
      writeStatus = error instanceof Error ? error.message : String(error);
    }
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `read=${String(readRes.content)};write=${writeStatus}` },
      },
    });
    sendResult(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('[ASK_QUESTION_ELICITATION]')) {
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-ask-1',
        name: 'ask_question',
        rawInput: {
          questions: [
            { question: 'Pick a layout', options: ['Compact', 'Detailed'], is_multi_select: false },
            { question: 'Pick extras', options: ['Quota', 'Tokens'], is_multi_select: true },
          ],
        },
        status: 'pending',
      },
    });

    const elicited = await callClient('elicitation/create', {
      sessionId,
      mode: 'form',
      message: 'The agent has 2 questions.',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: { type: 'string', title: 'Pick a layout', enum: ['Compact', 'Detailed'] },
          q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Pick a layout' },
          q2: { type: 'array', title: 'Pick extras', items: { type: 'string', enum: ['Quota', 'Tokens'] } },
          q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Pick extras' },
        },
      },
    });

    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-ask-1',
        status: 'completed',
        rawOutput: elicited,
      },
    });
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `elicited=${JSON.stringify(elicited)}` },
      },
    });
    sendResult(id, { stopReason: 'end_turn' });
    return;
  }

  if (promptText.includes('[ASK_PERMISSION]')) {
    const first = await callClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'perm-call-1',
        name: 'run_command',
        kind: 'execute',
        title: 'Run shell command 1',
        rawInput: { CommandLine: 'echo one' },
      },
      options: [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'allow_always', kind: 'allow_always', name: 'Always allow' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
      ],
    });
    const second = await callClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'perm-call-2',
        name: 'run_command',
        kind: 'execute',
        title: 'Run shell command 2',
        rawInput: { CommandLine: 'echo two' },
      },
      options: [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'allow_always', kind: 'allow_always', name: 'Always allow' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
      ],
    });
    const outcome1 = first.outcome?.optionId ?? first.outcome?.outcome ?? 'unknown';
    const outcome2 = second.outcome?.optionId ?? second.outcome?.outcome ?? 'unknown';
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `perm1=${String(outcome1)};perm2=${String(outcome2)}` },
      },
    });
    sendResult(id, { stopReason: 'end_turn' });
    return;
  }

  sendNotification('session/update', {
    sessionId,
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Analyzing ' } },
  });
  sendNotification('session/update', {
    sessionId,
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'request...' } },
  });
  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'plan',
      entries: [
        { content: 'Read workspace file', status: 'completed' },
        { content: 'Prepare final answer', status: 'in_progress' },
      ],
    },
  });
  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-read-1',
      name: 'read_file',
      kind: 'read',
      rawInput: { Path: 'README.md', StartLine: 1, EndLine: 20 },
      status: 'pending',
    },
  });
  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-read-1',
      status: 'completed',
      rawOutput: { output: 'README contents' },
    },
  });
  sendNotification('session/update', {
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\n' } },
  });
  sendNotification('session/update', {
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } },
  });
  sendNotification('session/update', {
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'from Antigravity!' } },
  });
  sendResult(id, { stopReason: 'end_turn' });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) {
    return;
  }
  let message: JsonRecord;
  try {
    message = JSON.parse(line) as JsonRecord;
  } catch {
    return;
  }

  if (message.id !== undefined && !message.method) {
    const pending = pendingClientResponses.get(Number(message.id));
    if (!pending) {
      return;
    }
    pendingClientResponses.delete(Number(message.id));
    if (message.error) {
      pending.reject(new Error(message.error.message || 'Client RPC error'));
    } else {
      pending.resolve((message.result as JsonRecord) || {});
    }
    return;
  }

  const method = String(message.method || '');
  const params = (message.params as JsonRecord) || {};
  appendLog({ method, params });

  if (method === 'session/cancel') {
    const cancel = activePromptCancels.get(String(params.sessionId || ''));
    if (cancel) {
      activePromptCancels.delete(String(params.sessionId || ''));
      cancel();
    }
    return;
  }

  const id = message.id as string | number;
  switch (method) {
    case 'initialize':
      sendResult(id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      });
      break;
    case 'session/new':
      sendResult(id, buildSessionPayload(process.env.FAKE_AGY_NEW_SESSION_ID || 'ag-session-new-1'));
      break;
    case 'session/load': {
      const targetId = String(params.sessionId || 'ag-loaded-1');
      sendNotification('session/update', {
        sessionId: targetId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'REPLAYED_HISTORY_SHOULD_BE_SUPPRESSED' },
        },
      });
      sendResult(id, buildSessionPayload(targetId));
      break;
    }
    case 'session/set_mode':
    case 'session/set_model':
      sendResult(id, {});
      break;
    case 'session/set_config_option': {
      const targetId = String(params.sessionId || '');
      const configId = String(params.configId || '');
      const value = String(params.value || '');
      if (configId === 'model') {
        const normalized = normalizeFixtureModel(value);
        sessionModels.set(targetId, normalized);
        const effortSpec = MODEL_EFFORTS[normalized];
        if (effortSpec?.defaultEffort) {
          sessionEfforts.set(targetId, effortSpec.defaultEffort);
        }
      } else if (configId === 'thought_level' || configId === 'effort') {
        sessionEfforts.set(targetId, value);
      }
      const currentModel = sessionModels.get(targetId) ?? 'gemini-4-neon';
      const currentEffort = sessionEfforts.get(targetId);
      sendResult(id, { configOptions: buildConfigOptions(currentModel, currentEffort) });
      break;
    }
    case 'session/prompt':
      void handlePrompt(id, params);
      break;
    default:
      writeMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method ${method}` } });
      break;
  }
});
