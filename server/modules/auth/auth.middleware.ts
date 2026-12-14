import { createHash, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';

import type { NextFunction, Request, Response } from 'express';

import { appConfigDb, userDb } from '@/modules/database/index.js';
import type { UserRole } from '@/shared/index.js';

type JwtAdapter = {
  sign(payload: Record<string, unknown>, secret: string, options?: { expiresIn?: string | number }): string;
  verify(token: string, secret: string): unknown;
  TokenExpiredError: new (...args: unknown[]) => Error;
};

// jsonwebtoken does not ship TypeScript declarations in this project, so we
// narrow its CommonJS runtime surface here rather than suppressing typechecking.
const require = createRequire(import.meta.url);
const jwt = require('jsonwebtoken') as JwtAdapter;

// Use env var if set, otherwise auto-generate a unique secret per installation
const JWT_SECRET = process.env.JWT_SECRET || appConfigDb.getOrCreateJwtSecret();

/** Header used by the host reverse proxy to authenticate into a guest sandbox container. */
export const GUEST_INTERNAL_TOKEN_HEADER = 'x-cloudagent-guest-token';

type AuthenticatedUserRecord = {
  id: number;
  username: string;
  role: UserRole;
  expires_at: string | null;
  created_at?: string;
  last_login?: string | null;
};

type AuthenticatedRequest = Request & {
  user?: AuthenticatedUserRecord;
};

type JwtPayloadShape = {
  userId: number;
  username?: string;
  role?: UserRole;
  iat?: number;
  exp?: number;
};

type TokenResolutionResult =
  | {
      ok: true;
      user: AuthenticatedUserRecord;
      refreshedToken: string | null;
    }
  | {
      ok: false;
      code: 'AUTH_TOKEN_INVALID' | 'AUTH_TOKEN_EXPIRED' | 'AUTH_ACCOUNT_EXPIRED';
      message: string;
      headerValue: 'invalid-token' | 'session-expired';
    };

/**
 * Used by Auth, Guest Sandboxes, and server bootstrap to detect whether this
 * process is running inside a managed guest Docker container.
 */
export function isGuestInstanceMode(): boolean {
  return process.env.CLOUDCLI_GUEST_INSTANCE === '1';
}

/**
 * Used by Auth and Guest Sandboxes to check whether a UTC timestamp has passed.
 * Accepts ISO-8601 strings and SQLite `YYYY-MM-DD HH:MM:SS` timestamps.
 */
export function isAccountExpired(expiresAt: string | null | undefined, nowMs = Date.now()): boolean {
  if (!expiresAt || typeof expiresAt !== 'string') {
    return false;
  }

  const trimmed = expiresAt.trim();
  if (!trimmed) {
    return false;
  }

  const normalized = trimmed.includes('T')
    ? trimmed
    : `${trimmed.replace(' ', 'T')}Z`;
  const parsedMs = Date.parse(normalized);
  if (Number.isNaN(parsedMs)) {
    return false;
  }

  return parsedMs <= nowMs;
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function isValidGuestInternalToken(candidate: string | null | undefined): boolean {
  const expected = process.env.CLOUDCLI_INTERNAL_PROXY_TOKEN?.trim();
  if (!isGuestInstanceMode() || !expected || !candidate) {
    return false;
  }

  return timingSafeEqual(sha256Digest(candidate), sha256Digest(expected));
}

function readSingleHeader(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }
  return null;
}

function readRequestBearerToken(req: Request): string | null {
  const authHeader = readSingleHeader(req.headers.authorization);
  const bearerToken = authHeader?.split(' ')[1];
  if (bearerToken) {
    return bearerToken;
  }

  const queryToken = req.query.token;
  if (typeof queryToken === 'string' && queryToken.length > 0) {
    return queryToken;
  }

  return null;
}

function readRequestGuestProxyToken(req: Request): string | null {
  const headerToken = readSingleHeader(req.headers[GUEST_INTERNAL_TOKEN_HEADER]);
  if (headerToken) {
    return headerToken;
  }

  const queryToken = req.query._guestProxyToken;
  return typeof queryToken === 'string' && queryToken.length > 0 ? queryToken : null;
}

/**
 * Used by Auth middleware and Guest Sandboxes HTTP proxy to verify a bearer JWT,
 * confirm account active/expiry state, and compute half-life token refreshes.
 */
export function resolveUserFromToken(token: string | null | undefined): TokenResolutionResult {
  if (!token) {
    return {
      ok: false,
      code: 'AUTH_TOKEN_INVALID',
      message: 'Access denied. No token provided.',
      headerValue: 'invalid-token',
    };
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET) as JwtPayloadShape;
    const user = userDb.getUserById(Number(decoded.userId));
    if (!user) {
      return {
        ok: false,
        code: 'AUTH_TOKEN_INVALID',
        message: 'Invalid token. User not found.',
        headerValue: 'invalid-token',
      };
    }

    if (isAccountExpired(user.expires_at)) {
      return {
        ok: false,
        code: 'AUTH_ACCOUNT_EXPIRED',
        message: 'Temporary guest account has expired.',
        headerValue: 'session-expired',
      };
    }

    let refreshedToken: string | null = null;
    if (decoded.exp && decoded.iat) {
      const now = Math.floor(Date.now() / 1000);
      const halfLife = (decoded.exp - decoded.iat) / 2;
      if (now > decoded.iat + halfLife) {
        refreshedToken = generateToken(user);
      }
    }

    return {
      ok: true,
      user: {
        id: user.id,
        username: user.username,
        role: user.role ?? 'admin',
        expires_at: user.expires_at ?? null,
        created_at: user.created_at,
        last_login: user.last_login,
      },
      refreshedToken,
    };
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      return {
        ok: false,
        code: 'AUTH_TOKEN_EXPIRED',
        message: 'Session expired. Please log in again.',
        headerValue: 'session-expired',
      };
    }

    console.warn(
      'Token verification failed:',
      error instanceof Error ? error.message : String(error),
    );
    return {
      ok: false,
      code: 'AUTH_TOKEN_INVALID',
      message: 'Invalid token',
      headerValue: 'invalid-token',
    };
  }
}

