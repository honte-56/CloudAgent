import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import pty, { type IPty } from 'node-pty';

import { getCachedAntigravityPlanTier } from '@/modules/providers/list/antigravity/antigravity-models.provider.js';
import type { AnyRecord } from '@/shared/index.js';
import {
  AppError,
  readObjectRecord,
  readOptionalString,
  resolveAntigravityExecutablePath,
} from '@/shared/index.js';

export type AntigravityQuotaBucket = {
  remaining_fraction?: unknown;
  remaining_amount?: unknown;
  reset_time?: unknown;
  reset_in_seconds?: unknown;
  disabled?: unknown;
};

export type AntigravityPlanUsagePayload = {
  plan_tier: string | null;
  quota: Record<string, AntigravityQuotaBucket>;
};

type PtySpawner = (
  file: string,
  args: string[],
  options: {
    name: string;
    cols: number;
    rows: number;
    cwd: string;
    env: Record<string, string>;
  },
) => Pick<IPty, 'kill' | 'onExit'>;

const DEFAULT_USAGE_TIMEOUT_MS = 15_000;
const STATUSLINE_POLL_INTERVAL_MS = 150;

const CAPTURE_SCRIPT = [
  'import fs from "node:fs";',
  'const target = process.argv[2];',
  'const tmp = `${target}.tmp`;',
  'const raw = fs.readFileSync(0, "utf8");',
  'if (raw.trim()) {',
  '  fs.writeFileSync(tmp, raw, "utf8");',
  '  fs.renameSync(tmp, target);',
  '}',
  '',
].join('\n');

function buildHeadlessAntigravityEnv(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === 'string') {
      env[key] = value;
    }
  }
  // Headless Linux services lack a D-Bus keyring; match AntigravityAcpClient so
  // `agy` reuses its file-based token store without prompting for login.
  if (process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY && !env.SSH_CONNECTION) {
    env.SSH_CONNECTION = '127.0.0.1 0 127.0.0.1 22';
  }
  return env;
}

function parseCapturedStatusLine(raw: string): AntigravityPlanUsagePayload | null {
  let parsed: AnyRecord | null = null;
  try {
    parsed = readObjectRecord(JSON.parse(raw));
  } catch {
    return null;
  }
  const quotaRecord = readObjectRecord(parsed?.quota);
  if (!quotaRecord || Object.keys(quotaRecord).length === 0) {
    return null;
  }
  const quota: Record<string, AntigravityQuotaBucket> = {};
  for (const [bucketId, entry] of Object.entries(quotaRecord)) {
    const bucket = readObjectRecord(entry);
    if (bucket) {
      quota[bucketId] = bucket as AntigravityQuotaBucket;
    }
  }
  if (Object.keys(quota).length === 0) {
    return null;
  }
  return {
    plan_tier: readOptionalString(parsed?.plan_tier) ?? getCachedAntigravityPlanTier(),
    quota,
  };
}

/**
 * Queries Antigravity account quota via the official `agy` CLI's ephemeral
 * `--settings` + `statusLine` JSON hook without modifying `settings.json` or
 * sending any model prompt.
 *
 * Used by `provider-plan-usage.service.ts` and plan-usage unit tests.
 */
export async function queryAntigravityPlanUsage(options: {
  spawnPty?: PtySpawner;
  timeoutMs?: number;
  executablePath?: string;
  environment?: NodeJS.ProcessEnv;
} = {}): Promise<AntigravityPlanUsagePayload> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-agy-usage-'));
  const scriptPath = path.join(tempDir, 'capture.mjs');
  const outputPath = path.join(tempDir, 'statusline.json');
  const settingsPath = path.join(tempDir, 'settings.json');

  let proc: Pick<IPty, 'kill' | 'onExit'> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    await writeFile(scriptPath, CAPTURE_SCRIPT, 'utf8');
    const command = `"${process.execPath}" "${scriptPath}" "${outputPath}"`;
    await writeFile(
      settingsPath,
      JSON.stringify({
        statusLine: {
          type: 'command',
          enabled: true,
          command,
        },
      }),
      'utf8',
    );

    const env = buildHeadlessAntigravityEnv(options.environment ?? process.env);
    const executable = options.executablePath ?? resolveAntigravityExecutablePath(env);
    const spawner: PtySpawner = options.spawnPty ?? ((file, args, spawnOptions) => pty.spawn(file, args, spawnOptions));

    return await new Promise<AntigravityPlanUsagePayload>((resolve, reject) => {
      let settled = false;
      const finish = (error: Error | null, value?: AntigravityPlanUsagePayload) => {
        if (settled) {
          return;
        }
        settled = true;
        if (pollTimer) {
          clearInterval(pollTimer);
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
        }
        if (error) {
          reject(error);
        } else {
          resolve(value!);
        }
      };

      const tryReadOutput = async (): Promise<boolean> => {
        try {
          const raw = await readFile(outputPath, 'utf8');
          const parsed = parseCapturedStatusLine(raw);
          if (parsed) {
            finish(null, parsed);
            return true;
          }
        } catch {
          // File has not been written yet; wait for the next statusLine tick.
        }
        return false;
      };

      try {
        proc = spawner(executable, ['--settings', settingsPath], {
          name: 'xterm-256color',
          cols: 100,
          rows: 30,
          cwd: tempDir,
          env,
        });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      proc.onExit(() => {
        void tryReadOutput().then((found) => {
          if (!found) {
            finish(new AppError('Antigravity quota is unavailable.', {
              code: 'ANTIGRAVITY_USAGE_UNAVAILABLE',
              statusCode: 503,
            }));
          }
        });
      });

      pollTimer = setInterval(() => {
        void tryReadOutput();
      }, STATUSLINE_POLL_INTERVAL_MS);

      timeoutTimer = setTimeout(() => {
        finish(new AppError('Antigravity usage query timed out.', {
          code: 'ANTIGRAVITY_USAGE_TIMEOUT',
          statusCode: 504,
        }));
      }, options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS);
    });
  } finally {
    if (pollTimer) {
      clearInterval(pollTimer);
    }
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
    }
    try {
      proc?.kill();
    } catch {
      // Ignore already-exited PTY process.
    }
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
