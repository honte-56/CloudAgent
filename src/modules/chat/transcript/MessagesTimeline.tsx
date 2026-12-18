import { LegendList, type LegendListRef, type LegendListRenderItemProps } from '@legendapp/list/react';
import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { Dispatch, RefObject, SetStateAction } from 'react';

import type {
  BackgroundTaskSummary,
  DiffLine,
  LLMProvider,
  MessagesTimelineHandle,
  Project,
  ProjectSession,
  ProviderModelActions,
  ProviderModelsDefinition,
  TimelineItem,
  TimelineRow,
} from '@/shared/types';
import { deriveTimelineRows, isTimelineToolGroupRow } from '@/modules/chat/utils/timelineRows';
import { BackgroundTasksStrip } from '@/modules/chat/transcript/BackgroundTasksStrip';
import ChatExportMenu from '@/modules/chat/transcript/ChatExportMenu';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import ProviderSelectionEmptyState from '@/modules/chat/transcript/ProviderSelectionEmptyState';
import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';

const TOP_LOAD_THRESHOLD_PX = 240;
const BOTTOM_THRESHOLD_PX = 64;
const PROGRAMMATIC_SCROLL_SUPPRESS_MS = 450;
const MVCP_CONFIG = { data: true, size: true } as const;
const MAINTAIN_SCROLL_AT_END = { animated: false } as const;

type MessagesTimelineProps = {
  sessionKey: string;
  items: TimelineItem[];
  isLoading: boolean;
  isLoadingMore: boolean;
  hasMore: boolean;
  isProcessing?: boolean;
  hasActivityIndicator?: boolean;
  isUserScrolledUp: boolean;
  onScrolledUpChange: (scrolledUp: boolean) => void;
  onLoadOlder: () => void;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  provider: LLMProvider;
  setProvider: (provider: LLMProvider) => void;
  textareaRef: RefObject<HTMLTextAreaElement>;
  providerModels: Record<LLMProvider, string>;
  setProviderModel: (provider: LLMProvider, model: string) => void;
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  providerModelActions: ProviderModelActions;
  providerModelsLoading: boolean;
  tasksEnabled: boolean;
  isTaskMasterInstalled: boolean | null;
  onShowAllTasks?: (() => void) | null;
  setInput: Dispatch<SetStateAction<string>>;
  backgroundTasks?: BackgroundTaskSummary[];
  onOpenTask?: (toolUseId: string, title: string) => void;
  sendMessage: (message: unknown) => void;
  onRevealItem: (item: TimelineItem) => void;
  onLoadFullTranscript: () => Promise<TimelineItem[]>;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject: Project;
  onEditItem?: (item: TimelineItem) => void;
  onForkFromItem?: (item: TimelineItem) => void | Promise<void>;
  /** Highlighted item id from a sidebar search jump. */
  highlightedItemId?: string | null;
  /** True while a sidebar search jump is active so initial end-scroll does not override it. */
  hasSearchTarget?: boolean;
};

/**
 * Used by ChatInterface to render the virtualized conversation timeline via
 * `@legendapp/list`, with automatic bottom-follow while streaming and
 * jump-free viewport anchoring when prepending older history.
 */
