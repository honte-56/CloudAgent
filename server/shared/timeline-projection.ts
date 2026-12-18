import { prepareTranscriptMessages, truncateNestedOutput } from '@/shared/message-unification.js';
import type {
  CompactionInfo,
  NormalizedMessage,
  SubagentActivity,
  TimelineItem,
  TimelineLiveTaskStatus,
} from '@/shared/types.js';
import { readObjectRecord, stripRuntimeInstructions, truncateSubagentActivity } from '@/shared/utils.js';

const MAX_TOOL_RESULT_CHARS = 40_000;
const COMPACTION_NOTICE = /^Compacted\.?$/;

type ParsedTaskNotification = {
  status: string;
  summary: string;
  result: string;
};

/**
 * Used by WebSocket (`chat-run-registry.service.ts`) and Providers (`sessions.service.ts`)
 * to drop legacy Codex lifecycle tool rows that are not transcript content.
 */
export function isLegacyCodexControlSignal(row: NormalizedMessage): boolean {
  return row.provider === 'codex'
    && row.kind === 'tool_use'
    && (
      row.toolName === 'subAgentActivity'
      || row.toolName === 'SubAgentActivity'
      || (row.toolName === 'TodoWrite' && (row.toolId || row.id).endsWith('-plan'))
    );
}

/**
 * Used by WebSocket (`chat-run-registry.service.ts`) and Providers (`sessions.service.ts`)
 * to unwrap Codex's `<proposed_plan>` envelope server-side so the UI stays provider-agnostic.
 */
export function stripProposedPlanEnvelope(text: string): string {
  if (!text) return text;
  const openingTag = /^\s*<proposed_plan>[ \t]*(?:\r?\n)?/i;
  if (!openingTag.test(text)) return text;
  const withoutOpening = text.replace(openingTag, '');
  return withoutOpening.replace(/(?:\r?\n)?[ \t]*<\/proposed_plan>\s*$/i, '');
}

/**
 * Used by WebSocket (`chat-run-registry.service.ts`) and batch import to strip
 * `<tool_use_error>` tags and cap extreme tool outputs before SQLite storage.
 */
export function formatToolResultContent(content: unknown): string {
  const raw = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  const trimmed = raw.trim();
  const match = /^<tool_use_error>([\s\S]*)<\/tool_use_error>$/.exec(trimmed);
  const text = match ? match[1] : raw;
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  const omitted = text.length - MAX_TOOL_RESULT_CHARS;
  return `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n… ${omitted} more characters`;
}

/**
 * Used by WebSocket (`chat-run-registry.service.ts`) and batch import to parse
 * harness-injected `<task-notification>` XML user blocks into structured rows.
 */
export function parseTaskNotificationBlock(content: string): ParsedTaskNotification | null {
  if (!content.trimStart().startsWith('<task-notification>')) {
    return null;
  }

  const statusMatch = /<status>([\s\S]*?)<\/status>/.exec(content);
  const summaryMatch = /<summary>([\s\S]*?)<\/summary>/.exec(content);

  let result = '';
  const resultOpen = content.indexOf('<result>');
  if (resultOpen !== -1) {
    const afterOpen = content.slice(resultOpen + '<result>'.length);
    const closeIndex = afterOpen.indexOf('</result>');
    result = closeIndex === -1
      ? afterOpen.replace(/<\/task-notification>\s*$/, '').trim()
      : afterOpen.slice(0, closeIndex).trim();
  }

  return {
    status: statusMatch?.[1]?.trim() || 'completed',
    summary: summaryMatch?.[1]?.trim() || 'Background task finished',
    result,
  };
}

/**
 * Used by WebSocket (`chat-run-registry.service.ts`) and batch import to fold
 * incremental `task_status` events onto the launching `tool` item.
 */
