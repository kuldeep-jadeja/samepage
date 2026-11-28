#!/usr/bin/env node
// samepage: keep Claude Code memory, handoffs, settings, skills and the global
// CLAUDE.md in sync across machines through a private git repo (the "store").
//
// One machine is "primary": when both machines changed the same thing, its version
// wins. The other is "secondary". Run `node bin/samepage.mjs help` for commands.
// Node >= 18, no dependencies. Works on Windows (Git Bash or PowerShell) and Linux/macOS.
//
// Two ways to run it:
//  - Plugin: this file ships in the samepage plugin, the plugin registers the hooks,
//    and your data lives in a separate private repo (default ~/samepage).
//  - Standalone: this file sits inside the data repo itself (bin/samepage.mjs),
//    and `setup` writes the hooks into ~/.claude/settings.json.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const HOME = os.homedir();
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const SETTINGS = path.join(CLAUDE_DIR, 'settings.json');
const CODE_ROOT = path.resolve(path.dirname(SCRIPT), '..');
const PLUGIN_MODE = fs.existsSync(path.join(CODE_ROOT, '.claude-plugin', 'plugin.json'));
const POINTER = path.join(CLAUDE_DIR, 'samepage.json'); // plugin mode: where this machine's store is
const STORE = resolveStore();
const OUR_HOOK = /(samepage|claude-sync)\.mjs/; // hook commands this tool owns, old name included

function resolveStore() {
  if (!PLUGIN_MODE) return CODE_ROOT;
  const argv = process.argv;
  const flag = argv.indexOf('--store');
  if (flag > 0 && argv[flag + 1]) return path.resolve(argv[flag + 1].replace(/^~(?=$|[\\/])/, HOME));
  if (process.env.SAMEPAGE_DIR) return path.resolve(process.env.SAMEPAGE_DIR);
  try { return JSON.parse(fs.readFileSync(POINTER, 'utf8')).store; } catch { /* not set up yet */ }
  // Stores made before the rename (standalone claude-sync) keep working where they are.
  const legacy = path.join(HOME, 'claude-sync');
  if (!fs.existsSync(path.join(HOME, 'samepage')) && fs.existsSync(path.join(legacy, '.machine.json'))) return legacy;
  return path.join(HOME, 'samepage');
}
const BACKUPS = path.join(CLAUDE_DIR, 'backups', 'samepage');
const MACHINE_FILE = path.join(STORE, '.machine.json');
const STATE_FILE = path.join(STORE, '.state.json');
const LOCK_DIR = path.join(STORE, '.lock');
const LOG_FILE = path.join(STORE, '.sync.log');
const SHARED_SETTINGS = path.join(STORE, 'global', 'settings.shared.json');
const SHARED_CLAUDE_MD = path.join(STORE, 'global', 'CLAUDE.md');
const SHARED_SKILLS = path.join(STORE, 'global', 'skills');
const BRANCH = 'main';
const STOP_PUSH_EVERY_MS = 15 * 60 * 1000;
const IS_WIN = process.platform === 'win32';

// settings.json keys that stay on each machine: OS-specific scripts, paths and secrets.
const LOCAL_KEYS = new Set([
  'hooks', 'statusLine', 'env', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport',
  'otelHeadersHelper', 'autoMemoryDirectory', 'autoMode',
]);

// ---------- small helpers ----------

const now = () => new Date().toISOString();
const slash = (p) => p.replace(/\\/g, '/');
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function log(msg) {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 256 * 1024) {
      const tail = fs.readFileSync(LOG_FILE, 'utf8').slice(-64 * 1024);
      fs.writeFileSync(LOG_FILE, tail);
    }
    fs.appendFileSync(LOG_FILE, `${now()} [${process.argv[2] || ''}] ${msg}\n`);
  } catch { /* logging must never break a session */ }
}

// Returns `fallback` only when the file is missing. A file that exists but won't parse
// (half-written, trailing comma) returns `undefined`, and callers must not overwrite it.
function readJson(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return fallback; }
  try { return JSON.parse(text.replace(/^﻿/, '')); } catch {
    log(`cannot parse ${file}; leaving it alone`);
    return undefined;
  }
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.samepage-tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])]));
  }
  return v;
}

function homeRel(p) {
  const rel = path.relative(HOME, p);
  return !rel.startsWith('..') && !path.isAbsolute(rel) ? '~/' + slash(rel) : slash(p);
}

function isLink(p) {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

function linkTarget(p) {
  try { return path.resolve(path.dirname(p), fs.readlinkSync(p).replace(/^\\\\\?\\/, '')); } catch { return null; }
}

function samePath(a, b) {
  if (!a || !b) return false;
  const n = (x) => slash(path.resolve(x)).replace(/\/$/, '');
  return IS_WIN ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
}

function makeDirLink(linkPath, target) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  // 'junction' needs no admin rights on Windows; the type is ignored elsewhere.
  fs.symlinkSync(target, linkPath, IS_WIN ? 'junction' : 'dir');
}

