import assert from 'node:assert/strict';

import { test } from 'vitest';

import { groupConsecutiveTools, isToolGroupItem } from '@/modules/chat/utils/toolGrouping';
import type { ChatMessage } from '@/shared/types';

/**
 * The collapsed group's summary line is built here rather than in
 * ToolGroupContainer because producing it JSON.parses tool inputs, which can be
 * whole file contents. The component's useMemo could never cache it — grouping
 * allocates a fresh messages array on every pass — so it ran on every render of
 * the transcript, including ten times a second while streaming.
 */

const toolMessage = (toolName: string, toolInput: unknown, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  type: 'tool',
  content: '',
  timestamp: '2024-01-01T00:00:00.000Z',
  isToolUse: true,
  toolName,
  toolInput: typeof toolInput === 'string' ? toolInput : JSON.stringify(toolInput),
  ...extra,
});

const textMessage = (content: string): ChatMessage => ({
  type: 'assistant',
  content,
  timestamp: '2024-01-01T00:00:00.000Z',
});

const thinkingMessage = (content = 'deliberating'): ChatMessage => ({
  type: 'assistant',
  content,
  timestamp: '2024-01-01T00:00:00.000Z',
  isThinking: true,
});

test('a run of same-tool calls is grouped and carries a precomputed preview', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    toolMessage('Read', { file_path: '/b.ts' }),
  ]);

  assert.equal(items.length, 1);
  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.preview, '/a.ts, /b.ts');
  assert.deepEqual(group.toolNames, ['Read']);
  assert.equal(group.toolCount, 2);
});

test('a group of more than two calls reports the remainder', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    toolMessage('Read', { file_path: '/b.ts' }),
    toolMessage('Read', { file_path: '/c.ts' }),
    toolMessage('Read', { file_path: '/d.ts' }),
  ]);

  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.preview, '/a.ts, /b.ts, +2 more');
});

test('a single tool call is not grouped', () => {
  const items = groupConsecutiveTools([toolMessage('Read', { file_path: '/a.ts' })]);

  assert.equal(items.length, 1);
  assert.equal(isToolGroupItem(items[0]), false);
});

test('alternating exploration and command tools fold into one mixed group', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/src/a.ts' }),
    toolMessage('Bash', { command: 'git grep -n "foo" src/' }),
    toolMessage('Read', { file_path: '/src/b.ts' }),
    toolMessage('Grep', { pattern: 'bar' }),
  ]);

  assert.equal(items.length, 1);
  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.deepEqual(group.toolNames, ['Read', 'Bash', 'Grep']);
  assert.equal(group.toolCount, 4);
  assert.equal(group.preview, '/src/a.ts, git grep -n "foo" src/, +2 more');
});

test('consecutive file modification tools fold into their own edit group while staying separate from exploration runs', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    toolMessage('Bash', { command: 'git grep -n "x" src/' }),
    toolMessage('Edit', { file_path: '/a.ts', old_string: '1', new_string: '2' }),
    toolMessage('Write', { file_path: '/b.ts', content: 'export const b = 1;' }),
    toolMessage('Write', { file_path: '/c.ts', content: 'export const c = 2;' }),
    toolMessage('Read', { file_path: '/d.ts' }),
    toolMessage('Glob', { pattern: '**/*.ts' }),
  ]);

  assert.equal(items.length, 3);
  const [exploreFirst, editGroup, exploreSecond] = items;
  assert.ok(isToolGroupItem(exploreFirst));
  assert.deepEqual(exploreFirst.toolNames, ['Read', 'Bash']);
  assert.ok(isToolGroupItem(editGroup));
  assert.deepEqual(editGroup.toolNames, ['Edit', 'Write']);
  assert.equal(editGroup.toolCount, 3);
  assert.equal(editGroup.preview, 'a.ts, b.ts, +1 more');
  assert.ok(isToolGroupItem(exploreSecond));
  assert.deepEqual(exploreSecond.toolNames, ['Read', 'Glob']);
});

test('a single file modification between exploration runs stays standalone', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    toolMessage('Read', { file_path: '/b.ts' }),
    toolMessage('Edit', { file_path: '/a.ts', old_string: '1', new_string: '2' }),
    toolMessage('Bash', { command: 'npm test' }),
    toolMessage('Bash', { command: 'npm run build' }),
  ]);

  assert.equal(items.length, 3);
  assert.ok(isToolGroupItem(items[0]));
  assert.equal(isToolGroupItem(items[1]), false);
  assert.equal((items[1] as ChatMessage).toolName, 'Edit');
  assert.ok(isToolGroupItem(items[2]));
});

