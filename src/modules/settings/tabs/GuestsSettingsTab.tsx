import { useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  Clock,
  Copy,
  KeyRound,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Square,
  Trash2,
  UserCheck,
  UserX,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsSection from '@/modules/settings/SettingsSection';
import { useGuestSandboxes } from '@/modules/settings/hooks/useGuestSandboxes';
import type { GuestSandboxAccount, GuestSandboxProvider } from '@/shared/types';
import { Badge, Button, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';

const PROVIDER_LABELS: Record<GuestSandboxProvider, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

const ALL_PROVIDERS: GuestSandboxProvider[] = ['claude', 'codex', 'antigravity'];

type ExpiryOptionValue = '24' | '72' | '168' | '720' | 'never';

function formatDateTime(value: string | null): string {
  if (!value) {
    return '—';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return date.toLocaleString();
}

function getStatusBadgeClass(status: GuestSandboxAccount['status']): string {
  switch (status) {
    case 'running':
      return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400';
    case 'stopped':
      return 'border-border bg-muted text-muted-foreground';
    case 'expired':
      return 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400';
    case 'disabled':
      return 'border-destructive/30 bg-destructive/10 text-destructive';
  }
}

/** Rendered by Settings for the admin-only "guests" tab to create and manage isolated guest sandboxes. */
export default function GuestsSettingsTab() {
  const { t } = useTranslation('settings');
  const {
    overview,
    isLoading,
    isCreating,
    isBuildingImage,
    busyGuestId,
    errorMessage,
    noticeMessage,
    revealedCredentials,
    dismissRevealedCredentials,
    refresh,
    buildImage,
    createGuest,
    startGuest,
    stopGuest,
    syncCredentials,
    updateGuest,
    deleteGuest,
  } = useGuestSandboxes();

  // Controlled username input for the new guest account form.
  const [username, setUsername] = useState('');
  // Optional password input; leaving empty lets the server generate a strong random password.
  const [password, setPassword] = useState('');
  // Optional friendly label shown alongside the username in the admin guest list.
  const [displayName, setDisplayName] = useState('');
  // Selected expiration preset for the new guest account.
  const [expiryOption, setExpiryOption] = useState<ExpiryOptionValue>('168');
  // Selected host providers to mirror into the new guest container.
  const [selectedProviders, setSelectedProviders] = useState<GuestSandboxProvider[]>(ALL_PROVIDERS);
  // Tracks whether host providers have been initialized from server overview so user toggles are not overwritten.
  const [providersInitialized, setProvidersInitialized] = useState(false);
  // Tracks brief visual confirmation after copying one-time credentials to clipboard.
  const [copiedCredentials, setCopiedCredentials] = useState(false);
  // Identifies the guest account currently awaiting inline deletion confirmation.
  const [pendingDeleteGuestId, setPendingDeleteGuestId] = useState<number | null>(null);
  // Controls whether confirming deletion also removes the guest's workspace files on disk.
  const [deleteWorkspaceOnRemove, setDeleteWorkspaceOnRemove] = useState(true);

  useEffect(() => {
    if (!providersInitialized && overview && overview.availableProviders.length > 0) {
      setSelectedProviders(overview.availableProviders);
      setProvidersInitialized(true);
    }
  }, [overview, providersInitialized]);

  const toggleProvider = (provider: GuestSandboxProvider) => {
    setSelectedProviders((previous) => {
      if (previous.includes(provider)) {
        return previous.length > 1 ? previous.filter((item) => item !== provider) : previous;
      }
      return [...previous, provider];
    });
  };

  const handleCreateSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!username.trim() || selectedProviders.length === 0) {
      return;
    }

    const expiresInHours = expiryOption === 'never' ? null : Number(expiryOption);
    const created = await createGuest({
      username: username.trim(),
      ...(password.trim() ? { password: password.trim() } : {}),
      ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
      expiresInHours,
      allowedProviders: selectedProviders,
      autoStart: true,
    });

    if (created) {
      setUsername('');
      setPassword('');
      setDisplayName('');
    }
  };

  const handleCopyCredentials = async () => {
    if (!revealedCredentials) {
      return;
    }

    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const lines = [
      origin ? `${t('guests.credentials.url')}: ${origin}` : '',
      `${t('guests.credentials.username')}: ${revealedCredentials.username}`,
      `${t('guests.credentials.password')}: ${revealedCredentials.password}`,
      revealedCredentials.expiresAt
        ? `${t('guests.credentials.expiresAt')}: ${formatDateTime(revealedCredentials.expiresAt)}`
        : `${t('guests.credentials.expiresAt')}: ${t('guests.expiry.never')}`,
    ].filter(Boolean);

    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopiedCredentials(true);
      window.setTimeout(() => setCopiedCredentials(false), 2000);
    } catch {
      // Clipboard API may be unavailable on non-HTTPS origins; credentials remain selectable inline.
    }
  };

  const docker = overview?.docker;
  const guests = overview?.guests ?? [];
  const canCreate = Boolean(docker?.dockerAvailable && docker?.imageReady && username.trim().length >= 3 && !isCreating);

  return (
    <div className="space-y-6">
      <SettingsSection
        title={t('guests.title')}
        description={t('guests.description')}
      >
        <SettingsCard className="p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                <ShieldCheck className="h-4 w-4" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
                  <span>{t('guests.runtime.title')}</span>
                  {docker?.dockerAvailable ? (
                    <Badge
                      variant="outline"
                      className={cn(
                        'text-[11px]',
                        docker.imageReady
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                          : 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400',
                      )}
                    >
                      {docker.imageReady ? t('guests.runtime.ready') : t('guests.runtime.imageMissing')}
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="border-destructive/30 bg-destructive/10 text-[11px] text-destructive">
                      {t('guests.runtime.dockerUnavailable')}
                    </Badge>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {docker?.imageName
                    ? t('guests.runtime.imageLabel', { image: docker.imageName })
                    : t('guests.runtime.checking')}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {docker?.dockerAvailable && !docker.imageReady && (
                <Button
                  size="sm"
                  onClick={() => void buildImage()}
                  disabled={isBuildingImage}
                >
                  {isBuildingImage && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                  {isBuildingImage ? t('guests.runtime.building') : t('guests.runtime.buildImage')}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => void refresh()}
                disabled={isLoading}
              >
                <RefreshCw className={cn('mr-1.5 h-3.5 w-3.5', isLoading && 'animate-spin')} />
                {t('guests.actions.refresh')}
              </Button>
            </div>
          </div>
        </SettingsCard>

        {errorMessage && (
          <div className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
            <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" />
            <span>{errorMessage}</span>
          </div>
        )}

        {noticeMessage && (
          <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-300">
            <Check className="h-4 w-4 flex-shrink-0" />
            <span>{t('guests.notices.credentialsSynced', { providers: noticeMessage })}</span>
          </div>
        )}

        {revealedCredentials && (
          <SettingsCard className="border-primary/40 bg-primary/[0.04] p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <p className="text-sm font-semibold text-foreground">
                  {revealedCredentials.source === 'created'
                    ? t('guests.credentials.createdTitle')
                    : t('guests.credentials.resetTitle')}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t('guests.credentials.oneTimeHint')}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Button size="sm" onClick={() => void handleCopyCredentials()}>
                  {copiedCredentials ? <Check className="mr-1.5 h-3.5 w-3.5" /> : <Copy className="mr-1.5 h-3.5 w-3.5" />}
                  {copiedCredentials ? t('guests.credentials.copied') : t('guests.credentials.copyAll')}
                </Button>
                <Button variant="ghost" size="sm" onClick={dismissRevealedCredentials}>
                  {t('guests.credentials.dismiss')}
                </Button>
              </div>
            </div>
            <div className="mt-3 grid gap-2 rounded-xl bg-background/80 p-3 font-mono text-xs sm:grid-cols-2">
              <div>
                <span className="text-muted-foreground">{t('guests.credentials.username')}: </span>
                <span className="select-all font-semibold text-foreground">{revealedCredentials.username}</span>
              </div>
              <div>
                <span className="text-muted-foreground">{t('guests.credentials.password')}: </span>
                <span className="select-all font-semibold text-foreground">{revealedCredentials.password}</span>
              </div>
            </div>
          </SettingsCard>
        )}
      </SettingsSection>

      <SettingsSection
        title={t('guests.create.title')}
        description={t('guests.create.description')}
      >
        <SettingsCard className="p-4">
          <form onSubmit={(event) => void handleCreateSubmit(event)} className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">
                  {t('guests.create.usernameLabel')}
                </label>
                <Input
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  placeholder={t('guests.create.usernamePlaceholder')}
                  autoComplete="off"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">
                  {t('guests.create.passwordLabel')}
                </label>
                <Input
                  type="text"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder={t('guests.create.passwordPlaceholder')}
                  autoComplete="off"
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">
                  {t('guests.create.displayNameLabel')}
                </label>
                <Input
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  placeholder={t('guests.create.displayNamePlaceholder')}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">
                  {t('guests.create.expiryLabel')}
                </label>
                <select
                  value={expiryOption}
                  onChange={(event) => setExpiryOption(event.target.value as ExpiryOptionValue)}
                  className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <option value="24">{t('guests.expiry.hours24')}</option>
                  <option value="72">{t('guests.expiry.days3')}</option>
                  <option value="168">{t('guests.expiry.days7')}</option>
                  <option value="720">{t('guests.expiry.days30')}</option>
                  <option value="never">{t('guests.expiry.never')}</option>
                </select>
              </div>
            </div>

            <div className="space-y-2">
              <label className="text-xs font-medium text-foreground">
                {t('guests.create.providersLabel')}
              </label>
              <div className="flex flex-wrap gap-2">
                {ALL_PROVIDERS.map((provider) => {
                  const selected = selectedProviders.includes(provider);
                  const installedOnHost = !overview || overview.availableProviders.includes(provider);
                  return (
                    <button
                      key={provider}
                      type="button"
                      onClick={() => toggleProvider(provider)}
                      disabled={!installedOnHost}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors',
                        selected && installedOnHost
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-border bg-background text-muted-foreground hover:text-foreground',
                        !installedOnHost && 'cursor-not-allowed opacity-40',
                      )}
                    >
                      {selected && installedOnHost && <Check className="h-3 w-3" />}
                      <span>{PROVIDER_LABELS[provider]}</span>
                    </button>
                  );
                })}
              </div>
              <p className="text-xs text-muted-foreground">
                {t('guests.create.providersHint')}
              </p>
            </div>

            <div className="flex justify-end">
              <Button type="submit" disabled={!canCreate}>
                {isCreating ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Plus className="mr-1.5 h-4 w-4" />}
                {isCreating ? t('guests.create.creating') : t('guests.create.submit')}
              </Button>
            </div>
          </form>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={t('guests.list.title', { count: guests.length })}
        description={t('guests.list.description')}
      >
        {isLoading && !overview ? (
          <SettingsCard className="flex items-center justify-center p-8 text-sm text-muted-foreground">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            {t('guests.list.loading')}
          </SettingsCard>
        ) : guests.length === 0 ? (
          <SettingsCard className="p-6 text-center text-sm text-muted-foreground">
            {t('guests.list.empty')}
          </SettingsCard>
        ) : (
          <SettingsCard divided>
            {guests.map((guest) => {
              const isBusy = busyGuestId === guest.id;
              const isConfirmingDelete = pendingDeleteGuestId === guest.id;
              return (
                <div key={guest.id} className="space-y-3 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-foreground">{guest.username}</span>
                        {guest.displayName && (
                          <span className="text-xs text-muted-foreground">({guest.displayName})</span>
                        )}
                        <Badge variant="outline" className={cn('text-[11px]', getStatusBadgeClass(guest.status))}>
                          {t(`guests.status.${guest.status}`)}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {guest.allowedProviders.map((provider) => (
                          <Badge key={provider} variant="secondary" className="text-[11px] font-normal">
                            {PROVIDER_LABELS[provider]}
                          </Badge>
                        ))}
                      </div>
                      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                        <span>
                          {t('guests.list.expires')}: {guest.expiresAt ? formatDateTime(guest.expiresAt) : t('guests.expiry.never')}
                        </span>
                        <span>
                          {t('guests.list.lastActive')}: {formatDateTime(guest.lastActiveAt ?? guest.lastLogin)}
                        </span>
                      </div>
                      <p className="truncate font-mono text-[11px] text-muted-foreground/80">
                        {guest.workspacePath}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {guest.status === 'running' ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void stopGuest(guest.id)}
                        >
                          <Square className="mr-1 h-3 w-3" />
                          {t('guests.actions.stop')}
                        </Button>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={isBusy || !guest.isActive || guest.isExpired}
                          onClick={() => void startGuest(guest.id)}
                        >
                          <Play className="mr-1 h-3 w-3" />
                          {t('guests.actions.start')}
                        </Button>
                      )}

                      <Button
                        variant="outline"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => void syncCredentials(guest.id)}
                      >
                        <RefreshCw className={cn('mr-1 h-3 w-3', isBusy && 'animate-spin')} />
                        {t('guests.actions.syncAuth')}
                      </Button>

                      <Button
                        variant="outline"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => void updateGuest(guest.id, { expiresInHours: 168 })}
                      >
                        <Clock className="mr-1 h-3 w-3" />
                        {t('guests.actions.extend7d')}
                      </Button>

                      <Button
                        variant="outline"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => void updateGuest(guest.id, { password: '' })}
                      >
                        <KeyRound className="mr-1 h-3 w-3" />
                        {t('guests.actions.resetPassword')}
                      </Button>

                      <Button
                        variant="outline"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => void updateGuest(guest.id, { isActive: !guest.isActive })}
                      >
                        {guest.isActive ? (
                          <>
                            <UserX className="mr-1 h-3 w-3" />
                            {t('guests.actions.disable')}
                          </>
                        ) : (
                          <>
                            <UserCheck className="mr-1 h-3 w-3" />
                            {t('guests.actions.enable')}
                          </>
                        )}
                      </Button>

                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={isBusy}
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                        onClick={() => {
                          setPendingDeleteGuestId(isConfirmingDelete ? null : guest.id);
                          setDeleteWorkspaceOnRemove(true);
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>

                  {isConfirmingDelete && (
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-3">
                      <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                        <input
                          type="checkbox"
                          checked={deleteWorkspaceOnRemove}
                          onChange={(event) => setDeleteWorkspaceOnRemove(event.target.checked)}
                          className="rounded border-border"
                        />
                        <span>{t('guests.deleteConfirm.deleteWorkspace')}</span>
                      </label>
                      <div className="flex items-center gap-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setPendingDeleteGuestId(null)}
                        >
                          {t('guests.deleteConfirm.cancel')}
                        </Button>
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={isBusy}
                          onClick={async () => {
                            await deleteGuest(guest.id, deleteWorkspaceOnRemove);
                            setPendingDeleteGuestId(null);
                          }}
                        >
                          {t('guests.deleteConfirm.confirm')}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </SettingsCard>
        )}
      </SettingsSection>
    </div>
  );
}
