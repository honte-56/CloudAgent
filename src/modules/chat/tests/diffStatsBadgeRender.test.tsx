import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';
import type { TimelineItem, TimelineToolGroupRow } from '@/shared/types';

const createDiff = createCachedDiffCalculator();

const serializeToolInput = (toolInput: Record<string, unknown>) =>
  JSON.stringify(toolInput, null, 2);

describe('diff stats on a collapsed tool group', () => {
  const editItem = (id: string, position: number, oldString: string, newString: string): TimelineItem => ({
    id,
    position,
    kind: 'tool',
    content: '',
    timestamp: '2026-08-23T00:00:00.000Z',
    toolName: 'Edit',
    toolInput: serializeToolInput({
      file_path: '/tmp/demo/a.js',
      old_string: oldString,
      new_string: newString,
    }),
  });

  const renderGroup = (toolName: string, items: TimelineItem[]) => {
    const group: TimelineToolGroupRow = {
      kind: 'tool_group',
      id: `group:${items[0]?.id ?? 'empty'}`,
      toolName,
      toolNames: [toolName],
      toolCount: items.length,
      thinkingCount: 0,
      items,
      timestamp: items[0].timestamp,
      preview: 'a.js',
    };

    return renderToStaticMarkup(
      React.createElement(ToolGroupContainer, {
        group,
        prevItem: null,
        createDiff,
        provider: 'claude' as const,
      }),
    );
  };

  it('totals the added and removed lines across the group', () => {
    const markup = renderGroup('Edit', [
      editItem('e1', 1, 'a\nb', 'a\nB'),
      editItem('e2', 2, 'one\ntwo\nthree', 'one\ntwo\nthree\nfour\nfive'),
    ]);

    expect(markup).toContain('3 lines added, 1 removed');
  });

  it('leaves a group of non-diff tools without a total', () => {
    const readItem = (id: string, position: number): TimelineItem => ({
      id,
      position,
      kind: 'tool',
      content: '',
      timestamp: '2026-08-23T00:00:00.000Z',
      toolName: 'Read',
      toolInput: serializeToolInput({ file_path: '/tmp/demo/a.js' }),
    });

    expect(renderGroup('Read', [readItem('r1', 1), readItem('r2', 2)])).not.toContain('lines added');
  });

  it('renders a mixed tool breakdown label and tool-only count badge when exploration tools interleave with reasoning', () => {
    const group: TimelineToolGroupRow = {
      kind: 'tool_group',
      id: 'group:mixed-1',
      toolName: 'Read',
      toolNames: ['Read', 'Bash'],
      toolCount: 2,
      thinkingCount: 1,
      items: [
        {
          id: 'th-1',
          position: 1,
          kind: 'thinking',
          content: 'checking files',
          timestamp: '2026-08-23T00:00:00.000Z',
        },
        {
          id: 't-1',
          position: 2,
          kind: 'tool',
          content: '',
          timestamp: '2026-08-23T00:00:01.000Z',
          toolName: 'Read',
          toolInput: serializeToolInput({ file_path: '/tmp/demo/a.js' }),
        },
        {
          id: 't-2',
          position: 3,
          kind: 'tool',
          content: '',
          timestamp: '2026-08-23T00:00:02.000Z',
          toolName: 'Bash',
          toolInput: serializeToolInput({ command: 'git grep demo' }),
        },
      ],
      timestamp: '2026-08-23T00:00:00.000Z',
      preview: '/tmp/demo/a.js, git grep demo',
    };

    const markup = renderToStaticMarkup(
      React.createElement(ToolGroupContainer, {
        group,
        prevItem: null,
        createDiff,
        provider: 'antigravity' as const,
      }),
    );

    expect(markup).toContain('Read · Bash');
    expect(markup).toContain('x2');
    expect(markup).toContain('/tmp/demo/a.js, git grep demo');
  });

  it('totals added and removed lines across a mixed Edit and Write group', () => {
    const group: TimelineToolGroupRow = {
      kind: 'tool_group',
      id: 'group:edit-write',
      toolName: 'Edit',
      toolNames: ['Edit', 'Write'],
      toolCount: 2,
      thinkingCount: 0,
      items: [
        editItem('e1', 1, 'a\nb', 'a\nB'),
        {
          id: 'w1',
          position: 2,
          kind: 'tool',
          content: '',
          timestamp: '2026-08-23T00:00:01.000Z',
          toolName: 'Write',
          toolInput: serializeToolInput({
            file_path: '/tmp/demo/b.js',
            content: 'line1\nline2\nline3',
          }),
        },
      ],
      timestamp: '2026-08-23T00:00:00.000Z',
      preview: 'a.js, b.js',
    };

    const markup = renderToStaticMarkup(
      React.createElement(ToolGroupContainer, {
        group,
        prevItem: null,
        createDiff,
        provider: 'antigravity' as const,
      }),
    );

    expect(markup).toContain('Edit · Write');
    expect(markup).toContain('4 lines added, 1 removed');
  });
});
