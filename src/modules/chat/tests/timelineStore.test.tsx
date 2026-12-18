import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { useTimelineStore } from '@/modules/chat/hooks/useTimelineStore';
import { api } from '@/shared/api';
import type { TimelineItem, TimelineSnapshot } from '@/shared/types';

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionTimeline: vi.fn(),
    },
  },
}));

const item = (id: string, position: number, overrides: Partial<TimelineItem> = {}): TimelineItem => ({
  id,
  position,
  kind: 'assistant',
  content: `content-${id}`,
  timestamp: '2026-12-01T10:00:00.000Z',
  ...overrides,
});

const snapshotResponse = (snapshot: TimelineSnapshot): Response =>
  ({
    ok: true,
    status: 200,
    json: async () => ({ success: true, data: snapshot }),
  }) as unknown as Response;

beforeEach(() => {
  vi.mocked(api.providers.sessionTimeline).mockReset();
});

describe('useTimelineStore', () => {
  test('loads initial snapshot, pages older items with stable before cursor, and merges in position order', async () => {
    vi.mocked(api.providers.sessionTimeline)
      .mockResolvedValueOnce(snapshotResponse({
        sessionId: 's1',
        revision: 1,
        seq: 10,
        items: [item('i3', 30), item('i4', 40)],
        hasMore: true,
        oldestPosition: 30,
        total: 4,
        tokenUsage: { used: 1000, total: 200000 },
      }))
      .mockResolvedValueOnce(snapshotResponse({
        sessionId: 's1',
        revision: 1,
        seq: 10,
        items: [item('i1', 10), item('i2', 20)],
        hasMore: false,
        oldestPosition: 10,
        total: 4,
      }));

    const { result } = renderHook(() => useTimelineStore());
    await act(async () => {
      await result.current.fetchLatest('s1');
    });

    assert.deepEqual(result.current.getItems('s1').map((entry) => entry.id), ['i3', 'i4']);
    assert.deepEqual(result.current.getSlotSnapshot('s1')?.tokenUsage, { used: 1000, total: 200000 });

    await act(async () => {
      const older = await result.current.fetchOlder('s1');
      assert.equal(older.prependedCount, 2);
    });

    expect(vi.mocked(api.providers.sessionTimeline).mock.calls[1]?.slice(0, 2)).toEqual(['s1', { before: 30 }]);
    assert.deepEqual(result.current.getItems('s1').map((entry) => entry.id), ['i1', 'i2', 'i3', 'i4']);
    assert.equal(result.current.getSlotSnapshot('s1')?.hasMore, false);
  });

  test('reloads latest cleanly when revision changes during fetchOlder', async () => {
    vi.mocked(api.providers.sessionTimeline)
      .mockResolvedValueOnce(snapshotResponse({
        sessionId: 's1',
        revision: 1,
        seq: 5,
        items: [item('i2', 20)],
        hasMore: true,
        oldestPosition: 20,
        total: 2,
      }))
      .mockResolvedValueOnce(snapshotResponse({
        sessionId: 's1',
        revision: 2,
        seq: 8,
        items: [item('stale', 10)],
        hasMore: false,
        oldestPosition: 10,
        total: 1,
      }))
      .mockResolvedValueOnce(snapshotResponse({
        sessionId: 's1',
        revision: 2,
        seq: 8,
        items: [item('fresh', 10)],
        hasMore: false,
        oldestPosition: 10,
        total: 1,
      }));

    const { result } = renderHook(() => useTimelineStore());
    await act(async () => { await result.current.fetchLatest('s1'); });
    await act(async () => { await result.current.fetchOlder('s1'); });

    assert.deepEqual(result.current.getItems('s1').map((entry) => entry.id), ['fresh']);
    assert.equal(result.current.getSlotSnapshot('s1')?.revision, 2);
  });

  test('merges optimistic user item in place when server upsert arrives with matching clientMessageId', () => {
    const { result } = renderHook(() => useTimelineStore());

    act(() => {
      result.current.addLocalItem('s1', {
        id: 'user:abc',
        kind: 'user',
        content: 'hello',
        timestamp: '2026-12-01T10:00:00.000Z',
      });
    });
    assert.equal(result.current.getItems('s1').length, 1);

    act(() => {
      result.current.applyUpsert('s1', item('user:abc', 10, { kind: 'user', content: 'hello', editAnchorId: 'anchor-1' }), 1, 1);
    });
    const items = result.current.getItems('s1');
    assert.equal(items.length, 1);
    assert.equal(items[0]?.editAnchorId, 'anchor-1');
    assert.equal(items[0]?.position, 10);
  });

  test('appends streaming deltas and clears isStreaming on finalizeStreaming', () => {
    const { result } = renderHook(() => useTimelineStore());

    act(() => {
      result.current.applyDelta('s1', {
        itemId: 'a1',
        position: 20,
        delta: 'Hello ',
        timestamp: '2026-12-01T10:00:01.000Z',
        model: 'claude-opus-5',
        seq: 2,
        revision: 1,
      });
      result.current.applyDelta('s1', {
        itemId: 'a1',
        position: 20,
        delta: 'world',
        timestamp: '2026-12-01T10:00:02.000Z',
        seq: 3,
        revision: 1,
      });
    });

    const streaming = result.current.getItems('s1')[0];
    assert.equal(streaming?.content, 'Hello world');
    assert.equal(streaming?.isStreaming, true);
    assert.equal(streaming?.model, 'claude-opus-5');

    act(() => {
      result.current.finalizeStreaming('s1');
    });
    assert.equal(Boolean(result.current.getItems('s1')[0]?.isStreaming), false);
  });

  test('applyReset replaces items on newer revision and ignores stale revisions', () => {
    const { result } = renderHook(() => useTimelineStore());

    act(() => {
      result.current.applyReset('s1', {
        sessionId: 's1',
        revision: 2,
        seq: 12,
        items: [item('v2', 10)],
        hasMore: false,
        oldestPosition: 10,
        total: 1,
      });
      result.current.applyReset('s1', {
        sessionId: 's1',
        revision: 1,
        seq: 5,
        items: [item('v1', 10)],
        hasMore: false,
        oldestPosition: 10,
        total: 1,
      });
    });

    assert.deepEqual(result.current.getItems('s1').map((entry) => entry.id), ['v2']);
    assert.equal(result.current.getSlotSnapshot('s1')?.revision, 2);
  });

  test('addLocalItem does not overwrite an already-confirmed server item or push it out of order', () => {
    const { result } = renderHook(() => useTimelineStore());

    act(() => {
      result.current.applyUpsert('s1', item('user:1', 10, { kind: 'user', content: 'hello', editAnchorId: 'turn-1' }), 1, 1);
      result.current.applyUpsert('s1', item('asst:1', 20, { kind: 'assistant', content: 'hi' }), 2, 1);
      // Late optimistic echo arriving after server upsert + assistant reply must be ignored.
      result.current.addLocalItem('s1', { id: 'user:1', kind: 'user', content: 'hello', timestamp: '2026-12-01T10:00:00.000Z' });
    });

    assert.deepEqual(result.current.getItems('s1').map((entry) => entry.id), ['user:1', 'asst:1']);
    assert.equal(result.current.getItems('s1')[0]?.editAnchorId, 'turn-1');
  });

  test('ignores stale HTTP snapshot with older seq on the same revision', async () => {
    vi.mocked(api.providers.sessionTimeline).mockResolvedValueOnce(snapshotResponse({
      sessionId: 's1',
      revision: 1,
      seq: 2,
      items: [item('i1', 10)],
      hasMore: false,
      oldestPosition: 10,
      total: 1,
    }));

    const { result } = renderHook(() => useTimelineStore());
    act(() => {
      result.current.applyUpsert('s1', item('i1', 10), 2, 1);
      result.current.applyUpsert('s1', item('i2', 20), 5, 1);
    });

    await act(async () => {
      await result.current.fetchLatest('s1');
    });

    assert.deepEqual(result.current.getItems('s1').map((entry) => entry.id), ['i1', 'i2']);
    assert.equal(result.current.getSlotSnapshot('s1')?.seq, 5);
  });
});
