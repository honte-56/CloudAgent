export { sessionSynchronizerService } from './services/session-synchronizer.service.js';
export { providerSkillsService } from './services/skills.service.js';
export { providerMcpService } from './services/mcp.service.js';
export { providerRuntimeService } from './services/provider-runtime.service.js';
export { sessionExecutionService } from './services/session-execution.service.js';

// providerModelsService: used by Commands to list models and resolve the active session model.
export { providerModelsService } from './services/provider-models.service.js';

// sessionsService: used by the websocket module's chat gateway to resolve an
// edited message's resume point, which only the providers module can read.
export { sessionsService } from './services/sessions.service.js';

// reapOrphanedOpenCodeServers: used by the server entrypoint at startup to stop
// OpenCode turn servers a killed CloudCLI process left running.
export { reapOrphanedOpenCodeServers } from './list/opencode/opencode-runtime.provider.js';

export { initializeSessionsWatcher } from './services/sessions-watcher.service.js';
export { closeSessionsWatcher } from './services/sessions-watcher.service.js';

// Server startup restores statusline preferences from the retired capture integration.
export { removeClaudeStatuslineCapture } from './services/claude-statusline-cleanup.service.js';

// scheduleFallbackTitleGeneration: used by the websocket module after a turn completes
// to generate a fallback title via the configured lightweight API when needed.
// testTitleGenerationApi: used by the settings module to validate lightweight API settings.
export {
  scheduleFallbackTitleGeneration,
  testTitleGenerationApi,
} from './services/session-title-generator.service.js';

// scheduleAntigravityTurnCheckpoint: used by the websocket module after an Antigravity turn
// completes to capture a hidden ACP fork checkpoint for message editing.
export { scheduleAntigravityTurnCheckpoint } from './list/antigravity/antigravity-checkpoints.service.js';
