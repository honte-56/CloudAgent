import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

import { GUEST_INTERNAL_TOKEN_HEADER } from '@/modules/auth/index.js';
import type { AuthenticatedWebSocketRequest, GuestProxyTarget } from '@/shared/index.js';

import {
  createGuestHttpProxyMiddleware,
  createGuestWebSocketProxy,
} from '../guest-proxy.service.js';

function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Expected TCP port'));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

test('HTTP and WebSocket proxies route guest traffic to upstream container and keep admin traffic local', async (t) => {
  // Simulated guest container server
  const upstreamApp = express();
  upstreamApp.use(express.json());
  upstreamApp.post('/api/projects/echo', (req, res) => {
    res.json({
      fromUpstream: true,
      body: req.body,
      internalToken: req.headers[GUEST_INTERNAL_TOKEN_HEADER] ?? null,
      authorization: req.headers.authorization ?? null,
      queryToken: req.query.token ?? null,
    });
  });
  const upstreamServer = http.createServer(upstreamApp);
  const upstreamWss = new WebSocketServer({ server: upstreamServer });
  upstreamWss.on('connection', (socket, req) => {
    const internalToken = req.headers[GUEST_INTERNAL_TOKEN_HEADER];
    socket.on('message', (data) => {
      socket.send(JSON.stringify({ echoed: data.toString(), internalToken, url: req.url }));
    });
  });
  const upstreamPort = await listenServer(upstreamServer);
  t.after(async () => {
    upstreamWss.close();
    await closeServer(upstreamServer);
  });

  const target: GuestProxyTarget = {
    guestId: 1,
    userId: 42,
    username: 'friend',
    slug: 'friend-1234',
    containerName: 'cloudagent-guest-friend-1234',
    hostPort: upstreamPort,
    internalToken: 'secret-proxy-token',
    workspacePath: '/tmp/workspace',
    allowedProviders: ['claude'],
  };

  const resolveToken = (token: string | null | undefined) => {
    if (token === 'guest-jwt') {
      return {
        ok: true as const,
        user: { id: 42, username: 'friend', role: 'guest' as const, expires_at: null },
        refreshedToken: 'guest-jwt-refreshed',
      };
    }
    if (token === 'admin-jwt') {
      return {
        ok: true as const,
        user: { id: 1, username: 'owner', role: 'admin' as const, expires_at: null },
        refreshedToken: null,
      };
    }
    return {
      ok: false as const,
      code: 'AUTH_TOKEN_INVALID' as const,
      message: 'Invalid token',
      headerValue: 'invalid-token' as const,
    };
  };

  // Simulated host server
  const hostApp = express();
  hostApp.use(createGuestHttpProxyMiddleware({
    ensureGuestRunning: async () => target,
    resolveToken,
  }));
  hostApp.use(express.json());
  hostApp.post('/api/projects/echo', (_req, res) => {
    res.json({ fromHost: true });
  });
  hostApp.post('/api/system/update', (_req, res) => {
    res.json({ updated: true });
  });

  const hostServer = http.createServer(hostApp);
  const hostWss = new WebSocketServer({ server: hostServer });
  const proxyWs = createGuestWebSocketProxy({
    ensureGuestRunning: async () => target,
    resolveToken,
  });
  hostWss.on('connection', (ws, req) => {
    const authReq = req as AuthenticatedWebSocketRequest;
    authReq.user = { id: 42, userId: 42, username: 'friend', role: 'guest' };
    proxyWs(ws, authReq);
  });

  const hostPort = await listenServer(hostServer);
  t.after(async () => {
    hostWss.close();
    await closeServer(hostServer);
  });

  // 1. Guest HTTP request is proxied to container, strips host JWT & adds internal token
  const guestRes = await fetch(`http://127.0.0.1:${hostPort}/api/projects/echo?token=guest-jwt`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer guest-jwt',
    },
    body: JSON.stringify({ hello: 'world' }),
  });
  assert.equal(guestRes.status, 200);
  assert.equal(guestRes.headers.get('x-refreshed-token'), 'guest-jwt-refreshed');
  const guestJson = await guestRes.json();
  assert.deepEqual(guestJson, {
    fromUpstream: true,
    body: { hello: 'world' },
    internalToken: 'secret-proxy-token',
    authorization: null,
    queryToken: null,
  });

  // 2. Guest blocked from /api/system/update
  const blockedRes = await fetch(`http://127.0.0.1:${hostPort}/api/system/update`, {
    method: 'POST',
    headers: { authorization: 'Bearer guest-jwt' },
  });
  assert.equal(blockedRes.status, 403);

  // 3. Admin HTTP request stays on host
  const adminRes = await fetch(`http://127.0.0.1:${hostPort}/api/projects/echo`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer admin-jwt',
    },
    body: JSON.stringify({ hello: 'admin' }),
  });
  assert.equal(adminRes.status, 200);
  assert.deepEqual(await adminRes.json(), { fromHost: true });

  // 4. Guest WebSocket frames buffer cleanly until upstream connects and strip query token
  const wsResponse = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const client = new WebSocket(`ws://127.0.0.1:${hostPort}/ws?token=guest-jwt&mode=chat`);
    client.once('open', () => {
      client.send('ping-from-guest');
    });
    client.once('message', (data) => {
      client.close();
      resolve(JSON.parse(data.toString()));
    });
    client.once('error', reject);
  });
  assert.deepEqual(wsResponse, {
    echoed: 'ping-from-guest',
    internalToken: 'secret-proxy-token',
    url: '/ws?mode=chat',
  });
});
