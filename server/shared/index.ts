export {
  appendFilesInputTag,
  buildCodexInputItems,
  isImageAttachmentDescriptor,
  normalizeAttachmentDescriptors,
  normalizeImageDescriptors,
  parseFilesInputTag,
  parseImagesInputTag,
} from './image-attachments.js';
export {
  createCompleteMessage,
  createNormalizedMessage,
  generateMessageId,
  normalizeProviderTimestamp,
  sanitizeLeafDirectoryName,
  sliceTailPage,
  stripRuntimeInstructions,
} from './utils.js';
export { prepareTranscriptMessages, truncateNestedOutput } from './message-unification.js';
// Database, Providers, and WebSocket share the unified timeline projection model and folding helpers.
export {
  appendSubagentChildMessage,
  buildToolTimelineItem,
  createLiveChecklistTracker,
  foldNormalizedMessagesToTimelineItems,
  formatToolResultContent,
  isLegacyCodexControlSignal,
  mergeLiveTaskStatus,
  parseTaskNotificationBlock,
  resolveTimelineItemId,
  stripProposedPlanEnvelope,
} from './timeline-projection.js';
export type {
  TimelineDeltaEvent,
  TimelineItem,
  TimelineLiveTaskStatus,
  TimelineResetEvent,
  TimelineSnapshot,
  TimelineUpsertEvent,
} from './types.js';
// WebSocket authentication and Agent routes use the existing upgrade/provider contracts.
export type { AuthenticatedWebSocketRequest, ProviderRunFunction } from './types.js';
export type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter, SessionExecutionOwner, ProviderRunReservation } from './types.js';
// Providers' task-progress reader and tests share the normalized conversation contract.
export type { GlobalInstructionsProvider, LLMProvider, NormalizedMessage, TaskProgressSnapshot } from './types.js';
// GitHub authentication and Projects routes use the shared error/HTTP contract.
export { AppError, asyncHandler, filterChatAttachments, formatProjectSecretLabel, normalizeProjectPath, validateWorkspacePath } from './utils.js';

// Providers uses the same CLI executable for chats and on-demand quota queries.
export { resolveClaudeCodeExecutablePath } from './claude-cli-path.js';

export type { ProjectGithubCredentialSelection } from './types.js';

// Codex runtime and its input bridge share the native interaction contract.
export type { CodexServerRequestHandler, ProviderPermissionDecision, NativeQueuedMessage } from './types.js';

// GitHub auth and Providers share the non-secret runtime instruction envelope.
export { LEGACY_GITHUB_AUTH_INSTRUCTIONS, prependRuntimeInstructions } from './utils.js';

// Git remote operations share subprocess contracts and stderr-aware diagnostics.
export type { GitProcessRunner } from './types.js';
export { getGitErrorDetails } from './utils.js';

// File Tree composition, services and tests share filesystem and path-policy contracts.
export type {
  FileTreeDirectoryEntry,
  FileTreeFileSystem,
  FileTreeLogger,
  FileTreeNode,
  FileTreeProjectGateway,
  FileTreeServiceDependencies,
  FileTreeServices,
  FileTreeStats,
  FileTreeUploadedFile,
  FileTreeWorkspaceGateway,
} from './types.js';
export { FORBIDDEN_WORKSPACE_PATHS, WORKSPACES_ROOT, isSensitiveReadPath, resolvePathUnderRoots, resolveReadOnlyRootPath } from './utils.js';

// Providers' native catalog adapters, model service and tests use these shared contracts.
export type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
  ProviderSessionModel,
  CustomProviderModelInput,
  CustomProviderModelRecord,
  FetchHistoryOptions,
  FetchHistoryResult,
} from './types.js';
export type { IProvider, IProviderModels, IProviderSessions } from './interfaces.js';
export { buildDefaultProviderCurrentActiveModel, isPlaceholderProviderModel, stripAnsiSequences, readObjectRecord, readOptionalString } from './utils.js';

// Providers resolve the same external Codex and Antigravity CLIs for execution, metadata and updates.
export { resolveAntigravityExecutablePath, resolveCodexExecutablePath, probeCliVersion } from './utils.js';

// Auth, Database, WebSocket, and Guest Sandboxes share guest role and proxy contracts.
export type {
  GuestProxyTarget,
  GuestSandboxProvider,
  GuestSandboxRow,
  GuestSandboxWithUserRow,
  UserRole,
} from './types.js';
export { isProviderAllowedInGuestInstance } from './utils.js';
