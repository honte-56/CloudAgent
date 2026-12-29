import type { Dirent } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { AnyRecord } from '@/shared/index.js';
import { AppError } from '@/shared/index.js';
import {
  queryAntigravityPlanUsage,
  type AntigravityPlanUsagePayload,
} from '@/modules/providers/services/antigravity-plan-query.service.js';
import { queryCodexPlanUsage } from '@/modules/providers/services/codex-plan-query.service.js';
import {
  probeClaudePlanUsage,
  queryClaudePlanUsage,
} from '@/modules/providers/services/claude-plan-query.service.js';

type PlanUsageWindow = {
  id: string;
  /** Length of the rate-limit window in minutes, when the provider reports it. */
  windowMinutes: number | null;
  usedPercent: number;
  /** ISO timestamp at which the window resets, or null when unknown. */
  resetsAt: string | null;
};

type PlanUsageStatus = 'ok' | 'unauthenticated' | 'token-expired' | 'unsupported' | 'timeout' | 'error';

type PlanUsageResult = {
  provider: string;
  status: PlanUsageStatus;
  planName: string | null;
  windows: PlanUsageWindow[];
  credits: { balance: string | null; unlimited: boolean } | null;
  /** CLI control response for live queries, transcript event only as a Codex fallback. */
  source: 'cli' | 'session-log' | null;
  /** ISO timestamp of the completed live query, or the original logged event on fallback. */
  fetchedAt: string | null;
  message?: string;
};

type ClaudeRateLimitSnapshot = {
  windows: PlanUsageWindow[];
  recordedAt: string;
};

type FileTail = { content: string; isComplete: boolean };

type ProviderPlanUsageServiceDependencies = {
  getHomeDirectory: () => string;
  now: () => number;
  queryAntigravityUsage: typeof queryAntigravityPlanUsage;
  queryClaudeUsage: typeof queryClaudePlanUsage;
  probeClaudeUsage: typeof probeClaudePlanUsage;
  queryCodexUsage: typeof queryCodexPlanUsage;
  readClaudeRateLimitSnapshot: (filePath: string) => Promise<ClaudeRateLimitSnapshot | null>;
  writeClaudeRateLimitSnapshot: (filePath: string, snapshot: ClaudeRateLimitSnapshot) => Promise<void>;
  readTextFileTail: (filePath: string, maxBytes: number) => Promise<FileTail>;
  readDirectory: (directoryPath: string) => Promise<Dirent[]>;
  statMtimeMs: (filePath: string) => Promise<number>;
};

const CODEX_LOG_TAIL_BYTES = 1024 * 1024;
const PLAN_USAGE_CACHE_MS = 5 * 60_000;
/** How many of the newest Codex session files are searched for a rate-limit snapshot. */
const CODEX_MAX_FILES_SCANNED = 8;
/** Epoch-zero sentinel Antigravity emits for an untriggered full-quota bucket. */
const ANTIGRAVITY_EPOCH_SENTINEL_MS = Date.parse('1971-01-01T00:00:00.000Z');

/** Display order for the Claude CLI quota windows. */
const CLAUDE_WINDOWS: Array<{ key: string; id: string; windowMinutes: number }> = [
  { key: 'five_hour', id: 'five_hour', windowMinutes: 300 },
  { key: 'seven_day', id: 'weekly', windowMinutes: 10_080 },
  { key: 'seven_day_opus', id: 'weekly_opus', windowMinutes: 10_080 },
  { key: 'seven_day_sonnet', id: 'weekly_sonnet', windowMinutes: 10_080 },
];

/** Display order for known Antigravity CLI quota buckets. */
const ANTIGRAVITY_WINDOWS: Array<{ key: string; id: string; windowMinutes: number }> = [
  { key: 'gemini-5h', id: 'gemini_five_hour', windowMinutes: 300 },
  { key: 'gemini-weekly', id: 'gemini_weekly', windowMinutes: 10_080 },
  { key: '3p-5h', id: 'third_party_five_hour', windowMinutes: 300 },
  { key: '3p-weekly', id: 'third_party_weekly', windowMinutes: 10_080 },
];

