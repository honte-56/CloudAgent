import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { globalInstructionsService } from '@/modules/providers/services/global-instructions.service.js';
import { AppError } from '@/shared/index.js';

async function fixture(t: test.TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'instructions-'));
  const previous = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.CLAUDE_CONFIG_DIR = path.join(directory, 'claude');
  process.env.CODEX_HOME = path.join(directory, 'codex');
  process.env.HOME = directory;
  process.env.USERPROFILE = directory;
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    claude: path.join(directory, 'claude', 'CLAUDE.md'),
    codex: path.join(directory, 'codex', 'AGENTS.md'),
    antigravity: path.join(directory, '.gemini', 'GEMINI.md'),
  };
}

const rejectsCode = (code: string, statusCode: number) => (error: unknown) =>
  error instanceof AppError && error.code === code && error.statusCode === statusCode;

test('missing files are created privately; raw SHA-256 versions protect existing permissions and content', async (t) => {
  const files = await fixture(t);
  for (const provider of ['claude', 'codex', 'antigravity'] as const) {
    const missing = await globalInstructionsService.read(provider);
    assert.deepEqual(missing, { path: files[provider], exists: false, content: '', version: null });
    const saved = await globalInstructionsService.save(provider, '你好\n', null);
    assert.equal(saved.version, createHash('sha256').update('你好\n').digest('hex'));
    assert.deepEqual(await globalInstructionsService.read(provider), saved);
    assert.equal((await stat(files[provider])).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(files[provider]))).mode & 0o777, 0o700);
    await chmod(files[provider], 0o640);
    const next = await globalInstructionsService.save(provider, 'edited', saved.version);
    assert.equal((await stat(files[provider])).mode & 0o777, 0o640);
    await assert.rejects(globalInstructionsService.save(provider, 'stale', saved.version), rejectsCode('INSTRUCTIONS_CHANGED', 409));
    assert.equal(await readFile(files[provider], 'utf8'), next.content);
    assert.deepEqual(await readdir(path.dirname(files[provider])), [path.basename(files[provider])]);
  }
});

test('only one concurrent save with a shared baseline succeeds, including first creation', async (t) => {
  await fixture(t);
  for (const initial of [null, 'existing'] as const) {
    const provider = initial === null ? 'claude' : 'codex';
    const version = initial === null ? null : (await globalInstructionsService.save(provider, initial, null)).version;
    const results = await Promise.allSettled([
      globalInstructionsService.save(provider, 'one', version),
      globalInstructionsService.save(provider, 'two', version),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const rejected = results.find((result) => result.status === 'rejected');
    assert.ok(rejected?.status === 'rejected' && rejectsCode('INSTRUCTIONS_CHANGED', 409)(rejected.reason));
  }
});

test('symlinks retain their identity and target permissions; aliases share the save lock', async (t) => {
  const files = await fixture(t);
  const target = path.join(files.directory, 'shared.md');
  await writeFile(target, 'base', { mode: 0o644 });
  await chmod(target, 0o644);
  await mkdir(path.dirname(files.claude));
  await mkdir(path.dirname(files.codex));
  await symlink('../shared.md', files.claude);
  await symlink(target, files.codex);
  const loaded = await globalInstructionsService.read('claude');
  const results = await Promise.allSettled([
    globalInstructionsService.save('claude', 'one', loaded.version),
    globalInstructionsService.save('codex', 'two', loaded.version),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal((await lstat(files.claude)).isSymbolicLink(), true);
  assert.equal((await lstat(files.codex)).isSymbolicLink(), true);
  assert.equal((await stat(target)).mode & 0o777, 0o644);
  assert.match(await readFile(target, 'utf8'), /^(one|two)$/);
});

test('dangling links and non-regular files fail with controlled errors without replacement', async (t) => {
  const files = await fixture(t);
  await mkdir(path.dirname(files.claude));
  await symlink('missing.md', files.claude);
  await mkdir(files.codex, { recursive: true });
  for (const provider of ['claude', 'codex'] as const) {
    await assert.rejects(globalInstructionsService.read(provider), rejectsCode('INSTRUCTIONS_INVALID_TARGET', 400));
    await assert.rejects(globalInstructionsService.save(provider, 'draft', null), rejectsCode('INSTRUCTIONS_INVALID_TARGET', 400));
  }
  assert.equal((await lstat(files.claude)).isSymbolicLink(), true);
  assert.equal((await stat(files.codex)).isDirectory(), true);
});

test('UTF-8 BOM and CRLF survive textarea edits, invalid UTF-8 and oversized text are rejected', async (t) => {
  const files = await fixture(t);
  await mkdir(path.dirname(files.claude));
  const original = '\uFEFFfirst\r\nsecond\r\n';
  await writeFile(files.claude, original);
  const loaded = await globalInstructionsService.read('claude');
  assert.equal(loaded.content, original);
  const unchanged = await globalInstructionsService.save('claude', loaded.content.replace(/\r\n/g, '\n'), loaded.version);
  assert.equal(unchanged.version, loaded.version);
  const saved = await globalInstructionsService.save('claude', 'first\nchanged\n', unchanged.version);
  assert.equal(await readFile(files.claude, 'utf8'), '\uFEFFfirst\r\nchanged\r\n');
  assert.equal(saved.content, '\uFEFFfirst\r\nchanged\r\n');
  await writeFile(files.claude, Buffer.from([0xff, 0xfe, 0x41, 0x00]));
  await assert.rejects(globalInstructionsService.read('claude'), rejectsCode('INSTRUCTIONS_INVALID_ENCODING', 400));
  await assert.rejects(globalInstructionsService.save('claude', 'safe', saved.version), rejectsCode('INSTRUCTIONS_INVALID_ENCODING', 400));
  await assert.rejects(globalInstructionsService.save('codex', '\uD800', null), rejectsCode('INSTRUCTIONS_INVALID_ENCODING', 400));
  await assert.rejects(globalInstructionsService.save('codex', '你'.repeat(350_000), null), rejectsCode('INSTRUCTIONS_TOO_LARGE', 413));
  await writeFile(files.claude, 'a'.repeat(1024 * 1024 + 1));
  await assert.rejects(globalInstructionsService.read('claude'), rejectsCode('INSTRUCTIONS_TOO_LARGE', 413));
  const boundary = await globalInstructionsService.save('codex', 'x'.repeat(1024 * 1024), null);
  assert.equal(boundary.content.length, 1024 * 1024);
});

test('path overrides follow existing Claude and Codex conventions without touching real homes', async (t) => {
  const files = await fixture(t);
  process.env.CLAUDE_CONFIG_DIR = 'relative-claude';
  delete process.env.CODEX_HOME;
  assert.equal((await globalInstructionsService.read('claude')).path, path.join(files.directory, '.claude', 'CLAUDE.md'));
  assert.equal((await globalInstructionsService.read('codex')).path, path.join(files.directory, '.codex', 'AGENTS.md'));
  process.env.CLAUDE_CONFIG_DIR = `  ${path.dirname(files.claude)}  `;
  process.env.CODEX_HOME = path.relative(process.cwd(), path.dirname(files.codex));
  assert.equal((await globalInstructionsService.read('claude')).path, files.claude);
  assert.equal((await globalInstructionsService.read('codex')).path, files.codex);
});
