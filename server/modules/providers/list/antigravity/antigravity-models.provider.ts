import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AntigravityAcpClient, type AntigravityAcpClientOptions } from '@/modules/providers/list/antigravity/antigravity-acp.client.js';
import type {
  AnyRecord,
  IProviderModels,
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/index.js';
import {
  buildDefaultProviderCurrentActiveModel,
  readObjectRecord,
  readOptionalString,
} from '@/shared/index.js';

const MODEL_CACHE_TTL_MS = 5 * 60_000;
const MODEL_PROBE_FAILURE_TTL_MS = 30_000;
const MODEL_PROBE_TIMEOUT_MS = 8_000;
const EFFORT_LEVEL_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const EFFORT_SUFFIX_PATTERN = new RegExp(`-(${EFFORT_LEVEL_ORDER.join('|')})$`, 'i');
const EFFORT_LABEL_SUFFIX_PATTERN = /\s*\((none|minimal|low|medium|high|xhigh|extra|max)\)\s*$/i;

let cachedAntigravityPlanTier: string | null = null;

/**
 * Returns the subscription tier name last reported by `agy acp` `session/new`
 * (`_meta.antigravity.tier.name`), or null if no probe has succeeded yet.
 *
 * Used by `antigravity-plan-query.service.ts` as a zero-cost fallback when
 * `agy`'s `statusLine` payload omits `plan_tier`.
 */
export function getCachedAntigravityPlanTier(): string | null {
  return cachedAntigravityPlanTier;
}

/**
 * Curated Antigravity catalog used when `agy` is unavailable or unauthenticated.
 *
 * Used by `AntigravityProviderModels`, capability tests, and Antigravity runtime tests.
 */
export const ANTIGRAVITY_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'gemini-4-neon',
      label: 'Gemini 4 Neon',
      description: 'Antigravity flagship reasoning model',
      effort: {
        default: 'high',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
      },
    },
    {
      value: 'gemini-4-carbon',
      label: 'Gemini 4 Carbon',
      description: 'High-capability Antigravity reasoning model',
      effort: {
        default: 'high',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
      },
    },
    {
      value: 'gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen',
      description: 'Fast Antigravity reasoning model',
      effort: {
        default: 'high',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
      },
    },
    {
      value: 'claude-opus-5-5',
      label: 'Claude Opus 5.5',
      description: 'Anthropic Claude Opus via Antigravity',
      effort: {
        default: 'medium',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
      },
    },
    {
      value: 'claude-sonnet-5-5',
      label: 'Claude Sonnet 5.5',
      description: 'Anthropic Claude Sonnet via Antigravity',
      effort: {
        default: 'medium',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
      },
    },
  ],
  DEFAULT: 'gemini-4-neon',
};

type EffortValueOption = NonNullable<ProviderModelOption['effort']>['values'][number];

function sortEffortOptions(values: EffortValueOption[]): EffortValueOption[] {
  const rank = (level: string): number => {
    const index = EFFORT_LEVEL_ORDER.indexOf(level.toLowerCase() as (typeof EFFORT_LEVEL_ORDER)[number]);
    return index === -1 ? EFFORT_LEVEL_ORDER.length : index;
  };
  return [...values].sort((left, right) => rank(left.value) - rank(right.value));
}

function isEffortConfigOption(opt: AnyRecord | null): boolean {
  const category = readOptionalString(opt?.category)?.toLowerCase() ?? '';
  const id = readOptionalString(opt?.id)?.toLowerCase() ?? '';
  return category === 'thought_level' || category === 'reasoning_effort' || /effort|thinking/.test(id);
}

function readEffortConfig(configOptions: unknown): {
  defaultValue?: string;
  values: EffortValueOption[];
  byValue: Map<string, EffortValueOption>;
} | null {
  if (!Array.isArray(configOptions)) {
    return null;
  }
  for (const rawOpt of configOptions) {
    const opt = readObjectRecord(rawOpt);
    if (!isEffortConfigOption(opt) || !Array.isArray(opt?.options)) {
      continue;
    }
    const values: EffortValueOption[] = [];
    const byValue = new Map<string, EffortValueOption>();
    for (const rawChoice of opt.options) {
      const choice = readObjectRecord(rawChoice);
      const value = readOptionalString(choice?.value);
      if (!value || byValue.has(value)) {
        continue;
      }
      const description = readOptionalString(choice?.description);
      const option: EffortValueOption = description ? { value, description } : { value };
      values.push(option);
      byValue.set(value, option);
    }
    if (values.length === 0) {
      continue;
    }
    const sorted = sortEffortOptions(values);
    const currentValue = readOptionalString(opt?.currentValue);
    return {
      defaultValue: currentValue && byValue.has(currentValue) ? currentValue : undefined,
      values: sorted,
      byValue,
    };
  }
  return null;
}