export function mergeLiveTaskStatus(
  previous: TimelineLiveTaskStatus | undefined,
  msg: NormalizedMessage,
): TimelineLiveTaskStatus {
  const settled = msg.status === 'completed' || msg.status === 'failed' || msg.status === 'stopped'
    ? msg.status
    : null;
  const agents = msg.agents?.length ? msg.agents : previous?.agents;
  return {
    status: settled ?? (msg.event === 'started' || msg.event === 'progress' ? 'running' : previous?.status ?? 'running'),
    ...(msg.taskId ?? previous?.taskId ? { taskId: msg.taskId ?? previous?.taskId } : {}),
    ...(msg.taskType ?? previous?.taskType ? { taskType: msg.taskType ?? previous?.taskType } : {}),
    ...(msg.workflowName ?? previous?.workflowName ? { workflowName: msg.workflowName ?? previous?.workflowName } : {}),
    ...(msg.description ?? previous?.description ? { description: msg.description ?? previous?.description } : {}),
    ...(msg.summary ?? previous?.summary ? { summary: msg.summary ?? previous?.summary } : {}),
    ...(msg.usage ?? previous?.usage ? { usage: msg.usage ?? previous?.usage } : {}),
    ...(agents ? { agents } : {}),
  };
}

/**
 * Used by WebSocket (`chat-run-registry.service.ts`) and batch import to fold
 * `parentToolUseId` child events onto the spawning `tool` item's activity list.
 */
export function appendSubagentChildMessage(
  existingActivity: SubagentActivity[] | undefined,
  child: NormalizedMessage,
): SubagentActivity[] | null {
  const list = existingActivity ? [...existingActivity] : [];

  if (child.kind === 'tool_use') {
    const entry = truncateSubagentActivity({
      kind: 'tool',
      toolName: child.toolName || 'Tool',
      toolId: child.toolId,
      toolInput: child.toolInput,
      timestamp: child.timestamp,
    });
    if (entry.toolId) {
      const idx = list.findIndex((item) => item.kind === 'tool' && item.toolId === entry.toolId);
      if (idx >= 0) {
        list[idx] = { ...list[idx], ...entry, toolResult: list[idx].toolResult };
        return list;
      }
    }
    list.push(entry);
    return list;
  }

  if (child.kind === 'tool_result' && child.toolId) {
    const idx = list.findIndex((item) => item.kind === 'tool' && item.toolId === child.toolId);
    if (idx < 0) return null;
    list[idx] = truncateSubagentActivity({
      ...list[idx],
      toolResult: {
        content: formatToolResultContent(child.content ?? ''),
        isError: Boolean(child.isError),
      },
    });
    return list;
  }

  if (child.kind === 'text' && child.role === 'assistant' && child.content?.trim()) {
    list.push(truncateSubagentActivity({
      kind: 'text',
      content: child.content.trim(),
      timestamp: child.timestamp,
    }));
    return list;
  }

  if (child.kind === 'thinking' && child.content?.trim()) {
    list.push(truncateSubagentActivity({
      kind: 'thinking',
      content: child.content.trim(),
      timestamp: child.timestamp,
    }));
    return list;
  }

  return null;
}

/**
 * Used by WebSocket (`chat-run-registry.service.ts`) and batch import to derive
 * a stable canonical item id (`tool:<toolId>` for tools, `messageKey` for streams).
 */
export function resolveTimelineItemId(msg: NormalizedMessage, fallbackIndex?: number): string {
  if (msg.kind === 'tool_use' || msg.kind === 'tool_result') {
    if (msg.toolId) return `tool:${msg.toolId}`;
  }
  if (msg.messageKey) return msg.messageKey;
  if (msg.id) return msg.id;
  return `item:${msg.kind}:${fallbackIndex ?? Date.now()}`;
}

function cleanUserContent(msg: NormalizedMessage): string {
  const raw = typeof msg.content === 'string' ? msg.content : '';
  if (msg.runtimeContextStripped) return raw;
  return stripRuntimeInstructions(raw);
}

function cleanAssistantContent(msg: NormalizedMessage): string {
  const raw = typeof msg.content === 'string' ? msg.content : '';
  return msg.provider === 'codex' ? stripProposedPlanEnvelope(raw) : raw;
}

