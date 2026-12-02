import type { AnyRecord } from '@/shared/index.js';
import { readObjectRecord, readOptionalString } from '@/shared/index.js';

type CanonicalToolCall = {
  toolName: string;
  toolInput: AnyRecord;
};

type PlanStepInput = {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
};

const USER_REQUEST_PATTERN = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;
const METADATA_TAG_PATTERN = /\s*<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>\s*/g;
const SETTINGS_CHANGE_TAG_PATTERN = /\s*<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>\s*/g;

function normalizeTodoStatus(status: unknown): 'pending' | 'in_progress' | 'completed' {
  if (typeof status !== 'string') {
    return 'pending';
  }
  const normalized = status.trim().toLowerCase();
  if (normalized === 'done' || normalized === 'completed') {
    return 'completed';
  }
  if (normalized === 'in_progress' || normalized === 'inprogress' || normalized === 'running') {
    return 'in_progress';
  }
  return 'pending';
}

function readPathFromLocations(locations: unknown): string | undefined {
  if (!Array.isArray(locations)) {
    return undefined;
  }
  for (const location of locations) {
    const record = readObjectRecord(location);
    const candidate = readOptionalString(record?.path) ?? readOptionalString(record?.uri);
    if (candidate) {
      return candidate;
    }
  }
  return undefined;
}

function readDiffFromContent(content: unknown): { path?: string; oldText?: string; newText?: string } | null {
  if (!Array.isArray(content)) {
    return null;
  }
  for (const entry of content) {
    const record = readObjectRecord(entry);
    if (record?.type === 'diff') {
      return {
        path: readOptionalString(record.path),
        oldText: typeof record.oldText === 'string' ? record.oldText : undefined,
        newText: typeof record.newText === 'string' ? record.newText : undefined,
      };
    }
  }
  return null;
}

function safeParseJsonObject(value: unknown): AnyRecord | null {
  if (typeof value === 'string') {
    try {
      return readObjectRecord(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return readObjectRecord(value);
}

function safeParseJsonArray(value: unknown): unknown[] | null {
  if (Array.isArray(value)) {
    return value;
  }
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Unwraps string arguments serialized as JSON string literals inside
 * Antigravity `transcript.jsonl` `tool_calls[].args` (e.g. `"\"/path\""`).
 */
function readUnwrappedArgString(value: unknown): string | undefined {
  const raw = readOptionalString(value);
  if (!raw) {
    return undefined;
  }
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'string') {
        return parsed;
      }
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

function readUnwrappedTextArg(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') {
        return parsed;
      }
    } catch {
      // Preserve literal text when it is not valid JSON.
    }
  }
  return value;
}

/**
 * Strips Antigravity's synthetic prompt envelopes (`<USER_REQUEST>`,
 * `<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`) so stored transcripts
 * render only the user's actual message.
 *
 * Used by `antigravity-sessions.provider.ts` and `antigravity-session-synchronizer.provider.ts`.
 */
export function cleanAntigravityUserPrompt(rawContent: string): string {
  if (typeof rawContent !== 'string') {
    return '';
  }

  const requestMatch = USER_REQUEST_PATTERN.exec(rawContent);
  if (requestMatch) {
    return requestMatch[1].trim();
  }

  return rawContent
    .replace(METADATA_TAG_PATTERN, '\n')
    .replace(SETTINGS_CHANGE_TAG_PATTERN, '\n')
    .trim();
}

/**
 * Maps ACP `plan` notification entries or `update_steps` payloads onto
 * CloudAgent's `TodoWrite` `{ todos }` format.
 *
 * Used by `antigravity-runtime.provider.ts` and `normalizeAntigravityToolCall`.
 */
export function mapAntigravityPlanTodos(entries: unknown): PlanStepInput[] {
  const list = safeParseJsonArray(entries);
  if (!list) {
    return [];
  }

  const todos: PlanStepInput[] = [];
  for (const entry of list) {
    const record = readObjectRecord(entry);
    if (!record) {
      continue;
    }
    const content = readOptionalString(record.content)
      ?? readOptionalString(record.title)
      ?? readOptionalString(record.description);
    if (!content) {
      continue;
    }
    todos.push({
      content,
      status: normalizeTodoStatus(record.status),
    });
  }
  return todos;
}

/**
 * Formats ACP `tool_call` / `tool_call_update` content and `rawOutput` into a
 * readable string for CloudAgent's `toolResult.content`.
 *
 * Used by `antigravity-runtime.provider.ts` and `antigravity-sessions.provider.ts`.
 */
export function formatAntigravityToolOutput(rawOutput: unknown, content?: unknown): string {
  if (typeof rawOutput === 'string' && rawOutput.length > 0) {
    return rawOutput;
  }

  const outputRecord = readObjectRecord(rawOutput);
  if (outputRecord) {
    const text = readOptionalString(outputRecord.output)
      ?? readOptionalString(outputRecord.content)
      ?? readOptionalString(outputRecord.text)
      ?? readOptionalString(outputRecord.message);
    if (text) {
      return text;
    }
    try {
      return JSON.stringify(outputRecord, null, 2);
    } catch {
      return String(outputRecord);
    }
  }

  if (rawOutput !== undefined && rawOutput !== null) {
    return String(rawOutput);
  }

  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      const record = readObjectRecord(block);
      if (!record) {
        continue;
      }
      if (record.type === 'content') {
        const inner = readObjectRecord(record.content);
        if (typeof inner?.text === 'string' && inner.text) {
          parts.push(inner.text);
        }
      } else if (typeof record.text === 'string' && record.text) {
        parts.push(record.text);
      }
    }
    if (parts.length > 0) {
      return parts.join('\n');
    }
  }

  return '';
}