test('visible reasoning between an exploration group and a file-edit group folds into the file-edit group it precedes', () => {
  const r1 = toolMessage('Read', { file_path: '/a.ts' });
  const r2 = toolMessage('Read', { file_path: '/b.ts' });
  const thought = thinkingMessage('apply edits to both files');
  const w1 = toolMessage('Write', { file_path: '/a.ts', content: 'a' });
  const w2 = toolMessage('Write', { file_path: '/b.ts', content: 'b' });

  const items = groupConsecutiveTools([r1, r2, thought, w1, w2], true);

  assert.equal(items.length, 2);
  const [readGroup, writeGroup] = items;
  assert.ok(isToolGroupItem(readGroup) && isToolGroupItem(writeGroup));
  assert.deepEqual(readGroup.messages, [r1, r2]);
  assert.equal(readGroup.thinkingCount, 0);
  assert.deepEqual(writeGroup.messages, [thought, w1, w2]);
  assert.equal(writeGroup.toolCount, 2);
  assert.equal(writeGroup.thinkingCount, 1);
});

test('a Bash command carrying file diffs stays standalone like an Edit', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    toolMessage('Bash', { command: 'sed -i s/a/b/ /a.ts' }, {
      toolResult: {
        content: '',
        isError: false,
        toolUseResult: {
          bashEditDiff: {
            files: [{ filePath: '/a.ts', hunks: [], created: false, deleted: false }],
          },
        },
      },
    }),
  ]);

  assert.equal(items.length, 2);
  assert.equal(items.every((item) => !isToolGroupItem(item)), true);
});

test('interactive questions, plans, checklists, and backgrounded commands never fold into groups', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    toolMessage('TodoWrite', { todos: [{ content: 'Step 1', status: 'in_progress' }] }),
    toolMessage('AskUserQuestion', { questions: [{ question: 'Proceed?' }] }),
    toolMessage('ExitPlanMode', { plan: '# Plan' }),
    toolMessage('Bash', { command: 'npm run dev' }, {
      toolResult: {
        content: 'running',
        isError: false,
        toolUseResult: { backgroundTaskId: 'bg-1' },
      },
    }),
    toolMessage('Read', { file_path: '/b.ts' }),
  ]);

  assert.equal(items.length, 6);
  assert.equal(items.filter(isToolGroupItem).length, 0);
});

test('a text turn splits a run', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    textMessage('some prose'),
    toolMessage('Read', { file_path: '/b.ts' }),
  ]);

  assert.equal(items.length, 3);
  assert.equal(items.filter(isToolGroupItem).length, 0);
});

test('an unparsable tool input does not throw while grouping', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', '{not json'),
    toolMessage('Read', '{also not json'),
  ]);

  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.preview, '+2 more');
});

test('a tool with no config is previewed by what it operated on', () => {
  const items = groupConsecutiveTools([
    toolMessage('SomeUnknownTool', { command: 'npm test' }),
    toolMessage('SomeUnknownTool', { file_path: '/repo/a.ts' }),
  ]);

  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.preview, 'npm test, /repo/a.ts');
});

test('the group carries the run\u2019s first timestamp, which is what the search jump matches on', () => {
  const items = groupConsecutiveTools([
    { ...toolMessage('Read', { file_path: '/a.ts' }), timestamp: '2024-01-01T10:00:00.000Z' },
    { ...toolMessage('Read', { file_path: '/b.ts' }), timestamp: '2024-01-01T10:00:05.000Z' },
  ]);

  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.timestamp, '2024-01-01T10:00:00.000Z');
});

test('a call the line cannot name is counted in the remainder', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    toolMessage('Read', {}),
  ]);

  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.preview, '/a.ts, +1 more');
});

test('the named calls plus the remainder always add up to the group size', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', {}),
    toolMessage('Read', { file_path: '/b.ts' }),
    toolMessage('Read', { file_path: '/c.ts' }),
  ]);

  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.preview, '/b.ts, +2 more');
});

test('a group that can name nothing still accounts for every call', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', {}),
    toolMessage('Read', {}),
    toolMessage('Read', {}),
    toolMessage('Read', {}),
    toolMessage('Read', {}),
  ]);

  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.preview, '+5 more');
});

test('hidden reasoning between two tool calls is skipped without splitting the run', () => {
  const items = groupConsecutiveTools([
    toolMessage('Read', { file_path: '/a.ts' }),
    thinkingMessage(),
    toolMessage('Read', { file_path: '/b.ts' }),
  ], false);

  assert.equal(items.length, 1);
  const [group] = items;
  assert.ok(isToolGroupItem(group));
  assert.equal(group.messages.length, 2);
  assert.equal(group.toolCount, 2);
  assert.equal(group.thinkingCount, 0);
});

