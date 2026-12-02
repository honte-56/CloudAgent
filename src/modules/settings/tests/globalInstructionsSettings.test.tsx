import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import Settings from '@/modules/settings/Settings';
import { globalInstructionsStore } from '@/modules/settings/hooks/useGlobalInstructions';
import type { GlobalInstructionsDocument, GlobalInstructionsProvider } from '@/shared/types';
import type * as UserSettings from '@/shared/userSettings';

// Keep Settings, agent navigation, the editor, leave guard and confirmation dialog real.
// Unrelated account/preferences services are isolated so no CLI endpoint can be contacted.
vi.mock('@/modules/settings/hooks/useSettingsController', () => ({
  useSettingsController: () => {
    // Exercise Settings navigation without loading or persisting unrelated preferences.
    const [activeTab, setActiveTab] = useState('agents');
    const auth = { authenticated: false, loading: false };
    return {
      activeTab, setActiveTab, saveStatus: null,
      providerAuthStatus: { claude: auth, codex: auth, cursor: auth, opencode: auth, antigravity: auth },
      claudePermissions: { allowedTools: [], disallowedTools: [], skipPermissions: false },
      cursorPermissions: { allowedCommands: [], disallowedCommands: [], skipPermissions: false },
      codexPermissionMode: 'default', showLoginModal: false, loginProvider: '',
    };
  },
}));
vi.mock('@/modules/plugins', () => ({ PluginSettingsTab: () => null }));
vi.mock('@/modules/task-master', () => ({ useTasksSettings: () => ({}) }));
vi.mock('@/shared/userSettings', async (importOriginal) => ({
  ...await importOriginal<typeof UserSettings>(),
  writeUserPreference: vi.fn(), writeUserPreferences: vi.fn(),
}));
vi.mock('@/modules/settings/hooks/useWebPush', () => ({ useWebPush: () => ({}) }));
vi.mock('@/modules/provider-auth', () => ({ ProviderLoginModal: () => null }));
vi.mock('@/modules/settings/tabs/agents-settings/sections/content/AccountContent', () => ({ default: () => null }));

// Simulated disk snapshots are reset for each UI scenario; all network access stays mocked.
let files: Record<GlobalInstructionsProvider, GlobalInstructionsDocument>;
const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const provider = url.match(/^\/api\/providers\/(claude|codex|antigravity)\/instructions$/)?.[1] as GlobalInstructionsProvider | undefined;
  if (!provider) throw new Error(`Unexpected test request: ${url}`);
  if (init?.method === 'PUT') {
    const body = JSON.parse(String(init.body)) as { content: string; expectedVersion: string | null };
    expect(body.expectedVersion).toBe(files[provider].version);
    files[provider] = { ...files[provider], exists: true, content: body.content, version: 'b'.repeat(64) };
  }
  return new Response(JSON.stringify({ success: true, data: files[provider] }));
});
const settings = () => screen.getByRole('dialog', { name: 'Settings' });
const editor = () => screen.getByRole('textbox', { name: 'Global instructions' }) as HTMLTextAreaElement;
const providerButton = (name: string) => within(settings()).getByRole('button', { name: new RegExp(name) });
const selectProvider = (name: string) => fireEvent.click(providerButton(name));
const selectInstructions = () => fireEvent.click(screen.getByRole('tab', { name: 'Instructions' }));
const closeSettings = () => fireEvent.click(within(settings()).getByRole('button', { name: '' }));
const confirmVisible = () => expect(screen.getByRole('heading', { name: 'Discard unsaved changes?' })).toBeTruthy();

beforeEach(async () => {
  await i18n.changeLanguage('en');
  files = {
    claude: { path: '/temporary/claude/CLAUDE.md', exists: true, content: 'Claude original', version: 'a'.repeat(64) },
    codex: { path: '/temporary/codex/AGENTS.md', exists: true, content: 'Codex original', version: 'a'.repeat(64) },
    antigravity: { path: '/temporary/gemini/GEMINI.md', exists: true, content: 'Antigravity original', version: 'a'.repeat(64) },
  };
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  globalInstructionsStore.discardDrafts();
  vi.unstubAllGlobals();
});

