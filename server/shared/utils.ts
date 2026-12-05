import { getGlobalImageAssetsDir, normalizeAttachmentDescriptors, toPosixPath, type ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import spawn from 'cross-spawn';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { parseFrontMatter } from '@/shared/frontmatter.js';
import type {
  AnyRecord,
  ApiSuccessShape,
  AppErrorOptions,
  CliVersionProbe,
  NormalizedMessage,
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
  ProviderSkillSource,
  SubagentActivity,
  WorkspacePathValidationResult,
} from '@/shared/types.js';

//----------------- NORMALIZED MESSAGE HELPER INPUT TYPES ------------
/**
 * Input payload accepted by `createNormalizedMessage`.
 *
 * Callers provide provider-specific fields plus the required `kind/provider`
 * pair; this helper fills missing envelope fields (`id`, `sessionId`,
 * `timestamp`) in a consistent way.
 */
type NormalizedMessageInput =
  {
    kind: NormalizedMessage['kind'];
    provider: NormalizedMessage['provider'];
    id?: string | null;
    sessionId?: string | null;
    timestamp?: string | null;
  } & Record<string, unknown>;

// ---------------------------
//----------------- HTTP HANDLER UTILITIES ------------
/**
 * Wraps arbitrary data in the standard API success envelope.
 *
 * Use this helper in route handlers to keep successful JSON responses consistent
 * across endpoints.
 */
export function createApiSuccessResponse<TData>(
  data: TData,
): ApiSuccessShape<TData> {
  return {
    success: true,
    data,
  };
}

/**
 * Converts an async Express handler into a standard `RequestHandler` and routes
 * rejected promises to Express error middleware.
 *
 * Use this to avoid repeating `try/catch(next)` in every async route.
 */
export function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
): RequestHandler {
  return (req, res, next) => {
    void Promise.resolve(handler(req, res, next)).catch(next);
  };
}

// ---------------------------
//----------------- SHARED ERROR UTILITIES ------------
/**
 * Shared application error with HTTP status and machine-readable code metadata.
 *
 * Throw this from service/route layers when the caller should receive a
 * controlled error response rather than a generic 500.
 */
export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(message: string, options: AppErrorOptions = {}) {
    super(message);
    this.name = 'AppError';
    this.code = options.code ?? 'INTERNAL_ERROR';
    this.statusCode = options.statusCode ?? 500;
    this.details = options.details;
  }
}

/**
 * Flattens a failed `git` invocation into one searchable string: the error
 * message followed by whatever stderr/stdout the process runner attached.
 *
 * Used by the Git routes and the branch compare service to classify git
 * failures (e.g. "not a git repository", "unknown revision") and to surface
 * git's own explanation as error `details`. Accepts any thrown value; missing
 * fields contribute nothing, so the result may be empty.
 */
export function getGitErrorDetails(error: unknown): string {
  const details = error as { message?: string; stderr?: string; stdout?: string } | null;
  return `${details?.message ?? ''} ${details?.stderr ?? ''} ${details?.stdout ?? ''}`.trim();
}

// ---------------------------
//----------------- WORKSPACE PATH VALIDATION UTILITIES ------------
/**
 * Root directory that all workspace/project paths must stay under.
 *
 * This is resolved from `WORKSPACES_ROOT` when configured; otherwise it falls
 * back to the current user's home directory.
 */
export const WORKSPACES_ROOT = process.env.WORKSPACES_ROOT || os.homedir();

/**
 * Directory that holds one-off "scratch" workspaces created by the quick-chat entry.
 *
 * Each scratch workspace is a direct child of this directory and is registered as
 * an ordinary project, so sessions keep their usual cwd-based ownership. The
 * directory is created on demand by the Projects module.
 */
export const SCRATCH_WORKSPACES_ROOT = path.join(WORKSPACES_ROOT, 'scratch');

let resolvedScratchWorkspacesRoot: string | null = null;

/**
 * Reports whether a project path is a scratch workspace, i.e. a direct child of
 * `SCRATCH_WORKSPACES_ROOT`.
 *
 * Used by the Projects module (project list, create responses) and the WebSocket
 * module (`session_upserted` project payload) so the sidebar can group scratch
 * projects. Stored project paths are realpaths, so the root is resolved once
 * through symlinks; when it does not exist yet the unresolved path is compared.
 */
export function isScratchProjectPath(projectPath: string): boolean {
  if (!resolvedScratchWorkspacesRoot) {
    try {
      resolvedScratchWorkspacesRoot = normalizeProjectPath(fs.realpathSync(SCRATCH_WORKSPACES_ROOT));
    } catch {
      return path.dirname(normalizeProjectPath(projectPath)) === normalizeProjectPath(SCRATCH_WORKSPACES_ROOT);
    }
  }

  return path.dirname(normalizeProjectPath(projectPath)) === resolvedScratchWorkspacesRoot;
}

/**
 * System-critical paths that must never be used as workspace roots.
 *
 * The validation helper blocks these values directly and also blocks paths
 * nested under them (with explicit allow-list exceptions where necessary).
 */
export const FORBIDDEN_WORKSPACE_PATHS = [
  // Unix
  '/',
  '/etc',
  '/bin',
  '/sbin',
  '/usr',
  '/dev',
  '/proc',
  '/sys',
  '/var',
  '/boot',
  '/root',
  '/lib',
  '/lib64',
  '/opt',
  '/tmp',
  '/run',
  // Windows
  'C:\\Windows',
  'C:\\Program Files',
  'C:\\Program Files (x86)',
  'C:\\ProgramData',
  'C:\\System Volume Information',
  'C:\\$Recycle.Bin',
];

/**
 * Roots the file browser and viewer may read from even though they are outside
 * every project.
 *
 * Claude writes a background agent's output file and a background command's log
 * under the system temp directory, and a transcript quotes those paths
 * verbatim, so the file browser and the file viewer have to be able to follow
 * them. `/tmp` is listed literally as well as via `os.tmpdir()` because the two
 * differ on macOS, where the temp directory is under `/var/folders`.
 *
 * A background agent's `.output` file is only a symlink to the agent's
 * transcript, `~/.claude/projects/<project>/<session>/subagents/agent-<id>.jsonl`.
 * Symlinks are resolved before the root comparison, so following it needs the
 * Claude projects directory to be a root as well. Those are the user's own
 * transcripts, which the sessions API already serves; the directory is located
 * the same way the session watcher and synchronizer locate it.
 *
 * Being a read-only root grants reads only. File Tree separately permits
 * saving existing files in temporary directories; this list does not grant
 * write access to the other roots. Whether one may become a workspace is decided
 * separately by `validateWorkspacePath` — the temp directories are on
 * `FORBIDDEN_WORKSPACE_PATHS`; the Claude projects directory is not, it is
 * simply wherever `WORKSPACES_ROOT` puts it.
 */
const READ_ONLY_ROOTS = [...new Set([
  '/tmp',
  os.tmpdir(),
  path.join(os.homedir(), '.claude', 'projects'),
])];

/**
 * Resolves `targetPath` when it lives under one of `roots`, or `null` when it
 * does not.
 *
 * Symlinks are resolved before the comparison, so a link planted under a root
 * cannot be used to read somewhere else through it. Each root is resolved on
 * its own, so one that does not exist on this machine — `/tmp` on Windows — is
 * skipped and the roots after it are still checked.
 */
