import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createProviderPlanUsageService,
  parseAntigravityQuota,
  parseClaudeRateLimitEvent,
  parseClaudeUsageBody,
  parseCodexRateLimits,
} from '@/modules/providers/services/provider-plan-usage.service.js';

import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import { AppError } from '@/shared/index.js';

const NOW = Date.parse('2026-10-30T00:00:00.000Z');

test('CLI windows use percentages and ISO timestamps, ignoring invalid and expired fields', () => {
  const windows = parseClaudeUsageBody({
    seven_day: { utilization: 120, resets_at: '2026-10-31T00:00:00Z' },
    five_hour: { utilization: 41.5, resets_at: '2026-10-30T01:00:00Z' },
    unrelated: { utilization: 5 },
  }, NOW);
  assert.deepEqual(windows.map(w => [w.id, w.usedPercent]), [['five_hour', 41.5], ['weekly', 100]]);
  assert.equal(windows[0].resetsAt, '2026-10-30T01:00:00.000Z');
  for (const entry of [null, {}, { utilization: null }, { utilization: '20', resets_at: '2026-10-30T00:00:01Z' },
    { utilization: 20, resets_at: new Date(NOW).toISOString() }, { utilization: 20, resets_at: 1e99 }]) {
    assert.deepEqual(parseClaudeUsageBody({ five_hour: entry }, NOW), []);
  }
});

test('parseCodexRateLimits reports an already-reset window as unused', () => {
  const result = parseCodexRateLimits({
    plan_type: 'pro',
    primary: { used_percent: 94, window_minutes: 10080, resets_at: Math.floor(NOW / 1000) - 60 },
    secondary: { used_percent: 10, window_minutes: 300, resets_at: Math.floor(NOW / 1000) + 600 },
    credits: { balance: '12.5', unlimited: false },
  }, '2026-10-29T00:00:00.000Z', NOW);

  assert.equal(result.planName, 'Pro');
  assert.deepEqual(result.windows.map((w) => [w.id, w.usedPercent]), [['weekly', 0], ['five_hour', 10]]);
  assert.equal(result.windows[0].resetsAt, null);
  assert.deepEqual(result.credits, { balance: '12.5', unlimited: false });
});

const usage = (used = 20) => ({
  subscription_type: 'pro', rate_limits_available: true,
  rate_limits: { five_hour: { utilization: used, resets_at: '2026-10-30T01:00:00Z' } },
}) as SDKControlGetUsageResponse;

test('Claude caches completed queries for five minutes and coalesces concurrent misses', async () => {
  let resolve!: (result: SDKControlGetUsageResponse) => void;
  let calls = 0;
  let now = NOW;
  const service = createProviderPlanUsageService({ now: () => now, queryClaudeUsage: () => {
    calls++;
    return new Promise(done => { resolve = done; });
  } });
  const first = service.getPlanUsage('claude');
  const second = service.getPlanUsage('claude');
  assert.equal(calls, 1);
  now += 2_000;
  resolve(usage());
  const result = await first;
  assert.deepEqual(result, await second);
  assert.equal(result.source, 'cli');
  assert.equal(result.status, 'ok');
  assert.equal(result.planName, 'Pro');
  assert.equal(result.fetchedAt, new Date(now).toISOString());
  assert.equal(result.windows[0].usedPercent, 20);
  now += 299_999;
  assert.deepEqual(await service.getPlanUsage('claude'), result);
  assert.equal(calls, 1);
  now += 1;
  const refresh = service.getPlanUsage('claude');
  const concurrentRefresh = service.getPlanUsage('claude');
  assert.equal(calls, 2);
  resolve(usage(25));
  const refreshed = await refresh;
  assert.equal(refreshed.windows[0].usedPercent, 25);
  assert.equal(refreshed.fetchedAt, new Date(now).toISOString());
  assert.deepEqual(await concurrentRefresh, refreshed);
});

test('manual refresh bypasses fresh cache, shares in-flight work and restarts cache lifetime', async () => {
  let now = NOW;
  let calls = 0;
  let resolve!: (result: SDKControlGetUsageResponse) => void;
  const service = createProviderPlanUsageService({ now: () => now, queryClaudeUsage: () => {
    calls++;
    return new Promise(done => { resolve = done; });
  } });
  const initial = service.getPlanUsage('claude');
  resolve(usage());
  await initial;
  now += 60_000;
  const manual = service.getPlanUsage('claude', { forceRefresh: true });
  const duplicate = service.getPlanUsage('claude', { forceRefresh: true });
  const reopened = service.getPlanUsage('claude');
  assert.equal(calls, 2);
  resolve(usage(30));
  const fresh = await manual;
  assert.equal(fresh.windows[0].usedPercent, 30);
  assert.deepEqual(await duplicate, fresh);
  assert.deepEqual(await reopened, fresh);
  now += 299_999;
  assert.deepEqual(await service.getPlanUsage('claude'), fresh);
  assert.equal(calls, 2);
});

