import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import type { IProviderAuth } from '@/shared/interfaces.js';
import type { CliVersionProbe, ProviderAuthStatus } from '@/shared/types.js';
import {
  probeCliVersion,
  readObjectRecord,
  readOptionalString,
  resolveAntigravityExecutablePath,
} from '@/shared/index.js';

const execFileAsync = promisify(execFile);
const CLI_AUTH_CACHE_TTL_MS = 30_000;
const CLI_AUTH_PROBE_TIMEOUT_MS = 4_000;

type AntigravityCredentialsStatus = {
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
};

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Used by the provider registry and CLI settings to report Antigravity CLI
 * (`agy`) availability and credential state.
 */
export class AntigravityProviderAuth implements IProviderAuth {
  private cachedCliAuth: { authenticated: boolean; expiresAt: number } | null = null;

  checkInstalled(): CliVersionProbe {
    try {
      return probeCliVersion(resolveAntigravityExecutablePath());
    } catch {
      return { installed: false, exitCode: null, version: null };
    }
  }

  async getStatus(): Promise<ProviderAuthStatus> {
    const { installed, version: installedVersion } = this.checkInstalled();
    const credentials = await this.checkCredentials(installed);

    return {
      installed,
      provider: 'antigravity',
      installedVersion,
      authenticated: credentials.authenticated,
      email: credentials.email,
      method: credentials.method,
      error: credentials.authenticated ? undefined : credentials.error || 'Not authenticated',
    };
  }

  private async probeCliAuthenticated(): Promise<boolean> {
    const now = Date.now();
    if (this.cachedCliAuth && now < this.cachedCliAuth.expiresAt) {
      return this.cachedCliAuth.authenticated;
    }

    const env = process.platform === 'linux'
      && !process.env.DISPLAY
      && !process.env.WAYLAND_DISPLAY
      && !process.env.SSH_CONNECTION
      ? { ...process.env, SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 22' }
      : process.env;

    try {
      await execFileAsync(resolveAntigravityExecutablePath(), ['models'], {
        timeout: CLI_AUTH_PROBE_TIMEOUT_MS,
        env,
      });
      this.cachedCliAuth = { authenticated: true, expiresAt: now + CLI_AUTH_CACHE_TTL_MS };
      return true;
    } catch {
      this.cachedCliAuth = { authenticated: false, expiresAt: now + CLI_AUTH_CACHE_TTL_MS };
      return false;
    }
  }

  private async checkCredentials(installed: boolean): Promise<AntigravityCredentialsStatus> {
    const geminiDir = path.join(os.homedir(), '.gemini');

    try {
      const accountsPath = path.join(geminiDir, 'google_accounts.json');
      const accountsRaw = await readFile(accountsPath, 'utf8');
      const parsed = readObjectRecord(JSON.parse(accountsRaw));
      const activeEmail = readOptionalString(parsed?.active);
      if (activeEmail) {
        return {
          authenticated: true,
          email: activeEmail,
          method: 'google_oauth',
        };
      }
    } catch {
      // Check other credential locations below.
    }

    if (
      await fileExists(path.join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'))
      || await fileExists(path.join(geminiDir, 'oauth_creds.json'))
    ) {
      return {
        authenticated: true,
        email: 'Google OAuth',
        method: 'google_oauth',
      };
    }

    try {
      const settingsPath = path.join(geminiDir, 'antigravity-cli', 'settings.json');
      const settingsRaw = await readFile(settingsPath, 'utf8');
      const settings = readObjectRecord(JSON.parse(settingsRaw));
      if (settings && (readOptionalString(settings.authType) || readOptionalString(settings.modelProvider))) {
        return {
          authenticated: true,
          email: readOptionalString(settings.email) ?? 'Antigravity CLI',
          method: 'cli_settings',
        };
      }
    } catch {
      // Fall through to environment API key check.
    }

    const envKey = process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim();
    if (envKey) {
      return {
        authenticated: true,
        email: process.env.GEMINI_API_KEY?.trim() ? 'GEMINI_API_KEY' : 'GOOGLE_API_KEY',
        method: 'api_key',
      };
    }

    if (installed && await this.probeCliAuthenticated()) {
      return {
        authenticated: true,
        email: 'Antigravity Account',
        method: 'agy_cli',
      };
    }

    return {
      authenticated: false,
      email: null,
      method: null,
      error: 'Antigravity CLI not authenticated. Run `agy` in terminal to sign in.',
    };
  }
}