export async function resolvePathUnderRoots(targetPath: string, roots: string[]): Promise<string | null> {
  const normalizedTarget = normalizeProjectPath(targetPath);
  if (!normalizedTarget || !path.isAbsolute(normalizedTarget)) {
    return null;
  }

  let resolvedPath: string;
  try {
    resolvedPath = normalizeProjectPath(await realpath(path.resolve(normalizedTarget)));
  } catch {
    // A path that cannot be resolved is not readable through here either.
    return null;
  }

  for (const root of roots) {
    let resolvedRoot: string;
    try {
      resolvedRoot = normalizeProjectPath(await realpath(root));
    } catch {
      continue;
    }

    if (resolvedPath === resolvedRoot || resolvedPath.startsWith(`${resolvedRoot}${path.sep}`)) {
      return resolvedPath;
    }
  }

  return null;
}

/**
 * File names that are never served through the broad read roots, wherever they
 * sit: environment files, private keys, and anything named like a token,
 * credential, secret or password.
 */
const SENSITIVE_FILE_NAME = new RegExp([
  '^\\.env(\\..*)?$',
  '^\\.(netrc|npmrc|pypirc|git-credentials)$',
  '^id_(rsa|dsa|ecdsa|ed25519)(\\.pub)?$',
  '\\.(pem|key|p12|pfx|kdbx)$',
  '(^|[._-])(token|credential|secret|password)s?([._-]|$)',
].join('|'), 'i');

/**
 * Identifies sensitive paths under the home directory or the workspaces root.
 * The read-only resolver separately checks regular Claude plan documents.
 *
 * Every hidden entry directly under the home directory is refused as a whole —
 * `.ssh`, `.aws`, `.gnupg`, `.config`, `.local`, and the CLI's own
 * `.claude`/`.codex`/`.cloudcli` state, which holds login credentials and the
 * app database. A `.git` directory is refused wherever it is.
 */
export function isSensitiveReadPath(resolvedPath: string, homeDirectory: string): boolean {
  const normalizedPath = normalizeProjectPath(resolvedPath);
  const normalizedHome = normalizeProjectPath(homeDirectory);
  const segments = normalizedPath.split(/[\\/]+/).filter(Boolean);

  if (segments.includes('.git') || SENSITIVE_FILE_NAME.test(segments[segments.length - 1] ?? '')) {
    return true;
  }

  if (normalizedPath === normalizedHome || normalizedPath.startsWith(`${normalizedHome}${path.sep}`)) {
    const homeRelative = normalizedPath.slice(normalizedHome.length).split(/[\\/]+/).filter(Boolean);
    return homeRelative[0]?.startsWith('.') ?? false;
  }

  return false;
}

/**
 * Resolves a path that is readable outside the project, or `null` when it is
 * not.
 *
 * Two tiers: the narrow roots (temp directories, the Claude projects
 * directory) are readable as they are; the home directory and the workspaces
 * root are readable too — an agent often leaves a deliverable there — except
 * for sensitive paths. Direct Markdown plan files have a read-only exception.
 */
export async function resolveReadOnlyRootPath(
  targetPath: string,
  workspaceRoot = process.env.WORKSPACES_ROOT,
): Promise<string | null> {
  const narrowPath = await resolvePathUnderRoots(targetPath, READ_ONLY_ROOTS);
  if (narrowPath) {
    return narrowPath;
  }

  const homeDirectory = await realpath(os.homedir()).catch(() => os.homedir());
  const broadRoots = [...new Set([homeDirectory, workspaceRoot].filter((root): root is string => Boolean(root)))];
  const broadPath = await resolvePathUnderRoots(targetPath, broadRoots);
  if (!broadPath || !isSensitiveReadPath(broadPath, homeDirectory)) return broadPath;

  // Claude keeps plans from multiple projects here. Only a regular document at
  // this exact location may be shared through an external file reference.
  if (path.dirname(broadPath) === path.join(homeDirectory, '.claude', 'plans')
    && path.extname(broadPath).toLowerCase() === '.md'
    && !SENSITIVE_FILE_NAME.test(path.basename(broadPath))) {
    const details = await stat(broadPath).catch(() => null);
    if (details?.isFile()) return broadPath;
  }

  // Antigravity stores conversation brain artifacts directly under
  // ~/.gemini/{antigravity,antigravity-cli}/brain/<id>/*.md. Keep nested
  // `.system_generated` logs, transcripts, and sensitive filenames blocked.
  if (path.extname(broadPath).toLowerCase() === '.md'
    && !SENSITIVE_FILE_NAME.test(path.basename(broadPath))) {
    const parentDirectory = path.dirname(broadPath);
    const conversationDirName = path.basename(parentDirectory);
    const brainRoot = path.dirname(parentDirectory);
    const isBrainRoot =
      brainRoot === path.join(homeDirectory, '.gemini', 'antigravity', 'brain')
      || brainRoot === path.join(homeDirectory, '.gemini', 'antigravity-cli', 'brain');
    if (
      isBrainRoot
      && /^[A-Za-z0-9._-]{1,120}$/.test(conversationDirName)
      && !conversationDirName.startsWith('.')
    ) {
      const details = await stat(broadPath).catch(() => null);
      if (details?.isFile()) return broadPath;
    }
  }
  return null;
}

function stripWindowsLongPathPrefix(inputPath: string): string {
  if (inputPath.startsWith('\\\\?\\UNC\\')) {
    return `\\\\${inputPath.slice('\\\\?\\UNC\\'.length)}`;
  }

  if (inputPath.startsWith('\\\\?\\')) {
    return inputPath.slice('\\\\?\\'.length);
  }

  return inputPath;
}

function shouldUseWindowsPathNormalization(inputPath: string): boolean {
  if (process.platform === 'win32') {
    return true;
  }

  return inputPath.startsWith('\\\\') || /^[a-zA-Z]:([\\/]|$)/.test(inputPath);
}

/**
 * Canonicalizes project/workspace paths for stable DB keys and comparisons.
 *
 * Normalization rules:
 * - trim whitespace
 * - strip Windows long-path prefixes (`\\?\` and `\\?\UNC\`)
 * - normalize path separators and dot segments
 * - trim trailing separators except for filesystem roots
 */
export function normalizeProjectPath(inputPath: string): string {
  if (typeof inputPath !== 'string') {
    return '';
  }

  const trimmed = inputPath.trim();
  if (!trimmed) {
    return '';
  }

  const withoutLongPrefix = stripWindowsLongPathPrefix(trimmed);
  const useWindowsPathRules = shouldUseWindowsPathNormalization(withoutLongPrefix);
  const normalized = useWindowsPathRules
    ? path.win32.normalize(withoutLongPrefix)
    : path.posix.normalize(withoutLongPrefix);

  if (!normalized) {
    return '';
  }

  const parser = useWindowsPathRules ? path.win32 : path.posix;
  const root = parser.parse(normalized).root;
  if (normalized === root) {
    return normalized;
  }

  return normalized.replace(/[\\/]+$/, '');
}

/**
 * Validates that a user-supplied workspace path is safe to use.
 *
 * Call this before any filesystem mutation that creates or registers projects.
 * The function resolves symlinks, enforces `WORKSPACES_ROOT` containment, and
 * blocks known system directories.
 */
