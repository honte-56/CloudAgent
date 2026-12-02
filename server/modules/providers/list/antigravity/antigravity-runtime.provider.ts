import { randomUUID } from 'node:crypto';

import {
  createNotificationEvent,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled,
} from '@/modules/notifications/index.js';
import { AntigravityAcpClient, type AntigravityAcpClientOptions } from '@/modules/providers/list/antigravity/antigravity-acp.client.js';
import {
  formatAntigravityToolOutput,
  mapAntigravityPlanTodos,
  normalizeAntigravityToolCall,
} from '@/modules/providers/list/antigravity/antigravity-items.provider.js';
import {
  buildClaudeUserContent,
  isImageAttachmentDescriptor,
  normalizeAttachmentDescriptors,
  type ChatAttachmentDescriptor,
} from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  NativeQueuedMessage,
  ProviderPermissionDecision,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/index.js';
import {
  appendFilesInputTag,
  createCompleteMessage,
  createNormalizedMessage,
  readObjectRecord,
  readOptionalString,
} from '@/shared/index.js';

const PROVIDER = 'antigravity';
const MCP_ELICITATION_TOOL_NAME = 'McpElicitation';
const MAX_REMEMBERED_APPROVAL_SESSIONS = 500;
const ABORT_SETTLE_GRACE_MS = 3_000;

