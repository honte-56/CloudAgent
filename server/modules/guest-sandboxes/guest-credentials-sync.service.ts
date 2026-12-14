import fs from 'node:fs';
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import toml from '@iarna/toml';

import type { GuestSandboxProvider } from '@/shared/index.js';
import {
  resolveAntigravityExecutablePath,
  resolveClaudeCodeExecutablePath,
  resolveCodexExecutablePath,
} from '@/shared/index.js';

const ALL_GUEST_PROVIDERS: GuestSandboxProvider[] = ['claude', 'codex', 'antigravity'];

type SyncGuestCredentialsOptions = {
  hostHomeDir?: string;
  guestHomeDir: string;
  guestUsername: string;
  allowedProviders: GuestSandboxProvider[];
};

type SyncGuestCredentialsResult = {
  syncedProviders: GuestSandboxProvider[];
  syncedFiles: string[];
};

function resolveExecutableOnPath(command: string, hostHomeDir: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) {
    return null;
  }

  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\');
  const candidates = hasSeparator
    ? [trimmed]
    : [
        ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean),
        path.join(hostHomeDir, '.local', 'bin'),
        path.join(hostHomeDir, '.antigravity', 'bin'),
        path.join(hostHomeDir, '.gemini', 'antigravity-cli', 'bin'),
      ].map((dir) => path.join(dir, trimmed));

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    try {
      const resolved = fs.realpathSync(candidate);
      fs.accessSync(resolved, fs.constants.X_OK);
      if (fs.statSync(resolved).isFile()) {
        return resolved;
      }
    } catch {
      // Keep scanning fallback directories.
    }
  }
  return null;
}

/**
 * Used by Guest Sandboxes docker and overview services to resolve a provider
 * CLI symlink to its concrete host executable path for read-only bind mounts.
 */
export function resolveHostProviderBinary(
  provider: GuestSandboxProvider,
  hostHomeDir = os.homedir(),
): string | null {
  try {
    const command = provider === 'claude'
      ? resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH) || 'claude'
      : provider === 'codex'
        ? resolveCodexExecutablePath()
        : resolveAntigravityExecutablePath();
    return resolveExecutableOnPath(command, hostHomeDir);
  } catch {
    return null;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await readFile(filePath);
    return true;
  } catch {
    return false;
  }
}