function removeLink(p) {
  // Remove only the link itself, never what it points to.
  if (IS_WIN) fs.rmdirSync(p); else fs.unlinkSync(p);
}

function backup(p, label) {
  const dest = path.join(BACKUPS, `${label}-${Date.now()}`);
  fs.mkdirSync(BACKUPS, { recursive: true });
  fs.cpSync(p, dest, { recursive: true, dereference: true });
  return dest;
}

function sameFile(a, b) {
  try { return fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; }
}

// Copy a folder tree into the store. `localWins` decides who keeps a file both sides have.
// `newerThan` limits it to files changed after that time (ms), for repeat migrations.
function mergeTree(src, dest, { localWins, newerThan = 0 }) {
  let copied = 0;
  if (!fs.existsSync(src)) return copied;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name.startsWith('.samepage') || entry.name.startsWith('.claude-sync')) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) { copied += mergeTree(s, d, { localWins, newerThan }); continue; }
    if (!entry.isFile()) continue;
    if (fs.statSync(s).mtimeMs <= newerThan) continue;
    if (entry.name === 'MEMORY.md' && fs.existsSync(d)) { unionLines(s, d); continue; }
    if (fs.existsSync(d) && (sameFile(s, d) || !localWins)) continue;
    fs.mkdirSync(dest, { recursive: true });
    fs.copyFileSync(s, d);
    copied++;
  }
  return copied;
}

function unionLines(src, dest) {
  const have = fs.readFileSync(dest, 'utf8').replace(/\s+$/, '').split(/\r?\n/);
  const seen = new Set(have);
  const add = fs.readFileSync(src, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !seen.has(l));
  if (add.length) fs.writeFileSync(dest, [...have, ...add].join('\n') + '\n');
}

// ---------- git ----------

// Never prompt: hooks share the terminal with Claude's UI.
const GIT_ENV = {
  ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_MERGE_AUTOEDIT: 'no',
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes',
};

function git(args, { cwd = STORE, timeout = 15000, allowFail = false } = {}) {
  touchLock();
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', timeout, env: GIT_ENV, windowsHide: true });
  const out = (r.stdout || '').trim();
  const err = [(r.stderr || '').trim(), r.error?.code === 'ETIMEDOUT' ? `timed out after ${timeout / 1000}s` : r.error?.message, r.signal && `killed by ${r.signal}`]
    .filter(Boolean).join('; ') || `exit ${r.status}`;
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')} failed: ${err}`);
  return { ok: r.status === 0, out, err };
}

// Commits need an identity; a fresh machine may not have one configured.
const who = () => (git(['config', 'user.email'], { allowFail: true }).out
  ? [] : ['-c', 'user.name=samepage', '-c', 'user.email=samepage@localhost']);

function commitAll(message) {
  git(['add', '-A']);
  // A merge whose result equals HEAD still has to be committed to conclude it.
  const merging = git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFail: true }).ok;
  if (!merging && git(['diff', '--cached', '--quiet'], { allowFail: true }).ok) return false;
  git([...who(), 'commit', '-q', '--no-verify', '-m', message]);
  return true;
}

// ---------- machine role and state ----------

function machine() {
  const m = readJson(MACHINE_FILE, null);
  if (!m) {
    throw new Error(PLUGIN_MODE
      ? 'samepage is not set up on this machine yet. In Claude Code, run /samepage:setup.'
      : `This machine is not set up. Run: node ${homeRel(SCRIPT)} setup --primary|--secondary`);
  }
  return m;
}

// Refuse to sync private memory into a repo anyone can read (GitHub only, needs `gh`).
function assertPrivateRemote(url, allowPublic) {
  const m = url.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (!m || allowPublic) return;
  const r = spawnSync('gh', ['repo', 'view', `${m[1]}/${m[2]}`, '--json', 'visibility', '-q', '.visibility'], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  if (r.status !== 0) return; // gh missing or not logged in: can't tell, so don't block
  if (r.stdout.trim() !== 'PRIVATE') {
    throw new Error(`${m[1]}/${m[2]} is ${r.stdout.trim().toLowerCase()}. Your memory and settings would be readable by others. Make it private, or pass --allow-public if you really mean it.`);
  }
}

const prefSide = (m) => (m.role === 'primary' ? 'ours' : 'theirs');
const readState = () => readJson(STATE_FILE, {}) || {};
const writeState = (patch) => writeJson(STATE_FILE, { ...readState(), ...patch });

// Lock = a folder holding our token. It's refreshed on every git call, so only a lock
// whose owner died (no refresh for 3 minutes) is treated as stale.
let lockToken = null;
const LOCK_OWNER = path.join(LOCK_DIR, 'owner');

function touchLock() {
  if (!lockToken) return;
  try { const t = new Date(); fs.utimesSync(LOCK_DIR, t, t); } catch { /* ignore */ }
}

function lock(waitMs) {
  const deadline = Date.now() + waitMs;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  for (;;) {
    try {
      fs.mkdirSync(LOCK_DIR);
      fs.writeFileSync(LOCK_OWNER, token);
      lockToken = token;
      return () => {
        try { if (fs.readFileSync(LOCK_OWNER, 'utf8') === token) fs.rmSync(LOCK_DIR, { recursive: true, force: true }); } catch { /* not ours any more */ }
        lockToken = null;
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(LOCK_DIR).mtimeMs > 180000) { fs.rmSync(LOCK_DIR, { recursive: true, force: true }); continue; } } catch { continue; }
      if (Date.now() >= deadline) return null;
      sleep(250);
    }
  }
}