export async function validateWorkspacePath(requestedPath: string): Promise<WorkspacePathValidationResult> {
  try {
    const normalizedRequestedPath = normalizeProjectPath(requestedPath);
    if (!normalizedRequestedPath) {
      return {
        valid: false,
        error: 'Workspace path is required',
      };
    }

    const absolutePath = path.resolve(normalizedRequestedPath);
    const normalizedPath = normalizeProjectPath(absolutePath);

    if (FORBIDDEN_WORKSPACE_PATHS.includes(normalizedPath) || normalizedPath === '/') {
      return {
        valid: false,
        error: 'Cannot use system-critical directories as workspace locations',
      };
    }

    for (const forbiddenPath of FORBIDDEN_WORKSPACE_PATHS) {
      const normalizedForbiddenPath = normalizeProjectPath(forbiddenPath);
      if (
        normalizedPath === normalizedForbiddenPath
        || normalizedPath.startsWith(`${normalizedForbiddenPath}${path.sep}`)
      ) {
        // Allow specific user-writable folders under /var.
        if (
          normalizedForbiddenPath === '/var'
          && (normalizedPath.startsWith('/var/tmp') || normalizedPath.startsWith('/var/folders'))
        ) {
          continue;
        }

        return {
          valid: false,
          error: `Cannot create workspace in system directory: ${forbiddenPath}`,
        };
      }
    }

    let resolvedPath = normalizeProjectPath(absolutePath);
    try {
      await access(absolutePath);
      resolvedPath = normalizeProjectPath(await realpath(absolutePath));
    } catch (error) {
      const fileError = error as NodeJS.ErrnoException;
      if (fileError.code !== 'ENOENT') {
        throw fileError;
      }

      const parentPath = path.dirname(absolutePath);
      try {
        const parentRealPath = await realpath(parentPath);
        resolvedPath = normalizeProjectPath(path.join(parentRealPath, path.basename(absolutePath)));
      } catch (parentError) {
        const parentFileError = parentError as NodeJS.ErrnoException;
        if (parentFileError.code !== 'ENOENT') {
          throw parentFileError;
        }
      }
    }

    const resolvedWorkspaceRoot = normalizeProjectPath(await realpath(WORKSPACES_ROOT));
    if (
      !resolvedPath.startsWith(`${resolvedWorkspaceRoot}${path.sep}`)
      && resolvedPath !== resolvedWorkspaceRoot
    ) {
      return {
        valid: false,
        error: `Workspace path must be within the allowed workspace root: ${WORKSPACES_ROOT}`,
      };
    }

    try {
      await access(absolutePath);
      const pathStats = await lstat(absolutePath);
      if (pathStats.isSymbolicLink()) {
        const symlinkTarget = await readlink(absolutePath);
        const resolvedSymlinkPath = path.resolve(path.dirname(absolutePath), symlinkTarget);
        const realSymlinkPath = await realpath(resolvedSymlinkPath);
        if (
          !realSymlinkPath.startsWith(`${resolvedWorkspaceRoot}${path.sep}`)
          && realSymlinkPath !== resolvedWorkspaceRoot
        ) {
          return {
            valid: false,
            error: 'Symlink target is outside the allowed workspace root',
          };
        }
      }
    } catch (error) {
      const fileError = error as NodeJS.ErrnoException;
      if (fileError.code !== 'ENOENT') {
        throw fileError;
      }
    }

    return {
      valid: true,
      resolvedPath,
    };
  } catch (error) {
    return {
      valid: false,
      error: `Path validation failed: ${(error as Error).message}`,
    };
  }
}

// ---------------------------
//----------------- NORMALIZED PROVIDER MESSAGE UTILITIES ------------
/**
 * Generates a stable unique id for normalized provider messages.
 */
export function generateMessageId(prefix = 'msg'): string {
  return `${prefix}_${randomUUID()}`;
}

//----------------- RUNTIME CONTEXT DISPLAY ------------

/** Legacy prompt text retained so old transcripts can be displayed without injected context. */
export const LEGACY_GITHUB_AUTH_INSTRUCTIONS = 'This project has GitHub authentication configured for git over HTTPS and gh. Use git and gh directly; do not log in, read, print, or copy credentials. GitHub SSH remotes are mapped to HTTPS for this run. Commit and push only as requested by the user. Git author identity comes from the existing Git configuration.';

/** Removes only a leading CloudCLI runtime-context envelope or its exact legacy
 * GitHub paragraph. Quoted/embedded instructions and the user's remaining text
 * are preserved. The caller marks cleaned rows to avoid stripping twice. */
export function stripRuntimeInstructions(text: string): string {
  const tagged = /^<cloudcli_runtime_context>\r?\n[\s\S]*?\r?\n<\/cloudcli_runtime_context>\r?\n\r?\n/.exec(text);
  if (tagged) return text.slice(tagged[0].length);
  for (const separator of ['\n\n', '\r\n\r\n']) {
    const prefix = LEGACY_GITHUB_AUTH_INSTRUCTIONS + separator;
    if (text.startsWith(prefix)) return text.slice(prefix.length);
  }
  return text;
}

/** Providers wraps server-generated context separately from the user's text.
 * No credentials belong in this envelope; only non-secret usage instructions. */
export function prependRuntimeInstructions(instructions: string, command: string): string {
  return `<cloudcli_runtime_context>\n${instructions}\n</cloudcli_runtime_context>\n\n${command}`;
}

// ---------------------------

/**
 * Creates a normalized provider message and fills the shared envelope fields.
 *
 * Provider adapters and live SDK handlers pass through provider-specific fields,
 * while this helper guarantees every emitted event has an id, session id,
 * timestamp, and provider marker.
 */
export function createNormalizedMessage(fields: NormalizedMessageInput): NormalizedMessage {
  return {
    ...fields,
    ...(fields.kind === 'text' && fields.role === 'user' && typeof fields.content === 'string'
      ? { content: fields.runtimeContextStripped ? fields.content : stripRuntimeInstructions(fields.content), runtimeContextStripped: true }
      : {}),
    id: fields.id || generateMessageId(fields.kind),
    sessionId: fields.sessionId || '',
    timestamp: fields.timestamp || new Date().toISOString(),
    provider: fields.provider,
  };
}

/**
 * Build the unified terminal `complete` lifecycle message.
 *
 * Contract: every provider run ends with exactly one `complete` (the
 * abort-session handler emits it on behalf of cancelled runs, so aborted runs
 * must NOT emit their own). The frontend treats `complete` as the only
 * terminal signal and never needs provider-specific handling:
 *
 * - `sessionId`     — the id the client knows this run by ('' if never discovered)
 * - `actualSessionId` — canonical id after the run; equals `sessionId` unless
 *                       the provider rewrote it mid-run
 * - `exitCode`      — 0 on success; a missing/null code (e.g. killed process)
 *                     is reported as failure
 * - `success`       — exitCode === 0 and not aborted
 * - `aborted`       — run was cancelled by the user
 */
export function createCompleteMessage(opts: {
  provider: NormalizedMessage['provider'];
  sessionId?: string | null;
  actualSessionId?: string | null;
  exitCode?: number | null;
  aborted?: boolean;
}): NormalizedMessage {
  const exitCode = typeof opts.exitCode === 'number' ? opts.exitCode : 1;
  const aborted = Boolean(opts.aborted);

  return createNormalizedMessage({
    kind: 'complete',
    provider: opts.provider,
    sessionId: opts.sessionId || null,
    actualSessionId: opts.actualSessionId || opts.sessionId || null,
    exitCode,
    success: exitCode === 0 && !aborted,
    aborted,
  });
}

// ---------------------------
//----------------- SUBAGENT TIMELINE UTILITIES ------------
/**
 * Longest tool output kept on one subagent activity.
 *
 * A subagent's timeline is nested inside a collapsed panel, so it is a preview
 * of what the agent did, never the primary place its output is read. Sending
 * every child command's full output made the history payload of an
 * agent-heavy session grow by megabytes for content almost nobody expands.
 */
const MAX_SUBAGENT_ACTIVITY_CONTENT = 4000;

function truncateForPreview(value: string | undefined): string | undefined {
  if (typeof value !== 'string' || value.length <= MAX_SUBAGENT_ACTIVITY_CONTENT) {
    return value;
  }
  const omitted = value.length - MAX_SUBAGENT_ACTIVITY_CONTENT;
  return `${value.slice(0, MAX_SUBAGENT_ACTIVITY_CONTENT)}\n… ${omitted} more characters`;
}

