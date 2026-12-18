import type { Database } from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';
import {
  SESSION_TIMELINE_INDEXES_SQL,
  SESSION_TIMELINE_ITEMS_TABLE_SCHEMA_SQL,
  SESSION_TIMELINE_STATE_TABLE_SCHEMA_SQL,
} from '@/modules/database/schema.js';
import type { TimelineItem, TimelineSnapshot } from '@/shared/index.js';

type TimelineSyncMeta = {
  sourcePath?: string | null;
  sourceMtimeMs?: number | null;
  sourceSize?: number | null;
  tokenUsage?: unknown;
};

type TimelineStateRecord = {
  sessionId: string;
  seq: number;
  revision: number;
  nextPosition: number;
  sourcePath: string | null;
  sourceMtimeMs: number | null;
  sourceSize: number | null;
  tokenUsage: unknown;
  updatedAt: number;
};

type ReadTimelineSnapshotOptions = {
  /** Exclusive upper position bound for loading older history. */
  before?: number | null;
  /** Maximum user turns included in this window. */
  maxUserTurns?: number;
  /** Soft item cap honored at turn boundaries. */
  maxItems?: number;
  /** Hard item cap even when completing one huge turn. */
  maxTurnItems?: number;
  /** Serialized UTF-8 byte budget for the page payload. */
  maxBytes?: number;
  /** Bypass paging and return the entire session timeline (for export / search jump). */
  full?: boolean;
};

const INITIAL_PAGE_POLICY = {
  maxUserTurns: 12,
  maxItems: 120,
  maxTurnItems: 500,
  maxBytes: 2 * 1024 * 1024,
} as const;

const OLDER_PAGE_POLICY = {
  maxUserTurns: 25,
  maxItems: 200,
  maxTurnItems: 1_000,
  maxBytes: 3 * 1024 * 1024,
} as const;

const DEFAULT_MAX_REPLAY_ITEMS = 128;

const initializedConnections = new WeakSet<Database>();

function db(): Database {
  const connection = getConnection();
  if (!initializedConnections.has(connection)) {
    connection.exec(`
      ${SESSION_TIMELINE_STATE_TABLE_SCHEMA_SQL}
      ${SESSION_TIMELINE_ITEMS_TABLE_SCHEMA_SQL}
      ${SESSION_TIMELINE_INDEXES_SQL}
    `);
    initializedConnections.add(connection);
  }
  return connection;
}

type RawStateRow = {
  session_id: string;
  seq: number;
  revision: number;
  next_position: number;
  source_path: string | null;
  source_mtime_ms: number | null;
  source_size: number | null;
  token_usage_json: string | null;
  updated_at: number;
};

type RawItemRow = {
  item_id: string;
  position: number;
  kind: string;
  payload: string;
  updated_seq: number;
};

function parseStateRow(row: RawStateRow): TimelineStateRecord {
  let tokenUsage: unknown = undefined;
  if (row.token_usage_json !== null) {
    try {
      tokenUsage = JSON.parse(row.token_usage_json);
    } catch {
      tokenUsage = undefined;
    }
  }
  return {
    sessionId: row.session_id,
    seq: row.seq,
    revision: row.revision,
    nextPosition: row.next_position,
    sourcePath: row.source_path,
    sourceMtimeMs: row.source_mtime_ms,
    sourceSize: row.source_size,
    tokenUsage,
    updatedAt: row.updated_at,
  };
}

function ensureStateRow(connection: Database, sessionId: string): RawStateRow {
  const existing = connection
    .prepare('SELECT * FROM session_timeline_state WHERE session_id = ?')
    .get(sessionId) as RawStateRow | undefined;
  if (existing) return existing;

  const now = Date.now();
  connection
    .prepare(
      `INSERT INTO session_timeline_state (session_id, seq, revision, next_position, updated_at)
       VALUES (?, 0, 1, 1, ?)
       ON CONFLICT(session_id) DO NOTHING`,
    )
    .run(sessionId, now);
  return connection
    .prepare('SELECT * FROM session_timeline_state WHERE session_id = ?')
    .get(sessionId) as RawStateRow;
}

