import { stripRuntimeInstructions } from '@/shared/utils';
import type { NormalizedMessage } from '@/shared/types';

/**
 * How long after a live user row its persisted copy may land. Long, because a
 * message typed while the CLI is busy is only written to the transcript when
 * the CLI gets to it, which for a long tool run can be well into the turn.
 * Matching stays one-to-one and closest-in-time, so a repeated short reply
 * inside the window still retires exactly one row per echo.
 */
const LIVE_USER_DEDUPE_WINDOW_MS = 30 * 60 * 1000;
const LIVE_USER_DEDUPE_CLOCK_SKEW_MS = 10_000;
const LIVE_ATTACHMENT_ONLY_DEDUPE_WINDOW_MS = 30_000;

type UserTurnFingerprint = {
  text: string;
  imageCount: number;
  fileCount: number;
};

function userTurnFingerprint(message: NormalizedMessage): UserTurnFingerprint | null {
  if (message.kind !== 'text' || message.role !== 'user') return null;

  const content = message.content || '';
  const text = (message.id.startsWith('local_') || message.runtimeContextStripped ? content : stripRuntimeInstructions(content)).trim();
  const imageCount = Array.isArray(message.images) ? message.images.length : 0;
  const fileCount = Array.isArray(message.files) ? message.files.length : 0;
  if (!text && imageCount === 0 && fileCount === 0) return null;

  return { text, imageCount, fileCount };
}

function userTurnFingerprintsMatch(
  local: UserTurnFingerprint,
  server: UserTurnFingerprint,
): boolean {
  return (
    local.text === server.text
    && local.imageCount === server.imageCount
    && local.fileCount === server.fileCount
  );
}

function readMessageTime(message: NormalizedMessage): number | null {
  const time = Date.parse(message.timestamp);
  return Number.isFinite(time) ? time : null;
}

function findServerEchoForLocalUser(
  localMessage: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  claimedServerIds: Set<string>,
): NormalizedMessage | null {
  const localFingerprint = userTurnFingerprint(localMessage);
  const localTime = readMessageTime(localMessage);
  if (!localFingerprint || localTime === null) {
    return null;
  }

  // The echo of an edited message may only be retired by a row that was not
  // in the transcript when the cut was made. Text and a time window are not
  // enough for it: a rewind that branches re-stamps every surviving turn to
  // the moment of the copy, so an earlier turn with the same words — "yes",
  // "continue", the typo being corrected — lands inside the window and would
  // retire the message the user just sent.
  const firstEligibleIndex = localMessage.replacesAfterRowCount ?? 0;

  const dedupeWindow = localFingerprint.text
    ? LIVE_USER_DEDUPE_WINDOW_MS
    : LIVE_ATTACHMENT_ONLY_DEDUPE_WINDOW_MS;
  let closestMatch: NormalizedMessage | null = null;
  let closestTimeDifference = Number.POSITIVE_INFINITY;

  for (let index = firstEligibleIndex; index < serverMessages.length; index++) {
    const serverMessage = serverMessages[index];
    if (claimedServerIds.has(serverMessage.id)) {
      continue;
    }

    const serverFingerprint = userTurnFingerprint(serverMessage);
    if (!serverFingerprint || !userTurnFingerprintsMatch(localFingerprint, serverFingerprint)) {
      continue;
    }

    const serverTime = readMessageTime(serverMessage);
    if (
      serverTime === null
      || serverTime < localTime - LIVE_USER_DEDUPE_CLOCK_SKEW_MS
      || serverTime - localTime > dedupeWindow
    ) {
      continue;
    }

    const timeDifference = Math.abs(serverTime - localTime);
    if (timeDifference < closestTimeDifference) {
      closestMatch = serverMessage;
      closestTimeDifference = timeDifference;
    }
  }

  return closestMatch;
}

/**
 * Matches live user rows to their persisted copies for the chat session store.
 * Retaining the correspondence lets the store anchor following replies to the
 * persisted prompt before it retires the live echo.
 *
 * Every user row that reaches the store live is an echo of something the
 * transcript will hold under its own row id: the composer's optimistic copy
 * (`local_…`), and the copy a provider sends back when it accepts a message
 * typed mid-run. Neither shares an id with the persisted row, so the match is
 * by text and attachment counts within a time window. Matches are one-to-one
 * so repeated sends cannot claim one row.
 */
