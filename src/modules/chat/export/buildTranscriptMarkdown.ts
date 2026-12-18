import type { DiffLine, LLMProvider, TimelineItem } from '@/shared/types';
import { getToolConfig } from '@/modules/chat/tools';
import { parseToolPayload, summarizeDiff } from '@/modules/chat/utils/messageTransforms';

type BuildTranscriptMarkdownInput = {
  items: TimelineItem[];
  sessionTitle: string;
  provider: LLMProvider | string;
  exportedAt: Date;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
};

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
};

function fence(content: string): string {
  const longestRun = [...content.matchAll(/`{3,}/g)].reduce(
    (longest, match) => Math.max(longest, match[0].length),
    2,
  );
  return '`'.repeat(longestRun + 1);
}

function codeBlock(content: string, language = ''): string {
  const marker = fence(content);
  return `${marker}${language}\n${content}\n${marker}`;
}

function readString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  return JSON.stringify(value, null, 2);
}

function renderToolCall(
  item: TimelineItem,
  createDiff: (oldStr: string, newStr: string) => DiffLine[],
): string {
  const toolName = item.toolName || 'Tool';
  const input = parseToolPayload(item.toolInput);
  const config = getToolConfig(toolName).input;
  const lines: string[] = [];

  const contentProps = config.getContentProps?.(input ?? {}) as Record<string, unknown> | undefined;
  const filePath = typeof contentProps?.filePath === 'string' ? contentProps.filePath : undefined;

  lines.push(`**\`${toolName}\`**${filePath ? ` — \`${filePath}\`` : ''}`);

  if (
    config.contentType === 'diff'
    && typeof contentProps?.oldContent === 'string'
    && typeof contentProps?.newContent === 'string'
  ) {
    const diffLines = createDiff(contentProps.oldContent, contentProps.newContent);
    const stats = summarizeDiff(diffLines);
    lines.push('', `\`+${stats.added} -${stats.removed}\``);
    lines.push('', codeBlock(
      diffLines.map((line) => `${line.type === 'added' ? '+' : '-'}${line.content}`).join('\n'),
      'diff',
    ));
  } else {
    const rendered = readString(input);
    if (rendered.trim()) {
      lines.push('', codeBlock(rendered, rendered.trimStart().startsWith('{') ? 'json' : ''));
    }
  }

  const result = readString(item.toolResult?.content);
  if (result.trim()) {
    lines.push('', item.toolResult?.isError ? '_Failed:_' : '_Result:_', '', codeBlock(result));
  }

  return lines.join('\n');
}

/** Renders a projected timeline as plain Markdown with tool calls, diffs, and thinking blocks intact. */
export function buildTranscriptMarkdown(input: BuildTranscriptMarkdownInput): string {
  const providerLabel = PROVIDER_LABELS[String(input.provider)] ?? 'Assistant';
  const sections: string[] = [
    `# ${input.sessionTitle}`,
    '',
    `_${input.items.length} items · exported ${input.exportedAt.toLocaleString()}_`,
    '',
    '---',
  ];

  for (const item of input.items) {
    sections.push('');

    if (item.kind === 'tool') {
      sections.push(renderToolCall(item, input.createDiff));
      continue;
    }

    if (item.kind === 'user') {
      sections.push('### You');
      sections.push('', readString(item.content));
      if (item.images?.length) {
        sections.push('', `_${item.images.length} image attachment(s)_`);
      }
      if (item.files?.length) {
        sections.push('', `_Attached: ${item.files.map((file) => file.name).join(', ')}_`);
      }
      continue;
    }

    if (item.kind === 'thinking') {
      sections.push(`<details>\n<summary>Thinking</summary>\n\n${readString(item.content)}\n\n</details>`);
      continue;
    }

    if (item.kind === 'compact') {
      sections.push(`_${item.content || 'Compacted'}_`);
      if (item.compactSummary) {
        sections.push('', `<details>\n<summary>Compaction summary</summary>\n\n${item.compactSummary}\n\n</details>`);
      }
      continue;
    }

    if (item.kind === 'error') {
      sections.push(`> **Error:** ${readString(item.content)}`);
      continue;
    }

    sections.push(`### ${providerLabel}${item.model ? ` (${item.model})` : ''}`);
    sections.push('', readString(item.content));
  }

  return `${sections.join('\n')}\n`;
}
