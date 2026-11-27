import { act, renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { NormalizedMessage } from '@/shared/types';

const mock = vi.hoisted(() => ({ messages: [] as NormalizedMessage[] }));
vi.mock('@/shared/api', () => ({ api: { providers: { sessionMessages: async () => ({ ok: true, json: async () => ({ data: { messages: mock.messages, total: mock.messages.length, hasMore: false } }) }) } } }));
const row = (id: string, kind: NormalizedMessage['kind'], content: string, extra: Partial<NormalizedMessage> = {}): NormalizedMessage => ({ id, messageKey: id, kind, content, sessionId: 's', provider: 'claude', timestamp: '2026-11-05T09:43:40.000Z', ...extra });

test('corrected native block keys preserve identical text in separate blocks of the same response', async () => {
  mock.messages = [row('q', 'text', 'Question', { role: 'user' }), row('claude-block:a:1', 'text', 'Again', { role: 'assistant' })];
  const view = renderHook(useSessionStore);
  await act(async () => { await view.result.current.fetchFromServer('s'); });
  act(() => view.result.current.appendRealtime('s', row('claude-block:a:3', 'text', 'Again', { role: 'assistant', seq: 9 })));
  expect(view.result.current.getMessages('s').filter(r => r.role === 'assistant')).toHaveLength(2);
});
