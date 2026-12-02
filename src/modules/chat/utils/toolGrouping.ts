import type { ChatMessage, ToolGroupItem } from '@/shared/types';
import { getToolConfig } from '@/modules/chat/tools/configs/toolConfigs';
import { readBackgroundTaskId, readBackgroundTaskStatus } from '@/modules/chat/utils/backgroundTasks';

export const TOOL_GROUP_THRESHOLD = 2;

/** How many of a group's tool inputs the collapsed summary line spells out. */
const PREVIEWED_TOOL_COUNT = 2;

/**
 * File-modification tools fold into their own contiguous edit groups (with
 * combined `+N -M` diff totals) rather than merging into surrounding
 * exploration/command runs, so code changes stay visually distinct from reads.
 */
const FILE_DIFF_TOOLS = new Set([
  'Edit',
  'Write',
  'ApplyPatch',
  'MultiEdit',
  'NotebookEdit',
]);

type ToolGroupKind = 'explore' | 'edit';

/**
 * Interactive prompts, implementation plans, and running checklists own their
 * own user-facing cards (`defaultOpen: true`) and must never be buried inside a
 * collapsed exploration/command run.
 */
const STANDALONE_SURFACE_TOOLS = new Set([
  'AskUserQuestion',
  'request_user_input',
  'McpElicitation',
  'ExitPlanMode',
  'exit_plan_mode',
  'TodoWrite',
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'TaskGet',
]);

export type MessageListItem = ChatMessage | ToolGroupItem;

type ToolCallMessage = ChatMessage & { toolName: string };

type CachedToolGroup = {
  /** The exact run the group was built from; reused only while every row keeps its identity. */
  run: ChatMessage[];
  /** Visibility of interleaved reasoning changes both membership and badges, so it is part of the key. */
  showThinking: boolean;
  group: ToolGroupItem;
};

// Chat rows keep their identity across a stream tick (useChatMessages' own
// projection cache), but grouping re-runs on every tick over a fresh array.
// Without this cache each collapsed run gets a brand-new group object, so
// `memo(ToolGroupContainer)` cannot bail and every group on screen re-renders
// ~10 times a second while only the streaming row actually changed. Keyed
// weakly on the run's first row so entries disappear with the rows themselves.
const toolGroupCache = new WeakMap<ChatMessage, CachedToolGroup>();

function isSameRun(cachedRun: ChatMessage[], run: ChatMessage[]): boolean {
  return cachedRun.length === run.length
    && cachedRun.every((message, index) => message === run[index]);
}

function collectDistinctToolNames(toolMessages: ToolCallMessage[]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const message of toolMessages) {
    if (!seen.has(message.toolName)) {
      seen.add(message.toolName);
      names.push(message.toolName);
    }
  }
  return names;
}

/** The group object for a run, reused unchanged while the run's rows are unchanged. */
function getToolGroup(
  run: ChatMessage[],
  toolMessages: ToolCallMessage[],
  showThinking: boolean,
): ToolGroupItem {
  const first = run[0];
  const cached = toolGroupCache.get(first);
  if (cached && cached.showThinking === showThinking && isSameRun(cached.run, run)) {
    return cached.group;
  }

  const toolNames = collectDistinctToolNames(toolMessages);
  const group: ToolGroupItem = {
    _isGroup: true,
    toolName: toolMessages[0].toolName,
    toolNames,
    toolCount: toolMessages.length,
    thinkingCount: run.length - toolMessages.length,
    messages: run,
    timestamp: first.timestamp,
    preview: buildGroupPreview(toolMessages),
  };
  toolGroupCache.set(first, { run, showThinking, group });
  return group;
}

export function isToolGroupItem(item: MessageListItem): item is ToolGroupItem {
  return '_isGroup' in item && (item as ToolGroupItem)._isGroup === true;
}

/**
 * True when a shell command's structured result carries real file modifications
 * (`BashEditDiff`), which should stay visible alongside ordinary `Edit` rows.
 */
function hasBashFileEdits(toolUseResult: unknown): boolean {
  if (!toolUseResult || typeof toolUseResult !== 'object' || Array.isArray(toolUseResult)) {
    return false;
  }
  const diff = (toolUseResult as { bashEditDiff?: unknown }).bashEditDiff;
  if (!diff || typeof diff !== 'object' || Array.isArray(diff)) {
    return false;
  }
  const record = diff as {
    skipped?: unknown;
    files?: unknown;
    moreFiles?: unknown;
  };
  if (record.skipped === true) {
    return false;
  }
  const fileCount = Array.isArray(record.files) ? record.files.length : 0;
  const moreFiles = typeof record.moreFiles === 'number' && record.moreFiles > 0 ? record.moreFiles : 0;
  return fileCount > 0 || moreFiles > 0;
}

/**
 * Classifies a tool call into the `'edit'` bucket (file writes/edits/patches)
 * or `'explore'` bucket (reads, searches, foreground shell commands), or `null`
 * for standalone cards (subagents, workflows, background tasks, Bash file-diff
 * summaries, interactive prompts, plans, and checklists).
 */
