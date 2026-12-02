import assert from 'node:assert/strict';

import { test } from 'vitest';

import type { NormalizedMessage } from '@/shared/types';
import {
  matchPersistedAntigravityRows,
  matchPersistedUserEchoes,
} from '@/modules/chat/utils/sessionMessageReconciliation';

// Assert the visible remainder as well as the store's matching contract.
function removeOptimisticUserEchoes(server: NormalizedMessage[], live: NormalizedMessage[]) {
  const matches = matchPersistedUserEchoes(server, live);
  return live.filter(message => !matches.has(message));
}

const createUserMessage = (
  id: string,
  timestamp: string,
  overrides: Partial<NormalizedMessage> = {},
): NormalizedMessage => ({
  id,
  sessionId: 'session-1',
  timestamp,
  provider: 'claude',
  kind: 'text',
  role: 'user',
  content: '',
  ...overrides,
});

test('replaces an optimistic image-only turn with its persisted Claude copy', () => {
  const local = createUserMessage('local_image', '2026-07-28T20:30:21.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/upload.png', name: 'image.png' }],
  });
  const persisted = createUserMessage('claude_image', '2026-07-28T20:30:26.000Z', {
    images: [{ data: 'data:image/png;base64,AAAA' }],
  });

  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), []);
});

test('does not collapse an attachment-only turn into a server row without attachments', () => {
  const local = createUserMessage('local_image', '2026-07-28T20:30:21.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/upload.png' }],
  });
  const persisted = createUserMessage('claude_empty', '2026-07-28T20:30:22.000Z');

  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), [local]);
});

test('matches optimistic attachment turns to persisted turns one-to-one', () => {
  const firstLocal = createUserMessage('local_first', '2026-07-28T20:30:21.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/first.png' }],
  });
  const secondLocal = createUserMessage('local_second', '2026-07-28T20:30:25.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/second.png' }],
  });
  const firstPersisted = createUserMessage('claude_first', '2026-07-28T20:30:22.000Z', {
    images: [{ data: 'data:image/png;base64,AAAA' }],
  });

  const remainingRealtime = removeOptimisticUserEchoes(
    [firstPersisted],
    [firstLocal, secondLocal],
  );

  assert.deepEqual(remainingRealtime.map((message) => message.id), ['local_second']);
});

test('keeps the existing optimistic text reconciliation behavior', () => {
  const local = createUserMessage('local_text', '2026-07-28T20:30:21.000Z', {
    content: 'hello',
  });
  const persisted = createUserMessage('claude_text', '2026-07-28T20:30:26.000Z', {
    content: 'hello',
  });

  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), []);
});

test('a replacement echo survives a kept turn that repeats its text', () => {
  // The exact shape a rewind that branches produces: the turn that survived
  // the cut is re-stamped to the moment of the copy, one second before the
  // replacement was typed, and happens to say the same thing the user just
  // corrected their message to.
  const userRow = (id: string, content: string, timestamp: string) => ({
    id,
    kind: 'text',
    role: 'user',
    provider: 'codex',
    sessionId: 's1',
    content,
    timestamp,
  }) as NormalizedMessage;

  const kept = [userRow('kept', 'continue', '2026-01-01T00:00:21.000Z')];
  const echo = {
    ...userRow('local_1', 'continue', '2026-01-01T00:00:20.000Z'),
    replacesAnchorId: 'turn-b',
    replacesAfterRowCount: kept.length,
  } as NormalizedMessage;

  assert.deepEqual(removeOptimisticUserEchoes(kept, [echo]), [echo]);

  // Once the provider has written the replacement, it is a row the cut did not
  // keep, so it retires the echo.
  const persisted = [...kept, userRow('persisted', 'continue', '2026-01-01T00:00:25.000Z')];
  assert.deepEqual(removeOptimisticUserEchoes(persisted, [echo]), []);
});