function extractAskQuestionAnswers(rawOutput: unknown, content: unknown): Record<string, string> | null {
  const candidate = safeParseJsonObject(rawOutput)
    ?? (() => {
      const formatted = formatAntigravityToolOutput(undefined, content);
      return formatted ? safeParseJsonObject(formatted) : null;
    })();
  if (!candidate) {
    return null;
  }

  const answers: Record<string, string> = {};
  const rawAnswers = candidate.answers;
  if (Array.isArray(rawAnswers)) {
    for (const item of rawAnswers) {
      const record = readObjectRecord(item);
      const question = readOptionalString(record?.question);
      if (!question) {
        continue;
      }
      const answerValue = record?.answer ?? record?.selected ?? record?.values;
      if (typeof answerValue === 'string' && answerValue.trim()) {
        answers[question] = answerValue.trim();
      } else if (Array.isArray(answerValue)) {
        const joined = answerValue.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).join(', ');
        if (joined) {
          answers[question] = joined;
        }
      }
    }
  } else if (rawAnswers && typeof rawAnswers === 'object') {
    for (const [question, value] of Object.entries(rawAnswers as AnyRecord)) {
      if (typeof value === 'string' && value.trim()) {
        answers[question] = value.trim();
      } else if (Array.isArray(value)) {
        const joined = value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).join(', ');
        if (joined) {
          answers[question] = joined;
        }
      }
    }
  }

  return Object.keys(answers).length > 0 ? answers : null;
}

/**
 * Normalizes Antigravity ACP and transcript tool calls onto CloudAgent's
 * canonical tool cards (`Read`, `Edit`, `Write`, `Bash`, `WebSearch`,
 * `TodoWrite`, `AskUserQuestion`, `Task`).
 *
 * Used by `antigravity-runtime.provider.ts` and `antigravity-sessions.provider.ts`.
 */