test('unavailable CLI limits are explicit, never fabricated zero usage', async () => {
  for (const response of [{ ...usage(), rate_limits_available: false }, { ...usage(), rate_limits: {} }]) {
    const service = createProviderPlanUsageService({
      now: () => NOW,
      queryClaudeUsage: async () => response as SDKControlGetUsageResponse,
      readClaudeRateLimitSnapshot: async () => null,
    });
    const result = await service.getPlanUsage('claude');
    assert.equal(result.status, 'unsupported');
    assert.deepEqual(result.windows, []);
  }
});

test('CLI failure and timeout are sanitized and allow a later retry', async () => {
  for (const error of [new Error('secret stderr'), new AppError('timeout', { code: 'CLAUDE_USAGE_TIMEOUT', statusCode: 504 })]) {
    let fail = true;
    const service = createProviderPlanUsageService({
      now: () => NOW,
      queryClaudeUsage: async () => {
        if (fail) throw error;
        return usage();
      },
      readClaudeRateLimitSnapshot: async () => null,
    });
    const result = await service.getPlanUsage('claude');
    assert.equal(result.status, error instanceof AppError ? 'timeout' : 'error');
    assert.equal(JSON.stringify(result).includes('secret'), false);
    fail = false;
    assert.equal((await service.getPlanUsage('claude')).status, 'ok');
  }
});

test('parseClaudeRateLimitEvent maps unifiedWindows fractions and single-window updates', () => {
  const unified = parseClaudeRateLimitEvent({
    status: 'allowed',
    unifiedWindows: {
      five_hour: { utilization: 0.23, resetsAt: Math.floor(NOW / 1000) + 3600 },
      seven_day: { utilization: 0.29, resetsAt: Math.floor(NOW / 1000) - 60 },
    },
  }, NOW);

  assert.deepEqual(unified.map((w) => [w.id, w.usedPercent, w.resetsAt]), [
    ['five_hour', 23, new Date(NOW + 3_600_000).toISOString()],
    ['weekly', 0, null],
  ]);

  const merged = parseClaudeRateLimitEvent({
    rateLimitType: 'seven_day',
    utilization: 0.45,
    resetsAt: Math.floor(NOW / 1000) + 86_400,
  }, NOW, unified);

  assert.deepEqual(merged.map((w) => [w.id, w.usedPercent]), [
    ['five_hour', 23],
    ['weekly', 45],
  ]);

  // Over-limit ratios (> 1.0) and rejected windows must clamp to 100%, never 1%.
  const exhausted = parseClaudeRateLimitEvent({
    status: 'rejected',
    unifiedWindows: {
      five_hour: { utilization: 1.02, resetsAt: Math.floor(NOW / 1000) + 3600, status: 'rejected' },
      seven_day: { utilization: 0.14, resetsAt: Math.floor(NOW / 1000) + 86_400, status: 'allowed' },
    },
  }, NOW);
  assert.deepEqual(exhausted.map((w) => [w.id, w.usedPercent]), [
    ['five_hour', 100],
    ['weekly', 14],
  ]);

  const rejectedWithoutUtilization = parseClaudeRateLimitEvent({
    status: 'rejected',
    rateLimitType: 'five_hour',
    resetsAt: Math.floor(NOW / 1000) + 3600,
  }, NOW);
  assert.deepEqual(rejectedWithoutUtilization.map((w) => [w.id, w.usedPercent]), [
    ['five_hour', 100],
  ]);
});

test('Claude falls back to recorded rate_limit_event snapshot when CLI usage is unavailable', async () => {
  let now = NOW;
  let persisted: unknown = null;
  const service = createProviderPlanUsageService({
    now: () => now,
    queryClaudeUsage: async () => ({
      subscription_type: null,
      rate_limits_available: false,
      rate_limits: null,
    }) as SDKControlGetUsageResponse,
    readClaudeRateLimitSnapshot: async () => persisted as never,
    writeClaudeRateLimitSnapshot: async (_file, snapshot) => { persisted = snapshot; },
  });

  service.recordClaudeRateLimitEvent({
    unifiedWindows: {
      five_hour: { utilization: 0.23, resetsAt: Math.floor(NOW / 1000) + 3600 },
      seven_day: { utilization: 0.29, resetsAt: Math.floor(NOW / 1000) + 86_400 },
    },
  });

  now += 60_000;
  const result = await service.getPlanUsage('claude');
  assert.equal(result.status, 'ok');
  assert.equal(result.source, 'session-log');
  assert.equal(result.fetchedAt, new Date(NOW).toISOString());
  assert.deepEqual(result.windows.map((w) => [w.id, w.usedPercent]), [
    ['five_hour', 23],
    ['weekly', 29],
  ]);
});

