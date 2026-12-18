import { useCallback, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type {
  SessionTimelineRequestOptions,
  TimelineItem,
  TimelineSnapshot,
} from '@/shared/types';

type TimelineSlotStatus = 'idle' | 'loading' | 'error';

type SessionTimelineSlot = {
  itemsById: Map<string, TimelineItem>;
  orderedItems: TimelineItem[];
  seq: number;
  revision: number;
  hasMore: boolean;
  oldestPosition: number | null;
  total: number;
  tokenUsage: unknown;
  status: TimelineSlotStatus;
  loaded: boolean;
  fetchedAt: number;
  inFlightLatest: Promise<SessionTimelineSlot> | null;
  inFlightOlder: Promise<{ slot: SessionTimelineSlot; prependedCount: number }> | null;
};

const EMPTY_ITEMS: TimelineItem[] = [];
const TIMELINE_REQUEST_TIMEOUT_MS = 30_000;

function createEmptySlot(): SessionTimelineSlot {
  return {
    itemsById: new Map(),
    orderedItems: EMPTY_ITEMS,
    seq: 0,
    revision: 0,
    hasMore: false,
    oldestPosition: null,
    total: 0,
    tokenUsage: undefined,
    status: 'idle',
    loaded: false,
    fetchedAt: 0,
    inFlightLatest: null,
    inFlightOlder: null,
  };
}

function isSameItem(a: TimelineItem, b: TimelineItem): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id
    || a.position !== b.position
    || a.kind !== b.kind
    || a.timestamp !== b.timestamp
    || a.content !== b.content
    || a.isStreaming !== b.isStreaming
    || a.toolName !== b.toolName
    || a.toolId !== b.toolId
    || a.toolStatus !== b.toolStatus
    || a.editAnchorId !== b.editAnchorId
    || a.forkAnchorId !== b.forkAnchorId
    || a.model !== b.model
    || a.displayText !== b.displayText
    || a.compactSummary !== b.compactSummary
    || a.compact?.phase !== b.compact?.phase
    || a.isTaskNotification !== b.isTaskNotification
    || a.taskNotificationStatus !== b.taskNotificationStatus
    || a.toolResult?.isError !== b.toolResult?.isError
    || a.toolResult?.content !== b.toolResult?.content
    || a.taskStatus?.status !== b.taskStatus?.status
    || a.taskStatus?.summary !== b.taskStatus?.summary
    || a.taskStatus?.usage?.toolUses !== b.taskStatus?.usage?.toolUses
    || a.taskStatus?.usage?.totalTokens !== b.taskStatus?.usage?.totalTokens
    || a.taskStatus?.agents?.length !== b.taskStatus?.agents?.length
    || a.subagent?.status !== b.subagent?.status
    || a.subagentActivity?.length !== b.subagentActivity?.length
    || a.workflow?.status !== b.workflow?.status
    || a.workflow?.agents?.length !== b.workflow?.agents?.length
    || a.images?.length !== b.images?.length
    || a.files?.length !== b.files?.length
    || a.memoryCitations?.length !== b.memoryCitations?.length
  ) {
    return false;
  }
  // Common case for plain text / thinking / settled tool rows with no nested diffs.
  if (
    a.toolInput === b.toolInput
    && a.toolResult?.toolUseResult === b.toolResult?.toolUseResult
    && a.subagentActivity === b.subagentActivity
    && a.taskStatus === b.taskStatus
    && a.workflow === b.workflow
    && a.images === b.images
    && a.files === b.files
  ) {
    return true;
  }
  // For fresh HTTP snapshots carrying cloned nested structures, compare only the
  // small structural fields instead of serializing megabyte toolResult strings.
  if (a.toolInput !== b.toolInput && JSON.stringify(a.toolInput) !== JSON.stringify(b.toolInput)) {
    return false;
  }
  if (
    a.subagentActivity !== b.subagentActivity
    && JSON.stringify(a.subagentActivity) !== JSON.stringify(b.subagentActivity)
  ) {
    return false;
  }
  if (a.taskStatus !== b.taskStatus && JSON.stringify(a.taskStatus) !== JSON.stringify(b.taskStatus)) {
    return false;
  }
  if (a.workflow !== b.workflow && JSON.stringify(a.workflow) !== JSON.stringify(b.workflow)) {
    return false;
  }
  return true;
}