/**
 * Trims one subagent activity down to what its nested preview can show.
 *
 * Used by both provider session adapters so a Claude agent's timeline and a
 * Codex agent's timeline cost the same to transport.
 */
export function truncateSubagentActivity(activity: SubagentActivity): SubagentActivity {
  const truncatedContent = truncateForPreview(activity.content);
  const truncatedResult = activity.toolResult
    ? { ...activity.toolResult, content: truncateForPreview(activity.toolResult.content) }
    : activity.toolResult;

  if (truncatedContent === activity.content && truncatedResult === activity.toolResult) {
    return activity;
  }

  return { ...activity, content: truncatedContent, toolResult: truncatedResult };
}

// ---------------------------
//----------------- CONVERSATION HISTORY PAGINATION UTILITIES ------------
/**
 * Slices one page from the END of a chronologically ordered message list.
 *
 * This is the single pagination contract for conversation history across all
 * providers: `offset = 0` returns the most recent `limit` items, increasing
 * offsets walk backwards in time (for "scroll up to load older" UIs), and a
 * `null` limit returns everything. Items must already be sorted oldest-first;
 * the returned page preserves that order.
 *
 * Every provider history reader must use this helper instead of slicing
 * manually so `offset`/`limit` query params behave identically regardless of
 * which provider produced the session.
 */
export function sliceTailPage<T>(
  items: T[],
  limit: number | null,
  offset: number,
): { page: T[]; hasMore: boolean } {
  const total = items.length;
  const normalizedOffset = Math.max(0, offset);

  if (limit === null) {
    // A null limit returns the full list; offset still trims newest entries
    // so "everything before the page I already have" stays expressible.
    const end = Math.max(0, total - normalizedOffset);
    return {
      page: items.slice(0, end),
      hasMore: false,
    };
  }

  const end = Math.max(0, total - normalizedOffset);
  const start = Math.max(0, end - Math.max(0, limit));
  return {
    page: items.slice(start, end),
    hasMore: start > 0,
  };
}

// ---------------------------
//----------------- MCP CONFIG PARSING UTILITIES ------------
/**
 * Safely narrows an unknown value to a plain object record.
 *
 * This deliberately rejects arrays, `null`, and primitive values so callers can
 * treat the returned value as a JSON-style object map without repeating the same
 * defensive shape checks at every config read site.
 */
export const readObjectRecord = (value: any): AnyRecord | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  return value as AnyRecord;
};

/**
 * Reads an optional string from unknown input and normalizes empty or whitespace-only
 * values to `undefined`.
 *
 * This is useful when parsing config files where a field may be missing, present
 * with the wrong type, or present as an empty string that should be treated as
 * "not configured".
 */
export const readOptionalString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
};

/**
 * Reads an optional string array from unknown input.
 *
 * Non-array values are ignored, and any array entries that are not strings are
 * filtered out. This lets provider config readers consume loosely shaped JSON/TOML
 * data without failing on incidental invalid members.
 */
export const readStringArray = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }

  return value.filter((entry): entry is string => typeof entry === 'string');
};

/**
 * Reads an optional string-to-string map from unknown input.
 *
 * The function first ensures the source value is a plain object, then keeps only
 * keys whose values are strings. If no valid entries remain, it returns `undefined`
 * so callers can distinguish "no usable map" from an empty object that was
 * intentionally authored downstream.
 */
export const readStringRecord = (value: unknown): Record<string, string> | undefined => {
  const record = readObjectRecord(value);
  if (!record) {
    return undefined;
  }

  const normalized: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === 'string') {
      normalized[key] = entry;
    }
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

// ---------------------------
//----------------- PROVIDER MODEL LOOKUP UTILITIES ------------
/**
 * Builds the standard "default current model" result used when a provider
 * cannot resolve a session-backed active model.
 *
 * Provider model adapters should call this after loading their supported model
 * catalog so the fallback stays aligned with the provider's current `DEFAULT`
 * selection instead of drifting to a hard-coded duplicate.
 */
export function buildDefaultProviderCurrentActiveModel(
  models: ProviderModelsDefinition,
): ProviderCurrentActiveModel {
  return {
    model: models.DEFAULT,
  };
}

/**
 * True for a model name a provider fabricated rather than actually ran.
 *
 * Claude Code stamps locally-synthesized transcript rows (API-error notices,
 * usage-limit messages) with `model: "<synthetic>"`. Angle-bracketed values are
 * placeholders, never real model ids, so neither the active-model lookup nor
 * the per-message model a reply is labelled with may adopt one.
 *
 * Used by the Claude models provider (which walks the transcript backwards for
 * the session's model) and by the Claude sessions provider (which stamps each
 * assistant message with the model that answered it).
 */
export function isPlaceholderProviderModel(model: string): boolean {
  return model.startsWith('<') && model.endsWith('>');
}

// ---------------------------
//----------------- WEBSOCKET PAYLOAD PARSING UTILITIES ------------
/**
 * Parses one websocket message payload into a plain JSON object record.
 *
 * Use this in realtime handlers that receive raw websocket payloads as `string`,
 * `Buffer`, `ArrayBuffer`, or chunk arrays. The helper converts supported
 * payload formats to UTF-8 text, parses JSON, and returns only object payloads.
 * Primitive/array/invalid payloads return `null` so callers can handle bad input
 * without throwing from deeply nested message handlers.
 */
export const parseIncomingJsonObject = (payload: unknown): AnyRecord | null => {
  let text: string | null = null;

  if (typeof payload === 'string') {
    text = payload;
  } else if (Buffer.isBuffer(payload)) {
    text = payload.toString('utf8');
  } else if (payload instanceof ArrayBuffer) {
    text = Buffer.from(payload).toString('utf8');
  } else if (Array.isArray(payload)) {
    const buffers = payload
      .map((entry) => {
        if (Buffer.isBuffer(entry)) {
          return entry;
        }

        if (entry instanceof ArrayBuffer) {
          return Buffer.from(entry);
        }

        if (ArrayBuffer.isView(entry)) {
          return Buffer.from(entry.buffer, entry.byteOffset, entry.byteLength);
        }

        return null;
      })
      .filter((entry): entry is Buffer => entry !== null);

    if (buffers.length > 0) {
      text = Buffer.concat(buffers).toString('utf8');
    }
  }

  if (typeof text !== 'string' || text.trim().length === 0) {
    return null;
  }

  try {
    const parsed = JSON.parse(text) as unknown;
    return readObjectRecord(parsed);
  } catch {
    return null;
  }
};

/**
 * Reads a JSON config file and guarantees a plain object result.
 *
 * Missing files are treated as an empty config object so provider-specific MCP
 * readers can operate against first-run environments without special-case file
 * existence checks. If the file exists but contains invalid JSON, the parse error
 * is preserved and rethrown.
 */
export const readJsonConfig = async (filePath: string): Promise<Record<string, unknown>> => {
  try {
    const content = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(content) as Record<string, unknown>;
    return readObjectRecord(parsed) ?? {};
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {};
    }

    throw error;
  }
};

/**
 * Writes a JSON config file with stable, human-readable formatting.
 *
 * The parent directory is created automatically so callers can persist config into
 * provider-specific folders without pre-creating the directory tree. Output always
 * ends with a trailing newline to keep the file diff-friendly.
 */
export const writeJsonConfig = async (filePath: string, data: Record<string, unknown>): Promise<void> => {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
};

// ---------------------------
//----------------- PROVIDER SKILL FILE UTILITIES ------------
async function hasGitMarker(dirPath: string): Promise<boolean> {
  try {
    const gitMarkerStats = await stat(path.join(dirPath, '.git'));
    return gitMarkerStats.isDirectory() || gitMarkerStats.isFile();
  } catch {
    return false;
  }
}

