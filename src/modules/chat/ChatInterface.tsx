import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownIcon } from 'lucide-react';

import { refreshProviderAvailability } from '@/modules/provider-auth';
import { useTasksSettings } from '@/modules/task-master';
import { usePaletteOpsRegister } from '@/modules/command-palette';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import PermissionContext from '@/modules/chat/context/PermissionContext';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { TranscriptSessionContext } from '@/modules/chat/context/TranscriptSessionContext';
import { api, readApiErrorMessage } from '@/shared/api';
import { SessionExecutionNotice } from '@/shared/ui/SessionExecutionNotice';
import type {
  Project,
  ProjectSession,
  SessionEstablishedContext,
  SessionNavigationOptions,
  TimelineItem,
} from '@/shared/types';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { useScheduledMessages } from '@/modules/chat/composer/useScheduledMessages';
import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { useTimelineStore } from '@/modules/chat/hooks/useTimelineStore';
import {
  useProcessingSessions,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import { MessagesTimeline } from '@/modules/chat/transcript/MessagesTimeline';
import { TaskProgressPanel } from '@/modules/chat/transcript/TaskProgressPanel';
import ChatComposer from '@/modules/chat/composer/ChatComposer';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';

type ChatInterfaceProps = {
  isActive: boolean;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  onFileOpen?: (filePath: string, diffInfo?: any) => void;
  onNavigateToSession?: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings?: () => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  sendByCtrlEnter?: boolean;
  newSessionTrigger?: number;
  onShowAllTasks?: (() => void) | null;
};

/**
 * Used by the project-workspace module (via the chat barrel) to render a
 * project session's chat tab; owns the timeline store, provider, realtime,
 * and composer state rendered by MessagesTimeline and ChatComposer.
 */
function ChatInterface({
  isActive,
  selectedProject,
  selectedSession,
  ws,
  sendMessage,
  onFileOpen,
  onNavigateToSession,
  onSessionEstablished,
  onShowSettings,
  showRawParameters,
  showThinking,
  sendByCtrlEnter,
  newSessionTrigger,
  onShowAllTasks,
}: ChatInterfaceProps) {
  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const { subscribe } = useWebSocket();
  const { t } = useTranslation('chat');
  useEffect(() => { void refreshProviderAvailability(); }, []);
  const processingSessions = useProcessingSessions();
  const {
    markSessionProcessing: onSessionProcessing,
    markSessionIdle: onSessionIdle,
    markSessionBackground: onSessionBackground,
    getSessionActivity,
  } = useSessionProtectionActions();

  // Read-only background task side drawer scoped to the active conversation.
  const [openTask, setOpenTask] = useState<{ sessionId: string; toolUseId: string; title: string } | null>(null);
  const closeTask = useCallback(() => setOpenTask(null), []);
  const timelineStore = useTimelineStore();
  const statusCheckSentAtRef = useRef(new Map<string, number>());

  const {
    provider,
    setProvider,
    providerModels,
    setStoredProviderModel,
    currentProviderEffort,
    currentProviderEffortOptions,
    currentProviderModel,
    currentProviderModelOptions,
    permissionMode,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    availablePermissionModes,
    selectPermissionMode,
    cyclePermissionMode,
    providerModelCatalog,
    providerModelsLoading,
    refreshCurrentModels,
    providerModelActions,
    selectProviderModel,
    selectProviderEffort,
    resolvePermissionModeForProvider,
    supportsMessageEditing,
    supportsSessionForking,
  } = useChatProviderState({
    selectedSession,
    selectedProject,
  });

  const {
    timelineRef,
    timelineItems,
    addLocalItem,
    sessionActivity,
    isProcessing,
    canAbortSession,
    currentSessionId,
    setCurrentSessionId,
    isLoadingSession,
    isLoadingMore,
    hasMore,
    hasSearchTarget,
    isUserScrolledUp,
    setIsUserScrolledUp,
    hasUnreadUpdates,
    tokenBudget,
    setTokenBudget,
    highlightedItemId,
    loadOlder,
    loadFullTranscript,
    revealItem,
    scrollToBottom,
    scrollToBottomAndReset,
    syncAfterReconnect,
    createDiff,
  } = useChatSessionState({
    isActive,
    selectedProject,
    selectedSession,
    ws,
    sendMessage,
    newSessionTrigger,
    processingSessions,
    showThinking,
    statusCheckSentAtRef,
    timelineStore,
  });

  const openTaskProgress = useCallback((toolUseId: string, title: string) => {
    const sessionId = selectedSession?.id || currentSessionId;
    if (sessionId) setOpenTask({ sessionId, toolUseId, title });
  }, [selectedSession?.id, currentSessionId]);
  const taskForCurrentSession = openTask?.sessionId === (selectedSession?.id || currentSessionId) ? openTask : null;

  const handleSessionEstablished = useCallback<NonNullable<ChatInterfaceProps['onSessionEstablished']>>((sessionId, context) => {
    setCurrentSessionId(sessionId);
    onSessionEstablished?.(sessionId, context);
    onNavigateToSession?.(sessionId);
  }, [setCurrentSessionId, onSessionEstablished, onNavigateToSession]);

  const {
    input,
    setInput,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachedFiles,
    attachmentUploadStates,
    retryAttachmentUpload,
    removeAttachment,
    fileErrors,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker,
    attachProjectSecret,
    handleSubmit,
    handleSteer,
    canSteer,
    isSteering,
    isSending,
    queuedDraft,
    nativeQueuedMessages,
    nativeQueueBusyId,
    changeNativeQueuedMessage,
    editQueuedDraft,
    deleteQueuedDraft,
    handleVoiceTranscript,
    handleInputChange,
    handleKeyDown,
    handlePaste,
    handleTextareaClick,
    handleTextareaInput,
    syncInputOverlayScroll,
    handleClearInput,
    handleAbortSession,
    handlePermissionDecision,
    handleGrantToolPermission,
    handleInputFocusChange,
    isInputFocused,
    commandModalPayload,
    closeCommandModal,
    showCostModal,
    editingAnchorId,
    beginEditMessage,
    cancelEditMessage,
  } = useChatComposerState({
    selectedProject,
    selectedSession,
    currentSessionId,
    provider,
    permissionMode,
    cyclePermissionMode,
    currentProviderModel,
    currentProviderEffort,
    isLoading: isProcessing,
    processingSessions,
    canAbortSession,
    tokenBudget,
    sendMessage,
    sendByCtrlEnter,
    onSessionProcessing,
    onSessionEstablished: handleSessionEstablished,
    onFileOpen,
    onShowSettings,
    scrollToBottom,
    addLocalItem,
    setIsUserScrolledUp,
    setPendingPermissionRequests,
    resolvePermissionModeForProvider,
  });

  useChatRealtimeHandlers({
    isActive,
    subscribe,
    selectedSession,
    currentSessionId,
    setTokenBudget,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    statusCheckSentAtRef,
    onSessionProcessing,
    onSessionIdle,
    onSessionBackground,
    getSessionActivity,
    onWebSocketReconnect: syncAfterReconnect,
    timelineStore,
  });

  const insertComposerText = useCallback((text: string) => {
    setInput((previous) => {
      const separator = previous && !/\s$/.test(previous) ? ' ' : '';
      return `${previous}${separator}${text}`;
    });
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      const caretPosition = textarea.value.length;
      textarea.setSelectionRange(caretPosition, caretPosition);
    });
  }, [setInput, textareaRef]);

  usePaletteOpsRegister({ insertComposerText });

  useEffect(() => {
    if (!canAbortSession) return;
    const handleGlobalEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) return;
      event.preventDefault();
      handleAbortSession();
    };
    document.addEventListener('keydown', handleGlobalEscape, { capture: true });
    return () => document.removeEventListener('keydown', handleGlobalEscape, { capture: true });
  }, [canAbortSession, handleAbortSession]);

  const forkInFlightRef = useRef(false);
  const handleForkFromItem = useCallback(async (item: TimelineItem) => {
    const anchorId = item.forkAnchorId;
    const sourceSessionId = selectedSession?.id;
    if (!anchorId || !sourceSessionId || forkInFlightRef.current) return;
    forkInFlightRef.current = true;
    try {
      const response = await api.forkSession(sourceSessionId, { upToAnchorId: anchorId });
      const payload = await response.json();
      const forkedSessionId = payload?.data?.sessionId;
      if (!response.ok || typeof forkedSessionId !== 'string') {
        throw new Error(readApiErrorMessage(payload) || `HTTP ${response.status}`);
      }
      onNavigateToSession?.(forkedSessionId);
    } catch (error) {
      addLocalItem({
        id: `local_fork_err_${Date.now()}`,
        kind: 'error',
        content: `${t('message.forkFailed')} ${error instanceof Error ? error.message : String(error)}`,
        timestamp: new Date().toISOString(),
      });
    } finally {
      forkInFlightRef.current = false;
    }
  }, [onNavigateToSession, selectedSession?.id, addLocalItem, t]);

  const { scheduledMessages, schedule: scheduleMessage, cancel: cancelScheduledMessage } =
    useScheduledMessages(currentSessionId || selectedSession?.id || null, subscribe);

  const handleScheduleMessage = useCallback(async (scheduledFor: Date) => {
    const content = input.trim();
    if (!content) return;
    const scheduled = await scheduleMessage({
      content,
      scheduledFor,
      options: { model: currentProviderModel, effort: currentProviderEffort, permissionMode },
    });
    if (scheduled) setInput('');
  }, [currentProviderEffort, currentProviderModel, input, permissionMode, scheduleMessage, setInput]);

  const permissionContextValue = useMemo(() => ({
    pendingPermissionRequests,
    handlePermissionDecision,
  }), [pendingPermissionRequests, handlePermissionDecision]);

  const markdownWorkspaceValue = useMemo(() => ({
    projectId: selectedProject?.projectId ?? null,
  }), [selectedProject?.projectId]);

  const transcriptSessionValue = useMemo(() => ({ sessionId: currentSessionId }), [currentSessionId]);

  const handleSelectComposerModel = useCallback(async (model: string) => {
    try {
      await selectProviderModel(provider, model, currentSessionId || selectedSession?.id || null);
    } catch (error) {
      console.error('Error changing the active session model:', error);
    }
  }, [currentSessionId, provider, selectProviderModel, selectedSession?.id]);

  const handleSelectComposerEffort = useCallback(async (effort: string) => {
    try {
      await selectProviderEffort(provider, effort, currentSessionId || selectedSession?.id || null);
    } catch (error) {
      console.error('Error changing the active session reasoning effort:', error);
    }
  }, [currentSessionId, provider, selectProviderEffort, selectedSession?.id]);

  const hasActivityIndicator = Boolean(sessionActivity && pendingPermissionRequests.length === 0);

  const selectedProviderLabel =
    provider === 'cursor'
      ? t('messageTypes.cursor')
      : provider === 'codex'
        ? t('messageTypes.codex')
        : provider === 'opencode'
          ? t('messageTypes.opencode', { defaultValue: 'OpenCode' })
          : provider === 'antigravity'
            ? t('messageTypes.antigravity', { defaultValue: 'Antigravity' })
            : t('messageTypes.claude');

  if (!selectedProject) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center text-muted-foreground">
          <p className="text-sm">
            {t('projectSelection.startChatWithProvider', {
              provider: selectedProviderLabel,
              defaultValue: 'Select a project to start chatting with {{provider}}',
            })}
          </p>
        </div>
      </div>
    );
  }

  return (
    <PermissionContext.Provider value={permissionContextValue}>
      <div className="relative flex h-full min-h-0 min-w-0">
        <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
          <MarkdownWorkspaceContext.Provider value={markdownWorkspaceValue}>
            <TranscriptSessionContext.Provider value={transcriptSessionValue}>
              <MessagesTimeline
                ref={timelineRef}
                sessionKey={selectedSession?.id || currentSessionId || `draft:${selectedProject.projectId}`}
                items={timelineItems}
                isLoading={isLoadingSession}
                isLoadingMore={isLoadingMore}
                hasMore={hasMore}
                isProcessing={isProcessing}
                hasActivityIndicator={hasActivityIndicator}
                isUserScrolledUp={isUserScrolledUp}
                onScrolledUpChange={setIsUserScrolledUp}
                onLoadOlder={loadOlder}
                selectedSession={selectedSession}
                currentSessionId={currentSessionId}
                provider={provider}
                setProvider={setProvider}
                textareaRef={textareaRef}
                providerModels={providerModels}
                setProviderModel={setStoredProviderModel}
                providerModelCatalog={providerModelCatalog}
                providerModelActions={providerModelActions}
                providerModelsLoading={providerModelsLoading}
                tasksEnabled={tasksEnabled}
                isTaskMasterInstalled={isTaskMasterInstalled}
                onShowAllTasks={onShowAllTasks}
                setInput={setInput}
                backgroundTasks={sessionActivity?.tasks}
                onOpenTask={openTaskProgress}
                sendMessage={sendMessage}
                onRevealItem={revealItem}
                onLoadFullTranscript={loadFullTranscript}
                createDiff={createDiff}
                onFileOpen={onFileOpen}
                showRawParameters={showRawParameters}
                showThinking={showThinking}
                selectedProject={selectedProject}
                onEditItem={supportsMessageEditing && !isProcessing ? beginEditMessage : undefined}
                onForkFromItem={supportsSessionForking && provider !== 'antigravity' ? handleForkFromItem : undefined}
                highlightedItemId={highlightedItemId}
                hasSearchTarget={hasSearchTarget}
              />
            </TranscriptSessionContext.Provider>
          </MarkdownWorkspaceContext.Provider>

          <div className="relative flex-shrink-0">
            {isUserScrolledUp && timelineItems.length > 0 && (
              <div className="pointer-events-none absolute -top-11 left-0 right-0 z-20 flex justify-center">
                <button
                  type="button"
                  onClick={scrollToBottomAndReset}
                  aria-label={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
                  className="pointer-events-auto flex h-8 min-w-8 items-center justify-center gap-1 rounded-full border border-border/50 bg-card px-2 text-muted-foreground shadow-sm transition-all duration-200 hover:bg-accent hover:text-foreground"
                  title={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
                >
                  <ArrowDownIcon className="h-4 w-4" aria-hidden />
                  {hasUnreadUpdates && <span className="text-xs">{t('input.newMessages', { defaultValue: 'New messages' })}</span>}
                </button>
              </div>
            )}

            <SessionExecutionNotice sessionId={currentSessionId || selectedSession?.id} target="chat" />
            <ChatComposer
              pendingPermissionRequests={pendingPermissionRequests}
              handlePermissionDecision={handlePermissionDecision}
              handleGrantToolPermission={handleGrantToolPermission}
              activity={sessionActivity}
              isLoading={isProcessing}
              onAbortSession={handleAbortSession}
              permissionMode={permissionMode}
              availablePermissionModes={availablePermissionModes}
              onSelectPermissionMode={selectPermissionMode}
              providerLabel={selectedProviderLabel}
              effort={currentProviderEffort}
              availableEffortOptions={currentProviderEffortOptions}
              onSelectEffort={handleSelectComposerEffort}
              model={currentProviderModel}
              availableModelOptions={currentProviderModelOptions}
              onSelectModel={handleSelectComposerModel}
              modelsLoading={providerModelsLoading}
              modelDiscovery={providerModelCatalog[provider]?.DISCOVERY}
              onRefreshModels={refreshCurrentModels}
              tokenBudget={tokenBudget}
              onShowTokenUsage={showCostModal}
              isEditingSentMessage={Boolean(editingAnchorId)}
              onCancelEditMessage={cancelEditMessage}
              scheduledMessages={scheduledMessages}
              onScheduleMessage={handleScheduleMessage}
              onCancelScheduledMessage={cancelScheduledMessage}
              hasInput={Boolean(input.trim())}
              onClearInput={handleClearInput}
              onSubmit={handleSubmit}
              onSteer={canSteer ? handleSteer : undefined}
              isSteering={isSteering}
              isSending={isSending}
              isDragActive={isDragActive}
              queuedDraft={queuedDraft}
              nativeQueuedMessages={nativeQueuedMessages}
              nativeQueueBusyId={nativeQueueBusyId}
              onChangeNativeQueuedMessage={changeNativeQueuedMessage}
              onEditQueuedDraft={editQueuedDraft}
              onDeleteQueuedDraft={deleteQueuedDraft}
              attachedFiles={attachedFiles}
              onRemoveAttachment={removeAttachment}
              attachmentUploadStates={attachmentUploadStates}
              onRetryAttachmentUpload={retryAttachmentUpload}
              fileErrors={fileErrors}
              showFileDropdown={showFileDropdown}
              filteredFiles={filteredFiles}
              selectedFileIndex={selectedFileIndex}
              onSelectFile={selectFile}
              filteredCommands={filteredCommands}
              selectedCommandIndex={selectedCommandIndex}
              onCommandSelect={handleCommandSelect}
              onCloseCommandMenu={resetCommandMenuState}
              isCommandMenuOpen={showCommandMenu}
              frequentCommands={commandQuery ? [] : frequentCommands}
              getRootProps={getRootProps as (...args: unknown[]) => Record<string, unknown>}
              getInputProps={getInputProps as (...args: unknown[]) => Record<string, unknown>}
              openAttachmentPicker={openAttachmentPicker}
              projectId={selectedProject.projectId}
              attachmentScope={selectedSession?.id ?? currentSessionId ?? selectedProject.projectId}
              onAttachProjectSecret={attachProjectSecret}
              inputHighlightRef={inputHighlightRef}
              renderInputWithMentions={renderInputWithMentions}
              textareaRef={textareaRef}
              input={input}
              onVoiceTranscript={handleVoiceTranscript}
              onInputChange={handleInputChange}
              onTextareaClick={handleTextareaClick}
              onTextareaKeyDown={handleKeyDown}
              onTextareaPaste={handlePaste}
              onTextareaScrollSync={syncInputOverlayScroll}
              onTextareaInput={handleTextareaInput}
              isInputFocused={isInputFocused}
              onInputFocusChange={handleInputFocusChange}
              placeholder={t('input.placeholder', { provider: selectedProviderLabel })}
              isTextareaExpanded={isTextareaExpanded}
              sendByCtrlEnter={sendByCtrlEnter}
            />
          </div>
        </div>

        {taskForCurrentSession && (
          <TaskProgressPanel
            key={`${taskForCurrentSession.sessionId}:${taskForCurrentSession.toolUseId}`}
            {...taskForCurrentSession}
            selectedProject={selectedProject}
            createDiff={createDiff}
            onClose={closeTask}
          />
        )}
      </div>
      <CommandResultModal
        payload={commandModalPayload}
        onClose={closeCommandModal}
        providerModelCatalog={providerModelCatalog}
        providerModelActions={providerModelActions}
        activeProvider={provider}
        activeProviderModel={currentProviderModel}
        currentSessionId={currentSessionId || selectedSession?.id || null}
        onSelectProviderModel={selectProviderModel}
      />
    </PermissionContext.Provider>
  );
}

export default React.memo(ChatInterface);
