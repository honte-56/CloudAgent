import os from 'node:os';
import path from 'node:path';

import { AntigravityAcpClient } from '@/modules/providers/list/antigravity/antigravity-acp.client.js';
import { resolveAntigravityTranscriptPath } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import type { IProviderFork } from '@/shared/interfaces.js';
import { AppError, sanitizeLeafDirectoryName } from '@/shared/utils.js';

const FORK_RPC_TIMEOUT_MS = 30_000;

type ForkClientLike = {
  initialize(timeoutMs?: number): Promise<unknown>;
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): void;
};

/**
 * Branches an Antigravity conversation via `agy acp`'s native `session/fork`
 * RPC.
 *
 * ACP `session/fork` clones the full conversation state into a new resumable
 * session id and does not accept a mid-transcript cut point, so callers must
 * omit `upToAnchorId` (whole-session fork from the sidebar).
 */
export class AntigravityForkProvider implements IProviderFork {
  constructor(
    private readonly createClient: (cwd: string) => ForkClientLike = (cwd) =>
      new AntigravityAcpClient({ cwd }),
    private readonly resolveTranscriptPath: (providerSessionId: string) => Promise<string | null> =
      resolveAntigravityTranscriptPath,
  ) {}

  async forkSession(input: {
    providerSessionId: string;
    jsonlPath: string;
    projectPath: string;
    upToAnchorId?: string;
    title?: string;
  }): Promise<{ providerSessionId: string; jsonlPath: string }> {
    if (input.upToAnchorId) {
      throw new AppError('Antigravity 目前仅支持从侧边栏分支整个会话，暂不支持从中间消息截断分支。', {
        code: 'FORK_POINT_NOT_SUPPORTED',
        statusCode: 409,
      });
    }

    const cwd = input.projectPath?.trim() || os.tmpdir();
    const client = this.createClient(cwd);
    try {
      await client.initialize(FORK_RPC_TIMEOUT_MS);
      const result = await client.call(
        'session/fork',
        {
          sessionId: input.providerSessionId,
          cwd,
          mcpServers: [],
        },
        FORK_RPC_TIMEOUT_MS,
      );

      const forkedSessionId = typeof result?.sessionId === 'string' ? result.sessionId.trim() : '';
      if (!forkedSessionId) {
        throw new AppError('Antigravity session/fork did not return a new sessionId.', {
          code: 'FORK_FAILED',
          statusCode: 502,
        });
      }

      const existingTranscriptPath = await this.resolveTranscriptPath(forkedSessionId);
      const safeId = sanitizeLeafDirectoryName(forkedSessionId, 'antigravity session id');
      const fallbackTranscriptPath = path.join(
        os.homedir(),
        '.gemini',
        'antigravity-cli',
        'brain',
        safeId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );

      return {
        providerSessionId: forkedSessionId,
        jsonlPath: existingTranscriptPath ?? fallbackTranscriptPath,
      };
    } finally {
      client.close();
    }
  }
}
