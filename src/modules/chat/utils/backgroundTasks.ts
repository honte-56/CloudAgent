import type { TFunction } from 'i18next';

import type { BackgroundTaskStatus, BackgroundTaskSummary, TimelineItem, WorkflowAgentProgress } from '@/shared/types';

/**
 * Settles one background task's status from its two sources.
 *
 * The backend's word comes from the history load and settles the task for
 * good once it says anything but `running`: a notification it folded, or a
 * launch whose process is gone. Short of that the live stream is fresher — a
 * `task_notification` lands there before the next history refresh — and the
 * backend's `running` is only what stands when no live event has arrived.
 * Reading the live word first instead let a task the backend knew was
 * orphaned keep spinning on a stale `running` from a run that had ended.
 */
export function resolveBackgroundTaskStatus(
  serverStatus: BackgroundTaskStatus | undefined,
  liveStatus: BackgroundTaskStatus | undefined,
): BackgroundTaskStatus | undefined {
  if (serverStatus && serverStatus !== 'running') {
    return serverStatus;
  }
  return liveStatus ?? serverStatus;
}

/**
 * The status of the background task a transcript row launched, for rows that
 * launched one: a workflow (via `workflow`), an agent (via `subagent`) or any
 * call the live stream reported on (via `taskStatus`). Undefined for a row
 * that launched nothing.
 */
export function readBackgroundTaskStatus(item: TimelineItem): BackgroundTaskStatus | undefined {
  return resolveBackgroundTaskStatus(item.workflow?.status ?? item.subagent?.status, item.taskStatus?.status);
}

/**
 * The id a row's background task can be addressed by: what the live stream
 * named it, else what the launch acknowledgement reported — `taskId` for an
 * agent or workflow, the shell's `backgroundTaskId` for a backgrounded
 * command. Undefined when neither has named it.
 */
export function readBackgroundTaskId(item: TimelineItem): string | undefined {
  if (item.taskStatus?.taskId) {
    return item.taskStatus.taskId;
  }
  const acknowledgement = item.toolResult?.toolUseResult as { taskId?: unknown; backgroundTaskId?: unknown; agentId?: unknown } | undefined;
  const acknowledged = acknowledgement?.taskId ?? acknowledgement?.backgroundTaskId ?? acknowledgement?.agentId;
  return typeof acknowledged === 'string' && acknowledged ? acknowledged : undefined;
}

/** A tool call that launched a background task; its id is what the task's events are keyed by. */
type BackgroundLaunchRow = TimelineItem & { toolId: string };

/** The tool calls in a transcript whose background task is still running, in transcript order. */
export function listRunningBackgroundLaunches(items: TimelineItem[]): BackgroundLaunchRow[] {
  return items.filter(
    (item): item is BackgroundLaunchRow =>
      item.kind === 'tool' && Boolean(item.toolId) && readBackgroundTaskStatus(item) === 'running',
  );
}

/** The SDK's task type for what a tool launched, when no live event has said. */
const TASK_TYPE_BY_TOOL: Record<string, string> = { Workflow: 'local_workflow', Bash: 'local_bash' };

/**
 * The background tasks a transcript still has running, in the shape the
 * activity map holds them.
 */
export function collectRunningBackgroundTasks(items: TimelineItem[]): BackgroundTaskSummary[] {
  const tasks: BackgroundTaskSummary[] = [];
  for (const item of listRunningBackgroundLaunches(items)) {
    const taskId = readBackgroundTaskId(item);
    if (!taskId) {
      continue;
    }
    const live = item.taskStatus;
    const workflowName = live?.workflowName ?? item.workflow?.name;
    tasks.push({
      taskId,
      toolUseId: item.toolId,
      taskType: live?.taskType ?? TASK_TYPE_BY_TOOL[item.toolName ?? ''] ?? 'local_agent',
      description: live?.description ?? item.subagent?.description ?? '',
      ...(workflowName ? { workflowName } : {}),
      startedAt: new Date(item.timestamp).getTime(),
    });
  }
  return tasks;
}

/** `1m 5s`, the way the CLI prints a task's elapsed time. */
export function formatTaskDuration(durationMs: number): string {
  const seconds = Math.round(durationMs / 1_000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/**
 * The agent a running workflow is on: the running one it spawned last, by
 * the SDK's start time. Undefined between agents and before the first.
 */
export function findCurrentWorkflowAgent(agents: WorkflowAgentProgress[] | undefined): WorkflowAgentProgress | undefined {
  let current: WorkflowAgentProgress | undefined;
  for (const agent of agents ?? []) {
    if (agent.state === 'running' && (!current || (agent.startedAt ?? 0) >= (current.startedAt ?? 0))) {
      current = agent;
    }
  }
  return current;
}

/**
 * What to call a workflow agent: the label the script gave it, else the head
 * of its prompt, else its id — and for a queued slot with none of those, its
 * place in the run.
 */
export function describeWorkflowAgent(agent: Pick<WorkflowAgentProgress, 'index' | 'label' | 'agentId' | 'promptPreview'>): string {
  if (agent.label) {
    return agent.label;
  }
  const promptHead = agent.promptPreview?.split('\n', 1)[0]?.trim();
  if (promptHead) {
    return promptHead.length > 80 ? `${promptHead.slice(0, 79)}…` : promptHead;
  }
  return agent.agentId ?? `#${agent.index + 1}`;
}

/**
 * The tasks a session runs for itself. A workflow agent's own backgrounded
 * commands are listed too (so they can be stopped), but they are that agent's
 * business; the session's work is the workflow. Only when nothing but nested
 * tasks remain are they what is running.
 */
export function ownBackgroundTasks(allTasks: BackgroundTaskSummary[]): BackgroundTaskSummary[] {
  const own = allTasks.filter((task) => !task.nested);
  return own.length > 0 ? own : allTasks;
}

/** One background task by kind and name: "Workflow audit", "Agent Survey the repo", "Command npm test". */
export function describeBackgroundTask(task: BackgroundTaskSummary, t: TFunction): string {
  switch (task.taskType) {
    case 'local_workflow':
      return t('claudeStatus.backgroundTask.workflow', { name: task.workflowName ?? task.description, defaultValue: 'Workflow {{name}}' });
    case 'local_bash':
      return t('claudeStatus.backgroundTask.command', { description: task.description, defaultValue: 'Command {{description}}' });
    default:
      return t('claudeStatus.backgroundTask.agent', { description: task.description, defaultValue: 'Agent {{description}}' });
  }
}
