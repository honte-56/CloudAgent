import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import { AppError, resolveClaudeCodeExecutablePath } from '@/shared/index.js';
import { queryClaudeControl } from '@/modules/providers/services/claude-control-query.service.js';

const CLAUDE_USAGE_PROBE_MODEL = 'claude-haiku-4-5-20251001';
const CLAUDE_USAGE_PROBE_TIMEOUT_MS = 20_000;

/** Used by Providers' usage reader and tests to query the CLI without sending a prompt. */
export async function queryClaudePlanUsage(options: {
  createQuery?: typeof query;
  timeoutMs?: number;
} = {}): Promise<SDKControlGetUsageResponse> {
  return queryClaudeControl(
    (instance) => instance.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
    options,
  );
}

/**
 * Used by Providers' usage reader and tests as an opt-in fallback when the
 * claude.ai usage endpoint is unavailable (e.g. long-lived OAuth tokens
 * without profile scope). Runs a minimal single-turn Haiku request solely to
 * capture the `rate_limit_event` emitted from Anthropic's response headers.
 */
export async function probeClaudePlanUsage(options: {
  createQuery?: typeof query;
  timeoutMs?: number;
} = {}): Promise<unknown | null> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-usage-probe-'));
  let instance: ReturnType<typeof query> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    instance = (options.createQuery ?? query)({
      prompt: 'Reply with OK',
      options: {
        cwd,
        env: { ...process.env },
        model: CLAUDE_USAGE_PROBE_MODEL,
        maxTurns: 1,
        pathToClaudeCodeExecutable: resolveClaudeCodeExecutablePath(),
        settingSources: ['user'],
        settings: { disableAllHooks: true },
        tools: [],
        mcpServers: {},
        strictMcpConfig: true,
        persistSession: false,
        stderr: () => {},
      },
    });
    const activeInstance = instance;
    const readRateLimitEvent = async (): Promise<unknown | null> => {
      for await (const message of activeInstance) {
        if (message && typeof message === 'object' && message.type === 'rate_limit_event' && 'rate_limit_info' in message) {
          return message.rate_limit_info ?? null;
        }
      }
      return null;
    };
    return await Promise.race([
      readRateLimitEvent(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new AppError('Claude usage probe timed out.', {
          code: 'CLAUDE_USAGE_TIMEOUT',
          statusCode: 504,
        })), options.timeoutMs ?? CLAUDE_USAGE_PROBE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    try { instance?.close(); }
    finally { await rm(cwd, { recursive: true, force: true }); }
  }
}
