import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { syncGuestProviderCredentials } from '../guest-credentials-sync.service.js';

test('syncGuestProviderCredentials copies sanitized auth files and omits host private histories', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'guest-cred-sync-'));
  const hostHome = path.join(root, 'host');
  const guestHome = path.join(root, 'guest');
  t.after(() => rm(root, { recursive: true, force: true }));

  // Host Claude files (auth + private history/hooks)
  await mkdir(path.join(hostHome, '.claude', 'projects', 'secret-project'), { recursive: true });
  await writeFile(path.join(hostHome, '.claude', '.credentials.json'), '{"claudeAiOauth":{"token":"tok"}}');
  await writeFile(
    path.join(hostHome, '.claude', 'settings.json'),
    JSON.stringify({
      model: 'claude-sonnet-4-6',
      hooks: { PreToolUse: [{ command: '/host/hook.sh' }] },
      statusLine: { command: '/host/status.sh' },
      additionalDirectories: ['/host/private'],
    }),
  );
  await writeFile(
    path.join(hostHome, '.claude.json'),
    JSON.stringify({
      oauthAccount: { emailAddress: 'owner@example.com' },
      projects: { '/srv/private-repo': { history: ['secret prompt'] } },
    }),
  );
  await writeFile(
    path.join(hostHome, '.claude', 'projects', 'secret-project', 'session.jsonl'),
    '{"text":"private"}\n',
  );

  // Host Codex files (auth + config with host [projects] + private sessions)
  await mkdir(path.join(hostHome, '.codex', 'sessions'), { recursive: true });
  await writeFile(path.join(hostHome, '.codex', 'auth.json'), '{"OPENAI_API_KEY":"sk-test"}');
  await writeFile(
    path.join(hostHome, '.codex', 'config.toml'),
    'model = "gpt-5.4"\n\n[projects."/srv/private-repo"]\ntrust_level = "trusted"\n',
  );
  await writeFile(path.join(hostHome, '.codex', 'sessions', 's1.jsonl'), '{"secret":true}\n');

  // Host Antigravity files (oauth token + private brain/conversations/GEMINI.md)
  await mkdir(path.join(hostHome, '.gemini', 'antigravity-cli', 'brain', 'conv-1'), { recursive: true });
  await writeFile(path.join(hostHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'oauth-token-data');
  await writeFile(path.join(hostHome, '.gemini', 'antigravity-cli', 'brain', 'conv-1', 'notes.md'), 'private');
  await writeFile(path.join(hostHome, '.gemini', 'GEMINI.md'), 'owner private instructions');

  // Host SSH/GH secrets must never be copied
  await mkdir(path.join(hostHome, '.ssh'), { recursive: true });
  await writeFile(path.join(hostHome, '.ssh', 'id_ed25519'), 'PRIVATE KEY');

  const result = await syncGuestProviderCredentials({
    hostHomeDir: hostHome,
    guestHomeDir: guestHome,
    guestUsername: 'friend1',
    allowedProviders: ['claude', 'codex', 'antigravity'],
  });

  assert.deepEqual(result.syncedProviders, ['claude', 'codex', 'antigravity']);

  // Claude credentials copied, settings & state sanitized
  assert.equal(
    await readFile(path.join(guestHome, '.claude', '.credentials.json'), 'utf8'),
    '{"claudeAiOauth":{"token":"tok"}}',
  );
  const guestClaudeSettings = JSON.parse(await readFile(path.join(guestHome, '.claude', 'settings.json'), 'utf8'));
  assert.equal(guestClaudeSettings.model, 'claude-sonnet-4-6');
  assert.equal('hooks' in guestClaudeSettings, false);
  assert.equal('statusLine' in guestClaudeSettings, false);
  assert.equal('additionalDirectories' in guestClaudeSettings, false);

  const guestClaudeState = JSON.parse(await readFile(path.join(guestHome, '.claude.json'), 'utf8'));
  assert.equal(guestClaudeState.hasCompletedOnboarding, true);
  assert.deepEqual(guestClaudeState.oauthAccount, { emailAddress: 'owner@example.com' });
  assert.equal('projects' in guestClaudeState, false);

  // Codex auth copied, [projects.*] stripped from config.toml
  assert.equal(
    await readFile(path.join(guestHome, '.codex', 'auth.json'), 'utf8'),
    '{"OPENAI_API_KEY":"sk-test"}',
  );
  const guestCodexConfig = await readFile(path.join(guestHome, '.codex', 'config.toml'), 'utf8');
  assert.match(guestCodexConfig, /model\s*=\s*"gpt-5\.4"/);
  assert.doesNotMatch(guestCodexConfig, /private-repo/);

  // Antigravity oauth token copied, private brain & GEMINI.md excluded
  assert.equal(
    await readFile(path.join(guestHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'),
    'oauth-token-data',
  );
  await assert.rejects(readFile(path.join(guestHome, '.gemini', 'GEMINI.md'), 'utf8'));
  await assert.rejects(readFile(path.join(guestHome, '.gemini', 'antigravity-cli', 'brain', 'conv-1', 'notes.md'), 'utf8'));
  await assert.rejects(readFile(path.join(guestHome, '.claude', 'projects', 'secret-project', 'session.jsonl'), 'utf8'));
  await assert.rejects(readFile(path.join(guestHome, '.codex', 'sessions', 's1.jsonl'), 'utf8'));
  await assert.rejects(readFile(path.join(guestHome, '.ssh', 'id_ed25519'), 'utf8'));

  // Default git config seeded for guest
  const gitConfig = await readFile(path.join(guestHome, '.gitconfig'), 'utf8');
  assert.match(gitConfig, /name = friend1/);

  // Revoking codex removes previously synced codex auth files
  await syncGuestProviderCredentials({
    hostHomeDir: hostHome,
    guestHomeDir: guestHome,
    guestUsername: 'friend1',
    allowedProviders: ['claude'],
  });
  await assert.rejects(readFile(path.join(guestHome, '.codex', 'auth.json'), 'utf8'));
  await assert.rejects(readFile(path.join(guestHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'));
});