// ---------- settings.json ----------

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const sharedPart = (s) => Object.fromEntries(Object.entries(s).filter(([k]) => !LOCAL_KEYS.has(k)));

// Deep merge where `win` beats `lose` on clashes; arrays are combined without duplicates.
function deepMerge(lose, win) {
  if (Array.isArray(lose) && Array.isArray(win)) {
    const seen = new Set(win.map((x) => JSON.stringify(x)));
    return [...win, ...lose.filter((x) => !seen.has(JSON.stringify(x)))];
  }
  if (!isObj(lose) || !isObj(win)) return win === undefined ? lose : win;
  const out = { ...lose };
  for (const [k, v] of Object.entries(win)) out[k] = k in lose ? deepMerge(lose[k], v) : v;
  return out;
}

function writeShared(shared) {
  const text = JSON.stringify(sortDeep(sharedPart(shared)), null, 2) + '\n';
  if (!fs.existsSync(SHARED_SETTINGS) || fs.readFileSync(SHARED_SETTINGS, 'utf8') !== text) {
    fs.mkdirSync(path.dirname(SHARED_SETTINGS), { recursive: true });
    fs.writeFileSync(SHARED_SETTINGS, text);
  }
}

function exportSettings() {
  const local = readJson(SETTINGS, null);
  if (!isObj(local)) return;
  writeShared(sharedPart(local));
}

// Joining as primary: keep every setting from both sides, this machine winning clashes.
function mergeSettingsIntoStore() {
  const local = readJson(SETTINGS, null);
  const shared = readJson(SHARED_SETTINGS, null);
  if (!isObj(local)) return;
  writeShared(isObj(shared) ? deepMerge(shared, sharedPart(local)) : sharedPart(local));
}

function importSettings() {
  const shared = readJson(SHARED_SETTINGS, null);
  const local = readJson(SETTINGS, {});
  if (!isObj(shared) || !isObj(local)) return false; // never overwrite a file we couldn't read
  const next = sharedPart(shared);
  for (const [k, v] of Object.entries(local)) if (LOCAL_KEYS.has(k)) next[k] = v;
  if (JSON.stringify(sortDeep(next)) === JSON.stringify(sortDeep(local))) return false;
  if (fs.existsSync(SETTINGS)) fs.copyFileSync(SETTINGS, path.join(path.dirname(SETTINGS), 'settings.json.samepage-prev'));
  writeJson(SETTINGS, next);
  return true;
}

function installHooks() {
  const settings = readJson(SETTINGS, {});
  if (!isObj(settings)) throw new Error(`${SETTINGS} is not valid JSON; fix it and run setup again.`);
  if (PLUGIN_MODE) {
    // The plugin registers its own hooks; drop any left over from a standalone install.
    let removed = false;
    for (const [event, groups] of Object.entries(settings.hooks || {})) {
      const kept = groups
        .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !OUR_HOOK.test(String(h.command || ''))) }))
        .filter((g) => g.hooks.length);
      if (kept.length !== groups.length || kept.some((g, i) => g.hooks.length !== groups[i].hooks.length)) removed = true;
      if (kept.length) settings.hooks[event] = kept; else delete settings.hooks[event];
    }
    if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
    if (removed) writeJson(SETTINGS, settings);
    return;
  }
  // Absolute node (nvm may be missing from the hook's PATH), falling back to `node` if it moved.
  const nodeBin = slash(process.execPath);
  const script = slash(SCRIPT);
  const cmd = (sub) => `"${nodeBin}" "${script}" ${sub} 2>/dev/null || node "${script}" ${sub}`;
  const ours = {
    SessionStart: { matcher: 'startup|resume', hooks: [{ type: 'command', command: cmd('start'), timeout: 30 }] },
    SessionEnd: { hooks: [{ type: 'command', command: cmd('end'), timeout: 10 }] },
    Stop: { hooks: [{ type: 'command', command: cmd('stop'), timeout: 10, async: true }] },
  };
  settings.hooks ||= {};
  for (const [event, group] of Object.entries(ours)) {
    const kept = (settings.hooks[event] || [])
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !OUR_HOOK.test(String(h.command || ''))) }))
      .filter((g) => g.hooks.length);
    settings.hooks[event] = [...kept, group];
  }
  writeJson(SETTINGS, settings);
}

// ---------- global CLAUDE.md and skills ----------

