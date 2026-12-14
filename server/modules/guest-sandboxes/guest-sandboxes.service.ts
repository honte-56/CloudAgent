import { randomBytes } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { isAccountExpired } from '@/modules/auth/index.js';
import type {
  GuestProxyTarget,
  GuestSandboxProvider,
  GuestSandboxWithUserRow,
} from '@/shared/index.js';
import { AppError } from '@/shared/index.js';

import type { createGuestDockerService } from './guest-docker.service.js';
import {
  detectHostAvailableProviders,
  syncGuestProviderCredentials,
} from './guest-credentials-sync.service.js';

const ALL_GUEST_PROVIDERS: GuestSandboxProvider[] = ['claude', 'codex', 'antigravity'];
const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{3,32}$/;
const PORT_RANGE_START = 18_100;
const PORT_RANGE_END = 18_999;
const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const DEFAULT_IDLE_STOP_MS = 2 * 60 * 60 * 1000;

type CreateGuestAccountInput = {
  username: string;
  password?: string | null;
  displayName?: string | null;
  expiresInHours?: number | null;
  expiresAt?: string | null;
  allowedProviders?: GuestSandboxProvider[];
  autoStart?: boolean;
};

type UpdateGuestAccountInput = {
  displayName?: string | null;
  isActive?: boolean;
  expiresInHours?: number | null;
  expiresAt?: string | null;
  clearExpiration?: boolean;
  password?: string | null;
  allowedProviders?: GuestSandboxProvider[];
};

type GuestAccountView = {
  id: number;
  userId: number;
  username: string;
  slug: string;
  displayName: string | null;
  isActive: boolean;
  isExpired: boolean;
  status: 'running' | 'stopped' | 'expired' | 'disabled';
  containerName: string;
  containerState: 'running' | 'stopped' | 'missing';
  workspacePath: string;
  allowedProviders: GuestSandboxProvider[];
  expiresAt: string | null;
  lastLogin: string | null;
  lastActiveAt: string | null;
  lastSyncedAt: string | null;
  createdAt: string;
};

type GuestSandboxesDependencies = {
  guestsRootDir?: string;
  hostHomeDir?: string;
  idleStopMs?: number;
  users: {
    createGuestUser(username: string, passwordHash: string, expiresAt: string | null): { id: number | bigint; username: string };
    getUserByUsernameIncludingInactive(username: string): { id: number } | undefined;
    updateUserPassword(userId: number, passwordHash: string): void;
    updateUserActiveStatus(userId: number, isActive: boolean): void;
    updateUserExpiration(userId: number, expiresAt: string | null): void;
    deleteUserById(userId: number): boolean;
  };
  sandboxes: {
    create(input: {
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
    }): GuestSandboxWithUserRow;
    listAll(): GuestSandboxWithUserRow[];
    getById(id: number): GuestSandboxWithUserRow | undefined;
    getByUserId(userId: number): GuestSandboxWithUserRow | undefined;
    listAllocatedPorts(): number[];
    update(id: number, patch: {
      displayName?: string | null;
      allowedProvidersJson?: string;
      expiresAt?: string | null;
      hostPort?: number | null;
      lastSyncedAt?: string | null;
    }): GuestSandboxWithUserRow | undefined;
    touchLastActive(userId: number, timestampIso?: string): void;
    touchLastSynced(id: number, timestampIso?: string): void;
  };
  transaction: {
    run<T>(callback: () => T): T;
  };
  hashPassword(password: string): Promise<string>;
  docker: ReturnType<typeof createGuestDockerService>;
  syncCredentials?: typeof syncGuestProviderCredentials;
  detectHostProviders?: typeof detectHostAvailableProviders;
  isPortFree?: (port: number) => Promise<boolean>;
  resolveDefaultLanguage?: () => string | null;
};

function generateReadablePassword(length = 14): string {
  const bytes = randomBytes(length);
  let output = '';
  for (let index = 0; index < length; index += 1) {
    output += PASSWORD_ALPHABET[bytes[index] % PASSWORD_ALPHABET.length];
  }
  return output;
}

function buildGuestSlug(username: string): string {
  const sanitized = username
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20) || 'guest';
  const suffix = randomBytes(3).toString('hex');
  return `${sanitized}-${suffix}`;
}

