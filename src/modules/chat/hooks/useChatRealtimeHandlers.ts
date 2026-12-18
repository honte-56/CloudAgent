import { useEffect, useRef } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';

import type {
  GetSessionActivity,
  MarkSessionBackground,
  MarkSessionIdle,
  MarkSessionProcessing,
  PendingPermissionRequest,
  ProjectSession,
  ServerEvent,
  TimelineItem,
  TimelineSnapshot,
} from '@/shared/types';
import { showCompletionTitleIndicator } from '@/modules/chat/utils/pageTitleNotification';
import { playChatCompletionSound, playNotificationSound } from '@/shared/utils';
import type { TimelineStore } from '@/modules/chat/hooks/useTimelineStore';
import {
  collectRunningBackgroundTasks,
  listRunningBackgroundLaunches,
  readBackgroundTaskId,
  readBackgroundTaskStatus,
} from '@/modules/chat/utils/backgroundTasks';

const isActionablePermissionRequest = (request: { toolName?: unknown } | null | undefined): boolean =>
  request?.toolName !== 'ExitPlanMode' && request?.toolName !== 'exit_plan_mode';

const hasActionablePermissionRequests = (requests: Array<{ toolName?: unknown }> | null | undefined): boolean =>
  Array.isArray(requests) && requests.some((request) => isActionablePermissionRequest(request));

type UseChatRealtimeHandlersArgs = {
  isActive: boolean;
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  setTokenBudget: (budget: Record<string, unknown> | null) => void;
  pendingPermissionRequests: PendingPermissionRequest[];
  setPendingPermissionRequests: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  statusCheckSentAtRef: MutableRefObject<Map<string, number>>;
  onSessionProcessing?: MarkSessionProcessing;
  onSessionIdle?: MarkSessionIdle;
  onSessionBackground?: MarkSessionBackground;
  getSessionActivity?: GetSessionActivity;
  onWebSocketReconnect?: () => void;
  timelineStore: TimelineStore;
};

/**
 * Routes server WebSocket events into `TimelineStore` and session activity/permission state.
 *
 * Consumes the unified timeline protocol (`timeline_upsert`, `timeline_delta`,
 * `timeline_reset`, `chat_subscribed`) without client-side replay buffering or
 * dual-source reconciliation.
 */