test('Claude active probe fallback skips probing when a recent snapshot exists and probes on refresh or stale snapshot', async () => {
  let now = NOW;
  let probeCalls = 0;
  const service = createProviderPlanUsageService({
    now: () => now,
    queryClaudeUsage: async () => ({
      subscription_type: null,
      rate_limits_available: false,
      rate_limits: null,
    }) as SDKControlGetUsageResponse,
    probeClaudeUsage: async () => {
      probeCalls += 1;
      return {
        unifiedWindows: {
          five_hour: { utilization: 0.31, resetsAt: Math.floor(now / 1000) + 3600 },
          seven_day: { utilization: 0.42, resetsAt: Math.floor(now / 1000) + 86_400 },
        },
      };
    },
    readClaudeRateLimitSnapshot: async () => null,
    writeClaudeRateLimitSnapshot: async () => {},
  });

  // Record a passive snapshot first.
  service.recordClaudeRateLimitEvent({
    unifiedWindows: {
      five_hour: { utilization: 0.2, resetsAt: Math.floor(NOW / 1000) + 3600 },
    },
  });

  // Within 5 minutes and not forced: uses the recent passive snapshot without probing.
  now += 60_000;
  const recent = await service.getPlanUsage('claude', { allowProbeFallback: true });
  assert.equal(probeCalls, 0);
  assert.equal(recent.source, 'session-log');
  assert.equal(recent.windows[0].usedPercent, 20);

  // Manual refresh with probe fallback enabled: runs the probe and caches the live result.
  const probed = await service.getPlanUsage('claude', { forceRefresh: true, allowProbeFallback: true });
  assert.equal(probeCalls, 1);
  assert.equal(probed.status, 'ok');
  assert.equal(probed.source, 'cli');
  assert.deepEqual(probed.windows.map((w) => [w.id, w.usedPercent]), [
    ['five_hour', 31],
    ['weekly', 42],
  ]);

  // Subsequent non-refresh call within 5 minutes hits the cache.
  now += 60_000;
  assert.deepEqual(await service.getPlanUsage('claude', { allowProbeFallback: true }), probed);
  assert.equal(probeCalls, 1);
});

test('a failed live Codex query preserves the original log timestamp and identifies its fallback', async () => {
  const event = (used: number) => JSON.stringify({
    timestamp: '2026-10-29T10:00:00.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        plan_type: 'pro',
        primary: { used_percent: used, window_minutes: 10080, resets_at: Math.floor(NOW / 1000) + 86_400 },
        secondary: null,
      },
    },
  });
  const dirent = (name: string, dir: boolean) => ({ name, isDirectory: () => dir }) as never;

  const service = createProviderPlanUsageService({
    now: () => NOW,
    queryCodexUsage: async () => { throw new Error('offline'); },
    getHomeDirectory: () => '/home/test',
    readDirectory: async (directory) => (
      directory.endsWith('sessions') ? [dirent('old.jsonl', false), dirent('new.jsonl', false)] : []
    ),
    statMtimeMs: async (file) => (file.endsWith('new.jsonl') ? 2 : 1),
    readTextFileTail: async (file) => ({
      content: file.endsWith('new.jsonl') ? `${event(30)}\n${event(55)}\nnot json` : event(1),
      isComplete: true,
    }),
  });

  const result = await service.getPlanUsage('codex');
  assert.equal(result.status, 'ok');
  assert.equal(result.windows[0].usedPercent, 55);
  assert.equal(result.source, 'session-log');
  assert.equal(result.fetchedAt, '2026-10-29T10:00:00.000Z');
  assert.match(result.message!, /Live quota query failed/);
});

test('unknown providers are rejected and cursor is unsupported', async () => {
  const service = createProviderPlanUsageService();
  assert.equal((await service.getPlanUsage('cursor')).status, 'unsupported');
  await assert.rejects(() => service.getPlanUsage('nope'));
});


