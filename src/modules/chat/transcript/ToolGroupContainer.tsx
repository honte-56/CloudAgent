import { memo, useMemo, useState } from 'react';
import { Brain, ChevronRight, Layers } from 'lucide-react';

import type {
  ChatMessage,
  ClaudePermissionSuggestion,
  DiffLine,
  DiffStats,
  LLMProvider,
  PermissionGrantResult,
  Project,
  ToolGroupItem,
} from '@/shared/types';
import { formatToolDisplayName, getToolConfig } from '@/modules/chat/tools';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import { DiffStatsBadge } from '@/modules/chat/tools/DiffStatsBadge';
import { parseToolPayload, summarizeDiff } from '@/modules/chat/utils/messageTransforms';

/** Maximum distinct tool labels spelled out in a mixed group's title before `+N`. */
const MAX_MIXED_TOOL_LABELS = 3;

type ToolGroupContainerProps = {
  group: ToolGroupItem;
  prevMessage: ChatMessage | null;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  getMessageKey: (message: ChatMessage) => string;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  onGrantToolPermission?: (suggestion: ClaudePermissionSuggestion) => PermissionGrantResult | null | undefined;
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject?: Project | null;
  provider: LLMProvider | string;
};

/**
 * Totals the lines added and removed across every file-diff call in a collapsed
 * group (including mixed `Edit · Write` runs), so the header keeps showing the
 * net `+N -M` scale of a batch of edits without opening each file.
 */
function useGroupDiffStats(
  fallbackToolName: string,
  messages: ChatMessage[],
  createDiff: (oldStr: string, newStr: string) => DiffLine[],
): DiffStats | null {
  return useMemo(() => {
    let added = 0;
    let removed = 0;
    let counted = 0;

    for (const message of messages) {
      if (!message.isToolUse) {
        continue;
      }
      const config = getToolConfig(message.toolName || fallbackToolName).input;
      if (config.contentType !== 'diff' || !config.getContentProps) {
        continue;
      }
      const contentProps = config.getContentProps(parseToolPayload(message.toolInput) ?? {});
      if (typeof contentProps?.oldContent !== 'string' || typeof contentProps?.newContent !== 'string') {
        continue;
      }

      const stats = summarizeDiff(createDiff(contentProps.oldContent, contentProps.newContent));
      added += stats.added;
      removed += stats.removed;
      counted += 1;
    }

    return counted > 0 ? { added, removed } : null;
  }, [createDiff, fallbackToolName, messages]);
}

function getToolGroupIcon(icon: string | undefined, toolLabel: string): string {
  if (icon === 'terminal') {
    return '$';
  }

  return icon || toolLabel.slice(0, 1).toUpperCase();
}

function buildGroupLabel(toolNames: string[]): string {
  const uniqueLabels: string[] = [];
  const seen = new Set<string>();

  for (const name of toolNames) {
    const resolved = getToolConfig(name).input.label || formatToolDisplayName(name);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      uniqueLabels.push(resolved);
    }
  }

  if (uniqueLabels.length <= MAX_MIXED_TOOL_LABELS) {
    return uniqueLabels.join(' · ');
  }

  const head = uniqueLabels.slice(0, MAX_MIXED_TOOL_LABELS).join(' · ');
  return `${head} · +${uniqueLabels.length - MAX_MIXED_TOOL_LABELS}`;
}

/**
 * Used by ChatMessagesPane and TranscriptExportDocument to collapse a run of
 * consecutive exploration/command tool calls (and any interleaved reasoning)
 * into a single expandable row in the transcript.
 */