function getToolGroupKind(message: ChatMessage): ToolGroupKind | null {
  if (!message.isToolUse || !message.toolName || message.isSubagentContainer || message.toolName === 'Workflow') {
    return null;
  }

  if (STANDALONE_SURFACE_TOOLS.has(message.toolName)) {
    return null;
  }

  // A backgrounded command has a live anchor in BackgroundTasksStrip that must
  // stay mounted on screen so clicking its chip can scroll straight to it.
  if (readBackgroundTaskStatus(message) !== undefined || readBackgroundTaskId(message) !== undefined) {
    return null;
  }

  if (message.toolName === 'Bash' && hasBashFileEdits(message.toolResult?.toolUseResult)) {
    return null;
  }

  const inputConfig = getToolConfig(message.toolName).input;
  if (
    inputConfig.type === 'plan'
    || inputConfig.contentType === 'question-answer'
    || inputConfig.contentType === 'todo-list'
  ) {
    return null;
  }

  if (FILE_DIFF_TOOLS.has(message.toolName) || inputConfig.contentType === 'diff') {
    return 'edit';
  }

  return 'explore';
}

// Messages that render nothing (e.g. reasoning hidden when showThinking is off)
// shouldn't split an otherwise-continuous run of tools — providers interleave
// reasoning between consecutive tool calls.
function rendersNothing(message: ChatMessage, showThinking: boolean): boolean {
  return Boolean(message.isThinking && !showThinking);
}

// When thinking is shown, reasoning steps that lead into a groupable tool call
// fold into the same expandable step group instead of slicing every tool turn
// into isolated one-off rows.
function isFoldableThinkingMessage(message: ChatMessage, showThinking: boolean): boolean {
  return Boolean(message.isThinking && showThinking);
}

function parseToolInput(toolInput: unknown): unknown {
  if (typeof toolInput !== 'string') {
    return toolInput;
  }

  try {
    return JSON.parse(toolInput);
  } catch {
    return toolInput;
  }
}

function getToolInputPreview(message: ChatMessage): string {
  const config = getToolConfig(message.toolName || 'UnknownTool').input;
  const parsedInput = parseToolInput(message.toolInput);
  const title = typeof config.title === 'function' ? config.title(parsedInput) : config.title;
  const value = config.getValue?.(parsedInput);

  return String(value || title || message.displayText || message.content || '').trim();
}

/**
 * Builds the collapsed group's summary line from its tool-call rows.
 *
 * Computed here rather than in the component so it happens once per grouping
 * pass instead of once per group render, and skipped entirely for runs the tool
 * group cache above can reuse.
 */
function buildGroupPreview(toolMessages: ToolCallMessage[]): string {
  const named = toolMessages
    .slice(0, PREVIEWED_TOOL_COUNT)
    .map(getToolInputPreview)
    .filter(Boolean);

  const previewText = named.join(', ');
  // Subtracted from the previews actually printed, not from the two slots the
  // line reserves, so that named + extraCount === toolMessages.length for every
  // input. A tool whose input yields no text — a Read with no file_path, an
  // input still arriving as partial JSON — is genuinely not named, so it
  // belongs in the remainder.
  const extraCount = toolMessages.length - named.length;

  if (!previewText) {
    return extraCount > 0 ? `+${extraCount} more` : '';
  }

  return extraCount > 0 ? `${previewText}, +${extraCount} more` : previewText;
}

/**
 * Used by ChatMessagesPane and TranscriptExportDocument to collapse contiguous
 * runs of exploration/command tool calls or consecutive file-modification tool
 * calls (plus any visible reasoning steps that lead into them) into single
 * expandable ToolGroupItem entries.
 */
export function groupConsecutiveTools(
  messages: ChatMessage[],
  showThinking: boolean = true,
): MessageListItem[] {
  const items: MessageListItem[] = [];
  let index = 0;

  while (index < messages.length) {
    const message = messages[index];

    if (getToolGroupKind(message) === null && !isFoldableThinkingMessage(message, showThinking)) {
      items.push(message);
      index += 1;
      continue;
    }

    const committedRun: ChatMessage[] = [];
    const pendingThinking: ChatMessage[] = [];
    const toolMessages: ToolCallMessage[] = [];
    let runKind: ToolGroupKind | null = null;
    let cursor = index;
    let committedNextIndex = index;

    while (cursor < messages.length) {
      const candidate = messages[cursor];

      // Skip invisible interleaved messages so they neither mount nor break the run.
      if (rendersNothing(candidate, showThinking)) {
        cursor += 1;
        continue;
      }

      // Buffer visible thinking until we see a same-bucket tool call it belongs
      // to; trailing thinking before prose, another bucket, or end-of-stream
      // stays outside so it attaches to whichever turn or group follows next.
      if (isFoldableThinkingMessage(candidate, showThinking)) {
        pendingThinking.push(candidate);
        cursor += 1;
        continue;
      }

      const candidateKind = getToolGroupKind(candidate);
      if (candidateKind !== null && (runKind === null || candidateKind === runKind)) {
        runKind = candidateKind;
        if (pendingThinking.length > 0) {
          committedRun.push(...pendingThinking);
          pendingThinking.length = 0;
        }
        committedRun.push(candidate);
        toolMessages.push(candidate as ToolCallMessage);
        cursor += 1;
        committedNextIndex = cursor;
        continue;
      }

      break;
    }

    if (toolMessages.length === 0) {
      items.push(message);
      index += 1;
      continue;
    }

    if (toolMessages.length >= TOOL_GROUP_THRESHOLD) {
      items.push(getToolGroup(committedRun, toolMessages, showThinking));
    } else {
      items.push(...committedRun);
    }

    index = committedNextIndex;
  }

  return items;
}
