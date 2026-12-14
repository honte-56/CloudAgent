/**
 * User repository.
 *
 * Provides typed CRUD operations for the `users` table.
 * This is a single-user system, but the schema supports multiple
 * users for forward compatibility.
 */

import { getConnection } from '@/modules/database/connection.js';
import type { UserRole } from '@/shared/index.js';

type UserRow = {
  id: number;
  username: string;
  password_hash: string;
  created_at: string;
  last_login: string | null;
  is_active: number;
  git_name: string | null;
  git_email: string | null;
  has_completed_onboarding: number;
  role: UserRole;
  expires_at: string | null;
};

type UserPublicRow = Pick<UserRow, 'id' | 'username' | 'role' | 'expires_at' | 'created_at' | 'last_login'>;

type UserGitConfig = {
  git_name: string | null;
  git_email: string | null;
};

type CreateUserResult = {
  id: number | bigint;
  username: string;
};

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const userDb = {
  /** Returns true if at least one user exists in the database. */
  hasUsers(): boolean {
    const db = getConnection();
    const row = db.prepare('SELECT COUNT(*) as count FROM users').get() as {
      count: number;
    };
    return row.count > 0;
  },

  /** Inserts a new admin user and returns the created ID + username. */
  createUser(username: string, passwordHash: string): CreateUserResult {
    const db = getConnection();
    const result = db
      .prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'admin')")
      .run(username, passwordHash);
    return { id: result.lastInsertRowid, username };
  },

  /** Inserts a new time-limited guest user account and marks onboarding complete. */
  createGuestUser(
    username: string,
    passwordHash: string,
    expiresAt: string | null,
  ): CreateUserResult {
    const db = getConnection();
    const result = db
      .prepare(
        "INSERT INTO users (username, password_hash, role, expires_at, has_completed_onboarding) VALUES (?, ?, 'guest', ?, 1)",
      )
      .run(username, passwordHash, expiresAt);
    return { id: result.lastInsertRowid, username };
  },

  /**
   * Looks up a user by username, including inactive accounts so auth can report
   * disabled status distinctly from invalid credentials when needed.
   */
  getUserByUsernameIncludingInactive(username: string): UserRow | undefined {
    const db = getConnection();
    return db
      .prepare('SELECT * FROM users WHERE username = ?')
      .get(username) as UserRow | undefined;
  },

  /**
   * Looks up an active user by username.
   * Returns the full row (including password hash) for auth verification.
   */
  getUserByUsername(username: string): UserRow | undefined {
    const db = getConnection();
    return db
      .prepare('SELECT * FROM users WHERE username = ? AND is_active = 1')
      .get(username) as UserRow | undefined;
  },

  /** Updates the password hash for an existing user account. */
  updateUserPassword(userId: number, passwordHash: string): void {
    const db = getConnection();
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, userId);
  },

  /** Enables or disables an existing user account. */
  updateUserActiveStatus(userId: number, isActive: boolean): void {
    const db = getConnection();
    db.prepare('UPDATE users SET is_active = ? WHERE id = ?').run(isActive ? 1 : 0, userId);
  },

  /** Updates the UTC expiration timestamp for a user account (null removes expiry). */
  updateUserExpiration(userId: number, expiresAt: string | null): void {
    const db = getConnection();
    db.prepare('UPDATE users SET expires_at = ? WHERE id = ?').run(expiresAt, userId);
  },

  /** Deletes a user account and cascades related records. */
  deleteUserById(userId: number): boolean {
    const db = getConnection();
    const result = db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    return result.changes > 0;
  },

  /** Updates the last_login timestamp. Non-fatal — logs but does not throw. */
  updateLastLogin(userId: number): void {
    try {
      const db = getConnection();
      db.prepare(
        'UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?'
      ).run(userId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('Failed to update last login', { error: message });
    }
  },

  /** Returns public user fields by ID (no password hash). */
  getUserById(userId: number): UserPublicRow | undefined {
    const db = getConnection();
    return db
      .prepare(
        "SELECT id, username, COALESCE(role, 'admin') AS role, expires_at, created_at, last_login FROM users WHERE id = ? AND is_active = 1"
      )
      .get(userId) as UserPublicRow | undefined;
  },

  /** Returns the first active admin user (falling back to any active user). */
  getFirstUser(): UserPublicRow | undefined {
    const db = getConnection();
    return db
      .prepare(
        "SELECT id, username, COALESCE(role, 'admin') AS role, expires_at, created_at, last_login FROM users WHERE is_active = 1 ORDER BY CASE WHEN COALESCE(role, 'admin') = 'admin' THEN 0 ELSE 1 END, id ASC LIMIT 1"
      )
      .get() as UserPublicRow | undefined;
  },

  /** Stores the user's preferred git name and email. */
  updateGitConfig(
    userId: number,
    gitName: string,
    gitEmail: string
  ): void {
    const db = getConnection();
    db.prepare('UPDATE users SET git_name = ?, git_email = ? WHERE id = ?').run(
      gitName,
      gitEmail,
      userId
    );
  },

  /** Retrieves the user's git identity (name + email). */
  getGitConfig(userId: number): UserGitConfig | undefined {
    const db = getConnection();
    return db
      .prepare('SELECT git_name, git_email FROM users WHERE id = ?')
      .get(userId) as UserGitConfig | undefined;
  },

  /** Marks onboarding as complete for the given user. */
  completeOnboarding(userId: number): void {
    const db = getConnection();
    db.prepare(
      'UPDATE users SET has_completed_onboarding = 1 WHERE id = ?'
    ).run(userId);
  },

  /** Returns true if the user has finished the onboarding flow. */
  hasCompletedOnboarding(userId: number): boolean {
    const db = getConnection();
    const row = db
      .prepare('SELECT has_completed_onboarding FROM users WHERE id = ?')
      .get(userId) as { has_completed_onboarding: number } | undefined;
    return row?.has_completed_onboarding === 1;
  },
};