const defaultDependencies: ProviderPlanUsageServiceDependencies = {
  getHomeDirectory: () => os.homedir(),
  now: () => Date.now(),
  queryAntigravityUsage: queryAntigravityPlanUsage,
  queryClaudeUsage: queryClaudePlanUsage,
  probeClaudeUsage: probeClaudePlanUsage,
  queryCodexUsage: queryCodexPlanUsage,
  readClaudeRateLimitSnapshot: async (filePath) => {
    try {
      const raw = await fsp.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as AnyRecord;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.windows) || typeof parsed.recordedAt !== 'string') {
        return null;
      }
      const recordedAt = toIsoFromDateLike(parsed.recordedAt);
      if (!recordedAt) {
        return null;
      }
      const windows: PlanUsageWindow[] = [];
      for (const item of parsed.windows) {
        if (!item || typeof item !== 'object') continue;
        const entry = item as AnyRecord;
        const usedPercent = readFiniteNumber(entry.usedPercent);
        if (typeof entry.id !== 'string' || usedPercent === null) continue;
        const windowMinutes = entry.windowMinutes === null ? null : readFiniteNumber(entry.windowMinutes);
        windows.push({
          id: entry.id,
          windowMinutes,
          usedPercent: clampPercent(usedPercent),
          resetsAt: toIsoFromDateLike(entry.resetsAt),
        });
      }
      return windows.length > 0 ? { windows, recordedAt } : null;
    } catch {
      return null;
    }
  },
  writeClaudeRateLimitSnapshot: async (filePath, snapshot) => {
    try {
      await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      await fsp.writeFile(filePath, JSON.stringify(snapshot), 'utf8');
    } catch {
      // Snapshot persistence is best-effort and must never disrupt chat turns.
    }
  },
  readTextFileTail: async (filePath, maxBytes) => {
    const handle = await fsp.open(filePath, 'r');
    try {
      const { size } = await handle.stat();
      if (size <= maxBytes) {
        return { content: await handle.readFile({ encoding: 'utf8' }), isComplete: true };
      }

      const buffer = Buffer.alloc(maxBytes);
      await handle.read(buffer, 0, maxBytes, size - maxBytes);
      const content = buffer.toString('utf8');
      // Drop the partial first row (and any split multi-byte character with it).
      const firstNewline = content.indexOf('\n');
      return {
        content: firstNewline === -1 ? '' : content.slice(firstNewline + 1),
        isComplete: false,
      };
    } finally {
      await handle.close();
    }
  },
  readDirectory: (directoryPath) => fsp.readdir(directoryPath, { withFileTypes: true }),
  statMtimeMs: async (filePath) => (await fsp.stat(filePath)).mtimeMs,

};

function emptyResult(provider: string, status: PlanUsageStatus, message?: string): PlanUsageResult {
  return {
    provider,
    status,
    planName: null,
    windows: [],
    credits: null,
    source: null,
    fetchedAt: null,
    ...(message ? { message } : {}),
  };
}

