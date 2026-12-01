import { useEffect, useSyncExternalStore } from 'react';

import { api, ApiRequestError, readApiJson } from '@/shared/api';
import type { GlobalInstructionsDocument, GlobalInstructionsProvider } from '@/shared/types';

type InstructionsEntry = {
  status: 'loading' | 'error' | 'ready';
  document: GlobalInstructionsDocument | null;
  draft: string | null;
  saveState: 'idle' | 'saving' | 'saved' | 'conflict' | 'error';
  operation: number;
  // Retain the in-flight value so reverting to the old disk text still counts as an unsaved edit.
  submittedContent: string | null;
};

type InstructionsResponse = { data: GlobalInstructionsDocument };

const createEntry = (): InstructionsEntry => ({
  status: 'loading', document: null, draft: null, saveState: 'idle', operation: 0, submittedContent: null,
});
const normalize = (value: string) => value.replace(/\r\n/g, '\n');
const contentOf = (entry: InstructionsEntry) => entry.draft ?? entry.document?.content ?? '';
const isDirty = (entry: InstructionsEntry) => entry.document !== null
  && (normalize(contentOf(entry)) !== normalize(entry.document.content)
    || (entry.submittedContent !== null && normalize(contentOf(entry)) !== normalize(entry.submittedContent)));

// Provider-owned drafts and their original disk versions outlive responsive component remounts.
let entries: Record<GlobalInstructionsProvider, InstructionsEntry> = {
  claude: createEntry(), codex: createEntry(), antigravity: createEntry(),
};
// Subscribers observe immutable snapshots, including completions after an editor unmounts.
const listeners = new Set<() => void>();

function update(provider: GlobalInstructionsProvider, patch: Partial<InstructionsEntry>) {
  entries = { ...entries, [provider]: { ...entries[provider], ...patch } };
  listeners.forEach((listener) => listener());
}

async function reload(provider: GlobalInstructionsProvider): Promise<void> {
  const operation = entries[provider].operation + 1;
  update(provider, { operation, status: 'loading', draft: null, saveState: 'idle', submittedContent: null });
  try {
    const { data } = await readApiJson<InstructionsResponse>(await api.providers.instructions(provider));
    if (entries[provider].operation !== operation) return;
    // A later edit made while this read was pending stays a draft against the new snapshot.
    update(provider, { status: 'ready', document: data });
  } catch {
    if (entries[provider].operation === operation) update(provider, { status: 'error' });
  }
}

function setContent(provider: GlobalInstructionsProvider, value: string) {
  const entry = entries[provider];
  update(provider, {
    draft: value,
    saveState: entry.saveState === 'saved' || entry.saveState === 'error' ? 'idle' : entry.saveState,
  });
}

async function save(provider: GlobalInstructionsProvider, overwrite = false): Promise<void> {
  const entry = entries[provider];
  if (entry.status !== 'ready' || !entry.document || entry.saveState === 'saving') return;
  if (overwrite ? entry.saveState !== 'conflict' : entry.saveState === 'conflict') return;
  const content = contentOf(entry);
  const operation = entry.operation + 1;
  update(provider, { operation, saveState: 'saving', submittedContent: content });
  try {
    let expectedVersion = entry.document.version;
    if (overwrite) {
      // Explicit overwrite still uses optimistic concurrency against a freshly read version.
      const latest = await readApiJson<InstructionsResponse>(await api.providers.instructions(provider));
      if (entries[provider].operation !== operation) return;
      expectedVersion = latest.data.version;
    }
    const { data } = await readApiJson<InstructionsResponse>(
      await api.providers.saveInstructions(provider, { content, expectedVersion }),
    );
    if (entries[provider].operation !== operation) return;
    const currentDraft = entries[provider].draft;
    // The server may restore a BOM/newline format. Only edits after submission stay unsaved.
    const draft = currentDraft !== null
      && normalize(currentDraft) !== normalize(content)
      && normalize(currentDraft) !== normalize(data.content) ? currentDraft : null;
    update(provider, { document: data, draft, submittedContent: null, saveState: draft === null ? 'saved' : 'idle' });
  } catch (error) {
    if (entries[provider].operation !== operation) return;
    update(provider, {
      submittedContent: null,
      saveState: error instanceof ApiRequestError && error.code === 'INSTRUCTIONS_CHANGED' ? 'conflict' : 'error',
    });
  }
}

/** Shared only with the Settings leave guard so nested editors need no props or context. */
export const globalInstructionsStore = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  getSnapshot: () => entries,
  getUnsavedProvider: (): GlobalInstructionsProvider | null => {
    if (isDirty(entries.claude)) return 'claude';
    if (isDirty(entries.codex)) return 'codex';
    if (isDirty(entries.antigravity)) return 'antigravity';
    return null;
  },
  discardDrafts() {
    for (const provider of ['claude', 'codex', 'antigravity'] as const) {
      // In-flight saves still settle their disk snapshot; only the local draft is discarded.
      update(provider, { draft: null, submittedContent: null, saveState: entries[provider].saveState === 'saving' ? 'saving' : 'idle' });
    }
  },
};

const actions = {
  claude: { setContent: (value: string) => setContent('claude', value), save: () => save('claude'), reload: () => reload('claude'), overwrite: () => save('claude', true) },
  codex: { setContent: (value: string) => setContent('codex', value), save: () => save('codex'), reload: () => reload('codex'), overwrite: () => save('codex', true) },
  antigravity: { setContent: (value: string) => setContent('antigravity', value), save: () => save('antigravity'), reload: () => reload('antigravity'), overwrite: () => save('antigravity', true) },
};

/** Used by the nested global instructions editor; drafts and pending operations survive unmounting. */
export function useGlobalInstructions(provider: GlobalInstructionsProvider) {
  const snapshot = useSyncExternalStore(globalInstructionsStore.subscribe, globalInstructionsStore.getSnapshot);
  const entry = snapshot[provider];
  useEffect(() => {
    // Refresh clean editors on every mount, retaining drafts and in-flight save baselines.
    const current = entries[provider];
    if (!isDirty(current) && current.saveState !== 'saving') void reload(provider);
  }, [provider]);
  return {
    status: entry.status,
    path: entry.document?.path ?? '',
    exists: entry.document?.exists ?? false,
    content: contentOf(entry),
    hasUnsavedChanges: isDirty(entry),
    saveState: entry.saveState,
    ...actions[provider],
  };
}
