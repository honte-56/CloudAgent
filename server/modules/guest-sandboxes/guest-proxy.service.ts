import http from 'node:http';

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { WebSocket, type RawData } from 'ws';

import {
  GUEST_INTERNAL_TOKEN_HEADER,
  resolveUserFromToken,
} from '@/modules/auth/index.js';
import type {
  AuthenticatedWebSocketRequest,
  GuestProxyTarget,
} from '@/shared/index.js';
import { AppError } from '@/shared/index.js';

const PROXY_SKIP_PREFIXES = [
  '/api/auth',
  '/api/admin',
  '/api/agent',
  '/api/browser-use-mcp',
];

const GUEST_BLOCKED_PREFIXES = [
  '/api/system',
];

const STRIPPED_REQUEST_HEADERS = new Set([
  'host',
  'authorization',
  GUEST_INTERNAL_TOKEN_HEADER,
  'connection',
  'keep-alive',
  'proxy-connection',
  'upgrade',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
]);

const ACTIVITY_TOUCH_THROTTLE_MS = 30_000;
const MAX_PENDING_WS_FRAMES = 256;

type GuestProxyDependencies = {
  ensureGuestRunning: (userId: number) => Promise<GuestProxyTarget>;
  touchGuestActivity?: (userId: number) => void;
  resolveToken?: typeof resolveUserFromToken;
  createUpstreamWebSocket?: (url: string, headers: Record<string, string>) => WebSocket;
};

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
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

function readBearerOrQueryToken(req: Request): string | null {
  const authHeader = readSingleHeader(req.headers.authorization);
  const bearer = authHeader?.split(' ')[1];
  if (bearer) {
    return bearer;
  }

  const parsedUrl = new URL(req.originalUrl || req.url || '/', 'http://localhost');
  const queryToken = parsedUrl.searchParams.get('token');
  return queryToken && queryToken.length > 0 ? queryToken : null;
}

function stripTokenQueryParam(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    parsed.searchParams.delete('token');
    parsed.searchParams.delete('_guestProxyToken');
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return rawUrl;
  }
}

function isForwardableWsCloseCode(code: number): boolean {
  return code >= 1000
    && code <= 4999
    && code !== 1004
    && code !== 1005
    && code !== 1006
    && code !== 1015;
}

function closeSocketSafely(socket: WebSocket, code?: number, reason?: string): void {
  if (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING) {
    return;
  }
  try {
    if (typeof code === 'number' && isForwardableWsCloseCode(code)) {
      socket.close(code, reason);
    } else {
      socket.close();
    }
  } catch {
    socket.terminate();
  }
}

/**
 * Used by Guest Sandboxes module and server bootstrap to route authenticated
 * guest HTTP API traffic straight to the guest's isolated container before
 * host body parsing runs.
 */
export function createGuestHttpProxyMiddleware(
  dependencies: GuestProxyDependencies,
): RequestHandler {
  const resolveToken = dependencies.resolveToken ?? resolveUserFromToken;
  const lastActivityTouch = new Map<number, number>();

  const recordActivity = (userId: number) => {
    if (!dependencies.touchGuestActivity) {
      return;
    }
    const now = Date.now();
    const last = lastActivityTouch.get(userId) ?? 0;
    if (now - last >= ACTIVITY_TOUCH_THROTTLE_MS) {
      lastActivityTouch.set(userId, now);
      dependencies.touchGuestActivity(userId);
    }
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    const pathname = req.path || '/';
    if (!pathname.startsWith('/api/')) {
      next();
      return;
    }

    if (PROXY_SKIP_PREFIXES.some((prefix) => matchesPrefix(pathname, prefix))) {
      next();
      return;
    }

    const token = readBearerOrQueryToken(req);
    if (!token) {
      next();
      return;
    }

    const resolved = resolveToken(token);
    if (!resolved.ok) {
      // Let downstream auth middleware emit the canonical 401 envelope.
      next();
      return;
    }

    if (resolved.user.role !== 'guest') {
      next();
      return;
    }

    if (GUEST_BLOCKED_PREFIXES.some((prefix) => matchesPrefix(pathname, prefix))) {
      res.status(403).json({
        success: false,
        error: {
          code: 'AUTH_ADMIN_REQUIRED',
          message: 'Administrator access is required for this operation.',
        },
      });
      return;
    }

    void (async () => {
      try {
        const target = await dependencies.ensureGuestRunning(resolved.user.id);
        recordActivity(resolved.user.id);

        const upstreamPath = stripTokenQueryParam(req.originalUrl || req.url || '/');
        const forwardHeaders: http.OutgoingHttpHeaders = {};
        for (const [headerName, headerValue] of Object.entries(req.headers)) {
          if (!STRIPPED_REQUEST_HEADERS.has(headerName.toLowerCase()) && headerValue !== undefined) {
            forwardHeaders[headerName] = headerValue;
          }
        }
        forwardHeaders.host = `127.0.0.1:${target.hostPort}`;
        forwardHeaders[GUEST_INTERNAL_TOKEN_HEADER] = target.internalToken;

        const proxyRequest = http.request(
          {
            hostname: '127.0.0.1',
            port: target.hostPort,
            path: upstreamPath,
            method: req.method,
            headers: forwardHeaders,
          },
          (proxyResponse) => {
            const responseHeaders: http.OutgoingHttpHeaders = {};
            for (const [headerName, headerValue] of Object.entries(proxyResponse.headers)) {
              if (!STRIPPED_RESPONSE_HEADERS.has(headerName.toLowerCase()) && headerValue !== undefined) {
                responseHeaders[headerName] = headerValue;
              }
            }
            if (resolved.refreshedToken) {
              responseHeaders['x-refreshed-token'] = resolved.refreshedToken;
            }

            res.writeHead(proxyResponse.statusCode ?? 502, responseHeaders);
            if (typeof res.flushHeaders === 'function') {
              res.flushHeaders();
            }
            proxyResponse.pipe(res);
          },
        );

        proxyRequest.on('error', (error) => {
          console.error(
            `[GuestProxy] HTTP proxy error for guest "${target.username}":`,
            error.message,
          );
          if (!res.headersSent) {
            res.status(502).json({
              success: false,
              error: {
                code: 'GUEST_SANDBOX_UNREACHABLE',
                message: 'Guest sandbox container is currently unreachable.',
              },
            });
          } else {
            res.end();
          }
        });

        req.on('aborted', () => {
          proxyRequest.destroy();
        });
        res.on('close', () => {
          if (!res.writableEnded) {
            proxyRequest.destroy();
          }
        });

        req.pipe(proxyRequest);
      } catch (error) {
        if (res.headersSent) {
          res.end();
          return;
        }
        if (error instanceof AppError) {
          if (error.code === 'GUEST_ACCOUNT_EXPIRED' || error.code === 'GUEST_ACCOUNT_DISABLED') {
            res.setHeader('X-Auth-Error', 'session-expired');
          }
          res.status(error.statusCode).json({
            success: false,
            error: {
              code: error.code,
              message: error.message,
            },
          });
          return;
        }

        console.error('[GuestProxy] Failed to route guest request:', error);
        res.status(502).json({
          success: false,
          error: {
            code: 'GUEST_PROXY_FAILED',
            message: 'Failed to route request to guest sandbox container.',
          },
        });
      }
    })();
  };
}

