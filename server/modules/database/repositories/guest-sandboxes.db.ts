/**
 * Guest sandboxes repository.
 *
 * Persists container metadata, port allocations, workspace paths, and proxy
 * secrets for temporary guest accounts managed by the host server.
 */

import { getConnection } from '@/modules/database/connection.js';
import type { GuestSandboxRow, GuestSandboxWithUserRow } from '@/shared/index.js';

type CreateGuestSandboxInput = {
  userId: number;
  slug: string;
  displayName: string | null;
  containerName: string;
  hostPort: number;
  workspacePath: string;
  homePath: string;
  internalToken: string;
  allowedProvidersJson: string;
  expiresAt: string | null;
};

type UpdateGuestSandboxInput = {
  displayName?: string | null;
  allowedProvidersJson?: string;
  expiresAt?: string | null;
  hostPort?: number | null;
  lastSyncedAt?: string | null;
};

const SELECT_WITH_USER_SQL = `
  SELECT
    g.*,
    u.username,
    u.is_active,
    u.last_login
  FROM guest_sandboxes g
  INNER JOIN users u ON u.id = g.user_id
`;

/** Used by Auth and Guest Sandboxes to persist and look up guest sandbox container metadata. */
export const guestSandboxesDb = {
  /** Inserts a new guest sandbox record and returns the persisted row. */
  create(input: CreateGuestSandboxInput): GuestSandboxWithUserRow {
    const db = getConnection();
    const result = db
      .prepare(`
        INSERT INTO guest_sandboxes (
          user_id,
          slug,
          display_name,
          container_name,
          host_port,
          workspace_path,
          home_path,
          internal_token,
          allowed_providers,
          expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.userId,
        input.slug,
        input.displayName,
        input.containerName,
        input.hostPort,
        input.workspacePath,
        input.homePath,
        input.internalToken,
        input.allowedProvidersJson,
        input.expiresAt,
      );

    const created = this.getById(Number(result.lastInsertRowid));
    if (!created) {
      throw new Error('Failed to load created guest sandbox row');
    }
    return created;
  },

  /** Lists all guest sandboxes ordered newest first. */
  listAll(): GuestSandboxWithUserRow[] {
    const db = getConnection();
    return db
      .prepare(`${SELECT_WITH_USER_SQL} ORDER BY g.created_at DESC, g.id DESC`)
      .all() as GuestSandboxWithUserRow[];
  },

  /** Looks up one guest sandbox by its primary key ID. */
  getById(id: number): GuestSandboxWithUserRow | undefined {
    const db = getConnection();
    return db
      .prepare(`${SELECT_WITH_USER_SQL} WHERE g.id = ?`)
      .get(id) as GuestSandboxWithUserRow | undefined;
  },

  /** Looks up one guest sandbox by its linked user account ID. */
  getByUserId(userId: number): GuestSandboxWithUserRow | undefined {
    const db = getConnection();
    return db
      .prepare(`${SELECT_WITH_USER_SQL} WHERE g.user_id = ?`)
      .get(userId) as GuestSandboxWithUserRow | undefined;
  },

  /** Looks up one guest sandbox by its unique slug. */
  getBySlug(slug: string): GuestSandboxWithUserRow | undefined {
    const db = getConnection();
    return db
      .prepare(`${SELECT_WITH_USER_SQL} WHERE g.slug = ?`)
      .get(slug) as GuestSandboxWithUserRow | undefined;
  },

  /** Returns every host loopback port currently assigned to a guest sandbox. */
  listAllocatedPorts(): number[] {
    const db = getConnection();
    const rows = db
      .prepare('SELECT host_port FROM guest_sandboxes WHERE host_port IS NOT NULL')
      .all() as Array<{ host_port: number }>;
    return rows.map((row) => row.host_port);
  },

  /** Updates mutable metadata for one guest sandbox. */
  update(id: number, patch: UpdateGuestSandboxInput): GuestSandboxWithUserRow | undefined {
    const db = getConnection();
    const assignments: string[] = [];
    const values: unknown[] = [];

    if (patch.displayName !== undefined) {
      assignments.push('display_name = ?');
      values.push(patch.displayName);
    }
    if (patch.allowedProvidersJson !== undefined) {
      assignments.push('allowed_providers = ?');
      values.push(patch.allowedProvidersJson);
    }
    if (patch.expiresAt !== undefined) {
      assignments.push('expires_at = ?');
      values.push(patch.expiresAt);
    }
    if (patch.hostPort !== undefined) {
      assignments.push('host_port = ?');
      values.push(patch.hostPort);
    }
    if (patch.lastSyncedAt !== undefined) {
      assignments.push('last_synced_at = ?');
      values.push(patch.lastSyncedAt);
    }

    if (assignments.length === 0) {
      return this.getById(id);
    }

    assignments.push('updated_at = CURRENT_TIMESTAMP');
    values.push(id);

    db.prepare(`UPDATE guest_sandboxes SET ${assignments.join(', ')} WHERE id = ?`).run(...values);
    return this.getById(id);
  },

  /** Records recent HTTP or WebSocket activity for idle-timeout tracking. */
  touchLastActive(userId: number, timestampIso = new Date().toISOString()): void {
    const db = getConnection();
    db.prepare('UPDATE guest_sandboxes SET last_active_at = ? WHERE user_id = ?').run(timestampIso, userId);
  },

  /** Records when host credentials were last synced into the guest container home. */
  touchLastSynced(id: number, timestampIso = new Date().toISOString()): void {
    const db = getConnection();
    db.prepare('UPDATE guest_sandboxes SET last_synced_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
      timestampIso,
      id,
    );
  },

  /** Removes a sandbox record directly (user deletion also cascades this table). */
  deleteById(id: number): boolean {
    const db = getConnection();
    const result = db.prepare('DELETE FROM guest_sandboxes WHERE id = ?').run(id);
    return result.changes > 0;
  },

  /** Returns raw rows without joins when callers only need container names. */
  listRaw(): GuestSandboxRow[] {
    const db = getConnection();
    return db.prepare('SELECT * FROM guest_sandboxes ORDER BY id ASC').all() as GuestSandboxRow[];
  },
};
