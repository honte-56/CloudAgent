import type { TimelineItem, TimelineRow, TimelineToolGroupRow } from '@/shared/types';
import { getToolConfig } from '@/modules/chat/tools/configs/toolConfigs';
import { readBackgroundTaskId, readBackgroundTaskStatus } from '@/modules/chat/utils/backgroundTasks';

export const TOOL_GROUP_THRESHOLD = 2;

const PREVIEWED_TOOL_COUNT = 2;

const FILE_DIFF_TOOLS = new Set([
  'Edit',
  'Write',
  'ApplyPatch',
  'MultiEdit',
  'NotebookEdit',
]);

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

type ToolGroupKind = 'explore' | 'edit';

type CachedToolGroup = {
  run: TimelineItem[];
  showThinking: boolean;
  group: TimelineToolGroupRow;
};

// Reuse identical collapsed group objects across streaming ticks so memoized
// ToolGroupContainer rows bail when only the active streaming tail changes.
const toolGroupCache = new WeakMap<TimelineItem, CachedToolGroup>();

function isSameRun(cachedRun: TimelineItem[], run: TimelineItem[]): boolean {
  return cachedRun.length === run.length
    && cachedRun.every((item, index) => item === run[index]);
}

function hasBashFileEdits(toolUseResult: unknown): boolean {
  if (!toolUseResult || typeof toolUseResult !== 'object' || Array.isArray(toolUseResult)) {
    return false;
  }
  const diff = (toolUseResult as { bashEditDiff?: unknown }).bashEditDiff;
  if (!diff || typeof diff !== 'object' || Array.isArray(diff)) {
    return false;
  }
  const record = diff as { skipped?: unknown; files?: unknown; moreFiles?: unknown };
  if (record.skipped === true) return false;
  const fileCount = Array.isArray(record.files) ? record.files.length : 0;
  const moreFiles = typeof record.moreFiles === 'number' && record.moreFiles > 0 ? record.moreFiles : 0;
  return fileCount > 0 || moreFiles > 0;
}

/** Returns true when a tool item represents a live or settled subagent launch. */
export function isSubagentToolItem(item: TimelineItem): boolean {
  if (item.kind !== 'tool') return false;
  return Boolean(
    item.subagent
    || (item.subagentActivity && item.subagentActivity.length > 0)
    || item.toolName === 'Agent'
    || item.toolName === 'Task',
  );
}

function getToolGroupKind(item: TimelineItem): ToolGroupKind | null {
  if (item.kind !== 'tool' || !item.toolName || isSubagentToolItem(item) || item.toolName === 'Workflow') {
    return null;
  }
  if (STANDALONE_SURFACE_TOOLS.has(item.toolName)) {
    return null;
  }
  if (readBackgroundTaskStatus(item) !== undefined || readBackgroundTaskId(item) !== undefined) {
    return null;
  }
  if (item.toolName === 'Bash' && hasBashFileEdits(item.toolResult?.toolUseResult)) {
    return null;
  }
  return FILE_DIFF_TOOLS.has(item.toolName) ? 'edit' : 'explore';
}

function summarizeToolCall(item: TimelineItem): string {
  const toolName = item.toolName || 'Tool';
  const config = getToolConfig(toolName).input;
  const raw = item.toolInput;
  let parsed: Record<string, unknown> | null = null;
  if (typeof raw === 'string') {
    try {
      const value = JSON.parse(raw);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    parsed = raw as Record<string, unknown>;
  }

  if (parsed && config.getValue) {
    const value = config.getValue(parsed);
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return config.label || toolName;
}

function buildGroupPreview(toolItems: TimelineItem[]): string {
  const previews: string[] = [];
  for (const item of toolItems) {
    const label = summarizeToolCall(item);
    if (label && !previews.includes(label)) {
      previews.push(label);
      if (previews.length >= PREVIEWED_TOOL_COUNT) break;
    }
  }
  return previews.join(' · ');
}

function collectDistinctToolNames(toolItems: TimelineItem[]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const item of toolItems) {
    const name = item.toolName || 'Tool';
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

function getToolGroup(
  run: TimelineItem[],
  toolItems: TimelineItem[],
  showThinking: boolean,
): TimelineToolGroupRow {
  const first = run[0];
  const cached = toolGroupCache.get(first);
  if (cached && cached.showThinking === showThinking && isSameRun(cached.run, run)) {
    return cached.group;
  }

  const toolNames = collectDistinctToolNames(toolItems);
  const group: TimelineToolGroupRow = {
    kind: 'tool_group',
    id: `group:${first.id}`,
    toolName: toolItems[0].toolName || 'Tool',
    toolNames,
    toolCount: toolItems.length,
    thinkingCount: run.length - toolItems.length,
    items: run,
    timestamp: first.timestamp,
    preview: buildGroupPreview(toolItems),
  };
  toolGroupCache.set(first, { run, showThinking, group });
  return group;
}

/** Type guard distinguishing a collapsed tool group row from a single `TimelineItem`. */
export function isTimelineToolGroupRow(row: TimelineRow): row is TimelineToolGroupRow {
  return row.kind === 'tool_group';
}

/**
 * Pure single-pass derivation from projected `TimelineItem[]` into virtualized
 * `TimelineRow[]`, collapsing contiguous exploration or edit tool calls (and
 * any interleaved thinking items) into expandable groups.
 */
export function deriveTimelineRows(
  items: TimelineItem[],
  showThinking: boolean,
): TimelineRow[] {
  const rows: TimelineRow[] = [];
  let index = 0;

  while (index < items.length) {
    const current = items[index];
    if (current.kind === 'thinking' && !showThinking) {
      index += 1;
      continue;
    }

    const groupKind = getToolGroupKind(current);
    if (!groupKind) {
      rows.push(current);
      index += 1;
      continue;
    }

    const run: TimelineItem[] = [current];
    const toolItems: TimelineItem[] = [current];
    let cursor = index + 1;

    while (cursor < items.length) {
      const candidate = items[cursor];
      if (candidate.kind === 'thinking') {
        if (showThinking) {
          run.push(candidate);
        }
        cursor += 1;
        continue;
      }

      if (getToolGroupKind(candidate) === groupKind) {
        run.push(candidate);
        toolItems.push(candidate);
        cursor += 1;
        continue;
      }

      break;
    }

    // Trim trailing thinking rows that were not followed by another tool of the same group.
    while (run.length > 0 && run[run.length - 1].kind === 'thinking') {
      run.pop();
      cursor -= 1;
    }

    if (toolItems.length >= TOOL_GROUP_THRESHOLD) {
      rows.push(getToolGroup(run, toolItems, showThinking));
    } else {
      rows.push(...run);
    }

    index = cursor;
  }

  return rows;
}
