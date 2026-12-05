import type { TitleGenerationSettings } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

type ApiKeyRow = Record<string, unknown> & { api_key: string };
type NotificationPreferences = Record<string, unknown> & {
  channels?: Record<string, unknown> & { webPush?: boolean };
};

type TitleGenerationSettingsView = {
  enabled: boolean;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyPreview: string;
};

function maskSecretKey(secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}••••`;
  }
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

function toTitleGenerationSettingsView(settings: TitleGenerationSettings): TitleGenerationSettingsView {
  return {
    enabled: settings.enabled,
    baseUrl: settings.baseUrl,
    model: settings.model,
    hasApiKey: Boolean(settings.apiKey),
    apiKeyPreview: maskSecretKey(settings.apiKey),
  };
}

function validateHttpUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError('Base URL must be a valid http(s) URL', {
      code: 'INVALID_TITLE_API_URL',
      statusCode: 400,
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError('Base URL must use http or https', {
      code: 'INVALID_TITLE_API_URL',
      statusCode: 400,
    });
  }
  return trimmed;
}

type SettingsDependencies = {
  apiKeys: {
    list(userId: number): ApiKeyRow[];
    create(userId: number, keyName: string): unknown;
    remove(userId: number, keyId: number): boolean;
    toggle(userId: number, keyId: number, isActive: boolean): boolean;
  };
  credentials: {
    list(userId: number, credentialType: string | null): unknown[];
    create(
      userId: number,
      name: string,
      type: string,
      value: string,
      description: string | null,
    ): unknown;
    remove(userId: number, credentialId: number): boolean;
    toggle(userId: number, credentialId: number, isActive: boolean): boolean;
  };
  notifications: {
    getPreferences(userId: number): NotificationPreferences | undefined;
    updatePreferences(userId: number, preferences: NotificationPreferences): unknown;
    createEnabledEvent(): unknown;
    notifyUser(userId: number, event: unknown): void | Promise<void>;
  };
  pushSubscriptions: {
    save(userId: number, endpoint: string, p256dh: string, auth: string): void;
    remove(endpoint: string): void;
  };
  getVapidPublicKey(): string | null;
  titleGeneration?: {
    get(): TitleGenerationSettings;
    save(settings: TitleGenerationSettings): TitleGenerationSettings;
    test(settings: TitleGenerationSettings): Promise<{ title: string }>;
  };
};

function requiredString(value: unknown, fieldName: string, code: string): string {
  const normalizedValue = typeof value === 'string' ? value.trim() : '';
  if (!normalizedValue) {
    throw new AppError(`${fieldName} is required`, { code, statusCode: 400 });
  }
  return normalizedValue;
}

function assertFound(found: boolean, resourceName: string, code: string): void {
  if (!found) {
    throw new AppError(`${resourceName} not found`, { code, statusCode: 404 });
  }
}

/** Creates settings workflows with repositories and notification effects injected. */
export function createSettingsService(dependencies: SettingsDependencies) {
  return {
    listApiKeys(userId: number) {
      const apiKeys = dependencies.apiKeys.list(userId).map((key) => ({
        ...key,
        api_key: `${key.api_key.substring(0, 10)}...`,
      }));
      return { apiKeys };
    },
    createApiKey(userId: number, keyNameInput: unknown) {
      const keyName = requiredString(keyNameInput, 'Key name', 'API_KEY_NAME_REQUIRED');
      return { success: true, apiKey: dependencies.apiKeys.create(userId, keyName) };
    },
    deleteApiKey(userId: number, keyId: number) {
      assertFound(dependencies.apiKeys.remove(userId, keyId), 'API key', 'API_KEY_NOT_FOUND');
      return { success: true };
    },
    toggleApiKey(userId: number, keyId: number, isActive: unknown) {
      if (typeof isActive !== 'boolean') {
        throw new AppError('isActive must be a boolean', {
          code: 'INVALID_ACTIVE_STATE',
          statusCode: 400,
        });
      }
      assertFound(
        dependencies.apiKeys.toggle(userId, keyId, isActive),
        'API key',
        'API_KEY_NOT_FOUND',
      );
      return { success: true };
    },
    listCredentials(userId: number, credentialType: string | null) {
      return { credentials: dependencies.credentials.list(userId, credentialType) };
    },
    createCredential(userId: number, input: Record<string, unknown>) {
      const credentialName = requiredString(
        input.credentialName,
        'Credential name',
        'CREDENTIAL_NAME_REQUIRED',
      );
      const credentialType = requiredString(
        input.credentialType,
        'Credential type',
        'CREDENTIAL_TYPE_REQUIRED',
      );
      const credentialValue = requiredString(
        input.credentialValue,
        'Credential value',
        'CREDENTIAL_VALUE_REQUIRED',
      );
      const description = typeof input.description === 'string'
        ? input.description.trim() || null
        : null;
      return {
        success: true,
        credential: dependencies.credentials.create(
          userId,
          credentialName,
          credentialType,
          credentialValue,
          description,
        ),
      };
    },
    deleteCredential(userId: number, credentialId: number) {
      assertFound(
        dependencies.credentials.remove(userId, credentialId),
        'Credential',
        'CREDENTIAL_NOT_FOUND',
      );
      return { success: true };
    },
    toggleCredential(userId: number, credentialId: number, isActive: unknown) {
      if (typeof isActive !== 'boolean') {
        throw new AppError('isActive must be a boolean', {
          code: 'INVALID_ACTIVE_STATE',
          statusCode: 400,
        });
      }
      assertFound(
        dependencies.credentials.toggle(userId, credentialId, isActive),
        'Credential',
        'CREDENTIAL_NOT_FOUND',
      );
      return { success: true };
    },
    getNotificationPreferences(userId: number) {
      return { success: true, preferences: dependencies.notifications.getPreferences(userId) };
    },
    updateNotificationPreferences(userId: number, preferences: NotificationPreferences) {
      return {
        success: true,
        preferences: dependencies.notifications.updatePreferences(userId, preferences),
      };
    },
    getVapidPublicKey() {
      return { publicKey: dependencies.getVapidPublicKey() };
    },
    subscribeToPush(userId: number, input: Record<string, unknown>) {
      const endpoint = requiredString(input.endpoint, 'Endpoint', 'PUSH_SUBSCRIPTION_REQUIRED');
      const keys = typeof input.keys === 'object' && input.keys !== null
        ? input.keys as Record<string, unknown>
        : {};
      const p256dh = requiredString(keys.p256dh, 'p256dh', 'PUSH_SUBSCRIPTION_REQUIRED');
      const auth = requiredString(keys.auth, 'auth', 'PUSH_SUBSCRIPTION_REQUIRED');
      dependencies.pushSubscriptions.save(userId, endpoint, p256dh, auth);

      const currentPreferences = dependencies.notifications.getPreferences(userId);
      if (!currentPreferences?.channels?.webPush) {
        dependencies.notifications.updatePreferences(userId, {
          ...currentPreferences,
          channels: { ...currentPreferences?.channels, webPush: true },
        });
      }
      const event = dependencies.notifications.createEnabledEvent();
      void dependencies.notifications.notifyUser(userId, event);
      return { success: true };
    },
    unsubscribeFromPush(userId: number, endpointInput: unknown) {
      const endpoint = requiredString(endpointInput, 'Endpoint', 'PUSH_ENDPOINT_REQUIRED');
      dependencies.pushSubscriptions.remove(endpoint);
      const currentPreferences = dependencies.notifications.getPreferences(userId);
      if (currentPreferences?.channels?.webPush) {
        dependencies.notifications.updatePreferences(userId, {
          ...currentPreferences,
          channels: { ...currentPreferences.channels, webPush: false },
        });
      }
      return { success: true };
    },
    getTitleGenerationSettings() {
      const current = dependencies.titleGeneration?.get() ?? {
        enabled: false,
        baseUrl: '',
        model: '',
        apiKey: '',
      };
      return {
        success: true,
        settings: toTitleGenerationSettingsView(current),
      };
    },
    updateTitleGenerationSettings(input: Record<string, unknown>) {
      if (!dependencies.titleGeneration) {
        throw new AppError('Title generation settings are unavailable', {
          code: 'TITLE_GENERATION_UNAVAILABLE',
          statusCode: 500,
        });
      }
      const existing = dependencies.titleGeneration.get();
      const enabled = typeof input.enabled === 'boolean' ? input.enabled : existing.enabled;
      const baseUrl = typeof input.baseUrl === 'string'
        ? validateHttpUrl(input.baseUrl)
        : existing.baseUrl;
      const model = typeof input.model === 'string'
        ? input.model.trim()
        : existing.model;
      const clearApiKey = input.clearApiKey === true;
      const apiKey = clearApiKey
        ? ''
        : (typeof input.apiKey === 'string' && input.apiKey.trim()
            ? input.apiKey.trim()
            : existing.apiKey);

      if (enabled && (!baseUrl || !model || !apiKey)) {
        throw new AppError('Base URL, model, and API key are required when automatic title generation is enabled', {
          code: 'TITLE_GENERATION_CONFIG_INCOMPLETE',
          statusCode: 400,
        });
      }

      const saved = dependencies.titleGeneration.save({
        enabled,
        baseUrl,
        model,
        apiKey,
      });
      return {
        success: true,
        settings: toTitleGenerationSettingsView(saved),
      };
    },
    async testTitleGenerationSettings(input: Record<string, unknown>) {
      if (!dependencies.titleGeneration) {
        throw new AppError('Title generation settings are unavailable', {
          code: 'TITLE_GENERATION_UNAVAILABLE',
          statusCode: 500,
        });
      }
      const existing = dependencies.titleGeneration.get();
      const baseUrl = typeof input.baseUrl === 'string'
        ? validateHttpUrl(input.baseUrl)
        : existing.baseUrl;
      const model = typeof input.model === 'string'
        ? input.model.trim()
        : existing.model;
      const apiKey = typeof input.apiKey === 'string' && input.apiKey.trim()
        ? input.apiKey.trim()
        : existing.apiKey;

      if (!baseUrl || !model || !apiKey) {
        throw new AppError('Base URL, model, and API key are required to test title generation', {
          code: 'TITLE_GENERATION_CONFIG_INCOMPLETE',
          statusCode: 400,
        });
      }

      try {
        const result = await dependencies.titleGeneration.test({
          enabled: true,
          baseUrl,
          model,
          apiKey,
        });
        return { success: true, title: result.title };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Connection test failed';
        throw new AppError(message, {
          code: 'TITLE_GENERATION_TEST_FAILED',
          statusCode: 502,
        });
      }
    },
  };
}