const readTimeoutFromEnv = (name: string, fallback: number): number => {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const TOOL_APPROVAL_TIMEOUT_MS = readTimeoutFromEnv('ANTIGRAVITY_TOOL_APPROVAL_TIMEOUT_MS', 55_000);

type AcpClientLike = Pick<AntigravityAcpClient, 'capabilities' | 'initialize' | 'call' | 'notify' | 'close'>;

type ActiveAntigravityTurn = {
  key: string;
  client: AcpClientLike | null;
  acpSessionId: string | null;
  aborted: boolean;
  closing: boolean;
  abortFinished: Promise<void> | null;
  promptSettled: Promise<void>;
  activePromptCount: number;
  queuedInputs: NativeQueuedMessage[];
  queueReceipts: Map<string, NativeQueuedMessage>;
  sendPrompt: (
    content: string,
    attachments: ChatAttachmentDescriptor[],
    options?: { echoId?: string },
  ) => Promise<void>;
  cancel: (reason: Error) => void;
};

type PendingAntigravityPrompt = {
  requestId: string;
  sessionId: string | null;
  toolName: string;
  input: unknown;
  context: AnyRecord;
  receivedAt: Date;
  timer?: ReturnType<typeof setTimeout>;
  answer: (decision: ProviderPermissionDecision) => void;
  settle: (reason?: string) => void;
};

type TrackedToolCallState = {
  id: string;
  name?: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  locations?: unknown;
  status?: string;
  userAnswers?: Record<string, string>;
};

type ParsedElicitationChoice = {
  value: string;
  label: string;
};

type ParsedQuestionField = {
  key: string;
  otherKey?: string;
  question: string;
  multiSelect: boolean;
  custom: boolean;
  choices: ParsedElicitationChoice[];
};

function readElicitationChoices(schema: AnyRecord): ParsedElicitationChoice[] | null {
  if (Array.isArray(schema.enum)) {
    const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
    return schema.enum.map((value, index) => ({
      value: String(value),
      label: String(names[index] ?? value),
    }));
  }
  const alternatives = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : null;
  if (alternatives && alternatives.length > 0) {
    const mapped: ParsedElicitationChoice[] = [];
    for (const rawEntry of alternatives) {
      const entry = readObjectRecord(rawEntry);
      if (!entry || !('const' in entry)) {
        return null;
      }
      mapped.push({
        value: String(entry.const),
        label: String(entry.title ?? entry.const),
      });
    }
    return mapped;
  }
  return null;
}

/**
 * Detects `agy acp`'s `ask_question` form schema (`q1` / `q1_other`, `q2` / `q2_other`, ...)
 * so CloudCLI can render the native `AskUserQuestionPanel` selector instead of a raw schema form.
 */
function parseQuestionElicitationFields(params: AnyRecord): ParsedQuestionField[] | null {
  const mode = readOptionalString(params.mode) ?? 'form';
  if (mode !== 'form') {
    return null;
  }
  const requestedSchema = readObjectRecord(params.requestedSchema);
  const properties = readObjectRecord(requestedSchema?.properties);
  if (!properties) {
    return null;
  }
  const keys = Object.keys(properties);
  if (keys.length === 0 || !keys.every((key) => /^q\d+(_other)?$/.test(key))) {
    return null;
  }

  const fields: ParsedQuestionField[] = [];
  for (const key of keys) {
    if (!/^q\d+$/.test(key)) {
      continue;
    }
    const propSchema = readObjectRecord(properties[key]);
    if (!propSchema) {
      return null;
    }
    const multiSelect = readOptionalString(propSchema.type) === 'array';
    const choiceSource = multiSelect ? readObjectRecord(propSchema.items) : propSchema;
    const choices = choiceSource ? readElicitationChoices(choiceSource) : null;
    if (!choices || choices.length === 0) {
      return null;
    }
    const otherKey = `${key}_other`;
    const hasOther = Object.prototype.hasOwnProperty.call(properties, otherKey);
    fields.push({
      key,
      ...(hasOther ? { otherKey } : {}),
      question: readOptionalString(propSchema.title) ?? readOptionalString(propSchema.description) ?? key,
      multiSelect,
      custom: hasOther,
      choices,
    });
  }

  return fields.length > 0 ? fields : null;
}

function buildQuestionElicitationReply(
  decision: ProviderPermissionDecision,
  fields: ParsedQuestionField[],
): { result: AnyRecord; transcriptAnswers: Record<string, string> | null } {
  if (!decision.allow) {
    return { result: { action: 'decline' }, transcriptAnswers: null };
  }

  const updated = readObjectRecord(decision.updatedInput);
  const rawAnswers = updated?.answers;
  const content: Record<string, string | string[]> = {};
  const transcriptAnswers: Record<string, string> = {};

  fields.forEach((field, index) => {
    let pickedLabels: string[] = [];
    if (Array.isArray(rawAnswers)) {
      const entry = rawAnswers[index];
      if (Array.isArray(entry)) {
        pickedLabels = entry.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
      } else if (typeof entry === 'string' && entry.trim()) {
        pickedLabels = [entry.trim()];
      }
    } else if (rawAnswers && typeof rawAnswers === 'object') {
      const raw = (rawAnswers as AnyRecord)[field.question];
      if (typeof raw === 'string' && raw.trim()) {
        pickedLabels = field.choices.some((choice) => choice.label === raw)
          ? [raw]
          : raw.split(', ').map((part) => part.trim()).filter(Boolean);
      }
    }

    const optionValues: string[] = [];
    const otherValues: string[] = [];
    for (const picked of pickedLabels) {
      const matched = field.choices.find((choice) => choice.label === picked || choice.value === picked);
      if (matched) {
        optionValues.push(matched.value);
      } else {
        otherValues.push(picked);
      }
    }

    if (field.multiSelect) {
      content[field.key] = optionValues;
    } else if (optionValues.length > 0) {
      content[field.key] = optionValues[0];
    }

    if (field.otherKey && otherValues.length > 0) {
      content[field.otherKey] = otherValues.join(', ');
    }

    if (pickedLabels.length > 0) {
      transcriptAnswers[field.question] = pickedLabels.join(', ');
    }
  });

  return {
    result: { action: 'accept', content },
    transcriptAnswers: Object.keys(transcriptAnswers).length > 0 ? transcriptAnswers : null,
  };
}

function toGenericElicitationResult(decision: ProviderPermissionDecision, mode: string): AnyRecord {
  if (!decision.allow) {
    return { action: 'decline' };
  }
  if (mode === 'url') {
    return { action: 'accept' };
  }
  const updated = readObjectRecord(decision.updatedInput);
  const rawContent = readObjectRecord(updated?.content);
  const fields: Record<string, string | number | boolean | string[]> = {};
  if (rawContent) {
    for (const [key, value] of Object.entries(rawContent)) {
      const isPrimitive = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
      const isStringList = Array.isArray(value) && value.every((item) => typeof item === 'string');
      if (isPrimitive || isStringList) {
        fields[key] = value as string | number | boolean | string[];
      }
    }
  }
  return { action: 'accept', content: fields };
}

const notificationEvent = createNotificationEvent as (event: AnyRecord) => unknown;
const reportRunStopped = notifyRunStopped as (input: AnyRecord) => void;
const reportRunFailed = notifyRunFailed as (input: AnyRecord) => void;

function stripAntigravityPrefix(model: string, availableModels: AnyRecord[]): string {
  if (!model.startsWith('antigravity/')) {
    return model;
  }
  const hasPrefixed = availableModels.some((entry) => readOptionalString(entry.modelId) === model);
  return hasPrefixed ? model : model.slice('antigravity/'.length);
}

function resolveMatchingModeId(permissionMode: string, availableModes: unknown): string | undefined {
  if (!Array.isArray(availableModes)) {
    return undefined;
  }
  const candidatesByMode: Record<string, string[]> = {
    plan: ['plan', 'architect'],
    acceptEdits: ['accept-edits', 'acceptedits', 'auto_edit', 'auto-edit', 'code'],
    bypassPermissions: ['yolo', 'bypass', 'bypasspermissions', 'bypass_permissions', 'auto'],
    default: ['default', 'ask'],
  };
  const targets = candidatesByMode[permissionMode] ?? ['default'];
  for (const rawMode of availableModes) {
    const mode = readObjectRecord(rawMode);
    const id = readOptionalString(mode?.id);
    const name = readOptionalString(mode?.name);
    if (!id) {
      continue;
    }
    const lowerId = id.toLowerCase();
    const lowerName = name?.toLowerCase() ?? '';
    if (targets.includes(lowerId) || targets.includes(lowerName)) {
      return id;
    }
  }
  return undefined;
}

function isRpcMethodUnsupported(error: unknown): boolean {
  const rpcCode = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  return rpcCode === -32601 || /method not found|unsupported/i.test(message);
}

function pickPermissionOptionId(options: unknown, preferredKinds: string[]): string | undefined {
  if (!Array.isArray(options)) {
    return undefined;
  }
  for (const kind of preferredKinds) {
    for (const rawOption of options) {
      const option = readObjectRecord(rawOption);
      if (readOptionalString(option?.kind) === kind && readOptionalString(option?.optionId)) {
        return readOptionalString(option?.optionId);
      }
    }
  }
  return undefined;
}

function readPermissionApprovalKey(params: AnyRecord): string {
  const toolCall = readObjectRecord(params.toolCall);
  const kind = readOptionalString(toolCall?.kind)?.toLowerCase() || '';
  const name = readOptionalString(toolCall?.name)?.toLowerCase() || '';
  return `${kind}:${name}`;
}

function readAutoApprovalKind(permissionMode: string, params: AnyRecord): string[] | null {
  const toolCall = readObjectRecord(params.toolCall);
  const kind = readOptionalString(toolCall?.kind)?.toLowerCase() || '';
  if (permissionMode === 'bypassPermissions') {
    return ['allow_always', 'allow_once'];
  }
  if (permissionMode === 'acceptEdits' && ['read', 'edit', 'search', 'think'].includes(kind)) {
    return ['allow_once', 'allow_always'];
  }
  if (permissionMode === 'plan' && ['read', 'search', 'think'].includes(kind)) {
    return ['allow_once', 'allow_always'];
  }
  return null;
}

async function buildAcpPromptPayload(
  rawText: string,
  images: unknown,
  files: unknown,
  workingDir: string,
): Promise<AnyRecord[]> {
  const promptWithFiles = appendFilesInputTag(rawText, files);
  const imageBlocks = await buildClaudeUserContent('', images, workingDir);
  const promptPayload: AnyRecord[] = [];
  if (promptWithFiles || imageBlocks.length === 0) {
    promptPayload.push({ type: 'text', text: promptWithFiles });
  }
  for (const block of imageBlocks) {
    if (block.type === 'image') {
      promptPayload.push({
        type: 'image',
        data: block.source.data,
        mimeType: block.source.media_type,
      });
    }
  }
  return promptPayload;
}

function isEffortConfigOption(opt: AnyRecord): boolean {
  const category = readOptionalString(opt.category)?.toLowerCase() ?? '';
  const id = readOptionalString(opt.id)?.toLowerCase() ?? '';
  return category === 'thought_level' || category === 'reasoning_effort' || /effort|thinking/.test(id);
}

function effortOptionSupportsValue(effortOption: AnyRecord, value: string): boolean {
  if (!Array.isArray(effortOption.options) || effortOption.options.length === 0) {
    return true;
  }
  return effortOption.options.some((rawChoice) => {
    const choice = readObjectRecord(rawChoice);
    return readOptionalString(choice?.value) === value;
  });
}

/**
 * Creates an isolated Antigravity ACP runtime instance.
 *
 * Used by `antigravity.provider.ts` for production runs and by unit/integration
 * tests to inject a deterministic fake `agy acp` client.
 */
export function createAntigravityRuntime(
  makeClient: (options: AntigravityAcpClientOptions) => AcpClientLike = (options) => new AntigravityAcpClient(options),
) {
  const activeTurns = new Map<string, ActiveAntigravityTurn>();
  const pendingPrompts = new Map<string, PendingAntigravityPrompt>();
  const rememberedApprovals = new Map<string, Set<string>>();

  const findActiveTurn = (sessionId: string): ActiveAntigravityTurn | undefined => {
    const direct = activeTurns.get(sessionId);
    if (direct) {
      return direct;
    }
    for (const candidate of activeTurns.values()) {
      if (candidate.acpSessionId === sessionId) {
        return candidate;
      }
    }
    return undefined;
  };

  const rememberApproval = (chatKey: string, approvalKey: string): void => {
    const existing = rememberedApprovals.get(chatKey) ?? new Set<string>();
    existing.add(approvalKey);
    rememberedApprovals.delete(chatKey);
    rememberedApprovals.set(chatKey, existing);
    while (rememberedApprovals.size > MAX_REMEMBERED_APPROVAL_SESSIONS) {
      const oldestKey = rememberedApprovals.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      rememberedApprovals.delete(oldestKey);
    }
  };

  async function runTurn(
    command: string,
    options: AnyRecord = {},
    writer: ProviderRuntimeWriter,
    context: ProviderRuntimeContext,
  ): Promise<void> {
    const appSessionId = typeof options.sessionId === 'string' && options.sessionId ? options.sessionId : null;
    const turnKey = appSessionId ?? `antigravity-${randomUUID()}`;
    const workingDir: string = options.cwd || options.projectPath || process.cwd();
    const userId = writer?.userId ?? null;
    const permissionMode = typeof options.permissionMode === 'string' && options.permissionMode
      ? options.permissionMode
      : options.skipPermissions
        ? 'bypassPermissions'
        : 'default';

    let settlePrompt!: () => void;
    let failPrompt!: (error: Error) => void;
    let settleTurnWork!: () => void;
    const promptRace = new Promise<void>((resolve, reject) => {
      settlePrompt = resolve;
      failPrompt = reject;
    });
    const promptSettled = new Promise<void>((resolve) => {
      settleTurnWork = resolve;
    });
    void promptRace.catch(() => {});

    const turn: ActiveAntigravityTurn = {
      key: turnKey,
      client: null,
      acpSessionId: null,
      aborted: false,
      closing: false,
      abortFinished: null,
      promptSettled,
      activePromptCount: 0,
      queuedInputs: [],
      queueReceipts: new Map(),
      sendPrompt: async () => {
        throw new Error('Antigravity session is still starting; try again in a moment.');
      },
      cancel: (reason) => failPrompt(reason),
    };
    activeTurns.set(turnKey, turn);

    const turnSessionId = () => appSessionId ?? turn.acpSessionId ?? turn.key;
    const send = (message: unknown) => {
      writer.send(writer.isWebSocketWriter ? message : JSON.stringify(message));
    };
    const notify = (event: AnyRecord) => notifyUserIfEnabled({ userId, event: notificationEvent(event) });
    const turnPromptIds = new Set<string>();

    const turnNonce = randomUUID().slice(0, 8);
    let activeModel = typeof options.model === 'string' && options.model ? options.model : undefined;
    let replayingLoad = false;
    let textBlockIndex = 0;
    let thoughtBlockIndex = 0;
    let currentText = '';
    let currentThought = '';
    let planCounter = 0;
    let pendingQuestionAnswers: Record<string, string> | null = null;
    const toolCalls = new Map<string, TrackedToolCallState>();

    const flushTextBlock = () => {
      const normalizedText = currentText.replace(/^\n+/, '');
      if (!normalizedText.trim()) {
        currentText = '';
        return;
      }
      const messageKey = `antigravity:live:${turnNonce}:text:${textBlockIndex}`;
      send(createNormalizedMessage({
        id: messageKey,
        messageKey,
        sessionId: turnSessionId(),
        provider: PROVIDER,
        kind: 'text',
        role: 'assistant',
        content: normalizedText,
        ...(activeModel ? { model: activeModel } : {}),
      }));
      currentText = '';
      textBlockIndex += 1;
    };

    const closeThoughtBlock = () => {
      if (!currentThought) {
        return;
      }
      currentThought = '';
      thoughtBlockIndex += 1;
    };

    const handleSessionUpdate = (params: AnyRecord) => {
      if (replayingLoad || turn.aborted) {
        return;
      }
      const update = readObjectRecord(params.update);
      if (!update) {
        return;
      }
      const sessionUpdate = readOptionalString(update.sessionUpdate);
      const sessionId = turnSessionId();

      if (sessionUpdate === 'agent_thought_chunk') {
        flushTextBlock();
        const content = readObjectRecord(update.content);
        const chunk = typeof content?.text === 'string' ? content.text : '';
        if (!chunk) {
          return;
        }
        currentThought += chunk;
        const messageKey = `antigravity:live:${turnNonce}:thought:${thoughtBlockIndex}`;
        send(createNormalizedMessage({
          id: messageKey,
          messageKey,
          sessionId,
          provider: PROVIDER,
          kind: 'thinking',
          content: currentThought,
          streamSnapshot: true,
        }));
        return;
      }

      if (sessionUpdate === 'agent_message_chunk') {
        closeThoughtBlock();
        const content = readObjectRecord(update.content);
        const chunk = typeof content?.text === 'string' ? content.text : '';
        if (!chunk) {
          return;
        }
        currentText += chunk;
        const normalizedText = currentText.replace(/^\n+/, '');
        if (!normalizedText) {
          return;
        }
        const messageKey = `antigravity:live:${turnNonce}:text:${textBlockIndex}`;
        send(createNormalizedMessage({
          id: messageKey,
          messageKey,
          sessionId,
          provider: PROVIDER,
          kind: 'stream_delta',
          role: 'assistant',
          content: normalizedText,
          streamSnapshot: true,
          ...(activeModel ? { model: activeModel } : {}),
        }));
        return;
      }

      if (sessionUpdate === 'plan') {
        flushTextBlock();
        closeThoughtBlock();
        const todos = mapAntigravityPlanTodos(update.entries);
        if (todos.length === 0) {
          return;
        }
        const serializedTodos = JSON.stringify(todos);
        const alreadyTrackedByToolCall = Array.from(toolCalls.values()).some((entry) => {
          if (readOptionalString(entry.name)?.toLowerCase() !== 'update_steps') {
            return false;
          }
          const normalized = normalizeAntigravityToolCall(entry);
          return JSON.stringify(normalized.toolInput.todos ?? []) === serializedTodos;
        });
        if (alreadyTrackedByToolCall) {
          return;
        }
        planCounter += 1;
        const planId = `antigravity:live:${turnNonce}:plan:${planCounter}`;
        send(createNormalizedMessage({
          id: planId,
          messageKey: planId,
          sessionId,
          provider: PROVIDER,
          kind: 'tool_use',
          toolName: 'TodoWrite',
          toolInput: { todos },
          toolId: planId,
          status: 'completed',
        }));
        send(createNormalizedMessage({
          id: `${planId}:result`,
          sessionId,
          provider: PROVIDER,
          kind: 'tool_result',
          toolId: planId,
          content: '',
          isError: false,
        }));
        return;
      }

      if (sessionUpdate === 'tool_call' || sessionUpdate === 'tool_call_update') {
        flushTextBlock();
        closeThoughtBlock();
        const toolCallId = readOptionalString(update.toolCallId) ?? `call_${randomUUID()}`;
        const previous = toolCalls.get(toolCallId) ?? { id: toolCallId };
        const next: TrackedToolCallState = {
          id: toolCallId,
          name: readOptionalString(update.name) ?? previous.name,
          title: readOptionalString(update.title) ?? previous.title,
          kind: readOptionalString(update.kind) ?? previous.kind,
          rawInput: update.rawInput !== undefined ? update.rawInput : previous.rawInput,
          rawOutput: update.rawOutput !== undefined ? update.rawOutput : previous.rawOutput,
          content: update.content !== undefined ? update.content : previous.content,
          locations: update.locations !== undefined ? update.locations : previous.locations,
          status: readOptionalString(update.status) ?? previous.status ?? 'pending',
          userAnswers: previous.userAnswers,
        };

        const canonical = normalizeAntigravityToolCall(next);
        if (canonical.toolName === 'AskUserQuestion' && !next.userAnswers && pendingQuestionAnswers) {
          next.userAnswers = pendingQuestionAnswers;
          pendingQuestionAnswers = null;
        }
        toolCalls.set(toolCallId, next);

        const effectiveToolInput =
          canonical.toolName === 'AskUserQuestion' && next.userAnswers && !canonical.toolInput.answers
            ? { ...canonical.toolInput, answers: next.userAnswers }
            : canonical.toolInput;
        const terminal = next.status === 'completed' || next.status === 'failed';
        send(createNormalizedMessage({
          id: toolCallId,
          messageKey: toolCallId,
          sessionId,
          provider: PROVIDER,
          kind: 'tool_use',
          toolName: canonical.toolName,
          toolInput: effectiveToolInput,
          toolId: toolCallId,
          status: terminal ? next.status : 'in_progress',
        }));

        if (terminal) {
          const isError = next.status === 'failed';
          send(createNormalizedMessage({
            id: `${toolCallId}:result`,
            sessionId,
            provider: PROVIDER,
            kind: 'tool_result',
            toolId: toolCallId,
            content: formatAntigravityToolOutput(next.rawOutput, next.content),
            isError,
          }));
        }
      }
    };

    const handlePermissionRequest = (params: AnyRecord, reply: (result: AnyRecord) => void) => {
      if (turn.aborted) {
        reply({ outcome: { outcome: 'cancelled' } });
        return;
      }

      const approvalKey = readPermissionApprovalKey(params);
      const chatApprovalsKey = appSessionId ?? turn.acpSessionId ?? turn.key;
      const autoKinds = readAutoApprovalKind(permissionMode, params)
        ?? (rememberedApprovals.get(chatApprovalsKey)?.has(approvalKey) ? ['allow_once', 'allow_always'] : null);
      if (autoKinds) {
        const optionId = pickPermissionOptionId(params.options, autoKinds);
        if (optionId) {
          reply({ outcome: { outcome: 'selected', optionId } });
          return;
        }
      }

      const requestId = randomUUID();
      const toolCall = readObjectRecord(params.toolCall) ?? {};
      const normalized = normalizeAntigravityToolCall({
        name: toolCall.name,
        title: toolCall.title,
        kind: toolCall.kind,
        rawInput: toolCall.rawInput,
        content: toolCall.content,
        locations: toolCall.locations,
      });

      let rpcReplied = false;
      const sendRpcReply = (payload: AnyRecord) => {
        if (rpcReplied) {
          return;
        }
        rpcReplied = true;
        reply(payload);
      };

      const pending: PendingAntigravityPrompt = {
        requestId,
        sessionId: appSessionId ?? turn.acpSessionId,
        toolName: normalized.toolName,
        input: normalized.toolInput,
        context: {
          toolCallId: readOptionalString(toolCall.toolCallId),
          title: readOptionalString(toolCall.title),
          kind: readOptionalString(toolCall.kind),
        },
        receivedAt: new Date(),
        answer: (decision) => {
          if (pendingPrompts.get(requestId) !== pending) {
            return;
          }
          pending.settle();
          if (!decision.allow) {
            const rejectOptionId = pickPermissionOptionId(params.options, ['reject_once', 'reject_always']);
            sendRpcReply(rejectOptionId
              ? { outcome: { outcome: 'selected', optionId: rejectOptionId } }
              : { outcome: { outcome: 'cancelled' } });
            return;
          }

          if (decision.rememberEntry) {
            rememberApproval(chatApprovalsKey, approvalKey);
          }
          const allowOptionId = pickPermissionOptionId(
            params.options,
            decision.rememberEntry ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always'],
          );
          sendRpcReply(allowOptionId
            ? { outcome: { outcome: 'selected', optionId: allowOptionId } }
            : { outcome: { outcome: 'cancelled' } });
        },
        settle: (reason) => {
          if (pendingPrompts.get(requestId) !== pending) {
            return;
          }
          if (pending.timer) {
            clearTimeout(pending.timer);
          }
          pendingPrompts.delete(requestId);
          turnPromptIds.delete(requestId);
          if (reason) {
            sendRpcReply({ outcome: { outcome: 'cancelled' } });
          }
          send(createNormalizedMessage({
            kind: reason ? 'permission_cancelled' : 'permission_resolved',
            requestId,
            ...(reason ? { reason } : {}),
            sessionId: turnSessionId(),
            provider: PROVIDER,
          }));
        },
      };

      pendingPrompts.set(requestId, pending);
      turnPromptIds.add(requestId);
      if (TOOL_APPROVAL_TIMEOUT_MS > 0) {
        pending.timer = setTimeout(() => {
          pending.settle('timeout');
        }, TOOL_APPROVAL_TIMEOUT_MS);
      }

      send(createNormalizedMessage({
        kind: 'permission_request',
        requestId,
        toolName: pending.toolName,
        input: pending.input,
        context: pending.context,
        sessionId: turnSessionId(),
        provider: PROVIDER,
      }));

      notify({
        provider: PROVIDER,
        sessionId: turnSessionId(),
        kind: 'action_required',
        code: 'permission.required',
        meta: { toolName: pending.toolName, sessionName: options.sessionSummary },
        severity: 'warning',
        requiresUserAction: true,
        dedupeKey: `antigravity:permission:${turnSessionId()}:${requestId}`,
      });
    };

    const handleElicitationRequest = (params: AnyRecord, reply: (result: AnyRecord) => void) => {
      if (turn.aborted) {
        reply({ action: 'cancel' });
        return;
      }
      if (options.unattended) {
        reply({ action: 'decline' });
        return;
      }

      const requestId = randomUUID();
      const mode = readOptionalString(params.mode) ?? 'form';
      const questionFields = parseQuestionElicitationFields(params);
      const isQuestionPrompt = questionFields !== null;
      const toolName = isQuestionPrompt ? 'AskUserQuestion' : MCP_ELICITATION_TOOL_NAME;
      const promptInput = isQuestionPrompt
        ? {
            questions: questionFields.map((field) => ({
              question: field.question,
              options: field.choices.map((choice) => ({ label: choice.label })),
              multiSelect: field.multiSelect,
              custom: field.custom,
            })),
          }
        : {
            serverName: readOptionalString(params.serverName) ?? 'Antigravity',
            message: readOptionalString(params.message) ?? '',
            mode,
            requestedSchema: readObjectRecord(params.requestedSchema) ?? undefined,
            url: readOptionalString(params.url),
            elicitationId: readOptionalString(params.elicitationId),
            title: readOptionalString(params.title),
            displayName: readOptionalString(params.displayName),
            description: readOptionalString(params.description),
          };
      const promptContext: AnyRecord = isQuestionPrompt ? { answerFormat: 'label-lists' } : {};

      let rpcReplied = false;
      const sendRpcReply = (payload: AnyRecord) => {
        if (rpcReplied) {
          return;
        }
        rpcReplied = true;
        reply(payload);
      };

      const applyTranscriptQuestionAnswers = (transcriptAnswers: Record<string, string>) => {
        const sessionId = turnSessionId();
        const matchingCall = Array.from(toolCalls.values())
          .reverse()
          .find((entry) => {
            if (entry.status === 'completed' || entry.status === 'failed') {
              return false;
            }
            return normalizeAntigravityToolCall(entry).toolName === 'AskUserQuestion';
          });
        if (!matchingCall) {
          pendingQuestionAnswers = transcriptAnswers;
          return;
        }
        matchingCall.userAnswers = transcriptAnswers;
        const canonical = normalizeAntigravityToolCall(matchingCall);
        send(createNormalizedMessage({
          id: matchingCall.id,
          messageKey: matchingCall.id,
          sessionId,
          provider: PROVIDER,
          kind: 'tool_use',
          toolName: canonical.toolName,
          toolInput: { ...canonical.toolInput, answers: transcriptAnswers },
          toolId: matchingCall.id,
          status: 'in_progress',
        }));
      };

      const pending: PendingAntigravityPrompt = {
        requestId,
        sessionId: appSessionId ?? turn.acpSessionId,
        toolName,
        input: promptInput,
        context: promptContext,
        receivedAt: new Date(),
        answer: (decision) => {
          if (pendingPrompts.get(requestId) !== pending) {
            return;
          }
          pending.settle();
          if (questionFields) {
            const { result, transcriptAnswers } = buildQuestionElicitationReply(decision, questionFields);
            if (transcriptAnswers) {
              applyTranscriptQuestionAnswers(transcriptAnswers);
            }
            sendRpcReply(result);
            return;
          }
          sendRpcReply(toGenericElicitationResult(decision, mode));
        },
        settle: (reason) => {
          if (pendingPrompts.get(requestId) !== pending) {
            return;
          }
          if (pending.timer) {
            clearTimeout(pending.timer);
          }
          pendingPrompts.delete(requestId);
          turnPromptIds.delete(requestId);
          if (reason) {
            sendRpcReply({ action: 'cancel' });
          }
          send(createNormalizedMessage({
            kind: reason ? 'permission_cancelled' : 'permission_resolved',
            requestId,
            ...(reason ? { reason } : {}),
            sessionId: turnSessionId(),
            provider: PROVIDER,
          }));
        },
      };

      pendingPrompts.set(requestId, pending);
      turnPromptIds.add(requestId);

      send(createNormalizedMessage({
        kind: 'permission_request',
        requestId,
        toolName: pending.toolName,
        input: pending.input,
        context: pending.context,
        sessionId: turnSessionId(),
        provider: PROVIDER,
      }));

      notify({
        provider: PROVIDER,
        sessionId: turnSessionId(),
        kind: 'action_required',
        code: isQuestionPrompt ? 'permission.required' : 'agent.notification',
        meta: isQuestionPrompt
          ? { toolName: pending.toolName, sessionName: options.sessionSummary }
          : { message: readOptionalString(params.message) ?? 'Antigravity requires your input.', sessionName: options.sessionSummary },
        severity: 'warning',
        requiresUserAction: true,
        dedupeKey: `antigravity:elicitation:${turnSessionId()}:${requestId}`,
      });
    };

    let stopReason = 'end_turn';
    let turnError: Error | null = null;

    try {
      const hasAttachments =
        normalizeAttachmentDescriptors(options.images).length > 0
        || normalizeAttachmentDescriptors(options.files).length > 0;
      const rawPromptText = typeof command === 'string' ? command.trim() : '';
      if (!rawPromptText && !hasAttachments) {
        throw new Error('Antigravity needs a message to run.');
      }

      const providerSessionId = context.resolveProviderSessionId(options.sessionId);
      const resolvedModel = await context.resolveResumeModel(options.sessionId, options.model);

      const client = makeClient({
        cwd: workingDir,
        environment: (options.environment as NodeJS.ProcessEnv | undefined) ?? process.env,
        isPlanMode: () => permissionMode === 'plan',
        onNotification: (method, params) => {
          if (method === 'session/update') {
            handleSessionUpdate(params);
          }
        },
        onFailure: (error) => {
          failPrompt(error);
        },
        onRequest: (method, params, reply) => {
          if (method === 'session/request_permission') {
            handlePermissionRequest(params, reply);
            return true;
          }
          if (method === 'elicitation/create') {
            handleElicitationRequest(params, reply);
            return true;
          }
          return false;
        },
      });
      turn.client = client;

      await client.initialize();
      if (turn.aborted) {
        throw new Error('aborted');
      }

      let sessionResult: AnyRecord | null = null;
      const canLoadSession = client.capabilities?.loadSession !== false;
      if (providerSessionId && canLoadSession) {
        replayingLoad = true;
        try {
          sessionResult = await client.call('session/load', {
            sessionId: providerSessionId,
            cwd: workingDir,
            mcpServers: [],
          });
          turn.acpSessionId = providerSessionId;
        } catch {
          sessionResult = null;
        } finally {
          replayingLoad = false;
        }
      }

      if (!sessionResult) {
        sessionResult = await client.call('session/new', {
          cwd: workingDir,
          mcpServers: [],
        });
        const newSessionId = readOptionalString(sessionResult.sessionId);
        if (!newSessionId) {
          throw new Error('Antigravity ACP returned no sessionId.');
        }
        turn.acpSessionId = newSessionId;
        if (!appSessionId && turn.key !== newSessionId) {
          if (activeTurns.get(turn.key) === turn) {
            activeTurns.delete(turn.key);
          }
          turn.key = newSessionId;
          activeTurns.set(turn.key, turn);
        }
        writer.setSessionId?.(newSessionId);
        send(createNormalizedMessage({
          kind: 'session_created',
          provider: PROVIDER,
          sessionId: newSessionId,
          newSessionId,
        }));
      }

      const acpSessionId = turn.acpSessionId!;
      const modes = readObjectRecord(sessionResult.modes);
      const targetModeId = resolveMatchingModeId(permissionMode, modes?.availableModes);
      if (targetModeId && readOptionalString(modes?.currentModeId) !== targetModeId) {
        try {
          await client.call('session/set_mode', {
            sessionId: acpSessionId,
            modeId: targetModeId,
          });
        } catch (error) {
          if (!isRpcMethodUnsupported(error)) {
            throw error;
          }
        }
      }

      const modelsInfo = readObjectRecord(sessionResult.models);
      const availableModels = Array.isArray(modelsInfo?.availableModels)
        ? (modelsInfo.availableModels as AnyRecord[])
        : [];
      let currentConfigOptions = Array.isArray(sessionResult.configOptions)
        ? (sessionResult.configOptions as AnyRecord[])
        : [];
      const initialModelConfigOption = currentConfigOptions.find((opt) =>
        readOptionalString(opt.category) === 'model' || readOptionalString(opt.id) === 'model');
      if (resolvedModel) {
        const acpModelId = stripAntigravityPrefix(resolvedModel, availableModels);
        activeModel = acpModelId;
        try {
          if (initialModelConfigOption && readOptionalString(initialModelConfigOption.id)) {
            const setModelResult = await client.call('session/set_config_option', {
              sessionId: acpSessionId,
              configId: readOptionalString(initialModelConfigOption.id),
              value: acpModelId,
            });
            if (Array.isArray(setModelResult?.configOptions)) {
              currentConfigOptions = setModelResult.configOptions as AnyRecord[];
              const updatedModelConfig = currentConfigOptions.find((opt) =>
                readOptionalString(opt.category) === 'model' || readOptionalString(opt.id) === 'model');
              activeModel = readOptionalString(updatedModelConfig?.currentValue) ?? activeModel;
            }
          } else {
            await client.call('session/set_model', {
              sessionId: acpSessionId,
              modelId: acpModelId,
            });
          }
        } catch (error) {
          if (!isRpcMethodUnsupported(error)) {
            throw error;
          }
        }
      } else {
        activeModel = readOptionalString(initialModelConfigOption?.currentValue)
          ?? readOptionalString(modelsInfo?.currentModelId)
          ?? activeModel;
      }

      if (typeof options.effort === 'string' && options.effort && options.effort !== 'default') {
        const effortOption = currentConfigOptions.find(isEffortConfigOption);
        if (
          effortOption
          && readOptionalString(effortOption.id)
          && effortOptionSupportsValue(effortOption, options.effort)
        ) {
          try {
            await client.call('session/set_config_option', {
              sessionId: acpSessionId,
              configId: readOptionalString(effortOption.id),
              value: options.effort,
            });
          } catch (error) {
            if (!isRpcMethodUnsupported(error)) {
              throw error;
            }
          }
        }
      }

      if (turn.aborted) {
        throw new Error('aborted');
      }

      const checkDrainOrFinish = () => {
        if (turn.activePromptCount > 0) {
          return;
        }
        if (turn.aborted || turn.closing) {
          settlePrompt();
          return;
        }
        const nextQueued = turn.queuedInputs.shift();
        if (nextQueued) {
          turn.queueReceipts.delete(nextQueued.id);
          void dispatchPrompt(nextQueued.content, nextQueued.attachments, { echoId: nextQueued.id })
            .catch((error) => {
              failPrompt(error instanceof Error ? error : new Error(String(error)));
            });
          return;
        }
        turn.closing = true;
        settlePrompt();
      };

      const dispatchPrompt = async (
        content: string,
        attachments: ChatAttachmentDescriptor[],
        promptOptions: { echoId?: string; rawImages?: unknown; rawFiles?: unknown; isInitial?: boolean } = {},
      ): Promise<void> => {
        if (turn.aborted || turn.closing || !turn.client || !turn.acpSessionId) {
          throw new Error('No active Antigravity session accepts live input.');
        }
        // Reserve the slot before async attachment reads so an in-flight prompt
        // finishing during disk I/O cannot close the ACP session early.
        turn.activePromptCount += 1;
        let promptPayload: AnyRecord[];
        try {
          const images = promptOptions.rawImages ?? attachments.filter(isImageAttachmentDescriptor);
          const files = promptOptions.rawFiles ?? attachments.filter((file) => !isImageAttachmentDescriptor(file));
          promptPayload = await buildAcpPromptPayload(content.trim(), images, files, workingDir);
          if (turn.aborted || turn.closing || !turn.client || !turn.acpSessionId) {
            throw new Error('No active Antigravity session accepts live input.');
          }
        } catch (error) {
          turn.activePromptCount = Math.max(0, turn.activePromptCount - 1);
          checkDrainOrFinish();
          throw error;
        }

        flushTextBlock();
        closeThoughtBlock();

        let awaitingImmediateCheck = !promptOptions.isInitial;
        const promptPromise = turn.client.call('session/prompt', {
          sessionId: turn.acpSessionId,
          prompt: promptPayload,
        }, 0);

        // Attach settlement tracking before returning to callers so `agy acp`'s
        // handoff (which resolves the superseded prompt immediately) keeps the
        // live session open until the latest steered or queued prompt finishes.
        void promptPromise.then(
          (promptResult) => {
            stopReason = readOptionalString(promptResult.stopReason) ?? 'end_turn';
            turn.activePromptCount = Math.max(0, turn.activePromptCount - 1);
            checkDrainOrFinish();
          },
          (error) => {
            turn.activePromptCount = Math.max(0, turn.activePromptCount - 1);
            if (awaitingImmediateCheck || turn.aborted) {
              checkDrainOrFinish();
              return;
            }
            failPrompt(error instanceof Error ? error : new Error(String(error)));
          },
        );

        if (!promptOptions.isInitial) {
          // Wait one tick so immediate RPC/pipe rejections surface directly to
          // `steer()` / `queue.sendNow()` without echoing a phantom user row or
          // tearing down the running turn.
          let immediateError: Error | null = null;
          await Promise.race([
            promptPromise.then(
              () => undefined,
              (error) => {
                immediateError = error instanceof Error ? error : new Error(String(error));
              },
            ),
            new Promise<void>((resolve) => setImmediate(resolve)),
          ]);
          awaitingImmediateCheck = false;
          if (immediateError) {
            throw immediateError;
          }
          if (promptOptions.echoId) {
            send(createNormalizedMessage({
              kind: 'text',
              role: 'user',
              id: promptOptions.echoId,
              content,
              images: attachments.filter(isImageAttachmentDescriptor),
              files: attachments.filter((file) => !isImageAttachmentDescriptor(file)),
              provider: PROVIDER,
              sessionId: turnSessionId(),
            }));
          }
        }
      };

      turn.sendPrompt = (content, attachments, promptOptions) =>
        dispatchPrompt(content, attachments, promptOptions);

      await dispatchPrompt(rawPromptText, [], {
        rawImages: options.images,
        rawFiles: options.files,
        isInitial: true,
      });
      await promptRace;
    } catch (error) {
      turnError = error instanceof Error ? error : new Error(String(error));
      turn.closing = true;
      settlePrompt();
    } finally {
      turn.closing = true;
      turn.queuedInputs.length = 0;
      turn.queueReceipts.clear();
      settleTurnWork();
      for (const requestId of Array.from(turnPromptIds)) {
        pendingPrompts.get(requestId)?.settle('cancelled');
      }
      if (turn.aborted && turn.abortFinished) {
        await turn.abortFinished;
      }
      turn.client?.close();
      if (activeTurns.get(turn.key) === turn) {
        activeTurns.delete(turn.key);
      }
    }

    const finalSessionId = turnSessionId();
    if (turn.aborted) {
      await turn.abortFinished;
      reportRunStopped({
        userId,
        provider: PROVIDER,
        sessionId: finalSessionId,
        sessionName: options.sessionSummary,
        stopReason: 'aborted',
      });
      return;
    }

    flushTextBlock();
    closeThoughtBlock();

    if (turnError) {
      send(createNormalizedMessage({
        kind: 'error',
        provider: PROVIDER,
        sessionId: finalSessionId,
        content: turnError.message,
      }));
      send(createCompleteMessage({
        provider: PROVIDER,
        sessionId: finalSessionId,
        actualSessionId: turn.acpSessionId ?? undefined,
        exitCode: 1,
      }));
      reportRunFailed({
        userId,
        provider: PROVIDER,
        sessionId: finalSessionId,
        sessionName: options.sessionSummary,
        error: turnError,
      });
      throw turnError;
    }

    const interrupted = stopReason === 'cancelled';
    send(createCompleteMessage({
      provider: PROVIDER,
      sessionId: finalSessionId,
      actualSessionId: turn.acpSessionId ?? undefined,
      exitCode: 0,
      ...(interrupted ? { aborted: true } : {}),
    }));
    reportRunStopped({
      userId,
      provider: PROVIDER,
      sessionId: finalSessionId,
      sessionName: options.sessionSummary,
      stopReason: interrupted ? 'aborted' : 'completed',
    });
  }

  async function abortSession(sessionId: string): Promise<boolean> {
    const turn = findActiveTurn(sessionId);
    if (!turn) {
      return false;
    }

    if (turn.aborted) {
      await turn.abortFinished;
      return true;
    }

    turn.aborted = true;
    turn.closing = true;
    turn.queuedInputs.length = 0;
    turn.queueReceipts.clear();
    turn.abortFinished = (async () => {
      for (const prompt of Array.from(pendingPrompts.values())) {
        if (prompt.sessionId === sessionId || prompt.sessionId === turn.acpSessionId) {
          prompt.settle('cancelled');
        }
      }

      if (turn.client && turn.acpSessionId) {
        turn.client.notify('session/cancel', { sessionId: turn.acpSessionId });
        await Promise.race([
          turn.promptSettled.catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, ABORT_SETTLE_GRACE_MS)),
        ]);
      }

      turn.cancel(new Error('aborted'));
      turn.client?.close();
    })();

    await turn.abortFinished;
    return true;
  }

  function canSteer(sessionId: string): boolean {
    const turn = findActiveTurn(sessionId);
    return Boolean(
      turn
      && turn.client
      && turn.acpSessionId
      && !turn.aborted
      && !turn.closing
      && turn.activePromptCount > 0,
    );
  }

  async function steer(
    sessionId: string,
    content: string,
    attachments: ChatAttachmentDescriptor[] = [],
  ): Promise<void> {
    const turn = findActiveTurn(sessionId);
    if (!turn || !turn.client || !turn.acpSessionId || turn.aborted || turn.closing || turn.activePromptCount === 0) {
      throw new Error('当前任务尚未开始或已经结束，请稍后重试或使用普通发送。');
    }
    await turn.sendPrompt(content, attachments);
  }

  const queue = {
    async list(sessionId: string): Promise<NativeQueuedMessage[]> {
      const turn = findActiveTurn(sessionId);
      if (!turn || turn.aborted || turn.closing) {
        return [];
      }
      return turn.queuedInputs.map((entry) => ({
        id: entry.id,
        content: entry.content,
        attachments: [...entry.attachments],
      }));
    },
    async add(
      sessionId: string,
      content: string,
      attachments: ChatAttachmentDescriptor[],
      requestId: string,
    ): Promise<NativeQueuedMessage> {
      const turn = findActiveTurn(sessionId);
      if (!turn || turn.aborted || turn.closing) {
        throw new Error('The current task has ended. Send this message normally.');
      }
      const existing = turn.queueReceipts.get(requestId);
      if (existing) {
        return existing;
      }
      const entry: NativeQueuedMessage = {
        id: requestId,
        content,
        attachments: [...attachments],
      };
      turn.queuedInputs.push(entry);
      turn.queueReceipts.set(requestId, entry);
      return entry;
    },
    async cancel(sessionId: string, id: string): Promise<boolean> {
      const turn = findActiveTurn(sessionId);
      if (!turn) {
        return false;
      }
      const index = turn.queuedInputs.findIndex((entry) => entry.id === id);
      if (index < 0) {
        return false;
      }
      turn.queuedInputs.splice(index, 1);
      turn.queueReceipts.delete(id);
      return true;
    },
    async sendNow(sessionId: string, id: string): Promise<void> {
      const turn = findActiveTurn(sessionId);
      if (!turn || turn.aborted || turn.closing) {
        throw new Error('The active task has ended; send this message normally.');
      }
      const index = turn.queuedInputs.findIndex((entry) => entry.id === id);
      if (index < 0) {
        return;
      }
      const [entry] = turn.queuedInputs.splice(index, 1);
      turn.queueReceipts.delete(id);
      await turn.sendPrompt(entry.content, entry.attachments, { echoId: entry.id });
    },
  };

  function resolvePrompt(requestId: string, decision: ProviderPermissionDecision): void {
    pendingPrompts.get(requestId)?.answer(decision);
  }

  function listPendingPrompts(sessionId: string) {
    return Array.from(pendingPrompts.values())
      .filter((prompt) => prompt.sessionId === sessionId)
      .map((prompt) => ({
        requestId: prompt.requestId,
        toolName: prompt.toolName,
        input: prompt.input,
        context: prompt.context,
        sessionId,
        receivedAt: prompt.receivedAt,
      }));
  }

  return {
    run: runTurn,
    abort: abortSession,
    canSteer,
    steer,
    queue,
    permissions: {
      resolve: resolvePrompt,
      listPending: listPendingPrompts,
    },
  };
}

/**
 * The Antigravity runtime facet. Used by `AntigravityProvider` to execute
 * live `agy acp` sessions, abort turns, and resolve permission prompts.
 */
export const antigravityRuntime = createAntigravityRuntime();
