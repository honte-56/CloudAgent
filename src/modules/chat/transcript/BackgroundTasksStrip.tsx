import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { X } from 'lucide-react';

import type { BackgroundTaskSummary, TimelineItem } from '@/shared/types';
import {
  describeWorkflowAgent,
  findCurrentWorkflowAgent,
  listRunningBackgroundLaunches,
  ownBackgroundTasks,
  readBackgroundTaskId,
  readBackgroundTaskStatus,
} from '@/modules/chat/utils/backgroundTasks';
import { parseToolPayload } from '@/modules/chat/utils/messageTransforms';
import { parseWorkflowMeta } from '@/modules/chat/utils/workflowScriptMeta';

type BackgroundTasksStripProps = {
  /** Loaded timeline items of the session. */
  items: TimelineItem[];
  /** Running tasks reported by the activity map for launches outside the loaded window. */
  tasks?: BackgroundTaskSummary[];
  /** The session the tasks belong to, which `chat.stop-task` names; null before one exists. */
  sessionId: string | null;
  /** The chat websocket's send, for stopping a task. */
  sendMessage: (message: unknown) => void;
  /** Scrolls the virtualized timeline directly to this launch item. */
  onReveal: (item: TimelineItem) => void;
  /** Loads older timeline pages for a task whose launch item is not loaded yet. */
  onLoadAll: () => void;
  /** Opens this launch in the read-only progress sidebar without leaving the parent conversation. */
  onOpenTask?: (toolUseId: string, title: string) => void;
};

/** The one-line description the launch was given, as the card reads it. */
function readLaunchDescription(item: TimelineItem): string {
  if (item.workflow?.description) {
    return item.workflow.description;
  }
  const input = parseToolPayload(item.toolInput);
  const { description, script } = input && typeof input === 'object'
    ? (input as { description?: unknown; script?: unknown })
    : { description: undefined, script: undefined };
  if (typeof description === 'string' && description) {
    return description;
  }
  return typeof script === 'string' ? parseWorkflowMeta(script).description ?? '' : '';
}

/** What one running task's chip says: its kind, its name, and how far it has got. */
function describeTask(item: TimelineItem, t: TFunction) {
  const live = item.taskStatus;
  const name = item.toolName === 'Workflow'
    ? item.workflow?.name || live?.workflowName || ''
    : item.subagent?.description || live?.description || '';
  const kind = item.toolName === 'Workflow'
    ? t('workflow.title', 'Workflow')
    : item.toolName === 'Bash'
      ? t('workflow.backgroundCommand', 'Command')
      : t('workflow.backgroundAgent', 'Agent');

  let agentsProgress = '';
  if (live?.agents?.length) {
    const finished = live.agents.filter((agent) => agent.state === 'done' || agent.state === 'failed').length;
    const current = findCurrentWorkflowAgent(live.agents);
    agentsProgress = t('workflow.agentsProgress', { finished, count: live.agents.length, defaultValue_one: '{{finished}}/{{count}} agent', defaultValue_other: '{{finished}}/{{count}} agents' });
    if (current) {
      agentsProgress += ` · ${describeWorkflowAgent(current)}`;
    }
  }
  const description = readLaunchDescription(item);
  const summary = live?.summary && live.summary !== description && live.summary !== name ? live.summary : '';
  const progress = agentsProgress
    || summary
    || (live?.usage ? `${live.usage.toolUses} ${live.usage.toolUses === 1 ? 'tool' : 'tools'}` : '')
    || (item.workflow && item.workflow.agentCounts.total > 0
      ? `${item.workflow.agentCounts.completed + item.workflow.agentCounts.failed}/${item.workflow.agentCounts.total}`
      : '');

  return { kind, name, progress };
}

/**
 * Used by MessagesTimeline to show one chip per running background task
 * (workflow, agent, or backgrounded command) above the timeline.
 */