export function useChatRealtimeHandlers({
  isActive,
  subscribe,
  selectedSession,
  currentSessionId,
  setTokenBudget,
  pendingPermissionRequests,
  setPendingPermissionRequests,
  statusCheckSentAtRef,
  onSessionProcessing,
  onSessionIdle,
  onSessionBackground,
  getSessionActivity,
  onWebSocketReconnect,
  timelineStore,
}: UseChatRealtimeHandlersArgs) {
  const activeViewSessionIdRef = useRef<string | null>(selectedSession?.id || currentSessionId || null);
  activeViewSessionIdRef.current = selectedSession?.id || currentSessionId || null;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  const pendingPermissionRequestsRef = useRef(pendingPermissionRequests);
  useEffect(() => {
    pendingPermissionRequestsRef.current = pendingPermissionRequests;
  }, [pendingPermissionRequests]);

  useEffect(() => {
    const reportRemainingBackgroundWork = (sid: string) => {
      onSessionBackground?.(sid, collectRunningBackgroundTasks(timelineStore.getItems(sid)));
    };

    const handleEvent = (msg: ServerEvent): void => {
      if (!msg.kind) return;

      const activeViewSessionId = activeViewSessionIdRef.current;
      const sid = (typeof msg.sessionId === 'string' && msg.sessionId) || activeViewSessionId;

      switch (msg.kind) {
        case 'websocket_reconnected':
          onWebSocketReconnect?.();
          return;

        case 'timeline_upsert': {
          if (!sid || !msg.item || typeof msg.item !== 'object') return;
          const item = msg.item as TimelineItem;
          const seq = typeof msg.seq === 'number' ? msg.seq : 0;
          const revision = typeof msg.revision === 'number' ? msg.revision : 1;
          timelineStore.applyUpsert(sid, item, seq, revision);
          if (item.kind === 'tool' && getSessionActivity?.(sid)?.background) {
            reportRemainingBackgroundWork(sid);
          }
          return;
        }

        case 'timeline_delta': {
          if (!sid || typeof msg.itemId !== 'string' || typeof msg.delta !== 'string') return;
          timelineStore.applyDelta(sid, {
            itemId: msg.itemId,
            position: typeof msg.position === 'number' && msg.position > 0 ? msg.position : undefined,
            delta: msg.delta,
            timestamp: typeof msg.timestamp === 'string' ? msg.timestamp : new Date().toISOString(),
            model: typeof msg.model === 'string' ? msg.model : undefined,
            seq: typeof msg.seq === 'number' ? msg.seq : 0,
            revision: typeof msg.revision === 'number' ? msg.revision : 1,
          });
          return;
        }

        case 'timeline_reset': {
          if (!sid || !msg.snapshot || typeof msg.snapshot !== 'object') return;
          const snapshot = msg.snapshot as TimelineSnapshot;
          timelineStore.applyReset(sid, snapshot);
          if (sid === activeViewSessionId && snapshot.tokenUsage !== undefined) {
            setTokenBudget((snapshot.tokenUsage as Record<string, unknown> | null) ?? null);
          }
          if (getSessionActivity?.(sid)?.background) {
            reportRemainingBackgroundWork(sid);
          }
          return;
        }

        case 'chat_subscribed': {
          if (!sid) return;
          const serverRev = typeof msg.revision === 'number' ? msg.revision : null;
          const serverSeq = typeof msg.seq === 'number' ? msg.seq : null;
          const currentSlot = timelineStore.getSlotSnapshot(sid);
          const alreadyCaughtUp = Boolean(
            currentSlot?.loaded
            && serverRev !== null
            && currentSlot.revision === serverRev
            && (serverSeq === null || currentSlot.seq >= serverSeq),
          );
          if (msg.resyncRequired && !alreadyCaughtUp && sid === activeViewSessionId && isActiveRef.current) {
            void timelineStore.fetchLatest(sid).then((slot) => {
              if (activeViewSessionIdRef.current === sid && slot.tokenUsage !== undefined) {
                setTokenBudget((slot.tokenUsage as Record<string, unknown> | null) ?? null);
              }
            });
          }

          if (sid === activeViewSessionId && msg.tokenUsage !== undefined) {
            setTokenBudget((msg.tokenUsage as Record<string, unknown> | null) ?? null);
          }

          if (msg.isProcessing) {
            onSessionProcessing?.(sid);
          } else {
            onSessionIdle?.(sid, {
              ifStartedBefore: statusCheckSentAtRef.current.get(sid),
            });
          }

          if (sid === activeViewSessionId && Array.isArray(msg.pendingPermissions)) {
            const nextPending = msg.pendingPermissions as PendingPermissionRequest[];
            const hadActionable = hasActionablePermissionRequests(pendingPermissionRequestsRef.current);
            const hasActionable = hasActionablePermissionRequests(nextPending);
            pendingPermissionRequestsRef.current = nextPending;
            setPendingPermissionRequests(nextPending);
            if (hasActionable && !hadActionable) {
              void playNotificationSound();
            }
          }
          return;
        }

        case 'complete': {
          if (sid) {
            timelineStore.finalizeStreaming(sid);
          }
          if (sid && !msg.aborted) {
            reportRemainingBackgroundWork(sid);
          } else {
            onSessionIdle?.(sid);
          }
          if (sid === activeViewSessionId) {
            pendingPermissionRequestsRef.current = [];
            setPendingPermissionRequests([]);
          }
          if (!msg.aborted && msg.success !== false) {
            showCompletionTitleIndicator();
            void playChatCompletionSound();
          }
          return;
        }

        case 'permission_request': {
          if (!msg.requestId) return;
          if (isActionablePermissionRequest({ toolName: msg.toolName })) {
            void playNotificationSound();
          }
          if (sid === activeViewSessionId) {
            const prev = pendingPermissionRequestsRef.current;
            if (!prev.some((request) => request.requestId === msg.requestId)) {
              const next = [...prev, {
                requestId: String(msg.requestId),
                toolName: String(msg.toolName || 'UnknownTool'),
                input: msg.input,
                context: msg.context,
                sessionId: sid || null,
                receivedAt: new Date(),
              }];
              pendingPermissionRequestsRef.current = next;
              setPendingPermissionRequests(next);
            }
          }
          if (sid) onSessionProcessing?.(sid);
          return;
        }

        case 'permission_resolved':
        case 'permission_cancelled': {
          if (msg.requestId && sid === activeViewSessionId) {
            const next = pendingPermissionRequestsRef.current.filter(
              (request) => request.requestId !== msg.requestId,
            );
            pendingPermissionRequestsRef.current = next;
            setPendingPermissionRequests(next);
          }
          return;
        }

        case 'status': {
          if (msg.text === 'token_budget' && msg.tokenBudget) {
            if (sid) timelineStore.updateTokenUsage(sid, msg.tokenBudget);
            if (sid === activeViewSessionId) {
              setTokenBudget(msg.tokenBudget as Record<string, unknown>);
            }
          } else if (msg.text && sid) {
            onSessionProcessing?.(sid, {
              statusText: String(msg.text),
              canInterrupt: msg.canInterrupt !== false,
            });
          }
          return;
        }

        case 'protocol_error': {
          console.error('[Chat] Protocol error:', msg.code, msg.error);
          if (sid && msg.code === 'NO_SUCH_TASK' && typeof msg.taskId === 'string') {
            const items = timelineStore.getItems(sid);
            const matching = items.filter((item) => readBackgroundTaskId(item) === msg.taskId);
            const launches = listRunningBackgroundLaunches(matching);
            const slot = timelineStore.getSlotSnapshot(sid);
            for (const launch of launches) {
              timelineStore.applyUpsert(
                sid,
                {
                  ...launch,
                  taskStatus: {
                    ...(launch.taskStatus ?? { status: 'stopped' }),
                    taskId: msg.taskId,
                    status: 'stopped',
                  },
                },
                slot?.seq ?? 0,
                slot?.revision ?? 1,
              );
            }
            if (launches.length > 0 && getSessionActivity?.(sid)?.background) {
              reportRemainingBackgroundWork(sid);
            }
            if (
              launches.length > 0
              || matching.some((item) => {
                const status = readBackgroundTaskStatus(item);
                return status !== undefined && status !== 'running';
              })
            ) {
              return;
            }
          }
          if (sid) {
            if (msg.code !== 'NO_SUCH_TASK' && msg.code !== 'TASK_ID_REQUIRED') {
              onSessionIdle?.(sid);
            }
            timelineStore.addLocalItem(sid, {
              id: `protocol_error_${Date.now()}`,
              kind: 'error',
              timestamp: new Date().toISOString(),
              content: String(msg.error || 'Request failed'),
            });
          }
          return;
        }

        case 'session_upserted': {
          // External CLI / shell writes update disk transcripts and broadcast
          // `session_upserted` without a live WebSocket run. Refresh the open,
          // idle session from `/timeline` so external edits appear automatically.
          if (
            sid
            && sid === activeViewSessionId
            && isActiveRef.current
            && !getSessionActivity?.(sid)
          ) {
            void timelineStore.fetchLatest(sid).then((slot) => {
              if (activeViewSessionIdRef.current === sid && slot.tokenUsage !== undefined) {
                setTokenBudget((slot.tokenUsage as Record<string, unknown> | null) ?? null);
              }
            });
          }
          return;
        }
        case 'loading_progress':
        case 'scheduled_messages_changed':
        case 'chat_pong':
        default:
          return;
      }
    };

    return subscribe(handleEvent);
  }, [
    subscribe,
    setTokenBudget,
    setPendingPermissionRequests,
    statusCheckSentAtRef,
    onSessionProcessing,
    onSessionIdle,
    onSessionBackground,
    getSessionActivity,
    onWebSocketReconnect,
    timelineStore,
  ]);
}
