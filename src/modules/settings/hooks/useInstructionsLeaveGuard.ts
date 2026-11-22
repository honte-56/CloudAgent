import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { globalInstructionsStore } from '@/modules/settings/hooks/useGlobalInstructions';
import type { GlobalInstructionsProvider } from '@/shared/types';

/** Used by Settings navigation to identify the editor containing an unsaved draft. */
export function getUnsavedInstructionsProvider(): GlobalInstructionsProvider | null {
  return globalInstructionsStore.getUnsavedProvider();
}

/** Used at the Settings root to confirm navigation and protect drafts on browser exit. */
export function useInstructionsLeaveGuard() {
  const unsavedProvider = useSyncExternalStore(globalInstructionsStore.subscribe, getUnsavedInstructionsProvider);
  // The confirmation belongs to this navigation surface; drafts remain in the external store.
  const [confirmationOpen, setConfirmationOpen] = useState(false);
  // Retain the requested navigation until the user explicitly accepts or cancels it.
  const pendingAction = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!unsavedProvider) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [unsavedProvider]);

  const requestLeave = useCallback((action: () => void) => {
    if (!getUnsavedInstructionsProvider()) {
      action();
      return;
    }
    pendingAction.current = action;
    setConfirmationOpen(true);
  }, []);

  const confirmLeave = useCallback(() => {
    const action = pendingAction.current;
    pendingAction.current = null;
    setConfirmationOpen(false);
    if (!action) return;
    globalInstructionsStore.discardDrafts();
    action();
  }, []);

  const cancelLeave = useCallback(() => {
    pendingAction.current = null;
    setConfirmationOpen(false);
  }, []);

  return { confirmationOpen, requestLeave, confirmLeave, cancelLeave };
}
