import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useGlobalInstructions } from '@/modules/settings/hooks/useGlobalInstructions';
import type { GlobalInstructionsProvider } from '@/shared/types';
import { Button } from '@/shared/ui';

/** Used by settings' AgentCategoryContentSection to edit an agent's global instruction file. */
export default function InstructionsContent({ provider }: { provider: GlobalInstructionsProvider }) {
  const { t } = useTranslation('settings');
  const { status, path, exists, content, setContent, hasUnsavedChanges, saveState, save, reload, overwrite } = useGlobalInstructions(provider);
  const saving = saveState === 'saving';
  const conflicted = saveState === 'conflict';
  const canSave = hasUnsavedChanges && !saving && !conflicted;

  function saveOnShortcut(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 's') return;
    event.preventDefault();
    if (canSave) void save();
  }

  // One line under the editor, most urgent state first.
  let hint = t('instructions.effect');
  if (saving) hint = t('instructions.saving');
  else if (saveState === 'error') hint = t('instructions.saveFailed');
  else if (hasUnsavedChanges) hint = t('instructions.unsaved');
  else if (saveState === 'saved') hint = t('instructions.saved');
  else if (!exists) hint = t('instructions.missing');

  return (
    <section className="space-y-3">
      <div className="min-w-0">
        <h3 className="text-base font-semibold text-foreground">{t('instructions.title')}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{t('instructions.description')}</p>
        {path && <p dir="ltr" className="mt-1.5 break-all text-start font-mono text-xs text-muted-foreground">{path}</p>}
      </div>

      {status === 'loading' && <p role="status" className="text-sm text-muted-foreground">{t('instructions.loading')}</p>}

      {status === 'error' && (
        <div role="alert" className="flex items-center justify-between gap-3 text-sm text-destructive">
          <span>{t('instructions.loadFailed')}</span>
          <Button variant="secondary" size="sm" onClick={() => void reload()}>{t('instructions.retry')}</Button>
        </div>
      )}

      {status === 'ready' && (
        <>
          {conflicted && (
            <div role="alert" className="squircle flex flex-col gap-3 rounded-2xl bg-muted p-4 sm:flex-row sm:items-center sm:justify-between">
              <p className="min-w-0 text-sm text-foreground">{t('instructions.conflict')}</p>
              <div className="flex shrink-0 flex-wrap gap-2">
                <Button variant="tonal" size="sm" onClick={() => void reload()}>{t('instructions.loadLatest')}</Button>
                <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => void overwrite()}>
                  {t('instructions.overwrite')}
                </Button>
              </div>
            </div>
          )}

          {/* 16px on phones: iOS zooms the page into any smaller focused field. */}
          <textarea
            value={content}
            onChange={(event) => setContent(event.target.value)}
            onKeyDown={saveOnShortcut}
            aria-label={t('instructions.title')}
            placeholder={t('instructions.placeholder')}
            spellCheck={false}
            dir="auto"
            className="squircle block h-[42dvh] min-h-48 w-full resize-y rounded-2xl border border-transparent bg-muted/60 px-4 py-3 font-mono text-base leading-relaxed text-foreground transition-colors placeholder:text-muted-foreground/70 focus:border-primary/40 focus:bg-card focus:outline-none md:text-sm"
          />

          <div className="flex items-center justify-between gap-3">
            <p
              aria-live="polite"
              className={saveState === 'error' ? 'min-w-0 text-sm text-destructive' : 'min-w-0 text-sm text-muted-foreground'}
            >
              {hint}
            </p>
            <Button className="shrink-0" disabled={!canSave} onClick={() => void save()}>{t('instructions.save')}</Button>
          </div>
        </>
      )}
    </section>
  );
}