function setupClaudeMd({ localWins }) {
  const localMd = path.join(CLAUDE_DIR, 'CLAUDE.md');
  const marker = '<!-- samepage -->';
  const legacyMarker = '<!-- claude-sync -->';
  const stub = `${marker}\n<!-- Shared instructions live in ${homeRel(SHARED_CLAUDE_MD)} and sync to every machine. Edit that file. Lines below the import stay on this machine only. -->\n@${homeRel(SHARED_CLAUDE_MD)}\n`;
  fs.mkdirSync(path.dirname(SHARED_CLAUDE_MD), { recursive: true });
  if (!fs.existsSync(SHARED_CLAUDE_MD)) fs.writeFileSync(SHARED_CLAUDE_MD, '# Shared instructions for Claude (all machines)\n');
  const current = fs.existsSync(localMd) ? fs.readFileSync(localMd, 'utf8') : '';
  if (current.includes(marker)) return;
  if (current.includes(legacyMarker)) { fs.writeFileSync(localMd, stub); return; } // upgrade the old stub
  if (current.trim()) {
    backup(localMd, 'CLAUDE.md');
    const shared = fs.readFileSync(SHARED_CLAUDE_MD, 'utf8');
    const merged = localWins
      ? `${current.trim()}\n\n${shared.replace(/^# Shared instructions.*\n/, '').trim()}\n`
      : `${shared.trim()}\n\n<!-- from ${os.hostname()} at setup -->\n${current.trim()}\n`;
    fs.writeFileSync(SHARED_CLAUDE_MD, merged.replace(/\n{3,}/g, '\n\n'));
  }
  fs.writeFileSync(localMd, stub);
}

// Each real skill folder lives in the store and is linked into ~/.claude/skills.
// Symlinked skills (installed by other tools) and the claude.ai "synced" folder are left alone.
function syncSkills({ localWins }) {
  const localDir = path.join(CLAUDE_DIR, 'skills');
  fs.mkdirSync(localDir, { recursive: true });
  fs.mkdirSync(SHARED_SKILLS, { recursive: true });
  for (const entry of fs.readdirSync(localDir, { withFileTypes: true })) {
    const p = path.join(localDir, entry.name);
    if (entry.name === 'synced' || entry.name.startsWith('.') || isLink(p) || !entry.isDirectory()) continue;
    const dest = path.join(SHARED_SKILLS, entry.name);
    if (fs.existsSync(dest) && !localWins) {
      log(`skill ${entry.name}: store copy kept, local copy backed up to ${backup(p, `skill-${entry.name}`)}`);
    } else {
      if (fs.existsSync(dest)) backup(dest, `store-skill-${entry.name}`);
      fs.rmSync(dest, { recursive: true, force: true });
      fs.cpSync(p, dest, { recursive: true });
    }
    fs.rmSync(p, { recursive: true, force: true });
    makeDirLink(p, dest);
  }
  for (const name of fs.readdirSync(SHARED_SKILLS)) {
    const target = path.join(SHARED_SKILLS, name);
    const p = path.join(localDir, name);
    if (!fs.statSync(target).isDirectory()) continue;
    if (isLink(p)) {
      if (samePath(linkTarget(p), target)) continue;
      if (fs.existsSync(p)) continue; // a working link to something else: someone else's choice
      removeLink(p); // dangling link
    } else if (fs.existsSync(p)) continue;
    makeDirLink(p, target);
  }
}

// ---------- projects: memory and handoffs ----------

function encodeProjectDir(p) {
  return slash(p).replace(/[^a-zA-Z0-9]/g, '-');
}

function projectKey(top) {
  const names = git(['remote'], { cwd: top, allowFail: true }).out.split('\n').filter(Boolean);
  const name = names.includes('origin') ? 'origin' : names[0];
  const remote = name ? git(['remote', 'get-url', name], { cwd: top, allowFail: true }).out : '';
  if (remote) {
    const m = remote.replace(/\.git$/, '').match(/[:/]([^/:]+)\/([^/]+)$/);
    if (m) return `${m[1]}/${m[2]}`.toLowerCase();
  }
  return `local/${path.basename(top).toLowerCase()}`;
}

function excludeInRepo(top, gitCommonDir, relPath) {
  if (git(['check-ignore', '-q', relPath], { cwd: top, allowFail: true }).ok) return;
  const excl = path.join(gitCommonDir, 'info', 'exclude');
  fs.mkdirSync(path.dirname(excl), { recursive: true });
  const cur = fs.existsSync(excl) ? fs.readFileSync(excl, 'utf8') : '';
  fs.writeFileSync(excl, `${cur.replace(/\s*$/, '\n')}/${relPath}\n`);
}

