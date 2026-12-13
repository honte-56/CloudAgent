import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import mime from 'mime-types';

import { createFileTreeService } from '@/modules/file-tree/file-tree.service.js';
import type {
  FileTreeDirectoryEntry,
  FileTreeFileSystem,
  FileTreeServiceDependencies,
  FileTreeServices,
  FileTreeStats,
} from '@/shared/index.js';
import { AppError, isSensitiveReadPath, resolveReadOnlyRootPath, validateWorkspacePath } from '@/shared/index.js';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));

function createDirectoryEntry(name: string, directory: boolean): FileTreeDirectoryEntry {
  return {
    name,
    isDirectory: () => directory,
  };
}

/**
 * Adapts a path-keyed listing to the streaming directory contract so tests keep
 * describing directories as plain arrays.
 */
function createDirectoryReader(
  listDirectory: (directoryPath: string) => FileTreeDirectoryEntry[],
): FileTreeFileSystem['openDirectory'] {
  return async function* openDirectory(directoryPath) {
    yield* listDirectory(directoryPath);
  };
}

function createStats(directory: boolean, mode: number): FileTreeStats {
  return {
    size: directory ? 0 : 24,
    mtime: new Date('2026-01-02T03:04:05.000Z'),
    mode,
    isDirectory: () => directory,
    isFile: () => !directory,
    isSymbolicLink: () => false,
  };
}

function createFakeFileSystem(
  overrides: Partial<FileTreeFileSystem> = {},
): FileTreeFileSystem {
  const unexpectedOperation = async (): Promise<never> => {
    throw new Error('Unexpected File Tree filesystem operation');
  };

  return {
    access: unexpectedOperation,
    stat: unexpectedOperation,
    lstat: unexpectedOperation,
    openDirectory: () => ({
      [Symbol.asyncIterator]: () => ({ next: unexpectedOperation }),
    }),
    realpath: unexpectedOperation,
    readTextFile: unexpectedOperation,
    writeTextFile: unexpectedOperation,
    makeDirectory: unexpectedOperation,
    rename: unexpectedOperation,
    removeDirectory: unexpectedOperation,
    unlink: unexpectedOperation,
    copyFile: unexpectedOperation,
    createReadStream: () => Readable.from([]),
    ...overrides,
  };
}

function createDependencies(
  fileSystem: FileTreeFileSystem,
  projectRoot: string,
): FileTreeServiceDependencies {
  return {
    fileSystem,
    projects: {
      getProjectPathById: async () => projectRoot,
    },
    workspace: {
      rootPath: projectRoot,
      validatePath: async (candidatePath) => ({ valid: true, resolvedPath: candidatePath }),
      resolveReadOnlyRootPath: async () => null,
    },
    temporaryFileRoots: [],
    resolveMimeType: () => 'text/plain',
    fileSystemConcurrency: 4,
    logger: { error: () => undefined },
  };
}

test('listProjectFiles applies gitignore alongside hard directory exclusions', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const documentationDirectory = path.join(projectRoot, 'docs');
  const buildDocumentationDirectory = path.join(documentationDirectory, 'build');
  const gitDirectory = path.join(projectRoot, '.git');
  const nodeModulesDirectory = path.join(projectRoot, 'node_modules');
  const sourceDirectory = path.join(projectRoot, 'src');
  const readDirectories: string[] = [];
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    readTextFile: async (filePath) => {
      assert.equal(filePath, path.join(projectRoot, '.gitignore'));
      return '*.log';
    },
    openDirectory: createDirectoryReader((directoryPath) => {
      readDirectories.push(directoryPath);
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('.git', true),
          createDirectoryEntry('node_modules', true),
          createDirectoryEntry('README.md', false),
          createDirectoryEntry('docs', true),
          createDirectoryEntry('src', true),
        ];
      }
      if (directoryPath === documentationDirectory) {
        return [createDirectoryEntry('build', true)];
      }
      if (directoryPath === buildDocumentationDirectory) {
        return [createDirectoryEntry('foo.md', false)];
      }
      if (directoryPath === sourceDirectory) {
        return [createDirectoryEntry('index.ts', false)];
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(
      candidatePath === documentationDirectory
        || candidatePath === buildDocumentationDirectory
        || candidatePath === sourceDirectory
        || candidatePath === gitDirectory
        || candidatePath === nodeModulesDirectory,
      0o754,
    ),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const tree = await service.listProjectFiles('project-1', { respectGitignore: true });

  assert.deepEqual(tree.map((entry) => entry.name), ['docs', 'src', 'README.md']);
  const documentationEntry = tree[0];
  assert.deepEqual(documentationEntry?.children?.map((entry) => entry.name), ['build']);
  assert.deepEqual(documentationEntry?.children?.[0]?.children?.map((entry) => entry.name), ['foo.md']);
  const sourceEntry = tree[1];
  assert.ok(sourceEntry);
  assert.equal(sourceEntry.type, 'directory');
  assert.equal(sourceEntry.permissions, '754');
  assert.equal(sourceEntry.permissionsRwx, 'rwxr-xr--');
  assert.deepEqual(sourceEntry.children?.map((entry) => entry.name), ['index.ts']);
  assert.equal(readDirectories.includes(gitDirectory), false);
  assert.equal(readDirectories.includes(nodeModulesDirectory), false);
});