export const MessagesTimeline = memo(forwardRef<MessagesTimelineHandle, MessagesTimelineProps>(function MessagesTimeline({
  sessionKey,
  items,
  isLoading,
  isLoadingMore,
  hasMore,
  isProcessing = false,
  hasActivityIndicator = false,
  isUserScrolledUp,
  onScrolledUpChange,
  onLoadOlder,
  selectedSession,
  currentSessionId,
  provider,
  setProvider,
  textareaRef,
  providerModels,
  setProviderModel,
  providerModelCatalog,
  providerModelActions,
  providerModelsLoading,
  tasksEnabled,
  isTaskMasterInstalled,
  onShowAllTasks,
  setInput,
  backgroundTasks,
  onOpenTask,
  sendMessage,
  onRevealItem,
  onLoadFullTranscript,
  createDiff,
  onFileOpen,
  showRawParameters,
  showThinking,
  selectedProject,
  onEditItem,
  onForkFromItem,
  highlightedItemId,
  hasSearchTarget = false,
}, ref) {
  const { t } = useTranslation('chat');
  const listRef = useRef<LegendListRef | null>(null);
  const lastScrolledUpRef = useRef(isUserScrolledUp);
  lastScrolledUpRef.current = isUserScrolledUp;
  // Prevents premature `onLoadOlder` firing while LegendList completes initial placement.
  const listReadyRef = useRef(false);
  // Suppresses transient `scrolledUp=true` callbacks while an animated `scrollToEnd` runs.
  const suppressScrolledUpUntilRef = useRef(0);

  useEffect(() => {
    listReadyRef.current = false;
    suppressScrolledUpUntilRef.current = 0;
  }, [sessionKey]);

  const rows = useMemo(
    () => deriveTimelineRows(items, Boolean(showThinking)),
    [items, showThinking],
  );

  // LegendList caches each mounted row container by `[itemKey, data, extraData]`.
  // Passing external display state in `extraData` guarantees visible rows refresh
  // when highlight, raw-parameters, or edit/fork availability toggles.
  const extraData = useMemo(() => ({
    highlightedItemId,
    showRawParameters,
    showThinking,
    onEditItem,
    onForkFromItem,
    provider,
  }), [highlightedItemId, showRawParameters, showThinking, onEditItem, onForkFromItem, provider]);

  useImperativeHandle(ref, () => ({
    scrollToEnd(animated = false) {
      suppressScrolledUpUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_SUPPRESS_MS;
      listRef.current?.scrollToEnd({ animated });
    },
    scrollToItemId(itemId: string): boolean {
      const targetIndex = rows.findIndex((row) => (
        row.id === itemId
        || (isTimelineToolGroupRow(row) && row.items.some((entry) => entry.id === itemId))
      ));
      if (targetIndex < 0) return false;
      listRef.current?.scrollToIndex({ index: targetIndex, animated: true, viewPosition: 0.4 });
      return true;
    },
  }), [rows]);

  const handleReady = useCallback(() => {
    listReadyRef.current = true;
  }, []);

  const handleScroll = useCallback((event: {
    nativeEvent: {
      contentOffset: { y: number };
      contentSize: { height: number };
      layoutMeasurement: { height: number };
    };
  }) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const distanceFromBottom = contentSize.height - contentOffset.y - layoutMeasurement.height;
    const scrolledUp = distanceFromBottom > BOTTOM_THRESHOLD_PX;
    if (scrolledUp && Date.now() < suppressScrolledUpUntilRef.current) {
      return;
    }
    if (listReadyRef.current && scrolledUp !== lastScrolledUpRef.current) {
      lastScrolledUpRef.current = scrolledUp;
      onScrolledUpChange(scrolledUp);
    }

    if (listReadyRef.current && hasMore && !isLoadingMore && contentOffset.y <= TOP_LOAD_THRESHOLD_PX) {
      onLoadOlder();
    }
  }, [hasMore, isLoadingMore, onLoadOlder, onScrolledUpChange]);

  const handleLoadAll = useCallback(() => {
    void onLoadFullTranscript().catch(() => {
      onLoadOlder();
    });
  }, [onLoadFullTranscript, onLoadOlder]);

  const keyExtractor = useCallback((row: TimelineRow) => row.id, []);
  const getItemType = useCallback((row: TimelineRow) => row.kind, []);

  const renderItem = useCallback(({ item: row, index, data }: LegendListRenderItemProps<TimelineRow>) => {
    const prevRow = index > 0 ? data[index - 1] : null;
    const prevItem = prevRow
      ? (isTimelineToolGroupRow(prevRow) ? (prevRow.items[prevRow.items.length - 1] ?? null) : prevRow)
      : null;
    const isHighlighted = Boolean(
      highlightedItemId
      && (row.id === highlightedItemId || (isTimelineToolGroupRow(row) && row.items.some((entry) => entry.id === highlightedItemId))),
    );

    return (
      <div className={`mx-auto w-full max-w-[54.25rem] px-4 pb-3 sm:pb-4 ${isHighlighted ? 'search-highlight-flash' : ''}`}>
        {isTimelineToolGroupRow(row) ? (
          <ToolGroupContainer
            group={row}
            prevItem={prevItem}
            createDiff={createDiff}
            onFileOpen={onFileOpen}
            showRawParameters={showRawParameters}
            showThinking={showThinking}
            selectedProject={selectedProject}
            provider={provider}
          />
        ) : (
          <MessageComponent
            item={row}
            prevItem={prevItem}
            createDiff={createDiff}
            onFileOpen={onFileOpen}
            showRawParameters={showRawParameters}
            showThinking={showThinking}
            selectedProject={selectedProject}
            provider={provider}
            onEditItem={onEditItem}
            onForkFromItem={onForkFromItem}
          />
        )}
      </div>
    );
  }, [
    createDiff,
    highlightedItemId,
    onEditItem,
    onFileOpen,
    onForkFromItem,
    provider,
    selectedProject,
    showRawParameters,
    showThinking,
  ]);

  const listHeader = useMemo(() => {
    if (!hasMore && !isLoadingMore) return null;
    return (
      <div className="mx-auto w-full max-w-[54.25rem] px-4 pb-3 pt-2 text-center text-sm text-muted-foreground">
        {isLoadingMore ? (
          <div className="flex items-center justify-center space-x-2 py-2">
            <div className="h-4 w-4 animate-spin rounded-full border-b-2 border-gray-400" />
            <span>{t('session.loading.olderMessages')}</span>
          </div>
        ) : (
          <button
            type="button"
            className="text-primary underline hover:text-primary"
            onClick={onLoadOlder}
          >
            {t('session.messages.loadEarlier')}
          </button>
        )}
      </div>
    );
  }, [hasMore, isLoadingMore, onLoadOlder, t]);

  const listFooter = useMemo(
    () => <div className={hasActivityIndicator ? 'h-12 sm:h-14' : 'h-3 sm:h-4'} />,
    [hasActivityIndicator],
  );

  if ((isLoading || isProcessing) && items.length === 0) {
    return (
      <div className="chat-messages-pane relative flex min-h-0 flex-1 items-start justify-center overflow-y-auto pt-12">
        <div className="flex items-center space-x-2 text-muted-foreground">
          <div className="h-4 w-4 animate-spin rounded-full border-b-2 border-gray-400" />
          <p>{t('session.loading.sessionMessages')}</p>
        </div>
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="chat-messages-pane relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden pt-3 sm:pt-4">
        <div className="mx-auto w-full max-w-[54.25rem] px-4">
          <ProviderSelectionEmptyState
            selectedSession={selectedSession}
            currentSessionId={currentSessionId}
            provider={provider}
            setProvider={setProvider}
            textareaRef={textareaRef}
            providerModels={providerModels}
            setProviderModel={setProviderModel}
            providerModelCatalog={providerModelCatalog}
            providerModelActions={providerModelActions}
            providerModelsLoading={providerModelsLoading}
            tasksEnabled={tasksEnabled}
            isTaskMasterInstalled={isTaskMasterInstalled}
            onShowAllTasks={onShowAllTasks}
            setInput={setInput}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="chat-messages-pane relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="pointer-events-none absolute inset-x-0 top-3 z-10 flex items-start justify-between gap-2 px-4">
        <div className="pointer-events-auto min-w-0">
          <BackgroundTasksStrip
            items={items}
            tasks={backgroundTasks}
            onOpenTask={onOpenTask}
            sessionId={selectedSession?.id || currentSessionId}
            sendMessage={sendMessage}
            onReveal={onRevealItem}
            onLoadAll={handleLoadAll}
          />
        </div>
        <div className="pointer-events-auto">
          <ChatExportMenu
            items={items}
            sessionTitle={selectedSession?.summary || selectedSession?.title}
            provider={provider}
            selectedProject={selectedProject}
            createDiff={createDiff}
            onLoadFullTranscript={onLoadFullTranscript}
          />
        </div>
      </div>

      <LegendList<TimelineRow>
        key={sessionKey}
        ref={listRef}
        data={rows}
        extraData={extraData}
        keyExtractor={keyExtractor}
        getItemType={getItemType}
        renderItem={renderItem}
        estimatedItemSize={96}
        initialScrollAtEnd={!hasSearchTarget}
        maintainScrollAtEnd={MAINTAIN_SCROLL_AT_END}
        maintainScrollAtEndThreshold={0.15}
        maintainVisibleContentPosition={MVCP_CONFIG}
        onReady={handleReady}
        onScroll={handleScroll}
        showsHorizontalScrollIndicator={false}
        ListHeaderComponent={listHeader}
        ListFooterComponent={listFooter}
        className="h-full min-h-0 flex-1 overscroll-y-contain pt-3 sm:pt-4"
      />
    </div>
  );
}));
