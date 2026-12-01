import assert from 'node:assert/strict';
import { once } from 'node:events';
import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express, { type NextFunction, type Request, type Response } from 'express';

import providerRouter from '@/modules/providers/provider.routes.js';
import { AppError } from '@/shared/index.js';

test('instructions routes validate input, envelope reads and writes, and report conflicts', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'instructions-routes-'));
  const previous = {
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CODEX_HOME: process.env.CODEX_HOME,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
  };
  process.env.CLAUDE_CONFIG_DIR = path.join(directory, 'claude');
  process.env.CODEX_HOME = path.join(directory, 'codex');
  process.env.HOME = directory;
  process.env.USERPROFILE = directory;
  const app = express().use(express.json({ limit: '8mb', strict: false })).use('/api/providers', providerRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error instanceof AppError ? error.statusCode : 500).json({ success: false, error: { code: error instanceof AppError ? error.code : 'INTERNAL_ERROR' } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/providers`;
  const save = (provider: string, body: unknown) => fetch(`${base}/${provider}/instructions`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    for (const provider of ['claude', 'codex', 'antigravity']) {
      const response = await fetch(`${base}/${provider}/instructions`);
      assert.equal(response.status, 200);
      const missing = await response.json() as { success: boolean; data: { path: string; exists: boolean; version: null; content: string } };
      assert.equal(missing.success, true);
      assert.equal(missing.data.exists, false);
      assert.equal(missing.data.version, null);
      const created = await save(provider, { content: 'draft', expectedVersion: null, path: path.join(directory, 'untrusted') });
      assert.equal(created.status, 200);
      const saved = await created.json() as { success: boolean; data: { version: string; path: string } };
      assert.equal(saved.success, true);
      assert.equal(saved.data.path, missing.data.path);
      assert.equal(await readFile(missing.data.path, 'utf8'), 'draft');
      assert.equal((await save(provider, { content: 'updated', expectedVersion: saved.data.version })).status, 200);
      const stale = await save(provider, { content: 'stale', expectedVersion: saved.data.version });
      assert.equal(stale.status, 409);
      assert.equal((await stale.json() as { error: { code: string } }).error.code, 'INSTRUCTIONS_CHANGED');
      assert.equal(await readFile(missing.data.path, 'utf8'), 'updated');
      assert.equal((await save(provider, { content: 'stale', expectedVersion: 'unknown-version' })).status, 409);
      const latest = await (await fetch(`${base}/${provider}/instructions`)).json() as { data: { version: string } };
      const concurrent = await Promise.all([
        save(provider, { content: 'one', expectedVersion: latest.data.version }),
        save(provider, { content: 'two', expectedVersion: latest.data.version }),
      ]);
      assert.deepEqual(concurrent.map((response) => response.status).sort(), [200, 409]);
    }
    const target = path.join(directory, 'linked.md');
    const claudePath = path.join(directory, 'claude', 'CLAUDE.md');
    await writeFile(target, '\uFEFFfirst\r\n');
    await rm(claudePath);
    await symlink(target, claudePath);
    const linked = await (await fetch(`${base}/claude/instructions`)).json() as { data: { content: string; version: string } };
    assert.equal(linked.data.content, '\uFEFFfirst\r\n');
    const edited = await save('claude', { content: '\uFEFFchanged\n', expectedVersion: linked.data.version });
    assert.equal(edited.status, 200);
    assert.equal(await readFile(target, 'utf8'), '\uFEFFchanged\r\n');
    assert.equal((await lstat(claudePath)).isSymbolicLink(), true);
    await writeFile(target, Buffer.from([0xff]));
    assert.equal((await fetch(`${base}/claude/instructions`)).status, 400);
    await rm(target);
    assert.equal((await fetch(`${base}/claude/instructions`)).status, 400);
    assert.equal((await save('claude', { content: 'draft', expectedVersion: null })).status, 400);
    for (const provider of ['cursor', 'opencode', 'unknown', 'Claude']) {
      assert.equal((await fetch(`${base}/${provider}/instructions`)).status, 400);
      assert.equal((await save(provider, { content: '', expectedVersion: null })).status, 400);
    }
    for (const body of [null, {}, { content: 12, expectedVersion: null }, { content: '' }, { content: '', expectedVersion: 123 }]) {
      assert.equal((await save('claude', body)).status, 400);
    }
    assert.equal((await save('codex', { content: 'x'.repeat(1024 * 1024 + 1), expectedVersion: null })).status, 413);
    assert.deepEqual(await readFile(path.join(directory, 'untrusted')).catch((error: NodeJS.ErrnoException) => error.code), 'ENOENT');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
});