test('listProjectFiles excludes gitignored entries only when requested', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const cacheDirectory = path.join(projectRoot, 'cache');
  const sourceDirectory = path.join(projectRoot, 'src');
  const readDirectories: string[] = [];
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    readTextFile: async (filePath) => {
      assert.equal(filePath, path.join(projectRoot, '.gitignore'));
      return ['*.log', '!keep.log', 'cache/', 'src/generated.ts'].join('\n');
    },
    openDirectory: createDirectoryReader((directoryPath) => {
      readDirectories.push(directoryPath);
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('.gitignore', false),
          createDirectoryEntry('cache', true),
          createDirectoryEntry('ignored.log', false),
          createDirectoryEntry('keep.log', false),
          createDirectoryEntry('src', true),
        ];
      }
      if (directoryPath === cacheDirectory) {
        return [createDirectoryEntry('cached.txt', false)];
      }
      if (directoryPath === sourceDirectory) {
        return [
          createDirectoryEntry('generated.ts', false),
          createDirectoryEntry('index.ts', false),
        ];
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(
      candidatePath === cacheDirectory || candidatePath === sourceDirectory,
      0o644,
    ),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const tree = await service.listProjectFiles('project-1', { respectGitignore: true });

  assert.deepEqual(tree.map((entry) => entry.name), ['src', '.gitignore', 'keep.log']);
  assert.deepEqual(tree[0]?.children?.map((entry) => entry.name), ['index.ts']);
  assert.equal(readDirectories.includes(cacheDirectory), false);
});

test('listProjectFiles falls back to conventional directory names when no gitignore exists', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const documentationDirectory = path.join(projectRoot, 'docs');
  const buildDocumentationDirectory = path.join(documentationDirectory, 'build');
  const nodeModulesDirectory = path.join(projectRoot, 'node_modules');
  const readDirectories: string[] = [];
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    readTextFile: async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    openDirectory: createDirectoryReader((directoryPath) => {
      readDirectories.push(directoryPath);
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('debug.log', false),
          createDirectoryEntry('docs', true),
          createDirectoryEntry('node_modules', true),
        ];
      }
      if (directoryPath === documentationDirectory) {
        return [
          createDirectoryEntry('build', true),
          createDirectoryEntry('guide.md', false),
        ];
      }
      if (directoryPath === buildDocumentationDirectory) {
        return [createDirectoryEntry('generated.md', false)];
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(candidatePath === documentationDirectory, 0o644),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const tree = await service.listProjectFiles('project-1', { respectGitignore: true });

  assert.deepEqual(tree.map((entry) => entry.name), ['docs', 'debug.log']);
  assert.deepEqual(tree[0]?.children?.map((entry) => entry.name), ['guide.md']);
  assert.equal(readDirectories.includes(nodeModulesDirectory), false);
  assert.equal(readDirectories.includes(buildDocumentationDirectory), false);
});

test('listProjectFiles rejects a tree that exceeds the server entry limit', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    openDirectory: createDirectoryReader((directoryPath) => directoryPath === projectRoot
      ? Array.from({ length: 10_001 }, (_, index) => createDirectoryEntry(`file-${index}.txt`, false))
      : []),
    lstat: async () => createStats(false, 0o644),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.listProjectFiles('project-1'),
    (error: unknown) => error instanceof AppError
      && error.code === 'FILE_TREE_TOO_LARGE'
      && error.statusCode === 413,
  );
});

