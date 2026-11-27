import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { projectsDb } from '@/modules/database/index.js';
import { toPosixPath } from '@/shared/image-attachments.js';
import { AppError, formatProjectSecretLabel } from '@/shared/index.js';

function alreadyExists(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EEXIST';
}

function serializeEntries(entries: unknown[]) {
  const invalid = () => new AppError('Provide 1–100 unique shell variable names and nonempty values in a file of up to 64 KiB.', {
    code: 'INVALID_SECRET', statusCode: 400,
  });
  if (!entries.length || entries.length > 100) throw invalid();
  const names = new Set<string>();
  const lines: string[] = [];
  let size = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || !('name' in entry) || !('value' in entry)) throw invalid();
    const { name, value } = entry;
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || names.has(name)
      || typeof value !== 'string' || !value.length || value.includes('\0')) throw invalid();
    // Shell variables cannot contain NUL. Reject unpaired surrogates too: UTF-8 would replace them.
    if (/[\uD800-\uDFFF]/u.test(value) || name.length + value.length > 65536) throw invalid();
    const line = `${name}='${value.replaceAll("'", "'\\''")}'\n`;
    size += Buffer.byteLength(line);
    if (size > 64 * 1024) throw invalid();
    names.add(name);
    lines.push(line);
  }
  return { content: lines.join(''), size, label: formatProjectSecretLabel([...names]) };
}

/** Creates the shell variable file returned by the Projects secret endpoint. */
export async function createProjectSecret(projectId: string, entries: unknown[]) {
  const { content, size, label } = serializeEntries(entries);
  const projectPath = projectsDb.getProjectPathById(projectId);
  if (!projectPath) throw new AppError('Project not found', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });

  const directory = path.join(await realpath(projectPath), '.secrets');
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (!alreadyExists(error)) throw error;
  }
  if (!(await lstat(directory)).isDirectory()) {
    throw new AppError('Invalid project secrets directory.', { code: 'INVALID_SECRET_DIRECTORY', statusCode: 400 });
  }
  // Tighten an existing directory using its handle, without following a replacement symlink.
  if (process.platform !== 'win32') {
    const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await handle.chmod(0o700); } finally { await handle.close(); }
  }

  const ignorePath = path.join(directory, '.gitignore');
  try {
    await writeFile(ignorePath, '*', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (!alreadyExists(error) || !(await lstat(ignorePath)).isFile()) throw error;
  }

  const [date, time] = new Date().toISOString().split('T');
  const stem = `token-${date.replaceAll('-', '')}-${time.slice(0, 8).replaceAll(':', '')}`;
  for (let attempt = 1; ; attempt++) {
    const name = `${stem}${attempt === 1 ? '' : `-${attempt}`}.env`;
    const destination = path.join(directory, name);
    let file;
    try {
      file = await open(destination, 'wx', 0o600);
    } catch (error) {
      if (alreadyExists(error)) continue;
      throw error;
    }
    try {
      // Check the opened path before writing any secret bytes through its handle.
      const opened = await file.stat();
      const current = await lstat(destination);
      if (await realpath(destination) !== destination || current.dev !== opened.dev || current.ino !== opened.ino) {
        throw new Error('Project secrets directory changed.');
      }
      await file.writeFile(content);
    } finally {
      await file.close();
    }
    return { path: toPosixPath(destination), name: label, mimeType: 'text/plain', size };
  }
}
