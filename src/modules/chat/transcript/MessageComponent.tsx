import { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { PencilIcon } from 'lucide-react';

import type {
  DiffLine,
  LLMProvider,
  Project,
  TimelineItem,
} from '@/shared/types';
import { isSubagentToolItem } from '@/modules/chat/utils/timelineRows';
import { formatUsageLimitText } from '@/modules/chat/utils/chatFormatting';
import {
  SubagentPanel,
  ToolErrorDisplay,
  ToolRenderer,
  WorkflowPanel,
  shouldHideToolResult,
} from '@/modules/chat/tools';
import { LLMProviderLogo } from '@/shared/ui';
import { Reasoning, ReasoningContent, ReasoningTrigger } from '@/modules/chat/transcript/Reasoning';
import ChatMessageImages from '@/modules/chat/transcript/ChatMessageImages';
import ChatMessageFiles from '@/modules/chat/transcript/ChatMessageFiles';
import { Markdown } from '@/modules/chat/transcript/Markdown';
import StreamingMarkdown from '@/modules/chat/transcript/StreamingMarkdown';
import MessageCopyControl from '@/modules/chat/transcript/MessageCopyControl';
import { MessageForkButton } from '@/modules/chat/transcript/MessageForkButton';
import MessageModelLabel from '@/modules/chat/transcript/MessageModelLabel';
import MessageSpeakControl from '@/modules/chat/transcript/MessageSpeakControl';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import { MemoryCitations } from '@/modules/chat/transcript/MemoryCitations';

type MessageComponentProps = {
  item: TimelineItem;
  prevItem: TimelineItem | null;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject?: Project | null;
  provider: LLMProvider | string;
  onEditItem?: (item: TimelineItem) => void;
  onForkFromItem?: (item: TimelineItem) => void | Promise<void>;
};

function isSameVisualGroup(prev: TimelineItem | null, current: TimelineItem): boolean {
  if (!prev) return false;
  if (prev.kind === current.kind) {
    return current.kind === 'assistant'
      || current.kind === 'user'
      || current.kind === 'tool'
      || current.kind === 'error';
  }
  // Thinking, tool, and assistant rows in the same assistant turn share one header.
  const assistantFamily = (kind: TimelineItem['kind']) => kind === 'assistant' || kind === 'thinking' || kind === 'tool';
  return assistantFamily(prev.kind) && assistantFamily(current.kind);
}

/**
 * Used by MessagesTimeline, ToolGroupContainer, TaskProgressPanel, and
 * TranscriptExportDocument to render one canonical `TimelineItem`.
 */
const MessageComponent = memo(({
  item,
  prevItem,
  createDiff,
  onFileOpen,
  showRawParameters,
  showThinking,
  selectedProject,
  provider,
  onEditItem,
  onForkFromItem,
}: MessageComponentProps) => {
  const { t } = useTranslation('chat');
  const isGrouped = isSameVisualGroup(prevItem, item);
  const isExporting = useIsExportingTranscript();

  const userCopyContent = String(item.content || '');
  const formattedContent = useMemo(
    () => formatUsageLimitText(String(item.content || '')),
    [item.content],
  );
  const shouldShowUserCopyControl = !isExporting && item.kind === 'user' && userCopyContent.trim().length > 0;
  const shouldShowAssistantCopyControl = !isExporting
    && item.kind === 'assistant'
    && formattedContent.trim().length > 0;
  const serializedRawToolInput = useMemo(() => {
    if (!showRawParameters || item.kind !== 'tool' || item.toolInput === undefined) return undefined;
    if (typeof item.toolInput === 'string') return item.toolInput;
    try {
      return JSON.stringify(item.toolInput, null, 2);
    } catch {
      return String(item.toolInput);
    }
  }, [item.kind, item.toolInput, showRawParameters]);

  const formattedTime = useMemo(() => new Date(item.timestamp).toLocaleTimeString(), [item.timestamp]);

  if (item.kind === 'thinking' && !showThinking) {
    return null;
  }

  return (
    <div
      data-item-id={item.id}
      data-message-timestamp={item.timestamp || undefined}
      className={`chat-message ${item.kind} ${isGrouped ? 'grouped' : ''} ${item.kind === 'user' ? 'flex justify-end px-3 sm:px-0' : 'px-3 sm:px-0'}`}
    >
      {item.kind === 'user' ? (
        <div className="flex w-full items-end justify-end sm:w-auto sm:max-w-[85%] md:max-w-md lg:max-w-lg xl:max-w-xl">
          <div className="flex min-w-0 flex-1 flex-col items-end gap-2 sm:flex-initial">
            {item.images && item.images.length > 0 && (
              <ChatMessageImages
                images={item.images}
                projectId={selectedProject?.projectId}
              />
            )}
            {item.files && item.files.length > 0 && (
              <ChatMessageFiles files={item.files} />
            )}
            {userCopyContent.trim().length > 0 || (!item.images?.length && !item.files?.length) ? (
              <div className="squircle group max-w-full rounded-3xl rounded-br-lg bg-primary-container px-4 py-2.5 text-primary-container-foreground [--tw-prose-body:hsl(var(--primary-container-foreground))] [--tw-prose-invert-body:hsl(var(--primary-container-foreground))]">
                <div dir="auto" className="break-words font-serif text-sm">
                  <Markdown
                    breaks
                    className="prose prose-sm max-w-none font-serif dark:prose-invert"
                  >
                    {item.content}
                  </Markdown>
                </div>
                <div className="mt-1 flex items-center justify-end gap-1 text-xs opacity-70">
                  {onEditItem && item.editAnchorId && (
                    <button
                      type="button"
                      onClick={() => onEditItem(item)}
                      title={t('message.editAndResend')}
                      aria-label={t('message.editAndResend')}
                      className="rounded-full p-1 opacity-0 transition-opacity hover:bg-foreground/[0.08] focus-visible:opacity-100 group-hover:opacity-100"
                    >
                      <PencilIcon className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {!isExporting && onForkFromItem && <MessageForkButton item={item} onFork={onForkFromItem} />}
                  {shouldShowUserCopyControl && (
                    <MessageCopyControl content={userCopyContent} messageType="user" />
                  )}
                  <span>{formattedTime}</span>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-end gap-1 text-xs text-muted-foreground">
                {!isExporting && onForkFromItem && <MessageForkButton item={item} onFork={onForkFromItem} />}
                <span>{formattedTime}</span>
              </div>
            )}
          </div>
        </div>
      ) : item.kind === 'compact' ? (
        <div className="w-full">
          <div className="flex items-center gap-2 py-0.5">
            <span
              className={`inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full ${
                item.compact?.phase === 'running'
                  ? 'animate-pulse bg-amber-400 dark:bg-amber-500'
                  : item.compact?.phase === 'failed'
                    ? 'bg-red-400 dark:bg-red-500'
                    : 'bg-gray-400 dark:bg-gray-500'
              }`}
            />
            <span className="text-xs text-muted-foreground">
              {item.content || t('chat:misc.compacted', 'Compacted')}
            </span>
          </div>
          {item.compactSummary && (
            <details className="ml-3.5 mt-0.5">
              <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                {t('chat:misc.compactionSummary', 'full summary')}
              </summary>
              <div className="mt-1">
                <Markdown className="prose prose-sm prose-gray max-w-none font-serif dark:prose-invert">
                  {item.compactSummary}
                </Markdown>
              </div>
            </details>
          )}
        </div>
      ) : item.isTaskNotification ? (
        <div className="w-full">
          <div className="flex items-center gap-2 py-0.5">
            <span
              className={`inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full ${
                item.taskNotificationStatus === 'completed'
                  ? 'bg-green-400 dark:bg-green-500'
                  : 'bg-amber-400 dark:bg-amber-500'
              }`}
            />
            <span className="text-xs text-muted-foreground">{item.content}</span>
          </div>
        </div>
      ) : (
        <div className="w-full">
          {!isGrouped && (
            <div className="mb-2 flex items-center space-x-3">
              {item.kind === 'error' ? (
                <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-destructive text-sm font-semibold text-destructive-foreground">
                  !
                </div>
              ) : (
                <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-muted p-1.5 text-sm text-foreground">
                  <LLMProviderLogo provider={provider} className="h-full w-full" />
                </div>
              )}
              <div className="text-sm font-semibold text-foreground">
                {item.kind === 'error'
                  ? t('messageTypes.error')
                  : (provider === 'cursor'
                    ? t('messageTypes.cursor')
                    : provider === 'codex'
                      ? t('messageTypes.codex')
                      : provider === 'opencode'
                        ? t('messageTypes.opencode', { defaultValue: 'OpenCode' })
                        : provider === 'antigravity'
                          ? t('messageTypes.antigravity', { defaultValue: 'Antigravity' })
                          : t('messageTypes.claude'))}
              </div>
            </div>
          )}

          <div className="w-full">
            {item.kind === 'tool' && item.toolName === 'Workflow' ? (
              <div id={`tool-result-${item.toolId}`} className="scroll-mt-4">
                <WorkflowPanel
                  toolInput={item.toolInput}
                  toolResult={item.toolResult}
                  workflow={item.workflow}
                  taskStatus={item.taskStatus}
                  onFileOpen={onFileOpen}
                  createDiff={createDiff}
                  selectedProject={selectedProject}
                />
              </div>
            ) : isSubagentToolItem(item) ? (
              <div id={`tool-result-${item.toolId}`} className="scroll-mt-4">
                <SubagentPanel
                  toolInput={item.toolInput}
                  toolResult={item.toolResult}
                  subagent={item.subagent}
                  taskStatus={item.taskStatus}
                  activity={item.subagentActivity}
                  onFileOpen={onFileOpen}
                  createDiff={createDiff}
                  selectedProject={selectedProject}
                />
              </div>
            ) : item.kind === 'tool' ? (
              <>
                {item.displayText && (
                  <div className="flex flex-col">
                    <Markdown className="prose prose-sm max-w-none font-serif dark:prose-invert">
                      {item.displayText}
                    </Markdown>
                  </div>
                )}

                {item.toolInput !== undefined && (
                  <div id={item.toolName === 'Bash' ? `tool-result-${item.toolId}` : undefined} className="scroll-mt-4">
                    <ToolRenderer
                      toolName={item.toolName || 'UnknownTool'}
                      toolInput={item.toolInput}
                      toolResult={item.toolResult}
                      toolId={item.toolId}
                      mode="input"
                      onFileOpen={onFileOpen}
                      createDiff={createDiff}
                      selectedProject={selectedProject}
                      showRawParameters={showRawParameters}
                      rawToolInput={serializedRawToolInput}
                      toolStatus={item.toolStatus}
                    />
                  </div>
                )}

                {item.toolResult && item.toolName !== 'Bash' && !shouldHideToolResult(item.toolName || 'UnknownTool', item.toolResult) && (
                  item.toolResult.isError ? (
                    <div id={`tool-result-${item.toolId}`} className="scroll-mt-4">
                      <ToolErrorDisplay
                        label={t('messageTypes.error')}
                        content={String(item.toolResult.content || '')}
                      />
                    </div>
                  ) : (
                    <div id={`tool-result-${item.toolId}`} className="scroll-mt-4">
                      <ToolRenderer
                        toolName={item.toolName || 'UnknownTool'}
                        toolInput={item.toolInput}
                        toolResult={item.toolResult}
                        toolId={item.toolId}
                        mode="result"
                        onFileOpen={onFileOpen}
                        createDiff={createDiff}
                        selectedProject={selectedProject}
                      />
                    </div>
                  )
                )}
              </>
            ) : item.kind === 'thinking' ? (
              <Reasoning defaultOpen={isExporting}>
                <ReasoningTrigger />
                <ReasoningContent>
                  <Markdown className="prose prose-sm prose-gray max-w-none font-serif dark:prose-invert">
                    {item.content}
                  </Markdown>
                  {!isExporting && (
                    <div className="mt-3 flex items-center text-[11px]">
                      <MessageCopyControl content={String(item.content || '')} messageType="assistant" />
                    </div>
                  )}
                </ReasoningContent>
              </Reasoning>
            ) : (
              <div dir="auto" className="text-sm text-foreground/80">
                {(() => {
                  const content = formattedContent;
                  const trimmed = content.trim();
                  if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && (trimmed.endsWith('}') || trimmed.endsWith(']'))) {
                    try {
                      const formatted = JSON.stringify(JSON.parse(trimmed), null, 2);
                      return (
                        <div className="my-2">
                          <div className="mb-2 flex items-center gap-2 text-sm text-muted-foreground">
                            <span className="font-medium">{t('json.response')}</span>
                          </div>
                          <div className="overflow-hidden rounded-lg border border-border bg-muted">
                            <pre className="overflow-x-auto p-4">
                              <code className="block whitespace-pre font-mono text-sm text-foreground">
                                {formatted}
                              </code>
                            </pre>
                          </div>
                        </div>
                      );
                    } catch {
                      // Not valid JSON; render as markdown/text below.
                    }
                  }

                  return item.kind === 'assistant' ? (
                    <StreamingMarkdown
                      content={content}
                      isStreaming={Boolean(item.isStreaming)}
                      className="prose prose-sm prose-gray max-w-none font-serif dark:prose-invert"
                    />
                  ) : (
                    <div className="whitespace-pre-wrap">{content}</div>
                  );
                })()}
              </div>
            )}

            {Array.isArray(item.memoryCitations) && item.memoryCitations.length > 0 && (
              <MemoryCitations citations={item.memoryCitations} />
            )}

            {(shouldShowAssistantCopyControl || !isGrouped) && (
              <div className="mt-1 flex w-full items-center gap-2 text-[11px] text-muted-foreground/70">
                {shouldShowAssistantCopyControl && (
                  <MessageCopyControl content={formattedContent} messageType="assistant" />
                )}
                {shouldShowAssistantCopyControl && (
                  <MessageSpeakControl content={formattedContent} />
                )}
                {shouldShowAssistantCopyControl && onForkFromItem && (
                  <MessageForkButton item={item} onFork={onForkFromItem} />
                )}
                <MessageModelLabel model={item.model} />
                {!isGrouped && <span>{formattedTime}</span>}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

export default MessageComponent;
