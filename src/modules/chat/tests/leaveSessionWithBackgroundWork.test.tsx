import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession, SessionActivityMap } from '@/shared/types';

/**
 * Clearing the selection (new chat, project switch) resets the pane — unless
 * the viewed session is mid-response, when the selection is only lagging the
 * router and the view must survive. A session whose turn has ended with
 * background work still running is not mid-response: it is a real session
 * the user is leaving, and the pane must follow.
 */

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }),
    },
  },
}));

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
};
const session: ProjectSession = { id: 'session-a', summary: 'A', lastActivity: '2026-01-01T00:00:00.000Z', messageCount: 1 } as ProjectSession;

const store = {
  fetchLatest: vi.fn(async () => ({ loaded: true, status: 'idle' as const, total: 0, hasMore: false, orderedItems: [] })),
  fetchOlder: vi.fn(),
  addLocalItem: vi.fn(),
  finalizeStreaming: vi.fn(),
  getItems: vi.fn(() => []),
  getSlotSnapshot: vi.fn(() => ({ loaded: true, status: 'idle' as const, total: 0, hasMore: false, orderedItems: [], seq: 0, revision: 1 })),
  setActiveSession: vi.fn(),
  subscribe: vi.fn(() => () => {}),
  getVersion: vi.fn(() => 0),
};

async function renderWith(processingSessions: SessionActivityMap) {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
  const hook = renderHook(
    ({ selectedSession }: { selectedSession: ProjectSession | null }) =>
      useChatSessionState({
        isActive: true,
        selectedProject: project,
        selectedSession,
        ws: null,
        sendMessage: vi.fn(),
        statusCheckSentAtRef: { current: new Map() },
        timelineStore: store as never,
        processingSessions,
      }),
    { initialProps: { selectedSession: session as ProjectSession | null } },
  );
  assert.equal(hook.result.current.currentSessionId, 'session-a');
  store.finalizeStreaming.mockClear();
  await act(async () => {
    hook.rerender({ selectedSession: null });
  });
  return { hook };
}

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

test('leaving a session whose turn has ended, with its background work running, resets the pane', async () => {
  const { hook } = await renderWith(new Map([
    ['session-a', { statusText: null, canInterrupt: false, startedAt: 1, background: true, tasks: [] }],
  ]));

  assert.equal(hook.result.current.currentSessionId, null);
  assert.equal(store.finalizeStreaming.mock.calls.length, 0, 'leaving the view must not finalize its background stream');
});

test('a session mid-response keeps its view while the selection catches up', async () => {
  const { hook } = await renderWith(new Map([
    ['session-a', { statusText: null, canInterrupt: true, startedAt: 1 }],
  ]));

  assert.equal(hook.result.current.currentSessionId, 'session-a');
  assert.equal(store.finalizeStreaming.mock.calls.length, 0);
});