function linkProject(dir, m) {
  const top = git(['rev-parse', '--show-toplevel'], { cwd: dir, allowFail: true }).out;
  if (!top) return null; // not a git repo: leave it on this machine
  if (samePath(top, STORE) || samePath(top, HOME)) return null;
  const common = path.resolve(top, git(['rev-parse', '--git-common-dir'], { cwd: top }).out);
  const mainRoot = path.basename(common) === '.git' ? path.dirname(common) : top;
  const key = projectKey(top);
  const proj = path.join(STORE, 'projects', ...key.split('/'));
  const memDir = path.join(proj, 'memory');
  const hoDir = path.join(proj, 'handoffs');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(hoDir, { recursive: true });
  const localWins = m.role === 'primary';

  // Memory: point Claude Code at the store with autoMemoryDirectory (git-ignored local settings).
  const localSettingsRel = '.claude/settings.local.json';
  const localSettings = path.join(top, localSettingsRel);
  const ls = readJson(localSettings, {});
  if (!isObj(ls)) log(`${key}: ${localSettings} is not valid JSON; memory not redirected`);
  else if (!samePath(ls.autoMemoryDirectory || '', memDir)) {
    ls.autoMemoryDirectory = slash(memDir);
    writeJson(localSettings, ls);
    excludeInRepo(top, common, localSettingsRel);
  }
  // Copy in memory Claude wrote to the default per-machine folder (first run in a repo,
  // or a session that started before autoMemoryDirectory was set).
  for (const root of new Set([mainRoot, top])) {
    const def = path.join(CLAUDE_DIR, 'projects', encodeProjectDir(root), 'memory');
    if (!fs.existsSync(def)) continue;
    const markerFile = path.join(def, '.samepage-migrated');
    const since = fs.existsSync(markerFile) ? fs.statSync(markerFile).mtimeMs : 0;
    const n = mergeTree(def, memDir, { localWins, newerThan: since });
    fs.writeFileSync(markerFile, `Copied into ${slash(memDir)} by samepage. Claude now reads memory from there.\n`);
    if (n) log(`${key}: copied ${n} memory file(s) from ${def}`);
  }

  // Handoffs: knowledge/handoffs becomes a link into the store.
  const hoRel = 'knowledge/handoffs';
  const hoLocal = path.join(top, hoRel);
  const usesHandoffs = fs.existsSync(hoLocal) || isLink(hoLocal) || fs.readdirSync(hoDir).length > 0;
  if (usesHandoffs && !(isLink(hoLocal) && samePath(linkTarget(hoLocal), hoDir))) {
    if (isLink(hoLocal)) removeLink(hoLocal);
    else if (fs.existsSync(hoLocal)) {
      mergeTree(hoLocal, hoDir, { localWins });
      // Back up outside the repo so private handoffs can never be committed by accident.
      log(`${key}: old handoffs backed up to ${backup(hoLocal, `handoffs-${key.replace('/', '__')}`)}`);
      fs.rmSync(hoLocal, { recursive: true, force: true });
    }
    excludeInRepo(top, common, hoRel);
    makeDirLink(hoLocal, hoDir);
  }

  const mfile = path.join(STORE, 'machines', `${m.host}.json`);
  const info = readJson(mfile, null) || { host: m.host, role: m.role, os: process.platform, projects: {} };
  info.projects ||= {};
  if (info.projects[key] !== slash(top) || info.role !== m.role) {
    info.projects[key] = slash(top);
    info.role = m.role;
    writeJson(mfile, sortDeep(info));
  }
  return key;
}

// MEMORY.md must list every memory file once, and nothing that no longer exists.
function fixIndexes() {
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      if (e.name === 'memory') fixIndex(p); else walk(p);
    }
  };
  walk(path.join(STORE, 'projects'));
}

function fixIndex(dir) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'MEMORY.md');
  const indexFile = path.join(dir, 'MEMORY.md');
  if (!files.length && !fs.existsSync(indexFile)) return;
  const original = fs.existsSync(indexFile) ? fs.readFileSync(indexFile, 'utf8') : '';
  const seen = new Set();
  const body = original.replace(/\s+$/, '');
  const lines = (body ? body.split(/\r?\n/) : []).filter((line) => {
    // Only plain file names are memory entries; leave URLs and sub-paths alone.
    const target = line.match(/\]\(([^)/:]+\.md)\)/)?.[1];
    if (!target) return true;
    if (!files.includes(target) || seen.has(target)) return false;
    seen.add(target);
    return true;
  });
  for (const f of files.filter((x) => !seen.has(x)).sort()) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const name = text.match(/^name:\s*(.+)$/m)?.[1]?.trim() || f.replace(/\.md$/, '');
    const desc = text.match(/^description:\s*(.+)$/m)?.[1]?.trim() || '';
    lines.push(`- [${name}](${f})${desc ? ` — ${desc}` : ''}`);
  }
  const next = lines.join('\n') + '\n';
  if (next !== original) fs.writeFileSync(indexFile, next);
}

// ---------- the sync itself ----------