function readToolResult(msg: NormalizedMessage, separateResult?: NormalizedMessage): TimelineItem['toolResult'] {
  if (msg.toolResult) {
    return {
      content: formatToolResultContent(msg.toolResult.content ?? ''),
      isError: Boolean(msg.toolResult.isError),
      ...(msg.toolResult.toolUseResult !== undefined
        ? { toolUseResult: truncateNestedOutput(msg.toolResult.toolUseResult) }
        : {}),
    };
  }
  if (separateResult) {
    return {
      content: formatToolResultContent(separateResult.content ?? ''),
      isError: Boolean(separateResult.isError),
      ...(separateResult.toolUseResult !== undefined
        ? { toolUseResult: truncateNestedOutput(separateResult.toolUseResult) }
        : {}),
    };
  }
  return null;
}

function readChecklistSignature(item: TimelineItem): string | null {
  if (item.kind !== 'tool' || item.toolName !== 'TodoWrite') return null;
  let input = readObjectRecord(item.toolInput);
  if (!input && typeof item.toolInput === 'string') {
    try { input = readObjectRecord(JSON.parse(item.toolInput)); } catch { return null; }
  }
  const todos = input?.todos;
  if (!Array.isArray(todos)) return null;
  return JSON.stringify(todos.map((todo) => {
    const record = readObjectRecord(todo);
    return [typeof record?.content === 'string' ? record.content : '', typeof record?.status === 'string' ? record.status : 'pending'];
  }));
}

function readNonEmptyArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) && value.length > 0 ? value : undefined;
}

const LIVE_TASK_TOOLS = new Set(['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']);

/**
 * Used by WebSocket (`chat-run-registry.service.ts`) to maintain Claude's
 * incremental task-tracker state (`TaskCreate`/`TaskUpdate`/`TaskList`) and
 * deduplicate repeated identical `TodoWrite` snapshots during a live run.
 */
export function createLiveChecklistTracker() {
  type Entry = { id: string; content: string; status: string; activeForm?: string };
  const entries = new Map<string, Entry>();
  let lastTodoSignature: string | null = null;

  const readStatus = (value: unknown): string =>
    value === 'in_progress' || value === 'completed' ? value : 'pending';

  const readRecord = (value: unknown): Record<string, unknown> | null => {
    if (typeof value === 'string') {
      try { return readObjectRecord(JSON.parse(value)); } catch { return null; }
    }
    return readObjectRecord(value);
  };

  const upsertTaskRecord = (task: Record<string, unknown> | null, fallbackContent = '', fallbackActiveForm = '') => {
    if (!task) return;
    const id = typeof task.id === 'string' && task.id.trim() ? task.id : '';
    if (!id) return;
    const existing = entries.get(id);
    entries.set(id, {
      id,
      content: (typeof task.subject === 'string' && task.subject.trim() ? task.subject : '')
        || fallbackContent
        || existing?.content
        || id,
      status: task.status === undefined ? existing?.status ?? 'pending' : readStatus(task.status),
      activeForm: fallbackActiveForm || existing?.activeForm,
    });
  };

  const applyTaskPayload = (toolId: string | undefined, toolInput: unknown, toolUseResult: unknown): { todos: Entry[] } => {
    const input = readRecord(toolInput) ?? {};
    const result = readObjectRecord(toolUseResult);
    if (Array.isArray(result?.tasks)) {
      const prev = new Map(entries);
      entries.clear();
      for (const raw of result.tasks) {
        const task = readObjectRecord(raw);
        const id = typeof task?.id === 'string' ? task.id : '';
        upsertTaskRecord(task, '', prev.get(id)?.activeForm ?? '');
      }
    } else if (readObjectRecord(result?.task)) {
      upsertTaskRecord(
        readObjectRecord(result?.task),
        typeof input.subject === 'string' ? input.subject : '',
        typeof input.activeForm === 'string' ? input.activeForm : '',
      );
    } else {
      const id = (typeof input.taskId === 'string' && input.taskId.trim() ? input.taskId : '')
        || (typeof toolId === 'string' ? toolId : '');
      if (id) {
        const existing = entries.get(id);
        entries.set(id, {
          id,
          content: (typeof input.subject === 'string' && input.subject.trim() ? input.subject : '') || existing?.content || id,
          status: input.status === undefined ? existing?.status ?? 'pending' : readStatus(input.status),
          activeForm: (typeof input.activeForm === 'string' && input.activeForm.trim() ? input.activeForm : '') || existing?.activeForm,
        });
      }
    }
    return { todos: [...entries.values()].map((entry) => ({ ...entry })) };
  };

  return {
    isTaskTool: (toolName: string | undefined): boolean => Boolean(toolName && LIVE_TASK_TOOLS.has(toolName)),
    /** Normalizes a live `tool_use` call; returns `{ skip: true }` when a `TodoWrite` repeats the last snapshot unchanged. */
    normalizeToolUse(msg: NormalizedMessage): { msg: NormalizedMessage; skip: boolean } {
      if (msg.toolName && LIVE_TASK_TOOLS.has(msg.toolName)) {
        const snapshot = applyTaskPayload(msg.toolId, msg.toolInput, msg.toolResult?.toolUseResult);
        const normalized: NormalizedMessage = { ...msg, toolName: 'TodoWrite', toolInput: snapshot };
        const sig = readChecklistSignature({ id: '', position: 0, kind: 'tool', timestamp: '', toolName: 'TodoWrite', toolInput: snapshot });
        if (sig !== null && sig === lastTodoSignature) return { msg: normalized, skip: true };
        if (sig !== null) lastTodoSignature = sig;
        return { msg: normalized, skip: false };
      }
      if (msg.toolName === 'TodoWrite') {
        const sig = readChecklistSignature({ id: '', position: 0, kind: 'tool', timestamp: '', toolName: 'TodoWrite', toolInput: msg.toolInput });
        if (sig !== null && sig === lastTodoSignature) return { msg, skip: true };
        if (sig !== null) lastTodoSignature = sig;
      }
      return { msg, skip: false };
    },
    /** Refreshes checklist snapshot when a `TaskCreate`/`TaskUpdate`/`TaskList` tool result returns structured task data. */
    applyTaskResult(existing: TimelineItem, toolUseResult: unknown): unknown {
      const result = readObjectRecord(toolUseResult);
      if (!result || (!Array.isArray(result.tasks) && !readObjectRecord(result.task))) {
        return existing.toolInput;
      }
      const snapshot = applyTaskPayload(existing.toolId, existing.toolInput, toolUseResult);
      const sig = readChecklistSignature({ ...existing, toolName: 'TodoWrite', toolInput: snapshot });
      if (sig !== null) lastTodoSignature = sig;
      return snapshot;
    },
  };
}

