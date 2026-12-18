import assert from 'node:assert/strict';

import { describe, test } from 'vitest';

import { deriveTimelineRows, isTimelineToolGroupRow } from '@/modules/chat/utils/timelineRows';
import type { TimelineItem } from '@/shared/types';

let pos = 1;
const tool = (toolName: string, toolInput: Record<string, unknown>, extra: Partial<TimelineItem> = {}): TimelineItem => ({
  id: `tool-${pos}`,
  position: pos++,
  kind: 'tool',
  toolName,
  toolInput,
  timestamp: '2026-12-01T10:00:00.000Z',
  ...extra,
});

const thinking = (content: string): TimelineItem => ({
  id: `think-${pos}`,
  position: pos++,
  kind: 'thinking',
  content,
  timestamp: '2026-12-01T10:00:00.000Z',
});

describe('deriveTimelineRows', () => {
  test('collapses consecutive exploration tools and interleaved thinking into one group', () => {
    const rows = deriveTimelineRows([
      tool('Read', { file_path: '/repo/a.ts' }),
      thinking('checking references'),
      tool('Bash', { command: 'git grep foo' }),
    ], true);

    assert.equal(rows.length, 1);
    assert.ok(isTimelineToolGroupRow(rows[0]));
    assert.deepEqual(rows[0].toolNames, ['Read', 'Bash']);
    assert.equal(rows[0].toolCount, 2);
    assert.equal(rows[0].thinkingCount, 1);
    assert.equal(rows[0].items.length, 3);
    assert.ok(rows[0].preview.includes('/repo/a.ts'));
  });

  test('hides thinking rows completely when showThinking is false', () => {
    const rows = deriveTimelineRows([
      thinking('hidden thought'),
      tool('Read', { file_path: '/repo/a.ts' }),
      tool('Grep', { pattern: 'hello' }),
    ], false);

    assert.equal(rows.length, 1);
    assert.ok(isTimelineToolGroupRow(rows[0]));
    assert.equal(rows[0].thinkingCount, 0);
    assert.equal(rows[0].items.length, 2);
  });

  test('keeps separate groups for explore vs edit families and leaves standalone tools ungrouped', () => {
    const rows = deriveTimelineRows([
      tool('Read', { file_path: '/repo/a.ts' }),
      tool('Read', { file_path: '/repo/b.ts' }),
      tool('Edit', { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' }),
      tool('Write', { file_path: '/repo/c.ts', content: 'hi' }),
      tool('Agent', { description: 'subtask' }, { subagent: { id: 'a1', description: 'subtask', status: 'completed' } }),
    ], false);

    assert.equal(rows.length, 3);
    assert.ok(isTimelineToolGroupRow(rows[0]));
    assert.deepEqual(rows[0].toolNames, ['Read']);
    assert.ok(isTimelineToolGroupRow(rows[1]));
    assert.deepEqual(rows[1].toolNames, ['Edit', 'Write']);
    assert.equal(isTimelineToolGroupRow(rows[2]), false);
    assert.equal(rows[2].kind, 'tool');
  });

  test('never groups a backgrounded Bash task into an explore group', () => {
    const rows = deriveTimelineRows([
      tool('Bash', { command: 'ls' }),
      tool('Bash', { command: 'npm test', run_in_background: true }, {
        taskStatus: { status: 'running', taskId: 'bg-1' },
      }),
    ], false);

    assert.equal(rows.length, 2);
    assert.equal(isTimelineToolGroupRow(rows[0]), false);
    assert.equal(isTimelineToolGroupRow(rows[1]), false);
  });

  test('never groups live Agent or Task subagent launches even before disk subagent metadata exists', () => {
    const rows = deriveTimelineRows([
      tool('Read', { file_path: '/repo/a.ts' }),
      tool('Agent', { prompt: 'Inspect backend' }),
      tool('Task', { prompt: 'Run checks' }),
    ], false);

    assert.equal(rows.length, 3);
    assert.equal(rows.some(isTimelineToolGroupRow), false);
  });
});
