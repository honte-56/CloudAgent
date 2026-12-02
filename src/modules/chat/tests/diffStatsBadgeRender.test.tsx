import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';
import type { ChatMessage, ToolGroupItem } from '@/shared/types';

const createDiff = createCachedDiffCalculator();

// `normalizedToChatMessages` serializes tool arguments, so every renderer in
// the app receives a JSON string here — never the object literal it is easier
// to write in a test. Building these through one helper keeps the fixtures
// honest: an earlier version of this file passed objects, and the group total
// silently rendered nothing in the real app while the test passed.
const serializeToolInput = (toolInput: Record<string, unknown>) =>
  JSON.stringify(toolInput, null, 2);

// A run of consecutive same-tool calls collapses into one row showing `x4` and
// a filename. Without a total, the collapsed row says nothing about how large
// the batch of edits actually is.
describe('diff stats on a collapsed tool group', () => {
  const editMessage = (oldString: string, newString: string): ChatMessage => ({
    type: 'assistant',
    content: '',
    timestamp: new Date('2026-08-23T00:00:00.000Z'),
    isToolUse: true,
    toolName: 'Edit',
    toolInput: serializeToolInput({
      file_path: '/tmp/demo/a.js',
      old_string: oldString,
      new_string: newString,
    }),
  } as unknown as ChatMessage);

  const renderGroup = (toolName: string, messages: ChatMessage[]) => {
    const group = {
      _isGroup: true,
      toolName,
      messages,
      timestamp: messages[0].timestamp,
      preview: 'a.js',
    } as ToolGroupItem;

    return renderToStaticMarkup(
      React.createElement(ToolGroupContainer, {
        group,
        prevMessage: null,
        createDiff,
        getMessageKey: (message: ChatMessage) => String(message.timestamp),
        provider: 'claude' as const,
      }),
    );
  };

  it('totals the added and removed lines across the group', () => {
    const markup = renderGroup('Edit', [
      editMessage('a\nb', 'a\nB'),
      editMessage('one\ntwo\nthree', 'one\ntwo\nthree\nfour\nfive'),
    ]);

    expect(markup).toContain('3 lines added, 1 removed');
  });

  it('leaves a group of non-diff tools without a total', () => {
    const readMessage = {
      type: 'assistant',
      content: '',
      timestamp: new Date('2026-08-23T00:00:00.000Z'),
      isToolUse: true,
      toolName: 'Read',
      toolInput: serializeToolInput({ file_path: '/tmp/demo/a.js' }),
    } as unknown as ChatMessage;

    expect(renderGroup('Read', [readMessage, readMessage])).not.toContain('lines added');
  });

  it('renders a mixed tool breakdown label and tool-only count badge when exploration tools interleave with reasoning', () => {
    const group: ToolGroupItem = {
      _isGroup: true,
      toolName: 'Read',
      toolNames: ['Read', 'Bash'],
      toolCount: 2,
      thinkingCount: 1,
      messages: [
        {
          type: 'assistant',
          content: 'checking files',
          timestamp: new Date('2026-08-23T00:00:00.000Z'),
          isThinking: true,
        } as unknown as ChatMessage,
        {
          type: 'assistant',
          content: '',
          timestamp: new Date('2026-08-23T00:00:01.000Z'),
          isToolUse: true,
          toolName: 'Read',
          toolInput: serializeToolInput({ file_path: '/tmp/demo/a.js' }),
        } as unknown as ChatMessage,
        {
          type: 'assistant',
          content: '',
          timestamp: new Date('2026-08-23T00:00:02.000Z'),
          isToolUse: true,
          toolName: 'Bash',
          toolInput: serializeToolInput({ command: 'git grep demo' }),
        } as unknown as ChatMessage,
      ],
      timestamp: new Date('2026-08-23T00:00:00.000Z') as unknown as ChatMessage['timestamp'],
      preview: '/tmp/demo/a.js, git grep demo',
    };

    const markup = renderToStaticMarkup(
      React.createElement(ToolGroupContainer, {
        group,
        prevMessage: null,
        createDiff,
        getMessageKey: (message: ChatMessage) => String(message.timestamp),
        provider: 'antigravity' as const,
      }),
    );

    expect(markup).toContain('Read · Bash');
    expect(markup).toContain('x2');
    expect(markup).toContain('/tmp/demo/a.js, git grep demo');
  });

  it('totals added and removed lines across a mixed Edit and Write group', () => {
    const group: ToolGroupItem = {
      _isGroup: true,
      toolName: 'Edit',
      toolNames: ['Edit', 'Write'],
      toolCount: 2,
      thinkingCount: 0,
      messages: [
        editMessage('a\nb', 'a\nB'),
        {
          type: 'assistant',
          content: '',
          timestamp: new Date('2026-08-23T00:00:01.000Z'),
          isToolUse: true,
          toolName: 'Write',
          toolInput: serializeToolInput({
            file_path: '/tmp/demo/b.js',
            content: 'line1\nline2\nline3',
          }),
        } as unknown as ChatMessage,
      ],
      timestamp: new Date('2026-08-23T00:00:00.000Z') as unknown as ChatMessage['timestamp'],
      preview: 'a.js, b.js',
    };

    const markup = renderToStaticMarkup(
      React.createElement(ToolGroupContainer, {
        group,
        prevMessage: null,
        createDiff,
        getMessageKey: (message: ChatMessage) => `${String(message.toolName)}-${String(message.timestamp)}`,
        provider: 'antigravity' as const,
      }),
    );

    expect(markup).toContain('Edit · Write');
    expect(markup).toContain('4 lines added, 1 removed');
  });
});
