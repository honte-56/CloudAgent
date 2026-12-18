import { randomUUID } from 'node:crypto';

import { sessionTimelineDb, sessionsDb } from '@/modules/database/index.js';
import { ChatSessionWriter } from '@/modules/websocket/services/chat-session-writer.service.js';
import { broadcastSessionUpserted } from '@/modules/websocket/services/session-upsert-broadcast.service.js';
import { WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import {
  appendSubagentChildMessage,
  buildToolTimelineItem,
  createLiveChecklistTracker,
  formatToolResultContent,
  isLegacyCodexControlSignal,
  mergeLiveTaskStatus,
  parseTaskNotificationBlock,
  prepareTranscriptMessages,
  resolveTimelineItemId,
  stripProposedPlanEnvelope,
  stripRuntimeInstructions,
  truncateNestedOutput,
  type LLMProvider,
  type NormalizedMessage,
  type TimelineDeltaEvent,
  type TimelineItem,
  type TimelineResetEvent,
  type TimelineUpsertEvent,
} from '@/shared/index.js';
import type { CompactionInfo, RealtimeClientConnection } from '@/shared/types.js';

type ChatRunStatus = 'running' | 'completed';

type ActiveStreamState = {
  itemId: string;
  position: number;
  timestamp: string;
  content: string;
  model?: string;
  lastPersistedAt: number;
  persistedLength: number;
};

type ChatRun = {
  appSessionId: string;
  provider: LLMProvider;
  providerSessionId: string | null;
  status: ChatRunStatus;
  aborted: boolean;
  lastSeq: number;
  revision: number;
  turnStartSeq: number;
  streams: Map<string, ActiveStreamState>;
  activeKeylessStreamId: string | null;
  toolUseIdByTaskId: Map<string, string>;
  /** Non-empty user prompt just recorded by `recordUserTurn`, cleared on echo or first non-user event. */
  pendingUserEchoText: string | null;
  checklist: ReturnType<typeof createLiveChecklistTracker>;
  hasCompaction: boolean;
  foldedCompactionSummaries: Set<string>;
  /** True when the run was reactivated via `live_input` after its initial `dispatchRun` settled. */
  reactivatedByLiveInput: boolean;
  writer: ChatSessionWriter;
  startedAt: number;
  completedAt: number | null;
};

const COMPLETED_RUN_RETENTION_MS = 5 * 60 * 1000;
const STREAM_SQLITE_CHECKPOINT_MS = 250;
const STREAM_SQLITE_CHECKPOINT_CHARS = 4096;
const COMPACTION_NOTICE = /^Compacted\.?$/;

const runs = new Map<string, ChatRun>();
const sessionSubscribers = new Map<string, Set<RealtimeClientConnection>>();

let retainCompletedRun: (appSessionId: string) => boolean = () => false;
let onLiveInputTurnComplete: ((appSessionId: string, provider: LLMProvider) => void) | null = null;
let onHistoryChangedSignal: ((appSessionId: string, provider: LLMProvider) => void) | null = null;

function evictRunLater(run: ChatRun): void {
  const timer = setTimeout(() => {
    if (runs.get(run.appSessionId) !== run || run.status !== 'completed') {
      return;
    }
    if (retainCompletedRun(run.appSessionId)) {
      evictRunLater(run);
      return;
    }
    runs.delete(run.appSessionId);
  }, COMPLETED_RUN_RETENTION_MS);

  timer.unref?.();
}

function flushDirtyStreamsToDb(run: ChatRun, exceptItemId?: string): void {
  for (const [itemId, stream] of run.streams) {
    if (itemId === exceptItemId) continue;
    if (stream.content.length === stream.persistedLength) continue;
    const result = sessionTimelineDb.upsertItem(run.appSessionId, {
      id: stream.itemId,
      position: stream.position,
      kind: 'assistant',
      timestamp: stream.timestamp,
      content: stream.content,
      isStreaming: true,
      ...(stream.model ? { model: stream.model } : {}),
    });
    stream.position = result.item.position;
    stream.lastPersistedAt = Date.now();
    stream.persistedLength = stream.content.length;
    run.lastSeq = result.seq;
    run.revision = result.revision;
  }
}

function finalizeStreamItem(run: ChatRun, itemId: string): TimelineUpsertEvent | null {
  const stream = run.streams.get(itemId);
  if (!stream) return null;
  run.streams.delete(itemId);
  if (run.activeKeylessStreamId === itemId) {
    run.activeKeylessStreamId = null;
  }
  const result = sessionTimelineDb.upsertItem(run.appSessionId, {
    id: stream.itemId,
    position: stream.position,
    kind: 'assistant',
    timestamp: stream.timestamp,
    content: stream.content,
    ...(stream.model ? { model: stream.model } : {}),
  });
  run.lastSeq = result.seq;
  run.revision = result.revision;
  return {
    kind: 'timeline_upsert',
    sessionId: run.appSessionId,
    seq: result.seq,
    revision: result.revision,
    item: result.item,
  };
}

function makeUpsertFrame(
  sessionId: string,
  result: { seq: number; revision: number; item: TimelineItem },
): TimelineUpsertEvent {
  return {
    kind: 'timeline_upsert',
    sessionId,
    seq: result.seq,
    revision: result.revision,
    item: result.item,
  };
}

function cleanAssistantText(provider: LLMProvider, raw: string): string {
  return provider === 'codex' ? stripProposedPlanEnvelope(raw) : raw;
}

function removeStreamedCompactionEcho(run: ChatRun, message: NormalizedMessage): boolean {
  const matchedKey = message.messageKey && run.streams.has(message.messageKey)
    ? message.messageKey
    : (!message.messageKey && run.activeKeylessStreamId && run.streams.has(run.activeKeylessStreamId)
      ? run.activeKeylessStreamId
      : null);
  if (!matchedKey) return false;
  run.streams.delete(matchedKey);
  if (run.activeKeylessStreamId === matchedKey) {
    run.activeKeylessStreamId = null;
  }
  const deleted = sessionTimelineDb.deleteItem(run.appSessionId, matchedKey);
  run.lastSeq = deleted.seq;
  run.revision = deleted.revision;
  return deleted.deleted;
}

function makeResetFrame(appSessionId: string): TimelineResetEvent {
  const snapshot = sessionTimelineDb.readSnapshot(appSessionId);
  return {
    kind: 'timeline_reset',
    sessionId: appSessionId,
    seq: snapshot.seq,
    revision: snapshot.revision,
    snapshot,
  };
}

function projectCompaction(run: ChatRun, message: NormalizedMessage): TimelineUpsertEvent | TimelineResetEvent | null {
  const content = message.content || '';
  const trimmed = content.trim();

  if (trimmed && run.foldedCompactionSummaries.has(trimmed)) {
    return removeStreamedCompactionEcho(run, message) ? makeResetFrame(run.appSessionId) : null;
  }
  if (run.hasCompaction && message.kind === 'text' && message.role === 'assistant' && COMPACTION_NOTICE.test(trimmed)) {
    return removeStreamedCompactionEcho(run, message) ? makeResetFrame(run.appSessionId) : null;
  }

  if (message.isCompactSummary) {
    run.hasCompaction = true;
    let removedDuplicateEcho = false;
    if (trimmed) {
      run.foldedCompactionSummaries.add(trimmed);
      const removed = sessionTimelineDb.deleteRecentAssistantWithText(run.appSessionId, trimmed);
      removedDuplicateEcho = removed.deleted;
      run.lastSeq = removed.seq;
      run.revision = removed.revision;
    }
    const last = sessionTimelineDb.getLastItem(run.appSessionId);
    if (last?.kind === 'compact' && !last.compactSummary) {
      const updated = sessionTimelineDb.updateItem(run.appSessionId, last.id, (existing) => ({
        ...existing,
        compactSummary: content,
      }));
      if (updated) {
        run.lastSeq = updated.seq;
        run.revision = updated.revision;
        return removedDuplicateEcho ? makeResetFrame(run.appSessionId) : makeUpsertFrame(run.appSessionId, updated);
      }
    }
    const inserted = sessionTimelineDb.upsertItem(run.appSessionId, {
      id: resolveTimelineItemId(message),
      kind: 'compact',
      timestamp: message.timestamp,
      content: '',
      compact: { phase: 'done' },
      compactSummary: content,
    });
    run.lastSeq = inserted.seq;
    run.revision = inserted.revision;
    return removedDuplicateEcho ? makeResetFrame(run.appSessionId) : makeUpsertFrame(run.appSessionId, inserted);
  }

  if (!message.compact) {
    return null;
  }

  run.hasCompaction = true;
  const last = sessionTimelineDb.getLastItem(run.appSessionId);
  if (last?.kind === 'compact' && (last.compact?.phase === 'running' || !last.content)) {
    const updated = sessionTimelineDb.updateItem(run.appSessionId, last.id, (existing) => ({
      ...existing,
      timestamp: message.timestamp,
      content,
      compact: message.compact as CompactionInfo,
    }));
    if (updated) {
      run.lastSeq = updated.seq;
      run.revision = updated.revision;
      return makeUpsertFrame(run.appSessionId, updated);
    }
  }

  const inserted = sessionTimelineDb.upsertItem(run.appSessionId, {
    id: resolveTimelineItemId(message),
    kind: 'compact',
    timestamp: message.timestamp,
    content,
    compact: message.compact as CompactionInfo,
  });
  run.lastSeq = inserted.seq;
  run.revision = inserted.revision;
  return makeUpsertFrame(run.appSessionId, inserted);
}

/**
 * Projects one normalized provider event into the unified SQLite timeline and
 * produces the wire frame(s) to broadcast to subscribed clients.
 */
function projectAndRecordEvent(run: ChatRun, message: NormalizedMessage): unknown | unknown[] | null {
  if (message.kind === 'complete' && run.status === 'completed') {
    return null;
  }

  if (
    message.kind === 'status'
    && message.status === 'live_input'
    && runs.get(run.appSessionId) === run
    && run.status === 'completed'
  ) {
    run.status = 'running';
    run.aborted = false;
    run.completedAt = null;
    run.turnStartSeq = run.lastSeq;
    run.reactivatedByLiveInput = true;
  }

  if (runs.get(run.appSessionId) !== run) {
    return null;
  }

  // ── Terminal run completion ──────────────────────────────────────────
  if (message.kind === 'complete') {
    const hadStreams = run.streams.size > 0;
    flushDirtyStreamsToDb(run);
    run.streams.clear();
    run.activeKeylessStreamId = null;
    run.pendingUserEchoText = null;
    const finalized = hadStreams
      ? sessionTimelineDb.finalizeStreamingItems(run.appSessionId)
      : { seq: run.lastSeq, revision: run.revision, items: [] as TimelineItem[] };
    run.lastSeq = finalized.seq;
    run.revision = finalized.revision;
    run.status = 'completed';
    run.aborted = message.aborted === true;
    run.completedAt = Date.now();
    const shouldNotifyLiveInputComplete = run.reactivatedByLiveInput && !run.aborted;
    run.reactivatedByLiveInput = false;
    evictRunLater(run);

    if (shouldNotifyLiveInputComplete) {
      onLiveInputTurnComplete?.(run.appSessionId, run.provider);
    }

    const frames: unknown[] = finalized.items.map((item) => ({
      kind: 'timeline_upsert',
      sessionId: run.appSessionId,
      seq: finalized.seq,
      revision: finalized.revision,
      item,
    } satisfies TimelineUpsertEvent));
    frames.push({
      ...message,
      sessionId: run.appSessionId,
      actualSessionId: run.appSessionId,
      seq: run.lastSeq,
    });
    return frames;
  }

  // ── Non-timeline control frames ──────────────────────────────────────
  if (message.kind === 'status') {
    if (message.text === 'token_budget' && message.tokenBudget !== undefined) {
      sessionTimelineDb.updateSyncMeta(run.appSessionId, { tokenUsage: message.tokenBudget });
    }
    if (message.historyChanged === true) {
      onHistoryChangedSignal?.(run.appSessionId, run.provider);
    }
    return { ...message, sessionId: run.appSessionId };
  }

  if (
    message.kind === 'permission_request'
    || message.kind === 'permission_resolved'
    || message.kind === 'permission_cancelled'
  ) {
    return { ...message, sessionId: run.appSessionId };
  }

  // ── Edit / rewind truncation ─────────────────────────────────────────
  if (message.kind === 'history_truncated') {
    run.streams.clear();
    run.activeKeylessStreamId = null;
    run.pendingUserEchoText = null;
    const anchorId = typeof message.anchorId === 'string' ? message.anchorId : '';
    if (anchorId) {
      sessionTimelineDb.truncateAtEditAnchor(run.appSessionId, anchorId);
    }
    const snapshot = sessionTimelineDb.readSnapshot(run.appSessionId);
    run.lastSeq = snapshot.seq;
    run.revision = snapshot.revision;
    const resetFrame: TimelineResetEvent = {
      kind: 'timeline_reset',
      sessionId: run.appSessionId,
      seq: snapshot.seq,
      revision: snapshot.revision,
      snapshot,
    };
    return resetFrame;
  }

  // ── Stream end ───────────────────────────────────────────────────────
  if (message.kind === 'stream_end') {
    const key = message.messageKey || run.activeKeylessStreamId;
    return key ? finalizeStreamItem(run, key) : null;
  }

  if (isLegacyCodexControlSignal(message)) {
    return null;
  }

  // Clear pending user echo suppression once the assistant starts producing non-user output.
  if (!(message.kind === 'text' && message.role === 'user')) {
    run.pendingUserEchoText = null;
  }

  // ── Background task status folded onto launching tool item ───────────
  if (message.kind === 'task_status') {
    if (message.taskId && message.toolUseId) {
      run.toolUseIdByTaskId.set(message.taskId, message.toolUseId);
    }
    const toolUseId = message.toolUseId ?? (message.taskId ? run.toolUseIdByTaskId.get(message.taskId) : undefined);
    const updated = toolUseId
      ? sessionTimelineDb.updateItem(run.appSessionId, `tool:${toolUseId}`, (existing) => ({
          ...existing,
          taskStatus: mergeLiveTaskStatus(existing.taskStatus, message),
        }))
      : null;
    if (updated) {
      run.lastSeq = updated.seq;
      run.revision = updated.revision;
    }
    const frames: unknown[] = [];
    if (updated) frames.push(makeUpsertFrame(run.appSessionId, updated));
    if (message.event === 'notification' || message.event === 'updated') {
      frames.push({ ...message, sessionId: run.appSessionId, seq: run.lastSeq });
    }
    return frames.length > 0 ? frames : null;
  }

  // ── Live subagent child event folded onto spawning tool item ─────────
  const parentToolUseId = typeof message.parentToolUseId === 'string' && message.parentToolUseId
    ? message.parentToolUseId
    : undefined;
  if (parentToolUseId) {
    // Skip non-foldable child events before touching SQLite.
    if (
      message.kind !== 'tool_use'
      && message.kind !== 'tool_result'
      && message.kind !== 'text'
      && message.kind !== 'thinking'
    ) {
      return null;
    }
    const updated = sessionTimelineDb.updateItem(run.appSessionId, `tool:${parentToolUseId}`, (existing) => {
      const nextActivity = appendSubagentChildMessage(existing.subagentActivity, message);
      if (!nextActivity) return null;
      return { ...existing, subagentActivity: nextActivity };
    });
    if (!updated) return null;
    run.lastSeq = updated.seq;
    run.revision = updated.revision;
    return makeUpsertFrame(run.appSessionId, updated);
  }

  // ── Streaming text delta ─────────────────────────────────────────────
  if (message.kind === 'stream_delta') {
    const rawContent = typeof message.content === 'string' ? message.content : '';
    if (!rawContent) return null;

    const itemId = message.messageKey
      || run.activeKeylessStreamId
      || (run.activeKeylessStreamId = `stream:${run.appSessionId}:${Date.now()}:${randomUUID().slice(0, 6)}`);
    const existing = run.streams.get(itemId);

    if (!existing) {
      flushDirtyStreamsToDb(run, itemId);
      const initialContent = cleanAssistantText(run.provider, rawContent);
      const persisted = sessionTimelineDb.upsertItem(run.appSessionId, {
        id: itemId,
        kind: 'assistant',
        timestamp: message.timestamp,
        content: initialContent,
        isStreaming: true,
        ...(message.model ? { model: message.model } : {}),
      });
      run.lastSeq = persisted.seq;
      run.revision = persisted.revision;
      run.streams.set(itemId, {
        itemId,
        position: persisted.item.position,
        timestamp: persisted.item.timestamp,
        content: initialContent,
        model: persisted.item.model,
        lastPersistedAt: Date.now(),
        persistedLength: initialContent.length,
      });
      return makeUpsertFrame(run.appSessionId, persisted);
    }

    let nextContent: string;
    let delta: string | null = null;
    if (message.streamSnapshot) {
      nextContent = cleanAssistantText(run.provider, rawContent);
      if (nextContent === existing.content) return null;
      if (nextContent.startsWith(existing.content)) {
        delta = nextContent.slice(existing.content.length);
      }
    } else {
      nextContent = cleanAssistantText(run.provider, existing.content + rawContent);
      if (nextContent === existing.content) return null;
      if (nextContent.startsWith(existing.content)) {
        delta = nextContent.slice(existing.content.length);
      }
    }

    existing.content = nextContent;
    if (message.model) existing.model = message.model;

    const now = Date.now();
    const shouldCheckpoint = delta === null
      || now - existing.lastPersistedAt >= STREAM_SQLITE_CHECKPOINT_MS
      || nextContent.length - existing.persistedLength >= STREAM_SQLITE_CHECKPOINT_CHARS;

    if (shouldCheckpoint) {
      const persisted = sessionTimelineDb.upsertItem(run.appSessionId, {
        id: existing.itemId,
        position: existing.position,
        kind: 'assistant',
        timestamp: existing.timestamp,
        content: existing.content,
        isStreaming: true,
        ...(existing.model ? { model: existing.model } : {}),
      });
      existing.position = persisted.item.position;
      existing.lastPersistedAt = now;
      existing.persistedLength = existing.content.length;
      run.lastSeq = persisted.seq;
      run.revision = persisted.revision;

      if (delta === null) {
        return makeUpsertFrame(run.appSessionId, persisted);
      }
      const deltaFrame: TimelineDeltaEvent = {
        kind: 'timeline_delta',
        sessionId: run.appSessionId,
        seq: persisted.seq,
        revision: persisted.revision,
        itemId: existing.itemId,
        position: existing.position,
        delta,
        timestamp: existing.timestamp,
        ...(existing.model ? { model: existing.model } : {}),
      };
      return deltaFrame;
    }

    const deltaFrame: TimelineDeltaEvent = {
      kind: 'timeline_delta',
      sessionId: run.appSessionId,
      seq: run.lastSeq,
      revision: run.revision,
      itemId: existing.itemId,
      position: existing.position,
      delta: delta!,
      timestamp: existing.timestamp,
      ...(existing.model ? { model: existing.model } : {}),
    };
    return deltaFrame;
  }

  // Flush any other dirty streams before persisting a new discrete item.
  flushDirtyStreamsToDb(run, message.kind === 'text' ? (message.messageKey || run.activeKeylessStreamId || undefined) : undefined);

  // ── Compaction (and folded summary/ack dedupe) ───────────────────────
  const trimmedAssistantText = message.kind === 'text' && message.role === 'assistant'
    ? (message.content || '').trim()
    : '';
  if (
    message.compact
    || message.isCompactSummary
    || (trimmedAssistantText && run.foldedCompactionSummaries.has(trimmedAssistantText))
    || (run.hasCompaction && trimmedAssistantText && COMPACTION_NOTICE.test(trimmedAssistantText))
  ) {
    return projectCompaction(run, message);
  }

  // ── Tool use ─────────────────────────────────────────────────────────
  if (message.kind === 'tool_use') {
    // Codex transitions a streamed `<proposed_plan>` assistant item into an
    // `ExitPlanMode` tool call sharing the same `messageKey`. Retire the
    // streamed assistant row first so the plan is never rendered twice.
    let resetNeeded = false;
    if (message.messageKey && run.streams.has(message.messageKey)) {
      run.streams.delete(message.messageKey);
      const removed = sessionTimelineDb.deleteItem(run.appSessionId, message.messageKey);
      run.lastSeq = removed.seq;
      run.revision = removed.revision;
      resetNeeded = removed.deleted;
    }

    const checklistStep = run.checklist.normalizeToolUse(message);
    if (checklistStep.skip) return null;

    const normalizedToolMsg = checklistStep.msg.toolName === 'AskUserQuestion' || checklistStep.msg.toolName === 'request_user_input'
      ? (prepareTranscriptMessages([{ ...checklistStep.msg }])[0] ?? checklistStep.msg)
      : checklistStep.msg;

    const built = buildToolTimelineItem(normalizedToolMsg, 0);
    // Preserve already-folded toolResult / subagentActivity / taskStatus when
    // Codex or Antigravity emits repeated `tool_use` progress snapshots for the same toolId.
    const persisted = sessionTimelineDb.upsertItem(run.appSessionId, built, (existing, incoming) => ({
      ...incoming,
      toolResult: incoming.toolResult ?? existing.toolResult ?? null,
      subagent: incoming.subagent ?? existing.subagent,
      subagentActivity: incoming.subagentActivity?.length ? incoming.subagentActivity : existing.subagentActivity,
      workflow: incoming.workflow ?? existing.workflow,
      taskStatus: incoming.taskStatus ?? existing.taskStatus,
    }));
    run.lastSeq = persisted.seq;
    run.revision = persisted.revision;

    if (resetNeeded) {
      const snapshot = sessionTimelineDb.readSnapshot(run.appSessionId);
      return {
        kind: 'timeline_reset',
        sessionId: run.appSessionId,
        seq: snapshot.seq,
        revision: snapshot.revision,
        snapshot,
      } satisfies TimelineResetEvent;
    }
    return makeUpsertFrame(run.appSessionId, persisted);
  }

  // ── Tool result folded onto owning tool item ─────────────────────────
  if (message.kind === 'tool_result') {
    if (message.toolId) {
      const updated = sessionTimelineDb.updateItem(run.appSessionId, `tool:${message.toolId}`, (existing) => {
        const nextResult = {
          content: formatToolResultContent(message.content ?? ''),
          isError: Boolean(message.isError),
          ...(message.toolUseResult !== undefined
            ? { toolUseResult: truncateNestedOutput(message.toolUseResult) }
            : {}),
        };
        let nextToolInput = existing.toolInput;
        let nextToolName = existing.toolName;
        if (existing.toolName === 'AskUserQuestion' || existing.toolName === 'request_user_input') {
          const [unified] = prepareTranscriptMessages([{
            id: existing.id,
            sessionId: run.appSessionId,
            timestamp: existing.timestamp,
            provider: run.provider,
            kind: 'tool_use',
            toolId: existing.toolId,
            toolName: existing.toolName,
            toolInput: existing.toolInput,
            toolResult: nextResult,
          }]);
          if (unified) {
            nextToolName = unified.toolName;
            nextToolInput = unified.toolInput;
          }
        } else if (existing.toolName === 'TodoWrite' && message.toolUseResult !== undefined) {
          nextToolInput = run.checklist.applyTaskResult(existing, message.toolUseResult);
        }

        // Preserve `in_progress` when Codex streams incremental command output deltas.
        const keepInProgress = existing.toolStatus === 'in_progress'
          && run.provider === 'codex'
          && message.isFinal !== true
          && !nextResult.isError;

        return {
          ...existing,
          toolName: nextToolName,
          toolInput: nextToolInput,
          toolResult: nextResult,
          toolStatus: keepInProgress ? 'in_progress' : (nextResult.isError ? 'failed' : 'completed'),
        };
      });
      if (updated) {
        run.lastSeq = updated.seq;
        run.revision = updated.revision;
        return makeUpsertFrame(run.appSessionId, updated);
      }
    }

    // Orphan tool_result fallback (matches batch `foldNormalizedMessagesToTimelineItems`).
    const formatted = formatToolResultContent(message.content ?? '');
    if (formatted.trim()) {
      const persisted = sessionTimelineDb.upsertItem(run.appSessionId, {
        id: resolveTimelineItemId(message),
        kind: 'assistant',
        timestamp: message.timestamp,
        content: formatted,
      });
      run.lastSeq = persisted.seq;
      run.revision = persisted.revision;
      return makeUpsertFrame(run.appSessionId, persisted);
    }
    return null;
  }

  // ── Thinking ─────────────────────────────────────────────────────────
  if (message.kind === 'thinking') {
    const text = message.content || '';
    if (!text.trim()) return null;
    const persisted = sessionTimelineDb.upsertItem(run.appSessionId, {
      id: resolveTimelineItemId(message),
      kind: 'thinking',
      timestamp: message.timestamp,
      content: text,
      ...(message.forkAnchorId ? { forkAnchorId: message.forkAnchorId } : {}),
    });
    run.lastSeq = persisted.seq;
    run.revision = persisted.revision;
    return makeUpsertFrame(run.appSessionId, persisted);
  }

  // ── Error ────────────────────────────────────────────────────────────
  if (message.kind === 'error') {
    const persisted = sessionTimelineDb.upsertItem(run.appSessionId, {
      id: resolveTimelineItemId(message),
      kind: 'error',
      timestamp: message.timestamp,
      content: message.content || 'Error',
    });
    run.lastSeq = persisted.seq;
    run.revision = persisted.revision;
    return makeUpsertFrame(run.appSessionId, persisted);
  }

  // ── Task notification ────────────────────────────────────────────────
  if (message.kind === 'task_notification') {
    const persisted = sessionTimelineDb.upsertItem(run.appSessionId, {
      id: resolveTimelineItemId(message),
      kind: 'assistant',
      timestamp: message.timestamp,
      content: message.summary || message.content || 'Background task finished',
      isTaskNotification: true,
      taskNotificationStatus: message.status || 'completed',
    });
    run.lastSeq = persisted.seq;
    run.revision = persisted.revision;
    return makeUpsertFrame(run.appSessionId, persisted);
  }

  // ── User or Assistant text ───────────────────────────────────────────
  if (message.kind === 'text') {
    if (message.role === 'user') {
      const cleaned = message.runtimeContextStripped
        ? (message.content || '')
        : stripRuntimeInstructions(message.content || '');
      const parsedNotification = parseTaskNotificationBlock(cleaned);
      if (parsedNotification) {
        const baseId = resolveTimelineItemId(message);
        const frames: TimelineUpsertEvent[] = [];
        const notice = sessionTimelineDb.upsertItem(run.appSessionId, {
          id: baseId,
          kind: 'assistant',
          timestamp: message.timestamp,
          content: parsedNotification.summary,
          isTaskNotification: true,
          taskNotificationStatus: parsedNotification.status,
        });
        run.lastSeq = notice.seq;
        run.revision = notice.revision;
        frames.push(makeUpsertFrame(run.appSessionId, notice));
        if (parsedNotification.result) {
          const body = sessionTimelineDb.upsertItem(run.appSessionId, {
            id: `${baseId}:result`,
            kind: 'assistant',
            timestamp: message.timestamp,
            content: parsedNotification.result,
          });
          run.lastSeq = body.seq;
          run.revision = body.revision;
          frames.push(makeUpsertFrame(run.appSessionId, body));
        }
        return frames;
      }

      if (run.pendingUserEchoText !== null && cleaned.trim() === run.pendingUserEchoText) {
        run.pendingUserEchoText = null;
        return null;
      }

      const images = Array.isArray(message.images) && message.images.length > 0 ? message.images : undefined;
      const files = Array.isArray(message.files) && message.files.length > 0 ? message.files : undefined;
      if (!cleaned && !images && !files && !message.displayText) return null;

      const persisted = sessionTimelineDb.upsertItem(run.appSessionId, {
        id: resolveTimelineItemId(message),
        kind: 'user',
        timestamp: message.timestamp,
        content: cleaned,
        ...(images ? { images } : {}),
        ...(files ? { files } : {}),
        ...(message.transcriptAnchorId ? { editAnchorId: message.transcriptAnchorId } : {}),
        ...(message.forkAnchorId ? { forkAnchorId: message.forkAnchorId } : {}),
        ...(message.displayText ? { displayText: message.displayText } : {}),
        ...(message.commandName ? { commandName: message.commandName } : {}),
        ...(message.commandMessage ? { commandMessage: message.commandMessage } : {}),
        ...(message.commandArgs ? { commandArgs: message.commandArgs } : {}),
        ...(message.isLocalCommand ? { isLocalCommand: true } : {}),
      });
      run.lastSeq = persisted.seq;
      run.revision = persisted.revision;
      return makeUpsertFrame(run.appSessionId, persisted);
    }

    // Assistant text
    const matchedStreamKey = message.messageKey && run.streams.has(message.messageKey)
      ? message.messageKey
      : (!message.messageKey && run.activeKeylessStreamId && run.streams.has(run.activeKeylessStreamId)
        ? run.activeKeylessStreamId
        : null);
    const stream = matchedStreamKey ? run.streams.get(matchedStreamKey) : undefined;
    if (matchedStreamKey) {
      run.streams.delete(matchedStreamKey);
      if (run.activeKeylessStreamId === matchedStreamKey) {
        run.activeKeylessStreamId = null;
      }
    }

    const content = cleanAssistantText(run.provider, message.content || '');
    if (!content && !message.displayText) return null;

    const persisted = sessionTimelineDb.upsertItem(run.appSessionId, {
      id: stream?.itemId ?? resolveTimelineItemId(message),
      ...(stream ? { position: stream.position } : {}),
      kind: 'assistant',
      timestamp: stream?.timestamp ?? message.timestamp,
      content,
      ...(message.model ?? stream?.model ? { model: message.model ?? stream?.model } : {}),
      ...(message.forkAnchorId ? { forkAnchorId: message.forkAnchorId } : {}),
      ...(message.displayText ? { displayText: message.displayText } : {}),
      ...(message.isLocalCommandStdout ? { isLocalCommandStdout: true } : {}),
      ...(message.memoryCitations?.length ? { memoryCitations: message.memoryCitations } : {}),
    });
    run.lastSeq = persisted.seq;
    run.revision = persisted.revision;
    return makeUpsertFrame(run.appSessionId, persisted);
  }

  return null;
}

function recordProviderSessionId(run: ChatRun, providerSessionId: string): void {
  if (!providerSessionId || run.providerSessionId === providerSessionId) {
    return;
  }

  try {
    sessionsDb.assignProviderSessionId(run.appSessionId, providerSessionId);
    run.providerSessionId = providerSessionId;
    void broadcastSessionUpserted(run.appSessionId).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ChatRunRegistry] Failed to broadcast canonical session mapping', {
        appSessionId: run.appSessionId,
        providerSessionId,
        error: message,
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[ChatRunRegistry] Failed to persist provider session id mapping', {
      appSessionId: run.appSessionId,
      providerSessionId,
      error: message,
    });
    throw error;
  }
}