/**
 * Finds the highest git worktree root visible from a starting directory.
 *
 * Provider skill systems such as Codex and OpenCode walk upward through parent
 * folders when resolving repository/project skills. Use this helper when a
 * provider needs the topmost `.git` marker instead of only the nearest one, so
 * monorepos and nested package folders discover shared root-level skills once.
 */
export async function findTopmostGitRoot(startPath: string): Promise<string | null> {
  let currentPath = path.resolve(startPath);
  let topmostGitRoot: string | null = null;

  while (true) {
    if (await hasGitMarker(currentPath)) {
      topmostGitRoot = currentPath;
    }

    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      break;
    }

    currentPath = parentPath;
  }

  return topmostGitRoot;
}

/**
 * Adds one provider skill source after normalizing and de-duplicating its root.
 *
 * Provider skill lookup rules often point at overlapping folders (for example a
 * workspace folder can also be the git root). Use this helper while building a
 * provider's `ProviderSkillSource[]` so the shared skills scanner reads each
 * physical root once and still preserves provider-specific scope/command data.
 */
export function addUniqueProviderSkillSource(
  sources: ProviderSkillSource[],
  seenRootDirs: Set<string>,
  source: ProviderSkillSource,
): void {
  const normalizedRootDir = path.resolve(source.rootDir);
  if (seenRootDirs.has(normalizedRootDir)) {
    return;
  }

  seenRootDirs.add(normalizedRootDir);
  sources.push({ ...source, rootDir: normalizedRootDir });
}

// ---------------------------
//----------------- PROVIDER SKILL MARKDOWN UTILITIES ------------
/**
 * Finds direct child skill markdown files under a provider skill root.
 *
 * Skill systems usually store one skill per child directory, so direct mode
 * scans only `<root>/<skill-name>/SKILL.md`. Recursive mode is reserved for
 * provider sources that can nest skills arbitrarily, and it returns every
 * descendant `SKILL.md`. Missing or unreadable roots return an empty list
 * because users may not have every provider installed or configured.
 */
export async function findProviderSkillMarkdownFiles(
  rootDir: string,
  options: { recursive?: boolean } = {},
): Promise<string[]> {
  const skillFiles: string[] = [];

  const collectRecursive = async (dirPath: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    try {
      const skillPath = path.join(dirPath, 'SKILL.md');
      const skillStats = await stat(skillPath);
      if (skillStats.isFile()) {
        skillFiles.push(skillPath);
      }
    } catch {
      // Directories without SKILL.md are expected while walking plugin trees.
    }

    for (const entry of entries) {
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        await collectRecursive(path.join(dirPath, entry.name));
      }
    }
  };

  if (options.recursive) {
    await collectRecursive(rootDir);
    return skillFiles.sort((left, right) => left.localeCompare(right));
  }

  try {
    const entries = await readdir(rootDir, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }

      const skillPath = path.join(rootDir, entry.name, 'SKILL.md');
      try {
        const skillStats = await stat(skillPath);
        if (skillStats.isFile()) {
          skillFiles.push(skillPath);
        }
      } catch {
        // A partial skill directory should not block discovery of sibling skills.
      }
    }

    return skillFiles.sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

/**
 * Reads the `name` and `description` fields from a provider skill markdown file.
 *
 * The metadata is expected in markdown front matter. If a skill omits `name`, the
 * parent directory name is used as a stable fallback so providers can still
 * expose the skill. Missing descriptions are normalized to an empty string.
 */
export async function readProviderSkillMarkdownDefinition(
  skillPath: string,
): Promise<{ name: string; description: string }> {
  const content = await readFile(skillPath, 'utf8');
  return readProviderSkillMarkdownDefinitionFromContent(
    content,
    path.basename(path.dirname(skillPath)),
  );
}

/**
 * Reads the `name` and `description` fields from raw skill markdown content.
 *
 * This keeps filesystem discovery and newly uploaded skill creation aligned on
 * the same front matter parsing rules. `fallbackName` is used when the markdown
 * omits a `name` field so callers still get a stable, non-empty skill id.
 */
export function readProviderSkillMarkdownDefinitionFromContent(
  content: string,
  fallbackName: string,
): { name: string; description: string } {
  const parsed = parseFrontMatter(content);
  const data = readObjectRecord(parsed.data) ?? {};

  return {
    name: readOptionalString(data.name) ?? fallbackName,
    description: readOptionalString(data.description) ?? '',
  };
}

// ---------------------------
//----------------- SESSION SYNCHRONIZER TITLE HELPERS ------------
/**
 * Produces a compact session title suitable for UI rendering and DB storage.
 *
 * Use this when converting provider-native names into a consistent title value.
 * The helper collapses repeated whitespace, trims the result, and truncates it
 * to 120 characters so every provider writes stable and bounded metadata.
 * If the normalized input is empty, it returns the supplied fallback title.
 */
export function normalizeSessionName(rawValue: string | undefined, fallback: string): string {
  const normalized = (rawValue ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return fallback;
  }

  return normalized.slice(0, 120);
}

// ---------------------------
//----------------- PROVIDER SESSION VALUE NORMALIZATION UTILITIES ------------
/**
 * Converts provider-native timestamps into ISO strings.
 *
 * Provider CLIs commonly persist epoch timestamps as milliseconds, seconds, or
 * already-formatted date strings. Use this helper when normalizing session
 * metadata or transcript events so every provider writes the same ISO timestamp
 * shape to API responses and database rows.
 */
export function normalizeProviderTimestamp(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const millis = value < 1_000_000_000_000 ? value * 1000 : value;
    return new Date(millis).toISOString();
  }

  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return normalizeProviderTimestamp(parsed);
    }

    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString();
    }
  }

  return new Date().toISOString();
}

/**
 * Parses a JSON string or narrows an existing object into a plain record.
 *
 * Use this when provider databases store structured JSON inside text columns.
 * Invalid JSON, arrays, and primitive values return `null` so callers can skip
 * malformed optional metadata without hiding the rest of a session transcript.
 */
export function readJsonRecord(value: unknown): AnyRecord | null {
  if (typeof value !== 'string') {
    return readObjectRecord(value);
  }

  try {
    return readObjectRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

// ---------------------------
//----------------- OPENCODE SESSION STORAGE UTILITIES ------------
/**
 * Resolves the OpenCode SQLite session database path.
 *
 * OpenCode stores session, message, part, and project metadata in one shared
 * `opencode.db` file under its XDG data directory. Provider readers and
 * synchronizers should use this path for read-only access and should never store
 * it as a deletable transcript path for an individual app session row.
 */
export function getOpenCodeDatabasePath(): string {
  return path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
}

/**
 * Decodes an OpenCode text payload that was persisted as a JSON string literal.
 *
 * OpenCode can store the first user prompt (and other text parts) as `"hello"`
 * instead of `hello`. Used by both the OpenCode session reader (transcript
 * history) and the OpenCode synchronizer (session titling) so a session name or
 * message body never surfaces with surrounding quote characters. Only fully
 * quoted, valid JSON string literals are unwrapped; ordinary prose that merely
 * happens to start/end with a quote is returned untouched.
 */
export function unwrapJsonStringLiteral(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) {
    return value;
  }

  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === 'string' ? parsed : value;
  } catch {
    return value;
  }
}

// ---------------------------
//----------------- JSONC UTILITIES ------------
/**
 * Removes JSONC comments (`//` line and `/*` block comments) without touching comment-like
 * text inside string literals, so the result can go to `JSON.parse` once
 * trailing commas are gone too (`stripTrailingCommas`).
 *
 * Used by the OpenCode provider, whose config files and inline
 * `OPENCODE_CONFIG_CONTENT` are JSONC: its MCP config reader and its runtime.
 */