/**
 * Used by WebSocket (`chat-run-registry.service.ts`) and batch import to build
 * a single canonical `tool` TimelineItem from a `tool_use` NormalizedMessage.
 */
export function buildToolTimelineItem(
  msg: NormalizedMessage,
  position: number,
  options?: {
    separateResult?: NormalizedMessage;
    subagentActivity?: SubagentActivity[];
    taskStatus?: TimelineLiveTaskStatus;
    id?: string;
  },
): TimelineItem {
  const toolResult = readToolResult(msg, options?.separateResult);
  const subagentActivity = msg.subagentTools?.length
    ? msg.subagentTools
    : options?.subagentActivity;
  const statusFromProvider = typeof msg.status === 'string' ? msg.status : undefined;
  const toolStatus = statusFromProvider
    ?? (toolResult ? (toolResult.isError ? 'failed' : 'completed') : undefined);

  return {
    id: options?.id ?? resolveTimelineItemId(msg, position),
    position,
    kind: 'tool',
    timestamp: msg.timestamp,
    toolId: msg.toolId || msg.id,
    toolName: msg.toolName || 'Tool',
    ...(msg.toolInput !== undefined ? { toolInput: msg.toolInput } : {}),
    toolResult,
    ...(toolStatus ? { toolStatus } : {}),
    ...(msg.displayText ? { displayText: msg.displayText } : {}),
    ...(msg.subagent ? { subagent: msg.subagent } : {}),
    ...(subagentActivity && subagentActivity.length > 0 ? { subagentActivity } : {}),
    ...(msg.workflow ? { workflow: msg.workflow } : {}),
    ...(options?.taskStatus ? { taskStatus: options.taskStatus } : {}),
    ...(msg.forkAnchorId ? { forkAnchorId: msg.forkAnchorId } : {}),
  };
}