function countUserTurnsAndAssistantChars(items: TimelineItem[]): { userTurns: number; assistantChars: number } {
  let userTurns = 0;
  let assistantChars = 0;
  for (const item of items) {
    if (item.kind === 'user') userTurns += 1;
    if (item.kind === 'assistant' && item.content) assistantChars += item.content.length;
  }
  return { userTurns, assistantChars };
}

/**
 * Single SQLite source of truth for projected session timelines.
 *
 * Used by Providers (`sessions.service.ts`) for snapshots/import/pagination,
 * and by WebSocket (`chat-run-registry.service.ts`, `chat-websocket.service.ts`)
 * for live upserts, streaming checkpoints, edit truncation, and reconnect replay.
 */
export const sessionTimelineDb = {
  getState(sessionId: string): TimelineStateRecord | null {
    const row = db()
      .prepare('SELECT * FROM session_timeline_state WHERE session_id = ?')
      .get(sessionId) as RawStateRow | undefined;
    return row ? parseStateRow(row) : null;
  },

  getCursor(sessionId: string): { seq: number; revision: number } {
    const row = db()
      .prepare('SELECT seq, revision FROM session_timeline_state WHERE session_id = ?')
      .get(sessionId) as { seq: number; revision: number } | undefined;
    return row ? { seq: row.seq, revision: row.revision } : { seq: 0, revision: 1 };
  },

  countItems(sessionId: string): number {
    const row = db()
      .prepare('SELECT COUNT(*) AS count FROM session_timeline_items WHERE session_id = ?')
      .get(sessionId) as { count: number };
    return row.count;
  },

  getLastItem(sessionId: string): TimelineItem | null {
    const row = db()
      .prepare('SELECT payload FROM session_timeline_items WHERE session_id = ? ORDER BY position DESC LIMIT 1')
      .get(sessionId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as TimelineItem) : null;
  },

  /**
   * Reads a bounded turn-window snapshot (or the full timeline when `full: true`).
   * Indexed on `(session_id, position)` so even multi-thousand-item sessions load in < 1ms.
   */
  readSnapshot(sessionId: string, options: ReadTimelineSnapshotOptions = {}): TimelineSnapshot {
    const connection = db();
    const stateRow = connection
      .prepare('SELECT * FROM session_timeline_state WHERE session_id = ?')
      .get(sessionId) as RawStateRow | undefined;
    const state = stateRow ? parseStateRow(stateRow) : null;
    const seq = state?.seq ?? 0;
    const revision = state?.revision ?? 1;
    const totalRow = connection
      .prepare('SELECT COUNT(*) AS count FROM session_timeline_items WHERE session_id = ?')
      .get(sessionId) as { count: number };
    const total = totalRow.count;

    if (total === 0) {
      return {
        sessionId,
        seq,
        revision,
        items: [],
        hasMore: false,
        oldestPosition: null,
        total: 0,
        ...(state?.tokenUsage !== undefined ? { tokenUsage: state.tokenUsage } : {}),
      };
    }

    if (options.full) {
      const rows = connection
        .prepare('SELECT payload FROM session_timeline_items WHERE session_id = ? ORDER BY position ASC')
        .all(sessionId) as Array<{ payload: string }>;
      const items = rows.map((row) => JSON.parse(row.payload) as TimelineItem);
      return {
        sessionId,
        seq,
        revision,
        items,
        hasMore: false,
        oldestPosition: items[0]?.position ?? null,
        total,
        ...(state?.tokenUsage !== undefined ? { tokenUsage: state.tokenUsage } : {}),
      };
    }

    const before = typeof options.before === 'number' && Number.isFinite(options.before)
      ? Math.floor(options.before)
      : null;
    const defaults = before !== null ? OLDER_PAGE_POLICY : INITIAL_PAGE_POLICY;
    const maxUserTurns = Math.max(1, options.maxUserTurns ?? defaults.maxUserTurns);
    const maxItems = Math.max(1, options.maxItems ?? defaults.maxItems);
    const maxTurnItems = Math.max(maxItems, options.maxTurnItems ?? defaults.maxTurnItems);
    const maxBytes = Math.max(64 * 1024, options.maxBytes ?? defaults.maxBytes);

    // Fetch one extra row beyond `maxTurnItems` so `hasMore` is known without an extra COUNT query.
    const fetchLimit = maxTurnItems + 1;
    const descRows = (before !== null
      ? connection
        .prepare(
          `SELECT item_id, position, kind, payload, updated_seq
           FROM session_timeline_items
           WHERE session_id = ? AND position < ?
           ORDER BY position DESC
           LIMIT ?`,
        )
        .all(sessionId, before, fetchLimit)
      : connection
        .prepare(
          `SELECT item_id, position, kind, payload, updated_seq
           FROM session_timeline_items
           WHERE session_id = ?
           ORDER BY position DESC
           LIMIT ?`,
        )
        .all(sessionId, fetchLimit)) as RawItemRow[];

    const selectedDesc: TimelineItem[] = [];
    let userTurnsSeen = 0;
    let bytesUsed = 0;
    let stoppedEarly = false;

    for (let i = 0; i < descRows.length; i += 1) {
      const row = descRows[i];
      const rowBytes = Buffer.byteLength(row.payload, 'utf8');

      if (selectedDesc.length > 0) {
        if (bytesUsed + rowBytes > maxBytes) {
          stoppedEarly = true;
          break;
        }
        if (selectedDesc.length >= maxTurnItems) {
          stoppedEarly = true;
          break;
        }
        if (userTurnsSeen >= maxUserTurns) {
          stoppedEarly = true;
          break;
        }
        // Honor `maxItems` at a clean user-turn boundary while letting an
        // in-progress large turn expand up to `maxTurnItems`.
        if (selectedDesc.length >= maxItems && selectedDesc[selectedDesc.length - 1]?.kind === 'user') {
          stoppedEarly = true;
          break;
        }
      }

      selectedDesc.push(JSON.parse(row.payload) as TimelineItem);
      bytesUsed += rowBytes;
      if (row.kind === 'user') {
        userTurnsSeen += 1;
      }
    }

    const items = selectedDesc.reverse();
    const oldestPosition = items[0]?.position ?? null;
    const hasMore = stoppedEarly || descRows.length === fetchLimit;

    return {
      sessionId,
      seq,
      revision,
      items,
      hasMore,
      oldestPosition,
      total,
      ...(state?.tokenUsage !== undefined ? { tokenUsage: state.tokenUsage } : {}),
    };
  },

  /**
   * Inserts a new timeline item or replaces an existing item with the same `id`
   * in place, preserving its `position` and advancing the session `seq`.
   */
  upsertItem(
    sessionId: string,
    input: Omit<TimelineItem, 'position'> & { position?: number },
    mergeExisting?: (existing: TimelineItem, incoming: TimelineItem) => TimelineItem,
  ): { seq: number; revision: number; item: TimelineItem } {
    const connection = db();
    return connection.transaction(() => {
      const state = ensureStateRow(connection, sessionId);
      const existingRow = connection
        .prepare('SELECT position, payload FROM session_timeline_items WHERE session_id = ? AND item_id = ?')
        .get(sessionId, input.id) as { position: number; payload: string } | undefined;

      const position = existingRow
        ? existingRow.position
        : (typeof input.position === 'number' && input.position > 0 ? input.position : state.next_position);
      const nextPosition = Math.max(state.next_position, position + 1);
      const nextSeq = state.seq + 1;
      const candidate: TimelineItem = { ...input, position };
      const item: TimelineItem = existingRow && mergeExisting
        ? { ...mergeExisting(JSON.parse(existingRow.payload) as TimelineItem, candidate), id: candidate.id, position }
        : candidate;

      connection
        .prepare(
          `INSERT INTO session_timeline_items (session_id, item_id, position, kind, payload, updated_seq)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_id, item_id) DO UPDATE SET
             position = excluded.position,
             kind = excluded.kind,
             payload = excluded.payload,
             updated_seq = excluded.updated_seq`,
        )
        .run(sessionId, item.id, position, item.kind, JSON.stringify(item), nextSeq);

      connection
        .prepare('UPDATE session_timeline_state SET seq = ?, next_position = ?, updated_at = ? WHERE session_id = ?')
        .run(nextSeq, nextPosition, Date.now(), sessionId);

      return { seq: nextSeq, revision: state.revision, item };
    })();
  },

  /**
   * Atomically reads and updates an existing timeline item by `itemId`.
   * Returns `null` when the item does not exist or `updater` signals no change.
   */
  updateItem(
    sessionId: string,
    itemId: string,
    updater: (existing: TimelineItem) => TimelineItem | null,
  ): { seq: number; revision: number; item: TimelineItem } | null {
    const connection = db();
    return connection.transaction(() => {
      const row = connection
        .prepare('SELECT position, payload FROM session_timeline_items WHERE session_id = ? AND item_id = ?')
        .get(sessionId, itemId) as { position: number; payload: string } | undefined;
      if (!row) return null;

      const current = JSON.parse(row.payload) as TimelineItem;
      const updated = updater(current);
      if (!updated) return null;

      const state = ensureStateRow(connection, sessionId);
      const nextSeq = state.seq + 1;
      const item: TimelineItem = { ...updated, id: current.id, position: row.position };

      connection
        .prepare(
          `UPDATE session_timeline_items
           SET kind = ?, payload = ?, updated_seq = ?
           WHERE session_id = ? AND item_id = ?`,
        )
        .run(item.kind, JSON.stringify(item), nextSeq, sessionId, item.id);

      connection
        .prepare('UPDATE session_timeline_state SET seq = ?, updated_at = ? WHERE session_id = ?')
        .run(nextSeq, Date.now(), sessionId);

      return { seq: nextSeq, revision: state.revision, item };
    })();
  },

  /**
   * Removes a single item (for example rolling back a failed steer prompt or
   * retiring a streamed assistant item replaced by Codex `ExitPlanMode`).
   */
  deleteItem(sessionId: string, itemId: string): { seq: number; revision: number; deleted: boolean } {
    const connection = db();
    return connection.transaction(() => {
      const state = ensureStateRow(connection, sessionId);
      const deleted = connection
        .prepare('DELETE FROM session_timeline_items WHERE session_id = ? AND item_id = ?')
        .run(sessionId, itemId).changes > 0;
      if (!deleted) {
        return { seq: state.seq, revision: state.revision, deleted: false };
      }
      const nextSeq = state.seq + 1;
      const nextRevision = state.revision + 1;
      connection
        .prepare('UPDATE session_timeline_state SET seq = ?, revision = ?, updated_at = ? WHERE session_id = ?')
        .run(nextSeq, nextRevision, Date.now(), sessionId);
      return { seq: nextSeq, revision: nextRevision, deleted: true };
    })();
  },

  /**
   * Removes the most recent assistant row whose trimmed text matches `text`
   * (used when a live compaction summary duplicates a plain assistant echo).
   * Bumps `revision` and `seq` when a row is actually removed so online clients
   * can apply a `timeline_reset`.
   */
  deleteRecentAssistantWithText(sessionId: string, trimmedText: string): { deleted: boolean; seq: number; revision: number } {
    if (!trimmedText) {
      const cursor = this.getCursor(sessionId);
      return { deleted: false, ...cursor };
    }
    const connection = db();
    return connection.transaction(() => {
      const state = ensureStateRow(connection, sessionId);
      const rows = connection
        .prepare(
          `SELECT item_id, payload FROM session_timeline_items
           WHERE session_id = ? AND kind = 'assistant'
           ORDER BY position DESC
           LIMIT 10`,
        )
        .all(sessionId) as Array<{ item_id: string; payload: string }>;
      for (const row of rows) {
        const parsed = JSON.parse(row.payload) as TimelineItem;
        if ((parsed.content || '').trim() === trimmedText) {
          connection
            .prepare('DELETE FROM session_timeline_items WHERE session_id = ? AND item_id = ?')
            .run(sessionId, row.item_id);
          const nextRevision = state.revision + 1;
          const nextSeq = state.seq + 1;
          connection
            .prepare(
              `UPDATE session_timeline_state
               SET revision = ?, seq = ?, updated_at = ?
               WHERE session_id = ?`,
            )
            .run(nextRevision, nextSeq, Date.now(), sessionId);
          return { deleted: true, seq: nextSeq, revision: nextRevision };
        }
      }
      return { deleted: false, seq: state.seq, revision: state.revision };
    })();
  },

  /**
   * Marks any still-streaming assistant or thinking items as settled.
   * Called on run completion, abort, or server recovery.
   */
  finalizeStreamingItems(sessionId: string): { seq: number; revision: number; items: TimelineItem[] } {
    const connection = db();
    return connection.transaction(() => {
      const rows = connection
        .prepare(
          `SELECT item_id, position, payload FROM session_timeline_items
           WHERE session_id = ? AND kind IN ('assistant', 'thinking') AND payload LIKE '%"isStreaming":true%'
           ORDER BY position ASC`,
        )
        .all(sessionId) as Array<{ item_id: string; position: number; payload: string }>;

      const state = ensureStateRow(connection, sessionId);
      if (rows.length === 0) {
        return { seq: state.seq, revision: state.revision, items: [] };
      }

      let seq = state.seq;
      const finalized: TimelineItem[] = [];
      const updateStmt = connection.prepare(
        `UPDATE session_timeline_items SET payload = ?, updated_seq = ? WHERE session_id = ? AND item_id = ?`,
      );

      for (const row of rows) {
        const parsed = JSON.parse(row.payload) as TimelineItem;
        if (!parsed.isStreaming) continue;
        const { isStreaming: _dropped, ...settled } = parsed;
        seq += 1;
        updateStmt.run(JSON.stringify(settled), seq, sessionId, row.item_id);
        finalized.push(settled);
      }

      if (finalized.length > 0) {
        connection
          .prepare('UPDATE session_timeline_state SET seq = ?, updated_at = ? WHERE session_id = ?')
          .run(seq, Date.now(), sessionId);
      }

      return { seq, revision: state.revision, items: finalized };
    })();
  },

  /**
   * Truncates the timeline at the user item carrying `editAnchorId === anchorId`,
   * deleting that item and everything after it and bumping `revision`.
   */
  truncateAtEditAnchor(
    sessionId: string,
    anchorId: string,
  ): { seq: number; revision: number; truncated: boolean } {
    const connection = db();
    return connection.transaction(() => {
      const state = ensureStateRow(connection, sessionId);
      const match = connection
        .prepare(
          `SELECT position FROM session_timeline_items
           WHERE session_id = ? AND kind = 'user' AND json_extract(payload, '$.editAnchorId') = ?
           ORDER BY position ASC
           LIMIT 1`,
        )
        .get(sessionId, anchorId) as { position: number } | undefined;

      if (!match) {
        return { seq: state.seq, revision: state.revision, truncated: false };
      }

      connection
        .prepare('DELETE FROM session_timeline_items WHERE session_id = ? AND position >= ?')
        .run(sessionId, match.position);

      const nextSeq = state.seq + 1;
      const nextRevision = state.revision + 1;
      connection
        .prepare(
          `UPDATE session_timeline_state
           SET seq = ?, revision = ?, next_position = ?, source_mtime_ms = NULL, source_size = NULL, updated_at = ?
           WHERE session_id = ?`,
        )
        .run(nextSeq, nextRevision, match.position, Date.now(), sessionId);

      return { seq: nextSeq, revision: nextRevision, truncated: true };
    })();
  },

  /**
   * Safely reconciles a session against a freshly parsed disk transcript.
   *
   * - Enforces `expectedCursor` CAS when provided so a slow disk read can never
   *   clobber a concurrent edit truncation or newly started turn.
   * - Protects live-captured history from lagging or truncated provider files
   *   unless `forceReplace` is explicitly requested (e.g. `?sync=1`).
   * - Never pollutes `(source_mtime_ms, source_size, updated_at)` when a
   *   lagging disk read is rejected.
   */
  reconcileFromDisk(
    sessionId: string,
    diskItems: TimelineItem[],
    meta: TimelineSyncMeta & {
      expectedCursor?: { seq: number; revision: number };
      forceReplace?: boolean;
    } = {},
  ): { replaced: boolean; seq: number; revision: number } {
    const connection = db();
    return connection.transaction(() => {
      const state = ensureStateRow(connection, sessionId);
      if (
        meta.expectedCursor
        && (state.seq !== meta.expectedCursor.seq || state.revision !== meta.expectedCursor.revision)
      ) {
        return { replaced: false, seq: state.seq, revision: state.revision };
      }

      const tokenUsageJson = meta.tokenUsage !== undefined
        ? JSON.stringify(meta.tokenUsage)
        : state.token_usage_json;

      const updateTokenUsageOnly = () => {
        if (meta.tokenUsage !== undefined) {
          connection
            .prepare('UPDATE session_timeline_state SET token_usage_json = ? WHERE session_id = ?')
            .run(tokenUsageJson, sessionId);
        }
      };

      const updateSyncMeta = () => {
        connection
          .prepare(
            `UPDATE session_timeline_state
             SET source_path = COALESCE(?, source_path),
                 source_mtime_ms = COALESCE(?, source_mtime_ms),
                 source_size = COALESCE(?, source_size),
                 token_usage_json = ?,
                 updated_at = ?
             WHERE session_id = ?`,
          )
          .run(
            meta.sourcePath ?? null,
            meta.sourceMtimeMs ?? null,
            meta.sourceSize ?? null,
            tokenUsageJson,
            Date.now(),
            sessionId,
          );
      };

      if (diskItems.length === 0) {
        if (meta.forceReplace) {
          const nextSeq = state.seq + 1;
          const nextRevision = state.revision + 1;
          connection.prepare('DELETE FROM session_timeline_items WHERE session_id = ?').run(sessionId);
          connection
            .prepare(
              `UPDATE session_timeline_state
               SET seq = ?, revision = ?, next_position = 1,
                   source_path = COALESCE(?, source_path),
                   source_mtime_ms = COALESCE(?, source_mtime_ms),
                   source_size = COALESCE(?, source_size),
                   token_usage_json = ?,
                   updated_at = ?
               WHERE session_id = ?`,
            )
            .run(
              nextSeq,
              nextRevision,
              meta.sourcePath ?? null,
              meta.sourceMtimeMs ?? null,
              meta.sourceSize ?? null,
              tokenUsageJson,
              Date.now(),
              sessionId,
            );
          return { replaced: true, seq: nextSeq, revision: nextRevision };
        }
        updateTokenUsageOnly();
        return { replaced: false, seq: state.seq, revision: state.revision };
      }

      const normalizedDisk: TimelineItem[] = diskItems.map((item, idx) => ({ ...item, position: idx + 1 }));
      const diskPayloads = normalizedDisk.map((item) => JSON.stringify(item));

      const currentRows = connection
        .prepare('SELECT payload FROM session_timeline_items WHERE session_id = ? ORDER BY position ASC')
        .all(sessionId) as Array<{ payload: string }>;

      if (currentRows.length > 0) {
        // Fast byte-identical check before parsing existing rows.
        if (currentRows.length === diskPayloads.length) {
          let identical = true;
          for (let i = 0; i < currentRows.length; i += 1) {
            if (currentRows[i].payload !== diskPayloads[i]) {
              identical = false;
              break;
            }
          }
          if (identical) {
            updateSyncMeta();
            return { replaced: false, seq: state.seq, revision: state.revision };
          }
        }

        if (!meta.forceReplace) {
          const currentItems = currentRows.map((row) => JSON.parse(row.payload) as TimelineItem);
          const currentStats = countUserTurnsAndAssistantChars(currentItems);
          const diskStats = countUserTurnsAndAssistantChars(normalizedDisk);

          if (
            diskStats.userTurns < currentStats.userTurns
            || (currentStats.assistantChars > 0 && diskStats.assistantChars < currentStats.assistantChars * 0.8)
          ) {
            updateTokenUsageOnly();
            return { replaced: false, seq: state.seq, revision: state.revision };
          }
        }
      }

      const nextSeq = state.seq + 1;
      const nextRevision = currentRows.length > 0 ? state.revision + 1 : state.revision;

      connection.prepare('DELETE FROM session_timeline_items WHERE session_id = ?').run(sessionId);
      const insertStmt = connection.prepare(
        `INSERT INTO session_timeline_items (session_id, item_id, position, kind, payload, updated_seq)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (let i = 0; i < normalizedDisk.length; i += 1) {
        const item = normalizedDisk[i];
        insertStmt.run(sessionId, item.id, item.position, item.kind, diskPayloads[i], nextSeq);
      }

      connection
        .prepare(
          `UPDATE session_timeline_state
           SET seq = ?, revision = ?, next_position = ?,
               source_path = COALESCE(?, source_path),
               source_mtime_ms = COALESCE(?, source_mtime_ms),
               source_size = COALESCE(?, source_size),
               token_usage_json = ?,
               updated_at = ?
           WHERE session_id = ?`,
        )
        .run(
          nextSeq,
          nextRevision,
          normalizedDisk.length + 1,
          meta.sourcePath ?? null,
          meta.sourceMtimeMs ?? null,
          meta.sourceSize ?? null,
          tokenUsageJson,
          Date.now(),
          sessionId,
        );

      return { replaced: true, seq: nextSeq, revision: nextRevision };
    })();
  },

  updateSyncMeta(sessionId: string, meta: TimelineSyncMeta): void {
    const connection = db();
    connection.transaction(() => {
      const state = ensureStateRow(connection, sessionId);
      const tokenUsageJson = meta.tokenUsage !== undefined
        ? JSON.stringify(meta.tokenUsage)
        : state.token_usage_json;
      connection
        .prepare(
          `UPDATE session_timeline_state
           SET source_path = COALESCE(?, source_path),
               source_mtime_ms = COALESCE(?, source_mtime_ms),
               source_size = COALESCE(?, source_size),
               token_usage_json = ?,
               updated_at = ?
           WHERE session_id = ?`,
        )
        .run(
          meta.sourcePath ?? null,
          meta.sourceMtimeMs ?? null,
          meta.sourceSize ?? null,
          tokenUsageJson,
          Date.now(),
          sessionId,
        );
    })();
  },

  /**
   * Lists items modified after `afterSeq` for bounded WebSocket reconnect replay
   * and post-turn assistant preview extraction.
   */
  listItemsSinceSeq(
    sessionId: string,
    afterSeq: number,
    maxCount = DEFAULT_MAX_REPLAY_ITEMS,
  ): { items: TimelineItem[]; overflow: boolean; seq: number; revision: number } {
    const connection = db();
    const cursor = this.getCursor(sessionId);
    const rows = connection
      .prepare(
        `SELECT payload FROM session_timeline_items
         WHERE session_id = ? AND updated_seq > ?
         ORDER BY position ASC
         LIMIT ?`,
      )
      .all(sessionId, afterSeq, maxCount + 1) as Array<{ payload: string }>;

    const overflow = rows.length > maxCount;
    const bounded = overflow ? rows.slice(0, maxCount) : rows;
    return {
      items: bounded.map((row) => JSON.parse(row.payload) as TimelineItem),
      overflow,
      seq: cursor.seq,
      revision: cursor.revision,
    };
  },

  clearSession(sessionId: string): void {
    const connection = db();
    connection.transaction(() => {
      connection.prepare('DELETE FROM session_timeline_items WHERE session_id = ?').run(sessionId);
      connection.prepare('DELETE FROM session_timeline_state WHERE session_id = ?').run(sessionId);
    })();
  },
};
