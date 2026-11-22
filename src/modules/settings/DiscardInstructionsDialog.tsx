import { useTranslation } from 'react-i18next';

import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';

type DiscardInstructionsDialogProps = {
  open: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

/** Rendered by Settings to confirm leaving global instructions that have unsaved edits. */
export default function DiscardInstructionsDialog({ open, onConfirm, onCancel }: DiscardInstructionsDialogProps) {
  const { t } = useTranslation('settings');

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      {/* Above the Settings overlay (z-9999), which also leaves Escape to this layer. */}
      <DialogContent data-escape-layer wrapperClassName="z-[10000]" className="w-[calc(100%-2rem)] max-w-sm p-6">
        <DialogTitle className="not-sr-only text-lg font-semibold">{t('instructions.leave.title')}</DialogTitle>
        <p className="mt-2 text-sm text-muted-foreground">{t('instructions.leave.description')}</p>
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={onCancel}>{t('instructions.leave.keep')}</Button>
          <Button variant="destructive" onClick={onConfirm}>{t('instructions.leave.discard')}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
