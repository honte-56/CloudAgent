import assert from 'node:assert/strict';

import { test } from 'vitest';

import { findSearchTargetIndex } from '@/modules/chat/utils/searchTargetLocator';
import type { TimelineItem } from '@/shared/types';

let nextPos = 1;
const item = (content: string, timestamp: string): TimelineItem => ({
  id: `item-${nextPos}`,
  position: nextPos++,
  kind: 'assistant',
  content,
  timestamp,
});

const transcript: TimelineItem[] = [
  item('the very first thing we discussed was database indexing', '2024-01-01T10:00:00.000Z'),
  item('then we moved on to caching strategies', '2024-01-01T10:05:00.000Z'),
  item('finally we talked about deployment pipelines', '2024-01-01T10:10:00.000Z'),
];

test('a snippet matches the item that contains it', () => {
  const index = findSearchTargetIndex(transcript, { snippet: 'caching strategies' });
  assert.equal(index, 1);
});

test('snippet matching ignores case', () => {
  const index = findSearchTargetIndex(transcript, { snippet: 'DEPLOYMENT PIPELINES' });
  assert.equal(index, 2);
});

test('the sidebar ellipsis wrapper is stripped before matching', () => {
  const index = findSearchTargetIndex(transcript, { snippet: '...database indexing...' });
  assert.equal(index, 0);
});

test('a snippet that matches nothing reports a miss instead of guessing', () => {
  const index = findSearchTargetIndex(transcript, { snippet: 'something never said here' });
  assert.equal(index, -1, 'a miss must be -1 so the caller can decline to scroll');
});

test('a too-short snippet does not match by accident', () => {
  const index = findSearchTargetIndex(transcript, { snippet: 'the' });
  assert.equal(index, -1);
});

test('the timestamp resolves the target when no snippet is given', () => {
  const index = findSearchTargetIndex(transcript, { timestamp: '2024-01-01T10:05:01.000Z' });
  assert.equal(index, 1);
});

test('the timestamp is only a fallback when the snippet misses', () => {
  const index = findSearchTargetIndex(transcript, {
    snippet: 'not present anywhere',
    timestamp: '2024-01-01T10:10:00.000Z',
  });
  assert.equal(index, 2);
});

test('an empty transcript reports a miss', () => {
  assert.equal(findSearchTargetIndex([], { snippet: 'anything at all here' }), -1);
});

test('a target with neither snippet nor timestamp reports a miss', () => {
  assert.equal(findSearchTargetIndex(transcript, {}), -1);
});

test('tool output is searchable, since it is rendered text', () => {
  const withTool: TimelineItem[] = [
    item('intro text', '2024-01-01T10:00:00.000Z'),
    {
      id: 'tool-1',
      position: 2,
      kind: 'tool',
      content: '',
      timestamp: '2024-01-01T10:01:00.000Z',
      toolName: 'Bash',
      toolInput: JSON.stringify({ command: 'npm run migrate:database' }),
    },
  ];

  assert.equal(findSearchTargetIndex(withTool, { snippet: 'npm run migrate:database' }), 1);
});

test('a tool result is searchable', () => {
  const withResult: TimelineItem[] = [
    {
      id: 'tool-2',
      position: 1,
      kind: 'tool',
      content: '',
      timestamp: '2024-01-01T10:01:00.000Z',
      toolResult: { content: 'migration applied successfully', isError: false },
    },
  ];

  assert.equal(findSearchTargetIndex(withResult, { snippet: 'migration applied successfully' }), 0);
});

test('an unparsable timestamp does not crash the nearest search', () => {
  const withBadTimestamp: TimelineItem[] = [
    item('first', 'not-a-date'),
    item('second', '2024-01-01T10:00:00.000Z'),
  ];

  assert.equal(findSearchTargetIndex(withBadTimestamp, { timestamp: '2024-01-01T10:00:00.000Z' }), 1);
});

test('only the leading part of an over-long snippet has to match', () => {
  const head = 'a'.repeat(80);
  const items: TimelineItem[] = [item(`${head}TAIL-IN-TRANSCRIPT`, '2024-01-01T10:00:00.000Z')];

  assert.equal(findSearchTargetIndex(items, { snippet: `${head}DIFFERENT-TAIL` }), 0);
});
