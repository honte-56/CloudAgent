import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import type { GuestSandboxProvider } from '@/shared/index.js';
import { AppError } from '@/shared/index.js';

import { resolveHostProviderBinary } from './guest-credentials-sync.service.js';

const execFileAsync = promisify(execFile);

const DEFAULT_GUEST_IMAGE = 'cloudagent-guest:latest';
const DEFAULT_MEMORY_LIMIT = '4g';
const DEFAULT_CPU_LIMIT = '2';
const DEFAULT_PIDS_LIMIT = '512';
const HEALTH_POLL_INTERVAL_MS = 250;
const HEALTH_WAIT_TIMEOUT_MS = 25_000;

type DockerCommandResult = {
  stdout: string;
  stderr: string;
};

type DockerRunner = (args: string[], timeoutMs?: number) => Promise<DockerCommandResult>;

type GuestContainerRuntimeState = 'running' | 'stopped' | 'missing';

type GuestContainerLaunchSpec = {
  containerName: string;
  slug: string;
  username: string;
  hostPort: number;
  workspacePath: string;
  homePath: string;
  internalToken: string;
  allowedProviders: GuestSandboxProvider[];
  defaultLanguage?: string | null;
};

type GuestDockerStatus = {
  dockerAvailable: boolean;
  imageName: string;
  imageReady: boolean;
  error?: string;
};

type GuestDockerServiceDependencies = {
  appRoot: string;
  imageName?: string;
  nodeRoot?: string;
  uid?: number;
  gid?: number;
  memoryLimit?: string;
  cpuLimit?: string;
  pidsLimit?: string;
  runDocker?: DockerRunner;
  probeHealth?: (hostPort: number) => Promise<boolean>;
  wait?: (ms: number) => Promise<void>;
  resolveProviderBinary?: (provider: GuestSandboxProvider) => string | null;
};

function defaultRunDocker(args: string[], timeoutMs = 30_000): Promise<DockerCommandResult> {
  return execFileAsync('docker', args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  }).then(({ stdout, stderr }) => ({
    stdout: String(stdout ?? ''),
    stderr: String(stderr ?? ''),
  }));
}

async function defaultProbeHealth(hostPort: number): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const response = await fetch(`http://127.0.0.1:${hostPort}/health`, {
        signal: controller.signal,
      });
      return response.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

function defaultResolveNodeRoot(): string {
  const realNodeExecutable = fs.realpathSync(process.execPath);
  return path.dirname(path.dirname(realNodeExecutable));
}

function defaultResolveProviderBinary(provider: GuestSandboxProvider): string | null {
  return resolveHostProviderBinary(provider);
}

function mapProviderContainerBinaryName(provider: GuestSandboxProvider): string {
  if (provider === 'antigravity') {
    return 'agy';
  }
  return provider;
}

function readExecErrorDetail(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const execError = error as Error & { stderr?: string | Buffer; stdout?: string | Buffer };
  const stderr = execError.stderr ? String(execError.stderr).trim() : '';
  const stdout = execError.stdout ? String(execError.stdout).trim() : '';
  return stderr || stdout || error.message;
}

/**
 * Used by Guest Sandboxes module composition and tests to manage guest Docker
 * base image builds and per-guest container lifecycles.
 */
