import { useEffect, useMemo, useState } from 'react';

import type { AgentCategory, AgentContextByProvider, AgentProvider, AgentSettingsProject, ClaudePermissionsState, CodexPermissionMode, CursorPermissionsState, ProviderAuthStatus } from '@/shared/types';
import AgentCategoryContentSection from '@/modules/settings/tabs/agents-settings/sections/AgentCategoryContentSection';
import AgentCategoryTabsSection from '@/modules/settings/tabs/agents-settings/sections/AgentCategoryTabsSection';
import { getUnsavedInstructionsProvider } from '@/modules/settings/hooks/useInstructionsLeaveGuard';
import AgentSelectorSection from '@/modules/settings/tabs/agents-settings/sections/AgentSelectorSection';

type ProviderAuthStatusByProvider = Record<AgentProvider, ProviderAuthStatus>;

// Provider tab order shown at the top of the Agents settings view.
const VISIBLE_AGENTS: AgentProvider[] = ['claude', 'codex', 'antigravity', 'cursor', 'opencode'];

type AgentsSettingsTabProps = {
  providerAuthStatus: ProviderAuthStatusByProvider;
  onProviderLogin: (provider: AgentProvider) => void;
  claudePermissions: ClaudePermissionsState;
  onClaudePermissionsChange: (value: ClaudePermissionsState) => void;
  cursorPermissions: CursorPermissionsState;
  onCursorPermissionsChange: (value: CursorPermissionsState) => void;
  codexPermissionMode: CodexPermissionMode;
  onCodexPermissionModeChange: (value: CodexPermissionMode) => void;
  projects: AgentSettingsProject[];
  requestLeave: (action: () => void) => void;
};

/** Rendered by Settings for the "agents" tab, hosting per-provider account, model visibility, permission, MCP and skill settings. */
export default function AgentsSettingsTab({
  providerAuthStatus,
  onProviderLogin,
  claudePermissions,
  onClaudePermissionsChange,
  cursorPermissions,
  onCursorPermissionsChange,
  codexPermissionMode,
  onCodexPermissionModeChange,
  projects,
  requestLeave,
}: AgentsSettingsTabProps) {
  // Both start on an unsaved instructions draft, so it stays in view when a breakpoint change remounts Settings.
  const [selectedAgent, setSelectedAgent] = useState<AgentProvider>(() => getUnsavedInstructionsProvider() ?? 'claude');
  const [selectedCategory, setSelectedCategory] = useState<AgentCategory>(() => (getUnsavedInstructionsProvider() ? 'instructions' : 'account'));
  const visibleCategories = useMemo<AgentCategory[]>(() => {
    if (selectedAgent === 'opencode') return ['account', 'models', 'permissions', 'mcp'];
    if (selectedAgent === 'cursor') return ['account', 'models', 'permissions', 'mcp', 'skills'];
    if (selectedAgent === 'antigravity') return ['account', 'models', 'instructions', 'mcp', 'skills'];
    return ['account', 'models', 'permissions', 'instructions', 'mcp', 'skills'];
  }, [selectedAgent]);

  const agentContextById = useMemo<AgentContextByProvider>(() => ({
    claude: {
      authStatus: providerAuthStatus.claude,
      onLogin: () => onProviderLogin('claude'),
    },
    cursor: {
      authStatus: providerAuthStatus.cursor,
      onLogin: () => onProviderLogin('cursor'),
    },
    codex: {
      authStatus: providerAuthStatus.codex,
      onLogin: () => onProviderLogin('codex'),
    },
    opencode: {
      authStatus: providerAuthStatus.opencode,
      onLogin: () => onProviderLogin('opencode'),
    },
    antigravity: {
      authStatus: providerAuthStatus.antigravity,
      onLogin: () => onProviderLogin('antigravity'),
    },
  }), [
    onProviderLogin,
    providerAuthStatus.antigravity,
    providerAuthStatus.claude,
    providerAuthStatus.codex,
    providerAuthStatus.cursor,
    providerAuthStatus.opencode,
  ]);

  useEffect(() => {
    if (!visibleCategories.includes(selectedCategory)) {
      setSelectedCategory(visibleCategories[0] ?? 'account');
    }
  }, [selectedCategory, visibleCategories]);

  return (
    <div className="-mx-4 -mb-4 -mt-2 flex min-h-[300px] min-w-0 flex-col overflow-hidden md:-mx-6 md:-mb-6 md:-mt-2 md:min-h-[500px]">
      <AgentSelectorSection
        agents={VISIBLE_AGENTS}
        selectedAgent={selectedAgent}
        onSelectAgent={(agent) => {
          if (agent !== selectedAgent) requestLeave(() => setSelectedAgent(agent));
        }}
        agentContextById={agentContextById}
      />

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <AgentCategoryTabsSection
          categories={visibleCategories}
          selectedAgent={selectedAgent}
          selectedCategory={selectedCategory}
          onSelectCategory={(category) => {
            if (category !== selectedCategory) requestLeave(() => setSelectedCategory(category));
          }}
        />

        <AgentCategoryContentSection
          selectedAgent={selectedAgent}
          selectedCategory={selectedCategory}
          agentContextById={agentContextById}
          claudePermissions={claudePermissions}
          onClaudePermissionsChange={onClaudePermissionsChange}
          cursorPermissions={cursorPermissions}
          onCursorPermissionsChange={onCursorPermissionsChange}
          codexPermissionMode={codexPermissionMode}
          onCodexPermissionModeChange={onCodexPermissionModeChange}
          projects={projects}
        />
      </div>
    </div>
  );
}
