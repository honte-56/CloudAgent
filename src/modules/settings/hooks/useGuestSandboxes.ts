import { useCallback, useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type {
  CreateGuestSandboxPayload,
  GuestSandboxAccount,
  GuestSandboxCredentials,
  GuestSandboxOverview,
  GuestSandboxProvider,
  UpdateGuestSandboxPayload,
} from '@/shared/types';

type ApiEnvelope<T> = {
  success: true;
  data: T;
};

type RevealedCredentialsState = {
  username: string;
  password: string;
  expiresAt: string | null;
  source: 'created' | 'reset';
};

/** Used by GuestsSettingsTab to load, create, control, and delete isolated guest sandbox accounts. */
export function useGuestSandboxes() {
  // Holds the latest host Docker readiness, available providers, and guest account list from `/api/admin/guests`.
  const [overview, setOverview] = useState<GuestSandboxOverview | null>(null);
  // Tracks the initial or manual refresh request so the tab can show a loading indicator.
  const [isLoading, setIsLoading] = useState(true);
  // Tracks an in-flight guest account creation request to prevent duplicate submissions.
  const [isCreating, setIsCreating] = useState(false);
  // Tracks an in-flight base Docker image build so the build button reflects progress.
  const [isBuildingImage, setIsBuildingImage] = useState(false);
  // Identifies the guest ID currently executing a row action (start, stop, sync, reset, toggle, delete).
  const [busyGuestId, setBusyGuestId] = useState<number | null>(null);
  // Surfaces the most recent API failure message in an inline alert banner.
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Displays transient confirmation feedback after actions such as credential sync.
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);
  // Temporarily holds one-time plaintext credentials returned on guest creation or password reset so the admin can copy them.
  const [revealedCredentials, setRevealedCredentials] = useState<RevealedCredentialsState | null>(null);

  const loadOverview = useCallback(async () => {
    try {
      setIsLoading(true);
      setErrorMessage(null);
      const response = await api.guests.list();
      const envelope = await readApiJson<ApiEnvelope<GuestSandboxOverview>>(response);
      setOverview(envelope.data);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Failed to load guest accounts');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const buildImage = useCallback(async () => {
    try {
      setIsBuildingImage(true);
      setErrorMessage(null);
      setNoticeMessage(null);
      const response = await api.guests.buildImage();
      await readApiJson<ApiEnvelope<{ imageName: string }>>(response);
      await loadOverview();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Failed to build guest Docker image');
    } finally {
      setIsBuildingImage(false);
    }
  }, [loadOverview]);

  const createGuest = useCallback(async (payload: CreateGuestSandboxPayload): Promise<boolean> => {
    try {
      setIsCreating(true);
      setErrorMessage(null);
      setNoticeMessage(null);
      const response = await api.guests.create(payload);
      const envelope = await readApiJson<
        ApiEnvelope<{ guest: GuestSandboxAccount; credentials: GuestSandboxCredentials }>
      >(response);
      setRevealedCredentials({
        username: envelope.data.credentials.username,
        password: envelope.data.credentials.password,
        expiresAt: envelope.data.guest.expiresAt,
        source: 'created',
      });
      await loadOverview();
      return true;
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Failed to create guest account');
      return false;
    } finally {
      setIsCreating(false);
    }
  }, [loadOverview]);

  const runGuestAction = useCallback(async <T>(
    guestId: number,
    action: () => Promise<T>,
  ): Promise<T | null> => {
    try {
      setBusyGuestId(guestId);
      setErrorMessage(null);
      setNoticeMessage(null);
      const result = await action();
      await loadOverview();
      return result;
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Guest account action failed');
      return null;
    } finally {
      setBusyGuestId(null);
    }
  }, [loadOverview]);

  const startGuest = useCallback(async (guestId: number) => {
    await runGuestAction(guestId, async () => {
      const response = await api.guests.start(guestId);
      await readApiJson<ApiEnvelope<{ guest: GuestSandboxAccount }>>(response);
    });
  }, [runGuestAction]);

  const stopGuest = useCallback(async (guestId: number) => {
    await runGuestAction(guestId, async () => {
      const response = await api.guests.stop(guestId);
      await readApiJson<ApiEnvelope<{ guest: GuestSandboxAccount }>>(response);
    });
  }, [runGuestAction]);

  const syncCredentials = useCallback(async (guestId: number) => {
    const result = await runGuestAction(guestId, async () => {
      const response = await api.guests.syncCredentials(guestId);
      return readApiJson<ApiEnvelope<{ syncedProviders: GuestSandboxProvider[] }>>(response);
    });
    if (result) {
      setNoticeMessage(
        result.data.syncedProviders.length > 0
          ? result.data.syncedProviders.join(', ')
          : 'ok',
      );
    }
  }, [runGuestAction]);

  const updateGuest = useCallback(async (guestId: number, payload: UpdateGuestSandboxPayload) => {
    const result = await runGuestAction(guestId, async () => {
      const response = await api.guests.update(guestId, payload);
      return readApiJson<
        ApiEnvelope<{ guest: GuestSandboxAccount; credentials?: GuestSandboxCredentials }>
      >(response);
    });
    if (result?.data.credentials) {
      setRevealedCredentials({
        username: result.data.credentials.username,
        password: result.data.credentials.password,
        expiresAt: result.data.guest.expiresAt,
        source: 'reset',
      });
    }
  }, [runGuestAction]);

  const deleteGuest = useCallback(async (guestId: number, deleteWorkspace: boolean) => {
    await runGuestAction(guestId, async () => {
      const response = await api.guests.remove(guestId, deleteWorkspace);
      await readApiJson<ApiEnvelope<{ deleted: boolean }>>(response);
    });
  }, [runGuestAction]);

  return {
    overview,
    isLoading,
    isCreating,
    isBuildingImage,
    busyGuestId,
    errorMessage,
    noticeMessage,
    revealedCredentials,
    dismissRevealedCredentials: () => setRevealedCredentials(null),
    refresh: loadOverview,
    buildImage,
    createGuest,
    startGuest,
    stopGuest,
    syncCredentials,
    updateGuest,
    deleteGuest,
  };
}