/**
 * Folds a full provider history (`NormalizedMessage[]`) into canonical,
 * deterministically ordered `TimelineItem[]` with 1-based positions.
 *
 * Used by `sessions.service.ts` during cold import / external disk sync and by
 * unit tests verifying cross-provider projection parity.
 */
export function foldNormalizedMessagesToTimelineItems(rawMessages: NormalizedMessage[]): TimelineItem[] {
  // First pass (before prepareTranscriptMessages strips standalone tool_result rows):
  // gather standalone tool results, subagent child rows, and live task_status events.
  const toolResultByToolId = new Map<string, NormalizedMessage>();
  const subagentActivityByParent = new Map<string, SubagentActivity[]>();
  const taskStatusByToolId = new Map<string, TimelineLiveTaskStatus>();
  const toolUseIdByTaskId = new Map<string, string>();
  const toolUseIds = new Set<string>();

  for (const msg of rawMessages) {
    if (isLegacyCodexControlSignal(msg)) continue;

    if (msg.kind === 'task_status') {
      if (msg.taskId && msg.toolUseId) {
        toolUseIdByTaskId.set(msg.taskId, msg.toolUseId);
      }
      const toolUseId = msg.toolUseId ?? (msg.taskId ? toolUseIdByTaskId.get(msg.taskId) : undefined);
      if (toolUseId) {
        taskStatusByToolId.set(toolUseId, mergeLiveTaskStatus(taskStatusByToolId.get(toolUseId), msg));
      }
      continue;
    }

    const parentToolUseId = typeof msg.parentToolUseId === 'string' && msg.parentToolUseId
      ? msg.parentToolUseId
      : undefined;
    if (parentToolUseId) {
      const updated = appendSubagentChildMessage(subagentActivityByParent.get(parentToolUseId), msg);
      if (updated) subagentActivityByParent.set(parentToolUseId, updated);
      continue;
    }

    if (msg.kind === 'tool_use' && msg.toolId) {
      toolUseIds.add(msg.toolId);
    } else if (msg.kind === 'tool_result' && msg.toolId) {
      toolResultByToolId.set(msg.toolId, msg);
    }
  }

  // Clone tool_use rows with any separate tool_result attached so prepareTranscriptMessages
  // can fold AskUserQuestion answers and TaskCreate/TaskUpdate results without mutating caller input.
  const preparedInput = rawMessages.map((msg) => {
    if (msg.kind === 'tool_use' && msg.toolId && !msg.toolResult) {
      const separate = toolResultByToolId.get(msg.toolId);
      if (separate) {
        return {
          ...msg,
          toolResult: {
            content: typeof separate.content === 'string' ? separate.content : JSON.stringify(separate.content ?? ''),
            isError: Boolean(separate.isError),
            ...(separate.toolUseResult !== undefined ? { toolUseResult: separate.toolUseResult } : {}),
          },
        };
      }
    }
    return { ...msg };
  });

  const messages = prepareTranscriptMessages(preparedInput);
  const items: TimelineItem[] = [];
  const usedIds = new Map<string, number>();

  const claimUniqueId = (baseId: string): string => {
    const count = usedIds.get(baseId) ?? 0;
    usedIds.set(baseId, count + 1);
    return count === 0 ? baseId : `${baseId}#${count}`;
  };

  // Compaction folding state: merges running/done boundary + summary + bare "Compacted." ack into one item.
  const hasCompactionRow = messages.some((row) => Boolean(row.compact || row.isCompactSummary));
  const foldedSummaries = new Set<string>();
  let lastChecklistSignature: string | null = null;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (isLegacyCodexControlSignal(msg)) continue;
    if (typeof msg.parentToolUseId === 'string' && msg.parentToolUseId) continue;

    if (
      msg.kind === 'complete'
      || msg.kind === 'status'
      || msg.kind === 'permission_request'
      || msg.kind === 'permission_resolved'
      || msg.kind === 'permission_cancelled'
      || msg.kind === 'session_created'
      || msg.kind === 'stream_end'
      || msg.kind === 'history_truncated'
      || msg.kind === 'task_status'
    ) {
      continue;
    }

    // ── Compaction folding ──────────────────────────────────────────────
    const trimmedContent = (msg.content || '').trim();
    if (trimmedContent && foldedSummaries.has(trimmedContent)) {
      continue;
    }
    if (hasCompactionRow && msg.kind === 'text' && msg.role === 'assistant' && COMPACTION_NOTICE.test(trimmedContent)) {
      continue;
    }
    if (msg.isCompactSummary) {
      if (trimmedContent) foldedSummaries.add(trimmedContent);
      // Remove any duplicate plain assistant row carrying the same summary text.
      for (let back = items.length - 1; back >= 0; back -= 1) {
        const candidate = items[back];
        if (candidate.kind === 'assistant' && (candidate.content || '').trim() === trimmedContent) {
          items.splice(back, 1);
          break;
        }
      }
      const prev = items[items.length - 1];
      if (prev?.kind === 'compact' && !prev.compactSummary) {
        items[items.length - 1] = { ...prev, compactSummary: msg.content || '' };
      } else {
        items.push({
          id: claimUniqueId(resolveTimelineItemId(msg, i)),
          position: items.length + 1,
          kind: 'compact',
          timestamp: msg.timestamp,
          content: '',
          compact: { phase: 'done' },
          compactSummary: msg.content || '',
        });
      }
      continue;
    }
    if (msg.compact) {
      const prev = items[items.length - 1];
      const supersedes = prev?.kind === 'compact' && (prev.compact?.phase === 'running' || !prev.content);
      const carriedSummary = supersedes ? prev.compactSummary : undefined;
      if (supersedes) {
        items[items.length - 1] = {
          ...prev,
          timestamp: msg.timestamp,
          content: msg.content || '',
          compact: msg.compact as CompactionInfo,
          ...(carriedSummary ? { compactSummary: carriedSummary } : {}),
        };
      } else {
        items.push({
          id: claimUniqueId(resolveTimelineItemId(msg, i)),
          position: items.length + 1,
          kind: 'compact',
          timestamp: msg.timestamp,
          content: msg.content || '',
          compact: msg.compact as CompactionInfo,
        });
      }
      continue;
    }

    // ── Standalone tool_result (only when its tool_use never appeared) ─
    if (msg.kind === 'tool_result') {
      if (msg.toolId && toolUseIds.has(msg.toolId)) {
        continue;
      }
      const formatted = formatToolResultContent(msg.content ?? '');
      if (formatted.trim()) {
        items.push({
          id: claimUniqueId(resolveTimelineItemId(msg, i)),
          position: items.length + 1,
          kind: 'assistant',
          timestamp: msg.timestamp,
          content: formatted,
        });
      }
      continue;
    }

    // ── Tool call (with paired result, subagent activity & taskStatus) ──
    if (msg.kind === 'tool_use') {
      const toolKey = msg.toolId || msg.id;
      const toolItem = buildToolTimelineItem(msg, items.length + 1, {
        id: claimUniqueId(resolveTimelineItemId(msg, i)),
        separateResult: msg.toolId ? toolResultByToolId.get(msg.toolId) : undefined,
        subagentActivity: toolKey ? subagentActivityByParent.get(toolKey) : undefined,
        taskStatus: toolKey ? taskStatusByToolId.get(toolKey) : undefined,
      });
      const checklistSig = readChecklistSignature(toolItem);
      if (checklistSig !== null) {
        if (checklistSig === lastChecklistSignature) continue;
        lastChecklistSignature = checklistSig;
      }
      items.push(toolItem);
      continue;
    }

    // ── Thinking ────────────────────────────────────────────────────────
    if (msg.kind === 'thinking') {
      const text = msg.content || '';
      if (!text.trim()) continue;
      items.push({
        id: claimUniqueId(resolveTimelineItemId(msg, i)),
        position: items.length + 1,
        kind: 'thinking',
        timestamp: msg.timestamp,
        content: text,
        ...(msg.forkAnchorId ? { forkAnchorId: msg.forkAnchorId } : {}),
      });
      continue;
    }

    // ── Error ───────────────────────────────────────────────────────────
    if (msg.kind === 'error') {
      items.push({
        id: claimUniqueId(resolveTimelineItemId(msg, i)),
        position: items.length + 1,
        kind: 'error',
        timestamp: msg.timestamp,
        content: msg.content || 'Error',
      });
      continue;
    }

    // ── Task notification ───────────────────────────────────────────────
    if (msg.kind === 'task_notification') {
      const status = msg.status || 'completed';
      const summary = msg.summary || msg.content || 'Background task finished';
      items.push({
        id: claimUniqueId(resolveTimelineItemId(msg, i)),
        position: items.length + 1,
        kind: 'assistant',
        timestamp: msg.timestamp,
        content: summary,
        isTaskNotification: true,
        taskNotificationStatus: status,
      });
      continue;
    }

    // ── Streaming delta (only possible if passed unfinalized stream) ────
    if (msg.kind === 'stream_delta') {
      const text = cleanAssistantContent(msg);
      if (!text) continue;
      items.push({
        id: claimUniqueId(resolveTimelineItemId(msg, i)),
        position: items.length + 1,
        kind: 'assistant',
        timestamp: msg.timestamp,
        content: text,
        isStreaming: true,
        ...(msg.model ? { model: msg.model } : {}),
      });
      continue;
    }

    // ── User or Assistant text ──────────────────────────────────────────
    if (msg.kind === 'text') {
      if (msg.role === 'user') {
        const cleaned = cleanUserContent(msg);
        const parsedNotification = parseTaskNotificationBlock(cleaned);
        if (parsedNotification) {
          const baseId = resolveTimelineItemId(msg, i);
          items.push({
            id: claimUniqueId(baseId),
            position: items.length + 1,
            kind: 'assistant',
            timestamp: msg.timestamp,
            content: parsedNotification.summary,
            isTaskNotification: true,
            taskNotificationStatus: parsedNotification.status,
          });
          if (parsedNotification.result) {
            items.push({
              id: claimUniqueId(`${baseId}:result`),
              position: items.length + 1,
              kind: 'assistant',
              timestamp: msg.timestamp,
              content: parsedNotification.result,
            });
          }
          continue;
        }

        const images = readNonEmptyArray(msg.images);
        const files = readNonEmptyArray(msg.files);
        if (!cleaned && !images && !files && !msg.displayText) {
          continue;
        }
        items.push({
          id: claimUniqueId(resolveTimelineItemId(msg, i)),
          position: items.length + 1,
          kind: 'user',
          timestamp: msg.timestamp,
          content: cleaned,
          ...(images ? { images } : {}),
          ...(files ? { files } : {}),
          ...(msg.transcriptAnchorId ? { editAnchorId: msg.transcriptAnchorId } : {}),
          ...(msg.forkAnchorId ? { forkAnchorId: msg.forkAnchorId } : {}),
          ...(msg.displayText ? { displayText: msg.displayText } : {}),
          ...(msg.commandName ? { commandName: msg.commandName } : {}),
          ...(msg.commandMessage ? { commandMessage: msg.commandMessage } : {}),
          ...(msg.commandArgs ? { commandArgs: msg.commandArgs } : {}),
          ...(msg.isLocalCommand ? { isLocalCommand: true } : {}),
        });
        continue;
      }

      const content = cleanAssistantContent(msg);
      if (!content && !msg.displayText) continue;
      items.push({
        id: claimUniqueId(resolveTimelineItemId(msg, i)),
        position: items.length + 1,
        kind: 'assistant',
        timestamp: msg.timestamp,
        content,
        ...(msg.model ? { model: msg.model } : {}),
        ...(msg.forkAnchorId ? { forkAnchorId: msg.forkAnchorId } : {}),
        ...(msg.displayText ? { displayText: msg.displayText } : {}),
        ...(msg.isLocalCommandStdout ? { isLocalCommandStdout: true } : {}),
        ...(msg.memoryCitations?.length ? { memoryCitations: msg.memoryCitations } : {}),
      });
    }
  }

  // Re-number positions densely 1..N after any splices (e.g. compaction summary dedupe).
  for (let idx = 0; idx < items.length; idx += 1) {
    items[idx].position = idx + 1;
  }

  return items;
}