test('listProjectFiles abandons a directory stream as soon as the entry limit is passed', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  let streamedEntries = 0;
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    // Endless on purpose: the walk has to stop consuming the stream itself
    // instead of waiting for the directory listing to be materialized.
    openDirectory: async function* (directoryPath) {
      if (directoryPath !== projectRoot) {
        return;
      }
      for (let index = 0; ; index += 1) {
        streamedEntries += 1;
        yield createDirectoryEntry(`file-${index}.txt`, false);
      }
    },
    lstat: async () => createStats(false, 0o644),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.listProjectFiles('project-1'),
    (error: unknown) => error instanceof AppError
      && error.code === 'FILE_TREE_TOO_LARGE'
      && error.statusCode === 413,
  );
  // The budget plus the single entry that proves it was exceeded.
  assert.equal(streamedEntries, 10_001);
});

test('listProjectFiles shares the entry limit across nested directories', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const firstDirectory = path.join(projectRoot, 'first');
  const secondDirectory = path.join(projectRoot, 'second');
  const directoryPaths = new Set([firstDirectory, secondDirectory]);
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    openDirectory: createDirectoryReader((directoryPath) => {
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('first', true),
          createDirectoryEntry('second', true),
        ];
      }
      if (directoryPaths.has(directoryPath)) {
        return Array.from(
          { length: 5_000 },
          (_, index) => createDirectoryEntry(`${path.basename(directoryPath)}-${index}.txt`, false),
        );
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(directoryPaths.has(candidatePath), 0o644),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.listProjectFiles('project-1'),
    (error: unknown) => error instanceof AppError
      && error.code === 'FILE_TREE_TOO_LARGE'
      && error.statusCode === 413,
  );
});

test('paged browsing can reach and search beyond 10,000 visible children without recursing', async () => {
  const root = path.resolve('file-tree-test-project');
  const opened: string[] = [];
  const service = createFileTreeService(createDependencies(createFakeFileSystem({
    realpath: async candidate => candidate,
    readTextFile: async () => '*.log',
    openDirectory: async function* (directory) {
      opened.push(directory);
      yield createDirectoryEntry('.git', true);
      yield createDirectoryEntry('ignored.log', false);
      for (let index = 0; index < 10_005; index++) yield createDirectoryEntry(`clip-${index}.mp4`, false);
    },
    lstat: async () => createStats(false, 0o644),
  }), root));
  const first = await service.listDirectoryPage('p', 'clips', 0, '');
  assert.equal(first.files.length, 200);
  assert.equal(first.nextOffset, 200);
  const last = await service.listDirectoryPage('p', 'clips', 10_000, '');
  assert.equal(last.files.length, 5);
  assert.equal(last.nextOffset, null);
  const match = await service.listDirectoryPage('p', 'clips', 0, '10004.MP4');
  assert.deepEqual(match.files.map(entry => entry.name), ['clip-10004.mp4']);
  await assert.rejects(service.listDirectoryPage('p', '../outside', 0, ''), { code: 'PATH_OUTSIDE_PROJECT' });
  await assert.rejects(service.listDirectoryPage('p', '.git/objects', 0, ''), { code: 'EXCLUDED_DIRECTORY' });
  assert.deepEqual(opened, Array(3).fill(path.join(root, 'clips')));
});

test('video tickets resolve only the selected video and stop working after a symlink replacement', async t => {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-video-'));
  t.after(() => fsPromises.rm(root, { recursive: true, force: true }));
  const video = path.join(root, 'clip.mp4');
  await fsPromises.writeFile(video, 'video');
  await fsPromises.writeFile(path.join(root, 'other.txt'), 'other');
  const dependencies = createDependencies(createFakeFileSystem({ realpath: fsPromises.realpath, stat: fsPromises.stat }), root);
  dependencies.resolveMimeType = candidate => mime.lookup(candidate) || 'application/octet-stream';
  const service = createFileTreeService(dependencies);
  const ticket = await service.createVideoPreview('p', 'clip.mp4');
  assert.deepEqual(await service.resolveVideoPreview(ticket), { contentType: 'video/mp4', path: await fsPromises.realpath(video) });
  await assert.rejects(service.createVideoPreview('p', 'other.txt'), { code: 'INVALID_VIDEO' });
  await assert.rejects(service.resolveVideoPreview('unknown'), { code: 'VIDEO_PREVIEW_UNAVAILABLE' });
  await fsPromises.unlink(video);
  await fsPromises.symlink(path.join(root, 'other.txt'), video);
  await assert.rejects(service.resolveVideoPreview(ticket), { code: 'VIDEO_PREVIEW_UNAVAILABLE' });
});