function stripKnownEffortSuffix(modelId: string): { baseModelId: string; effort?: string } {
  const match = EFFORT_SUFFIX_PATTERN.exec(modelId);
  if (!match) {
    return { baseModelId: modelId };
  }
  const baseModelId = modelId.slice(0, -match[0].length);
  return baseModelId
    ? { baseModelId, effort: match[1].toLowerCase() }
    : { baseModelId: modelId };
}

function parseAcpSessionModels(sessionResult: AnyRecord): ProviderModelsDefinition | null {
  const meta = readObjectRecord(sessionResult._meta);
  const antigravityMeta = readObjectRecord(meta?.antigravity);
  const tierMeta = readObjectRecord(antigravityMeta?.tier);
  const tierName = readOptionalString(tierMeta?.name);
  if (tierName) {
    cachedAntigravityPlanTier = tierName;
  }

  const modelsInfo = readObjectRecord(sessionResult.models);
  const rawAvailableModels = Array.isArray(modelsInfo?.availableModels)
    ? modelsInfo.availableModels
    : [];
  const availableEntries = rawAvailableModels
    .map((raw) => readObjectRecord(raw))
    .filter((entry): entry is AnyRecord => Boolean(entry));
  const effortConfig = readEffortConfig(sessionResult.configOptions);

  // Prefer ACP `configOptions` (category: "model"), which separates base models
  // from `thought_level` the same way Codex and Claude Code separate model and
  // reasoning effort. Fall back to grouping `models.availableModels` when an
  // older ACP server omits `configOptions`.
  const configOptions = Array.isArray(sessionResult.configOptions) ? sessionResult.configOptions : [];
  const modelConfig = configOptions
    .map((rawOpt) => readObjectRecord(rawOpt))
    .find((opt) =>
      (readOptionalString(opt?.category) === 'model' || readOptionalString(opt?.id) === 'model')
      && Array.isArray(opt?.options)
      && opt.options.length > 0);

  if (modelConfig && Array.isArray(modelConfig.options)) {
    const baseOptions: ProviderModelOption[] = [];
    for (const rawChoice of modelConfig.options) {
      const choice = readObjectRecord(rawChoice);
      const value = readOptionalString(choice?.value);
      if (!value || baseOptions.some((existing) => existing.value === value)) {
        continue;
      }
      baseOptions.push({
        value,
        label: readOptionalString(choice?.name) ?? value,
        description: readOptionalString(choice?.description),
      });
    }

    if (baseOptions.length > 0) {
      const baseModelIds = new Set(baseOptions.map((option) => option.value));
      const knownEffortSet = new Set<string>([
        ...EFFORT_LEVEL_ORDER,
        ...(effortConfig?.values.map((entry) => entry.value.toLowerCase()) ?? []),
      ]);
      const flattenedEffortsByModel = new Map<string, Set<string>>();
      const descriptionsByModel = new Map<string, string>();
      let hasFlattenedVariants = false;

      // Cross-reference legacy flattened `availableModels` entries (e.g.
      // `gemini-4-carbon-high`) to discover per-model effort levels without
      // mutating the session via extra RPC calls.
      for (const entry of availableEntries) {
        const entryId = readOptionalString(entry.modelId) ?? readOptionalString(entry.id);
        if (!entryId) {
          continue;
        }
        const entryDescription = readOptionalString(entry.description);
        if (baseModelIds.has(entryId)) {
          if (entryDescription && !descriptionsByModel.has(entryId)) {
            descriptionsByModel.set(entryId, entryDescription);
          }
          continue;
        }

        const parsed = stripKnownEffortSuffix(entryId);
        if (parsed.effort && baseModelIds.has(parsed.baseModelId) && knownEffortSet.has(parsed.effort)) {
          hasFlattenedVariants = true;
          const bucket = flattenedEffortsByModel.get(parsed.baseModelId) ?? new Set<string>();
          bucket.add(parsed.effort);
          flattenedEffortsByModel.set(parsed.baseModelId, bucket);
          if (entryDescription && !descriptionsByModel.has(parsed.baseModelId)) {
            descriptionsByModel.set(parsed.baseModelId, entryDescription);
          }
        }
      }

      const currentConfigModel = readOptionalString(modelConfig.currentValue);
      const options: ProviderModelOption[] = baseOptions.map((option) => {
        const description = option.description ?? descriptionsByModel.get(option.value);
        const flattenedEfforts = flattenedEffortsByModel.get(option.value);

        let effort: ProviderModelOption['effort'];
        if (option.value === currentConfigModel && effortConfig) {
          effort = {
            ...(effortConfig.defaultValue ? { default: effortConfig.defaultValue } : {}),
            values: effortConfig.values,
          };
        } else if (flattenedEfforts && flattenedEfforts.size > 0) {
          const values = sortEffortOptions(
            Array.from(flattenedEfforts).map((level) => (
              effortConfig?.byValue.get(level) ?? { value: level }
            )),
          );
          effort = { values };
        } else if (!hasFlattenedVariants && effortConfig) {
          // ACP servers without flattened model-effort pairs advertise one
          // shared effort config for every model in the menu.
          effort = {
            ...(effortConfig.defaultValue ? { default: effortConfig.defaultValue } : {}),
            values: effortConfig.values,
          };
        }

        return {
          value: option.value,
          label: option.label,
          ...(description ? { description } : {}),
          ...(effort ? { effort } : {}),
        };
      });

      const currentModelId = readOptionalString(modelsInfo?.currentModelId);
      const fallbackCurrentBase = currentModelId ? stripKnownEffortSuffix(currentModelId).baseModelId : undefined;
      const resolvedDefault = currentConfigModel && baseModelIds.has(currentConfigModel)
        ? currentConfigModel
        : currentModelId && baseModelIds.has(currentModelId)
          ? currentModelId
          : fallbackCurrentBase && baseModelIds.has(fallbackCurrentBase)
            ? fallbackCurrentBase
            : options[0].value;

      return {
        OPTIONS: options,
        DEFAULT: resolvedDefault,
      };
    }
  }

  // Fallback when `configOptions` is absent: group flattened `availableModels`
  // rows such as `gemini-4-neon-high` / `gemini-4-neon-low` into one base model
  // with separate effort levels.
  const grouped = new Map<string, {
    option: ProviderModelOption;
    efforts: Set<string>;
    rawModelIds: Set<string>;
  }>();
  const order: string[] = [];

  for (const entry of availableEntries) {
    const rawId = readOptionalString(entry.modelId) ?? readOptionalString(entry.id);
    if (!rawId) {
      continue;
    }
    const rawName = readOptionalString(entry.name) ?? rawId;
    const rawDescription = readOptionalString(entry.description);
    const parsed = stripKnownEffortSuffix(rawId);
    const hasEffortLabel = EFFORT_LABEL_SUFFIX_PATTERN.test(rawName);
    const key = parsed.effort && hasEffortLabel ? parsed.baseModelId : rawId;
    const label = parsed.effort && hasEffortLabel
      ? rawName.replace(EFFORT_LABEL_SUFFIX_PATTERN, '').trim() || key
      : rawName;

    let group = grouped.get(key);
    if (!group) {
      group = {
        option: {
          value: key,
          label,
          ...(rawDescription ? { description: rawDescription } : {}),
        },
        efforts: new Set<string>(),
        rawModelIds: new Set<string>(),
      };
      grouped.set(key, group);
      order.push(key);
    } else if (!group.option.description && rawDescription) {
      group.option.description = rawDescription;
    }

    group.rawModelIds.add(rawId);
    if (parsed.effort && hasEffortLabel) {
      group.efforts.add(parsed.effort);
    }
  }

  if (order.length === 0) {
    return null;
  }

  const currentModelId = readOptionalString(modelsInfo?.currentModelId);
  let resolvedDefault = order[0];
  const options: ProviderModelOption[] = order.map((key) => {
    const group = grouped.get(key)!;
    if (currentModelId && (key === currentModelId || group.rawModelIds.has(currentModelId))) {
      resolvedDefault = key;
    }
    const effortValues = group.efforts.size > 0
      ? sortEffortOptions(Array.from(group.efforts).map((level) => effortConfig?.byValue.get(level) ?? { value: level }))
      : effortConfig?.values ?? [];
    const currentEffort = currentModelId && group.rawModelIds.has(currentModelId)
      ? stripKnownEffortSuffix(currentModelId).effort ?? effortConfig?.defaultValue
      : undefined;

    return {
      ...group.option,
      ...(effortValues.length > 0
        ? {
          effort: {
            ...(currentEffort && effortValues.some((entry) => entry.value === currentEffort)
              ? { default: currentEffort }
              : {}),
            values: effortValues,
          },
        }
        : {}),
    };
  });

  return {
    OPTIONS: options,
    DEFAULT: resolvedDefault,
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
        return { model: stripKnownEffortSuffix(model).baseModelId };
      }
    } catch {
      // Fall through to the curated default when CLI settings cannot be read.
    }

    return buildDefaultProviderCurrentActiveModel(ANTIGRAVITY_PREDEFINED_MODELS);
  }
}