export const BackgroundTasksStrip = memo(({ items, tasks, sessionId, sendMessage, onReveal, onLoadAll, onOpenTask }: BackgroundTasksStripProps) => {
  const { t } = useTranslation();
  const running = listRunningBackgroundLaunches(items);
  const settledToolIds = new Set(
    items.filter((item) => readBackgroundTaskStatus(item) !== undefined).map((item) => item.toolId),
  );
  const fromMap = ownBackgroundTasks(tasks ?? []).filter((task) => !settledToolIds.has(task.toolUseId));

  if (running.length === 0 && fromMap.length === 0) {
    return null;
  }

  return (
    <div
      role="status"
      aria-label={t('workflow.backgroundTasks', 'Background tasks')}
      className="flex max-w-full flex-wrap items-center gap-1.5 rounded-md border border-border/60 bg-background/95 px-2 py-1 text-[11px] text-muted-foreground shadow-sm backdrop-blur"
    >
      {running.map((message) => {
        const { kind, name, progress } = describeTask(message, t);
        const taskId = readBackgroundTaskId(message);
        const title = [kind, name, progress].filter(Boolean).join(' · ');
        return (
          <span key={message.toolId} className="flex min-w-0 max-w-full items-center">
            <button
              type="button"
              onClick={() => onOpenTask ? onOpenTask(message.toolId!, title) : onReveal(message)}
              title={title}
              className="flex min-w-0 max-w-xs items-center gap-1.5 rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
            >
              <span className="h-1.5 w-1.5 flex-shrink-0 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400" />
              <span className="flex-shrink-0 font-medium text-foreground">{kind}</span>
              {name && <span className="min-w-0 truncate">{name}</span>}
              {progress && <span className="min-w-0 truncate text-muted-foreground/70">· {progress}</span>}
            </button>
            {sessionId && taskId && (
              <button
                type="button"
                onClick={() => sendMessage({ type: 'chat.stop-task', sessionId, taskId })}
                aria-label={t('workflow.stopTask', 'Stop')}
                title={t('workflow.stopTask', 'Stop')}
                className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground/60 hover:bg-muted hover:text-destructive"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </span>
        );
      })}
      {fromMap.map((task) => {
        const kind = task.taskType === 'local_workflow'
          ? t('workflow.title', 'Workflow')
          : task.taskType === 'local_bash'
            ? t('workflow.backgroundCommand', 'Command')
            : t('workflow.backgroundAgent', 'Agent');
        const name = task.workflowName ?? task.description;
        const label = (
          <>
            <span className="h-1.5 w-1.5 flex-shrink-0 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400" />
            <span className="flex-shrink-0 font-medium text-foreground">{kind}</span>
            {name && <span className="min-w-0 truncate">{name}</span>}
          </>
        );
        return (
          <span key={task.taskId} className="flex min-w-0 max-w-full items-center">
            {task.nested ? (
              // Launched by one of the session's agents: its row is in that
              // agent's transcript, so no page of this one will ever hold it.
              <span
                title={`${[kind, name].filter(Boolean).join(' · ')} · ${t('workflow.taskOfAgent', 'Launched by one of this session\'s agents')}`}
                className="flex min-w-0 max-w-xs items-center gap-1.5 rounded px-1.5 py-0.5"
              >
                {label}
              </span>
            ) : (
              <button
                type="button"
                onClick={() => onOpenTask ? onOpenTask(task.toolUseId || task.taskId, [kind, name].filter(Boolean).join(' · ')) : onLoadAll()}
                title={`${[kind, name].filter(Boolean).join(' · ')} · ${t('workflow.taskRowNotLoaded', 'Launched earlier in this conversation; click to load it')}`}
                className="flex min-w-0 max-w-xs items-center gap-1.5 rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
              >
                {label}
              </button>
            )}
            {sessionId && (
              <button
                type="button"
                onClick={() => sendMessage({ type: 'chat.stop-task', sessionId, taskId: task.taskId })}
                aria-label={t('workflow.stopTask', 'Stop')}
                title={t('workflow.stopTask', 'Stop')}
                className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground/60 hover:bg-muted hover:text-destructive"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </span>
        );
      })}
    </div>
  );
});
BackgroundTasksStrip.displayName = 'BackgroundTasksStrip';
