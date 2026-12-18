import { WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import type { LLMProvider, NormalizedMessage } from '@/shared/index.js';
import { createCompleteMessage, readObjectRecord } from '@/shared/index.js';
import type { RealtimeClientConnection } from '@/shared/types.js';

type ChatSessionWriterOptions = {
  connection: RealtimeClientConnection | null;
  userId: string | number | null;
  provider: LLMProvider;
  /** Provider-native id when resuming an existing session, otherwise null. */
  providerSessionId: string | null;
  /** Invoked when the provider runtime reveals its native session id. */
  onProviderSessionId: (providerSessionId: string) => void;
  /** Projects one normalized provider event into the unified SQLite timeline and returns outbound wire frames. */
  projectOutboundEvent: (message: NormalizedMessage) => unknown | unknown[] | null;
};

const STREAM_COALESCE_KEY_DEFAULT = '__default__';
const STREAM_COALESCE_INTERVAL_MS = 50;

/**
 * Used by WebSocket (`chat-run-registry.service.ts`) as the gateway writer
 * handed to provider runtimes in place of a raw websocket writer.
 */
export class ChatSessionWriter {
  userId: string | number | null;
  isWebSocketWriter = true;

  private readonly options: ChatSessionWriterOptions;
  private readonly connections = new Set<RealtimeClientConnection>();
  private providerSessionId: string | null;
  private pendingDeltas = new Map<string, NormalizedMessage>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: ChatSessionWriterOptions) {
    this.options = options;
    if (options.connection) {
      this.connections.add(options.connection);
    }
    this.userId = options.userId;
    this.providerSessionId = options.providerSessionId;
  }

  /** Flushes coalesced stream/thinking snapshots before control frames or reconnect reads. */
  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    for (const [key, message] of this.pendingDeltas) {
      this.pendingDeltas.delete(key);
      const outbound = this.options.projectOutboundEvent(message);
      this.forwardOutbound(outbound);
    }
  }

  send(data: unknown): void {
    const record = readObjectRecord(data);
    if (!record || typeof record.kind !== 'string') {
      console.error('[ChatSessionWriter] Dropping non-normalized outbound payload', data);
      return;
    }

    const message = record as NormalizedMessage;
    // Coalesce high-frequency streaming text deltas AND snapshot thinking streams (Antigravity).
    const isCoalesceableDelta = message.kind === 'stream_delta' && !message.parentToolUseId;
    const isCoalesceableThinking = message.kind === 'thinking' && message.streamSnapshot === true && !message.parentToolUseId;
    if (isCoalesceableDelta || isCoalesceableThinking) {
      const coalesceKey = `${message.kind}:${message.messageKey || message.id || STREAM_COALESCE_KEY_DEFAULT}`;
      const previous = this.pendingDeltas.get(coalesceKey);
      this.pendingDeltas.set(coalesceKey, {
        ...message,
        timestamp: previous?.timestamp ?? message.timestamp,
        content: message.streamSnapshot
          ? message.content
          : (previous?.content ?? '') + (message.content ?? ''),
      });
      if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => {
          try {
            this.flush();
          } catch (error) {
            console.error('[ChatSessionWriter] Stream flush failed:', error);
          }
        }, STREAM_COALESCE_INTERVAL_MS);
      }
      return;
    }

    this.flush();

    if (message.kind === 'session_created') {
      const announcedId =
        typeof message.newSessionId === 'string' && message.newSessionId
          ? message.newSessionId
          : message.sessionId;
      if (announcedId) {
        this.captureProviderSessionId(announcedId);
      }
      return;
    }

    const outbound = this.options.projectOutboundEvent(message);
    this.forwardOutbound(outbound);
  }

  /** Emits the synthetic terminal `complete` for aborted or crashed runs. */
  sendComplete(opts: { exitCode: number; aborted?: boolean }): void {
    this.flush();
    const message = createCompleteMessage({
      provider: this.options.provider,
      sessionId: this.providerSessionId,
      exitCode: opts.exitCode,
      aborted: opts.aborted,
    });
    const outbound = this.options.projectOutboundEvent(message);
    this.forwardOutbound(outbound);
  }

  /** Adds a socket to this run's live audience without replacing existing tabs. */
  updateWebSocket(newConnection: RealtimeClientConnection): void {
    this.connections.add(newConnection);
  }

  /** Removes a closed socket from this run's audience. */
  removeWebSocket(connection: RealtimeClientConnection): void {
    this.connections.delete(connection);
  }

  listOpenConnections(): RealtimeClientConnection[] {
    return Array.from(this.connections).filter((connection) => connection.readyState === WS_OPEN_STATE);
  }

  setSessionId(sessionId: string): void {
    this.captureProviderSessionId(sessionId);
  }

  getSessionId(): string | null {
    return this.providerSessionId;
  }

  private captureProviderSessionId(providerSessionId: string): void {
    if (!providerSessionId || this.providerSessionId === providerSessionId) {
      return;
    }
    this.options.onProviderSessionId(providerSessionId);
    this.providerSessionId = providerSessionId;
  }

  private forwardOutbound(outbound: unknown | unknown[] | null): void {
    if (!outbound) return;
    if (Array.isArray(outbound)) {
      for (const frame of outbound) {
        if (frame) this.forward(frame);
      }
      return;
    }
    this.forward(outbound);
  }

  private forward(frame: unknown): void {
    const payload = JSON.stringify(frame);
    for (const connection of this.connections) {
      if (connection.readyState === WS_OPEN_STATE) {
        try {
          connection.send(payload);
        } catch {
          this.connections.delete(connection);
        }
      } else {
        this.connections.delete(connection);
      }
    }
  }
}