function resolveConflicts(side) {
  const stage = side === 'ours' ? '2' : '3';
  const files = git(['diff', '--name-only', '--diff-filter=U']).out.split('\n').filter(Boolean);
  for (const f of files) {
    const stages = git(['ls-files', '-u', '--', f]).out.split('\n').map((l) => l.split(/\s+/)[2]);
    if (stages.includes(stage)) { git(['checkout', `--${side}`, '--', f]); git(['add', '--', f]); } else git(['rm', '-q', '--', f]);
  }
  return files;
}

// A line-level merge can leave valid hunks that add up to broken JSON: fall back to the winner's copy.
function repairJson(winnerRef) {
  for (const f of git(['ls-files', '*.json']).out.split('\n').filter(Boolean)) {
    if (readJson(path.join(STORE, f), undefined) !== undefined) continue;
    const r = git(['show', `${winnerRef}:${f}`], { allowFail: true });
    if (r.ok) fs.writeFileSync(path.join(STORE, f), r.out + '\n');
    log(`repaired ${f} from ${winnerRef}`);
  }
}

function ensureRepoFiles() {
  const ignore = ['.machine.json', '.state.json', '.lock/', '.sync.log', 'global/skills/synced/', 'node_modules/'];
  const gi = path.join(STORE, '.gitignore');
  const cur = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  const missing = ignore.filter((l) => !cur.split(/\r?\n/).includes(l));
  if (missing.length) fs.writeFileSync(gi, `${cur.replace(/\s*$/, cur ? '\n' : '')}${missing.join('\n')}\n`);
  const ga = path.join(STORE, '.gitattributes');
  if (!fs.existsSync(ga)) fs.writeFileSync(ga, '* text=auto eol=lf\n');
  const readme = path.join(STORE, 'README.md');
  if (PLUGIN_MODE && !fs.existsSync(readme)) {
    fs.writeFileSync(readme, `# samepage data

Private data for [samepage](https://github.com/kuldeep-jadeja/samepage): Claude Code memory, handoffs, shared settings, skills and CLAUDE.md for your machines.

**Keep this repository private.** It holds what Claude remembers about your projects.

| Folder | What |
| :-- | :-- |
| \`projects/<owner>/<repo>/memory/\` | Claude's memory for that repo |
| \`projects/<owner>/<repo>/handoffs/\` | \`knowledge/handoffs\` for that repo |
| \`global/CLAUDE.md\` | Instructions for every project, on every machine (edit freely) |
| \`global/settings.shared.json\` | The shared part of \`~/.claude/settings.json\` |
| \`global/skills/\` | Your own skills |
| \`machines/\` | Which machine is primary, and where each repo lives on it |
`);
  }
}

function sync(m, { exportLocal = true, push = true, fetchTimeout = 20000 } = {}) {
  const host = m.host;
  ensureRepoFiles();
  if (exportLocal) exportSettings();
  fixIndexes();
  commitAll(`sync: ${host} ${now()}`);

  const hasRemote = git(['remote'], { allowFail: true }).out.split('\n').includes('origin');
  if (!hasRemote) { importSettings(); return { offline: true, reason: 'no remote' }; }

  const fetched = git(['fetch', '-q', 'origin'], { timeout: fetchTimeout, allowFail: true });
  if (!fetched.ok) { log(`fetch failed (offline?): ${fetched.err}`); importSettings(); return { offline: true, reason: fetched.err }; }

  let pulled = 0;
  let conflicts = [];
  const remoteRef = `origin/${BRANCH}`;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = mergeRemote(m, remoteRef);
    pulled += r.pulled;
    conflicts = conflicts.concat(r.conflicts);
    const hasRemoteBranch = git(['rev-parse', '-q', '--verify', remoteRef], { allowFail: true }).ok;
    const ahead = hasRemoteBranch ? Number(git(['rev-list', '--count', `${remoteRef}..HEAD`]).out) : 1;
    if (!ahead) break;
    if (!push) { spawnBackground('push'); break; }
    const pushed = git(['push', '-q', '-u', 'origin', `HEAD:${BRANCH}`], { timeout: 60000, allowFail: true });
    if (pushed.ok) { writeState({ lastPush: Date.now() }); break; }
    log(`push failed (attempt ${attempt}): ${pushed.err}`);
    // Rejected because the other machine pushed meanwhile: fetch, merge again, retry once.
    if (attempt === 1 && !git(['fetch', '-q', 'origin'], { timeout: 20000, allowFail: true }).ok) break;
  }
  const changed = importSettings();
  writeState({ lastSync: Date.now() });
  return { pulled, conflicts, settingsChanged: changed };
}

