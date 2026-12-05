import { getConnection } from '@/modules/database/connection.js';

export type AntigravityEditCheckpointRow = {
  id: number;
  session_id: string;
  turn_ordinal: number;
  checkpoint_provider_session_id: string;
  checkpoint_jsonl_path: string | null;
  created_at: string;
};

/**
 * Persists hidden pre-turn ACP fork checkpoints used to rewind Antigravity
 * conversations when editing an already-sent user message.
 */
export const antigravityCheckpointsDb = {
  upsert(input: {
    sessionId: string;
    turnOrdinal: number;
    checkpointProviderSessionId: string;
    checkpointJsonlPath: string | null;
  }): AntigravityEditCheckpointRow | null {
    const db = getConnection();
    const previous = db
      .prepare(
        `SELECT id, session_id, turn_ordinal, checkpoint_provider_session_id, checkpoint_jsonl_path, created_at
         FROM antigravity_edit_checkpoints
         WHERE session_id = ? AND turn_ordinal = ?
         LIMIT 1`,
      )
      .get(input.sessionId, input.turnOrdinal) as AntigravityEditCheckpointRow | undefined;

    db.prepare(
      `INSERT INTO antigravity_edit_checkpoints (
         session_id, turn_ordinal, checkpoint_provider_session_id, checkpoint_jsonl_path, created_at
       )
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(session_id, turn_ordinal) DO UPDATE SET
         checkpoint_provider_session_id = excluded.checkpoint_provider_session_id,
         checkpoint_jsonl_path = excluded.checkpoint_jsonl_path,
         created_at = CURRENT_TIMESTAMP`,
    ).run(
      input.sessionId,
      input.turnOrdinal,
      input.checkpointProviderSessionId,
      input.checkpointJsonlPath,
    );

    return previous && previous.checkpoint_provider_session_id !== input.checkpointProviderSessionId
      ? previous
      : null;
  },

  getBySessionAndTurn(sessionId: string, turnOrdinal: number): AntigravityEditCheckpointRow | null {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT id, session_id, turn_ordinal, checkpoint_provider_session_id, checkpoint_jsonl_path, created_at
         FROM antigravity_edit_checkpoints
         WHERE session_id = ? AND turn_ordinal = ?
         LIMIT 1`,
      )
      .get(sessionId, turnOrdinal) as AntigravityEditCheckpointRow | undefined;
    return row ?? null;
  },

  listTurnOrdinalsForSession(sessionId: string): Set<number> {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT turn_ordinal
         FROM antigravity_edit_checkpoints
         WHERE session_id = ?`,
      )
      .all(sessionId) as Array<{ turn_ordinal: number }>;
    return new Set(rows.map((row) => row.turn_ordinal));
  },

  listBySession(sessionId: string): AntigravityEditCheckpointRow[] {
    const db = getConnection();
    return db
      .prepare(
        `SELECT id, session_id, turn_ordinal, checkpoint_provider_session_id, checkpoint_jsonl_path, created_at
         FROM antigravity_edit_checkpoints
         WHERE session_id = ?
         ORDER BY turn_ordinal ASC`,
      )
      .all(sessionId) as AntigravityEditCheckpointRow[];
  },

  isCheckpointProviderSession(providerSessionId: string): boolean {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT 1 AS found
         FROM antigravity_edit_checkpoints
         WHERE checkpoint_provider_session_id = ?
         LIMIT 1`,
      )
      .get(providerSessionId) as { found: number } | undefined;
    return Boolean(row);
  },

  /**
   * Deletes checkpoints older than the newest `keepCount` entries for a session
   * and returns the removed rows so callers can clean up their disk artifacts.
   */
  pruneExcess(sessionId: string, keepCount: number): AntigravityEditCheckpointRow[] {
    const db = getConnection();
    const rows = antigravityCheckpointsDb.listBySession(sessionId);
    if (rows.length <= keepCount) {
      return [];
    }
    const toRemove = rows.slice(0, rows.length - keepCount);
    const deleteStatement = db.prepare('DELETE FROM antigravity_edit_checkpoints WHERE id = ?');
    const runDelete = db.transaction((items: AntigravityEditCheckpointRow[]) => {
      for (const item of items) {
        deleteStatement.run(item.id);
      }
    });
    runDelete(toRemove);
    return toRemove;
  },

  deleteAfterTurn(sessionId: string, turnOrdinal: number): AntigravityEditCheckpointRow[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT id, session_id, turn_ordinal, checkpoint_provider_session_id, checkpoint_jsonl_path, created_at
         FROM antigravity_edit_checkpoints
         WHERE session_id = ? AND turn_ordinal > ?`,
      )
      .all(sessionId, turnOrdinal) as AntigravityEditCheckpointRow[];

    if (rows.length > 0) {
      db.prepare(
        `DELETE FROM antigravity_edit_checkpoints
         WHERE session_id = ? AND turn_ordinal > ?`,
      ).run(sessionId, turnOrdinal);
    }
    return rows;
  },

  deleteAllForSession(sessionId: string): AntigravityEditCheckpointRow[] {
    const db = getConnection();
    const rows = antigravityCheckpointsDb.listBySession(sessionId);
    if (rows.length > 0) {
      db.prepare('DELETE FROM antigravity_edit_checkpoints WHERE session_id = ?').run(sessionId);
    }
    return rows;
  },
};
