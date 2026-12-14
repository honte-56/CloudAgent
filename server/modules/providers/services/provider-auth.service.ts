import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { isProviderAllowedInGuestInstance } from '@/shared/index.js';
import type { LLMProvider, ProviderAuthStatus } from '@/shared/types.js';

export const providerAuthService = {
  /**
   * Resolves a provider and returns its installation/authentication status.
   */
  async getProviderAuthStatus(providerName: string): Promise<ProviderAuthStatus> {
    const provider = providerRegistry.resolveProvider(providerName);
    if (!isProviderAllowedInGuestInstance(provider.id)) {
      return {
        installed: false,
        provider: provider.id,
        installedVersion: null,
        authenticated: false,
        email: null,
        method: null,
        error: 'This provider is disabled for this guest sandbox',
      };
    }
    return provider.auth.getStatus();
  },

  /**
   * Returns whether a provider runtime appears installed.
   * Falls back to true if status lookup itself fails so callers preserve the
   * original runtime error instead of replacing it with a status-check failure.
   */
  async isProviderInstalled(providerName: LLMProvider): Promise<boolean> {
    try {
      const status = await this.getProviderAuthStatus(providerName);
      return status.installed;
    } catch {
      return true;
    }
  },
};
