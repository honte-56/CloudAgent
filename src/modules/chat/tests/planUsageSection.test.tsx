import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, it, vi } from 'vitest';

import CommandResultModal from '@/modules/chat/modals/CommandResultModal';
import PlanUsageSection from '@/modules/chat/modals/PlanUsageSection';
import { writeUserPreference } from '@/shared/userSettings';

const planUsage = vi.fn();

vi.mock('@/shared/api', () => ({
  api: { providers: { planUsage: (...args: unknown[]) => planUsage(...args) } },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (
      options ? `${key}:${JSON.stringify(options)}` : key
    ),
  }),
}));

const respond = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200 });

describe('PlanUsageSection', () => {
  afterEach(() => {
    planUsage.mockReset();
  });

  it('requests usage for the conversation provider and renders each window', async () => {
    planUsage.mockResolvedValue(respond({
      provider: 'codex',
      status: 'ok',
      planName: 'Pro',
      windows: [{ id: 'weekly', windowMinutes: 10080, usedPercent: 94, resetsAt: new Date(Date.now() + 3 * 3_600_000).toISOString() }],
      credits: null,
      source: 'session-log',
      fetchedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    }));

    render(<PlanUsageSection provider="codex" />);

    await waitFor(() => assert.ok(screen.getByRole('progressbar')));
    assert.equal(planUsage.mock.calls[0][0], 'codex');
    assert.equal(screen.getByRole('progressbar').getAttribute('aria-valuenow'), '94');
  });

  it('shows the unavailable message instead of bars when the login has expired', async () => {
    planUsage.mockResolvedValue(respond({
      provider: 'claude', status: 'token-expired', planName: null, windows: [], credits: null, source: null, fetchedAt: null,
    }));

    render(<PlanUsageSection provider="claude" />);

    await waitFor(() => assert.ok(screen.getByText('planUsage.status.token-expired:{"defaultValue":"planUsage.loadFailed"}')));
    assert.equal(screen.queryByRole('progressbar'), null);
  });

  it('renders nothing and makes no request for providers without plan usage', () => {
    const { container } = render(<PlanUsageSection provider="cursor" />);

    assert.equal(container.firstChild, null);
    assert.equal(planUsage.mock.calls.length, 0);
  });

  it('shows an explicit error when a response has no usage data', async () => {
    planUsage.mockResolvedValue(respond(null));
    render(<PlanUsageSection provider="claude" />);
    await waitFor(() => assert.ok(screen.getByText('planUsage.loadFailed')));
    assert.equal(screen.queryByRole('progressbar'), null);
  });

  it('allows cache on opening and forces a fresh query only on manual refresh', async () => {
    planUsage.mockImplementation(async () => respond({
      provider: 'claude', status: 'ok', windows: [], source: 'cli', fetchedAt: new Date().toISOString(),
    }));
    const panel = render(<PlanUsageSection provider="claude" />);
    await waitFor(() => assert.ok(screen.getByText(/planUsage.updatedFromCli/)));
    assert.deepEqual(planUsage.mock.calls, [['claude', false]]);
    fireEvent.click(screen.getByRole('button', { name: 'planUsage.refresh' }));
    await waitFor(() => assert.equal(planUsage.mock.calls.length, 2));
    assert.deepEqual(planUsage.mock.calls[1], ['claude', true]);
    panel.unmount();
    render(<PlanUsageSection provider="claude" />);
    await waitFor(() => assert.equal(planUsage.mock.calls.length, 3));
    assert.deepEqual(planUsage.mock.calls[2], ['claude', false]);
  });
});

it('labels Claude queries with their actual source and age', async () => {
  planUsage.mockResolvedValue(respond({
    provider: 'claude', status: 'ok', planName: null, credits: null,
    windows: [{ id: 'five_hour', usedPercent: 42, windowMinutes: 300, resetsAt: new Date(Date.now() + 3600000).toISOString() }],
    source: 'cli', fetchedAt: new Date(Date.now() - 600000).toISOString(),
  }));
  render(<PlanUsageSection provider="claude" />);
  await waitFor(() => assert.equal(screen.getByRole('progressbar').getAttribute('aria-valuenow'), '42'));
  assert.ok(screen.getByText(/planUsage.updatedFromCli/));
  assert.equal(screen.queryByText('planUsage.updatedLive'), null);
});

it('shows a query timeout instead of a blank section or fabricated zero', async () => {
  planUsage.mockResolvedValue(respond({ provider: 'claude', status: 'timeout', windows: [], source: null, fetchedAt: null }));
  render(<PlanUsageSection provider="claude" />);
  await waitFor(() => assert.ok(screen.getByText('planUsage.status.timeout:{"defaultValue":"planUsage.loadFailed"}')));
  assert.equal(screen.queryByRole('progressbar'), null);
});


