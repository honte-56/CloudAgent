import assert from 'node:assert/strict';

import { describe, expect, it } from 'vitest';

import type { TimelineItem } from '@/shared/types';
import { buildTranscriptExport, toExportFileStem } from '@/modules/chat/utils/chatExport';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';

const createDiff = createCachedDiffCalculator();
const exportedAt = new Date('2026-08-24T09:30:00.000Z');

const userItem: TimelineItem = {
  id: 'u1',
  position: 1,
  kind: 'user',
  content: 'Please rename the helper',
  timestamp: '2026-08-24T09:00:00.000Z',
};

const assistantItem: TimelineItem = {
  id: 'a1',
  position: 3,
  kind: 'assistant',
  content: 'Done. Here is the change:\n\n```js\nconst renamed = 1;\n```',
  timestamp: '2026-08-24T09:01:00.000Z',
};

const editToolItem: TimelineItem = {
  id: 't1',
  position: 2,
  kind: 'tool',
  content: '',
  toolName: 'Edit',
  toolInput: JSON.stringify({
    file_path: '/repo/src/helper.js',
    old_string: 'const a = 1;\nconst b = 2;',
    new_string: 'const renamed = 1;\nconst b = 2;\nconst c = 3;',
  }),
  toolResult: { content: 'Applied 1 edit', isError: false },
  timestamp: '2026-08-24T09:00:30.000Z',
};

const input = {
  items: [userItem, editToolItem, assistantItem],
  sessionTitle: 'Rename the helper',
  provider: 'claude' as const,
  createDiff,
};

describe('markdown export', () => {
  it('renders a tool call with its file, counts and diff', async () => {
    const markdown = await buildTranscriptExport('markdown', input, exportedAt);

    expect(markdown).toContain('`Edit`');
    expect(markdown).toContain('/repo/src/helper.js');
    expect(markdown).toContain('+2 -1');
    expect(markdown).toContain('+const renamed = 1;');
    expect(markdown).toContain('-const a = 1;');
    expect(markdown).toContain('Applied 1 edit');
  });

  it('keeps the user and assistant turns', async () => {
    const markdown = await buildTranscriptExport('markdown', input, exportedAt);

    expect(markdown).toContain('### You');
    expect(markdown).toContain('Please rename the helper');
    expect(markdown).toContain('### Claude');
    expect(markdown).toContain('const renamed = 1;');
  });

  it('fences content that already contains a fence', async () => {
    const markdown = await buildTranscriptExport('markdown', {
      ...input,
      items: [{
        id: 't-fence',
        position: 1,
        kind: 'tool',
        content: '',
        toolName: 'Bash',
        toolInput: JSON.stringify({ command: 'echo hi' }),
        toolResult: { content: 'output containing ``` a fence', isError: false },
        timestamp: '2026-08-24T09:02:00.000Z',
      }],
    }, exportedAt);

    expect(markdown).toContain('````');
  });
});

describe('json export', () => {
  it('carries every item unmodified', async () => {
    const json = JSON.parse(await buildTranscriptExport('json', input, exportedAt));

    assert.equal(json.itemCount, 3);
    assert.equal(json.items.length, 3);
    assert.equal(json.items[1].toolName, 'Edit');
    assert.equal(json.title, 'Rename the helper');
  });
});

describe('export filenames', () => {
  it('turns a session title into a safe stem', () => {
    assert.equal(
      toExportFileStem('Fix src/utils/date.ts "properly"', exportedAt),
      'fix-src-utils-date-ts-properly-2026-08-24',
    );
  });

  it('falls back when the title has nothing usable in it', () => {
    assert.equal(toExportFileStem('///', exportedAt), 'conversation-2026-08-24');
  });

  it('bounds a very long title', () => {
    const stem = toExportFileStem('word '.repeat(80), exportedAt);
    assert.ok(stem.length <= 60 + '-2026-08-24'.length);
  });
});

const bashToolItem: TimelineItem = {
  id: 't-bash',
  position: 2,
  kind: 'tool',
  content: '',
  toolName: 'Bash',
  toolInput: JSON.stringify({ command: 'npm test' }),
  toolResult: { content: 'ok 1 - everything passed', isError: false },
  timestamp: '2026-08-24T09:00:45.000Z',
};

describe('html export', () => {
  it('renders the real tool card rather than an empty section', async () => {
    const html = await buildTranscriptExport('html', input, exportedAt);

    expect(html).toContain('/repo/src/helper.js');
    expect(html).toContain('const renamed = 1;');
    expect(html).toContain('2 lines added, 1 removed');
  });

  it('is a standalone document carrying the app’s own styles', async () => {
    const html = await buildTranscriptExport('html', input, exportedAt);

    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<title>Rename the helper</title>');
    expect(html).toContain('3 messages');
    expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet/);
    expect(html).not.toMatch(/<script[^>]+src=/);
  });

  it('includes tool output that the live view only reveals on demand', async () => {
    const html = await buildTranscriptExport(
      'html',
      { ...input, items: [bashToolItem] },
      exportedAt,
    );

    expect(html).toContain('npm test');
    expect(html).toContain('ok 1 - everything passed');
    expect(html).not.toContain('grid-rows-[0fr]');
  });

  it('opens the collapsible bodies, since nothing in the file can expand them', async () => {
    const html = await buildTranscriptExport('html', input, exportedAt);

    expect(html).not.toContain('data-state="closed"');
  });

  it('renders assistant markdown instead of escaping it', async () => {
    const html = await buildTranscriptExport('html', input, exportedAt);

    expect(html).toContain('<code');
    expect(html).not.toContain('```js');
  });

  it('escapes a session title that contains markup', async () => {
    const html = await buildTranscriptExport(
      'html',
      { ...input, sessionTitle: '<img src=x onerror=alert(1)>' },
      exportedAt,
    );

    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img src=x');
  });
});
