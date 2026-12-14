import assert from 'node:assert/strict';
import test from 'node:test';

import { AppError } from '@/shared/utils.js';

import { createAuthService } from '../auth.service.js';

type AuthDependencies = Parameters<typeof createAuthService>[0];

function createDependencies(overrides: Partial<AuthDependencies> = {}): AuthDependencies {
  return {
    users: {
      hasUsers: () => false,
      createUser: (username, passwordHash) => ({ id: 1, username, password_hash: passwordHash }),
      getUserByUsername: () => undefined,
      updateLastLogin: () => undefined,
    },
    transaction: {
      begin: () => undefined,
      commit: () => undefined,
      rollback: () => undefined,
    },
    hashPassword: async () => 'hashed-password',
    comparePassword: async () => false,
    generateToken: () => 'signed-token',
    ...overrides,
  };
}

test('register hashes credentials and commits through injected dependencies', async () => {
  const operations: string[] = [];
  const service = createAuthService(createDependencies({
    transaction: {
      begin: () => operations.push('begin'),
      commit: () => operations.push('commit'),
      rollback: () => operations.push('rollback'),
    },
    hashPassword: async (password) => {
      operations.push(`hash:${password}`);
      return 'hash';
    },
    users: {
      hasUsers: () => false,
      createUser: (username, passwordHash) => {
        operations.push(`create:${username}:${passwordHash}`);
        return { id: 1, username, password_hash: passwordHash };
      },
      getUserByUsername: () => undefined,
      updateLastLogin: (userId) => operations.push(`login:${userId}`),
    },
  }));

  const result = await service.register('alice', 'secret12');

  assert.equal(result.token, 'signed-token');
  assert.deepEqual(operations, ['begin', 'hash:secret12', 'create:alice:hash', 'commit', 'login:1']);
});

test('login rejects an invalid password without issuing a token', async () => {
  let tokenIssued = false;
  const service = createAuthService(createDependencies({
    users: {
      hasUsers: () => true,
      createUser: () => { throw new Error('unused'); },
      getUserByUsername: () => ({ id: 1, username: 'alice', password_hash: 'hash' }),
      updateLastLogin: () => undefined,
    },
    comparePassword: async () => false,
    generateToken: () => {
      tokenIssued = true;
      return 'token';
    },
  }));

  await assert.rejects(
    service.login('alice', 'wrong-password'),
    (error: unknown) => error instanceof AppError && error.code === 'AUTH_INVALID_CREDENTIALS',
  );
  assert.equal(tokenIssued, false);
});

test('refreshSession issues a replacement token for the authenticated user', () => {
  let tokenUser: { id: number | bigint; username: string } | undefined;
  const service = createAuthService(createDependencies({
    generateToken: (user) => {
      tokenUser = user;
      return 'replacement-token';
    },
  }));

  const result = service.refreshSession({ id: 7, username: 'alice' });

  assert.deepEqual(result, { token: 'replacement-token' });
  assert.deepEqual(tokenUser, { id: 7, username: 'alice' });
});

test('login rejects expired or disabled guest accounts and invokes onGuestLogin for active guests', async () => {
  let warmedUserId: number | null = null;
  const service = createAuthService(createDependencies({
    users: {
      hasUsers: () => true,
      createUser: () => { throw new Error('unused'); },
      getUserByUsername: () => undefined,
      getUserByUsernameIncludingInactive: (username) => {
        if (username === 'disabled-guest') {
          return { id: 2, username, password_hash: 'hash', role: 'guest', is_active: 0, expires_at: null };
        }
        if (username === 'expired-guest') {
          return { id: 3, username, password_hash: 'hash', role: 'guest', is_active: 1, expires_at: '2020-01-01T00:00:00.000Z' };
        }
        return { id: 4, username, password_hash: 'hash', role: 'guest', is_active: 1, expires_at: '2099-01-01T00:00:00.000Z' };
      },
      updateLastLogin: () => undefined,
    },
    comparePassword: async () => true,
    onGuestLogin: async (userId) => {
      warmedUserId = userId;
    },
    getGuestAccountProfile: () => ({
      defaultWorkspacePath: '/workspace',
      allowedProviders: ['claude', 'codex'],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }),
  }));

  await assert.rejects(
    service.login('disabled-guest', 'valid-pass'),
    (error: unknown) => error instanceof AppError && error.code === 'AUTH_ACCOUNT_DISABLED',
  );
  await assert.rejects(
    service.login('expired-guest', 'valid-pass'),
    (error: unknown) => error instanceof AppError && error.code === 'AUTH_ACCOUNT_EXPIRED',
  );

  const activeResult = await service.login('active-guest', 'valid-pass');
  assert.equal(warmedUserId, 4);
  assert.equal(activeResult.user.role, 'guest');
  assert.equal((activeResult.user as { defaultWorkspacePath?: string }).defaultWorkspacePath, '/workspace');
});
