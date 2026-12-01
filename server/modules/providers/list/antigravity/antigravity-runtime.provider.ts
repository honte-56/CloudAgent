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
import { buildClaudeUserContent, normalizeAttachmentDescriptors } from '@/shared/image-attachments.js';
import type {
  AnyRecord,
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
  abortFinished: Promise<void> | null;
  promptSettled: Promise<void>;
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
};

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
      abortFinished: null,
      promptSettled,
      cancel: (reason) => failPrompt(reason),
    };
    activeTurns.set(turnKey, turn);

    const turnSessionId = () => appSessionId ?? turn.acpSessionId ?? turn.key;
    const send = (message: unknown) => {
      writer.send(writer.isWebSocketWriter ? message : JSON.stringify(message));
    };
    const notify = (event: AnyRecord) => notifyUserIfEnabled({ userId, event: notificationEvent(event) });
    const turnPromptIds = new Set<string>();

    let activeModel = typeof options.model === 'string' && options.model ? options.model : undefined;
    let replayingLoad = false;
    let textBlockIndex = 0;
    let thoughtBlockIndex = 0;
    let currentText = '';
    let currentThought = '';
    let planCounter = 0;
    const toolCalls = new Map<string, TrackedToolCallState>();

    const flushTextBlock = () => {
      if (!currentText) {
        return;
      }
      const messageKey = `antigravity:text:${turnSessionId()}:${textBlockIndex}`;
      send(createNormalizedMessage({
        id: messageKey,
        messageKey,
        sessionId: turnSessionId(),
        provider: PROVIDER,
        kind: 'text',
        role: 'assistant',
        content: currentText,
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
        const messageKey = `antigravity:thought:${sessionId}:${thoughtBlockIndex}`;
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
        const messageKey = `antigravity:text:${sessionId}:${textBlockIndex}`;
        send(createNormalizedMessage({
          id: messageKey,
          messageKey,
          sessionId,
          provider: PROVIDER,
          kind: 'stream_delta',
          role: 'assistant',
          content: currentText,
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
        planCounter += 1;
        const planId = `antigravity:plan:${sessionId}:${planCounter}`;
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
        };
        toolCalls.set(toolCallId, next);

        const canonical = normalizeAntigravityToolCall(next);
        const terminal = next.status === 'completed' || next.status === 'failed';
        send(createNormalizedMessage({
          id: toolCallId,
          messageKey: toolCallId,
          sessionId,
          provider: PROVIDER,
          kind: 'tool_use',
          toolName: canonical.toolName,
          toolInput: canonical.toolInput,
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
      const configOptions = Array.isArray(sessionResult.configOptions)
        ? (sessionResult.configOptions as AnyRecord[])
        : [];
      if (resolvedModel) {
        const acpModelId = stripAntigravityPrefix(resolvedModel, availableModels);
        activeModel = acpModelId;
        const modelConfigOption = configOptions.find((opt) =>
          readOptionalString(opt.category) === 'model' || readOptionalString(opt.id) === 'model');
        try {
          if (modelConfigOption && readOptionalString(modelConfigOption.id)) {
            await client.call('session/set_config_option', {
              sessionId: acpSessionId,
              configId: readOptionalString(modelConfigOption.id),
              value: acpModelId,
            });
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
        activeModel = readOptionalString(modelsInfo?.currentModelId) ?? activeModel;
      }

      if (typeof options.effort === 'string' && options.effort && options.effort !== 'default') {
        const effortOption = configOptions.find((opt) => {
          const category = readOptionalString(opt.category)?.toLowerCase() ?? '';
          const id = readOptionalString(opt.id)?.toLowerCase() ?? '';
          return category === 'thought_level' || category === 'reasoning_effort' || /effort|thinking/.test(id);
        });
        if (effortOption && readOptionalString(effortOption.id)) {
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

      const promptWithFiles = appendFilesInputTag(rawPromptText, options.files);
      const imageBlocks = await buildClaudeUserContent('', options.images, workingDir);
      const promptPayload: AnyRecord[] = [{ type: 'text', text: promptWithFiles }];
      for (const block of imageBlocks) {
        if (block.type === 'image') {
          promptPayload.push({
            type: 'image',
            data: block.source.data,
            mimeType: block.source.media_type,
          });
        }
      }

      const promptResult = await Promise.race([
        client.call('session/prompt', { sessionId: acpSessionId, prompt: promptPayload }, 0),
        promptRace.then((): AnyRecord => ({})),
      ]);
      stopReason = readOptionalString(promptResult.stopReason) ?? 'end_turn';
      settlePrompt();
    } catch (error) {
      turnError = error instanceof Error ? error : new Error(String(error));
      settlePrompt();
    } finally {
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
    const turn = activeTurns.get(sessionId);
    if (!turn) {
      return false;
    }

    if (turn.aborted) {
      await turn.abortFinished;
      return true;
    }

    turn.aborted = true;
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
