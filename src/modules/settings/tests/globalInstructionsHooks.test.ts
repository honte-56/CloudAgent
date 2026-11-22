import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GlobalInstructionsDocument, GlobalInstructionsProvider } from '@/shared/types';

const requests = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn() }));
vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/api')>();
  return { ...actual, api: { providers: { instructions: requests.read, saveInstructions: requests.save } } };
});

let useGlobalInstructions: typeof import('@/modules/settings/hooks/useGlobalInstructions').useGlobalInstructions;
let useInstructionsLeaveGuard: typeof import('@/modules/settings/hooks/useInstructionsLeaveGuard').useInstructionsLeaveGuard;
let getUnsavedInstructionsProvider: typeof import('@/modules/settings/hooks/useInstructionsLeaveGuard').getUnsavedInstructionsProvider;

const document = (provider: GlobalInstructionsProvider = 'claude', content = 'original\r\n', version: string | null = 'a'.repeat(64)): GlobalInstructionsDocument => ({
  path: `/temporary/${provider}/${provider === 'claude' ? 'CLAUDE.md' : 'AGENTS.md'}`,
  content, version, exists: version !== null,
});
const json = (data: GlobalInstructionsDocument) => new Response(JSON.stringify({ success: true, data }));
const failure = (code = 'FAILED', status = 500) => new Response(JSON.stringify({ success: false, error: { code, message: 'failed' } }), { status });
function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}
const ready = async (result: { current: { status: string } }) => waitFor(() => expect(result.current.status).toBe('ready'));

beforeEach(async () => {
  vi.resetModules();
  requests.read.mockReset().mockImplementation(async (provider: GlobalInstructionsProvider) => json(document(provider)));
  requests.save.mockReset().mockImplementation(async (provider: GlobalInstructionsProvider, input: { content: string }) => json(document(provider, input.content, 'b'.repeat(64))));
  ({ useGlobalInstructions } = await import('@/modules/settings/hooks/useGlobalInstructions'));
  ({ useInstructionsLeaveGuard, getUnsavedInstructionsProvider } = await import('@/modules/settings/hooks/useInstructionsLeaveGuard'));
});
afterEach(cleanup);

