import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

import express from 'express';

import { assetsRoutes } from '@/modules/assets/index.js';
import { storeAttachmentChunk } from '@/modules/assets/services/chunk-upload.service.js';

const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-chunk-test-'));
const homedir = mock.method(os, 'homedir', () => directory);
after(async () => {
  homedir.mock.restore();
  await fs.rm(directory, { recursive: true, force: true });
});

const CHUNK_SIZE = 8 * 1024 * 1024;

test('HTTP chunk retries assemble one byte-exact file and replay its final response', async (t) => {
  const app = express();
  app.use((req, _res, next) => { Object.assign(req, { user: { id: 1 } }); next(); });
  app.use('/assets', assetsRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });

  const address = server.address() as { port: number };
  const uploadId = randomUUID();
  const first = Buffer.alloc(CHUNK_SIZE, 1);
  const last = Buffer.from([0, 255]);
  const totalSize = first.length + last.length;
  async function upload(index: number, bytes: Uint8Array<ArrayBuffer>) {
    const body = new FormData();
    body.append('uploadId', uploadId);
    body.append('index', String(index));
    body.append('totalSize', String(totalSize));
    body.append('name', 'chunk-test.docx');
    body.append('mimeType', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    body.append('chunk', new Blob([bytes]), 'chunk');
    const response = await fetch(`http://127.0.0.1:${address.port}/assets/files/chunks`, { method: 'POST', body });
    assert.equal(response.status, 200);
    return response.json() as Promise<{ pending?: boolean; attachments?: Array<{ path: string; size: number }> }>;
  }

  assert.deepEqual(await upload(0, first), { pending: true });
  assert.deepEqual(await upload(0, first), { pending: true });
  const complete = await upload(1, last);
  assert.deepEqual(await upload(1, last), complete);
  assert.ok(complete.attachments?.length === 1);
  const [file] = complete.attachments;
  assert.equal(file.size, totalSize);
  assert.ok((await fs.readFile(file.path)).equals(Buffer.concat([first, last])));
});

test('the first chunk is accepted at the 100 MiB limit and rejected one byte above it', async () => {
  const input = {
    userId: 1, uploadId: randomUUID(), index: 0, totalSize: 100 * 1024 * 1024,
    name: 'limit.bin', mimeType: 'application/octet-stream', bytes: Buffer.alloc(CHUNK_SIZE),
  };
  assert.deepEqual(await storeAttachmentChunk(input), { pending: true });
  await assert.rejects(
    storeAttachmentChunk({ ...input, uploadId: randomUUID(), totalSize: input.totalSize + 1 }),
    /Invalid upload chunk/,
  );
});

test('chunk geometry and path traversal are rejected before storing data', async () => {
  const input = { userId: 1, uploadId: randomUUID(), index: 0, totalSize: 1, name: 'test', mimeType: '', bytes: Buffer.from('x') };
  for (const invalid of [{ uploadId: '../../escape' }, { userId: 0 }, { index: -1 }, { totalSize: 8 * 1024 * 1024 }]) {
    await assert.rejects(storeAttachmentChunk({ ...input, ...invalid }), /Invalid upload chunk/);
  }
});

test('upload IDs are scoped to the authenticated user and cannot change file metadata', async () => {
  const uploadId = randomUUID();
  const paths: string[] = [];
  const input = { userId: 1, uploadId, index: 0, totalSize: 1, name: 'test.txt', mimeType: 'text/plain', bytes: Buffer.from('x') };
  for (const userId of [1, 2]) {
    const result = await storeAttachmentChunk({ ...input, userId });
    assert.ok('attachments' in result);
    paths.push(result.attachments![0].path);
  }
  assert.notEqual(paths[0], paths[1]);
  await assert.rejects(storeAttachmentChunk({ ...input, name: 'changed.txt' }), /identity changed/);
});