function retainIdentities(previousById: Map<string, TimelineItem>, incoming: TimelineItem[]): {
  itemsById: Map<string, TimelineItem>;
  orderedItems: TimelineItem[];
} {
  const nextById = new Map<string, TimelineItem>();
  const ordered: TimelineItem[] = [];
  for (const item of incoming) {
    const prev = previousById.get(item.id);
    const stable = prev && isSameItem(prev, item) ? prev : item;
    nextById.set(stable.id, stable);
    ordered.push(stable);
  }
  return { itemsById: nextById, orderedItems: ordered };
}

function insertOrderedItem(ordered: TimelineItem[], nextItem: TimelineItem): TimelineItem[] {
  const len = ordered.length;
  if (len === 0) return [nextItem];

  // Fast path 1: updating the tail item (99% of streaming/live updates).
  const last = ordered[len - 1];
  if (last.id === nextItem.id) {
    const copy = ordered.slice();
    copy[len - 1] = nextItem;
    return copy;
  }

  // Fast path 2: appending a newer item at the end.
  if (nextItem.position > last.position) {
    return [...ordered, nextItem];
  }

  // Replace existing item in-place if present.
  const existingIdx = ordered.findIndex((item) => item.id === nextItem.id);
  if (existingIdx >= 0) {
    const copy = ordered.slice();
    copy[existingIdx] = nextItem;
    if (copy[existingIdx].position !== ordered[existingIdx].position) {
      copy.sort((a, b) => a.position - b.position);
    }
    return copy;
  }

  // Binary insert by position.
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ordered[mid].position <= nextItem.position) lo = mid + 1;
    else hi = mid;
  }
  return [...ordered.slice(0, lo), nextItem, ...ordered.slice(lo)];
}