async function copyFileWithMode(sourcePath: string, destinationPath: string, mode: number): Promise<boolean> {
  try {
    await mkdir(path.dirname(destinationPath), { recursive: true, mode: 0o700 });
    await copyFile(sourcePath, destinationPath);
    await chmod(destinationPath, mode);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

async function removeIfExists(filePath: string): Promise<void> {
  await rm(filePath, { force: true }).catch(() => undefined);
}

function readPlainObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Strips host-specific paths, hooks, and statusline scripts from Claude
 * settings while preserving model defaults and API env overrides.
 */
function sanitizeClaudeSettings(raw: string): string | null {
  try {
    const parsed = readPlainObject(JSON.parse(raw));
    if (!parsed) {
      return null;
    }

    const sanitized: Record<string, unknown> = {};
    const omittedKeys = new Set([
      'hooks',
      'statusLine',
      'additionalDirectories',
      'enabledPlugins',
      'extraKnownMarketplaces',
    ]);

    for (const [key, value] of Object.entries(parsed)) {
      if (!omittedKeys.has(key)) {
        sanitized[key] = value;
      }
    }

    return `${JSON.stringify(sanitized, null, 2)}\n`;
  } catch {
    return null;
  }
}

/**
 * Keeps only account onboarding state and OAuth account metadata from
 * `~/.claude.json`, omitting host project histories and trust lists.
 */
async function syncSanitizedClaudeStateFile(hostHomeDir: string, guestHomeDir: string): Promise<boolean> {
  const hostStatePath = path.join(hostHomeDir, '.claude.json');
  const guestStatePath = path.join(guestHomeDir, '.claude.json');

  let existingGuestState: Record<string, unknown> = {};
  try {
    const existingRaw = await readFile(guestStatePath, 'utf8');
    existingGuestState = readPlainObject(JSON.parse(existingRaw)) ?? {};
  } catch {
    // First-time seed.
  }

  let hostOauthAccount: unknown;
  try {
    const hostRaw = await readFile(hostStatePath, 'utf8');
    const parsedHost = readPlainObject(JSON.parse(hostRaw));
    if (parsedHost && 'oauthAccount' in parsedHost) {
      hostOauthAccount = parsedHost.oauthAccount;
    }
  } catch {
    // Host may authenticate via API key or .credentials.json alone.
  }

  const nextState: Record<string, unknown> = {
    ...existingGuestState,
    hasCompletedOnboarding: true,
    numStartups: typeof existingGuestState.numStartups === 'number' ? existingGuestState.numStartups : 1,
    ...(hostOauthAccount !== undefined ? { oauthAccount: hostOauthAccount } : {}),
  };

  await writeFile(guestStatePath, `${JSON.stringify(nextState, null, 2)}\n`, { mode: 0o600 });
  return true;
}

/**
 * Strips host `[projects.*]` trust entries from Codex `config.toml` so host
 * filesystem paths are never exposed inside the guest container.
 */
function sanitizeCodexConfigToml(raw: string): string {
  try {
    const parsed = toml.parse(raw) as Record<string, unknown>;
    delete parsed.projects;
    return toml.stringify(parsed as toml.JsonMap);
  } catch {
    // Fallback line filter if the host TOML uses newer syntax not parsed by @iarna/toml.
    const lines = raw.split(/\r?\n/);
    const kept: string[] = [];
    let skippingProjectsSection = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^\[/.test(trimmed)) {
        skippingProjectsSection = /^\[projects(\.|\]|\s)/.test(trimmed);
      }
      if (!skippingProjectsSection) {
        kept.push(line);
      }
    }
    return `${kept.join('\n').trimEnd()}\n`;
  }
}

async function ensureDefaultGuestGitConfig(guestHomeDir: string, guestUsername: string): Promise<void> {
  const gitConfigPath = path.join(guestHomeDir, '.gitconfig');
  if (await pathExists(gitConfigPath)) {
    return;
  }

  const safeName = guestUsername.replace(/[\r\n]/g, '').trim() || 'guest';
  const content = [
    '[user]',
    `\tname = ${safeName}`,
    `\temail = ${safeName}@guest.local`,
    '[safe]',
    '\tdirectory = *',
    '',
  ].join('\n');
  await writeFile(gitConfigPath, content, { mode: 0o644 });
}

/**
 * Used by Guest Sandboxes service to inspect which mirrorable provider CLIs are
 * currently installed on the host.
 */
export function detectHostAvailableProviders(hostHomeDir = os.homedir()): GuestSandboxProvider[] {
  return ALL_GUEST_PROVIDERS.filter((provider) => resolveHostProviderBinary(provider, hostHomeDir) !== null);
}

/**
 * Used by Guest Sandboxes service to mirror only sanitized auth/config files
 * for allowed providers into a guest container's isolated home directory.
 *
 * Host conversation histories (`projects/`, `sessions/`, `brain/`), global
 * instruction files, SSH keys, and GitHub CLI credentials are never copied.
 */
export async function syncGuestProviderCredentials(
  options: SyncGuestCredentialsOptions,
): Promise<SyncGuestCredentialsResult> {
  const hostHomeDir = options.hostHomeDir ?? os.homedir();
  const { guestHomeDir, guestUsername } = options;
  const allowedSet = new Set<GuestSandboxProvider>(
    options.allowedProviders.filter((provider) => ALL_GUEST_PROVIDERS.includes(provider)),
  );

  await mkdir(guestHomeDir, { recursive: true, mode: 0o700 });
  await mkdir(path.join(guestHomeDir, '.cloudcli'), { recursive: true, mode: 0o700 });
  await ensureDefaultGuestGitConfig(guestHomeDir, guestUsername);

  const syncedProviders: GuestSandboxProvider[] = [];
  const syncedFiles: string[] = [];

  // Claude Code credentials
  if (allowedSet.has('claude')) {
    const guestClaudeDir = path.join(guestHomeDir, '.claude');
    await mkdir(guestClaudeDir, { recursive: true, mode: 0o700 });
    let providerCopied = false;

    if (
      await copyFileWithMode(
        path.join(hostHomeDir, '.claude', '.credentials.json'),
        path.join(guestClaudeDir, '.credentials.json'),
        0o600,
      )
    ) {
      syncedFiles.push('.claude/.credentials.json');
      providerCopied = true;
    }

    try {
      const settingsRaw = await readFile(path.join(hostHomeDir, '.claude', 'settings.json'), 'utf8');
      const sanitizedSettings = sanitizeClaudeSettings(settingsRaw);
      if (sanitizedSettings) {
        await writeFile(path.join(guestClaudeDir, 'settings.json'), sanitizedSettings, { mode: 0o600 });
        syncedFiles.push('.claude/settings.json');
        providerCopied = true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }

    if (await syncSanitizedClaudeStateFile(hostHomeDir, guestHomeDir)) {
      syncedFiles.push('.claude.json');
    }

    if (providerCopied) {
      syncedProviders.push('claude');
    }
  } else {
    await removeIfExists(path.join(guestHomeDir, '.claude', '.credentials.json'));
    await removeIfExists(path.join(guestHomeDir, '.claude', 'settings.json'));
    await removeIfExists(path.join(guestHomeDir, '.claude.json'));
  }

  // Codex credentials
  if (allowedSet.has('codex')) {
    const guestCodexDir = path.join(guestHomeDir, '.codex');
    await mkdir(guestCodexDir, { recursive: true, mode: 0o700 });
    let providerCopied = false;

    if (
      await copyFileWithMode(
        path.join(hostHomeDir, '.codex', 'auth.json'),
        path.join(guestCodexDir, 'auth.json'),
        0o600,
      )
    ) {
      syncedFiles.push('.codex/auth.json');
      providerCopied = true;
    }

    try {
      const configRaw = await readFile(path.join(hostHomeDir, '.codex', 'config.toml'), 'utf8');
      const sanitizedConfig = sanitizeCodexConfigToml(configRaw);
      await writeFile(path.join(guestCodexDir, 'config.toml'), sanitizedConfig, { mode: 0o600 });
      syncedFiles.push('.codex/config.toml');
      providerCopied = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }

    if (providerCopied) {
      syncedProviders.push('codex');
    }
  } else {
    await removeIfExists(path.join(guestHomeDir, '.codex', 'auth.json'));
    await removeIfExists(path.join(guestHomeDir, '.codex', 'config.toml'));
  }

  // Antigravity credentials
  if (allowedSet.has('antigravity')) {
    const guestGeminiDir = path.join(guestHomeDir, '.gemini');
    const guestAgyDir = path.join(guestGeminiDir, 'antigravity-cli');
    await mkdir(guestAgyDir, { recursive: true, mode: 0o700 });
    let providerCopied = false;

    const antigravityFiles: Array<[string, string, number]> = [
      [
        path.join(hostHomeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        path.join(guestAgyDir, 'antigravity-oauth-token'),
        0o600,
      ],
      [
        path.join(hostHomeDir, '.gemini', 'antigravity-cli', 'installation_id'),
        path.join(guestAgyDir, 'installation_id'),
        0o600,
      ],
      [
        path.join(hostHomeDir, '.gemini', 'google_accounts.json'),
        path.join(guestGeminiDir, 'google_accounts.json'),
        0o600,
      ],
      [
        path.join(hostHomeDir, '.gemini', 'oauth_creds.json'),
        path.join(guestGeminiDir, 'oauth_creds.json'),
        0o600,
      ],
    ];

    for (const [source, destination, mode] of antigravityFiles) {
      if (await copyFileWithMode(source, destination, mode)) {
        syncedFiles.push(path.relative(guestHomeDir, destination));
        providerCopied = true;
      }
    }

    if (providerCopied) {
      syncedProviders.push('antigravity');
    }
  } else {
    await removeIfExists(path.join(guestHomeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
    await removeIfExists(path.join(guestHomeDir, '.gemini', 'google_accounts.json'));
    await removeIfExists(path.join(guestHomeDir, '.gemini', 'oauth_creds.json'));
  }

  return { syncedProviders, syncedFiles };
}