describe('global instruction drafts', () => {
  it('loads missing files, ignores CRLF normalization, and resets saved on another edit', async () => {
    requests.read.mockResolvedValueOnce(json(document('claude', '', null)));
    const { result } = renderHook(() => useGlobalInstructions('claude'));
    expect(result.current.path).toBe('');
    expect(result.current.status).toBe('loading');
    await ready(result);
    expect(result.current.exists).toBe(false);
    act(() => result.current.setContent('first\n'));
    expect(result.current.hasUnsavedChanges).toBe(true);
    await act(() => result.current.save());
    expect(requests.save).toHaveBeenCalledWith('claude', { content: 'first\n', expectedVersion: null });
    expect(result.current.saveState).toBe('saved');
    expect(result.current.hasUnsavedChanges).toBe(false);
    act(() => result.current.setContent('first\r\n'));
    expect(result.current.hasUnsavedChanges).toBe(false);
    expect(result.current.saveState).toBe('idle');
    act(() => result.current.setContent('other'));
    expect(result.current.hasUnsavedChanges).toBe(true);
  });

  it('accepts server-preserved BOM formatting when the submitted draft has no later edits', async () => {
    requests.read.mockResolvedValueOnce(json(document('claude', '\uFEFForiginal\r\n')));
    requests.save.mockResolvedValueOnce(json(document('claude', '\uFEFF', 'b'.repeat(64))));
    const { result } = renderHook(() => useGlobalInstructions('claude'));
    await ready(result);
    act(() => result.current.setContent(''));
    await act(() => result.current.save());
    expect(result.current.content).toBe('\uFEFF');
    expect(result.current.saveState).toBe('saved');
    expect(result.current.hasUnsavedChanges).toBe(false);
  });

  it('keeps the draft and original version through remounts and provider switches', async () => {
    const first = renderHook(({ provider }) => useGlobalInstructions(provider), { initialProps: { provider: 'claude' as GlobalInstructionsProvider } });
    await ready(first.result);
    act(() => first.result.current.setContent('my draft'));
    first.rerender({ provider: 'codex' });
    await ready(first.result);
    expect(first.result.current.content).toBe('original\r\n');
    act(() => first.result.current.setContent('codex draft'));
    first.unmount();
    requests.read.mockImplementation(async (provider: GlobalInstructionsProvider) => json(document(provider, 'changed on disk', 'c'.repeat(64))));
    requests.save.mockResolvedValueOnce(failure('INSTRUCTIONS_CHANGED', 409));
    const second = renderHook(() => useGlobalInstructions('claude'));
    expect(second.result.current.content).toBe('my draft');
    expect(second.result.current.hasUnsavedChanges).toBe(true);
    await act(() => second.result.current.save());
    expect(requests.save).toHaveBeenCalledWith('claude', { content: 'my draft', expectedVersion: 'a'.repeat(64) });
    expect(requests.read).toHaveBeenCalledTimes(2);
    expect(second.result.current.saveState).toBe('conflict');
    const codex = renderHook(() => useGlobalInstructions('codex'));
    expect(codex.result.current.content).toBe('codex draft');
  });

  it('refreshes clean editors on every mount, including a reverted draft, and saves against the latest version', async () => {
    const first = renderHook(() => useGlobalInstructions('claude'));
    await ready(first.result);
    act(() => { first.result.current.setContent('temporary edit'); first.result.current.setContent('original\n'); });
    expect(first.result.current.hasUnsavedChanges).toBe(false);
    first.unmount();
    requests.read.mockResolvedValueOnce(json(document('claude', 'external edit', 'c'.repeat(64))));
    const second = renderHook(() => useGlobalInstructions('claude'));
    await ready(second.result);
    expect(requests.read).toHaveBeenCalledTimes(2);
    expect(second.result.current.content).toBe('external edit');
    act(() => second.result.current.setContent('my next edit'));
    await act(() => second.result.current.save());
    expect(requests.save).toHaveBeenLastCalledWith('claude', { content: 'my next edit', expectedVersion: 'c'.repeat(64) });
  });

  it('refreshes after discarding a conflict draft instead of retaining its obsolete baseline', async () => {
    const guard = renderHook(() => useInstructionsLeaveGuard());
    const first = renderHook(() => useGlobalInstructions('codex'));
    await ready(first.result);
    act(() => first.result.current.setContent('my conflicting edit'));
    requests.save.mockResolvedValueOnce(failure('INSTRUCTIONS_CHANGED', 409));
    await act(() => first.result.current.save());
    expect(first.result.current.saveState).toBe('conflict');
    act(() => guard.result.current.requestLeave(first.unmount));
    act(() => guard.result.current.confirmLeave());
    requests.read.mockResolvedValueOnce(json(document('codex', 'external latest', 'd'.repeat(64))));
    const second = renderHook(() => useGlobalInstructions('codex'));
    await ready(second.result);
    expect(second.result.current.content).toBe('external latest');
    expect(second.result.current.hasUnsavedChanges).toBe(false);
    expect(second.result.current.saveState).toBe('idle');
    act(() => second.result.current.setContent('new draft'));
    await act(() => second.result.current.save());
    expect(requests.save).toHaveBeenLastCalledWith('codex', { content: 'new draft', expectedVersion: 'd'.repeat(64) });
  });

  it('does not refresh a clean editor while its save is still pending across a remount', async () => {
    const pending = deferred();
    requests.save.mockReturnValueOnce(pending.promise);
    const first = renderHook(() => useGlobalInstructions('claude'));
    await ready(first.result);
    let saving!: Promise<void>;
    act(() => { saving = first.result.current.save(); });
    expect(first.result.current.hasUnsavedChanges).toBe(false);
    first.unmount();
    const second = renderHook(() => useGlobalInstructions('claude'));
    expect(requests.read).toHaveBeenCalledTimes(1);
    expect(second.result.current.saveState).toBe('saving');
    await act(async () => { pending.resolve(json(document())); await saving; });
    expect(second.result.current.saveState).toBe('saved');
  });

  it('settles saves after unmount and keeps edits made while saving against the saved version', async () => {
    const pending = deferred();
    requests.save.mockReturnValueOnce(pending.promise);
    const first = renderHook(() => useGlobalInstructions('claude'));
    await ready(first.result);
    act(() => first.result.current.setContent('submitted'));
    let save!: Promise<void>;
    act(() => { save = first.result.current.save(); });
    expect(first.result.current.saveState).toBe('saving');
    act(() => first.result.current.setContent('original\n'));
    expect(first.result.current.hasUnsavedChanges).toBe(true);
    expect(getUnsavedInstructionsProvider()).toBe('claude');
    act(() => first.result.current.setContent('typed during save'));
    expect(first.result.current.hasUnsavedChanges).toBe(true);
    first.unmount();
    await act(async () => { pending.resolve(json(document('claude', 'submitted', 'b'.repeat(64)))); await save; });
    const second = renderHook(() => useGlobalInstructions('claude'));
    expect(second.result.current.content).toBe('typed during save');
    expect(second.result.current.hasUnsavedChanges).toBe(true);
    expect(second.result.current.saveState).toBe('idle');
    await act(() => second.result.current.save());
    expect(requests.save).toHaveBeenLastCalledWith('claude', { content: 'typed during save', expectedVersion: 'b'.repeat(64) });
    expect(second.result.current.hasUnsavedChanges).toBe(false);
    expect(second.result.current.saveState).toBe('saved');
  });

  it('keeps conflict visible while typing and only overwrites using a fresh disk version', async () => {
    const { result } = renderHook(() => useGlobalInstructions('claude'));
    await ready(result);
    act(() => result.current.setContent('mine'));
    requests.save.mockResolvedValueOnce(failure('INSTRUCTIONS_CHANGED', 409));
    await act(() => result.current.save());
    act(() => result.current.setContent('more typing'));
    expect(result.current.saveState).toBe('conflict');
    await act(() => result.current.save());
    expect(requests.save).toHaveBeenCalledTimes(1);
    requests.read.mockResolvedValueOnce(json(document('claude', 'external', 'c'.repeat(64))));
    const pending = deferred();
    requests.save.mockReturnValueOnce(pending.promise);
    let overwrite!: Promise<void>;
    act(() => { overwrite = result.current.overwrite(); });
    await waitFor(() => expect(requests.save).toHaveBeenCalledTimes(2));
    expect(requests.save).toHaveBeenLastCalledWith('claude', { content: 'more typing', expectedVersion: 'c'.repeat(64) });
    act(() => result.current.setContent('even later'));
    await act(async () => { pending.resolve(json(document('claude', 'more typing', 'd'.repeat(64)))); await overwrite; });
    expect(result.current.content).toBe('even later');
    expect(result.current.hasUnsavedChanges).toBe(true);
    requests.read.mockResolvedValueOnce(json(document('claude', 'latest', 'e'.repeat(64))));
    await act(() => result.current.reload());
    expect(result.current.content).toBe('latest');
    expect(result.current.saveState).toBe('idle');
    expect(result.current.hasUnsavedChanges).toBe(false);
  });

  it('ignores obsolete reads and writes and never applies one provider response to another', async () => {
    const initial = deferred();
    requests.read.mockReturnValueOnce(initial.promise);
    const { result, rerender } = renderHook(({ provider }) => useGlobalInstructions(provider), { initialProps: { provider: 'claude' as GlobalInstructionsProvider } });
    rerender({ provider: 'codex' });
    await ready(result);
    const older = deferred();
    requests.read.mockReturnValueOnce(older.promise);
    let olderReload!: Promise<void>;
    act(() => { olderReload = result.current.reload(); });
    requests.read.mockResolvedValueOnce(json(document('codex', 'newest', 'c'.repeat(64))));
    await act(() => result.current.reload());
    await act(async () => {
      initial.resolve(json(document('claude', 'late claude')));
      older.resolve(json(document('codex', 'obsolete')));
      await olderReload;
    });
    expect(result.current.content).toBe('newest');
    act(() => result.current.setContent('save me'));
    const pendingSave = deferred();
    requests.save.mockReturnValueOnce(pendingSave.promise);
    let saving!: Promise<void>;
    act(() => { saving = result.current.save(); });
    requests.read.mockResolvedValueOnce(json(document('codex', 'explicitly reloaded', 'd'.repeat(64))));
    await act(() => result.current.reload());
    await act(async () => { pendingSave.resolve(json(document('codex', 'save me'))); await saving; });
    expect(result.current.content).toBe('explicitly reloaded');
    expect(result.current.saveState).toBe('idle');
    requests.read.mockResolvedValueOnce(json(document('claude', 'fresh claude')));
    rerender({ provider: 'claude' });
    await ready(result);
    expect(result.current.content).toBe('fresh claude');
  });

  it('reports load and save failures without rejecting, retries reads, and preserves failed-save drafts', async () => {
    requests.read.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useGlobalInstructions('claude'));
    await waitFor(() => expect(result.current.status).toBe('error'));
    await act(() => result.current.reload());
    await ready(result);
    act(() => result.current.setContent('still mine'));
    requests.save.mockResolvedValueOnce(failure());
    await act(() => result.current.save());
    expect(result.current.saveState).toBe('error');
    expect(result.current.content).toBe('still mine');
    expect(result.current.hasUnsavedChanges).toBe(true);
    await act(() => result.current.save());
    expect(result.current.saveState).toBe('saved');
  });
});