function mergeRemote(m, remoteRef) {
  const host = m.host;
  let pulled = 0;
  let conflicts = [];
  if (git(['rev-parse', '-q', '--verify', remoteRef], { allowFail: true }).ok) {
    pulled = Number(git(['rev-list', '--count', `HEAD..${remoteRef}`]).out) || 0;
    if (pulled) {
      const side = prefSide(m);
      const before = git(['rev-parse', 'HEAD'], { allowFail: true }).out;
      const merged = git([...who(), 'merge', '-q', '--no-edit', '-X', side, '-m', `merge: ${host} ${now()}`, remoteRef], { allowFail: true });
      if (!merged.ok) {
        conflicts = resolveConflicts(side);
        if (!conflicts.length) {
          git(['merge', '--abort'], { allowFail: true });
          throw new Error(`merge failed: ${merged.err}`);
        }
        log(`merge conflicts resolved for ${m.role} (${side}): ${conflicts.join(', ')}`);
        commitAll(`merge: ${host} ${now()} (${m.role} wins)`);
      }
      repairJson(side === 'ours' ? before : remoteRef);
      fixIndexes();
      commitAll(`sync: ${host} fix-ups after merge`);
    }
  }
  return { pulled, conflicts };
}

// ---------- commands ----------

function readHookInput() {
  if (process.stdin.isTTY) return {};
  try { return JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return {}; }
}

function spawnBackground(sub) {
  const child = spawn(process.execPath, [SCRIPT, sub], { detached: true, stdio: 'ignore', windowsHide: true, cwd: STORE });
  child.unref();
}