it('keeps the previous result on reopening and spins the refresh icon until the new result arrives', async () => {
  const resetIso = new Date(Date.now() + 2 * 3_600_000).toISOString();
  const expectedResetTime = new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(Date.parse(resetIso));
  const usage = (percent: number) => ({ provider: 'claude', status: 'ok',
    windows: [{ id: 'five_hour', usedPercent: percent, resetsAt: resetIso }],
    source: 'cli', fetchedAt: new Date().toISOString() });
  planUsage.mockImplementation(async () => respond(usage(73)));
  const first = render(<PlanUsageSection provider="claude" />);
  await waitFor(() => assert.equal(screen.getByRole('progressbar').getAttribute('aria-valuenow'), '73'));
  assert.ok(screen.getByText(expectedResetTime));
  assert.equal(screen.queryByText(/UTC\+8/), null);
  assert.ok(screen.getByText('planUsage.updatedFromCli:{"duration":"planUsage.justNow"}'));
  first.unmount();
  let finish!: (response: Response) => void;
  planUsage.mockImplementation(() => new Promise<Response>(resolve => { finish = resolve; }));
  render(<PlanUsageSection provider="claude" />);
  assert.equal(screen.getByRole('progressbar').getAttribute('aria-valuenow'), '73');
  const button = screen.getByRole('button', { name: 'planUsage.refresh' });
  assert.equal(button.hasAttribute('disabled'), true);
  assert.ok(button.querySelector('svg')?.classList.contains('animate-spin'));
  assert.equal(screen.queryByText('planUsage.loading'), null);
  await act(async () => finish(respond(usage(82))));
  await waitFor(() => assert.equal(screen.getByRole('progressbar').getAttribute('aria-valuenow'), '82'));
  assert.equal(button.hasAttribute('disabled'), false);
  assert.equal(button.querySelector('svg')?.classList.contains('animate-spin'), false);

  planUsage.mockRejectedValue(new Error('offline'));
  fireEvent.click(button);
  await waitFor(() => assert.ok(screen.getByText('planUsage.loadFailed')));
  assert.equal(screen.getByRole('progressbar').getAttribute('aria-valuenow'), '82');
});


it('refreshes the actual result age using the server clock even when the device is 59 minutes ahead', async () => {
  const serverNow = Date.parse('2026-11-02T05:32:18Z');
  const deviceClock = vi.spyOn(Date, 'now').mockReturnValue(serverNow + 59 * 60_000);
  let fetchedAt = serverNow - 59 * 60_000;
  planUsage.mockImplementation(async () => new Response(JSON.stringify({ data: {
    provider: 'codex', status: 'ok', windows: [], source: 'cli', fetchedAt: new Date(fetchedAt).toISOString(),
  } }), { headers: { Date: new Date(serverNow).toUTCString() } }));
  try {
    const first = render(<PlanUsageSection provider="codex" />);
    await waitFor(() => assert.ok(screen.getByText(/planUsage.updatedFromCodexCli.*59/)));
    fetchedAt = serverNow;
    fireEvent.click(screen.getByRole('button', { name: 'planUsage.refresh' }));
    await waitFor(() => assert.ok(screen.getByText('planUsage.updatedFromCodexCli:{"duration":"planUsage.justNow"}')));
    first.unmount();
    planUsage.mockImplementation(() => new Promise(() => {}));
    render(<PlanUsageSection provider="codex" />);
    assert.ok(screen.getByText('planUsage.updatedFromCodexCli:{"duration":"planUsage.justNow"}'));
  } finally { deviceClock.mockRestore(); }
});

