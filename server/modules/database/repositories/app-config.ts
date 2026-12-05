/**
 * App config repository.
 *
 * Key-value store for application-level configuration that persists
 * across restarts (JWT secret, feature flags, etc.). Values are always
 * stored as strings; callers handle parsing.
 */

import crypto from 'crypto';

import { getConnection } from '@/modules/database/connection.js';
import type { TitleGenerationSettings } from '@/shared/types.js';

const TITLE_GENERATION_CONFIG_KEY = 'title_generation_settings';

const DEFAULT_TITLE_GENERATION_SETTINGS: TitleGenerationSettings = {
  enabled: false,
  baseUrl: '',
  model: '',
  apiKey: '',
};

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const appConfigDb = {
  /** Returns the stored value for a config key, or null if missing. */
  get(key: string): string | null {
    try {
      const db = getConnection();
      const row = db
        .prepare('SELECT value FROM app_config WHERE key = ?')
        .get(key) as { value: string } | undefined;
      return row?.value ?? null;
    } catch {
      // Swallow errors so early-startup reads (e.g. JWT secret) do not crash.
      return null;
    }
  },

  /** Inserts or updates a config key (upsert). */
  set(key: string, value: string): void {
    const db = getConnection();
    db.prepare(
      'INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(key, value);
  },

  /**
   * Returns the persisted configuration for the lightweight fallback title
   * generation API, falling back to safe defaults when unset or malformed.
   */
  getTitleGenerationSettings(): TitleGenerationSettings {
    const raw = appConfigDb.get(TITLE_GENERATION_CONFIG_KEY);
    if (!raw) {
      return { ...DEFAULT_TITLE_GENERATION_SETTINGS };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<TitleGenerationSettings>;
      return {
        enabled: Boolean(parsed.enabled),
        baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl.trim() : '',
        model: typeof parsed.model === 'string' ? parsed.model.trim() : '',
        apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '',
      };
    } catch {
      return { ...DEFAULT_TITLE_GENERATION_SETTINGS };
    }
  },

  /** Persists the lightweight fallback title generation API configuration. */
  setTitleGenerationSettings(settings: TitleGenerationSettings): TitleGenerationSettings {
    const normalized: TitleGenerationSettings = {
      enabled: Boolean(settings.enabled),
      baseUrl: settings.baseUrl.trim(),
      model: settings.model.trim(),
      apiKey: settings.apiKey.trim(),
    };
    appConfigDb.set(TITLE_GENERATION_CONFIG_KEY, JSON.stringify(normalized));
    return normalized;
  },

  /**
   * Returns the JWT signing secret, generating and persisting one
   * if it does not already exist. This ensures the secret survives
   * server restarts while being created automatically on first boot.
   */
  getOrCreateJwtSecret(): string {
    let secret = appConfigDb.get('jwt_secret');
    if (!secret) {
      secret = crypto.randomBytes(64).toString('hex');
      appConfigDb.set('jwt_secret', secret);
    }
    return secret;
  },
};