/**
 * Registry of live provider runs and session subscribers keyed by app session id.
 *
 * Used by WebSocket (`chat-websocket.service.ts`), Providers (`sessions.service.ts`,
 * `provider-runtime.service.ts`), and Agent routes (`agent.routes.ts`).
 */
export const chatRunRegistry = {
  setRetentionGuard(guard: (appSessionId: string) => boolean): void {
    retainCompletedRun = guard;
  },

  /** Registers post-turn and history-changed hooks owned by the chat gateway. */
  setLifecycleHooks(hooks: {
    onLiveInputTurnComplete?: (appSessionId: string, provider: LLMProvider) => void;
    onHistoryChanged?: (appSessionId: string, provider: LLMProvider) => void;
  }): void {
    onLiveInputTurnComplete = hooks.onLiveInputTurnComplete ?? null;
    onHistoryChangedSignal = hooks.onHistoryChanged ?? null;
  },

  startRun(input: {
    appSessionId: string;
    provider: LLMProvider;
    providerSessionId: string | null;
    connection: RealtimeClientConnection | null;
    userId: string | number | null;
  }): ChatRun | null {
    const existing = runs.get(input.appSessionId);
    if (existing && existing.status === 'running') {
      return null;
    }

    const cursor = sessionTimelineDb.getCursor(input.appSessionId);
    const run: ChatRun = {
      appSessionId: input.appSessionId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      status: 'running',
      aborted: false,
      lastSeq: cursor.seq,
      revision: cursor.revision,
      turnStartSeq: cursor.seq,
      streams: new Map(),
      activeKeylessStreamId: null,
      toolUseIdByTaskId: new Map(),
      pendingUserEchoText: null,
      checklist: createLiveChecklistTracker(),
      hasCompaction: false,
      foldedCompactionSummaries: new Set(),
      reactivatedByLiveInput: false,
      writer: null as unknown as ChatSessionWriter,
      startedAt: Date.now(),
      completedAt: null,
    };

    run.writer = new ChatSessionWriter({
      connection: input.connection,
      userId: input.userId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      onProviderSessionId: (providerSessionId) => {
        recordProviderSessionId(run, providerSessionId);
      },
      projectOutboundEvent: (message) => projectAndRecordEvent(run, message),
    });

    const subscribers = sessionSubscribers.get(input.appSessionId);
    if (subscribers) {
      for (const subscriber of subscribers) {
        if (subscriber.readyState === WS_OPEN_STATE) {
          run.writer.updateWebSocket(subscriber);
        } else {
          subscribers.delete(subscriber);
        }
      }
    }
    if (existing) {
      for (const subscriber of existing.writer.listOpenConnections()) {
        run.writer.updateWebSocket(subscriber);
      }
    }

    runs.set(input.appSessionId, run);
    return run;
  },

  /**
   * Immediately persists a user prompt into `session_timeline_items` and
   * broadcasts `timeline_upsert` to all subscribed clients under one canonical id.
   */
  recordUserTurn(
    appSessionId: string,
    input: {
      id?: string;
      content: string;
      images?: unknown[];
      files?: unknown[];
      timestamp?: string;
    },
  ): TimelineUpsertEvent {
    const itemId = input.id && input.id.trim() ? input.id.trim() : `user:${randomUUID()}`;
    const images = input.images && input.images.length > 0 ? input.images : undefined;
    const files = input.files && input.files.length > 0 ? input.files : undefined;
    const persisted = sessionTimelineDb.upsertItem(appSessionId, {
      id: itemId,
      kind: 'user',
      timestamp: input.timestamp ?? new Date().toISOString(),
      content: input.content,
      ...(images ? { images } : {}),
      ...(files ? { files } : {}),
    });

    const run = runs.get(appSessionId);
    if (run) {
      run.lastSeq = persisted.seq;
      run.revision = persisted.revision;
      const trimmed = input.content.trim();
      run.pendingUserEchoText = trimmed.length > 0 ? trimmed : null;
    }

    const frame = makeUpsertFrame(appSessionId, persisted);
    this.broadcastToSession(appSessionId, frame);
    return frame;
  },

  /** Removes a previously recorded optimistic user turn when live steer fails. */
  rollbackUserTurn(appSessionId: string, itemId: string): void {
    const deleted = sessionTimelineDb.deleteItem(appSessionId, itemId);
    if (!deleted.deleted) return;
    const run = runs.get(appSessionId);
    if (run) {
      run.lastSeq = deleted.seq;
      run.revision = deleted.revision;
      run.pendingUserEchoText = null;
    }
    const snapshot = sessionTimelineDb.readSnapshot(appSessionId);
    this.broadcastToSession(appSessionId, {
      kind: 'timeline_reset',
      sessionId: appSessionId,
      seq: snapshot.seq,
      revision: snapshot.revision,
      snapshot,
    } satisfies TimelineResetEvent);
  },

  /** Flushes any coalesced or uncheckpointed streaming text to SQLite before reads/replays. */
  flushSessionStreams(appSessionId: string): void {
    const run = runs.get(appSessionId);
    if (!run) return;
    run.writer.flush();
    flushDirtyStreamsToDb(run);
  },

  getCursor(appSessionId: string): { seq: number; revision: number } {
    return sessionTimelineDb.getCursor(appSessionId);
  },

  getRun(appSessionId: string): ChatRun | undefined {
    return runs.get(appSessionId);
  },

  isProcessing(appSessionId: string): boolean {
    return runs.get(appSessionId)?.status === 'running';
  },

  listRunningRuns(): Array<{
    sessionId: string;
    provider: LLMProvider;
    startedAt: number;
    lastSeq: number;
  }> {
    return Array.from(runs.values())
      .filter((run) => run.status === 'running')
      .map((run) => ({
        sessionId: run.appSessionId,
        provider: run.provider,
        startedAt: run.startedAt,
        lastSeq: run.lastSeq,
      }));
  },

  subscribeConnection(
    appSessionId: string,
    connection: RealtimeClientConnection,
    attachExistingRun = true,
  ): void {
    let set = sessionSubscribers.get(appSessionId);
    if (!set) {
      set = new Set();
      sessionSubscribers.set(appSessionId, set);
    }
    set.add(connection);
    if (attachExistingRun) {
      runs.get(appSessionId)?.writer.updateWebSocket(connection);
    }
  },

  unsubscribeConnection(connection: RealtimeClientConnection): void {
    for (const [sessionId, set] of sessionSubscribers) {
      set.delete(connection);
      if (set.size === 0) sessionSubscribers.delete(sessionId);
    }
    for (const run of runs.values()) {
      run.writer.removeWebSocket(connection);
    }
  },

  /** Backward-compatible alias for tests attaching a socket to an active run. */
  attachConnection(appSessionId: string, connection: RealtimeClientConnection): boolean {
    this.subscribeConnection(appSessionId, connection);
    return runs.has(appSessionId);
  },

  /** Broadcasts one frame to every open socket watching `appSessionId`. */
  broadcastToSession(appSessionId: string, frame: unknown): void {
    const payload = JSON.stringify(frame);
    const targets = new Set<RealtimeClientConnection>();
    const subscribers = sessionSubscribers.get(appSessionId);
    if (subscribers) {
      for (const connection of subscribers) {
        if (connection.readyState === WS_OPEN_STATE) targets.add(connection);
        else subscribers.delete(connection);
      }
    }
    const run = runs.get(appSessionId);
    if (run) {
      for (const connection of run.writer.listOpenConnections()) {
        targets.add(connection);
      }
    }
    for (const connection of targets) {
      try {
        connection.send(payload);
      } catch {
        subscribers?.delete(connection);
        run?.writer.removeWebSocket(connection);
      }
    }
  },

  completeRun(appSessionId: string, opts: { exitCode: number; aborted?: boolean }): void {
    const run = runs.get(appSessionId);
    if (!run || run.status !== 'running') {
      return;
    }
    run.writer.sendComplete(opts);
  },

  completeRunIfCurrent(run: ChatRun, opts: { exitCode: number; aborted?: boolean }): void {
    if (runs.get(run.appSessionId) !== run || run.status !== 'running') {
      return;
    }
    run.writer.sendComplete(opts);
  },

  clearAll(): void {
    runs.clear();
    sessionSubscribers.clear();
  },
};
