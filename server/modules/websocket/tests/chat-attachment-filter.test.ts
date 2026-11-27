import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  filterAttachmentsToUploadStore,
  filterImagesToUploadStore,
} from '@/modules/websocket/services/chat-websocket.service.js';

import { filterChatAttachments } from '@/shared/index.js';

const STORE = path.join(os.tmpdir(), 'cloudcli-assets-store');

test('images inside the upload store pass through', () => {
  const inside = path.join(STORE, 'shot.png');
  const result = filterImagesToUploadStore(
    [{ path: inside, name: 'shot.png', mimeType: 'image/png' }],
    STORE,
  );
  assert.equal(result.length, 1);
  assert.equal(result[0].path, inside);
});

test('bare filenames are anchored inside the store', () => {
  const result = filterImagesToUploadStore(['shot.png'], STORE);
  assert.equal(result.length, 1);
});

test('paths outside the store, traversal, and subdirs are dropped', () => {
  const result = filterImagesToUploadStore(
    [
      { path: 'C:/Users/victim/.ssh/id_rsa' },
      { path: '/etc/passwd' },
      { path: '../outside.png' },
      { path: path.join(STORE, '..', 'escaped.png') },
      { path: path.join(STORE, 'nested', 'deep.png') },
      { path: STORE }, // the store folder itself is not a file
    ],
    STORE,
  );
  assert.deepEqual(result, []);
});

test('malformed payloads yield no attachments', () => {
  assert.deepEqual(filterImagesToUploadStore(undefined, STORE), []);
  assert.deepEqual(filterImagesToUploadStore('nope', STORE), []);
  assert.deepEqual(filterImagesToUploadStore([{ name: 'no-path' }, 42], STORE), []);
});

test('general files inside the upload store preserve their metadata', () => {
  const inside = path.join(STORE, 'brief.pdf');
  const result = filterAttachmentsToUploadStore(
    [{ path: inside, name: 'brief.pdf', mimeType: 'application/pdf', size: 2048 }],
    STORE,
  );

  assert.deepEqual(result, [
    { path: inside, name: 'brief.pdf', mimeType: 'application/pdf', size: 2048 },
  ]);
});

test('session attachments admit only regular direct files in the owning project secrets directory', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'chat-secret-filter-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'current');
  const secrets = path.join(project, '.secrets');
  const other = path.join(root, 'other', '.secrets');
  await mkdir(path.join(secrets, 'nested'), { recursive: true });
  await mkdir(other, { recursive: true });
  const token = path.join(secrets, 'token.txt');
  const foreign = path.join(other, 'token.txt');
  const nested = path.join(secrets, 'nested', 'token.txt');
  await Promise.all([token, foreign, nested].map(file => writeFile(file, 'sample')));
  const descriptor = { path: token.split(path.sep).join('/'), name: 'token.txt', mimeType: 'text/plain', size: 6 };
  assert.deepEqual(filterChatAttachments([{ path: token, mimeType: 'image/png' }], project), [descriptor]);
  assert.deepEqual(filterChatAttachments([token], null), []);
  assert.deepEqual(filterChatAttachments([
    foreign, nested, secrets, path.join(secrets, 'missing.txt'), `${secrets}/nested/../token.txt`,
    `${secrets}/../../other/.secrets/token.txt`,
  ], project), []);
  const linkedProject = path.join(root, 'linked');
  await mkdir(linkedProject);
  await symlink(other, path.join(linkedProject, '.secrets'), 'junction');
  assert.deepEqual(filterChatAttachments([path.join(linkedProject, '.secrets', 'token.txt')], linkedProject), []);
  if (process.platform !== 'win32') {
    const hardLink = path.join(secrets, 'hard-link.txt');
    await link(foreign, hardLink);
    assert.deepEqual(filterChatAttachments([hardLink], project), []);
    const linked = path.join(secrets, 'linked.txt');
    await symlink(foreign, linked);
    assert.deepEqual(filterChatAttachments([linked], project), []);
  }
});