test('readTextFile rejects traversal before invoking the filesystem adapter', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const readPaths: string[] = [];
  const fileSystem = createFakeFileSystem({
    readTextFile: async (filePath) => {
      readPaths.push(filePath);
      return 'should not be read';
    },
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.readTextFile('project-1', '../secret.txt'),
    (error: unknown) => error instanceof AppError
      && error.code === 'PATH_OUTSIDE_PROJECT'
      && error.statusCode === 403,
  );
  assert.deepEqual(readPaths, []);
});

test('readTextFile reports a directory as a client error, not a 500', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const fileSystem = createFakeFileSystem({
    readTextFile: async () => {
      const error = new Error('EISDIR: illegal operation on a directory, read');
      (error as NodeJS.ErrnoException).code = 'EISDIR';
      throw error;
    },
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.readTextFile('project-1', 'decisions'),
    (error: unknown) => error instanceof AppError
      && error.code === 'EISDIR'
      && error.statusCode === 400
      && error.message === 'Path is a directory, not a file',
  );
});

test('createEntry performs filesystem mutation only through the injected adapter', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const targetPath = path.join(projectRoot, 'notes.txt');
  const writtenFiles: Array<{ filePath: string; content: string }> = [];
  const fileSystem = createFakeFileSystem({
    access: async (candidatePath) => {
      if (candidatePath === targetPath) {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
    },
    writeTextFile: async (filePath, content) => {
      writtenFiles.push({ filePath, content });
    },
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const result = await service.createEntry({
    projectId: 'project-1',
    parentPath: projectRoot,
    type: 'file',
    name: 'notes.txt',
  });

  assert.equal(result.path, targetPath);
  assert.deepEqual(writtenFiles, [{ filePath: targetPath, content: '' }]);
});

/**
 * Builds the service against the real filesystem and the real workspace policy,
 * which is the only way to exercise external roots: the whole guarantee
 * rests on `realpath` resolving symlinks before the comparison.
 */
function createRealFileSystemService(projectRoot: string, workspaceRoot = projectRoot): FileTreeServices {
  return createFileTreeService({
    fileSystem: {
      access: (candidatePath) => fsPromises.access(candidatePath),
      stat: (candidatePath) => fsPromises.stat(candidatePath),
      lstat: (candidatePath) => fsPromises.lstat(candidatePath),
      openDirectory: async function* (directoryPath) {
        yield* await fsPromises.opendir(directoryPath);
      },
      realpath: (candidatePath) => fsPromises.realpath(candidatePath),
      readTextFile: (filePath) => fsPromises.readFile(filePath, 'utf8'),
      writeTextFile: (filePath, content) => fsPromises.writeFile(filePath, content, 'utf8'),
      async makeDirectory(directoryPath, recursive) {
        await fsPromises.mkdir(directoryPath, { recursive });
      },
      rename: (oldPath, newPath) => fsPromises.rename(oldPath, newPath),
      async removeDirectory(directoryPath) {
        await fsPromises.rm(directoryPath, { recursive: true, force: true });
      },
      unlink: (filePath) => fsPromises.unlink(filePath),
      copyFile: (source, destination) => fsPromises.copyFile(source, destination),
      createReadStream: (filePath) => createReadStream(filePath),
    },
    projects: { getProjectPathById: async () => projectRoot },
    workspace: {
      rootPath: workspaceRoot,
      validatePath: (candidatePath) => validateWorkspacePath(candidatePath),
      resolveReadOnlyRootPath: (candidatePath) => resolveReadOnlyRootPath(candidatePath, workspaceRoot),
      isSensitiveReadPath: (candidatePath) => isSensitiveReadPath(path.resolve(candidatePath), os.homedir()),
    },
    temporaryFileRoots: [...new Set(['/tmp', os.tmpdir()])],
    resolveMimeType: () => 'text/plain',
    fileSystemConcurrency: 4,
    logger: { error: () => undefined },
  });
}

test('existing temporary files can be edited without granting other file-management operations', async () => {
  const temporaryDirectory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-tmp-'));
  const projectRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-project-'));

  try {
    // The shape a task notification quotes: an agent's output file written to
    // the system temp directory, outside every project.
    await fsPromises.mkdir(path.join(temporaryDirectory, 'tasks'));
    const outputPath = path.join(temporaryDirectory, 'tasks', 'agent.output');
    await fsPromises.writeFile(outputPath, 'what the agent found', 'utf8');

    const service = createRealFileSystemService(projectRoot);

    const browsed = await service.browseWorkspace(temporaryDirectory);
    assert.deepEqual(browsed.suggestions.map((entry) => entry.name), ['tasks']);

    const opened = await service.readTextFile('project-1', outputPath);
    assert.equal(opened.content, 'what the agent found');

    const streamed = await service.openFile('project-1', outputPath);
    streamed.stream.destroy();

    const saved = await service.saveTextFile('project-1', outputPath, 'updated report');
    assert.equal(saved.success, true);
    assert.equal(saved.path, await fsPromises.realpath(outputPath));
    assert.equal((await service.readTextFile('project-1', outputPath)).content, 'updated report');

    // Editing an existing file does not grant creation, renaming or deletion.
    await assert.rejects(
      service.createWorkspaceFolder(path.join(temporaryDirectory, 'new-folder')),
      (error: unknown) => (error as AppError).code === 'INVALID_WORKSPACE_PATH',
    );
    await assert.rejects(
      service.createEntry({
        projectId: 'project-1',
        parentPath: path.join(temporaryDirectory, 'tasks'),
        type: 'file',
        name: 'planted.txt',
      }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.renameEntry({ projectId: 'project-1', oldPath: outputPath, newName: 'renamed.output' }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    const uploadedTemporaryPath = path.join(projectRoot, 'upload.tmp');
    await fsPromises.writeFile(uploadedTemporaryPath, 'upload', 'utf8');
    await assert.rejects(
      service.storeUploadedFiles({
        projectId: 'project-1',
        targetPath: path.join(temporaryDirectory, 'tasks'),
        relativePaths: [],
        requestedFileCount: 1,
        files: [{ originalName: 'upload.txt', temporaryPath: uploadedTemporaryPath, size: 6, mimeType: 'text/plain' }],
      }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.deleteEntry({ projectId: 'project-1', targetPath: outputPath }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    assert.deepEqual(await fsPromises.readdir(path.join(temporaryDirectory, 'tasks')), ['agent.output']);
    assert.equal(await fsPromises.readFile(outputPath, 'utf8'), 'updated report');
  } finally {
    await fsPromises.rm(temporaryDirectory, { recursive: true, force: true });
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
  }
});

test('temporary edits support internal symlinks but reject directories, new files and relative traversal', async () => {
  const temporaryDirectory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-edit-'));
  const projectRoot = path.join(temporaryDirectory, 'project');
  const reportPath = path.join(temporaryDirectory, 'report.md');
  const linkedPath = path.join(temporaryDirectory, 'linked.md');

  try {
    await fsPromises.mkdir(projectRoot);
    await fsPromises.writeFile(reportPath, 'original', 'utf8');
    await fsPromises.symlink(reportPath, linkedPath);
    const service = createRealFileSystemService(projectRoot);

    await service.saveTextFile('project-1', linkedPath, 'edited via link');
    assert.equal(await fsPromises.readFile(reportPath, 'utf8'), 'edited via link');
    assert.equal((await fsPromises.lstat(linkedPath)).isSymbolicLink(), true);

    for (const filePath of ['../report.md', path.join(temporaryDirectory, 'missing.md')]) {
      await assert.rejects(
        service.saveTextFile('project-1', filePath, 'unexpected'),
        (error: unknown) => error instanceof AppError && error.statusCode === 403,
      );
    }
    for (const filePath of [temporaryDirectory, os.tmpdir()]) {
      await assert.rejects(
        service.saveTextFile('project-1', filePath, 'unexpected'),
        (error: unknown) => error instanceof AppError && error.statusCode === 400,
      );
    }
    assert.equal(await fsPromises.readFile(reportPath, 'utf8'), 'edited via link');
    await assert.rejects(fsPromises.access(path.join(temporaryDirectory, 'missing.md')));
  } finally {
    await fsPromises.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('project saves still accept relative paths, absolute paths and empty content', async () => {
  const projectRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-project-edit-'));
  try {
    const service = createRealFileSystemService(projectRoot);
    const reportPath = path.join(projectRoot, 'report.md');
    await service.saveTextFile('project-1', 'report.md', 'new project file');
    assert.equal(await fsPromises.readFile(reportPath, 'utf8'), 'new project file');
    await service.saveTextFile('project-1', reportPath, '');
    assert.equal(await fsPromises.readFile(reportPath, 'utf8'), '');
  } finally {
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
  }
});

test('saving through a symlink out of the temp directory and reading linked private keys are refused', async () => {
  const temporaryDirectory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-tmp-'));
  const projectRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-project-'));
  const outsideDirectory = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-outside-'));

  try {
    const privateKeyPath = path.join(outsideDirectory, 'server.key');
    const outsideNotePath = path.join(outsideDirectory, 'note.txt');
    await fsPromises.writeFile(privateKeyPath, 'private-key', 'utf8');
    await fsPromises.writeFile(outsideNotePath, 'outside-note', 'utf8');
    await fsPromises.symlink(outsideDirectory, path.join(temporaryDirectory, 'escape'));

    const service = createRealFileSystemService(projectRoot);
    await assert.rejects(
      service.readTextFile('project-1', path.join(temporaryDirectory, 'escape', 'server.key')),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.saveTextFile('project-1', path.join(temporaryDirectory, 'escape', 'note.txt'), 'overwritten'),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    assert.equal(await fsPromises.readFile(outsideNotePath, 'utf8'), 'outside-note');
  } finally {
    await fsPromises.rm(temporaryDirectory, { recursive: true, force: true });
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
    await fsPromises.rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('statFiles reports readable files with their size and refuses everything else', async () => {
  const projectRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-stat-'));

  try {
    await fsPromises.writeFile(path.join(projectRoot, 'report.html'), '<h1>hi</h1>', 'utf8');
    await fsPromises.mkdir(path.join(projectRoot, 'folder'));
    const service = createRealFileSystemService(projectRoot);

    const files = await service.statFiles('project-1', [
      'report.html',
      path.join(projectRoot, 'report.html'),
      'folder',
      'missing.txt',
      '../../etc/passwd',
    ]);

    assert.deepEqual(files.map((file) => file.exists), [true, true, false, false, false]);
    assert.equal(files[0].name, 'report.html');
    assert.equal(files[0].size, 11);
    assert.equal(files[0].mimeType, 'text/plain');
  } finally {
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
  }
});

test('a file in another folder of the workspace can be read, but never written to', async () => {
  // Both sit beside this file, outside every read-only root, for the reason
  // given in the symlink test above.
  const workspaceRoot = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-workspace-'));
  const projectRoot = path.join(workspaceRoot, 'project');
  const siblingDirectory = path.join(workspaceRoot, '.runs', 'run-1');
  const outsideDirectory = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-outside-'));

  try {
    await fsPromises.mkdir(projectRoot);
    await fsPromises.mkdir(siblingDirectory, { recursive: true });
    const reportPath = path.join(siblingDirectory, 'report.md');
    await fsPromises.writeFile(reportPath, 'what the run found', 'utf8');
    await fsPromises.writeFile(path.join(outsideDirectory, 'secret.txt'), 'secret', 'utf8');
    await fsPromises.symlink(outsideDirectory, path.join(workspaceRoot, 'escape'));

    const service = createRealFileSystemService(projectRoot, workspaceRoot);

    const opened = await service.readTextFile('project-1', reportPath);
    assert.equal(opened.content, 'what the run found');
    const streamed = await service.openFile('project-1', reportPath);
    streamed.stream.destroy();

    await assert.rejects(
      service.saveTextFile('project-1', reportPath, 'overwritten'),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.deleteEntry({ projectId: 'project-1', targetPath: reportPath }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    assert.equal(await fsPromises.readFile(reportPath, 'utf8'), 'what the run found');

    // A link inside the workspace still cannot open a private key file.
    await fsPromises.writeFile(path.join(outsideDirectory, 'private.pem'), 'secret', 'utf8');
    await assert.rejects(
      service.readTextFile('project-1', path.join(workspaceRoot, 'escape', 'private.pem')),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
  } finally {
    await fsPromises.rm(workspaceRoot, { recursive: true, force: true });
    await fsPromises.rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('a project can preview and download files under agent directories while high-risk credentials stay blocked', async t => {
  const home = await fsPromises.mkdtemp(path.join(testDirectory, 'plan-home-'));
  t.after(() => fsPromises.rm(home, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => home);
  const projectRoot = path.join(home, 'workspace', 'project');
  const plans = path.join(home, '.claude', 'plans');
  const sshDir = path.join(home, '.ssh');
  await fsPromises.mkdir(projectRoot, { recursive: true });
  await fsPromises.mkdir(plans, { recursive: true });
  await fsPromises.mkdir(sshDir, { recursive: true });
  const plan = path.join(plans, 'next-release.md');
  await fsPromises.writeFile(plan, '# Release');
  const service = createRealFileSystemService(projectRoot, home);
  assert.equal((await service.readTextFile('project-1', plan)).content, '# Release');
  const file = await service.openFile('project-1', plan);
  const chunks = [];
  for await (const chunk of file.stream) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), '# Release');
  await assert.rejects(service.saveTextFile('project-1', plan, 'edited'), { code: 'PATH_OUTSIDE_PROJECT' });

  const sshKey = path.join(sshDir, 'id_ed25519');
  await fsPromises.writeFile(sshKey, 'PRIVATE KEY');
  await assert.rejects(service.readTextFile('project-1', sshKey), { code: 'PATH_OUTSIDE_PROJECT' });
  await assert.rejects(service.openFile('project-1', sshKey), { code: 'PATH_OUTSIDE_PROJECT' });
});

test('missing non-sensitive external files report 404 while missing credentials stay opaque', async t => {
  const home = await fsPromises.mkdtemp(path.join(testDirectory, 'missing-home-'));
  const temporaryDirectory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-missing-'));
  t.after(async () => {
    await fsPromises.rm(home, { recursive: true, force: true });
    await fsPromises.rm(temporaryDirectory, { recursive: true, force: true });
  });
  t.mock.method(os, 'homedir', () => home);

  const projectRoot = path.join(home, 'workspace', 'project');
  const sshDir = path.join(home, '.ssh');
  await fsPromises.mkdir(projectRoot, { recursive: true });
  await fsPromises.mkdir(sshDir, { recursive: true });
  await fsPromises.symlink(sshDir, path.join(temporaryDirectory, 'ssh-link'));

  const service = createRealFileSystemService(projectRoot, home);

  await assert.rejects(
    service.openFile('project-1', path.join(temporaryDirectory, 'not-yet-created.jpg')),
    (error: unknown) => error instanceof AppError && error.statusCode === 404 && error.code === 'FILE_NOT_FOUND',
  );
  await assert.rejects(
    service.readTextFile('project-1', path.join(temporaryDirectory, 'not-yet-created.txt')),
    (error: unknown) => error instanceof AppError && error.statusCode === 404 && error.code === 'FILE_NOT_FOUND',
  );

  // Missing sensitive paths and symlinks into sensitive directories must stay 403.
  await assert.rejects(
    service.openFile('project-1', path.join(sshDir, 'missing-key')),
    (error: unknown) => error instanceof AppError && error.statusCode === 403 && error.code === 'PATH_OUTSIDE_PROJECT',
  );
  await assert.rejects(
    service.openFile('project-1', path.join(temporaryDirectory, 'ssh-link', 'missing-key')),
    (error: unknown) => error instanceof AppError && error.statusCode === 403 && error.code === 'PATH_OUTSIDE_PROJECT',
  );
  await assert.rejects(
    service.openFile('project-1', path.join(temporaryDirectory, 'missing.pem')),
    (error: unknown) => error instanceof AppError && error.statusCode === 403 && error.code === 'PATH_OUTSIDE_PROJECT',
  );
});
