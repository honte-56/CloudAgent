import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { GuestSandboxWithUserRow } from '@/shared/index.js';
import { AppError } from '@/shared/index.js';

import type { createGuestDockerService } from '../guest-docker.service.js';
import { createGuestSandboxesService } from '../guest-sandboxes.service.js';

function createTestHarness(guestsRootDir: string) {
  let nextUserId = 10;
  let nextSandboxId = 1;
  const users = new Map<number, {
    id: number;
    username: string;
    passwordHash: string;
    isActive: number;
    expiresAt: string | null;
  }>();
  const sandboxes = new Map<number, GuestSandboxWithUserRow>();
  const containerStates = new Map<string, 'running' | 'stopped' | 'missing'>();
  const dockerCalls: string[] = [];
  const startedSpecs: Array<{ containerName: string; defaultLanguage?: string | null }> = [];

  const toJoinedRow = (row: GuestSandboxWithUserRow): GuestSandboxWithUserRow => {
    const user = users.get(row.user_id);
    return {
      ...row,
      username: user?.username ?? row.username,
      is_active: user?.isActive ?? row.is_active,
      expires_at: user?.expiresAt ?? row.expires_at,
    };
  };

  const docker = {
    getImageName: () => 'cloudagent-guest:latest',
    buildDockerRunArgs: () => [],
    getDockerStatus: async () => ({
      dockerAvailable: true,
      imageName: 'cloudagent-guest:latest',
      imageReady: true,
    }),
    buildGuestImage: async () => ({ imageName: 'cloudagent-guest:latest' }),
    listManagedContainerStates: async () => new Map(containerStates),
    inspectContainerState: async (name: string) => containerStates.get(name) ?? 'missing',
    ensureContainerStarted: async (spec: { containerName: string; defaultLanguage?: string | null }) => {
      dockerCalls.push(`start:${spec.containerName}`);
      startedSpecs.push(spec);
      containerStates.set(spec.containerName, 'running');
    },
    stopContainer: async (name: string) => {
      dockerCalls.push(`stop:${name}`);
      containerStates.set(name, 'stopped');
    },
    removeContainer: async (name: string) => {
      dockerCalls.push(`rm:${name}`);
      containerStates.delete(name);
    },
  } as unknown as ReturnType<typeof createGuestDockerService>;

  const service = createGuestSandboxesService({
    guestsRootDir,
    hostHomeDir: guestsRootDir,
    idleStopMs: 60_000,
    users: {
      createGuestUser: (username, passwordHash, expiresAt) => {
        const id = nextUserId++;
        users.set(id, { id, username, passwordHash, isActive: 1, expiresAt });
        return { id, username };
      },
      getUserByUsernameIncludingInactive: (username) =>
        Array.from(users.values()).find((user) => user.username === username),
      updateUserPassword: (userId, passwordHash) => {
        const user = users.get(userId);
        if (user) user.passwordHash = passwordHash;
      },
      updateUserActiveStatus: (userId, isActive) => {
        const user = users.get(userId);
        if (user) user.isActive = isActive ? 1 : 0;
      },
      updateUserExpiration: (userId, expiresAt) => {
        const user = users.get(userId);
        if (user) user.expiresAt = expiresAt;
      },
      deleteUserById: (userId) => {
        const existed = users.delete(userId);
        for (const [id, row] of sandboxes.entries()) {
          if (row.user_id === userId) sandboxes.delete(id);
        }
        return existed;
      },
    },
    sandboxes: {
      create: (input) => {
        const id = nextSandboxId++;
        const now = new Date().toISOString();
        const user = users.get(input.userId)!;
        const row: GuestSandboxWithUserRow = {
          id,
          user_id: input.userId,
          slug: input.slug,
          display_name: input.displayName,
          container_name: input.containerName,
          host_port: input.hostPort,
          workspace_path: input.workspacePath,
          home_path: input.homePath,
          internal_token: input.internalToken,
          allowed_providers: input.allowedProvidersJson,
          expires_at: input.expiresAt,
          last_active_at: null,
          last_synced_at: null,
          created_at: now,
          updated_at: now,
          username: user.username,
          is_active: user.isActive,
          last_login: null,
        };
        sandboxes.set(id, row);
        return row;
      },
      listAll: () => Array.from(sandboxes.values()).map(toJoinedRow),
      getById: (id) => {
        const row = sandboxes.get(id);
        return row ? toJoinedRow(row) : undefined;
      },
      getByUserId: (userId) => {
        const row = Array.from(sandboxes.values()).find((entry) => entry.user_id === userId);
        return row ? toJoinedRow(row) : undefined;
      },
      listAllocatedPorts: () =>
        Array.from(sandboxes.values())
          .map((row) => row.host_port)
          .filter((port): port is number => typeof port === 'number'),
      update: (id, patch) => {
        const row = sandboxes.get(id);
        if (!row) return undefined;
        if (patch.displayName !== undefined) row.display_name = patch.displayName;
        if (patch.allowedProvidersJson !== undefined) row.allowed_providers = patch.allowedProvidersJson;
        if (patch.expiresAt !== undefined) row.expires_at = patch.expiresAt;
        if (patch.hostPort !== undefined) row.host_port = patch.hostPort;
        if (patch.lastSyncedAt !== undefined) row.last_synced_at = patch.lastSyncedAt;
        return toJoinedRow(row);
      },
      touchLastActive: (userId, timestampIso = new Date().toISOString()) => {
        for (const row of sandboxes.values()) {
          if (row.user_id === userId) row.last_active_at = timestampIso;
        }
      },
      touchLastSynced: (id, timestampIso = new Date().toISOString()) => {
        const row = sandboxes.get(id);
        if (row) row.last_synced_at = timestampIso;
      },
    },
    transaction: { run: (callback) => callback() },
    hashPassword: async (password) => `hash:${password}`,
    docker,
    syncCredentials: async ({ allowedProviders }) => ({ syncedProviders: allowedProviders, syncedFiles: [] }),
    detectHostProviders: () => ['claude', 'codex', 'antigravity'],
    isPortFree: async () => true,
    resolveDefaultLanguage: () => 'zh-CN',
  });

  return { service, dockerCalls, startedSpecs, containerStates, sandboxes, users };
}