test('visible reasoning leading into exploration tools folds into the same group in chronological order while trailing reasoning before prose stays outside', () => {
  const t1 = thinkingMessage('plan first read');
  const r1 = toolMessage('Read', { file_path: '/a.ts' });
  const t2 = thinkingMessage('plan grep');
  const b1 = toolMessage('Bash', { command: 'git grep foo' });
  const tFinal = thinkingMessage('synthesize answer');
  const finalReply = textMessage('Here is the answer.');

  const items = groupConsecutiveTools([t1, r1, t2, b1, tFinal, finalReply], true);

  assert.equal(items.length, 3);
  const [group, trailingThought, reply] = items;
  assert.ok(isToolGroupItem(group));
  assert.deepEqual(group.messages, [t1, r1, t2, b1]);
  assert.equal(group.toolCount, 2);
  assert.equal(group.thinkingCount, 2);
  assert.equal(group.preview, '/a.ts, git grep foo');
  assert.equal(trailingThought, tFinal);
  assert.equal(reply, finalReply);
});

test('visible reasoning before a single tool call stays ungrouped', () => {
  const t1 = thinkingMessage('plan single read');
  const r1 = toolMessage('Read', { file_path: '/a.ts' });
  const reply = textMessage('Done');

  const items = groupConsecutiveTools([t1, r1, reply], true);

  assert.deepEqual(items, [t1, r1, reply]);
});

test('a subagent container is never absorbed into a group', () => {
  const items = groupConsecutiveTools([
    toolMessage('Task', { prompt: 'a' }),
    { ...toolMessage('Task', { prompt: 'b' }), isSubagentContainer: true },
  ]);

  assert.equal(items.length, 2);
  assert.equal(items.filter(isToolGroupItem).length, 0);
});

test('consecutive workflow launches keep their own cards instead of folding into a run', () => {
  const items = groupConsecutiveTools([
    toolMessage('Workflow', { script: "export const meta = { name: 'a' }" }),
    toolMessage('Workflow', { script: "export const meta = { name: 'b' }" }),
  ]);

  assert.equal(items.length, 2);
  assert.ok(items.every((item) => !isToolGroupItem(item)));
});

/**
 * Grouping re-runs on every 100ms stream tick over a fresh array. The group
 * objects it hands back are props of the memoized ToolGroupContainer, so a run
 * whose rows did not change has to come back as the very same object — or
 * every collapsed group in the transcript re-renders ten times a second.
 */
test('an unchanged run comes back as the same group object', () => {
  const first = toolMessage('Read', { file_path: '/a.ts' });
  const second = toolMessage('Bash', { command: 'git grep -n "x" src/' });
  const tail = textMessage('done');

  const [groupA] = groupConsecutiveTools([first, second, tail]);
  // A later tick: same rows, new array, plus a row appended after the run.
  const [groupB] = groupConsecutiveTools([first, second, tail, textMessage('more')]);

  assert.ok(isToolGroupItem(groupA) && isToolGroupItem(groupB));
  assert.equal(groupB, groupA, 'the group object must survive a stream tick');
  assert.equal(groupB.messages, groupA.messages, 'and so must its messages array');
});

test('a run that grew, changed rows, or changed showThinking is rebuilt', () => {
  const first = toolMessage('Read', { file_path: '/a.ts' });
  const second = toolMessage('Read', { file_path: '/b.ts' });

  const [initial] = groupConsecutiveTools([first, second]);
  assert.ok(isToolGroupItem(initial));

  const [grown] = groupConsecutiveTools([first, second, toolMessage('Read', { file_path: '/c.ts' })]);
  assert.ok(isToolGroupItem(grown));
  assert.notEqual(grown, initial);
  assert.equal(grown.preview, '/a.ts, /b.ts, +1 more');

  // A tool result arriving re-projects the row into a new object.
  const [replaced] = groupConsecutiveTools([first, { ...second, toolResult: { content: 'ok' } }]);
  assert.ok(isToolGroupItem(replaced));
  assert.notEqual(replaced, initial);

  // Toggling showThinking changes whether interleaved reasoning rows belong in the group.
  const thought = thinkingMessage();
  const [shown] = groupConsecutiveTools([first, thought, second], true);
  const [rehidden] = groupConsecutiveTools([first, thought, second], false);
  assert.ok(isToolGroupItem(shown) && isToolGroupItem(rehidden));
  assert.notEqual(rehidden, shown);
  assert.equal(shown.messages.length, 3);
  assert.equal(rehidden.messages.length, 2);
});
