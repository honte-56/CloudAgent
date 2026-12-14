import type { VerifyClientCallbackSync } from 'ws';

import type { AuthenticatedWebSocketRequest } from '@/shared/index.js';

type WebSocketAuthDependencies = {
  authenticateWebSocket: (
    token: string | null,
    guestProxyToken?: string | null,
  ) => {
    id?: string | number;
    userId?: string | number;
    username?: string;
    [key: string]: unknown;
  } | null;
};

function readHeaderValue(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }
  return null;
}

/**
 * Authenticates websocket upgrade requests before the `connection` handler runs.
 */
export function verifyWebSocketClient(
  info: Parameters<VerifyClientCallbackSync<AuthenticatedWebSocketRequest>>[0],
  dependencies: WebSocketAuthDependencies
): boolean {
  const request = info.req as AuthenticatedWebSocketRequest;
  let upgradeUrl: URL;
  try {
    upgradeUrl = new URL(request.url ?? '/', 'http://localhost');
  } catch {
    return false;
  }
  // Queries may contain credentials; only record the route being opened.
  console.log('WebSocket connection attempt to:', upgradeUrl.pathname);

  // Read JWT from query string first, then Authorization header.
  const token =
    upgradeUrl.searchParams.get('token') ??
    request.headers.authorization?.split(' ')[1] ??
    null;
  const guestProxyToken =
    readHeaderValue(request.headers['x-cloudagent-guest-token']) ??
    upgradeUrl.searchParams.get('_guestProxyToken') ??
    null;

  const user = dependencies.authenticateWebSocket(token, guestProxyToken);
  if (!user) {
    console.log('[WARN] WebSocket authentication failed');
    return false;
  }

  request.user = user;
  console.log('[OK] WebSocket authenticated for user:', user.username);
  return true;
}