it('renders Antigravity quota windows with used percentages and Antigravity source label', async () => {
  planUsage.mockResolvedValue(respond({
    provider: 'antigravity',
    status: 'ok',
    planName: 'Google AI Ultra',
    windows: [
      { id: 'gemini_five_hour', windowMinutes: 300, usedPercent: 10.3, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
      { id: 'third_party_weekly', windowMinutes: 10080, usedPercent: 15.6, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
    ],
    credits: null,
    source: 'cli',
    fetchedAt: new Date().toISOString(),
  }));

  render(<PlanUsageSection provider="antigravity" />);

  await waitFor(() => assert.equal(screen.getAllByRole('progressbar').length, 2));
  assert.equal(planUsage.mock.calls[0][0], 'antigravity');
  assert.ok(screen.getByText('planUsage.windows.gemini_five_hour'));
  assert.ok(screen.getByText('planUsage.windows.third_party_weekly'));
  assert.ok(screen.getByText(/planUsage\.updatedFromAntigravityCli/));
});

it('applies a minimum dot width for tiny non-zero percentages without filling 0%', async () => {
  planUsage.mockResolvedValue(respond({
    provider: 'antigravity',
    status: 'ok',
    planName: 'Google AI Ultra',
    windows: [
      { id: 'third_party_five_hour', windowMinutes: 300, usedPercent: 1, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
      { id: 'gemini_weekly', windowMinutes: 10080, usedPercent: 0, resetsAt: new Date(Date.now() + 7 * 86_400_000).toISOString() },
    ],
    credits: null,
    source: 'cli',
    fetchedAt: new Date().toISOString(),
  }));

  render(<PlanUsageSection provider="antigravity" />);

  const bars = await waitFor(() => {
    const found = screen.getAllByRole('progressbar');
    assert.equal(found.length, 2);
    assert.equal(found[0].getAttribute('aria-valuenow'), '1');
    assert.equal(found[1].getAttribute('aria-valuenow'), '0');
    return found;
  });
  const tinyFill = bars[0].firstElementChild as HTMLElement;
  const zeroFill = bars[1].firstElementChild as HTMLElement;
  assert.ok(tinyFill.className.includes('min-w-2'));
  assert.equal(zeroFill.className.includes('min-w-2'), false);
  assert.equal(zeroFill.style.width, '0%');
});

it('renders cost modal with plan usage first, compact session tokens at bottom, and no redundant footer', async () => {
  planUsage.mockResolvedValue(respond({
    provider: 'antigravity',
    status: 'ok',
    planName: 'Google AI Ultra',
    windows: [
      { id: 'gemini_five_hour', windowMinutes: 300, usedPercent: 11, resetsAt: new Date(Date.now() + 8 * 60_000).toISOString() },
    ],
    credits: null,
    source: 'cli',
    fetchedAt: new Date().toISOString(),
  }));

  render(
    <CommandResultModal
      payload={{
        kind: 'cost',
        data: {
          provider: 'antigravity',
          model: 'gemini-4-carbon',
          tokenUsage: { used: 28358, total: 0 },
          tokenBreakdown: { input: 24922, output: 3436 },
        },
      }}
      onClose={() => {}}
      providerModelCatalog={{}}
      providerModelActions={{ create: async () => {}, update: async () => {}, remove: async () => {}, setCustomModelsOnly: async () => {} }}
      activeProvider="antigravity"
      activeProviderModel="gemini-4-carbon"
      currentSessionId="s1"
      onSelectProviderModel={async () => ({ scope: 'session', model: 'gemini-4-carbon' })}
    />,
  );

  const planHeading = await waitFor(() => screen.getByText('planUsage.title'));
  const sessionTokensLabel = screen.getByText('cost.sessionTokens');
  assert.equal(
    Boolean(planHeading.compareDocumentPosition(sessionTokensLabel) & Node.DOCUMENT_POSITION_FOLLOWING),
    true,
  );
  assert.ok(screen.getByText('28,358'));
  assert.ok(screen.getByText('(cost.breakdownSummary:{"input":"24,922","output":"3,436"})'));
  assert.ok(screen.getByText('Antigravity'));
  assert.ok(screen.getByText('gemini-4-carbon'));
  assert.equal(screen.queryByText('chat:misc.escClosesModal'), null);
  assert.equal(screen.queryByText('chat:misc.close'), null);
});

it('passes allowProbeFallback to Claude planUsage only when enabled in preferences', async () => {
  planUsage.mockResolvedValue(respond({
    provider: 'claude', status: 'ok', windows: [], source: 'cli', fetchedAt: new Date().toISOString(),
  }));
  writeUserPreference('uiPreferences', { claudeUsageProbeFallback: true });
  try {
    render(<PlanUsageSection provider="claude" />);
    await waitFor(() => assert.equal(planUsage.mock.calls.length, 1));
    assert.deepEqual(planUsage.mock.calls[0], ['claude', false, true]);
  } finally {
    writeUserPreference('uiPreferences', { claudeUsageProbeFallback: false });
  }
});

it('labels Claude session-log snapshots with Claude instead of Codex', async () => {
  planUsage.mockResolvedValue(respond({
    provider: 'claude',
    status: 'ok',
    planName: null,
    credits: null,
    windows: [{ id: 'five_hour', usedPercent: 100, windowMinutes: 300, resetsAt: new Date(Date.now() + 3600000).toISOString() }],
    source: 'session-log',
    fetchedAt: new Date().toISOString(),
  }));
  render(<PlanUsageSection provider="claude" />);
  await waitFor(() => assert.ok(screen.getByText(/planUsage\.updatedFromClaudeSession/)));
  assert.equal(screen.queryByText(/planUsage\.updatedFromSession/), null);
});