describe('instructions leave guard', () => {
  it('shares unmounted drafts, protects browser exit, and cancels or confirms deferred navigation', async () => {
    const guard = renderHook(() => useInstructionsLeaveGuard());
    const immediate = vi.fn();
    act(() => guard.result.current.requestLeave(immediate));
    expect(immediate).toHaveBeenCalledOnce();
    const editor = renderHook(() => useGlobalInstructions('claude'));
    await ready(editor.result);
    act(() => editor.result.current.setContent('draft'));
    editor.unmount();
    expect(getUnsavedInstructionsProvider()).toBe('claude');
    const beforeUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(beforeUnload);
    expect(beforeUnload.defaultPrevented).toBe(true);
    const cancelled = vi.fn();
    act(() => guard.result.current.requestLeave(cancelled));
    expect(guard.result.current.confirmationOpen).toBe(true);
    act(() => guard.result.current.cancelLeave());
    expect(guard.result.current.confirmationOpen).toBe(false);
    expect(cancelled).not.toHaveBeenCalled();
    expect(getUnsavedInstructionsProvider()).toBe('claude');
    const leave = vi.fn();
    act(() => guard.result.current.requestLeave(leave));
    act(() => guard.result.current.confirmLeave());
    expect(leave).toHaveBeenCalledOnce();
    expect(getUnsavedInstructionsProvider()).toBeNull();
    const afterDiscard = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(afterDiscard);
    expect(afterDiscard.defaultPrevented).toBe(false);
    const remounted = renderHook(() => useGlobalInstructions('claude'));
    await ready(remounted.result);
    expect(remounted.result.current.content).toBe('original\r\n');
    act(() => remounted.result.current.setContent('original\n'));
    expect(getUnsavedInstructionsProvider()).toBeNull();
  });

  it('tracks either provider and discards later typing while allowing an in-flight save to settle', async () => {
    const guard = renderHook(() => useInstructionsLeaveGuard());
    const claude = renderHook(() => useGlobalInstructions('claude'));
    const codex = renderHook(() => useGlobalInstructions('codex'));
    await ready(claude.result);
    await ready(codex.result);
    act(() => { claude.result.current.setContent('claude draft'); codex.result.current.setContent('codex draft'); });
    const pending = deferred();
    requests.save.mockReturnValueOnce(pending.promise);
    let saving!: Promise<void>;
    act(() => { saving = codex.result.current.save(); });
    act(() => codex.result.current.setContent('later typing'));
    const leave = vi.fn();
    act(() => guard.result.current.requestLeave(leave));
    act(() => guard.result.current.confirmLeave());
    await act(async () => { pending.resolve(json(document('codex', 'codex draft', 'b'.repeat(64)))); await saving; });
    expect(leave).toHaveBeenCalledOnce();
    expect(getUnsavedInstructionsProvider()).toBeNull();
    expect(claude.result.current.content).toBe('original\r\n');
    expect(codex.result.current.content).toBe('codex draft');
  });
});