function readFiniteNumber(value: unknown): number | null {
  const parsed = typeof value === 'string' && value.trim() === '' ? NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function toIsoFromEpochSeconds(value: unknown): string | null {
  const seconds = readFiniteNumber(value);
  return seconds === null ? null : new Date(seconds * 1000).toISOString();
}

function toIsoFromDateLike(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/** "pro" -> "Pro", "max_5x" -> "Max 5x". */
function formatPlanName(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  return raw
    .trim()
    .split(/[_\s-]+/)
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
    .join(' ');
}

/**
 * Used by the usage service/tests to normalize the CLI usage response windows.
 * Expired windows are omitted: a stale snapshot cannot prove the new usage is 0%.
 */
export function parseClaudeUsageBody(body: unknown, nowMs: number): PlanUsageWindow[] {
  if (!body || typeof body !== 'object') {
    return [];
  }

  const record = body as AnyRecord;
  const windows: PlanUsageWindow[] = [];
  for (const definition of CLAUDE_WINDOWS) {
    const entry = record[definition.key];
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const utilization = (entry as AnyRecord).utilization;
    const resetValue = (entry as AnyRecord).resets_at;
    const resetMs = typeof resetValue === 'string' ? Date.parse(resetValue) : NaN;
    if (typeof utilization !== 'number' || !Number.isFinite(utilization)
      || !Number.isFinite(resetMs) || resetMs <= nowMs || resetMs > 8.64e15) {
      continue;
    }
    windows.push({
      id: definition.id,
      windowMinutes: definition.windowMinutes,
      usedPercent: clampPercent(utilization),
      resetsAt: new Date(resetMs).toISOString(),
    });
  }
  return windows;
}

function normalizeClaudeRateLimitPercent(value: unknown, status?: unknown): number | null {
  if (status === 'rejected') {
    return 100;
  }
  const raw = readFiniteNumber(value);
  if (raw === null || raw < 0) {
    return null;
  }
  // Anthropic's unified rate-limit headers always report utilization as a
  // 0..1+ ratio (e.g. 0.14 = 14%, 1.02 = 102% when the window is exhausted).
  return Math.round(clampPercent(raw * 100) * 10) / 10;
}

function normalizeClaudeRateLimitReset(value: unknown): string | null {
  const seconds = readFiniteNumber(value);
  if (seconds !== null) {
    const ms = seconds * 1000;
    return Number.isFinite(ms) && ms <= 8.64e15 ? new Date(ms).toISOString() : null;
  }
  return toIsoFromDateLike(value);
}

function resolveSnapshotWindows(windows: PlanUsageWindow[], nowMs: number): PlanUsageWindow[] {
  return windows.map((window) => {
    const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    const expired = Number.isFinite(resetMs) && resetMs <= nowMs;
    return {
      ...window,
      usedPercent: expired ? 0 : clampPercent(window.usedPercent),
      resetsAt: expired ? null : window.resetsAt,
    };
  });
}

/**
 * Used by the usage service and its tests to normalize Claude SDK
 * `rate_limit_event` payloads (sourced from Anthropic response headers) into
 * CloudAgent's plan-usage window shape.
 */
export function parseClaudeRateLimitEvent(
  rateLimitInfo: unknown,
  nowMs: number,
  existingWindows: PlanUsageWindow[] = [],
): PlanUsageWindow[] {
  if (!rateLimitInfo || typeof rateLimitInfo !== 'object') {
    return [];
  }

  const record = rateLimitInfo as AnyRecord;
  const unified = record.unifiedWindows && typeof record.unifiedWindows === 'object'
    ? record.unifiedWindows as AnyRecord
    : null;

  if (unified) {
    const windows: PlanUsageWindow[] = [];
    for (const definition of CLAUDE_WINDOWS) {
      const entry = unified[definition.key];
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      const usedPercent = normalizeClaudeRateLimitPercent((entry as AnyRecord).utilization, (entry as AnyRecord).status);
      if (usedPercent === null) {
        continue;
      }
      const resetsAt = normalizeClaudeRateLimitReset((entry as AnyRecord).resetsAt ?? (entry as AnyRecord).resets_at);
      const resetMs = resetsAt ? Date.parse(resetsAt) : NaN;
      const expired = Number.isFinite(resetMs) && resetMs <= nowMs;
      windows.push({
        id: definition.id,
        windowMinutes: definition.windowMinutes,
        usedPercent: expired ? 0 : usedPercent,
        resetsAt: expired ? null : resetsAt,
      });
    }
    if (windows.length > 0) {
      return windows;
    }
  }

  // Fallback for single-window rate_limit_event payloads without unifiedWindows.
  const rateLimitType = typeof record.rateLimitType === 'string' ? record.rateLimitType : null;
  const matchedDefinition = rateLimitType ? CLAUDE_WINDOWS.find((item) => item.key === rateLimitType) : null;
  const usedPercent = normalizeClaudeRateLimitPercent(record.utilization, record.status);
  if (!matchedDefinition || usedPercent === null) {
    return [];
  }

  const resetsAt = normalizeClaudeRateLimitReset(record.resetsAt ?? record.resets_at);
  const resetMs = resetsAt ? Date.parse(resetsAt) : NaN;
  const expired = Number.isFinite(resetMs) && resetMs <= nowMs;
  const updatedWindow: PlanUsageWindow = {
    id: matchedDefinition.id,
    windowMinutes: matchedDefinition.windowMinutes,
    usedPercent: expired ? 0 : usedPercent,
    resetsAt: expired ? null : resetsAt,
  };

  const mergedById = new Map<string, PlanUsageWindow>(
    resolveSnapshotWindows(existingWindows, nowMs).map((window) => [window.id, window]),
  );
  mergedById.set(updatedWindow.id, updatedWindow);

  return CLAUDE_WINDOWS
    .map((definition) => mergedById.get(definition.id))
    .filter((window): window is PlanUsageWindow => Boolean(window));
}

/**
 * Used by this service and its tests to map Codex token_count rate_limits events.
 * A window whose reset time has already passed is reported as 0% used: the
 * logged percentage describes the old window.
 */
export function parseCodexRateLimits(
  rateLimits: AnyRecord,
  loggedAt: string | null,
  nowMs: number,
): PlanUsageResult {
  const windows: PlanUsageWindow[] = [];
  for (const [slot, id] of [['primary', 'primary'], ['secondary', 'secondary']] as const) {
    const entry = rateLimits[slot];
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const used = readFiniteNumber((entry as AnyRecord).used_percent);
    if (used === null) {
      continue;
    }
    const windowMinutes = readFiniteNumber((entry as AnyRecord).window_minutes);
    const resetsAt = toIsoFromEpochSeconds((entry as AnyRecord).resets_at);
    const expired = resetsAt !== null && Date.parse(resetsAt) <= nowMs;
    windows.push({
      id: windowMinutes === 10_080 ? 'weekly' : windowMinutes === 300 ? 'five_hour' : id,
      windowMinutes,
      usedPercent: expired ? 0 : clampPercent(used),
      resetsAt: expired ? null : resetsAt,
    });
  }

  const credits = rateLimits.credits && typeof rateLimits.credits === 'object'
    ? rateLimits.credits as AnyRecord
    : null;

  return {
    provider: 'codex',
    status: 'ok',
    planName: formatPlanName(rateLimits.plan_type),
    windows,
    credits: credits
      ? {
          balance: typeof credits.balance === 'string' || typeof credits.balance === 'number'
            ? String(credits.balance)
            : null,
          unlimited: credits.unlimited === true,
        }
      : null,
    source: 'session-log',
    fetchedAt: loggedAt,
  };
}

/**
 * Used by this service and its tests to map Antigravity CLI `statusLine`
 * `quota` buckets onto CloudAgent's used-percentage window shape (matching
 * Codex and Claude Code).
 */
export function parseAntigravityQuota(
  payload: AntigravityPlanUsagePayload,
  fetchedAt: string | null,
  nowMs: number,
): PlanUsageResult {
  const quota = payload.quota ?? {};
  const windows: PlanUsageWindow[] = [];
  const handledKeys = new Set<string>();

  const pushBucket = (key: string, id: string, windowMinutes: number | null) => {
    const entry = quota[key];
    if (!entry || typeof entry !== 'object' || entry.disabled === true) {
      return;
    }
    const remaining = readFiniteNumber(entry.remaining_fraction);
    if (remaining === null) {
      return;
    }
    const rawResetIso = toIsoFromDateLike(entry.reset_time);
    const resetMs = rawResetIso ? Date.parse(rawResetIso) : NaN;
    const isSentinelEpoch = Number.isFinite(resetMs) && resetMs <= ANTIGRAVITY_EPOCH_SENTINEL_MS;
    const isValidReset = Number.isFinite(resetMs) && !isSentinelEpoch && resetMs <= 8.64e15;
    const expired = isValidReset && resetMs <= nowMs;
    const usedPercent = expired
      ? 0
      : Math.round(clampPercent((1 - remaining) * 100) * 10) / 10;

    windows.push({
      id,
      windowMinutes,
      usedPercent,
      resetsAt: isValidReset && !expired ? rawResetIso : null,
    });
  };

  for (const definition of ANTIGRAVITY_WINDOWS) {
    handledKeys.add(definition.key);
    pushBucket(definition.key, definition.id, definition.windowMinutes);
  }

  for (const key of Object.keys(quota)) {
    if (handledKeys.has(key)) {
      continue;
    }
    const inferredMinutes = key.endsWith('-5h') ? 300 : key.endsWith('-weekly') ? 10_080 : null;
    pushBucket(key, key, inferredMinutes);
  }

  return {
    provider: 'antigravity',
    status: windows.length > 0 ? 'ok' : 'unsupported',
    planName: formatPlanName(payload.plan_tier),
    windows,
    credits: null,
    source: 'cli',
    fetchedAt,
  };
}

/** Used by the provider route singleton and isolated usage tests. */
export function createProviderPlanUsageService(
  overrides: Partial<ProviderPlanUsageServiceDependencies> = {},
) {
  const dependencies = { ...defaultDependencies, ...overrides };
  // Reopening the panel shares successful results for five minutes after completion.
  let claudeCache: { result: PlanUsageResult; expiresAt: number } | null = null;
  // Concurrent cache misses share one CLI process.
  let claudeInFlight: { promise: Promise<PlanUsageResult>; allowProbeFallback: boolean } | null = null;
  // Latest Claude rate_limit_event snapshot observed from chat turns or a probe.
  let claudeRateLimitSnapshot: ClaudeRateLimitSnapshot | null = null;
  let claudeSnapshotLoaded = false;

  const getClaudeSnapshotPath = () => path.join(dependencies.getHomeDirectory(), '.cloudcli', 'claude-rate-limit-snapshot.json');

  async function loadClaudeRateLimitSnapshot(): Promise<ClaudeRateLimitSnapshot | null> {
    if (!claudeSnapshotLoaded) {
      claudeSnapshotLoaded = true;
      const diskSnapshot = await dependencies.readClaudeRateLimitSnapshot(getClaudeSnapshotPath());
      if (!claudeRateLimitSnapshot && diskSnapshot) {
        claudeRateLimitSnapshot = diskSnapshot;
      }
    }
    return claudeRateLimitSnapshot;
  }

  function recordClaudeRateLimitEvent(rateLimitInfo: unknown): PlanUsageWindow[] {
    const now = dependencies.now();
    const windows = parseClaudeRateLimitEvent(rateLimitInfo, now, claudeRateLimitSnapshot?.windows ?? []);
    if (windows.length === 0) {
      return [];
    }
    const snapshot: ClaudeRateLimitSnapshot = {
      windows,
      recordedAt: new Date(now).toISOString(),
    };
    claudeRateLimitSnapshot = snapshot;
    claudeSnapshotLoaded = true;
    void dependencies.writeClaudeRateLimitSnapshot(getClaudeSnapshotPath(), snapshot);
    return windows;
  }

  function buildClaudeSnapshotResult(
    snapshot: ClaudeRateLimitSnapshot,
    nowMs: number,
    message?: string,
  ): PlanUsageResult {
    return {
      ...emptyResult('claude', 'ok', message),
      windows: resolveSnapshotWindows(snapshot.windows, nowMs),
      source: 'session-log',
      fetchedAt: snapshot.recordedAt,
    };
  }

  function isTimeoutError(error: unknown): boolean {
    return error instanceof AppError
      && (error.code === 'CLAUDE_USAGE_TIMEOUT' || error.code === 'CLAUDE_CONTROL_TIMEOUT');
  }

  async function fetchClaudePlanUsage(forceRefresh: boolean, allowProbeFallback: boolean): Promise<PlanUsageResult> {
    let fallbackStatus: PlanUsageStatus = 'unsupported';
    let planName: string | null = null;

    try {
      const usage = await dependencies.queryClaudeUsage();
      planName = formatPlanName(usage.subscription_type);
      const now = dependencies.now();
      const windows = parseClaudeUsageBody(usage.rate_limits, now);
      if (usage.rate_limits_available && windows.length > 0) {
        return {
          ...emptyResult('claude', 'ok'),
          planName,
          windows,
          source: 'cli',
          fetchedAt: new Date(now).toISOString(),
        };
      }
    } catch (error) {
      // Do not surface CLI stderr or credential-related errors verbatim to the UI.
      fallbackStatus = isTimeoutError(error) ? 'timeout' : 'error';
    }

    const snapshot = await loadClaudeRateLimitSnapshot();
    const now = dependencies.now();

    if (allowProbeFallback) {
      const snapshotAgeMs = snapshot ? now - Date.parse(snapshot.recordedAt) : Infinity;
      if (!forceRefresh && snapshot && snapshot.windows.length > 0 && snapshotAgeMs < PLAN_USAGE_CACHE_MS) {
        return { ...buildClaudeSnapshotResult(snapshot, now), planName };
      }

      try {
        const probeInfo = await dependencies.probeClaudeUsage();
        const probeNow = dependencies.now();
        const probeWindows = recordClaudeRateLimitEvent(probeInfo);
        if (probeWindows.length > 0) {
          return {
            ...emptyResult('claude', 'ok'),
            planName,
            windows: probeWindows,
            source: 'cli',
            fetchedAt: new Date(probeNow).toISOString(),
          };
        }
      } catch (error) {
        if (snapshot && snapshot.windows.length > 0) {
          return {
            ...buildClaudeSnapshotResult(
              snapshot,
              dependencies.now(),
              'Live quota probe failed; showing the last recorded session data.',
            ),
            planName,
          };
        }
        return emptyResult('claude', isTimeoutError(error) ? 'timeout' : 'error');
      }
    }

    if (snapshot && snapshot.windows.length > 0) {
      return {
        ...buildClaudeSnapshotResult(snapshot, dependencies.now()),
        planName,
      };
    }

    if (fallbackStatus !== 'unsupported') {
      return emptyResult('claude', fallbackStatus);
    }

    return {
      ...emptyResult('claude', 'unsupported'),
      planName,
      source: 'cli',
      fetchedAt: new Date(dependencies.now()).toISOString(),
    };
  }

  function getClaudePlanUsage(forceRefresh: boolean, allowProbeFallback: boolean): Promise<PlanUsageResult> {
    if (!forceRefresh && claudeCache && dependencies.now() < claudeCache.expiresAt) {
      return Promise.resolve(claudeCache.result);
    }
    claudeCache = null;
    if (!claudeInFlight || (allowProbeFallback && !claudeInFlight.allowProbeFallback)) {
      const request = fetchClaudePlanUsage(forceRefresh, allowProbeFallback)
        .then(result => {
          // Only live CLI/probe results enter the five-minute cache so fresh
          // passive rate_limit_event updates from new chats show up immediately.
          if (result.status === 'ok' && result.source === 'cli') {
            claudeCache = { result, expiresAt: dependencies.now() + PLAN_USAGE_CACHE_MS };
          }
          return result;
        })
        .finally(() => {
          if (claudeInFlight?.promise === request) {
            claudeInFlight = null;
          }
        });
      claudeInFlight = { promise: request, allowProbeFallback };
    }
    return claudeInFlight.promise;
  }

  // Codex uses the same five-minute policy, but only live results enter cache.
  let codexCache: { result: PlanUsageResult; expiresAt: number } | null = null;
  let codexInFlight: Promise<PlanUsageResult> | null = null;
  function getLiveCodexPlanUsage(forceRefresh: boolean): Promise<PlanUsageResult> {
    if (!forceRefresh && codexCache && dependencies.now() < codexCache.expiresAt) return Promise.resolve(codexCache.result);
    codexCache = null;
    codexInFlight ??= (async () => {
      try {
        const limits = await dependencies.queryCodexUsage();
        const now = dependencies.now();
        const result = parseCodexRateLimits(limits, new Date(now).toISOString(), now);
        if (!result.windows.length) throw new Error('Codex returned no quota windows.');
        result.source = 'cli';
        codexCache = { result, expiresAt: now + PLAN_USAGE_CACHE_MS };
        return result;
      } catch (error) {
        const fallback = await getCodexPlanUsage();
        if (fallback.status === 'ok') return { ...fallback, message: 'Live quota query failed; showing the last recorded session data.' };
        return emptyResult('codex', error instanceof AppError && error.code === 'CODEX_USAGE_TIMEOUT' ? 'timeout' : 'error');
      }
    })().finally(() => { codexInFlight = null; });
    return codexInFlight;
  }

  /** Session files newest-first by mtime, walking the date-partitioned tree. */
  async function listCodexSessionFiles(directoryPath: string): Promise<Array<{ file: string; mtimeMs: number }>> {
    let entries: Dirent[];
    try {
      entries = await dependencies.readDirectory(directoryPath);
    } catch {
      return [];
    }

    const files: Array<{ file: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      const entryPath = path.join(directoryPath, entry.name);
      if (entry.isDirectory()) {
        files.push(...await listCodexSessionFiles(entryPath));
      } else if (entry.name.endsWith('.jsonl')) {
        try {
          files.push({ file: entryPath, mtimeMs: await dependencies.statMtimeMs(entryPath) });
        } catch {
          // The file vanished between listing and stat.
        }
      }
    }
    return files;
  }

  async function getCodexPlanUsage(): Promise<PlanUsageResult> {
    const sessionsRoot = path.join(dependencies.getHomeDirectory(), '.codex', 'sessions');
    const files = (await listCodexSessionFiles(sessionsRoot))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, CODEX_MAX_FILES_SCANNED);

    if (files.length === 0) {
      return emptyResult('codex', 'unsupported', 'No Codex session has recorded usage limits yet.');
    }

    for (const { file } of files) {
      let tail: FileTail;
      try {
        tail = await dependencies.readTextFileTail(file, CODEX_LOG_TAIL_BYTES);
      } catch {
        continue;
      }

      const lines = tail.content.split('\n');
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        if (!lines[index].includes('"rate_limits"')) {
          continue;
        }
        try {
          const entry = JSON.parse(lines[index]) as AnyRecord;
          const rateLimits = entry.payload?.rate_limits;
          if (entry.payload?.type === 'token_count' && rateLimits && typeof rateLimits === 'object') {
            const result = parseCodexRateLimits(
              rateLimits as AnyRecord,
              toIsoFromDateLike(entry.timestamp),
              dependencies.now(),
            );
            if (result.windows.length > 0) {
              return result;
            }
          }
        } catch {
          // The last line may still be mid-write.
        }
      }
    }

    return emptyResult('codex', 'unsupported', 'No Codex session has recorded usage limits yet.');
  }

  // Antigravity uses the same five-minute cache and in-flight coalescing so
  // repeated panel opens never re-spawn the CLI.
  let antigravityCache: { result: PlanUsageResult; expiresAt: number } | null = null;
  let antigravityInFlight: Promise<PlanUsageResult> | null = null;
  async function fetchAntigravityPlanUsage(): Promise<PlanUsageResult> {
    try {
      const payload = await dependencies.queryAntigravityUsage();
      const now = dependencies.now();
      return parseAntigravityQuota(payload, new Date(now).toISOString(), now);
    } catch (error) {
      return emptyResult(
        'antigravity',
        error instanceof AppError && error.code === 'ANTIGRAVITY_USAGE_TIMEOUT' ? 'timeout' : 'error',
      );
    }
  }
  function getAntigravityPlanUsage(forceRefresh: boolean): Promise<PlanUsageResult> {
    if (!forceRefresh && antigravityCache && dependencies.now() < antigravityCache.expiresAt) {
      return Promise.resolve(antigravityCache.result);
    }
    antigravityCache = null;
    antigravityInFlight ??= fetchAntigravityPlanUsage()
      .then((result) => {
        if (result.status === 'ok') {
          antigravityCache = { result, expiresAt: dependencies.now() + PLAN_USAGE_CACHE_MS };
        }
        return result;
      })
      .finally(() => { antigravityInFlight = null; });
    return antigravityInFlight;
  }

  return {
    recordClaudeRateLimitEvent,
    async getPlanUsage(
      provider: string,
      { forceRefresh = false, allowProbeFallback = false } = {},
    ): Promise<PlanUsageResult> {
      if (provider === 'claude') {
        return getClaudePlanUsage(forceRefresh, allowProbeFallback);
      }
      if (provider === 'codex') {
        return getLiveCodexPlanUsage(forceRefresh);
      }
      if (provider === 'antigravity') {
        return getAntigravityPlanUsage(forceRefresh);
      }
      if (provider === 'cursor' || provider === 'opencode') {
        return emptyResult(provider, 'unsupported', 'Plan usage is not available for this provider.');
      }
      throw new AppError(`Unsupported provider "${provider}".`, {
        code: 'UNSUPPORTED_PROVIDER',
        statusCode: 400,
      });
    },
  };
}

/** Used by Providers routes to serve CLI quota data. */
export const providerPlanUsageService = createProviderPlanUsageService();