export function matchPersistedUserEchoes(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): Map<NormalizedMessage, NormalizedMessage> {
  const claimedServerIds = new Set<string>();
  const matches = new Map<NormalizedMessage, NormalizedMessage>();

  for (const message of realtimeMessages) {
    if (message.kind !== 'text' || message.role !== 'user') {
      continue;
    }

    const serverEcho = findServerEchoForLocalUser(message, serverMessages, claimedServerIds);
    if (!serverEcho) {
      continue;
    }

    claimedServerIds.add(serverEcho.id);
    matches.set(message, serverEcho);
  }
  return matches;
}

const PERSISTED_ANTIGRAVITY_KEY_PATTERN = /^antigravity:.*:step:\d+:/;

function isPersistedAntigravityRow(row: NormalizedMessage): boolean {
  return row.provider === 'antigravity' && PERSISTED_ANTIGRAVITY_KEY_PATTERN.test(row.messageKey || row.id);
}

function isEphemeralAntigravityRow(row: NormalizedMessage): boolean {
  return row.provider === 'antigravity' && row.role !== 'user' && !isPersistedAntigravityRow(row);
}

function antigravityToolSignature(row: NormalizedMessage): string | null {
  if (row.kind !== 'tool_use' || !row.toolName) {
    return null;
  }
  const input = (row.toolInput && typeof row.toolInput === 'object' ? row.toolInput : {}) as Record<string, unknown>;
  switch (row.toolName) {
    case 'Read':
      return `Read:${String(input.file_path ?? '')}:${String(input.offset ?? '')}:${String(input.limit ?? '')}`;
    case 'Write':
      return `Write:${String(input.file_path ?? '')}:${String(input.content ?? '')}`;
    case 'Edit':
      return `Edit:${String(input.file_path ?? '')}:${String(input.old_string ?? '')}:${String(input.new_string ?? '')}`;
    case 'Bash':
      return `Bash:${String(input.command ?? '')}`;
    case 'WebSearch':
      return `WebSearch:${String(input.query ?? '')}`;
    case 'TodoWrite':
      return `TodoWrite:${JSON.stringify(input.todos ?? [])}`;
    case 'AskUserQuestion':
      return `AskUserQuestion:${JSON.stringify(input.questions ?? [])}`;
    case 'Task':
      return `Task:${String(input.subagent_type ?? '')}:${String(input.description ?? '')}`;
    default:
      return `${row.toolName}:${JSON.stringify(input)}`;
  }
}

function antigravityRowsWithinWindow(live: NormalizedMessage, server: NormalizedMessage): boolean {
  const liveTime = readMessageTime(live);
  const serverTime = readMessageTime(server);
  if (liveTime === null || serverTime === null) {
    return true;
  }
  return Math.abs(serverTime - liveTime) <= LIVE_USER_DEDUPE_WINDOW_MS;
}

/**
 * Used by `useSessionStore` to retire ephemeral Antigravity ACP rows (`thinking`,
 * `tool_use`, `tool_result`, and assistant `text`/`stream_delta`) once their
 * persisted `transcript_full.jsonl` `step_index` counterparts arrive, preventing
 * turns from rendering twice while preserving newer unpersisted live turns.
 */