export function stripJsonComments(content: string): string {
  let output = '';
  let inString = false;
  let quote = '';
  let escaped = false;

  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];
    const next = content[index + 1];

    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        inString = false;
        quote = '';
      }
      continue;
    }

    if (char === '"' || char === '\'') {
      inString = true;
      quote = char;
      output += char;
      continue;
    }

    if (char === '/' && next === '/') {
      while (index < content.length && content[index] !== '\n') {
        index += 1;
      }
      output += '\n';
      continue;
    }

    if (char === '/' && next === '*') {
      index += 2;
      while (index < content.length && !(content[index] === '*' && content[index + 1] === '/')) {
        index += 1;
      }
      index += 1;
      continue;
    }

    output += char;
  }

  return output;
}

/**
 * Removes the trailing commas JSONC allows before a closing `}` or `]`. Run it
 * after `stripJsonComments`; like that helper it is used by the OpenCode
 * provider's MCP config reader and runtime.
 */
export function stripTrailingCommas(content: string): string {
  return content.replace(/,\s*([}\]])/g, '$1');
}

// ---------------------------
//----------------- SAFE DIRECTORY NAME UTILITIES ------------
/**
 * Validates that a user or provider supplied identifier can safely be treated
 * as one leaf directory name under an existing root folder.
 *
 * Use this before composing paths like `<root>/<session-id>/file.db>` to block
 * path traversal and accidental nested paths. The returned string is trimmed but
 * otherwise unchanged so callers can still match the provider's on-disk naming.
 */
export function sanitizeLeafDirectoryName(inputName: string, label = 'directory name'): string {
  const normalized = inputName.trim();
  if (!normalized) {
    throw new Error(`${label} is required.`);
  }

  if (
    normalized.includes('..')
    || normalized.includes(path.posix.sep)
    || normalized.includes(path.win32.sep)
    || normalized !== path.basename(normalized)
  ) {
    throw new Error(`Invalid ${label} "${inputName}".`);
  }

  return normalized;
}

// ---------------------------
//----------------- SESSION SYNCHRONIZER FILESYSTEM HELPERS ------------
/**
 * Recursively discovers files that match one extension, with optional incremental filtering.
 *
 * Provider synchronizers call this to find transcript artifacts under provider
 * home directories. Pass `lastScanAt` to include only files created after the
 * previous scan, or pass `null` to perform a full rescan. Missing directories
 * are treated as empty because not every provider exists on every machine.
 */
export async function findFilesRecursivelyCreatedAfter(
  rootDir: string,
  extension: string,
  lastScanAt: Date | null,
  fileList: string[] = []
): Promise<string[]> {
  try {
    const entries = await readdir(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(rootDir, entry.name);

      if (entry.isDirectory()) {
        await findFilesRecursivelyCreatedAfter(fullPath, extension, lastScanAt, fileList);
        continue;
      }

      if (!entry.isFile() || !entry.name.endsWith(extension)) {
        continue;
      }

      if (!lastScanAt) {
        fileList.push(fullPath);
        continue;
      }

      const fileStat = await stat(fullPath);
      if (fileStat.birthtime > lastScanAt) {
        fileList.push(fullPath);
      }
    }
  } catch {
    // Missing provider folders are expected in first-run or partial setups.
  }

  return fileList;
}

/**
 * Reads file creation/update timestamps and maps them to DB-friendly ISO strings.
 *
 * Session indexers use this to persist `created_at` and `updated_at` metadata
 * when upserting sessions. If the file cannot be read, an empty object is
 * returned so indexing can continue for other files.
 */
export async function readFileTimestamps(
  filePath: string
): Promise<{ createdAt?: string; updatedAt?: string }> {
  try {
    const fileStat = await stat(filePath);
    return {
      createdAt: fileStat.birthtime.toISOString(),
      updatedAt: fileStat.mtime.toISOString(),
    };
  } catch {
    return {};
  }
}

// ---------------------------
//----------------- SESSION SYNCHRONIZER JSONL PARSING HELPERS ------------
/**
 * Builds a first-seen key/value lookup map from a JSONL file.
 *
 * Use this for provider index files where session id -> display name metadata
 * is stored line-by-line. The first value for each key wins, preserving the
 * earliest known label while avoiding repeated map overwrites.
 */
export async function buildLookupMap(
  filePath: string,
  keyField: string,
  valueField: string
): Promise<Map<string, string>> {
  const lookup = new Map<string, string>();

  try {
    const fileStream = fs.createReadStream(filePath);
    const lineReader = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

    for await (const line of lineReader) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        // A row can be half-written while the CLI is streaming into the file.
        // Skip it rather than abandoning every later entry in the file.
        continue;
      }

      const key = parsed[keyField];
      const value = parsed[valueField];

      if (typeof key === 'string' && typeof value === 'string' && !lookup.has(key)) {
        lookup.set(key, value);
      }
    }
  } catch {
    // Missing or unreadable lookup files should not block session sync.
  }

  return lookup;
}

/**
 * Reads a JSONL file and returns the first extracted payload that matches caller criteria.
 *
 * The caller supplies an `extractor` that validates provider-specific row
 * shapes. This helper centralizes line-by-line parsing and lets indexers stop
 * scanning as soon as one valid row is found.
 */
export async function extractFirstValidJsonlData<T>(
  filePath: string,
  extractor: (parsedJson: unknown) => T | null | undefined
): Promise<T | null> {
  const fileStream = fs.createReadStream(filePath);
  const lineReader = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

  try {
    for await (const line of lineReader) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        // A row can be half-written while the CLI is streaming into the file.
        // Skip it rather than giving up before a later valid row.
        continue;
      }

      const extracted = extractor(parsed);
      if (extracted) {
        return extracted;
      }
    }
  } catch {
    // Ignore malformed or missing artifacts so full scans keep progressing.
  } finally {
    // Close on every exit (match, no match, or stream error) so a malformed
    // artifact cannot leak the file descriptor across repeated watcher scans.
    lineReader.close();
    fileStream.close();
  }

  return null;
}

// ---------------------------
//----------------- CLAUDE TRANSCRIPT ROW UTILITIES ------------
/**
 * True for a Claude session JSONL row that holds a `message` without being a
 * conversation turn.
 *
 * Only `user` and `assistant` rows are turns. The Claude CLI also logs the
 * requests it sends to the API as `api-request-blob` rows, and each one holds a
 * copy of a prompt, tool call or system block that is already recorded as its
 * own turn. Those copies have no timestamp. A reader that recognizes a turn by
 * `message.role` alone shows each copy a second time, stamped with the time the
 * transcript was read. Use this check to skip such rows before reading
 * `message`. A row with no `message` returns false, so callers keep their
 * other records, such as `queue-operation`, `system` and `last-prompt`.
 */
export function isClaudeNonTurnMessageRow(row: AnyRecord): boolean {
  return row.message != null && row.type !== 'user' && row.type !== 'assistant';
}

// ---------------------------
//----------------- CLI PROMPT ARGUMENT UTILITIES ------------
/**
 * Makes a prompt safe to pass as one CLI argument to `.cmd`-shimmed tools on
 * Windows (cursor-agent installed via an npm-style shim).
 *
 * cmd.exe cannot carry newlines inside an argument: everything after the
 * first newline is silently dropped before the target CLI ever sees it, which
 * truncates multi-line prompts and any appended `<images_input>` block.
 * Collapsing newline runs to single spaces loses formatting but never loses
 * content, so runtimes should call this on win32 right before spawning.
 *
 * Used by the cursor spawn runtime.
 */
