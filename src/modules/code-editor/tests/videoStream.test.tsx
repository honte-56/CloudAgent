import { render, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import CodeEditorMediaPreview from '@/modules/code-editor/CodeEditorMediaPreview';

const api = vi.hoisted(() => ({ getVideoPreviewUrl: vi.fn(), readFileBlob: vi.fn() }));
vi.mock('@/shared/api', () => ({ api }));

test('the sidebar video player streams from a scoped URL and cancels stale selections', async () => {
  let firstReady!: (url: string) => void;
  api.getVideoPreviewUrl.mockImplementationOnce(() => new Promise<string>(resolve => { firstReady = resolve; }))
    .mockResolvedValueOnce('/api/file-tree/video/second');
  const labels = { error: 'Error', loading: 'Loading', openInNewTab: 'Open', fullscreen: '', exitFullscreen: '', close: '' };
  const preview = (name: string) => <CodeEditorMediaPreview file={{ path: '/clips/' + name, name }}
    kind="video" projectId="project" labels={labels} />;
  const view = render(preview('first.mp4'));
  view.rerender(preview('second.mp4'));
  firstReady('/api/file-tree/video/first');
  await waitFor(() => expect(view.container.querySelector('video')?.getAttribute('src')).toBe('/api/file-tree/video/second'));
  expect(view.container.querySelector('video')?.preload).toBe('metadata');
  expect(api.getVideoPreviewUrl.mock.calls[0][2].aborted).toBe(true);
  expect(api.readFileBlob).not.toHaveBeenCalled();
});
