import { memo, useMemo, useState } from 'react';
import { Brain, ChevronRight, Layers } from 'lucide-react';

import type {
  DiffLine,
  DiffStats,
  LLMProvider,
  Project,
  TimelineItem,
  TimelineToolGroupRow,
} from '@/shared/types';
import { formatToolDisplayName, getToolConfig } from '@/modules/chat/tools';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import { DiffStatsBadge } from '@/modules/chat/tools/DiffStatsBadge';
import { parseToolPayload, summarizeDiff } from '@/modules/chat/utils/messageTransforms';

const MAX_MIXED_TOOL_LABELS = 3;

type ToolGroupContainerProps = {
  group: TimelineToolGroupRow;
  prevItem: TimelineItem | null;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject?: Project | null;
  provider: LLMProvider | string;
};

function useGroupDiffStats(
  fallbackToolName: string,
  items: TimelineItem[],
  createDiff: (oldStr: string, newStr: string) => DiffLine[],
): DiffStats | null {
  return useMemo(() => {
    let added = 0;
    let removed = 0;
    let counted = 0;

    for (const item of items) {
      if (item.kind !== 'tool') continue;
      const config = getToolConfig(item.toolName || fallbackToolName).input;
      if (config.contentType !== 'diff' || !config.getContentProps) continue;
      const contentProps = config.getContentProps(parseToolPayload(item.toolInput) ?? {});
      if (typeof contentProps?.oldContent !== 'string' || typeof contentProps?.newContent !== 'string') {
        continue;
      }
      const stats = summarizeDiff(createDiff(contentProps.oldContent, contentProps.newContent));
      added += stats.added;
      removed += stats.removed;
      counted += 1;
    }

    return counted > 0 ? { added, removed } : null;
  }, [createDiff, fallbackToolName, items]);
}

function getToolGroupIcon(icon: string | undefined, toolLabel: string): string {
  if (icon === 'terminal') return '$';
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
  return `${uniqueLabels.slice(0, MAX_MIXED_TOOL_LABELS).join(' · ')} · +${uniqueLabels.length - MAX_MIXED_TOOL_LABELS}`;
}

/**
 * Used by MessagesTimeline and TranscriptExportDocument to collapse a run of
 * contiguous exploration or edit tool items into one expandable row.
 */
function ToolGroupContainer({
  group,
  prevItem,
  createDiff,
  onFileOpen,
  showRawParameters,
  showThinking,
  selectedProject,
  provider,
}: ToolGroupContainerProps) {
  const isExporting = useIsExportingTranscript();
  // Controls whether the user has expanded this collapsed tool group; exports always expand.
  const [isExpanded, setIsExpanded] = useState(false);
  const showChildren = isExpanded || isExporting;

  const distinctToolNames = group.toolNames.length > 0 ? group.toolNames : [group.toolName];
  const isMixed = distinctToolNames.length > 1;
  const config = getToolConfig(group.toolName).input;
  const label = isMixed
    ? buildGroupLabel(distinctToolNames)
    : config.label || formatToolDisplayName(group.toolName);
  const iconClass = isMixed
    ? 'text-muted-foreground'
    : config.colorScheme?.icon || 'text-muted-foreground';
  const singleIcon = getToolGroupIcon(config.icon, label);

  const isRunning = group.items.some((item) => (
    item.kind === 'tool'
    && (
      item.toolStatus === 'in_progress'
      || item.toolStatus === 'running'
      || (!item.toolStatus && !item.toolResult)
    )
  ));
  const groupDiffStats = useGroupDiffStats(group.toolName, group.items, createDiff);

  return (
    <div className="chat-message tool px-3 sm:px-0" data-message-timestamp={group.timestamp || undefined}>
      <button
        type="button"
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
          x{group.toolCount}
        </span>
        {group.thinkingCount > 0 && (
          <span className="flex flex-shrink-0 items-center gap-1 rounded-full bg-card px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
            <Brain className="h-3 w-3" aria-hidden />
            {group.thinkingCount > 1 ? `x${group.thinkingCount}` : null}
          </span>
        )}
        {group.preview && (
          <>
            <span className="text-[10px] text-muted-foreground/40">/</span>
            <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{group.preview}</span>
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
          {group.items.map((item, index) => (
            <MessageComponent
              key={item.id}
              item={item}
              prevItem={index > 0 ? group.items[index - 1] : prevItem}
              createDiff={createDiff}
              onFileOpen={onFileOpen}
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

export default memo(ToolGroupContainer);