function ToolGroupContainer({
  group,
  prevMessage,
  createDiff,
  getMessageKey,
  onFileOpen,
  onShowSettings,
  onGrantToolPermission,
  showRawParameters,
  showThinking,
  selectedProject,
  provider,
}: ToolGroupContainerProps) {
  const isExporting = useIsExportingTranscript();
  // Controls whether the user has opened this collapsed tool run; exports force
  // children visible because static documents cannot be expanded interactively.
  const [isExpanded, setIsExpanded] = useState(false);
  const showChildren = isExpanded || isExporting;

  const distinctToolNames = group.toolNames && group.toolNames.length > 0
    ? group.toolNames
    : [group.toolName];
  const isMixed = distinctToolNames.length > 1;
  const config = getToolConfig(group.toolName).input;
  const label = isMixed
    ? buildGroupLabel(distinctToolNames)
    : config.label || formatToolDisplayName(group.toolName);
  const iconClass = isMixed
    ? 'text-muted-foreground'
    : config.colorScheme?.icon || 'text-muted-foreground';
  const singleIcon = getToolGroupIcon(config.icon, label);

  const toolCount = group.toolCount
    ?? (group.messages.filter((message) => message.isToolUse).length || group.messages.length);
  const thinkingCount = group.thinkingCount ?? 0;
  const isRunning = group.messages.some((message) => message.isToolUse && message.toolStatus === 'in_progress');
  const preview = group.preview;
  const groupDiffStats = useGroupDiffStats(group.toolName, group.messages, createDiff);

  // Keys only have to be unique among this group's own rows, so repeats of the
  // same key are disambiguated here by occurrence.
  const messageKeys = useMemo(() => {
    const occurrences = new Map<string, number>();
    return group.messages.map((message) => {
      const key = getMessageKey(message);
      const seen = occurrences.get(key) ?? 0;
      occurrences.set(key, seen + 1);
      return seen === 0 ? key : `${key}__${seen}`;
    });
  }, [group.messages, getMessageKey]);

  return (
    <div className="chat-message tool px-3 sm:px-0" data-message-timestamp={group.timestamp || undefined}>
      <button
        type="button"
        // A tonal block rather than a striped row: the tool's colour lives on its
        // icon tile, so a run of grouped calls reads as one quiet object.
        className="press-soft squircle group flex w-full items-center gap-2 rounded-2xl bg-muted/70 px-3 py-2 text-left hover:bg-muted"
        onClick={() => setIsExpanded((current) => !current)}
        aria-expanded={isExpanded}
      >
        <ChevronRight
          className={`h-3.5 w-3.5 flex-shrink-0 text-muted-foreground transition-transform ${isExpanded ? 'rotate-90' : ''}`}
          aria-hidden
        />
        <span className={`${iconClass} flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-lg bg-card text-xs font-medium`}>
          {isMixed ? <Layers className="h-3.5 w-3.5" aria-hidden /> : singleIcon}
        </span>
        <span className="min-w-0 flex-shrink-0 text-xs font-medium text-foreground">{label}</span>
        <span className="flex-shrink-0 rounded-full bg-card px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
          x{toolCount}
        </span>
        {thinkingCount > 0 && (
          <span className="flex flex-shrink-0 items-center gap-1 rounded-full bg-card px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
            <Brain className="h-3 w-3" aria-hidden />
            {thinkingCount > 1 ? `x${thinkingCount}` : null}
          </span>
        )}
        {preview && (
          <>
            <span className="text-[10px] text-muted-foreground/40">/</span>
            <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{preview}</span>
          </>
        )}
        {(isRunning || groupDiffStats) && (
          <span className="ml-auto flex flex-shrink-0 items-center gap-2 pl-2">
            {groupDiffStats && <DiffStatsBadge stats={groupDiffStats} />}
            {isRunning && (
              <span
                aria-hidden
                className="h-2.5 w-2.5 flex-shrink-0 animate-spin rounded-full border-[1.5px] border-muted-foreground/30 border-t-foreground/70"
              />
            )}
          </span>
        )}
      </button>

      {showChildren && (
        <div className="mt-2 space-y-2 border-l border-border/60 pl-3 sm:space-y-3">
          {group.messages.map((message, index) => (
            <MessageComponent
              key={messageKeys[index]}
              message={message}
              prevMessage={index > 0 ? group.messages[index - 1] : prevMessage}
              createDiff={createDiff}
              onFileOpen={onFileOpen}
              onShowSettings={onShowSettings}
              onGrantToolPermission={onGrantToolPermission}
              showRawParameters={showRawParameters}
              showThinking={showThinking}
              selectedProject={selectedProject}
              provider={provider}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Memoized for the transcript re-renders that are not message changes — the
 * pane re-renders when isProcessing or the activity indicator flips, and on
 * every 100ms stream tick, and the group is unchanged then.
 *
 * Bailing out depends on two identities the pane keeps stable on its side:
 * `group`, which groupConsecutiveTools reuses while the run's rows are
 * unchanged, and `getMessageKey`, a module-level function. Adding a prop
 * rebuilt per render here would cost every group on screen a render per tick.
 */
export default memo(ToolGroupContainer);
