import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AntigravityAcpClient, type AntigravityAcpClientOptions } from '@/modules/providers/list/antigravity/antigravity-acp.client.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/index.js';
import {
  readObjectRecord,
  readOptionalString,
} from '@/shared/index.js';
import { buildDefaultProviderCurrentActiveModel } from '@/shared/utils.js';

const MODEL_CACHE_TTL_MS = 5 * 60_000;
const MODEL_PROBE_FAILURE_TTL_MS = 30_000;
const MODEL_PROBE_TIMEOUT_MS = 8_000;

/** Curated Antigravity catalog used when `agy` is unavailable or unauthenticated. */
export const ANTIGRAVITY_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'gemini-4-carbon-high',
      label: 'Gemini 4 Carbon (High)',
      description: 'Antigravity flagship reasoning model',
      effort: {
        default: 'high',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
      },
    },
    {
      value: 'gemini-4-argon',
      label: 'Gemini 4 Argon',
      description: 'Fast general-purpose Antigravity model',
      effort: {
        default: 'medium',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
      },
    },
    {
      value: 'gemini-3.1-pro',
      label: 'Gemini 3.1 Pro',
      description: 'Balanced pro reasoning model',
      effort: {
        default: 'medium',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
      },
    },
    {
      value: 'gemini-3-flash',
      label: 'Gemini 3 Flash',
      description: 'Low-latency Gemini Flash model',
      effort: {
        default: 'low',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
      },
    },
    {
      value: 'claude-sonnet-4-6',
      label: 'Claude Sonnet 4.6',
      description: 'Anthropic Claude via Antigravity',
      effort: {
        default: 'medium',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
      },
    },
  ],
  DEFAULT: 'gemini-4-carbon-high',
};

function parseAcpSessionModels(sessionResult: AnyRecord): ProviderModelsDefinition | null {
  const modelsInfo = readObjectRecord(sessionResult.models);
  const availableModels = Array.isArray(modelsInfo?.availableModels)
    ? modelsInfo.availableModels
    : null;
  const options: ProviderModelOption[] = [];

  if (availableModels) {
    for (const raw of availableModels) {
      const entry = readObjectRecord(raw);
      const value = readOptionalString(entry?.modelId) ?? readOptionalString(entry?.id);
      if (!value || options.some((existing) => existing.value === value)) {
        continue;
      }
      options.push({
        value,
        label: readOptionalString(entry?.name) ?? value,
        description: readOptionalString(entry?.description),
      });
    }
  }

  if (options.length === 0 && Array.isArray(sessionResult.configOptions)) {
    for (const rawOpt of sessionResult.configOptions) {
      const opt = readObjectRecord(rawOpt);
      if (readOptionalString(opt?.category) !== 'model' && readOptionalString(opt?.id) !== 'model') {
        continue;
      }
      if (!Array.isArray(opt?.options)) {
        continue;
      }
      for (const rawChoice of opt.options) {
        const choice = readObjectRecord(rawChoice);
        const value = readOptionalString(choice?.value);
        if (!value || options.some((existing) => existing.value === value)) {
          continue;
        }
        options.push({
          value,
          label: readOptionalString(choice?.name) ?? value,
          description: readOptionalString(choice?.description),
        });
      }
    }
  }

  if (options.length === 0) {
    return null;
  }

  const currentModelId = readOptionalString(modelsInfo?.currentModelId);
  return {
    OPTIONS: options,
    DEFAULT: currentModelId && options.some((opt) => opt.value === currentModelId)
      ? currentModelId
      : options[0].value,
  };
}

async function probeAcpModels(
  makeClient: (options: AntigravityAcpClientOptions) => AntigravityAcpClient = (options) => new AntigravityAcpClient(options),
): Promise<ProviderModelsDefinition | null> {
  const client = makeClient({ cwd: os.tmpdir() });
  try {
    await Promise.race([
      (async () => {
        await client.initialize();
      })(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Antigravity ACP model probe timed out.')), MODEL_PROBE_TIMEOUT_MS)),
    ]);
    const session = await client.call('session/new', { cwd: os.tmpdir(), mcpServers: [] }, MODEL_PROBE_TIMEOUT_MS);
    return parseAcpSessionModels(session);
  } catch {
    return null;
  } finally {
    client.close();
  }
}

/** Provider registry model adapter for Antigravity ACP discovery and CLI settings. */
export class AntigravityProviderModels implements IProviderModels {
  private cachedModels: { definition: ProviderModelsDefinition; expiresAt: number } | null = null;
  private pendingRead: Promise<ProviderModelsDefinition> | null = null;

  constructor(
    private readonly readModels: () => Promise<ProviderModelsDefinition | null> = () => probeAcpModels(),
    private readonly now: () => number = Date.now,
  ) {}

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    if (this.cachedModels && this.now() < this.cachedModels.expiresAt) {
      return structuredClone(this.cachedModels.definition);
    }

    this.pendingRead ??= this.readModels()
      .catch(() => null)
      .then((discovered) => {
        if (discovered && discovered.OPTIONS.length > 0) {
          this.cachedModels = {
            definition: discovered,
            expiresAt: this.now() + MODEL_CACHE_TTL_MS,
          };
          return discovered;
        }
        const fallback = this.cachedModels?.definition ?? ANTIGRAVITY_PREDEFINED_MODELS;
        this.cachedModels = {
          definition: fallback,
          expiresAt: this.now() + MODEL_PROBE_FAILURE_TTL_MS,
        };
        return fallback;
      })
      .finally(() => {
        this.pendingRead = null;
      });

    return structuredClone(await this.pendingRead);
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    try {
      const settingsPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');
      const parsed = readObjectRecord(JSON.parse(await readFile(settingsPath, 'utf8')));
      const model = readOptionalString(parsed?.model) ?? readOptionalString(parsed?.defaultModel);
      if (model) {
        return { model };
      }
    } catch {
      // Fall through to the curated default when CLI settings cannot be read.
    }

    return buildDefaultProviderCurrentActiveModel(ANTIGRAVITY_PREDEFINED_MODELS);
  }
}