function parseAllowedProviders(rawJson: string): GuestSandboxProvider[] {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!Array.isArray(parsed)) {
      return [...ALL_GUEST_PROVIDERS];
    }
    const filtered = parsed.filter(
      (item): item is GuestSandboxProvider =>
        typeof item === 'string' && ALL_GUEST_PROVIDERS.includes(item as GuestSandboxProvider),
    );
    return filtered.length > 0 ? Array.from(new Set(filtered)) : [...ALL_GUEST_PROVIDERS];
  } catch {
    return [...ALL_GUEST_PROVIDERS];
  }
}

function normalizeRequestedProviders(
  requested: GuestSandboxProvider[] | undefined,
  fallbackProviders: GuestSandboxProvider[],
): GuestSandboxProvider[] {
  if (!requested) {
    return fallbackProviders.length > 0 ? fallbackProviders : [...ALL_GUEST_PROVIDERS];
  }

  const normalized = Array.from(
    new Set(
      requested.filter((provider): provider is GuestSandboxProvider => ALL_GUEST_PROVIDERS.includes(provider)),
    ),
  );
  if (normalized.length === 0) {
    throw new AppError('Select at least one AI provider for the guest account', {
      code: 'GUEST_PROVIDERS_REQUIRED',
      statusCode: 400,
    });
  }
  return normalized;
}

function resolveExpirationIso(
  expiresAtInput: string | null | undefined,
  expiresInHoursInput: number | null | undefined,
  nowMs = Date.now(),
): string | null {
  if (typeof expiresInHoursInput === 'number') {
    if (!Number.isFinite(expiresInHoursInput) || expiresInHoursInput <= 0) {
      throw new AppError('expiresInHours must be a positive number', {
        code: 'GUEST_INVALID_EXPIRATION',
        statusCode: 400,
      });
    }
    return new Date(nowMs + expiresInHoursInput * 60 * 60 * 1000).toISOString();
  }

  if (typeof expiresAtInput === 'string' && expiresAtInput.trim()) {
    const parsed = Date.parse(expiresAtInput);
    if (Number.isNaN(parsed) || parsed <= nowMs) {
      throw new AppError('expiresAt must be a valid future ISO timestamp', {
        code: 'GUEST_INVALID_EXPIRATION',
        statusCode: 400,
      });
    }
    return new Date(parsed).toISOString();
  }

  return null;
}

function defaultIsPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, '127.0.0.1');
  });
}

function normalizeTimestampToIso(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const normalized = trimmed.includes('T') ? trimmed : `${trimmed.replace(' ', 'T')}Z`;
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? trimmed : new Date(parsed).toISOString();
}

function toGuestAccountView(
  row: GuestSandboxWithUserRow,
  containerState: 'running' | 'stopped' | 'missing',
): GuestAccountView {
  const isActive = row.is_active === 1;
  const isExpired = isAccountExpired(row.expires_at);
  const status: GuestAccountView['status'] = !isActive
    ? 'disabled'
    : isExpired
      ? 'expired'
      : containerState === 'running'
        ? 'running'
        : 'stopped';

  return {
    id: row.id,
    userId: row.user_id,
    username: row.username,
    slug: row.slug,
    displayName: row.display_name,
    isActive,
    isExpired,
    status,
    containerName: row.container_name,
    containerState,
    workspacePath: row.workspace_path,
    allowedProviders: parseAllowedProviders(row.allowed_providers),
    expiresAt: normalizeTimestampToIso(row.expires_at),
    lastLogin: normalizeTimestampToIso(row.last_login),
    lastActiveAt: normalizeTimestampToIso(row.last_active_at),
    lastSyncedAt: normalizeTimestampToIso(row.last_synced_at),
    createdAt: normalizeTimestampToIso(row.created_at) ?? row.created_at,
  };
}

/**
 * Used by Guest Sandboxes routes, HTTP/WS proxy, and Auth hooks to manage
 * temporary guest accounts, isolated workspaces, credential sync, and Docker
 * container lifecycle.
 */
