import { createRequire } from 'node:module';

import { getConnection, userDb } from '@/modules/database/index.js';
import type { GuestSandboxProvider } from '@/shared/index.js';

import { authenticateToken, generateToken } from './auth.middleware.js';
import { createAuthRouter } from './auth.routes.js';
import { createAuthService } from './auth.service.js';

type BcryptAdapter = {
  hash(password: string, saltRounds: number): Promise<string>;
  compare(password: string, passwordHash: string): Promise<boolean>;
};

type GuestAuthHooks = {
  onGuestLogin?: (userId: number) => Promise<void>;
  getGuestAccountProfile?: (userId: number) => {
    defaultWorkspacePath: string;
    allowedProviders: GuestSandboxProvider[];
    expiresAt: string | null;
  } | null;
};

// bcrypt does not ship TypeScript declarations in this project, so the
// composition root narrows its CommonJS runtime surface before injecting it.
const require = createRequire(import.meta.url);
const bcrypt = require('bcrypt') as BcryptAdapter;
const databaseConnection = getConnection();

let guestAuthHooks: GuestAuthHooks = {};

/**
 * Used by server bootstrap to wire guest-sandbox login auto-start and profile
 * enrichment into Auth without introducing a circular module import.
 */
export function configureAuthGuestHooks(hooks: GuestAuthHooks): void {
  guestAuthHooks = hooks;
}

const authService = createAuthService({
  users: {
    hasUsers: () => userDb.hasUsers(),
    createUser: (username, passwordHash) => userDb.createUser(username, passwordHash),
    getUserByUsername: (username) => userDb.getUserByUsername(username),
    getUserByUsernameIncludingInactive: (username) => userDb.getUserByUsernameIncludingInactive(username),
    updateLastLogin: (userId) => userDb.updateLastLogin(userId),
  },
  transaction: {
    begin: () => databaseConnection.prepare('BEGIN').run(),
    commit: () => databaseConnection.prepare('COMMIT').run(),
    rollback: () => databaseConnection.prepare('ROLLBACK').run(),
  },
  hashPassword: (password) => bcrypt.hash(password, 12),
  comparePassword: (password, passwordHash) => bcrypt.compare(password, passwordHash),
  generateToken,
  onGuestLogin: async (userId) => {
    if (guestAuthHooks.onGuestLogin) {
      await guestAuthHooks.onGuestLogin(userId);
    }
  },
  getGuestAccountProfile: (userId) => guestAuthHooks.getGuestAccountProfile?.(userId) ?? null,
});

/** Auth router assembled for the server entrypoint. */
export const authRoutes = createAuthRouter(authService, authenticateToken);