it('saves instructions for the selected provider and hides the editor for unsupported providers', async () => {
  render(<Settings isOpen onClose={vi.fn()} />);
  const main = within(settings()).getByRole('main');
  expect(Array.from(main.querySelectorAll('[data-pill-active]'), (pill) => pill.textContent)).toEqual([
    'Claude',
    'Codex',
    'Antigravity',
    'Cursor',
    'OpenCode',
  ]);
  selectProvider('Claude');
  selectInstructions();
  const input = await screen.findByRole('textbox', { name: 'Global instructions' });
  fireEvent.change(input, { target: { value: 'Updated instructions' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByText('Saved. Applies to new sessions.');
  expect(files.claude.content).toBe('Updated instructions');
  expect(files.codex.content).toBe('Codex original');
  selectProvider('Antigravity');
  selectInstructions();
  expect((await screen.findByRole('textbox', { name: 'Global instructions' }) as HTMLTextAreaElement).value).toBe('Antigravity original');
  for (const name of ['Cursor', 'OpenCode']) {
    selectProvider(name);
    expect(screen.queryByRole('tab', { name: 'Instructions' })).toBeNull();
  }
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
});

it('restores a Codex draft on Settings remount and confirms category/provider changes and closing, with Escape cancelling only confirmation', async () => {
  const onClose = vi.fn();
  const first = render(<Settings isOpen onClose={onClose} />);
  selectProvider('Codex');
  selectInstructions();
  await screen.findByRole('textbox', { name: 'Global instructions' });
  fireEvent.change(editor(), { target: { value: 'Codex draft' } });
  const readsBeforeRemount = fetchMock.mock.calls.length;
  files.codex = { ...files.codex, content: 'Codex changed elsewhere', version: 'c'.repeat(64) };
  first.unmount();

  const second = render(<Settings isOpen onClose={onClose} />);
  expect(providerButton('Codex').getAttribute('data-pill-active')).toBe('true');
  expect(screen.getByRole('tab', { name: 'Instructions' }).getAttribute('aria-selected')).toBe('true');
  expect(editor().value).toBe('Codex draft');
  expect(fetchMock.mock.calls).toHaveLength(readsBeforeRemount);

  fireEvent.click(screen.getByRole('tab', { name: 'Account' }));
  confirmVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
  expect(screen.getByRole('tab', { name: 'Instructions' }).getAttribute('aria-selected')).toBe('true');
  expect(editor().value).toBe('Codex draft');

  selectProvider('Claude');
  confirmVisible();
  fireEvent.keyDown(screen.getByRole('button', { name: 'Keep editing' }), { key: 'Escape' });
  expect(screen.queryByRole('heading', { name: 'Discard unsaved changes?' })).toBeNull();
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(onClose).not.toHaveBeenCalled();
  expect(editor().value).toBe('Codex draft');
  expect(providerButton('Codex').getAttribute('data-pill-active')).toBe('true');

  selectProvider('Claude');
  confirmVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  await waitFor(() => expect(editor().value).toBe(files.claude.content));
  selectProvider('Codex');
  await waitFor(() => expect(editor().value).toBe('Codex changed elsewhere'));

  fireEvent.change(editor(), { target: { value: 'Unsaved before closing' } });
  closeSettings();
  confirmVisible();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
  expect(editor().value).toBe('Unsaved before closing');
  expect(onClose).not.toHaveBeenCalled();
  closeSettings();
  confirmVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(globalInstructionsStore.getUnsavedProvider()).toBeNull();
  expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'PUT')).toBe(true);
  second.rerender(<Settings isOpen={false} onClose={onClose} />);
  expect(screen.queryByRole('dialog')).toBeNull();
});
