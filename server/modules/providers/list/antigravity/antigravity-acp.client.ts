import type { ChildProcess, ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

import spawn from 'cross-spawn';

import type { AnyRecord } from '@/shared/index.js';
import { resolveAntigravityExecutablePath } from '@/shared/index.js';

type PendingAcpCall = {
  resolve: (result: AnyRecord) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

type TrackedTerminal = {
  child: ChildProcess;
  output: string;
  truncated: boolean;
  outputByteLimit: number;
  exited: boolean;
  exitCode: number | null;
  signal: string | null;
  exitPromise: Promise<{ exitCode: number | null; signal: string | null }>;
};

export type AcpServerRequestHandler = (
  method: string,
  params: AnyRecord,
  reply: (result: AnyRecord) => void,
  id: string | number,
) => boolean;

export type AntigravityAcpClientOptions = {
  cwd?: string;
  environment?: NodeJS.ProcessEnv;
  launcher?: string;
  isPlanMode?: () => boolean;
  onNotification?: (method: string, params: AnyRecord) => void;
  onFailure?: (error: Error) => void;
  onRequest?: AcpServerRequestHandler;
};

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_TERMINAL_OUTPUT_LIMIT = 131_072;

function resolveWorkspaceTargetPath(cwd: string, rawPath: string): string {
  return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);
}

function appendTerminalOutput(terminal: TrackedTerminal, chunk: string | Buffer): void {
  const next = `${terminal.output}${String(chunk)}`;
  const bytes = Buffer.byteLength(next, 'utf8');
  if (bytes <= terminal.outputByteLimit) {
    terminal.output = next;
    return;
  }

  terminal.truncated = true;
  // Slice on UTF-8 byte boundary from the tail to respect ACP's outputByteLimit.
  const buffer = Buffer.from(next, 'utf8');
  terminal.output = buffer.subarray(buffer.length - terminal.outputByteLimit).toString('utf8');
}

function mergeTerminalEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  rawEnv: unknown,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...baseEnvironment };
  if (Array.isArray(rawEnv)) {
    for (const entry of rawEnv) {
      if (entry && typeof entry === 'object') {
        const name = typeof (entry as AnyRecord).name === 'string' ? (entry as AnyRecord).name : '';
        const value = typeof (entry as AnyRecord).value === 'string' ? (entry as AnyRecord).value : '';
        if (name) {
          merged[name] = value;
        }
      }
    }
    return merged;
  }

  if (rawEnv && typeof rawEnv === 'object') {
    for (const [key, value] of Object.entries(rawEnv as Record<string, unknown>)) {
      if (typeof value === 'string') {
        merged[key] = value;
      }
    }
  }
  return merged;
}

/**
 * Minimal JSON-RPC 2.0 client for `agy acp` (Agent Client Protocol) over stdio.
 *
 * Used by Antigravity's live runtime and model discovery adapter so both share
 * the same newline-delimited protocol framing and reverse-RPC file/terminal
 * workspace handlers without adding an external SDK dependency.
 */
export class AntigravityAcpClient {
  private child: ChildProcessWithoutNullStreams;
  private reader: readline.Interface;
  private pending = new Map<number, PendingAcpCall>();
  private terminals = new Map<string, TrackedTerminal>();
  private nextId = 1;
  private closed = false;
  private stderr = '';
  private initializeResult: AnyRecord | null = null;
  private readonly cwd: string;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly isPlanMode: () => boolean;
  private readonly onNotification: (method: string, params: AnyRecord) => void;
  private readonly onFailure: (error: Error) => void;
  private readonly onRequest?: AcpServerRequestHandler;