export function createGuestDockerService(dependencies: GuestDockerServiceDependencies) {
  const imageName = dependencies.imageName ?? (process.env.CLOUDCLI_GUEST_IMAGE || DEFAULT_GUEST_IMAGE);
  const runDocker = dependencies.runDocker ?? defaultRunDocker;
  const probeHealth = dependencies.probeHealth ?? defaultProbeHealth;
  const wait = dependencies.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const resolveProviderBinary = dependencies.resolveProviderBinary ?? defaultResolveProviderBinary;
  const uid = dependencies.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 1000);
  const gid = dependencies.gid ?? (typeof process.getgid === 'function' ? process.getgid() : 1000);
  const memoryLimit = dependencies.memoryLimit ?? (process.env.CLOUDCLI_GUEST_MEMORY || DEFAULT_MEMORY_LIMIT);
  const cpuLimit = dependencies.cpuLimit ?? (process.env.CLOUDCLI_GUEST_CPUS || DEFAULT_CPU_LIMIT);
  const pidsLimit = dependencies.pidsLimit ?? (process.env.CLOUDCLI_GUEST_PIDS_LIMIT || DEFAULT_PIDS_LIMIT);
  const resolveNodeRoot = () => dependencies.nodeRoot ?? defaultResolveNodeRoot();

  const buildDockerRunArgs = (spec: GuestContainerLaunchSpec): string[] => {
    const args: string[] = [
      'run',
      '--detach',
      '--name',
      spec.containerName,
      '--user',
      `${uid}:${gid}`,
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges:true',
      '--memory',
      memoryLimit,
      '--cpus',
      cpuLimit,
      '--pids-limit',
      pidsLimit,
      '--label',
      'cloudagent.managed=true',
      '--label',
      `cloudagent.guest_slug=${spec.slug}`,
      '-p',
      `127.0.0.1:${spec.hostPort}:3001`,
      '-v',
      `${dependencies.appRoot}:/opt/cloudagent:ro`,
      '-v',
      `${resolveNodeRoot()}:/opt/node:ro`,
      '-v',
      `${spec.workspacePath}:/workspace:rw`,
      '-v',
      `${spec.homePath}:/home/guest:rw`,
    ];

    for (const provider of spec.allowedProviders) {
      const hostBinary = resolveProviderBinary(provider);
      if (hostBinary) {
        args.push('-v', `${hostBinary}:/usr/local/bin/${mapProviderContainerBinaryName(provider)}:ro`);
      }
    }

    const envEntries: Array<[string, string]> = [
      ['HOME', '/home/guest'],
      ['USER', 'guest'],
      ['SHELL', '/bin/bash'],
      ['PATH', '/usr/local/bin:/opt/node/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin'],
      ['HOST', '0.0.0.0'],
      ['SERVER_PORT', '3001'],
      ['DATABASE_PATH', '/home/guest/.cloudcli/auth.db'],
      ['WORKSPACES_ROOT', '/workspace'],
      ['CLOUDCLI_GUEST_INSTANCE', '1'],
      ['CLOUDCLI_GUEST_DEFAULT_WORKSPACE', '/workspace'],
      ['CLOUDCLI_GUEST_USERNAME', spec.username],
      ['CLOUDCLI_GUEST_ALLOWED_PROVIDERS', spec.allowedProviders.join(',')],
      ['CLOUDCLI_INTERNAL_PROXY_TOKEN', spec.internalToken],
      // Headless Linux containers lack D-Bus keyring; force agy to use its file token store.
      ['SSH_CONNECTION', '127.0.0.1 0 127.0.0.1 22'],
      ...(spec.defaultLanguage?.trim()
        ? [['CLOUDCLI_DEFAULT_LANGUAGE', spec.defaultLanguage.trim()] as [string, string]]
        : []),
    ];

    for (const [key, value] of envEntries) {
      args.push('-e', `${key}=${value}`);
    }

    args.push(imageName);
    return args;
  };

  return {
    getImageName(): string {
      return imageName;
    },

    buildDockerRunArgs,

    async getDockerStatus(): Promise<GuestDockerStatus> {
      try {
        await runDocker(['version', '--format', '{{.Server.Version}}'], 5_000);
      } catch (error) {
        return {
          dockerAvailable: false,
          imageName,
          imageReady: false,
          error: readExecErrorDetail(error),
        };
      }

      try {
        await runDocker(['image', 'inspect', imageName, '--format', '{{.Id}}'], 5_000);
        return {
          dockerAvailable: true,
          imageName,
          imageReady: true,
        };
      } catch {
        return {
          dockerAvailable: true,
          imageName,
          imageReady: false,
        };
      }
    },

    async buildGuestImage(): Promise<{ imageName: string }> {
      const dockerfileDir = path.join(dependencies.appRoot, 'docker', 'guest');
      try {
        await runDocker(
          [
            'build',
            '--build-arg',
            `GUEST_UID=${uid}`,
            '--build-arg',
            `GUEST_GID=${gid}`,
            '-t',
            imageName,
            dockerfileDir,
          ],
          5 * 60 * 1000,
        );
        return { imageName };
      } catch (error) {
        throw new AppError(`Failed to build guest Docker image: ${readExecErrorDetail(error)}`, {
          code: 'GUEST_IMAGE_BUILD_FAILED',
          statusCode: 500,
        });
      }
    },

    async listManagedContainerStates(): Promise<Map<string, GuestContainerRuntimeState>> {
      const states = new Map<string, GuestContainerRuntimeState>();
      try {
        const { stdout } = await runDocker(
          ['ps', '-a', '--filter', 'label=cloudagent.managed=true', '--format', '{{.Names}}\t{{.State}}'],
          5_000,
        );
        for (const line of stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) {
            continue;
          }
          const [name, rawState] = trimmed.split('\t');
          if (!name) {
            continue;
          }
          states.set(name, rawState === 'running' ? 'running' : 'stopped');
        }
      } catch {
        // Docker unavailable; callers read missing state cleanly.
      }
      return states;
    },

    async inspectContainerState(containerName: string): Promise<GuestContainerRuntimeState> {
      try {
        const { stdout } = await runDocker(['inspect', '-f', '{{.State.Running}}', containerName], 5_000);
        return stdout.trim() === 'true' ? 'running' : 'stopped';
      } catch {
        return 'missing';
      }
    },

    async ensureContainerStarted(spec: GuestContainerLaunchSpec, options: { forceRecreate?: boolean } = {}): Promise<void> {
      if (!options.forceRecreate) {
        const currentState = await this.inspectContainerState(spec.containerName);
        if (currentState === 'running' && await probeHealth(spec.hostPort)) {
          return;
        }
      }

      // Recreating guarantees mounted CLI realpaths and allowed provider lists
      // reflect the latest host state while preserving /workspace and /home/guest.
      await runDocker(['rm', '-f', spec.containerName], 10_000).catch(() => undefined);

      try {
        await runDocker(buildDockerRunArgs(spec), 20_000);
      } catch (error) {
        throw new AppError(`Failed to start guest container: ${readExecErrorDetail(error)}`, {
          code: 'GUEST_CONTAINER_START_FAILED',
          statusCode: 500,
        });
      }

      const deadline = Date.now() + HEALTH_WAIT_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (await probeHealth(spec.hostPort)) {
          return;
        }

        const state = await this.inspectContainerState(spec.containerName);
        if (state !== 'running') {
          const logs = await runDocker(['logs', '--tail', '30', spec.containerName], 5_000)
            .then(({ stdout, stderr }) => `${stdout}\n${stderr}`.trim())
            .catch(() => '');
          throw new AppError(
            `Guest container exited before becoming ready${logs ? `: ${logs.slice(-500)}` : ''}`,
            {
              code: 'GUEST_CONTAINER_START_FAILED',
              statusCode: 500,
            },
          );
        }

        await wait(HEALTH_POLL_INTERVAL_MS);
      }

      throw new AppError('Timed out waiting for guest container health check', {
        code: 'GUEST_CONTAINER_TIMEOUT',
        statusCode: 504,
      });
    },

    async stopContainer(containerName: string): Promise<void> {
      await runDocker(['stop', '-t', '5', containerName], 15_000).catch(() => undefined);
    },

    async removeContainer(containerName: string): Promise<void> {
      await runDocker(['rm', '-f', containerName], 15_000).catch(() => undefined);
    },
  };
}