const commands = {
  setup(args) {
    const role = args.includes('--primary') ? 'primary' : args.includes('--secondary') ? 'secondary' : null;
    if (!role) throw new Error('Pass --primary (main machine, wins conflicts) or --secondary.');
    const remoteIdx = args.indexOf('--remote');
    const remoteUrl = remoteIdx >= 0 ? args[remoteIdx + 1] : null;
    const projects = args.flatMap((a, i) => (args[i - 1] === '--project' ? [a] : []));
    if (remoteUrl) assertPrivateRemote(remoteUrl, args.includes('--allow-public'));
    if (!fs.existsSync(path.join(STORE, '.git'))) {
      const empty = !fs.existsSync(STORE) || !fs.readdirSync(STORE).length;
      if (remoteUrl && empty) {
        // Joining: start from the remote's history (an empty remote clones fine too).
        const r = spawnSync('git', ['clone', '-q', remoteUrl, STORE], { encoding: 'utf8', timeout: 120000, env: GIT_ENV, windowsHide: true });
        if (r.status !== 0) throw new Error(`git clone ${remoteUrl} failed: ${(r.stderr || '').trim()}`);
        if (!git(['rev-parse', '-q', '--verify', 'HEAD'], { allowFail: true }).ok) git(['checkout', '-q', '-b', BRANCH], { allowFail: true });
      } else {
        fs.mkdirSync(STORE, { recursive: true });
        git(['init', '-q', '-b', BRANCH]);
      }
    }
    if (PLUGIN_MODE) writeJson(POINTER, { store: slash(STORE) });
    git(['config', 'core.autocrlf', 'false']);
    ensureRepoFiles();
    if (remoteIdx >= 0) {
      const url = args[remoteIdx + 1];
      if (git(['remote'], { allowFail: true }).out.split('\n').includes('origin')) git(['remote', 'set-url', 'origin', url]);
      else git(['remote', 'add', 'origin', url]);
    }
    // A fresh `git init` can't merge a remote that already has history: clone instead.
    if (git(['remote'], { allowFail: true }).out.split('\n').includes('origin')
      && git(['fetch', '-q', 'origin'], { timeout: 30000, allowFail: true }).ok
      && git(['rev-parse', '-q', '--verify', `origin/${BRANCH}`], { allowFail: true }).ok
      && !git(['merge-base', 'HEAD', `origin/${BRANCH}`], { allowFail: true }).ok) {
      throw new Error(`The remote already has history this folder doesn't share. Delete ${STORE}, then: git clone <url> ${homeRel(STORE)} and run setup again.`);
    }
    const m ={ role, host: (process.env.SAMEPAGE_HOST || os.hostname()).toLowerCase(), setupAt: now() };
    writeJson(MACHINE_FILE, m);

    if (fs.existsSync(SETTINGS)) backup(SETTINGS, 'settings.json');
    // A secondary joining an existing store takes the shared state first.
    const storeHasSettings = fs.existsSync(SHARED_SETTINGS);
    if (role === 'secondary' && storeHasSettings) sync(m, { exportLocal: false });

    const localWins = role === 'primary';
    setupClaudeMd({ localWins });
    syncSkills({ localWins });
    const linked = [];
    for (const p of [...projects, process.cwd()]) {
      const key = linkProject(path.resolve(p), m);
      if (key && !linked.includes(key)) linked.push(key);
    }
    installHooks();
    // Primary joining: keep the union of both machines' settings, this machine winning clashes.
    if (role === 'primary') mergeSettingsIntoStore();
    const result = sync(m, { exportLocal: !storeHasSettings });
    console.log(`samepage set up on ${m.host} as ${role}.`);
    console.log(`Projects linked: ${linked.join(', ') || '(none; each repo links itself the first time Claude starts in it)'}`);
    console.log(result.offline ? `Not pushed: ${result.reason}` : `Synced with origin (pulled ${result.pulled} commit(s)).`);
  },

  // SessionStart hook: link this repo, pull, and apply shared settings.
  start() {
    const input = readHookInput();
    if (!fs.existsSync(MACHINE_FILE)) {
      // Installed but not set up: tell Claude once a day, so it can offer /samepage:setup.
      const nudge = path.join(CLAUDE_DIR, '.samepage-nudged');
      const today = new Date().toISOString().slice(0, 10);
      if (PLUGIN_MODE && (fs.existsSync(nudge) ? fs.readFileSync(nudge, 'utf8') : '') !== today) {
        fs.writeFileSync(nudge, today);
        console.log('samepage is installed but not set up on this machine, so memory and settings are not syncing. If the user wants that, suggest /samepage:setup once.');
      }
      return;
    }
    const m = machine();
    // Don't wait: a busy lock means a sync is already running, and the session shouldn't stall.
    const release = lock(0);
    if (!release) { log('start: another sync is running, skipped'); return; }
    try {
      linkProject(input.cwd || process.cwd(), m);
      syncSkills({ localWins: m.role === 'primary' });
      const r = sync(m, { push: false, fetchTimeout: 8000 });
      log(`start: pulled ${r.pulled ?? 0}${r.offline ? ' (offline)' : ''}`);
    } finally { release(); }
  },

  // SessionEnd hook: push in the background so exiting Claude stays instant.
  // `/clear` ends one session and starts another at once; the Stop hook covers it.
  end() {
    if (readHookInput().reason !== 'clear' && fs.existsSync(MACHINE_FILE)) spawnBackground('push');
  },

  // Stop hook (async): push at most every 15 minutes, for sessions left open all day.
  stop() {
    readHookInput();
    if (!fs.existsSync(MACHINE_FILE)) return;
    if (Date.now() - (readState().lastPush || 0) < STOP_PUSH_EVERY_MS) return;
    if (fs.existsSync(LOCK_DIR)) return;
    writeState({ lastPush: Date.now() });
    spawnBackground('push');
  },

  push() {
    const m = machine();
    const release = lock(60000);
    if (!release) { log('push: lock busy, skipped'); return; }
    try {
      syncSkills({ localWins: m.role === 'primary' });
      const r = sync(m);
      log(`push: pulled ${r.pulled ?? 0}${r.offline ? ' (offline)' : ''}`);
    } finally { release(); }
  },

  // Manual sync from a terminal.
  now() {
    const m = machine();
    const release = lock(60000);
    if (!release) throw new Error('Another sync is running; try again in a minute.');
    try {
      linkProject(process.cwd(), m);
      syncSkills({ localWins: m.role === 'primary' });
      const r = sync(m);
      console.log(r.offline ? `Saved locally, not pushed: ${r.reason}` : `Synced. Pulled ${r.pulled} commit(s)${r.conflicts?.length ? `; ${m.role} copy kept for: ${r.conflicts.join(', ')}` : ''}.`);
    } finally { release(); }
  },

  link(args) {
    const key = linkProject(path.resolve(args[0] || process.cwd()), machine());
    console.log(key ? `Linked ${key}. Restart Claude in that repo to use the synced memory.` : 'Not a git repo; nothing to link.');
  },

  status() {
    const m = machine();
    const st = readState();
    git(['fetch', '-q', 'origin'], { timeout: 20000, allowFail: true });
    const counts = git(['rev-list', '--left-right', '--count', `HEAD...origin/${BRANCH}`], { allowFail: true }).out;
    const [ahead, behind] = counts ? counts.split(/\s+/) : ['?', '?'];
    console.log(`machine: ${m.host} (${m.role})`);
    console.log(`store:   ${homeRel(STORE)}  remote: ${git(['remote', 'get-url', 'origin'], { allowFail: true }).out || '(none)'}`);
    console.log(`last sync: ${st.lastSync ? new Date(st.lastSync).toLocaleString() : 'never'}; ahead ${ahead}, behind ${behind}`);
    console.log(`uncommitted: ${git(['status', '--porcelain']).out ? 'yes' : 'no'}`);
    if (fs.existsSync(LOG_FILE)) console.log('recent log:\n' + fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').slice(-8).join('\n'));
  },

  help() {
    console.log(`samepage: sync Claude memory, handoffs, settings, skills and CLAUDE.md across machines.

  setup --primary|--secondary [--remote <git-url>] [--project <repo-dir>]...
        [--store <dir>] [--allow-public]
  now        sync this machine right now (and link the repo you are in)
  link [dir] link a repo's memory and handoffs into the store
  status     show role, last sync, ahead/behind and recent log
Hook commands (installed by setup): start, end, stop, push.`);
  },
};

const [cmd = 'help', ...rest] = process.argv.slice(2);
const isHook = ['start', 'end', 'stop', 'push'].includes(cmd);
try {
  (commands[cmd] || commands.help)(rest);
} catch (e) {
  log(`error: ${e.stack || e.message}`);
  if (!isHook) { console.error(e.message); process.exitCode = 1; }
  // Hooks always exit 0: a sync problem must never block a Claude session.
}
