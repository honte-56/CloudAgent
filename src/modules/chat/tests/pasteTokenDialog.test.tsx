import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { PasteTokenDialog } from '@/modules/chat/modals/PasteTokenDialog';
import { i18n } from '@/modules/i18n';

test('reviews a multiline paste without revealing short secrets and submits only the edited rows', async () => {
  await i18n.changeLanguage('en');
  const descriptor = { path: '/project/.secrets/token.env', name: 'ENV: RENAMED', mimeType: 'text/plain', size: 19 };
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(descriptor));
  const attached = vi.fn();
  render(<PasteTokenDialog projectId="project" disabled={false} onAttach={attached} />);
  const open = () => fireEvent.click(screen.getByRole('button', { name: 'Paste tokens' }));
  open();
  const field = screen.getByLabelText('Paste tokens', { selector: 'input' }) as HTMLInputElement;
  expect(field.type).toBe('password');
  fireEvent.paste(field, { clipboardData: { getData: () => 'KEY=example1234\nOTHER: xy' } });
  expect(screen.getByText('••••1234 (11 characters)')).toBeTruthy();
  expect(screen.getByText('•••• (2 characters)')).toBeTruthy();
  expect(screen.getByRole('dialog').textContent).not.toMatch(/example1234|xy/);

  const name = screen.getByLabelText('Variable name 1');
  const confirm = screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement;
  for (const invalid of ['', '9BAD', 'OTHER']) {
    fireEvent.change(name, { target: { value: invalid } });
    expect(confirm.disabled).toBe(true);
    expect(screen.getByRole('alert')).toBeTruthy();
  }
  fireEvent.change(name, { target: { value: 'RENAMED' } });
  fireEvent.click(within(screen.getAllByRole('listitem')[1]).getByRole('button', { name: 'Delete' }));
  expect(confirm.disabled).toBe(false);
  fireEvent.click(confirm);
  expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  await vi.waitFor(() => expect(attached).toHaveBeenCalledWith(descriptor));
  expect(request).toHaveBeenCalledWith('/api/projects/project/secrets', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ entries: [{ name: 'RENAMED', value: 'example1234' }] }),
    signal: expect.any(AbortSignal),
  }));

  open();
  fireEvent.change(screen.getByLabelText('Paste tokens', { selector: 'input' }), { target: { value: 'typed' } });
  expect(screen.getByDisplayValue('TOKEN')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  open();
  expect(screen.queryAllByRole('listitem')).toHaveLength(0);
});