test('Codex manual refresh fetches live limits and timestamps completion, with five-minute cache and coalescing', async () => {
  let now = NOW;
  let calls = 0;
  let resolve!: (result: Record<string, unknown>) => void;
  const service = createProviderPlanUsageService({ now: () => now, queryCodexUsage: () => {
    calls++; return new Promise(done => { resolve = done; });
  } });
  const limits = { plan_type: 'pro', primary: { used_percent: 67, window_minutes: 10080, resets_at: NOW / 1000 + 86400 } };
  const initial = service.getPlanUsage('codex');
  resolve(limits);
  const first = await initial;
  assert.equal(first.source, 'cli');
  assert.equal(first.fetchedAt, new Date(NOW).toISOString());
  now += 60000;
  assert.deepEqual(await service.getPlanUsage('codex'), first);
  assert.equal(calls, 1);
  const manual = service.getPlanUsage('codex', { forceRefresh: true });
  const concurrent = service.getPlanUsage('codex', { forceRefresh: true });
  assert.equal(calls, 2);
  now += 1000;
  resolve(limits);
  const updated = await manual;
  assert.deepEqual(await concurrent, updated);
  assert.equal(updated.fetchedAt, new Date(now).toISOString());
  assert.notEqual(updated.fetchedAt, first.fetchedAt);
  now += 299999;
  assert.deepEqual(await service.getPlanUsage('codex'), updated);
  now++;
  const expired = service.getPlanUsage('codex');
  assert.equal(calls, 3);
  resolve(limits);
  await expired;
});

test('parseAntigravityQuota converts remaining_fraction into used percentages and handles epoch-zero sentinels', () => {
  const result = parseAntigravityQuota({
    plan_tier: 'Google AI Ultra',
    quota: {
      '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
      '3p-weekly': { remaining_fraction: 0.844, reset_time: '2026-11-05T08:00:00Z', reset_in_seconds: 500000 },
      'gemini-5h': { remaining_fraction: 0.897, reset_time: '2026-10-30T03:00:00Z', reset_in_seconds: 10800 },
      'gemini-weekly': { remaining_fraction: 0.25, reset_time: '2026-10-29T23:00:00Z', reset_in_seconds: 0 },
      'disabled-bucket': { remaining_fraction: 0.5, disabled: true },
    },
  }, new Date(NOW).toISOString(), NOW);

  assert.equal(result.status, 'ok');
  assert.equal(result.planName, 'Google AI Ultra');
  assert.equal(result.source, 'cli');
  assert.deepEqual(
    result.windows.map((w) => ({ id: w.id, usedPercent: w.usedPercent, resetsAt: w.resetsAt, windowMinutes: w.windowMinutes })),
    [
      { id: 'gemini_five_hour', usedPercent: 10.3, resetsAt: '2026-10-30T03:00:00.000Z', windowMinutes: 300 },
      { id: 'gemini_weekly', usedPercent: 0, resetsAt: null, windowMinutes: 10_080 },
      { id: 'third_party_five_hour', usedPercent: 0, resetsAt: null, windowMinutes: 300 },
      { id: 'third_party_weekly', usedPercent: 15.6, resetsAt: '2026-11-05T08:00:00.000Z', windowMinutes: 10_080 },
    ],
  );
});

test('Antigravity caches live quota for five minutes, coalesces concurrent misses, and sanitizes timeouts', async () => {
  let now = NOW;
  let calls = 0;
  let resolve!: (result: { plan_tier: string | null; quota: Record<string, { remaining_fraction: number; reset_time: string }> }) => void;
  const service = createProviderPlanUsageService({
    now: () => now,
    queryAntigravityUsage: () => {
      calls += 1;
      return new Promise((done) => { resolve = done; });
    },
  });

  const first = service.getPlanUsage('antigravity');
  const second = service.getPlanUsage('antigravity');
  assert.equal(calls, 1);
  resolve({
    plan_tier: 'Google AI Ultra',
    quota: {
      'gemini-5h': { remaining_fraction: 0.8, reset_time: '2026-10-30T04:00:00Z' },
    },
  });
  const result = await first;
  assert.deepEqual(result, await second);
  assert.equal(result.status, 'ok');
  assert.equal(result.windows[0].usedPercent, 20);

  now += 299_999;
  assert.deepEqual(await service.getPlanUsage('antigravity'), result);
  assert.equal(calls, 1);

  const manual = service.getPlanUsage('antigravity', { forceRefresh: true });
  assert.equal(calls, 2);
  resolve({
    plan_tier: 'Google AI Ultra',
    quota: {
      'gemini-5h': { remaining_fraction: 0.65, reset_time: '2026-10-30T04:00:00Z' },
    },
  });
  assert.equal((await manual).windows[0].usedPercent, 35);

  const timeoutService = createProviderPlanUsageService({
    now: () => NOW,
    queryAntigravityUsage: async () => {
      throw new AppError('timeout', { code: 'ANTIGRAVITY_USAGE_TIMEOUT', statusCode: 504 });
    },
  });
  assert.equal((await timeoutService.getPlanUsage('antigravity')).status, 'timeout');
});
