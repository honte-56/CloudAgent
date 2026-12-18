import assert from 'node:assert/strict';

import React from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it, test } from 'vitest';

import '@/modules/i18n';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { formatAnsweringModelLabel } from '@/modules/chat/utils/modelLabel';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { TimelineItem } from '@/shared/types';

// The model ids that actually appear on assistant rows in real Claude Code
// transcripts, taken from a ~86k-row sample of this machine's `~/.claude`.
describe('the label a reported model is shortened to', () => {
  it('names the family for a dated or undated id', () => {
    expect(formatAnsweringModelLabel('claude-opus-5')).toBe('Opus');
    expect(formatAnsweringModelLabel('claude-sonnet-5')).toBe('Sonnet');
    expect(formatAnsweringModelLabel('claude-haiku-4-5-20251001')).toBe('Haiku');
    expect(formatAnsweringModelLabel('claude-fable-5-1')).toBe('Fable');
    expect(formatAnsweringModelLabel('opus')).toBe('Opus');
  });

  it('keeps a 1M-context id distinct from the base model if one is ever reported', () => {
    expect(formatAnsweringModelLabel('claude-opus-5[1m]')).toBe('Opus 1M');
    expect(formatAnsweringModelLabel('claude-opus-5')).toBe('Opus');
  });

  it('shows an unrecognized id verbatim rather than dropping it', () => {
    expect(formatAnsweringModelLabel('grok-4.6')).toBe('grok-4.6');
  });

  it('has nothing to show when the provider reported no model', () => {
    expect(formatAnsweringModelLabel(undefined)).toBeNull();
    expect(formatAnsweringModelLabel('   ')).toBeNull();
  });
});

const renderMessage = (item: Partial<TimelineItem> & Pick<TimelineItem, 'kind' | 'timestamp'>) =>
  render(
    <UiPreferencesProvider>
      <MessageComponent item={{ id: 'item-1', position: 1, ...item }} prevItem={null} createDiff={() => []} provider="claude" />
    </UiPreferencesProvider>,
  );

describe('the model label in the message footer', () => {
  it('names the model that answered, beside the copy control', () => {
    const { container } = renderMessage({
      kind: 'assistant',
      content: 'Here is the plan.',
      timestamp: '2026-08-19T12:00:00.000Z',
      model: 'claude-opus-5',
    });

    const label = container.querySelector('[title="Answered by claude-opus-5"]');
    assert.ok(label, 'the footer must carry the model the provider reported');
    assert.equal(label?.textContent, 'Opus');
  });

  it('shows nothing for a reply the provider reported no model for', () => {
    const { container } = renderMessage({
      kind: 'assistant',
      content: 'Claude usage limit reached.',
      timestamp: '2026-08-19T12:00:00.000Z',
    });

    assert.equal(container.querySelector('[title^="Answered by"]'), null);
  });

  it('leaves the user turn unlabelled', () => {
    const { container } = renderMessage({
      kind: 'user',
      content: 'Plan the refactor.',
      timestamp: '2026-08-19T12:00:00.000Z',
    });

    assert.equal(container.querySelector('[title^="Answered by"]'), null);
  });
});
