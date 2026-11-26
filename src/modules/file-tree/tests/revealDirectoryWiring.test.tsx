import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import type { Project } from '@/shared/types';

/**
 * Regression guard for the wiring, not the maths: a directory reference clicked
 * in the chat reaches the tree as the model wrote it — relative to the project
 * root — while every node here is keyed by its absolute path. Rendering the
 * real tree is what proves the two ends still meet.
 */

const ROOT = '/home/odoo/workspace/personal';

const tree = [
  {
    type: 'directory',
    name: 'decisions',
    path: `${ROOT}/decisions`,
    children: [{ type: 'file', name: '0001-first.md', path: `${ROOT}/decisions/0001-first.md` }],
  },
];

const mocks = vi.hoisted(() => ({ getFiles: vi.fn(), getDirectoryPage: vi.fn() }));
vi.mock('@/shared/api', async (original) => ({
  ...await original<object>(),
  api: mocks,
}));
beforeEach(async () => {
  await i18n.changeLanguage('en');
  mocks.getFiles.mockResolvedValue(Response.json(tree));
});

const { default: FileTree } = await import('@/modules/file-tree/FileTree');

const project: Project = { projectId: 'p1', displayName: 'personal', fullPath: ROOT, path: ROOT };

test('a relative directory reference expands that folder in the tree', async () => {
  render(<FileTree selectedProject={project} revealDirectory={{ path: 'decisions/' }} />);

  await waitFor(() => assert.ok(screen.getByText('decisions')));
  // Visible only because the folder was expanded for us.
  await waitFor(() => assert.ok(screen.getByText('0001-first.md')));
});

test('a folder nobody asked for stays closed', async () => {
  render(<FileTree selectedProject={project} revealDirectory={null} />);

  await waitFor(() => assert.ok(screen.getByText('decisions')));
  assert.equal(screen.queryByText('0001-first.md'), null);
});

test('oversized projects can page, search a folder and open a video from that folder', async () => {
  const folder = { type: 'directory', name: 'clips', path: ROOT + '/clips' };
  const video = { type: 'file', name: 'clip.mp4', path: folder.path + '/clip.mp4' };
  mocks.getFiles.mockResolvedValueOnce(new Response(null, { status: 413 }));
  mocks.getDirectoryPage.mockImplementation(async (_id, path, offset, query) =>
    Response.json(path === 'clips'
      ? { files: query && query !== 'mp4' ? [] : [video], nextOffset: null }
      : { files: offset ? [folder] : [{ ...video, name: 'first.mp4' }], nextOffset: offset ? null : 200 }));
  const openFile = vi.fn();
  render(<FileTree selectedProject={project} onFileOpen={openFile} />);
  await screen.findByText('first.mp4');
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  fireEvent.click(await screen.findByText('clips'));
  const search = await screen.findByPlaceholderText('Search this folder…');
  fireEvent.change(search, { target: { value: 'mp4' } });
  fireEvent.click(await screen.findByText('clip.mp4'));
  assert.deepEqual(openFile.mock.calls, [[video.path]]);
  assert.deepEqual(mocks.getDirectoryPage.mock.calls.at(-1)?.slice(0, 4), ['p1', 'clips', 0, 'mp4']);
  fireEvent.click(screen.getByRole('button', { name: 'Parent folder' }));
  await screen.findByText('first.mp4');
});
