// Publish from this checkout. The UI can also fast-forward the current main branch.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
const state = path.join(root, '.local-build');
const run = (cmd, args, options = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...options });
function runNpm(args, options) {
  // npm run supplies the CLI module on each platform. Preserve argument boundaries
  // for worktrees whose paths contain spaces or shell metacharacters.
  if (process.env.npm_execpath) return run(process.execPath, [process.env.npm_execpath, ...args], options);
  return run('npm', args, options);
}
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const read = file => fs.readFileSync(file, 'utf8');
function saved(file) {
  try { return read(file).trim(); } catch (error) { if (error.code !== 'ENOENT') throw error; return ''; }
}

// Hash actual build inputs so local edits, deletions, reversions and failed builds
// are detected even when all of them occur at the same Git revision.
function fingerprint(paths, extra = '') {
  const hash = createHash('sha256').update(process.version).update(extra);
  const files = git('ls-files', '-co', '--exclude-standard', '-z', '--', ...paths);
  for (const file of [...new Set(files.split('\0').filter(Boolean))].sort()) {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    hash.update(file).update('\0').update(createHash('sha256').update(fs.readFileSync(file)).digest());
  }
  return hash.digest('hex');
}

// Install separately: a failed download or native compilation must not clear
// the modules used by the running server. Only swap complete installations.
function ensureDependencies() {
  const old = path.join(state, 'modules.previous');
  const next = path.join(state, 'install');
  if (!fs.existsSync('node_modules') && fs.existsSync(old)) fs.renameSync(old, 'node_modules');
  if (dependenciesMatch()) return;
  fs.mkdirSync(path.join(next, 'scripts'), { recursive: true });
  for (const file of ['package.json', 'package-lock.json', 'scripts/fix-node-pty.js']) {
    fs.copyFileSync(file, path.join(next, file));
  }
  try {
    runNpm(['ci', '--include=dev', '--no-audit', '--no-fund'], {
      cwd: next, env: { ...process.env, HUSKY: '0' },
    });
    fs.rmSync(old, { recursive: true, force: true });
    if (fs.existsSync('node_modules')) fs.renameSync('node_modules', old);
    try {
      fs.renameSync(path.join(next, 'node_modules'), 'node_modules');
    } catch (error) {
      if (fs.existsSync(old)) fs.renameSync(old, 'node_modules');
      throw error;
    }
    fs.rmSync(old, { recursive: true, force: true });
  } finally {
    fs.rmSync(next, { recursive: true, force: true });
  }
}

function dependenciesMatch() {
  if (!fs.existsSync('node_modules/.package-lock.json')) return false;
  const expected = JSON.parse(read('package-lock.json')).packages;
  const manifest = JSON.parse(read('package.json'));
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const entries = obj => JSON.stringify(Object.entries(obj ?? {}).sort());
    if (entries(manifest[field]) !== entries(expected[''][field])) {
      throw new Error('Update package-lock.json to match package.json before deploying.');
    }
  }
  const installed = JSON.parse(read('node_modules/.package-lock.json')).packages;
  const matches = name => installed[name]?.version === expected[name]?.version
    && installed[name]?.integrity === expected[name]?.integrity;
  return Object.keys(installed).every(name => name in expected && matches(name))
    && Object.keys(expected).every(name => !name || expected[name].optional || name in installed);
}

function publish() {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--pull')) throw new Error('Usage: npm run deploy:local [-- --pull]');
  if (args.includes('--pull')) {
    if (git('branch', '--show-current').trim() !== 'main') throw new Error('Select main before updating it from its upstream.');
    run('git', ['pull', '--ff-only']);
  }

  const shared = ['shared', 'package.json', 'package-lock.json', 'scripts/deploy-local.mjs'];
  const frontend = [...shared, 'src', 'public', 'index.html', 'vite.config.js', 'scripts/pwa-build.js',
    'tsconfig.json', 'postcss.config.js', 'tailwind.config.js'];
  const backend = [...shared, 'server', 'scripts/promote-dist-server.mjs'];
  const env = { ...process.env, VITE_IS_PLATFORM: process.env.VITE_IS_PLATFORM ?? 'false' };
  // Include Vite's public environment and changes to its local config files.
  const envFiles = ['.env', '.env.local', '.env.production', '.env.production.local'];
  const clientEnvironment = JSON.stringify([
    Object.keys(env).filter(key => key.startsWith('VITE_')).sort().map(key => [key, env[key]]),
    envFiles.map(file => fs.existsSync(file) ? fs.statSync(file).mtimeMs : null),
  ]);
  const clientHash = fingerprint(frontend, clientEnvironment);
  const serverHash = fingerprint(backend);
  const serverStamp = path.join(root, 'dist-server/.source-id');
  const pointer = path.join(state, 'current');
  const previousSlot = saved(pointer);
  if (previousSlot && !['a', 'b'].includes(previousSlot)) throw new Error('Invalid local client release pointer.');
  const slot = previousSlot === 'a' ? 'b' : 'a';
  const live = path.join(state, 'client-' + previousSlot);
  const next = path.join(state, 'client-' + slot);
  const buildClient = !previousSlot || saved(path.join(live, '.source-id')) !== clientHash || !fs.existsSync(path.join(live, 'index.html'));
  const buildServer = saved(serverStamp) !== serverHash || !fs.existsSync('dist-server/server/index.js');

  ensureDependencies();
  const stage = buildClient ? fs.mkdtempSync(path.join(state, 'web-stage-')) : null;
  try {
    if (stage) {
      runNpm(['run', 'build:client', '--', '--outDir', stage, '--emptyOutDir'], { env });
      for (const asset of ['index.html', 'sw.js', 'vendor/mermaid/mermaid.esm.min.mjs']) {
        if (!fs.statSync(path.join(stage, asset)).isFile()) throw new Error('Incomplete frontend: ' + asset);
      }
      if (fingerprint(frontend, clientEnvironment) !== clientHash) throw new Error('Frontend inputs changed during the build; retry.');
      fs.writeFileSync(path.join(stage, '.source-id'), clientHash);
    }
    if (buildServer) {
      runNpm(['run', 'build:server']);
      if (fingerprint(backend) !== serverHash) throw new Error('Backend inputs changed during the build; retry.');
      fs.writeFileSync(serverStamp, serverHash);
    }
    if (stage) {
      fs.rmSync(next, { recursive: true, force: true });
      fs.renameSync(stage, next);
      // One rename publishes the HTML, service worker and complete asset set together.
      fs.writeFileSync(pointer + '.next', slot);
      fs.renameSync(pointer + '.next', pointer);
      console.log('Frontend published. Refresh the page to load it.');
    }
  } finally {
    if (stage) fs.rmSync(stage, { recursive: true, force: true });
  }
  if (buildServer) console.log('Backend built. Restart the service to load it.');
  if (!buildClient && !buildServer) console.log('The local builds are up to date.');
}

fs.mkdirSync(state, { recursive: true });
const lock = new DatabaseSync(path.join(state, 'publish.sqlite'));
try {
  // The OS releases this cross-process lock even when a build is killed.
  lock.exec('BEGIN EXCLUSIVE');
  publish();
} finally {
  lock.close();
}
