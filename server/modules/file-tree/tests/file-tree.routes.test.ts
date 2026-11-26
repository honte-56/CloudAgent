import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express, { type RequestHandler } from 'express';

import { createFileTreeRouter, createVideoPreviewRouter } from '@/modules/file-tree/file-tree.routes.js';
import type { FileTreeServices } from '@/shared/types.js';

function createFakeServices(overrides: Partial<FileTreeServices> = {}): FileTreeServices {
  const unexpectedOperation = async (): Promise<never> => {
    throw new Error('Unexpected File Tree service call');
  };

  return {
    browseWorkspace: unexpectedOperation,
    createWorkspaceFolder: unexpectedOperation,
    readTextFile: unexpectedOperation,
    openFile: unexpectedOperation,
    statFiles: unexpectedOperation,
    saveTextFile: unexpectedOperation,
    listDirectoryPage: unexpectedOperation,
    createVideoPreview: unexpectedOperation,
    resolveVideoPreview: unexpectedOperation,
    listProjectFiles: unexpectedOperation,
    createEntry: unexpectedOperation,
    renameEntry: unexpectedOperation,
    deleteEntry: unexpectedOperation,
    storeUploadedFiles: unexpectedOperation,
    ...overrides,
  };
}

const passUploadRequest: RequestHandler = (_request, _response, next) => next();

async function withFileTreeServer(
  services: FileTreeServices,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/file-tree/video', createVideoPreviewRouter(services, { error: () => undefined }));
  app.use('/api/file-tree', createFileTreeRouter(
    services,
    passUploadRequest,
    { maximumFileSizeMegabytes: 200, maximumFileCount: 20 },
    { error: () => undefined },
  ));

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

test('project files route uses the File Tree API namespace and forwards the project id', async () => {
  const inputs: Parameters<FileTreeServices['listProjectFiles']>[] = [];
  const services = createFakeServices({
    listProjectFiles: async (...input) => {
      inputs.push(input);
      return [];
    },
  });

  await withFileTreeServer(services, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/file-tree/projects/project-1/files`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), []);
  });

  assert.deepEqual(inputs, [['project-1', { respectGitignore: false }]]);
});

test('project files route requests gitignore filtering when explicitly enabled', async () => {
  const inputs: Parameters<FileTreeServices['listProjectFiles']>[] = [];
  const services = createFakeServices({
    listProjectFiles: async (...input) => {
      inputs.push(input);
      return [];
    },
  });

  await withFileTreeServer(services, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/file-tree/projects/project-1/files?respectGitignore=true`,
    );

    assert.equal(response.status, 200);
  });

  assert.deepEqual(inputs, [['project-1', { respectGitignore: true }]]);
});

test('create route parses the transport payload before invoking the service', async () => {
  const inputs: Parameters<FileTreeServices['createEntry']>[0][] = [];
  const services = createFakeServices({
    createEntry: async (input) => {
      inputs.push(input);
      return {
        success: true,
        path: '/workspace/project/src/example.ts',
        name: input.name,
        type: input.type,
        message: 'File created successfully',
      };
    },
  });

  await withFileTreeServer(services, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/file-tree/projects/project-1/files/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path: '/workspace/project/src',
        type: 'file',
        name: 'example.ts',
      }),
    });

    assert.equal(response.status, 200);
  });

  assert.deepEqual(inputs, [{
    projectId: 'project-1',
    parentPath: '/workspace/project/src',
    type: 'file',
    name: 'example.ts',
  }]);
});

test('create route rejects invalid entry types without calling the service', async () => {
  let createCalled = false;
  const services = createFakeServices({
    createEntry: async () => {
      createCalled = true;
      throw new Error('createEntry should not run for invalid input');
    },
  });

  await withFileTreeServer(services, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/file-tree/projects/project-1/files/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'link', name: 'example' }),
    });
    const payload = await response.json() as { error: string };

    assert.equal(response.status, 400);
    assert.equal(payload.error, 'Type must be "file" or "directory"');
  });

  assert.equal(createCalled, false);
});

test('stat route forwards only well-formed paths to the service', async () => {
  const inputs: Parameters<FileTreeServices['statFiles']>[] = [];
  const services = createFakeServices({
    statFiles: async (...input) => {
      inputs.push(input);
      return [{ path: 'a.txt', exists: true, name: 'a.txt', size: 3, mimeType: 'text/plain' }];
    },
  });

  await withFileTreeServer(services, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/file-tree/projects/project-1/files/stat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: ['a.txt', 42, '', 'x'.repeat(2000)] }),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      files: [{ path: 'a.txt', exists: true, name: 'a.txt', size: 3, mimeType: 'text/plain' }],
    });
  });

  assert.deepEqual(inputs, [['project-1', ['a.txt']]]);
});

test('directory pages parse the offset, path and search before listing', async () => {
  await withFileTreeServer(createFakeServices({
    listDirectoryPage: async (...args) => {
      assert.deepEqual(args.slice(0, 4), ['p', 'clips', 200, '.mp4']);
      return { files: [], nextOffset: null };
    },
  }), async base => {
    const endpoint = base + '/api/file-tree/projects/p/directory';
    assert.equal((await fetch(endpoint + '?offset=-1')).status, 400);
    assert.deepEqual(await (await fetch(endpoint + '?offset=200&path=clips&search=.mp4')).json(), { files: [], nextOffset: null });
  });
});

test('native video playback serves full, bounded, open and suffix ranges and rejects an invalid seek', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'video-range-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'clip.mp4');
  await fs.writeFile(file, '0123456789');
  await withFileTreeServer(createFakeServices({
    createVideoPreview: async (project, requestedPath) => {
      assert.equal(project, 'p');
      assert.equal(requestedPath, file);
      return 'ticket';
    },
    resolveVideoPreview: async ticket => {
      assert.equal(ticket, 'ticket');
      return { path: file, contentType: 'video/mp4' };
    },
  }), async base => {
    const created = await fetch(base + '/api/file-tree/projects/p/video-preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: file }),
    });
    const { ticket } = await created.json() as { ticket: string };
    const url = base + '/api/file-tree/video/' + ticket;
    const head = await fetch(url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('accept-ranges'), 'bytes');
    assert.equal(head.headers.get('content-length'), '10');
    assert.equal(await (await fetch(url)).text(), '0123456789');
    for (const [range, contentRange, expected] of [
      ['bytes=2-4', 'bytes 2-4/10', '234'], ['bytes=7-', 'bytes 7-9/10', '789'], ['bytes=-2', 'bytes 8-9/10', '89'],
    ]) {
      const partial = await fetch(url, { headers: { range } });
      assert.equal(partial.status, 206);
      assert.equal(partial.headers.get('content-range'), contentRange);
      assert.equal(partial.headers.get('content-type'), 'video/mp4');
      assert.equal(await partial.text(), expected);
    }
    const refused = await fetch(url, { headers: { range: 'bytes=99-' } });
    assert.equal(refused.status, 416);
    assert.equal(refused.headers.get('content-range'), 'bytes */10');
  });
});