export function matchPersistedAntigravityRows(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): Map<NormalizedMessage, NormalizedMessage> {
  const matches = new Map<NormalizedMessage, NormalizedMessage>();
  const claimedServerIndices = new Set<number>();
  const matchedToolCallByLiveToolId = new Map<string, NormalizedMessage>();

  const findClosestServerMatch = (
    live: NormalizedMessage,
    predicate: (server: NormalizedMessage) => boolean,
  ): NormalizedMessage | null => {
    const liveTime = readMessageTime(live);
    let bestIndex = -1;
    let bestDiff = Number.POSITIVE_INFINITY;

    for (let index = 0; index < serverMessages.length; index += 1) {
      if (claimedServerIndices.has(index)) {
        continue;
      }
      const candidate = serverMessages[index];
      if (!isPersistedAntigravityRow(candidate) || !antigravityRowsWithinWindow(live, candidate) || !predicate(candidate)) {
        continue;
      }
      if (liveTime === null) {
        bestIndex = index;
        break;
      }
      const candidateTime = readMessageTime(candidate);
      const diff = candidateTime === null ? 0 : Math.abs(candidateTime - liveTime);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIndex = index;
      }
    }

    if (bestIndex < 0) {
      return null;
    }
    claimedServerIndices.add(bestIndex);
    return serverMessages[bestIndex];
  };

  for (const live of realtimeMessages) {
    if (!isEphemeralAntigravityRow(live)) {
      continue;
    }

    if (live.kind === 'thinking') {
      const liveText = (live.content || '').trim();
      if (!liveText) {
        continue;
      }
      const matched = findClosestServerMatch(live, (server) => {
        if (server.kind !== 'thinking') {
          return false;
        }
        const serverText = (server.content || '').trim();
        return serverText === liveText || serverText.startsWith(liveText);
      });
      if (matched) {
        matches.set(live, matched);
      }
      continue;
    }

    if (live.kind === 'stream_delta' || (live.kind === 'text' && live.role === 'assistant')) {
      const liveText = (live.content || '').trim();
      if (!liveText) {
        continue;
      }
      const matched = findClosestServerMatch(live, (server) => {
        if (server.kind !== 'text' || server.role !== 'assistant') {
          return false;
        }
        const serverText = (server.content || '').trim();
        return (
          serverText === liveText
          || (live.kind === 'stream_delta' && (serverText.startsWith(liveText) || liveText.startsWith(serverText)))
        );
      });
      if (matched) {
        matches.set(live, matched);
      }
      continue;
    }

    if (live.kind === 'tool_use') {
      const signature = antigravityToolSignature(live);
      if (!signature) {
        continue;
      }
      const matched = findClosestServerMatch(live, (server) => (
        server.kind === 'tool_use' && antigravityToolSignature(server) === signature
      ));
      if (matched) {
        matches.set(live, matched);
        if (live.toolId) {
          matchedToolCallByLiveToolId.set(live.toolId, matched);
        }
      }
    }
  }

  // `prepareTranscriptMessages` collapses unchanged checklists onto the first
  // snapshot and back-to-back updates onto the latest snapshot, so retire the
  // superseded live counterparts onto whichever persisted checklist survived.
  let activeTodoMatch: { signature: string; persisted: NormalizedMessage } | null = null;
  for (const live of realtimeMessages) {
    if (live.role === 'user') {
      activeTodoMatch = null;
      continue;
    }
    if (!isEphemeralAntigravityRow(live) || live.kind !== 'tool_use' || live.toolName !== 'TodoWrite') {
      continue;
    }
    const signature = antigravityToolSignature(live);
    if (!signature) {
      continue;
    }
    const existingMatch = matches.get(live);
    if (existingMatch) {
      activeTodoMatch = { signature, persisted: existingMatch };
      continue;
    }
    if (activeTodoMatch && activeTodoMatch.signature === signature) {
      matches.set(live, activeTodoMatch.persisted);
      if (live.toolId) {
        matchedToolCallByLiveToolId.set(live.toolId, activeTodoMatch.persisted);
      }
    }
  }

  let trailingMatchedTodo: NormalizedMessage | null = null;
  for (let index = realtimeMessages.length - 1; index >= 0; index -= 1) {
    const live = realtimeMessages[index];
    if (live.kind === 'tool_result') {
      continue;
    }
    if (!isEphemeralAntigravityRow(live) || live.kind !== 'tool_use' || live.toolName !== 'TodoWrite') {
      trailingMatchedTodo = null;
      continue;
    }
    const existingMatch = matches.get(live);
    if (existingMatch) {
      trailingMatchedTodo = existingMatch;
      continue;
    }
    if (trailingMatchedTodo) {
      matches.set(live, trailingMatchedTodo);
      if (live.toolId) {
        matchedToolCallByLiveToolId.set(live.toolId, trailingMatchedTodo);
      }
    }
  }

  for (const live of realtimeMessages) {
    if (!isEphemeralAntigravityRow(live) || live.kind !== 'tool_result' || !live.toolId) {
      continue;
    }
    const matchedCall = matchedToolCallByLiveToolId.get(live.toolId);
    if (!matchedCall) {
      continue;
    }
    const resultIndex = serverMessages.findIndex((candidate, index) => (
      !claimedServerIndices.has(index)
      && candidate.kind === 'tool_result'
      && candidate.toolId === matchedCall.toolId
    ));
    if (resultIndex >= 0) {
      claimedServerIndices.add(resultIndex);
      matches.set(live, serverMessages[resultIndex]);
    } else {
      matches.set(live, matchedCall);
    }
  }

  return matches;
}