test('retires live Antigravity thinking, tool calls, tool results, and replies once persisted step rows arrive while keeping newer live turns', () => {
  const server: NormalizedMessage[] = [
    {
      id: 'antigravity:s1:step:1:thinking',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:01.000Z',
      provider: 'antigravity',
      kind: 'thinking',
      content: 'Inspecting GEMINI.md rules first.',
    },
    {
      id: 'antigravity:s1:step:1:text',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:01.000Z',
      provider: 'antigravity',
      kind: 'text',
      role: 'assistant',
      content: 'Writing the English version now.',
    },
    {
      id: 'antigravity:s1:step:1:tool:0',
      messageKey: 'antigravity:s1:step:1:tool:0',
      toolId: 'antigravity:s1:step:1:tool:0',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:01.000Z',
      provider: 'antigravity',
      kind: 'tool_use',
      toolName: 'Write',
      toolInput: { file_path: '/home/user/.gemini/GEMINI.md', content: '# Rules' },
    },
    {
      id: 'antigravity:s1:step:1:tool:0:result',
      toolId: 'antigravity:s1:step:1:tool:0',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:02.000Z',
      provider: 'antigravity',
      kind: 'tool_result',
      content: 'Wrote file',
    },
    {
      id: 'antigravity:s1:step:3:text',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:04.000Z',
      provider: 'antigravity',
      kind: 'text',
      role: 'assistant',
      content: 'Updated GEMINI.md.',
    },
  ];

  const liveTurn1AndTurn2: NormalizedMessage[] = [
    {
      id: 'antigravity:live:turn1:thought:0',
      messageKey: 'antigravity:live:turn1:thought:0',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:01.100Z',
      provider: 'antigravity',
      kind: 'thinking',
      content: 'Inspecting GEMINI.md rules first.',
    },
    {
      id: 'antigravity:live:turn1:text:0',
      messageKey: 'antigravity:live:turn1:text:0',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:01.200Z',
      provider: 'antigravity',
      kind: 'text',
      role: 'assistant',
      content: 'Writing the English version now.',
    },
    {
      id: 'call_write_1',
      messageKey: 'call_write_1',
      toolId: 'call_write_1',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:01.300Z',
      provider: 'antigravity',
      kind: 'tool_use',
      toolName: 'Write',
      toolInput: { file_path: '/home/user/.gemini/GEMINI.md', content: '# Rules' },
    },
    {
      id: 'call_write_1:result',
      toolId: 'call_write_1',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:02.100Z',
      provider: 'antigravity',
      kind: 'tool_result',
      content: 'Wrote file',
    },
    {
      id: 'antigravity:live:turn1:text:1',
      messageKey: 'antigravity:live:turn1:text:1',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:04.100Z',
      provider: 'antigravity',
      kind: 'text',
      role: 'assistant',
      content: 'Updated GEMINI.md.',
    },
    {
      id: 'antigravity:live:turn2:text:0',
      messageKey: 'antigravity:live:turn2:text:0',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:10.000Z',
      provider: 'antigravity',
      kind: 'stream_delta',
      role: 'assistant',
      content: 'Starting turn 2...',
    },
  ];

  const matches = matchPersistedAntigravityRows(server, liveTurn1AndTurn2);
  const remaining = liveTurn1AndTurn2.filter((row) => !matches.has(row));
  assert.deepEqual(remaining.map((row) => row.id), ['antigravity:live:turn2:text:0']);
});

test('retires superseded live Antigravity TodoWrite snapshots onto the surviving persisted checklist row', () => {
  const server: NormalizedMessage[] = [
    {
      id: 'antigravity:s1:step:2:tool:0',
      messageKey: 'antigravity:s1:step:2:tool:0',
      toolId: 'antigravity:s1:step:2:tool:0',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:05.000Z',
      provider: 'antigravity',
      kind: 'tool_use',
      toolName: 'TodoWrite',
      toolInput: {
        todos: [
          { content: 'Design pointer table', status: 'completed' },
          { content: 'Render sprite preview', status: 'in_progress' },
        ],
      },
    },
  ];

  const live: NormalizedMessage[] = [
    {
      id: 'call_todo_1',
      messageKey: 'call_todo_1',
      toolId: 'call_todo_1',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:02.000Z',
      provider: 'antigravity',
      kind: 'tool_use',
      toolName: 'TodoWrite',
      toolInput: {
        todos: [
          { content: 'Design pointer table', status: 'in_progress' },
          { content: 'Render sprite preview', status: 'pending' },
        ],
      },
    },
    {
      id: 'call_todo_1:result',
      toolId: 'call_todo_1',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:02.100Z',
      provider: 'antigravity',
      kind: 'tool_result',
      content: '',
    },
    {
      id: 'call_todo_2',
      messageKey: 'call_todo_2',
      toolId: 'call_todo_2',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:05.100Z',
      provider: 'antigravity',
      kind: 'tool_use',
      toolName: 'TodoWrite',
      toolInput: {
        todos: [
          { content: 'Design pointer table', status: 'completed' },
          { content: 'Render sprite preview', status: 'in_progress' },
        ],
      },
    },
    {
      id: 'call_todo_2:result',
      toolId: 'call_todo_2',
      sessionId: 's1',
      timestamp: '2026-12-01T08:00:05.200Z',
      provider: 'antigravity',
      kind: 'tool_result',
      content: '',
    },
  ];

  const matches = matchPersistedAntigravityRows(server, live);
  assert.deepEqual(
    live.filter((row) => !matches.has(row)),
    [],
  );
});