export function flattenPromptForWindowsShell(prompt: string): string {
  if (process.platform !== 'win32' || typeof prompt !== 'string') {
    return prompt;
  }
  return prompt.replace(/\s*\r?\n\s*/g, ' ').trim();
}

// ---------------------------
//----------------- TERMINAL OUTPUT UTILITIES ------------
/**
 * Matches the escape sequences a CLI emits when it believes it is writing to a
 * terminal, in the three shapes those tools actually produce:
 * - OSC (`ESC ]` … terminated by BEL or ST), used for titles and hyperlinks.
 * - CSI (`ESC [`, or the 8-bit `\u009B` introducer that stands in for both
 *   bytes), used for SGR colors and cursor control.
 * - any other ECMA-48 escape sequence: `ESC`, optional intermediate bytes
 *   (`0x20`-`0x2F`), one final byte (`0x30`-`0x7E`), such as `ESC ( B`.
 *
 * OSC and CSI are listed first so their terminators are consumed by the
 * specific alternative rather than by the generic one.
 */
const ANSI_ESCAPE_SEQUENCE_REGEX =
  /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]|\u001B[ -/]*[0-~]/g;

/**
 * Removes ANSI escape sequences from text captured off a CLI's stdout or
 * stderr. Provider runtimes, session readers, and the shell WebSocket share
 * this because every one of them forwards captured process output to a web
 * client that renders plain text: left in, the escapes show up verbatim
 * (`[93m[1m!`) instead of as styling.
 *
 * The result can be empty when the input was styling only, so callers that
 * forward the text should re-check for emptiness after cleaning.
 */
export function stripAnsiSequences(value: string): string {
  return value.replace(ANSI_ESCAPE_SEQUENCE_REGEX, '');
}

const ANSI_TERMINAL_STYLES = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
} as const;

/**
 * Applies the small, consistent ANSI style vocabulary used by backend
 * terminal output. The CLI and server bootstrap share these formatters so
 * status, warning, and startup messages use one implementation. Callers
 * should pass complete display strings and write the returned value directly
 * to stdout or stderr; the reset suffix prevents styling subsequent output.
 */
