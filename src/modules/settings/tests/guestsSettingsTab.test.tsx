import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import GuestsSettingsTab from '@/modules/settings/tabs/GuestsSettingsTab';
import { api } from '@/shared/api';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      guests: {
        list: vi.fn(),
        buildImage: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        syncCredentials: vi.fn(),
        remove: vi.fn(),
      },
    },
  };
});

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('GuestsSettingsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders Docker readiness, creates a guest account, and reveals one-time credentials', async () => {
    const initialOverview = {
      success: true,
      data: {
        docker: { dockerAvailable: true, imageName: 'cloudagent-guest:latest', imageReady: true },
        availableProviders: ['claude', 'codex', 'antigravity'],
        guestsRootDir: '/home/owner/.cloudcli/guests',
        guests: [],
      },
    };
    const createdOverview = {
      success: true,
      data: {
        ...initialOverview.data,
        guests: [
          {
            id: 1,
            userId: 2,
            username: 'friend-alex',
            slug: 'friend-alex-abc123',
            displayName: 'Alex',
            isActive: true,
            isExpired: false,
            status: 'running',
            containerName: 'cloudagent-guest-friend-alex-abc123',
            containerState: 'running',
            workspacePath: '/home/owner/.cloudcli/guests/friend-alex-abc123/workspace',
            allowedProviders: ['claude', 'codex', 'antigravity'],
            expiresAt: '2099-01-01T00:00:00.000Z',
            lastLogin: null,
            lastActiveAt: null,
            lastSyncedAt: '2026-12-14T12:00:00.000Z',
            createdAt: '2026-12-14T12:00:00.000Z',
          },
        ],
      },
    };

    vi.mocked(api.guests.list)
      .mockResolvedValueOnce(jsonResponse(initialOverview))
      .mockResolvedValueOnce(jsonResponse(createdOverview));
    vi.mocked(api.guests.create).mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: {
          guest: createdOverview.data.guests[0],
          credentials: { username: 'friend-alex', password: 'GeneratedPass99' },
        },
      }, 201),
    );

    render(<GuestsSettingsTab />);

    await screen.findByText('guests.runtime.ready');

    fireEvent.change(screen.getByPlaceholderText('guests.create.usernamePlaceholder'), {
      target: { value: 'friend-alex' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'guests.create.submit' }));

    await waitFor(() => {
      expect(api.guests.create).toHaveBeenCalledWith({
        username: 'friend-alex',
        expiresInHours: 168,
        allowedProviders: ['claude', 'codex', 'antigravity'],
        autoStart: true,
      });
    });

    expect(await screen.findByText('GeneratedPass99')).toBeTruthy();
    expect(screen.getByText('guests.status.running')).toBeTruthy();
  });
});