async function requestTimelineSnapshot(
  sessionId: string,
  params: SessionTimelineRequestOptions = {},
): Promise<TimelineSnapshot> {
  const response = await api.providers.sessionTimeline(sessionId, params, {
    signal: AbortSignal.timeout(TIMELINE_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const body = await response.json();
  return (body?.data ?? body) as TimelineSnapshot;
}

/**
 * Single-source-of-truth client timeline store keyed by session id; consumed by
 * ChatInterface, useChatSessionState, and useChatRealtimeHandlers.
 *
 * Replaces dual-source server/realtime merging and reconciliation heuristics:
 * every session holds one ordered list of canonical `TimelineItem`s populated
 * by bounded HTTP snapshots and updated in-place by `timeline_upsert`,
 * `timeline_delta`, and `timeline_reset` WebSocket frames.
 */
export function useTimelineStore() {
  const slotsRef = useRef(new Map<string, SessionTimelineSlot>());
  const activeSessionIdRef = useRef<string | null>(null);
  // Monotonic render trigger bumped only when the currently viewed session mutates.
  const [, setVersion] = useState(0);

  const notify = useCallback((sessionId: string) => {
    if (sessionId === activeSessionIdRef.current) {
      setVersion((v) => v + 1);
    }
  }, []);

  const getSlot = useCallback((sessionId: string): SessionTimelineSlot => {
    let slot = slotsRef.current.get(sessionId);
    if (!slot) {
      slot = createEmptySlot();
      slotsRef.current.set(sessionId, slot);
    }
    return slot;
  }, []);

  const setActiveSession = useCallback((sessionId: string | null) => {
    activeSessionIdRef.current = sessionId;
  }, []);

  const applySnapshotToSlot = useCallback((
    slot: SessionTimelineSlot,
    snapshot: TimelineSnapshot,
    options: { preserveStreamingTail?: boolean; preserveOlderPrefix?: boolean } = {},
  ) => {
    const incomingItems = options.preserveStreamingTail
      ? snapshot.items.map((item) => {
          const prev = slot.itemsById.get(item.id);
          if (
            prev?.isStreaming
            && item.isStreaming
            && (prev.content?.length ?? 0) > (item.content?.length ?? 0)
            && prev.content?.startsWith(item.content ?? '')
          ) {
            return prev;
          }
          return item;
        })
      : snapshot.items;

    const { itemsById, orderedItems } = retainIdentities(slot.itemsById, incomingItems);
    if (options.preserveOlderPrefix && !slot.hasMore && snapshot.hasMore && slot.orderedItems.length > 0) {
      const snapshotOldest = orderedItems[0]?.position ?? Number.POSITIVE_INFINITY;
      const olderPrefix: TimelineItem[] = [];
      for (const prev of slot.orderedItems) {
        if (prev.position < snapshotOldest && !itemsById.has(prev.id)) {
          itemsById.set(prev.id, prev);
          olderPrefix.push(prev);
        }
      }
      slot.itemsById = itemsById;
      slot.orderedItems = olderPrefix.length > 0 ? [...olderPrefix, ...orderedItems] : orderedItems;
      slot.hasMore = false;
      slot.oldestPosition = slot.orderedItems[0]?.position ?? snapshot.oldestPosition;
    } else {
      slot.itemsById = itemsById;
      slot.orderedItems = orderedItems;
      slot.hasMore = snapshot.hasMore;
      slot.oldestPosition = snapshot.oldestPosition;
    }
    slot.seq = snapshot.seq;
    slot.revision = snapshot.revision;
    slot.total = Math.max(snapshot.total, slot.orderedItems.length);
    if (snapshot.tokenUsage !== undefined) {
      slot.tokenUsage = snapshot.tokenUsage;
    }
    slot.status = 'idle';
    slot.loaded = true;
    slot.fetchedAt = Date.now();
  }, []);

  const fetchLatest = useCallback(async (
    sessionId: string,
    params: SessionTimelineRequestOptions = {},
  ): Promise<SessionTimelineSlot> => {
    const slot = getSlot(sessionId);
    if (slot.inFlightLatest && !params.full && !params.sync) {
      return slot.inFlightLatest;
    }

    if (!slot.loaded) {
      slot.status = 'loading';
      notify(sessionId);
    }

    let request: Promise<SessionTimelineSlot> | null = null;
    request = (async () => {
      try {
        const snapshot = await requestTimelineSnapshot(sessionId, params);
        // Ignore a stale HTTP response from an older revision or older seq on the same revision.
        if (slot.revision > 0 && snapshot.revision < slot.revision) {
          slot.status = 'idle';
          notify(sessionId);
          return slot;
        }
        const sameRevision = slot.revision > 0 && snapshot.revision === slot.revision;
        if (sameRevision && slot.loaded && !params.full && !params.sync && snapshot.seq < slot.seq) {
          slot.status = 'idle';
          notify(sessionId);
          return slot;
        }
        applySnapshotToSlot(slot, snapshot, {
          preserveStreamingTail: sameRevision && snapshot.seq <= slot.seq,
          preserveOlderPrefix: sameRevision && !params.full,
        });
        notify(sessionId);
        return slot;
      } catch (error) {
        console.error(`[TimelineStore] fetchLatest failed for ${sessionId}:`, error);
        slot.status = 'error';
        notify(sessionId);
        if (params.full) {
          throw error;
        }
        return slot;
      } finally {
        if (slot.inFlightLatest === request) {
          slot.inFlightLatest = null;
        }
      }
    })();

    if (!params.full && !params.sync) {
      slot.inFlightLatest = request;
    }
    return request;
  }, [applySnapshotToSlot, getSlot, notify]);

  const fetchOlder = useCallback(async (
    sessionId: string,
  ): Promise<{ slot: SessionTimelineSlot; prependedCount: number }> => {
    const slot = getSlot(sessionId);
    if (!slot.hasMore || slot.oldestPosition === null) {
      return { slot, prependedCount: 0 };
    }
    if (slot.inFlightOlder) {
      return slot.inFlightOlder;
    }

    const cursorPosition = slot.oldestPosition;
    const expectedRevision = slot.revision;

    let request: Promise<{ slot: SessionTimelineSlot; prependedCount: number }> | null = null;
    request = (async () => {
      try {
        const page = await requestTimelineSnapshot(sessionId, { before: cursorPosition });
        if (page.revision !== expectedRevision) {
          // Timeline was edited/replaced while paging: reload latest snapshot cleanly.
          await fetchLatest(sessionId);
          return { slot, prependedCount: 0 };
        }

        let prependedCount = 0;
        const mergedById = new Map(slot.itemsById);
        const olderFresh: TimelineItem[] = [];
        for (const item of page.items) {
          if (!mergedById.has(item.id)) {
            mergedById.set(item.id, item);
            olderFresh.push(item);
            prependedCount += 1;
          }
        }

        if (olderFresh.length > 0) {
          const combined = [...olderFresh, ...slot.orderedItems];
          combined.sort((a, b) => a.position - b.position);
          slot.itemsById = mergedById;
          slot.orderedItems = combined;
        }
        slot.hasMore = page.hasMore;
        slot.oldestPosition = slot.orderedItems[0]?.position ?? page.oldestPosition;
        slot.total = Math.max(slot.total, page.total);
        if (page.tokenUsage !== undefined) {
          slot.tokenUsage = page.tokenUsage;
        }
        notify(sessionId);
        return { slot, prependedCount };
      } catch (error) {
        console.error(`[TimelineStore] fetchOlder failed for ${sessionId}:`, error);
        return { slot, prependedCount: 0 };
      } finally {
        if (slot.inFlightOlder === request) {
          slot.inFlightOlder = null;
        }
      }
    })();

    slot.inFlightOlder = request;
    return request;
  }, [fetchLatest, getSlot, notify]);

  const applyReset = useCallback((sessionId: string, snapshot: TimelineSnapshot) => {
    const slot = getSlot(sessionId);
    if (slot.revision > 0 && snapshot.revision < slot.revision) {
      return;
    }
    if (slot.revision > 0 && snapshot.revision === slot.revision && snapshot.seq < slot.seq) {
      return;
    }
    applySnapshotToSlot(slot, snapshot);
    notify(sessionId);
  }, [applySnapshotToSlot, getSlot, notify]);

  const applyUpsert = useCallback((
    sessionId: string,
    item: TimelineItem,
    seq: number,
    revision: number,
  ) => {
    const slot = getSlot(sessionId);
    if (slot.revision > 0 && revision < slot.revision) {
      return;
    }
    if (revision > slot.revision) {
      slot.revision = revision;
    }
    if (seq > slot.seq) {
      slot.seq = seq;
    }

    const existing = slot.itemsById.get(item.id);
    if (existing && isSameItem(existing, item)) {
      return;
    }

    slot.itemsById.set(item.id, item);
    slot.orderedItems = insertOrderedItem(slot.orderedItems, item);
    slot.oldestPosition = slot.orderedItems[0]?.position ?? slot.oldestPosition;
    slot.total = Math.max(slot.total, slot.orderedItems.length);
    slot.loaded = true;
    notify(sessionId);
  }, [getSlot, notify]);

  const applyDelta = useCallback((
    sessionId: string,
    payload: {
      itemId: string;
      position?: number;
      delta: string;
      timestamp: string;
      model?: string;
      seq: number;
      revision: number;
    },
  ) => {
    if (!payload.delta) return;
    const slot = getSlot(sessionId);
    if (slot.revision > 0 && payload.revision < slot.revision) {
      return;
    }
    if (payload.revision > slot.revision) {
      slot.revision = payload.revision;
    }
    if (payload.seq > slot.seq) {
      slot.seq = payload.seq;
    }

    const existing = slot.itemsById.get(payload.itemId);
    const lastPos = slot.orderedItems[slot.orderedItems.length - 1]?.position ?? 0;
    const resolvedPosition = typeof payload.position === 'number' && payload.position > 0
      ? payload.position
      : lastPos + 1;
    const updated: TimelineItem = existing
      ? {
          ...existing,
          content: `${existing.content ?? ''}${payload.delta}`,
          isStreaming: true,
          ...(payload.model ? { model: payload.model } : {}),
        }
      : {
          id: payload.itemId,
          position: resolvedPosition,
          kind: 'assistant',
          timestamp: payload.timestamp,
          content: payload.delta,
          isStreaming: true,
          ...(payload.model ? { model: payload.model } : {}),
        };

    slot.itemsById.set(updated.id, updated);
    slot.orderedItems = insertOrderedItem(slot.orderedItems, updated);
    slot.oldestPosition = slot.orderedItems[0]?.position ?? slot.oldestPosition;
    slot.total = Math.max(slot.total, slot.orderedItems.length);
    slot.loaded = true;
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Inserts an optimistic item (e.g. a sent user message carrying the exact
   * `clientMessageId` sent to `chat.send`, or a local slash-command response).
   * If the server's `timeline_upsert` has already arrived for `input.id`, it
   * is kept intact so server position and anchors are never clobbered.
   */
  const addLocalItem = useCallback((
    sessionId: string,
    input: Omit<TimelineItem, 'position'>,
  ) => {
    const slot = getSlot(sessionId);
    if (slot.itemsById.has(input.id)) {
      return;
    }
    const lastPos = slot.orderedItems[slot.orderedItems.length - 1]?.position ?? 0;
    const item: TimelineItem = { ...input, position: lastPos + 1 };
    slot.itemsById.set(item.id, item);
    slot.orderedItems = insertOrderedItem(slot.orderedItems, item);
    slot.oldestPosition = slot.orderedItems[0]?.position ?? slot.oldestPosition;
    slot.total = Math.max(slot.total, slot.orderedItems.length);
    notify(sessionId);
  }, [getSlot, notify]);

  const finalizeStreaming = useCallback((sessionId: string) => {
    const slot = slotsRef.current.get(sessionId);
    if (!slot) return;
    let changed = false;
    const nextOrdered = slot.orderedItems.map((item) => {
      if (!item.isStreaming) return item;
      changed = true;
      const { isStreaming: _dropped, ...settled } = item;
      slot.itemsById.set(settled.id, settled);
      return settled;
    });
    if (changed) {
      slot.orderedItems = nextOrdered;
      notify(sessionId);
    }
  }, [notify]);

  const updateTokenUsage = useCallback((sessionId: string, tokenUsage: unknown) => {
    const slot = getSlot(sessionId);
    slot.tokenUsage = tokenUsage;
    notify(sessionId);
  }, [getSlot, notify]);

  const getItems = useCallback((sessionId: string): TimelineItem[] => {
    return slotsRef.current.get(sessionId)?.orderedItems ?? EMPTY_ITEMS;
  }, []);

  const getSlotSnapshot = useCallback((sessionId: string) => {
    return slotsRef.current.get(sessionId);
  }, []);

  return useMemo(() => ({
    setActiveSession,
    fetchLatest,
    fetchOlder,
    applyReset,
    applyUpsert,
    applyDelta,
    addLocalItem,
    finalizeStreaming,
    updateTokenUsage,
    getItems,
    getSlotSnapshot,
  }), [
    setActiveSession,
    fetchLatest,
    fetchOlder,
    applyReset,
    applyUpsert,
    applyDelta,
    addLocalItem,
    finalizeStreaming,
    updateTokenUsage,
    getItems,
    getSlotSnapshot,
  ]);
}

export type TimelineStore = ReturnType<typeof useTimelineStore>;
