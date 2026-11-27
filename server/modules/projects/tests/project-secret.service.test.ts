import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { appendFilesInputTag, parseFilesInputTag } from '@/shared/image-attachments.js';
import { filterChatAttachments } from '@/shared/utils.js';
import { projectsDb } from '@/modules/database/index.js';
import { createProjectSecret } from '@/modules/projects/services/project-secret.service.js';

test('project secrets use private files, preserve gitignore and handle concurrent filename collisions', async t => {
  const project = await realpath(await mkdtemp(path.join(os.tmpdir(), 'project-secret-')));
  t.after(() => rm(project, { recursive: true, force: true }));
  t.mock.method(projectsDb, 'getProjectPathById', () => project);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 2, 3, 4, 5) });
  const directory = path.join(project, '.secrets');
  const entry = { name: 'TOKEN', value: 'sample' };
  const many = Array.from({ length: 100 }, (_, i) => ({ name: `KEY_${i}`, value: 'x' }));
  for (const invalid of [[], [null], [42], [{ value: 2 }], [entry, entry], [...many, entry],
    [{ ...entry, name: '' }], [{ ...entry, name: '9_BAD' }], [{ ...entry, name: 'A\nB' }],
    [{ ...entry, name: 'A-B' }], [{ ...entry, value: '' }], [{ ...entry, value: 'a\0b' }],
    [{ ...entry, value: '\ud800' }], [{ ...entry, value: '密'.repeat(21846) }]]) {
    await assert.rejects(createProjectSecret('id', invalid), { statusCode: 400 });
  }
  assert.deepEqual(await readdir(project), []);

  const entries = [
    { name: 'API_TOKEN', value: " a'b \\ $HOME `date` " },
    { name: 'PEM', value: "\nfirst\r\nSECOND='decoy'\n$(echo nope)\n" },
  ];
  const first = await createProjectSecret('id', entries);
  const contents = await readFile(first.path, 'utf8');
  assert.equal(contents, "API_TOKEN=' a'\\''b \\ $HOME `date` '\nPEM='\nfirst\r\nSECOND='\\''decoy'\\''\n$(echo nope)\n'\n");
  assert.deepEqual(first, { path: path.join(directory, 'token-20260102-030405.env').split(path.sep).join('/'),
    name: 'ENV: API_TOKEN, PEM', mimeType: 'text/plain', size: Buffer.byteLength(contents) });
  if (process.platform !== 'win32') {
    const output = execFileSync('bash', ['--noprofile', '--norc', '-ec',
      "set -a; . \"$1\"; set +a; \"$2\" -e 'process.stdout.write(JSON.stringify([process.env.API_TOKEN, process.env.PEM]))'",
      'verify', first.path, process.execPath], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(output), entries.map(item => item.value));
  }
  const ignore = path.join(directory, '.gitignore');
  assert.equal(await readFile(ignore, 'utf8'), '*');
  await writeFile(ignore, '*\n# keep this rule\n');
  if (process.platform !== 'win32') await chmod(directory, 0o755);
  const more = await Promise.all([createProjectSecret('id', many), createProjectSecret('id', [{ name: 'X', value: 'a'.repeat(65531) }])]);
  assert.equal(more[1].size, 65536);
  assert.deepEqual(more.map(file => path.basename(file.path)).sort(), ['token-20260102-030405-2.env', 'token-20260102-030405-3.env']);
  assert.equal(more[0].name, `ENV: ${many.map(entry => entry.name).join(', ')}`);
  for (const descriptor of [first, more[0]]) {
    const verified = filterChatAttachments([descriptor], project);
    assert.deepEqual(verified, [descriptor]);
    const prompt = appendFilesInputTag('use these', verified);
    for (const item of entries) assert.ok(!prompt.includes(item.value));
    assert.deepEqual(parseFilesInputTag(prompt).attachments, [{ path: descriptor.path, name: descriptor.name }]);
  }
  const [untrusted] = filterChatAttachments([{ ...first, name: 'ENV: X)\n2. bad-path' }], project);
  assert.equal(untrusted.name, path.basename(first.path));
  assert.equal(await readFile(ignore, 'utf8'), '*\n# keep this rule\n');
  assert.equal(await readFile(first.path, 'utf8'), contents);
  if (process.platform !== 'win32') {
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    for (const file of [first, ...more]) assert.equal((await stat(file.path)).mode & 0o777, 0o600);
  }
});

test('a linked secrets directory cannot redirect a token write', async t => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'project-secret-link-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  t.mock.method(projectsDb, 'getProjectPathById', () => project);
  const other = path.join(project, 'other');
  await mkdir(other);
  await symlink(other, path.join(project, '.secrets'), 'junction');
  await assert.rejects(createProjectSecret('id', [{ name: 'TOKEN', value: 'sample' }]), { statusCode: 400 });
  assert.deepEqual(await readdir(other), []);
});