export const terminalTextStyles = {
  info: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.cyan}${text}${ANSI_TERMINAL_STYLES.reset}`,
  ok: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.green}${text}${ANSI_TERMINAL_STYLES.reset}`,
  warn: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.yellow}${text}${ANSI_TERMINAL_STYLES.reset}`,
  error: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.yellow}${text}${ANSI_TERMINAL_STYLES.reset}`,
  tip: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.blue}${text}${ANSI_TERMINAL_STYLES.reset}`,
  bright: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.bright}${text}${ANSI_TERMINAL_STYLES.reset}`,
  dim: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.dim}${text}${ANSI_TERMINAL_STYLES.reset}`,
};

// ---------------------------
//----------------- EXTERNAL CODEX CLI RESOLUTION ------------
/**
 * Used by Providers' Codex transports, auth/version probe, and updater to select
 * the same separately installed CLI. CLOUDCLI_CODEX_PATH is authoritative;
 * otherwise search PATH, excluding npm's project-local .bin directories and
 * executables inside this application's node_modules. Never fall back to the
 * SDK's bundled CLI. Resolution is repeated so an atomic CLI update takes
 * effect for new processes without restarting CloudAgent.
 */
export function resolveCodexExecutablePath(environment: NodeJS.ProcessEnv = process.env): string {
  const configured = environment.CLOUDCLI_CODEX_PATH?.trim();
  const pathKey = Object.keys(environment).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  const extensions = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  const command = configured || 'codex';
  const isPath = command.includes('/') || command.includes('\\');
  const appModules = path.join(findApplicationRoot(getModuleDirectory(import.meta.url)), 'node_modules') + path.sep;
  const directories = isPath ? [''] : (environment[pathKey] ?? '').split(path.delimiter).filter(Boolean);

  for (const directory of directories) {
    if (!configured && /(?:^|[/\\])node_modules[/\\]\.bin[/\\]?$/.test(directory)) continue;
    for (const extension of extensions) {
      const candidate = path.resolve(directory, command + extension);
      try {
        fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
        if (!fs.statSync(candidate).isFile()) continue;
        if (!configured && fs.realpathSync(candidate).startsWith(appModules)) continue;
        // The SDK spawns without a shell. Resolve the native binary behind a
        // Windows npm shim using that external installation's own packages.
        if (process.platform === 'win32' && /\.(cmd|bat|js)$/i.test(candidate)) {
          const launcher = /\.js$/i.test(candidate) ? candidate
            : path.join(path.dirname(candidate), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
          if (fs.existsSync(launcher)) {
            const require = createRequire(launcher);
            const packagePath = require.resolve(`@openai/codex-win32-${process.arch}/package.json`);
            const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
            const binary = path.join(path.dirname(packagePath), 'vendor', triple, 'bin', 'codex.exe');
            fs.accessSync(binary);
            return binary;
          }
        }
        return candidate;
      } catch {
        // Keep checking PATH; a missing explicit path must never select a different install.
      }
    }
  }
  throw new AppError('Codex CLI is not installed or executable. Install Codex separately and add it to PATH, or set CLOUDCLI_CODEX_PATH.', {
    code: 'CODEX_CLI_NOT_INSTALLED', statusCode: 503,
  });
}

// ---------------------------
//----------------- EXTERNAL ANTIGRAVITY CLI RESOLUTION ------------
/**
 * Used by Providers' Antigravity ACP client, auth/version probe, and updater to
 * locate the `agy` CLI executable. `CLOUDCLI_ANTIGRAVITY_PATH` and
 * `OPEN_TERMINAL_ANTIGRAVITY_COMMAND` take precedence; otherwise search `PATH`
 * plus standard Antigravity install locations, excluding project-local
 * `node_modules/.bin` directories and CloudAgent's own `node_modules`.
 */
export function resolveAntigravityExecutablePath(environment: NodeJS.ProcessEnv = process.env): string {
  const configured = environment.CLOUDCLI_ANTIGRAVITY_PATH?.trim()
    || environment.OPEN_TERMINAL_ANTIGRAVITY_COMMAND?.trim();
  const pathKey = Object.keys(environment).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  const extensions = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  const command = configured || 'agy';
  const isPath = command.includes('/') || command.includes('\\');
  const appModules = path.join(findApplicationRoot(getModuleDirectory(import.meta.url)), 'node_modules') + path.sep;
  const homeDirectory = environment.HOME?.trim() || environment.USERPROFILE?.trim() || os.homedir();
  const fallbackDirectories = [
    path.join(homeDirectory, '.antigravity', 'bin'),
    path.join(homeDirectory, '.local', 'bin'),
    path.join(homeDirectory, '.gemini', 'antigravity-cli', 'bin'),
  ];
  const pathDirectories = (environment[pathKey] ?? '').split(path.delimiter).filter(Boolean);
  const directories = isPath
    ? ['']
    : [...new Set([...pathDirectories, ...fallbackDirectories])];

  for (const directory of directories) {
    if (!configured && /(?:^|[/\\])node_modules[/\\]\.bin[/\\]?$/.test(directory)) continue;
    for (const extension of extensions) {
      const candidate = path.resolve(directory, command + extension);
      try {
        fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
        if (!fs.statSync(candidate).isFile()) continue;
        if (!configured && fs.realpathSync(candidate).startsWith(appModules)) continue;
        return candidate;
      } catch {
        // Keep checking remaining directories; an explicit path falls through to throw.
      }
    }
  }
  throw new AppError(
    'Antigravity CLI (agy) is not installed or executable. Install Antigravity CLI separately and add it to PATH, or set CLOUDCLI_ANTIGRAVITY_PATH.',
    {
      code: 'ANTIGRAVITY_CLI_NOT_INSTALLED',
      statusCode: 503,
    },
  );
}

// ---------------------------
//----------------- CLI VERSION PROBE UTILITIES ------------
/**
 * Pulls the version number out of what a CLI prints for `--version`.
 *
 * Each provider CLI wraps it differently: `2.1.295 (Claude Code)`,
 * `codex-cli 0.156.1`, a bare `1.18.25` from OpenCode, and the date-based
 * `2026.07.20-8cc9c0b` from cursor-agent. This returns the first
 * `major.minor.patch` token with any `-prerelease` or `+build` suffix, or null
 * when the text has none.
 */
function parseCliVersion(output: string): string | null {
  const match = stripAnsiSequences(output).match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z][0-9A-Za-z.+-]*)?/);
  return match ? match[0] : null;
}

/**
 * Runs `<command> --version` and reports whether the CLI is there and which
 * version it is.
 *
 * cross-spawn's sync form does not throw for a command it cannot start; it
 * returns `{ error }` (ENOENT, EACCES, ...). Checks that only caught
 * exceptions therefore reported a missing CLI as installed. Any such error now
 * means "not installed", except ETIMEDOUT: that `--version` did start and was
 * only slow, so the CLI counts as installed with an unknown version.
 *
 * Synchronous on purpose: provider status checks already ran `--version` this
 * way, and the 5 s timeout bounds the wait. Used by every provider's auth
 * status (`installed` and `installedVersion`) and by the providers module's
 * CLI update service (the version before and after an update).
 */
export function probeCliVersion(command: string, args: string[] = ['--version']): CliVersionProbe {
  const result = spawn.sync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
    windowsHide: true,
  });

  if (result.error) {
    const timedOut = (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    return { installed: timedOut, exitCode: null, version: null };
  }

  return {
    installed: true,
    exitCode: result.status,
    version: result.status === 0 ? parseCliVersion(String(result.stdout ?? '')) : null,
  };
}

// ---------------------------
//----------------- RUNTIME PATH RESOLUTION UTILITIES ------------
/**
 * Resolves the directory containing an ES module from `import.meta.url`.
 * Backend entrypoints and feature composition roots use this instead of
 * recreating CommonJS `__dirname` logic.
 */
export function getModuleDirectory(importMetaUrl: string): string {
  return path.dirname(fileURLToPath(importMetaUrl));
}

/**
 * Walks upward to the nearest `server` directory in either source or compiled
 * output. Callers use this stable anchor for server-relative resources.
 */
export function findServerRoot(startDirectory: string): string {
  let currentDirectory = startDirectory;
  while (path.basename(currentDirectory) !== 'server') {
    const parentDirectory = path.dirname(currentDirectory);
    if (parentDirectory === currentDirectory) {
      throw new Error(`Could not resolve the backend server root from "${startDirectory}".`);
    }
    currentDirectory = parentDirectory;
  }
  return currentDirectory;
}

/**
 * Resolves the application root from a source or `dist-server/server` path so
 * package-level resources work identically before and after compilation.
 */
export function findApplicationRoot(startDirectory: string): string {
  const serverRoot = findServerRoot(startDirectory);
  const parentDirectory = path.dirname(serverRoot);
  return path.basename(parentDirectory) === 'dist-server'
    ? path.dirname(parentDirectory)
    : parentDirectory;
}

//----------------- CHAT ATTACHMENT VALIDATION ------------
const SECRET_LABEL_LIMIT = 100;
const SHELL_IDENTIFIER = '[A-Za-z_][A-Za-z0-9_]*';
// Only this names-only grammar can be carried back from a client into the provider prompt.
const SECRET_LABEL_PATTERN = new RegExp(
  String.raw`^ENV: ${SHELL_IDENTIFIER}(?:, ${SHELL_IDENTIFIER}){0,${SECRET_LABEL_LIMIT - 1}}$`,
);

/**
 * Projects uses this locale-neutral display name for secret attachments. Call only with validated
 * shell identifiers in file order. Every name is listed because the agent never reads the file.
 */
export function formatProjectSecretLabel(names: string[]): string {
  return `ENV: ${names.join(', ')}`;
}

/**
 * WebSocket sends, provider steering and queue admission share this boundary.
 * Project paths must come from the session row. Only existing, regular files
 * directly in that project's real .secrets directory may supplement uploads.
 */
export function filterChatAttachments(
  attachments: unknown,
  projectPath?: string | null,
  assetsRoot = getGlobalImageAssetsDir(),
): ChatAttachmentDescriptor[] {
  const store = path.resolve(assetsRoot);
  return normalizeAttachmentDescriptors(attachments).flatMap(descriptor => {
    const candidate = descriptor.path;
    // The prompt serializer uses POSIX separators, including for Windows providers.
    if (candidate.split(/[\\/]/).includes('..') || (path.sep === '/' && candidate.includes('\\'))) return [];
    const resolved = path.resolve(store, candidate);
    const parent = path.dirname(resolved);
    const name = path.basename(resolved);
    if (parent === store && !name.startsWith('..')) {
      // Never pass a bare upload name to a provider that resolves it against its cwd.
      return [path.isAbsolute(candidate) ? descriptor : { ...descriptor, path: toPosixPath(resolved) }];
    }
    if (!projectPath || !path.isAbsolute(candidate) || path.basename(parent) !== '.secrets') return [];
    try {
      const directory = path.join(fs.realpathSync(projectPath), '.secrets');
      if (parent !== directory && parent !== path.resolve(projectPath, '.secrets')) return [];
      const expected = path.join(directory, name);
      if (fs.realpathSync(resolved) !== expected) return [];
      const file = fs.lstatSync(resolved);
      if (!file.isFile() || file.nlink !== 1) return [];
      const label = name.endsWith('.env') && descriptor.name && descriptor.name.length <= 65536
        && SECRET_LABEL_PATTERN.test(descriptor.name) ? descriptor.name : name;
      return [{ path: toPosixPath(expected), name: label, mimeType: 'text/plain', size: file.size }];
    } catch {
      return [];
    }
  });
}

// ---------------------------
//----------------- GIT WORKSPACE METADATA UTILITIES ------------
/**
 * Reads the checked-out Git branch name for a workspace directory without
 * spawning a subprocess.
 *
 * Walks upward from `projectPath` looking for a `.git` directory or a worktree
 * `.git` pointer file (`gitdir: ...`), then parses its `HEAD` file. Returns
 * `null` when the path is not inside a Git repository, cannot be read, or is in
 * a detached HEAD state.
 */
export function readWorkspaceGitBranchSync(projectPath: string | null | undefined): string | null {
  const trimmed = typeof projectPath === 'string' ? projectPath.trim() : '';
  if (!trimmed) {
    return null;
  }

  let currentDir = path.resolve(trimmed);
  for (let depth = 0; depth < 25; depth += 1) {
    const dotGitPath = path.join(currentDir, '.git');
    try {
      const statResult = fs.statSync(dotGitPath);
      let gitDir: string | null = null;
      if (statResult.isDirectory()) {
        gitDir = dotGitPath;
      } else if (statResult.isFile()) {
        const pointer = fs.readFileSync(dotGitPath, 'utf8').trim();
        const match = /^gitdir:\s*(.+)$/i.exec(pointer);
        if (match?.[1]) {
          gitDir = path.resolve(currentDir, match[1].trim());
        }
      }

      if (gitDir) {
        const headContent = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(headContent);
        return refMatch?.[1]?.trim() || null;
      }
    } catch {
      // Not at this level; continue walking up toward filesystem root.
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      break;
    }
    currentDir = parentDir;
  }

  return null;
}