/** Used by server bootstrap for optional API-wide key validation. */
export const validateApiKey = (req: Request, res: Response, next: NextFunction): void => {
  if (!process.env.API_KEY) {
    next();
    return;
  }

  const apiKey = req.headers['x-api-key'];
  if (apiKey !== process.env.API_KEY) {
    res.status(401).json({ error: 'Invalid API key' });
    return;
  }
  next();
};

/** Used by server bootstrap and Auth routes to authenticate protected HTTP requests. */
export const authenticateToken = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  if (isValidGuestInternalToken(readRequestGuestProxyToken(req))) {
    const localUser = userDb.getFirstUser();
    if (localUser) {
      (req as AuthenticatedRequest).user = {
        id: localUser.id,
        username: localUser.username,
        role: 'admin',
        expires_at: null,
        created_at: localUser.created_at,
        last_login: localUser.last_login,
      };
      next();
      return;
    }
  }

  const token = readRequestBearerToken(req);
  const resolved = resolveUserFromToken(token);
  if (!resolved.ok) {
    res.setHeader('X-Auth-Error', resolved.headerValue);
    res.status(401).json({
      error: resolved.message,
      code: resolved.code,
    });
    return;
  }

  if (resolved.refreshedToken) {
    res.setHeader('X-Refreshed-Token', resolved.refreshedToken);
  }

  (req as AuthenticatedRequest).user = resolved.user;
  next();
};

/** Used by server bootstrap and Guest Sandboxes routes to restrict admin-only endpoints. */
export const requireAdmin = (req: Request, res: Response, next: NextFunction): void => {
  const user = (req as AuthenticatedRequest).user;
  if (!user || user.role !== 'admin') {
    res.status(403).json({
      success: false,
      error: {
        code: 'AUTH_ADMIN_REQUIRED',
        message: 'Administrator access is required for this operation.',
      },
    });
    return;
  }

  next();
};

/** Used by Auth's service composition and middleware to issue and refresh local JWTs. */
export const generateToken = (user: { id: number | bigint; username: string; role?: UserRole }): string => {
  return jwt.sign(
    {
      userId: Number(user.id),
      username: user.username,
      role: user.role ?? 'admin',
    },
    JWT_SECRET,
    { expiresIn: '7d' },
  );
};

/** Used by the WebSocket module to apply the same JWT and guest-proxy boundary as protected HTTP routes. */
export const authenticateWebSocket = (
  token: string | null,
  guestProxyToken?: string | null,
): {
  id: number;
  userId: number;
  username: string;
  role: UserRole;
  expiresAt: string | null;
} | null => {
  if (isValidGuestInternalToken(guestProxyToken)) {
    const localUser = userDb.getFirstUser();
    if (localUser) {
      return {
        id: localUser.id,
        userId: localUser.id,
        username: localUser.username,
        role: 'admin',
        expiresAt: null,
      };
    }
  }

  const resolved = resolveUserFromToken(token);
  if (!resolved.ok) {
    return null;
  }

  return {
    id: resolved.user.id,
    userId: resolved.user.id,
    username: resolved.user.username,
    role: resolved.user.role,
    expiresAt: resolved.user.expires_at,
  };
};