  constructor(options: AntigravityAcpClientOptions = {}) {
    this.cwd = options.cwd || process.cwd();
    const baseEnvironment = options.environment ?? process.env;
    // Headless Linux systemd services lack D-Bus keyring; force agy to use its
    // file-based SSH token store just like an SSH login session.
    this.environment = process.platform === 'linux'
      && !baseEnvironment.DISPLAY
      && !baseEnvironment.WAYLAND_DISPLAY
      && !baseEnvironment.SSH_CONNECTION
      ? { ...baseEnvironment, SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 22' }
      : baseEnvironment;
    this.isPlanMode = options.isPlanMode ?? (() => false);
    this.onNotification = options.onNotification ?? (() => {});
    this.onFailure = options.onFailure ?? (() => {});
    this.onRequest = options.onRequest;

    const command = options.launcher ? process.execPath : resolveAntigravityExecutablePath(this.environment);
    const args = options.launcher ? [options.launcher, 'acp'] : ['acp'];

    this.child = spawn(command, args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.environment,
    }) as ChildProcessWithoutNullStreams;

    this.reader = readline.createInterface({ input: this.child.stdout });
    this.child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + String(chunk)).slice(-2000);
    });
    this.child.on('error', (error) => this.fail(error));
    this.child.stdin.on('error', (error) => this.fail(error));
    this.child.stdout.on('error', (error) => this.fail(error));
    this.child.on('exit', (code, signal) => {
      this.fail(new Error(
        `Antigravity ACP exited (code ${code ?? 'null'}, signal ${signal ?? 'null'})${this.stderr ? `: ${this.stderr.trim()}` : ''}`,
      ));
    });

    this.reader.on('line', (line) => {
      if (!line.trim()) {
        return;
      }

      let message: AnyRecord;
      try {
        message = JSON.parse(line) as AnyRecord;
      } catch {
        return;
      }

      if (typeof message.method === 'string' && message.id !== undefined) {
        void this.handleIncomingRequest(message.id as string | number, message.method, (message.params as AnyRecord) || {});
        return;
      }

      if (message.id !== undefined) {
        const pending = this.pending.get(Number(message.id));
        if (!pending) {
          return;
        }
        this.pending.delete(Number(message.id));
        if (pending.timer) {
          clearTimeout(pending.timer);
        }
        if (message.error) {
          const rpcError = new Error(message.error.message || 'Antigravity ACP request failed') as Error & { code?: number };
          if (typeof message.error.code === 'number') {
            rpcError.code = message.error.code;
          }
          pending.reject(rpcError);
        } else {
          pending.resolve((message.result as AnyRecord) || {});
        }
        return;
      }

      if (typeof message.method === 'string') {
        try {
          this.onNotification(message.method, (message.params as AnyRecord) || {});
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
  }

  get capabilities(): AnyRecord | null {
    return (this.initializeResult?.agentCapabilities as AnyRecord) ?? null;
  }

  async initialize(): Promise<AnyRecord> {
    const result = await this.call('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'cloudagent', title: 'CloudAgent', version: '1.37.7' },
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
        elicitation: { form: true },
      },
    });
    this.initializeResult = result;
    return result;
  }

  call(method: string, params: AnyRecord, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<AnyRecord> {
    if (this.closed) {
      return Promise.reject(new Error('Antigravity ACP connection is closed.'));
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            const entry = this.pending.get(id);
            if (!entry) {
              return;
            }
            this.pending.delete(id);
            reject(new Error(`Antigravity ACP "${method}" timed out after ${timeoutMs}ms.`));
          }, timeoutMs)
        : undefined;

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        this.pending.delete(id);
        if (timer) {
          clearTimeout(timer);
        }
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params: AnyRecord): void {
    if (this.closed) {
      return;
    }
    try {
      this.write({ jsonrpc: '2.0', method, params });
    } catch {
      // Ignore late notifications on a closing pipe.
    }
  }

  close(error?: Error): void {
    if (this.closed) {
      return;
    }
    this.closed = true;

    const reason = error ?? new Error('Antigravity ACP connection closed.');
    for (const pending of this.pending.values()) {
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      pending.reject(reason);
    }
    this.pending.clear();

    for (const terminal of this.terminals.values()) {
      this.terminateProcess(terminal.child);
    }
    this.terminals.clear();

    try {
      this.reader.close();
    } catch {
      // Ignore reader cleanup errors.
    }
    this.terminateProcess(this.child);
  }

  private write(message: AnyRecord): void {
    if (this.closed) {
      throw new Error('Antigravity ACP connection is closed.');
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private sendResult(id: string | number, result: AnyRecord): void {
    if (this.closed) {
      return;
    }
    this.write({ jsonrpc: '2.0', id, result });
  }

  private sendError(id: string | number, code: number, message: string): void {
    if (this.closed) {
      return;
    }
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private async handleIncomingRequest(
    id: string | number,
    method: string,
    params: AnyRecord,
  ): Promise<void> {
    let answered = false;
    const reply = (result: AnyRecord) => {
      if (answered) {
        return;
      }
      answered = true;
      this.sendResult(id, result);
    };

    try {
      if (this.onRequest?.(method, params, reply, id)) {
        return;
      }

      if (method === 'session/request_permission') {
        reply({ outcome: { outcome: 'cancelled' } });
        return;
      }

      if (method === 'elicitation/create') {
        reply({ action: 'cancel' });
        return;
      }

      const builtin = await this.handleBuiltinClientRequest(method, params);
      if (builtin.handled) {
        if (builtin.error) {
          this.sendError(id, builtin.error.code, builtin.error.message);
        } else {
          reply(builtin.result ?? {});
        }
        return;
      }

      this.sendError(id, -32601, `Unsupported ACP client method "${method}".`);
    } catch (error) {
      if (!answered) {
        this.sendError(id, -32000, error instanceof Error ? error.message : String(error));
      }
    }
  }

  private async handleBuiltinClientRequest(
    method: string,
    params: AnyRecord,
  ): Promise<{ handled: boolean; result?: AnyRecord; error?: { code: number; message: string } }> {
    switch (method) {
      case 'fs/read_text_file': {
        const rawPath = typeof params.path === 'string' ? params.path : '';
        if (!rawPath) {
          return { handled: true, error: { code: -32602, message: 'path is required.' } };
        }
        const targetPath = resolveWorkspaceTargetPath(this.cwd, rawPath);
        const text = await readFile(targetPath, 'utf8');
        const line = typeof params.line === 'number' && params.line >= 1 ? Math.floor(params.line) : undefined;
        const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : undefined;
        if (line === undefined && limit === undefined) {
          return { handled: true, result: { content: text } };
        }
        const lines = text.split('\n');
        const startIndex = line ? line - 1 : 0;
        const endIndex = limit ? startIndex + limit : lines.length;
        return { handled: true, result: { content: lines.slice(startIndex, endIndex).join('\n') } };
      }

      case 'fs/write_text_file': {
        if (this.isPlanMode()) {
          return { handled: true, error: { code: -32000, message: 'File writes are disabled in plan mode.' } };
        }
        const rawPath = typeof params.path === 'string' ? params.path : '';
        const content = typeof params.content === 'string' ? params.content : '';
        if (!rawPath) {
          return { handled: true, error: { code: -32602, message: 'path is required.' } };
        }
        const targetPath = resolveWorkspaceTargetPath(this.cwd, rawPath);
        await mkdir(path.dirname(targetPath), { recursive: true });
        await writeFile(targetPath, content, 'utf8');
        return { handled: true, result: {} };
      }

      case 'terminal/create': {
        const command = typeof params.command === 'string' ? params.command.trim() : '';
        if (!command) {
          return { handled: true, error: { code: -32602, message: 'command is required.' } };
        }
        const args = Array.isArray(params.args)
          ? params.args.filter((entry): entry is string => typeof entry === 'string')
          : [];
        const terminalCwd = typeof params.cwd === 'string' && params.cwd.trim()
          ? resolveWorkspaceTargetPath(this.cwd, params.cwd)
          : this.cwd;
        const outputByteLimit = typeof params.outputByteLimit === 'number' && params.outputByteLimit > 0
          ? Math.floor(params.outputByteLimit)
          : DEFAULT_TERMINAL_OUTPUT_LIMIT;
        const env = mergeTerminalEnvironment(this.environment, params.env);
        const child = args.length > 0
          ? spawn(command, args, { cwd: terminalCwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
          : spawn(command, { cwd: terminalCwd, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const terminalId = randomUUID();
        let resolveExit!: (status: { exitCode: number | null; signal: string | null }) => void;
        const exitPromise = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
          resolveExit = resolve;
        });
        const terminal: TrackedTerminal = {
          child,
          output: '',
          truncated: false,
          outputByteLimit,
          exited: false,
          exitCode: null,
          signal: null,
          exitPromise,
        };
        this.terminals.set(terminalId, terminal);
        child.stdout?.on('data', (chunk) => appendTerminalOutput(terminal, chunk));
        child.stderr?.on('data', (chunk) => appendTerminalOutput(terminal, chunk));
        child.once('error', (error) => {
          appendTerminalOutput(terminal, `${error.message}\n`);
          if (!terminal.exited) {
            terminal.exited = true;
            terminal.exitCode = 1;
            resolveExit({ exitCode: 1, signal: null });
          }
        });
        child.once('exit', (code, signal) => {
          if (!terminal.exited) {
            terminal.exited = true;
            terminal.exitCode = code;
            terminal.signal = signal;
            resolveExit({ exitCode: code, signal });
          }
        });
        return { handled: true, result: { terminalId } };
      }

      case 'terminal/output': {
        const terminalId = typeof params.terminalId === 'string' ? params.terminalId : '';
        const terminal = this.terminals.get(terminalId);
        if (!terminal) {
          return { handled: true, error: { code: -32000, message: `Unknown terminal "${terminalId}".` } };
        }
        return {
          handled: true,
          result: {
            output: terminal.output,
            truncated: terminal.truncated,
            ...(terminal.exited
              ? { exitStatus: { exitCode: terminal.exitCode, signal: terminal.signal } }
              : {}),
          },
        };
      }

      case 'terminal/wait_for_exit': {
        const terminalId = typeof params.terminalId === 'string' ? params.terminalId : '';
        const terminal = this.terminals.get(terminalId);
        if (!terminal) {
          return { handled: true, error: { code: -32000, message: `Unknown terminal "${terminalId}".` } };
        }
        const status = await terminal.exitPromise;
        return { handled: true, result: status };
      }

      case 'terminal/kill': {
        const terminalId = typeof params.terminalId === 'string' ? params.terminalId : '';
        const terminal = this.terminals.get(terminalId);
        if (terminal) {
          this.terminateProcess(terminal.child);
        }
        return { handled: true, result: {} };
      }

      case 'terminal/release': {
        const terminalId = typeof params.terminalId === 'string' ? params.terminalId : '';
        const terminal = this.terminals.get(terminalId);
        if (terminal) {
          this.terminateProcess(terminal.child);
          this.terminals.delete(terminalId);
        }
        return { handled: true, result: {} };
      }

      default:
        return { handled: false };
    }
  }

  private terminateProcess(child: ChildProcess): void {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    try {
      if (process.platform === 'win32' && child.pid) {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        killer.on('error', () => {
          child.kill();
        });
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      // Ignore already-exited processes.
    }
  }

  private fail(error: Error): void {
    if (this.closed) {
      return;
    }
    this.close(error);
    this.onFailure(error);
  }
}