export function normalizeAntigravityToolCall(call: {
  name?: unknown;
  title?: unknown;
  kind?: unknown;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  locations?: unknown;
}): CanonicalToolCall {
  const rawName = readOptionalString(call.name)?.trim() || '';
  const lowerName = rawName.toLowerCase();
  const kind = readOptionalString(call.kind)?.trim().toLowerCase() || '';
  const title = readOptionalString(call.title)?.trim() || '';
  const input = safeParseJsonObject(call.rawInput) ?? {};
  const locationPath = readPathFromLocations(call.locations);
  const diffBlock = readDiffFromContent(call.content);

  if (lowerName === 'read_file' || (kind === 'read' && !lowerName)) {
    const filePath = readUnwrappedArgString(input.Path)
      ?? readUnwrappedArgString(input.file_path)
      ?? readUnwrappedArgString(input.path)
      ?? locationPath
      ?? '';
    const startLine = typeof input.StartLine === 'number'
      ? input.StartLine
      : typeof input.StartLine === 'string' && /^\d+$/.test(input.StartLine)
        ? Number.parseInt(input.StartLine, 10)
        : undefined;
    const endLine = typeof input.EndLine === 'number'
      ? input.EndLine
      : typeof input.EndLine === 'string' && /^\d+$/.test(input.EndLine)
        ? Number.parseInt(input.EndLine, 10)
        : undefined;
    return {
      toolName: 'Read',
      toolInput: {
        file_path: filePath,
        ...(startLine !== undefined ? { offset: startLine } : {}),
        ...(endLine !== undefined && startLine !== undefined
          ? { limit: Math.max(1, endLine - startLine + 1) }
          : {}),
      },
    };
  }

  if (lowerName === 'write_file') {
    const filePath = readUnwrappedArgString(input.Path)
      ?? readUnwrappedArgString(input.file_path)
      ?? readUnwrappedArgString(input.path)
      ?? locationPath
      ?? '';
    return {
      toolName: 'Write',
      toolInput: {
        file_path: filePath,
        content: readUnwrappedTextArg(input.Content)
          ?? readUnwrappedTextArg(input.content)
          ?? '',
      },
    };
  }

  if (lowerName === 'edit_file' || kind === 'edit' || diffBlock) {
    const filePath = readUnwrappedArgString(input.Path)
      ?? readUnwrappedArgString(input.file_path)
      ?? readUnwrappedArgString(input.path)
      ?? diffBlock?.path
      ?? locationPath
      ?? '';
    return {
      toolName: 'Edit',
      toolInput: {
        file_path: filePath,
        old_string: readUnwrappedTextArg(input.Target)
          ?? readUnwrappedTextArg(input.old_string)
          ?? diffBlock?.oldText
          ?? '',
        new_string: readUnwrappedTextArg(input.Replacement)
          ?? readUnwrappedTextArg(input.new_string)
          ?? diffBlock?.newText
          ?? '',
      },
    };
  }

  if (lowerName === 'run_command' || kind === 'execute') {
    const command = readUnwrappedArgString(input.CommandLine)
      ?? readUnwrappedArgString(input.command)
      ?? readUnwrappedArgString(input.cmd)
      ?? title
      ?? '';
    const description = readUnwrappedArgString(input.toolSummary)
      ?? readUnwrappedArgString(input.description)
      ?? (title && title !== command ? title : undefined);
    return {
      toolName: 'Bash',
      toolInput: {
        command,
        ...(description ? { description } : {}),
      },
    };
  }

  if (lowerName === 'search_web' || kind === 'fetch') {
    return {
      toolName: 'WebSearch',
      toolInput: {
        query: readUnwrappedArgString(input.query) ?? readUnwrappedArgString(input.url) ?? title ?? '',
      },
    };
  }

  if (lowerName === 'update_steps') {
    const todos = mapAntigravityPlanTodos(input.steps ?? input.todos);
    return {
      toolName: 'TodoWrite',
      toolInput: { todos },
    };
  }

  if (lowerName === 'ask_question') {
    const rawQuestions = safeParseJsonArray(input.questions) ?? [];
    const questions = rawQuestions.map((entry) => {
      const record = readObjectRecord(entry);
      if (!record) {
        return entry;
      }
      return {
        question: readOptionalString(record.question) ?? '',
        header: readOptionalString(record.header),
        options: Array.isArray(record.options)
          ? record.options.map((opt) => typeof opt === 'string' ? { label: opt } : opt)
          : [],
        multiSelect: record.is_multi_select === true || record.multiSelect === true,
      };
    });
    const parsedAnswers = extractAskQuestionAnswers(call.rawOutput, call.content);
    const inputAnswers = safeParseJsonObject(input.answers);
    const answers = parsedAnswers ?? (inputAnswers ? (inputAnswers as Record<string, string>) : null);
    return {
      toolName: 'AskUserQuestion',
      toolInput: {
        questions,
        ...(answers && Object.keys(answers).length > 0 ? { answers } : {}),
      },
    };
  }

  if (lowerName === 'invoke_subagent') {
    return {
      toolName: 'Task',
      toolInput: {
        description: readUnwrappedArgString(input.Role) ?? readUnwrappedArgString(input.description) ?? title ?? 'Subagent',
        prompt: readUnwrappedTextArg(input.Prompt) ?? readUnwrappedTextArg(input.prompt) ?? '',
        subagent_type: readUnwrappedArgString(input.TypeName) ?? readUnwrappedArgString(input.subagent_type) ?? 'agent',
      },
    };
  }

  return {
    toolName: rawName || title || 'Tool',
    toolInput: Object.keys(input).length > 0
      ? input
      : title
        ? { title, ...(locationPath ? { path: locationPath } : {}) }
        : {},
  };
}
