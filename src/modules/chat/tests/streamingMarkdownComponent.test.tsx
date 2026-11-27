import { render } from '@testing-library/react';
import { expect, test } from 'vitest';

import { Markdown } from '@/modules/chat/transcript/Markdown';
import StreamingMarkdown from '@/modules/chat/transcript/StreamingMarkdown';

// These block boundaries can change the meaning of the message. Compare the
// app's renderers while the reply streams and once it settles.
test.each([
  ['loose list', 'Plan:\n\n- alpha\n\n- beta\n\nEnd.'],
  ['indented code', 'Intro.\n\n    line one\n\n    line two\n\nEnd.'],
  ['link reference', 'See [it][ref].\n\n[ref]: https://example.test\n\nEnd.'],
])('a streamed %s renders like the completed message', (_label, content) => {
  const whole = render(<Markdown>{content}</Markdown>);
  const streamed = render(<StreamingMarkdown content={content} isStreaming />);
  const markup = (container: HTMLElement) => container.innerHTML.replace(/>\s+</g, '><');

  expect(markup(streamed.container)).toBe(markup(whole.container));
  streamed.rerender(<StreamingMarkdown content={content} isStreaming={false} />);
  expect(markup(streamed.container)).toBe(markup(whole.container));
});
