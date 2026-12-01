import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import type { GlobalInstructionsProvider } from '@/shared/index.js';
import { AppError } from '@/shared/index.js';

const MAX_CONTENT_BYTES = 1024 * 1024;
// Serialize version checks and replacement across requests, including symlink aliases.
const pendingWrites = new Map<string, Promise<void>>();

function instructionsPath(provider: GlobalInstructionsProvider): string {
  if (provider === 'claude') {
    // Match the existing Claude settings resolver: only absolute overrides apply.
    const configured = process.env.CLAUDE_CONFIG_DIR?.trim();
    return path.join(configured && path.isAbsolute(configured) ? configured : path.join(os.homedir(), '.claude'), 'CLAUDE.md');
  }
  if (provider === 'antigravity') {
    const configured = process.env.GEMINI_CLI_HOME?.trim();
    const geminiBase = configured ? path.resolve(configured) : os.homedir();
    return path.join(geminiBase, '.gemini', 'GEMINI.md');
  }
  // Match the Codex config reader, including resolution of relative CODEX_HOME.
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'AGENTS.md');
}

function failure(code: string, message: string, statusCode = 400): AppError {
  return new AppError(message, { code, statusCode });
}

function invalidTarget(): AppError {
  return failure('INSTRUCTIONS_INVALID_TARGET', 'Instructions must be a regular file or a link to an existing regular file.');
}

async function resolveTarget(filePath: string): Promise<string> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink()) {
      try {
        return await realpath(filePath);
      } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw invalidTarget();
        throw error;
      }
    }
    if (!info.isFile()) throw invalidTarget();
    return await realpath(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return filePath;
    throw error;
  }
}

function validateContent(content: string): void {
  if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) {
    throw failure('INSTRUCTIONS_TOO_LARGE', 'Instructions exceed the 1 MB limit.', 413);
  }
  // JSON strings can contain lone surrogates, which UTF-8 encoding would silently replace.
  if (Buffer.from(content, 'utf8').toString('utf8') !== content) {
    throw failure('INSTRUCTIONS_INVALID_ENCODING', 'Instructions must contain valid UTF-8 text.');
  }
}

async function readTarget(target: string) {
  let handle;
  try {
    // A FIFO must never block the request; do not follow a newly swapped symlink.
    handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, content: '', version: null, mode: 0o600 };
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw invalidTarget();
    if (info.size > MAX_CONTENT_BYTES) throw failure('INSTRUCTIONS_TOO_LARGE', 'Instructions exceed the 1 MB limit.', 413);
    const buffer = Buffer.alloc(MAX_CONTENT_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_CONTENT_BYTES) throw failure('INSTRUCTIONS_TOO_LARGE', 'Instructions exceed the 1 MB limit.', 413);
    const bytes = buffer.subarray(0, length);
    let content: string;
    try {
      // ignoreBOM keeps the mark in the returned text; version always hashes original bytes.
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw failure('INSTRUCTIONS_INVALID_ENCODING', 'Instructions must contain valid UTF-8 text.');
    }
    return { exists: true, content, version: createHash('sha256').update(bytes).digest('hex'), mode: info.mode & 0o7777 };
  } finally {
    await handle.close();
  }
}

function preserveFormat(content: string, original: string): string {
  const normalized = content.replace(/\r\n/g, '\n');
  // Preserve every original byte on an unchanged textarea round trip, even mixed line endings.
  if (normalized === original.replace(/\r\n/g, '\n')) return original;
  let result = normalized;
  if (original.startsWith('\uFEFF') && !result.startsWith('\uFEFF')) result = `\uFEFF${result}`;
  // Retain the existing file's first newline convention after textarea normalizes it.
  if (original.match(/\r?\n/)?.[0] === '\r\n') result = result.replace(/\n/g, '\r\n');
  return result;
}

async function withFileErrors<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof AppError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'ENOTDIR' || code === 'EISDIR') throw invalidTarget();
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      throw failure('INSTRUCTIONS_ACCESS_DENIED', 'Instructions file is not accessible.', 403);
    }
    // Filesystem errors never include file contents in the response or logs.
    throw failure('INSTRUCTIONS_IO_ERROR', 'Unable to access instructions file.', 500);
  }
}

/** Used by providers routes to read and atomically save the CLI-owned global instruction files. */
export const globalInstructionsService = {
  async read(provider: GlobalInstructionsProvider) {
    return withFileErrors(async () => {
      const filePath = instructionsPath(provider);
      const target = await resolveTarget(filePath);
      const { mode: _mode, ...document } = await readTarget(target);
      return { path: filePath, ...document };
    });
  },

  async save(provider: GlobalInstructionsProvider, content: string, expectedVersion: string | null) {
    validateContent(content);
    return withFileErrors(async () => {
      const filePath = instructionsPath(provider);
      const target = await resolveTarget(filePath);
      const previous = pendingWrites.get(target);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      pendingWrites.set(target, pending);
      await previous;
      let temporary: string | undefined;
      try {
        const current = await readTarget(target);
        if (current.version !== expectedVersion) {
          throw failure('INSTRUCTIONS_CHANGED', 'Instructions have changed on disk. Load the latest version before saving.', 409);
        }
        const formatted = preserveFormat(content, current.content);
        validateContent(formatted);
        const bytes = Buffer.from(formatted, 'utf8');
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        temporary = path.join(path.dirname(target), `.instructions-${randomUUID()}.tmp`);
        const handle = await open(temporary, 'wx', 0o600);
        try {
          await handle.writeFile(bytes);
          await handle.chmod(current.mode);
        } finally {
          await handle.close();
        }
        // Catch external changes during the write as well as concurrent requests.
        const latestTarget = await resolveTarget(filePath);
        if (latestTarget !== target || (await readTarget(target)).version !== expectedVersion) {
          throw failure('INSTRUCTIONS_CHANGED', 'Instructions have changed on disk. Load the latest version before saving.', 409);
        }
        await rename(temporary, target);
        temporary = undefined;
        return { path: filePath, exists: true, content: formatted, version: createHash('sha256').update(bytes).digest('hex') };
      } finally {
        try {
          if (temporary) await unlink(temporary);
        } finally {
          release();
          if (pendingWrites.get(target) === pending) pendingWrites.delete(target);
        }
      }
    });
  },
};
