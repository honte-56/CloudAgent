import type { SearchTarget, TimelineItem } from '@/shared/types';

const MIN_SNIPPET_LENGTH = 10;
const MAX_SNIPPET_LENGTH = 80;

function getSearchableText(item: TimelineItem): string {
  const parts = [item.displayText, item.content];
  if (typeof item.toolInput === 'string') {
    parts.push(item.toolInput);
  } else if (item.toolInput && typeof item.toolInput === 'object') {
    try {
      parts.push(JSON.stringify(item.toolInput));
    } catch {
      // Ignore unserializable tool inputs.
    }
  }
  const toolResultContent = item.toolResult?.content;
  if (typeof toolResultContent === 'string') {
    parts.push(toolResultContent);
  }
  return parts.filter(Boolean).join('\n').toLowerCase();
}

function normalizeSearchSnippet(snippet: string): string {
  return snippet
    .replace(/^\.{3}/, '')
    .replace(/\.{3}$/, '')
    .trim()
    .slice(0, MAX_SNIPPET_LENGTH)
    .toLowerCase()
    .trim();
}

/**
 * Locates the index of the best-matching `TimelineItem` for a sidebar search
 * hit, preferring snippet match and falling back to nearest timestamp.
 */
export function findSearchTargetIndex(
  items: TimelineItem[],
  target: SearchTarget,
): number {
  if (target.snippet) {
    const phrase = normalizeSearchSnippet(target.snippet);
    if (phrase.length >= MIN_SNIPPET_LENGTH) {
      const matchIndex = items.findIndex((item) => getSearchableText(item).includes(phrase));
      if (matchIndex >= 0) {
        return matchIndex;
      }
    }
  }

  if (target.timestamp) {
    const targetTime = new Date(target.timestamp).getTime();
    if (Number.isFinite(targetTime)) {
      let closestIndex = -1;
      let closestDistance = Infinity;
      for (const [index, item] of items.entries()) {
        const itemTime = new Date(item.timestamp).getTime();
        if (!Number.isFinite(itemTime)) continue;
        const distance = Math.abs(itemTime - targetTime);
        if (distance < closestDistance) {
          closestDistance = distance;
          closestIndex = index;
        }
      }
      return closestIndex;
    }
  }

  return -1;
}