/**
 * Used by Guest Sandboxes module and the WebSocket server to bridge `/ws`,
 * `/shell`, and other authenticated sockets into the guest's container.
 */
export function createGuestWebSocketProxy(dependencies: GuestProxyDependencies) {
  const createUpstream = dependencies.createUpstreamWebSocket
    ?? ((url, headers) => new WebSocket(url, { headers }));
  const lastActivityTouch = new Map<number, number>();

  const recordActivity = (userId: number) => {
    if (!dependencies.touchGuestActivity) {
      return;
    }
    const now = Date.now();
    const last = lastActivityTouch.get(userId) ?? 0;
    if (now - last >= ACTIVITY_TOUCH_THROTTLE_MS) {
      lastActivityTouch.set(userId, now);
      dependencies.touchGuestActivity(userId);
    }
  };

  return (clientWs: WebSocket, request: AuthenticatedWebSocketRequest): void => {
    const userId = Number(request.user?.id ?? request.user?.userId);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      closeSocketSafely(clientWs, 4401, 'Authentication required');
      return;
    }

    const pendingFrames: Array<{ data: RawData; isBinary: boolean }> = [];
    let upstream: WebSocket | null = null;
    let clientClosed = false;

    const handleClientMessage = (data: RawData, isBinary: boolean) => {
      recordActivity(userId);
      if (upstream && upstream.readyState === WebSocket.OPEN) {
        upstream.send(data, { binary: isBinary });
        return;
      }
      if (pendingFrames.length < MAX_PENDING_WS_FRAMES) {
        pendingFrames.push({ data, isBinary });
      }
    };

    const handleClientClose = (code: number, reason: Buffer) => {
      clientClosed = true;
      if (upstream) {
        closeSocketSafely(upstream, code, reason.toString('utf8'));
      }
    };

    const handleClientError = () => {
      clientClosed = true;
      if (upstream) {
        closeSocketSafely(upstream);
      }
    };

    clientWs.on('message', handleClientMessage);
    clientWs.on('close', handleClientClose);
    clientWs.on('error', handleClientError);

    void (async () => {
      try {
        const target = await dependencies.ensureGuestRunning(userId);
        if (clientClosed || clientWs.readyState !== WebSocket.OPEN) {
          return;
        }

        recordActivity(userId);
        const upstreamPath = stripTokenQueryParam(request.url ?? '/ws');
        const upstreamUrl = `ws://127.0.0.1:${target.hostPort}${upstreamPath}`;
        upstream = createUpstream(upstreamUrl, {
          [GUEST_INTERNAL_TOKEN_HEADER]: target.internalToken,
        });

        upstream.on('open', () => {
          if (clientClosed || clientWs.readyState !== WebSocket.OPEN) {
            closeSocketSafely(upstream!);
            return;
          }
          while (pendingFrames.length > 0 && upstream?.readyState === WebSocket.OPEN) {
            const frame = pendingFrames.shift()!;
            upstream.send(frame.data, { binary: frame.isBinary });
          }
        });

        upstream.on('message', (data, isBinary) => {
          recordActivity(userId);
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(data, { binary: isBinary });
          }
        });

        upstream.on('close', (code, reason) => {
          closeSocketSafely(clientWs, code, reason.toString('utf8'));
        });

        upstream.on('error', (error) => {
          console.error(
            `[GuestProxy] WebSocket proxy error for guest "${target.username}":`,
            error.message,
          );
          closeSocketSafely(clientWs, 4502, 'Guest sandbox connection error');
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Guest sandbox unavailable';
        console.error('[GuestProxy] Failed to establish guest WebSocket tunnel:', message);
        closeSocketSafely(clientWs, 4502, message.slice(0, 100));
      }
    })();
  };
}
