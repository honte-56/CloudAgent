import type { GuestSandboxProvider, UserRole } from '@/shared/index.js';
import { AppError } from '@/shared/utils.js';

import { isAccountExpired } from './auth.middleware.js';

type AuthUser = {
  id: number | bigint;
  username: string;
  role?: UserRole;
  expires_at?: string | null;
  is_active?: number;
};

type AuthLoginUser = AuthUser & { password_hash: string };

type GuestAccountProfile = {
  defaultWorkspacePath: string;
  allowedProviders: GuestSandboxProvider[];
  expiresAt: string | null;
};

type AuthDependencies = {
  users: {
    hasUsers(): boolean;
    createUser(username: string, passwordHash: string): AuthUser;
    getUserByUsername(username: string): AuthLoginUser | undefined;
    getUserByUsernameIncludingInactive?: (username: string) => AuthLoginUser | undefined;
    updateLastLogin(userId: number): void;
  };
  transaction: {
    begin(): void;
    commit(): void;
    rollback(): void;
  };
  hashPassword(password: string): Promise<string>;
  comparePassword(password: string, passwordHash: string): Promise<boolean>;
  generateToken(user: AuthUser): string;
  onGuestLogin?: (userId: number) => Promise<void>;
  getGuestAccountProfile?: (userId: number) => GuestAccountProfile | null;
};

function numericUserId(userId: number | bigint): number {
  return Number(userId);
}

function isUniqueConstraintError(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && error.code === 'SQLITE_CONSTRAINT_UNIQUE';
}

function serializeUserForClient(
  user: AuthUser,
  getGuestAccountProfile?: AuthDependencies['getGuestAccountProfile'],
) {
  const role: UserRole = user.role ?? 'admin';
  const baseUser = {
    id: user.id,
    username: user.username,
    role,
    expiresAt: user.expires_at ?? null,
  };

  if (role !== 'guest') {
    return baseUser;
  }

  const profile = getGuestAccountProfile?.(numericUserId(user.id)) ?? null;
  return {
    ...baseUser,
    expiresAt: profile?.expiresAt ?? baseUser.expiresAt,
    defaultWorkspacePath: profile?.defaultWorkspacePath ?? '/workspace',
    allowedProviders: profile?.allowedProviders ?? ['claude', 'codex', 'antigravity'],
  };
}

/**
 * Creates the Auth application service around explicit persistence, crypto,
 * transaction, token, and optional guest-sandbox lifecycle dependencies.
 */
export function createAuthService(dependencies: AuthDependencies) {
  return {
    getStatus() {
      return {
        needsSetup: !dependencies.users.hasUsers(),
        isAuthenticated: false,
      };
    },

    async register(usernameInput: unknown, passwordInput: unknown) {
      const username = typeof usernameInput === 'string' ? usernameInput : '';
      const password = typeof passwordInput === 'string' ? passwordInput : '';

      if (!username || !password) {
        throw new AppError('Username and password are required', {
          code: 'AUTH_CREDENTIALS_REQUIRED',
          statusCode: 400,
        });
      }
      if (username.length < 3 || password.length < 6) {
        throw new AppError(
          'Username must be at least 3 characters, password at least 6 characters',
          { code: 'AUTH_CREDENTIALS_TOO_SHORT', statusCode: 400 },
        );
      }

      dependencies.transaction.begin();
      try {
        if (dependencies.users.hasUsers()) {
          throw new AppError('User already exists. This is a single-user system.', {
            code: 'AUTH_USER_ALREADY_CONFIGURED',
            statusCode: 403,
          });
        }

        const passwordHash = await dependencies.hashPassword(password);
        const user = dependencies.users.createUser(username, passwordHash);
        const token = dependencies.generateToken(user);
        dependencies.transaction.commit();
        dependencies.users.updateLastLogin(numericUserId(user.id));

        return {
          success: true,
          user: serializeUserForClient(user, dependencies.getGuestAccountProfile),
          token,
        };
      } catch (error) {
        dependencies.transaction.rollback();
        if (isUniqueConstraintError(error)) {
          throw new AppError('Username already exists', {
            code: 'AUTH_USERNAME_CONFLICT',
            statusCode: 409,
          });
        }
        throw error;
      }
    },

    async login(usernameInput: unknown, passwordInput: unknown) {
      const username = typeof usernameInput === 'string' ? usernameInput : '';
      const password = typeof passwordInput === 'string' ? passwordInput : '';
      if (!username || !password) {
        throw new AppError('Username and password are required', {
          code: 'AUTH_CREDENTIALS_REQUIRED',
          statusCode: 400,
        });
      }

      const lookupUser = dependencies.users.getUserByUsernameIncludingInactive
        ? dependencies.users.getUserByUsernameIncludingInactive(username)
        : dependencies.users.getUserByUsername(username);
      const validPassword = lookupUser
        ? await dependencies.comparePassword(password, lookupUser.password_hash)
        : false;
      if (!lookupUser || !validPassword) {
        throw new AppError('Invalid username or password', {
          code: 'AUTH_INVALID_CREDENTIALS',
          statusCode: 401,
        });
      }

      if (lookupUser.is_active === 0) {
        throw new AppError('This account has been disabled', {
          code: 'AUTH_ACCOUNT_DISABLED',
          statusCode: 403,
        });
      }

      if (isAccountExpired(lookupUser.expires_at)) {
        throw new AppError('This temporary guest account has expired', {
          code: 'AUTH_ACCOUNT_EXPIRED',
          statusCode: 403,
        });
      }

      const role: UserRole = lookupUser.role ?? 'admin';
      if (role === 'guest' && dependencies.onGuestLogin) {
        await dependencies.onGuestLogin(numericUserId(lookupUser.id));
      }

      dependencies.users.updateLastLogin(numericUserId(lookupUser.id));
      return {
        success: true,
        user: serializeUserForClient(lookupUser, dependencies.getGuestAccountProfile),
        token: dependencies.generateToken(lookupUser),
      };
    },

    getCurrentUser(user: unknown) {
      if (
        typeof user === 'object'
        && user !== null
        && 'id' in user
        && 'username' in user
        && (typeof user.id === 'number' || typeof user.id === 'bigint')
        && typeof user.username === 'string'
      ) {
        return {
          user: serializeUserForClient(user as AuthUser, dependencies.getGuestAccountProfile),
        };
      }

      return { user };
    },

    refreshSession(user: unknown) {
      if (
        typeof user !== 'object'
        || user === null
        || !('id' in user)
        || !('username' in user)
        || (typeof user.id !== 'number' && typeof user.id !== 'bigint')
        || typeof user.username !== 'string'
      ) {
        throw new AppError('Authenticated user is required', {
          code: 'AUTH_USER_REQUIRED',
          statusCode: 401,
        });
      }

      return { token: dependencies.generateToken(user as AuthUser) };
    },

    logout() {
      return { success: true, message: 'Logged out successfully' };
    },
  };
}