export function createGuestSandboxesService(dependencies: GuestSandboxesDependencies) {
  const hostHomeDir = dependencies.hostHomeDir ?? os.homedir();
  const guestsRootDir = dependencies.guestsRootDir
    ?? (process.env.CLOUDCLI_GUESTS_ROOT || path.join(hostHomeDir, '.cloudcli', 'guests'));
  const syncCredentials = dependencies.syncCredentials ?? syncGuestProviderCredentials;
  const detectHostProviders = dependencies.detectHostProviders ?? detectHostAvailableProviders;
  const isPortFree = dependencies.isPortFree ?? defaultIsPortFree;
  const parsedIdleStop = Number.parseInt(process.env.CLOUDCLI_GUEST_IDLE_STOP_MS ?? '', 10);
  const idleStopMs = dependencies.idleStopMs
    ?? (Number.isFinite(parsedIdleStop) && parsedIdleStop >= 0 ? parsedIdleStop : DEFAULT_IDLE_STOP_MS);

  const inFlightStarts = new Map<number, Promise<GuestProxyTarget>>();

  const allocateHostPort = async (): Promise<number> => {
    const usedPorts = new Set(dependencies.sandboxes.listAllocatedPorts());
    for (let port = PORT_RANGE_START; port <= PORT_RANGE_END; port += 1) {
      if (usedPorts.has(port)) {
        continue;
      }
      if (await isPortFree(port)) {
        return port;
      }
    }

    throw new AppError('No available loopback ports for guest sandbox containers', {
      code: 'GUEST_NO_AVAILABLE_PORT',
      statusCode: 503,
    });
  };

  const resolveOrAllocatePort = async (row: GuestSandboxWithUserRow): Promise<number> => {
    if (row.host_port && row.host_port >= PORT_RANGE_START && row.host_port <= PORT_RANGE_END) {
      return row.host_port;
    }
    const nextPort = await allocateHostPort();
    dependencies.sandboxes.update(row.id, { hostPort: nextPort });
    return nextPort;
  };

  const ensureGuestRunningInternal = async (
    userId: number,
    options: { forceRecreate?: boolean; resyncCredentials?: boolean } = {},
  ): Promise<GuestProxyTarget> => {
    const row = dependencies.sandboxes.getByUserId(userId);
    if (!row) {
      throw new AppError('Guest sandbox configuration not found', {
        code: 'GUEST_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (row.is_active !== 1) {
      throw new AppError('This guest account has been disabled', {
        code: 'GUEST_ACCOUNT_DISABLED',
        statusCode: 403,
      });
    }
    if (isAccountExpired(row.expires_at)) {
      throw new AppError('This temporary guest account has expired', {
        code: 'GUEST_ACCOUNT_EXPIRED',
        statusCode: 403,
      });
    }

    const allowedProviders = parseAllowedProviders(row.allowed_providers);
    const hostPort = await resolveOrAllocatePort(row);

    const existingState = options.forceRecreate
      ? 'stopped'
      : await dependencies.docker.inspectContainerState(row.container_name);

    if (options.resyncCredentials || existingState !== 'running') {
      await mkdir(row.workspace_path, { recursive: true, mode: 0o755 });
      await mkdir(row.home_path, { recursive: true, mode: 0o700 });
      await syncCredentials({
        hostHomeDir,
        guestHomeDir: row.home_path,
        guestUsername: row.username,
        allowedProviders,
      });
      dependencies.sandboxes.touchLastSynced(row.id);
    }

    await dependencies.docker.ensureContainerStarted(
      {
        containerName: row.container_name,
        slug: row.slug,
        username: row.username,
        hostPort,
        workspacePath: row.workspace_path,
        homePath: row.home_path,
        internalToken: row.internal_token,
        allowedProviders,
        defaultLanguage: dependencies.resolveDefaultLanguage?.() ?? null,
      },
      { forceRecreate: options.forceRecreate },
    );

    dependencies.sandboxes.touchLastActive(userId);

    return {
      guestId: row.id,
      userId: row.user_id,
      username: row.username,
      slug: row.slug,
      containerName: row.container_name,
      hostPort,
      internalToken: row.internal_token,
      workspacePath: row.workspace_path,
      allowedProviders,
    };
  };

  return {
    async getOverview() {
      const [dockerStatus, containerStates] = await Promise.all([
        dependencies.docker.getDockerStatus(),
        dependencies.docker.listManagedContainerStates(),
      ]);
      const availableProviders = detectHostProviders();
      const guests = dependencies.sandboxes
        .listAll()
        .map((row) => toGuestAccountView(row, containerStates.get(row.container_name) ?? 'missing'));

      return {
        docker: dockerStatus,
        availableProviders,
        guestsRootDir,
        guests,
      };
    },

    async buildGuestImage() {
      return dependencies.docker.buildGuestImage();
    },

    getGuestAccountProfile(userId: number) {
      const row = dependencies.sandboxes.getByUserId(userId);
      if (!row) {
        return null;
      }
      return {
        defaultWorkspacePath: '/workspace',
        allowedProviders: parseAllowedProviders(row.allowed_providers),
        expiresAt: normalizeTimestampToIso(row.expires_at),
      };
    },

    async createGuest(input: CreateGuestAccountInput) {
      const username = (input.username ?? '').trim();
      if (!USERNAME_PATTERN.test(username)) {
        throw new AppError(
          'Username must be 3-32 characters using letters, numbers, dots, underscores, or hyphens',
          { code: 'GUEST_INVALID_USERNAME', statusCode: 400 },
        );
      }

      if (dependencies.users.getUserByUsernameIncludingInactive(username)) {
        throw new AppError(`Username "${username}" already exists`, {
          code: 'GUEST_USERNAME_EXISTS',
          statusCode: 409,
        });
      }

      const providedPassword = typeof input.password === 'string' ? input.password.trim() : '';
      if (providedPassword && providedPassword.length < 6) {
        throw new AppError('Password must be at least 6 characters', {
          code: 'GUEST_PASSWORD_TOO_SHORT',
          statusCode: 400,
        });
      }
      const plaintextPassword = providedPassword || generateReadablePassword();
      const expiresAt = resolveExpirationIso(input.expiresAt, input.expiresInHours);
      const hostProviders = detectHostProviders();
      const allowedProviders = normalizeRequestedProviders(input.allowedProviders, hostProviders);
      const displayName = typeof input.displayName === 'string' && input.displayName.trim()
        ? input.displayName.trim().slice(0, 64)
        : null;

      const autoStart = input.autoStart !== false;
      if (autoStart) {
        const dockerStatus = await dependencies.docker.getDockerStatus();
        if (!dockerStatus.dockerAvailable) {
          throw new AppError(
            `Docker is unavailable on the host${dockerStatus.error ? `: ${dockerStatus.error}` : ''}`,
            { code: 'GUEST_DOCKER_UNAVAILABLE', statusCode: 503 },
          );
        }
        if (!dockerStatus.imageReady) {
          throw new AppError(
            `Guest base image "${dockerStatus.imageName}" is not built yet. Build it first from Guest Accounts settings.`,
            { code: 'GUEST_IMAGE_NOT_READY', statusCode: 409 },
          );
        }
      }

      const slug = buildGuestSlug(username);
      const containerName = `cloudagent-guest-${slug}`;
      const guestRoot = path.join(guestsRootDir, slug);
      const workspacePath = path.join(guestRoot, 'workspace');
      const homePath = path.join(guestRoot, 'home');
      const internalToken = randomBytes(32).toString('hex');
      const hostPort = await allocateHostPort();
      const passwordHash = await dependencies.hashPassword(plaintextPassword);

      await mkdir(workspacePath, { recursive: true, mode: 0o755 });
      await mkdir(homePath, { recursive: true, mode: 0o700 });

      const createdRow = dependencies.transaction.run(() => {
        const user = dependencies.users.createGuestUser(username, passwordHash, expiresAt);
        return dependencies.sandboxes.create({
          userId: Number(user.id),
          slug,
          displayName,
          containerName,
          hostPort,
          workspacePath,
          homePath,
          internalToken,
          allowedProvidersJson: JSON.stringify(allowedProviders),
          expiresAt,
        });
      });

      try {
        await syncCredentials({
          hostHomeDir,
          guestHomeDir: homePath,
          guestUsername: username,
          allowedProviders,
        });
        dependencies.sandboxes.touchLastSynced(createdRow.id);

        if (autoStart) {
          await dependencies.docker.ensureContainerStarted({
            containerName,
            slug,
            username,
            hostPort,
            workspacePath,
            homePath,
            internalToken,
            allowedProviders,
            defaultLanguage: dependencies.resolveDefaultLanguage?.() ?? null,
          });
        }
      } catch (error) {
        await dependencies.docker.removeContainer(containerName);
        dependencies.users.deleteUserById(createdRow.user_id);
        await rm(guestRoot, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }

      const refreshedRow = dependencies.sandboxes.getById(createdRow.id) ?? createdRow;
      const containerState = autoStart ? 'running' : 'missing';
      return {
        guest: toGuestAccountView(refreshedRow, containerState),
        credentials: {
          username,
          password: plaintextPassword,
        },
      };
    },

    async ensureGuestRunning(userId: number): Promise<GuestProxyTarget> {
      const existingPromise = inFlightStarts.get(userId);
      if (existingPromise) {
        return existingPromise;
      }

      const startPromise = ensureGuestRunningInternal(userId).finally(() => {
        if (inFlightStarts.get(userId) === startPromise) {
          inFlightStarts.delete(userId);
        }
      });
      inFlightStarts.set(userId, startPromise);
      return startPromise;
    },

    touchGuestActivity(userId: number): void {
      dependencies.sandboxes.touchLastActive(userId);
    },

    async updateGuest(guestId: number, input: UpdateGuestAccountInput) {
      const existing = dependencies.sandboxes.getById(guestId);
      if (!existing) {
        throw new AppError('Guest account not found', {
          code: 'GUEST_NOT_FOUND',
          statusCode: 404,
        });
      }

      let resetPasswordPlaintext: string | null = null;
      if (input.password !== undefined) {
        const trimmed = typeof input.password === 'string' ? input.password.trim() : '';
        if (trimmed && trimmed.length < 6) {
          throw new AppError('Password must be at least 6 characters', {
            code: 'GUEST_PASSWORD_TOO_SHORT',
            statusCode: 400,
          });
        }
        resetPasswordPlaintext = trimmed || generateReadablePassword();
        const passwordHash = await dependencies.hashPassword(resetPasswordPlaintext);
        dependencies.users.updateUserPassword(existing.user_id, passwordHash);
      }

      let nextExpiresAt = existing.expires_at;
      if (input.clearExpiration) {
        nextExpiresAt = null;
        dependencies.users.updateUserExpiration(existing.user_id, null);
      } else if (input.expiresAt !== undefined || input.expiresInHours !== undefined) {
        nextExpiresAt = resolveExpirationIso(input.expiresAt, input.expiresInHours);
        dependencies.users.updateUserExpiration(existing.user_id, nextExpiresAt);
      }

      if (typeof input.isActive === 'boolean') {
        dependencies.users.updateUserActiveStatus(existing.user_id, input.isActive);
      }

      const providersChanged = input.allowedProviders !== undefined;
      const nextAllowedProviders = providersChanged
        ? normalizeRequestedProviders(input.allowedProviders, detectHostProviders())
        : parseAllowedProviders(existing.allowed_providers);

      const nextDisplayName = input.displayName === undefined
        ? undefined
        : (typeof input.displayName === 'string' && input.displayName.trim()
          ? input.displayName.trim().slice(0, 64)
          : null);

      dependencies.sandboxes.update(guestId, {
        ...(nextDisplayName !== undefined ? { displayName: nextDisplayName } : {}),
        ...(providersChanged ? { allowedProvidersJson: JSON.stringify(nextAllowedProviders) } : {}),
        ...(nextExpiresAt !== existing.expires_at ? { expiresAt: nextExpiresAt } : {}),
      });

      const updated = dependencies.sandboxes.getById(guestId);
      if (!updated) {
        throw new AppError('Guest account not found after update', {
          code: 'GUEST_NOT_FOUND',
          statusCode: 404,
        });
      }

      const containerStateBefore = await dependencies.docker.inspectContainerState(updated.container_name);
      if (updated.is_active === 0 || isAccountExpired(updated.expires_at)) {
        if (containerStateBefore === 'running') {
          await dependencies.docker.stopContainer(updated.container_name);
        }
      } else if (providersChanged) {
        await syncCredentials({
          hostHomeDir,
          guestHomeDir: updated.home_path,
          guestUsername: updated.username,
          allowedProviders: nextAllowedProviders,
        });
        dependencies.sandboxes.touchLastSynced(updated.id);
        if (containerStateBefore === 'running') {
          await ensureGuestRunningInternal(updated.user_id, { forceRecreate: true });
        }
      }

      const finalRow = dependencies.sandboxes.getById(guestId) ?? updated;
      const finalState = await dependencies.docker.inspectContainerState(finalRow.container_name);
      return {
        guest: toGuestAccountView(finalRow, finalState),
        ...(resetPasswordPlaintext
          ? { credentials: { username: finalRow.username, password: resetPasswordPlaintext } }
          : {}),
      };
    },

    async startGuest(guestId: number) {
      const existing = dependencies.sandboxes.getById(guestId);
      if (!existing) {
        throw new AppError('Guest account not found', {
          code: 'GUEST_NOT_FOUND',
          statusCode: 404,
        });
      }
      await ensureGuestRunningInternal(existing.user_id, { resyncCredentials: true });
      const refreshed = dependencies.sandboxes.getById(guestId) ?? existing;
      const state = await dependencies.docker.inspectContainerState(refreshed.container_name);
      return toGuestAccountView(refreshed, state);
    },

    async stopGuest(guestId: number) {
      const existing = dependencies.sandboxes.getById(guestId);
      if (!existing) {
        throw new AppError('Guest account not found', {
          code: 'GUEST_NOT_FOUND',
          statusCode: 404,
        });
      }
      await dependencies.docker.stopContainer(existing.container_name);
      const state = await dependencies.docker.inspectContainerState(existing.container_name);
      return toGuestAccountView(existing, state);
    },

    async syncGuestCredentials(guestId: number) {
      const existing = dependencies.sandboxes.getById(guestId);
      if (!existing) {
        throw new AppError('Guest account not found', {
          code: 'GUEST_NOT_FOUND',
          statusCode: 404,
        });
      }

      const result = await syncCredentials({
        hostHomeDir,
        guestHomeDir: existing.home_path,
        guestUsername: existing.username,
        allowedProviders: parseAllowedProviders(existing.allowed_providers),
      });
      dependencies.sandboxes.touchLastSynced(existing.id);

      const refreshed = dependencies.sandboxes.getById(guestId) ?? existing;
      const state = await dependencies.docker.inspectContainerState(refreshed.container_name);
      return {
        guest: toGuestAccountView(refreshed, state),
        syncedProviders: result.syncedProviders,
        syncedFiles: result.syncedFiles,
      };
    },

    async deleteGuest(guestId: number, options: { deleteWorkspace?: boolean } = {}) {
      const existing = dependencies.sandboxes.getById(guestId);
      if (!existing) {
        throw new AppError('Guest account not found', {
          code: 'GUEST_NOT_FOUND',
          statusCode: 404,
        });
      }

      await dependencies.docker.removeContainer(existing.container_name);
      dependencies.users.deleteUserById(existing.user_id);

      const deleteWorkspace = options.deleteWorkspace !== false;
      const guestRoot = path.dirname(existing.home_path);
      if (deleteWorkspace) {
        await rm(guestRoot, { recursive: true, force: true }).catch(() => undefined);
      } else {
        await rm(existing.home_path, { recursive: true, force: true }).catch(() => undefined);
      }

      return { deleted: true, deletedWorkspace: deleteWorkspace };
    },

    async runLifecycleSweep(nowMs = Date.now()): Promise<{ stoppedExpired: number; stoppedIdle: number }> {
      const containerStates = await dependencies.docker.listManagedContainerStates();
      const rows = dependencies.sandboxes.listAll();
      let stoppedExpired = 0;
      let stoppedIdle = 0;

      for (const row of rows) {
        if (containerStates.get(row.container_name) !== 'running') {
          continue;
        }

        const expiredOrDisabled = row.is_active !== 1 || isAccountExpired(row.expires_at, nowMs);
        if (expiredOrDisabled) {
          await dependencies.docker.stopContainer(row.container_name);
          stoppedExpired += 1;
          continue;
        }

        if (idleStopMs > 0) {
          const referenceTime = normalizeTimestampToIso(row.last_active_at ?? row.last_login ?? row.created_at);
          const referenceMs = referenceTime ? Date.parse(referenceTime) : Number.NaN;
          if (!Number.isNaN(referenceMs) && nowMs - referenceMs >= idleStopMs) {
            await dependencies.docker.stopContainer(row.container_name);
            stoppedIdle += 1;
          }
        }
      }

      return { stoppedExpired, stoppedIdle };
    },
  };
}
