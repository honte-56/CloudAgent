import { createRequire } from 'node:module';

import { getConnection, guestSandboxesDb, userDb, userPreferencesDb } from '@/modules/database/index.js';

import { createGuestDockerService } from './guest-docker.service.js';
import {
  createGuestHttpProxyMiddleware,
  createGuestWebSocketProxy,
} from './guest-proxy.service.js';
import { createGuestSandboxesRouter } from './guest-sandboxes.routes.js';
import { createGuestSandboxesService } from './guest-sandboxes.service.js';

type BcryptAdapter = {
  hash(password: string, saltRounds: number): Promise<string>;
};

const require = createRequire(import.meta.url);
const bcrypt = require('bcrypt') as BcryptAdapter;

const SWEEP_INTERVAL_MS = 60_000;

/**
 * Used by server bootstrap to assemble the Guest Sandboxes module around the
 * resolved application root without relying on module-load-time globals.
 */
export function createGuestSandboxesModule(options: { appRoot: string }) {
  const docker = createGuestDockerService({ appRoot: options.appRoot });
  const service = createGuestSandboxesService({
    users: {
      createGuestUser: (username, passwordHash, expiresAt) =>
        userDb.createGuestUser(username, passwordHash, expiresAt),
      getUserByUsernameIncludingInactive: (username) =>
        userDb.getUserByUsernameIncludingInactive(username),
      updateUserPassword: (userId, passwordHash) =>
        userDb.updateUserPassword(userId, passwordHash),
      updateUserActiveStatus: (userId, isActive) =>
        userDb.updateUserActiveStatus(userId, isActive),
      updateUserExpiration: (userId, expiresAt) =>
        userDb.updateUserExpiration(userId, expiresAt),
      deleteUserById: (userId) => userDb.deleteUserById(userId),
    },
    sandboxes: {
      create: (input) => guestSandboxesDb.create(input),
      listAll: () => guestSandboxesDb.listAll(),
      getById: (id) => guestSandboxesDb.getById(id),
      getByUserId: (userId) => guestSandboxesDb.getByUserId(userId),
      listAllocatedPorts: () => guestSandboxesDb.listAllocatedPorts(),
      update: (id, patch) => guestSandboxesDb.update(id, patch),
      touchLastActive: (userId, timestampIso) =>
        guestSandboxesDb.touchLastActive(userId, timestampIso),
      touchLastSynced: (id, timestampIso) =>
        guestSandboxesDb.touchLastSynced(id, timestampIso),
    },
    transaction: {
      run: <T>(callback: () => T) => getConnection().transaction(callback)(),
    },
    hashPassword: (password) => bcrypt.hash(password, 12),
    docker,
    resolveDefaultLanguage: () => {
      const configured = process.env.CLOUDCLI_DEFAULT_LANGUAGE?.trim();
      if (configured) {
        return configured;
      }
      const adminUser = userDb.getFirstUser();
      if (!adminUser) {
        return null;
      }
      const preferences = userPreferencesDb.getPreferences(adminUser.id);
      return typeof preferences.userLanguage === 'string' && preferences.userLanguage.trim()
        ? preferences.userLanguage.trim()
        : null;
    },
  });

  const router = createGuestSandboxesRouter(service);
  const httpProxyMiddleware = createGuestHttpProxyMiddleware({
    ensureGuestRunning: (userId) => service.ensureGuestRunning(userId),
    touchGuestActivity: (userId) => service.touchGuestActivity(userId),
  });
  const proxyGuestWebSocket = createGuestWebSocketProxy({
    ensureGuestRunning: (userId) => service.ensureGuestRunning(userId),
    touchGuestActivity: (userId) => service.touchGuestActivity(userId),
  });

  let sweepTimer: NodeJS.Timeout | null = null;

  return {
    service,
    router,
    httpProxyMiddleware,
    proxyGuestWebSocket,
    startLifecycleSweeper(): void {
      if (sweepTimer) {
        return;
      }
      sweepTimer = setInterval(() => {
        void service.runLifecycleSweep().catch((error) => {
          console.warn(
            '[GuestSandboxes] Lifecycle sweep failed:',
            error instanceof Error ? error.message : String(error),
          );
        });
      }, SWEEP_INTERVAL_MS);
      sweepTimer.unref();
    },
    stopLifecycleSweeper(): void {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
    },
  };
}