test('createGuest provisions workspace, generates password, starts container, and supports lifecycle sweep & deletion', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'guest-service-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const { service, dockerCalls, startedSpecs, sandboxes } = createTestHarness(root);

  const created = await service.createGuest({
    username: 'alice-friend',
    expiresInHours: 24,
    allowedProviders: ['claude', 'antigravity'],
  });

  assert.equal(created.guest.username, 'alice-friend');
  assert.equal(created.guest.status, 'running');
  assert.deepEqual(created.guest.allowedProviders, ['claude', 'antigravity']);
  assert.equal(startedSpecs[0]?.defaultLanguage, 'zh-CN');
  assert.equal(created.credentials.password.length, 14);
  await access(created.guest.workspacePath);

  // Duplicate username rejected
  await assert.rejects(
    service.createGuest({ username: 'alice-friend' }),
    (error: unknown) => error instanceof AppError && error.code === 'GUEST_USERNAME_EXISTS',
  );

  // Disabling immediately stops the container
  const disabled = await service.updateGuest(created.guest.id, { isActive: false });
  assert.equal(disabled.guest.status, 'disabled');
  assert.ok(dockerCalls.some((call) => call.startsWith('stop:')));

  // Re-enabling and starting works, then idle sweep stops inactive containers
  await service.updateGuest(created.guest.id, { isActive: true });
  await service.startGuest(created.guest.id);
  const row = sandboxes.get(created.guest.id)!;
  row.last_active_at = new Date(Date.now() - 120_000).toISOString();
  const sweepResult = await service.runLifecycleSweep();
  assert.equal(sweepResult.stoppedIdle, 1);

  // Delete cleans up container and workspace directory
  const deleted = await service.deleteGuest(created.guest.id, { deleteWorkspace: true });
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.deletedWorkspace, true);
  await assert.rejects(access(created.guest.workspacePath));
});
