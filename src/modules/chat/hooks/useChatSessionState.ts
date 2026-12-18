import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';

import { api } from '@/shared/api';
import type {
  DiffCalculator,
  MessagesTimelineHandle,
  Project,
  ProjectSession,
  SearchTarget,
  SessionActivityMap,
  TimelineItem,
} from '@/shared/types';
import type { TimelineStore } from '@/modules/chat/hooks/useTimelineStore';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';
import { findSearchTargetIndex } from '@/modules/chat/utils/searchTargetLocator';

const EMPTY_ITEMS: TimelineItem[] = [];

type UseChatSessionStateArgs = {
  isActive: boolean;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  newSessionTrigger?: number;
  processingSessions?: SessionActivityMap;
  showThinking?: boolean;
  statusCheckSentAtRef: MutableRefObject<Map<string, number>>;
  timelineStore: TimelineStore;
};

/**
 * Coordinates the active session's timeline lifecycle for ChatInterface:
 * initial snapshot load, WebSocket `chat.subscribe`, upward cursor pagination,
 * search-hit navigation, full-transcript loading for export, and token budget state.
 */
export function useChatSessionState({
  isActive,
  selectedProject,
  selectedSession,
  ws,
  sendMessage,
  newSessionTrigger,
  processingSessions,
  showThinking = true,
  statusCheckSentAtRef,
  timelineStore,
}: UseChatSessionStateArgs) {
  // Active session id tracked locally so brand-new sessions stay mounted before router catches up.
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(selectedSession?.id || null);
  // True only during initial cold-load of an unhydrated session.
  const [isLoadingSession, setIsLoadingSession] = useState(false);
  // True while loading an older cursor page via `fetchOlder`.
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  // Tracks whether the reader has scrolled away from the bottom to show the jump-to-bottom pill.
  const [isUserScrolledUp, setIsUserScrolledUp] = useState(false);
  // Signals new tail output while the reader is scrolled up reading earlier history.
  const [hasUnreadUpdates, setHasUnreadUpdates] = useState(false);
  // Context-window token usage displayed in the composer footer.
  const [tokenBudget, setTokenBudget] = useState<Record<string, unknown> | null>(null);
  // Item id momentarily flashed when jumping to a sidebar search hit.
  const [highlightedItemId, setHighlightedItemId] = useState<string | null>(null);
  // Optimistic item held before a brand-new session receives its allocated id.
  const [pendingLocalItem, setPendingLocalItem] = useState<Omit<TimelineItem, 'position'> | null>(null);

  const timelineRef = useRef<MessagesTimelineHandle | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previousNewSessionTriggerRef = useRef(newSessionTrigger ?? 0);
  const prevSelectedSessionIdRef = useRef<string | null>(selectedSession?.id ?? null);
  const currentSessionIdRef = useRef<string | null>(currentSessionId);
  currentSessionIdRef.current = currentSessionId;
  const createDiff = useMemo<DiffCalculator>(() => createCachedDiffCalculator(), []);

  const selectedProjectId = selectedProject?.projectId ?? null;
  const selectedSessionId = selectedSession?.id ?? null;
  const searchSnippet = typeof selectedSession?.__searchTargetSnippet === 'string'
    ? selectedSession.__searchTargetSnippet
    : undefined;
  const searchTimestamp = typeof selectedSession?.__searchTargetTimestamp === 'string'
    ? selectedSession.__searchTargetTimestamp
    : undefined;
  const hasSearchTarget = Boolean(searchSnippet || searchTimestamp);

  const activeSessionId = selectedSessionId || currentSessionId || null;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  const processingSessionsRef = useRef(processingSessions);
  processingSessionsRef.current = processingSessions;

  const sessionActivity = (activeSessionId && processingSessions?.get(activeSessionId)) || null;
  const isProcessing = sessionActivity !== null && !sessionActivity.background;
  const canAbortSession = Boolean(sessionActivity?.canInterrupt);

  // Hidden Chat tabs still absorb WebSocket updates without triggering React re-renders.
  const activeSessionForStore = isActive ? activeSessionId : null;
  const prevActiveForStoreRef = useRef<string | null>(null);
  if (activeSessionForStore !== prevActiveForStoreRef.current) {
    prevActiveForStoreRef.current = activeSessionForStore;
    timelineStore.setActiveSession(activeSessionForStore);
  }

  // Explicit New Session reset.
  useEffect(() => {
    const trigger = newSessionTrigger ?? 0;
    if (trigger === previousNewSessionTriggerRef.current) return;
    previousNewSessionTriggerRef.current = trigger;
    prevSelectedSessionIdRef.current = null;
    setCurrentSessionId(null);
    setPendingLocalItem(null);
    setTokenBudget(null);
    setIsUserScrolledUp(false);
    setHasUnreadUpdates(false);
    setHighlightedItemId(null);
  }, [newSessionTrigger]);

  // Flush any pre-session local item once the session id is established.
  useEffect(() => {
    if (!pendingLocalItem || !activeSessionId) return;
    timelineStore.addLocalItem(activeSessionId, pendingLocalItem);
    setPendingLocalItem(null);
  }, [activeSessionId, pendingLocalItem, timelineStore]);

  const slot = activeSessionId ? timelineStore.getSlotSnapshot(activeSessionId) : undefined;
  const storeItems = activeSessionId ? timelineStore.getItems(activeSessionId) : EMPTY_ITEMS;
  const timelineItems = useMemo(() => {
    if (pendingLocalItem && storeItems.length === 0) {
      return [{ ...pendingLocalItem, position: 1 }];
    }
    return storeItems;
  }, [pendingLocalItem, storeItems]);
  const hasMore = Boolean(slot?.hasMore);

  // Track unread live updates when scrolled up: only fire when the same loaded
  // session advances `seq` (avoiding false positives on cold load or search jump).
  const isUserScrolledUpRef = useRef(isUserScrolledUp);
  isUserScrolledUpRef.current = isUserScrolledUp;
  const lastSeenCursorRef = useRef<{ sessionId: string | null; seq: number }>({
    sessionId: null,
    seq: 0,
  });
  const currentSeq = slot?.seq ?? 0;
  useEffect(() => {
    const prev = lastSeenCursorRef.current;
    lastSeenCursorRef.current = { sessionId: activeSessionId, seq: currentSeq };
    if (
      activeSessionId
      && prev.sessionId === activeSessionId
      && prev.seq > 0
      && currentSeq > prev.seq
      && isUserScrolledUpRef.current
    ) {
      setHasUnreadUpdates(true);
    }
  }, [activeSessionId, currentSeq]);
  useEffect(() => {
    if (!isUserScrolledUp) setHasUnreadUpdates(false);
  }, [isUserScrolledUp]);

  // Subscribe over WebSocket whenever session id, project id, or socket changes.
  useEffect(() => {
    if (!selectedSessionId || !selectedProjectId || !ws) return;
    const currentSlot = timelineStore.getSlotSnapshot(selectedSessionId);
    statusCheckSentAtRef.current.set(selectedSessionId, Date.now());
    sendMessage({
      type: 'chat.subscribe',
      sessions: [{
        sessionId: selectedSessionId,
        lastSeq: currentSlot?.seq ?? 0,
        ...(currentSlot?.loaded ? { revision: currentSlot.revision } : {}),
      }],
    });
  }, [selectedProjectId, selectedSessionId, sendMessage, statusCheckSentAtRef, timelineStore, ws]);

  // Load bounded timeline snapshot on session open or tab activation (skipped
  // when a sidebar search jump is already loading `{ full: true }` for this session).
  useEffect(() => {
    if (!selectedSessionId || !selectedProjectId) {
      const heldId = currentSessionIdRef.current;
      const activity = heldId ? processingSessionsRef.current?.get(heldId) : undefined;
      if (activity && !activity.background) return;
      prevSelectedSessionIdRef.current = null;
      setCurrentSessionId(null);
      setTokenBudget(null);
      return;
    }

    const changed = prevSelectedSessionIdRef.current !== null && prevSelectedSessionIdRef.current !== selectedSessionId;
    prevSelectedSessionIdRef.current = selectedSessionId;
    if (changed) {
      setTokenBudget(null);
      setIsUserScrolledUp(false);
      setHasUnreadUpdates(false);
      setHighlightedItemId(null);
    }
    setCurrentSessionId(selectedSessionId);

    if (!isActive) {
      setIsLoadingSession(false);
      return;
    }
    if (hasSearchTarget) {
      return;
    }

    const existing = timelineStore.getSlotSnapshot(selectedSessionId);
    if (!existing?.loaded) {
      setIsLoadingSession(true);
    }
    let cancelled = false;
    void timelineStore.fetchLatest(selectedSessionId).then((loadedSlot) => {
      if (cancelled || activeSessionIdRef.current !== selectedSessionId) return;
      setIsLoadingSession(false);
      if (loadedSlot.tokenUsage !== undefined) {
        setTokenBudget((loadedSlot.tokenUsage as Record<string, unknown> | null) ?? null);
        return;
      }
      // Only fetch token usage separately when the timeline snapshot carried none.
      void api.providers.sessionTokenUsage(selectedSessionId)
        .then((res) => (res.ok ? res.json() : null))
        .then((body) => {
          if (cancelled || activeSessionIdRef.current !== selectedSessionId) return;
          const usage = body?.data ?? body;
          if (usage && typeof usage === 'object' && 'used' in usage) {
            setTokenBudget(usage as Record<string, unknown>);
          }
        })
        .catch(() => undefined);
    }).catch(() => {
      if (!cancelled && activeSessionIdRef.current === selectedSessionId) {
        setIsLoadingSession(false);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [hasSearchTarget, isActive, selectedProjectId, selectedSessionId, timelineStore]);

  // Sidebar search jump: load full timeline, locate visible hit, scroll directly via LegendList.
  useEffect(() => {
    if (!isActive || !selectedSessionId || !hasSearchTarget) return;
    const target: SearchTarget = {
      snippet: searchSnippet,
      timestamp: searchTimestamp,
    };

    const existing = timelineStore.getSlotSnapshot(selectedSessionId);
    if (!existing?.loaded) {
      setIsLoadingSession(true);
    }
    let cancelled = false;
    let raf1 = 0;
    let raf2 = 0;
    void timelineStore.fetchLatest(selectedSessionId, { full: true }).then((fullSlot) => {
      if (cancelled || activeSessionIdRef.current !== selectedSessionId) return;
      setIsLoadingSession(false);
      if (fullSlot.tokenUsage !== undefined) {
        setTokenBudget((fullSlot.tokenUsage as Record<string, unknown> | null) ?? null);
      }
      const candidates = showThinking
        ? fullSlot.orderedItems
        : fullSlot.orderedItems.filter((item) => item.kind !== 'thinking');
      const idx = findSearchTargetIndex(candidates, target);
      if (idx < 0) return;
      const hit = candidates[idx];
      if (!hit) return;
      setHighlightedItemId(hit.id);
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          if (!cancelled) {
            timelineRef.current?.scrollToItemId(hit.id);
          }
        });
      });
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => setHighlightedItemId(null), 2_400);
    }).catch(() => {
      if (!cancelled && activeSessionIdRef.current === selectedSessionId) {
        setIsLoadingSession(false);
      }
    });

    return () => {
      cancelled = true;
      if (raf1) cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [
    hasSearchTarget,
    isActive,
    searchSnippet,
    searchTimestamp,
    selectedSessionId,
    showThinking,
    timelineStore,
  ]);

  useEffect(() => () => {
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
  }, []);

  const addLocalItem = useCallback((item: Omit<TimelineItem, 'position'>, targetSessionId?: string | null) => {
    const sid = targetSessionId || activeSessionIdRef.current;
    if (!sid) {
      setPendingLocalItem(item);
      return;
    }
    timelineStore.addLocalItem(sid, item);
  }, [timelineStore]);

  const loadOlder = useCallback(() => {
    const sid = activeSessionIdRef.current;
    if (!sid || !isActiveRef.current) return;
    setIsLoadingMore(true);
    void timelineStore.fetchOlder(sid).then(({ slot: updated }) => {
      if (activeSessionIdRef.current !== sid) return;
      if (updated.tokenUsage !== undefined) {
        setTokenBudget((updated.tokenUsage as Record<string, unknown> | null) ?? null);
      }
      setIsLoadingMore(false);
    }).catch(() => {
      if (activeSessionIdRef.current === sid) setIsLoadingMore(false);
    });
  }, [timelineStore]);

  const loadFullTranscript = useCallback(async (): Promise<TimelineItem[]> => {
    const sid = activeSessionIdRef.current;
    if (!sid) return timelineItems;
    const loaded = await timelineStore.fetchLatest(sid, { full: true });
    return loaded.orderedItems;
  }, [timelineItems, timelineStore]);

  const scrollToBottom = useCallback((animated = false) => {
    timelineRef.current?.scrollToEnd(animated);
  }, []);

  const scrollToBottomAndReset = useCallback(() => {
    setIsUserScrolledUp(false);
    setHasUnreadUpdates(false);
    timelineRef.current?.scrollToEnd(true);
  }, []);

  const revealItem = useCallback((item: TimelineItem) => {
    timelineRef.current?.scrollToItemId(item.id);
  }, []);

  const syncAfterReconnect = useCallback(() => {
    const sid = activeSessionIdRef.current;
    if (!sid || !selectedProjectId) return;
    const currentSlot = timelineStore.getSlotSnapshot(sid);
    statusCheckSentAtRef.current.set(sid, Date.now());
    sendMessage({
      type: 'chat.subscribe',
      sessions: [{
        sessionId: sid,
        lastSeq: currentSlot?.seq ?? 0,
        ...(currentSlot?.loaded ? { revision: currentSlot.revision } : {}),
      }],
    });
  }, [selectedProjectId, sendMessage, statusCheckSentAtRef, timelineStore]);

  return {
    timelineRef,
    timelineItems,
    addLocalItem,
    sessionActivity,
    isProcessing,
    canAbortSession,
    currentSessionId,
    setCurrentSessionId,
    isLoadingSession,
    isLoadingMore,
    hasMore,
    hasSearchTarget,
    isUserScrolledUp,
    setIsUserScrolledUp,
    hasUnreadUpdates,
    tokenBudget,
    setTokenBudget,
    highlightedItemId,
    loadOlder,
    loadFullTranscript,
    revealItem,
    scrollToBottom,
    scrollToBottomAndReset,
    syncAfterReconnect,
    createDiff,
  };
}
