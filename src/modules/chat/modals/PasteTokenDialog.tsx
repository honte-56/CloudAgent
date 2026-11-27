import { KeyRound, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ClipboardEvent, FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { PromptInputButton } from '@/modules/chat/composer/PromptInput';
import { parseTokenEntries } from '@/modules/chat/utils/parseTokenEntries';
import { api, readApiJson } from '@/shared/api';
import type { ChatAttachment, ProjectSecretEntry } from '@/shared/types';
import { Button, Dialog, DialogContent, DialogTrigger, Input } from '@/shared/ui';

type PasteTokenDialogProps = {
  projectId?: string;
  disabled: boolean;
  onAttach: (descriptor: Required<ChatAttachment>) => void;
};

/** Used by ChatComposer to attach a project token without putting its value in the message draft. */
export function PasteTokenDialog({ projectId, disabled, onAttach }: PasteTokenDialogProps) {
  const { t } = useTranslation('chat');
  // Closing the dialog discards the input and abandons any pending attachment.
  const [open, setOpen] = useState(false);
  // Uncommitted keystrokes are parsed live while the user types in the password field.
  const [input, setInput] = useState('');
  // Keep pasted rows and manual edits local to this dialog until the user confirms.
  const [reviewed, setReviewed] = useState<ProjectSecretEntry[]>([]);
  // Keep duplicate submissions disabled and display failures inside the dialog.
  const [status, setStatus] = useState<'idle' | 'saving' | 'error'>('idle');
  const request = useRef<AbortController | null>(null);
  const attach = useRef(onAttach);
  attach.current = onAttach;
  useEffect(() => () => request.current?.abort(), []);

  const names = reviewed.map(entry => entry.name);
  const entries = [...reviewed, ...parseTokenEntries(input, names)];
  const seen = new Set<string>();
  const invalidNames = new Set<string>();
  for (const { name } of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || seen.has(name)) invalidNames.add(name);
    seen.add(name);
  }
  const invalidValues = entries.length > 100 || entries.some(entry => !entry.value.length);
  const canSubmit = entries.length > 0 && !invalidNames.size && !invalidValues && !disabled && status !== 'saving';

  function review(next: ProjectSecretEntry[]) {
    setReviewed(next);
    setInput('');
  }

  function paste(event: ClipboardEvent<HTMLInputElement>) {
    // Native password inputs discard newlines. Parse the clipboard before the browser flattens it.
    const pasted = event.clipboardData.getData('text/plain');
    if (!pasted) return;
    event.preventDefault();
    const { selectionStart, selectionEnd } = event.currentTarget;
    const text = input.slice(0, selectionStart ?? input.length) + pasted + input.slice(selectionEnd ?? input.length);
    review([...reviewed, ...parseTokenEntries(text, names)]);
  }

  function changeOpen(next: boolean) {
    if (!next) {
      request.current?.abort();
      request.current = null;
      review([]);
      setStatus('idle');
    }
    setOpen(next);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (!projectId || !canSubmit || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    review([]);
    setStatus('saving');
    try {
      const response = await api.createProjectSecret(projectId, entries, controller.signal);
      const descriptor = await readApiJson<Required<ChatAttachment>>(response);
      if (controller.signal.aborted) return;
      attach.current(descriptor);
      changeOpen(false);
    } catch {
      if (controller.signal.aborted) return;
      request.current = null;
      setStatus('error');
    }
  }

  const label = t('input.pasteToken');
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <PromptInputButton disabled={!projectId || disabled} tooltip={{ content: label }} aria-label={label} aria-haspopup="dialog">
          <KeyRound />
        </PromptInputButton>
      </DialogTrigger>
      <DialogContent className="w-[calc(100%-2rem)] max-h-[90dvh] max-w-md overflow-y-auto p-5" aria-label={label}>
        <form onSubmit={submit} className="space-y-4">
          <label className="block space-y-2">
            <span className="text-sm font-medium">{label}</span>
            <Input type="password" autoComplete="off" spellCheck={false} value={input} onPaste={paste}
              disabled={status === 'saving'} onChange={event => setInput(event.target.value)} />
          </label>
          {entries.length > 0 && (
            <ul className="max-h-[40dvh] space-y-2 overflow-y-auto">
              {entries.map((entry, index) => {
                const characters = Array.from(entry.value);
                const suffix = characters.length > 4 ? characters.slice(-4).join('') : '';
                return (
                  <li key={index} className="flex items-center gap-2">
                    <Input aria-label={t('input.tokenVariableName', { index: index + 1 })}
                      aria-invalid={invalidNames.has(entry.name)} autoComplete="off" spellCheck={false}
                      className="min-w-0 flex-1 font-mono text-xs" value={entry.name}
                      onChange={event => review(entries.map((row, i) => i === index ? { ...row, name: event.target.value } : row))} />
                    <span dir="auto" className="text-xs text-muted-foreground">
                      {t('input.tokenMask', { suffix, length: characters.length })}
                    </span>
                    <Button type="button" variant="ghost" size="icon" aria-label={t('common:buttons.delete')}
                      onClick={() => review(entries.filter((_, i) => i !== index))}><X /></Button>
                  </li>
                );
              })}
            </ul>
          )}
          {invalidNames.size > 0 && <p role="alert" className="text-sm text-destructive">{t('input.invalidTokenNames')}</p>}
          {invalidValues && <p role="alert" className="text-sm text-destructive">{t('input.tokenEntryLimits')}</p>}
          {status === 'error' && <p role="alert" className="text-sm text-destructive">{t('input.pasteTokenError')}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => changeOpen(false)}>{t('common:buttons.cancel')}</Button>
            <Button type="submit" size="sm" disabled={!canSubmit}>{t('common:buttons.confirm')}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
