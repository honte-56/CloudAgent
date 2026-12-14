import express from 'express';

import type { GuestSandboxProvider } from '@/shared/index.js';
import { AppError, asyncHandler } from '@/shared/index.js';
import { createApiSuccessResponse } from '@/shared/utils.js';

import type { createGuestSandboxesService } from './guest-sandboxes.service.js';

const VALID_PROVIDERS = new Set<GuestSandboxProvider>(['claude', 'codex', 'antigravity']);

function readBodyObject(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? body as Record<string, unknown>
    : {};
}

function parseGuestId(rawId: unknown): number {
  const parsed = Number.parseInt(typeof rawId === 'string' ? rawId : '', 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new AppError('Invalid guest account ID', {
      code: 'GUEST_INVALID_ID',
      statusCode: 400,
    });
  }
  return parsed;
}

function parseOptionalString(value: unknown): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new AppError('Expected string value', {
      code: 'GUEST_INVALID_INPUT',
      statusCode: 400,
    });
  }
  return value;
}

function parseOptionalNumber(value: unknown, fieldName: string): number | null | undefined {
  if (value === undefined || value === null || value === '') {
    return value === null ? null : undefined;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    throw new AppError(`${fieldName} must be a valid number`, {
      code: 'GUEST_INVALID_INPUT',
      statusCode: 400,
    });
  }
  return parsed;
}

function parseOptionalProviders(value: unknown): GuestSandboxProvider[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new AppError('allowedProviders must be an array', {
      code: 'GUEST_INVALID_PROVIDERS',
      statusCode: 400,
    });
  }
  return value.filter(
    (item): item is GuestSandboxProvider =>
      typeof item === 'string' && VALID_PROVIDERS.has(item as GuestSandboxProvider),
  );
}

/**
 * Used by Guest Sandboxes module composition to expose admin-only REST routes
 * for creating, controlling, and deleting isolated guest sandbox accounts.
 */
export function createGuestSandboxesRouter(
  service: ReturnType<typeof createGuestSandboxesService>,
): express.Router {
  const router = express.Router();

  router.get(
    '/',
    asyncHandler(async (_req, res) => {
      const overview = await service.getOverview();
      res.json(createApiSuccessResponse(overview));
    }),
  );

  router.post(
    '/build-image',
    asyncHandler(async (_req, res) => {
      const result = await service.buildGuestImage();
      res.json(createApiSuccessResponse(result));
    }),
  );

  router.post(
    '/',
    asyncHandler(async (req, res) => {
      const body = readBodyObject(req.body);
      const username = parseOptionalString(body.username);
      if (!username) {
        throw new AppError('username is required', {
          code: 'GUEST_INVALID_USERNAME',
          statusCode: 400,
        });
      }

      const result = await service.createGuest({
        username,
        password: parseOptionalString(body.password),
        displayName: parseOptionalString(body.displayName),
        expiresInHours: parseOptionalNumber(body.expiresInHours, 'expiresInHours'),
        expiresAt: parseOptionalString(body.expiresAt),
        allowedProviders: parseOptionalProviders(body.allowedProviders),
        autoStart: typeof body.autoStart === 'boolean' ? body.autoStart : true,
      });

      res.status(201).json(createApiSuccessResponse(result));
    }),
  );

  router.patch(
    '/:id',
    asyncHandler(async (req, res) => {
      const guestId = parseGuestId(req.params.id);
      const body = readBodyObject(req.body);
      const result = await service.updateGuest(guestId, {
        displayName: parseOptionalString(body.displayName),
        isActive: typeof body.isActive === 'boolean' ? body.isActive : undefined,
        expiresInHours: parseOptionalNumber(body.expiresInHours, 'expiresInHours'),
        expiresAt: parseOptionalString(body.expiresAt),
        clearExpiration: body.clearExpiration === true,
        password: parseOptionalString(body.password),
        allowedProviders: parseOptionalProviders(body.allowedProviders),
      });

      res.json(createApiSuccessResponse(result));
    }),
  );

  router.post(
    '/:id/start',
    asyncHandler(async (req, res) => {
      const guestId = parseGuestId(req.params.id);
      const guest = await service.startGuest(guestId);
      res.json(createApiSuccessResponse({ guest }));
    }),
  );

  router.post(
    '/:id/stop',
    asyncHandler(async (req, res) => {
      const guestId = parseGuestId(req.params.id);
      const guest = await service.stopGuest(guestId);
      res.json(createApiSuccessResponse({ guest }));
    }),
  );

  router.post(
    '/:id/sync-credentials',
    asyncHandler(async (req, res) => {
      const guestId = parseGuestId(req.params.id);
      const result = await service.syncGuestCredentials(guestId);
      res.json(createApiSuccessResponse(result));
    }),
  );

  router.delete(
    '/:id',
    asyncHandler(async (req, res) => {
      const guestId = parseGuestId(req.params.id);
      const deleteWorkspaceParam = typeof req.query.deleteWorkspace === 'string'
        ? req.query.deleteWorkspace
        : undefined;
      const deleteWorkspace = deleteWorkspaceParam !== 'false' && deleteWorkspaceParam !== '0';
      const result = await service.deleteGuest(guestId, { deleteWorkspace });
      res.json(createApiSuccessResponse(result));
    }),
  );

  return router;
}
