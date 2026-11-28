// Installs / removes copresence hooks for each agent. Every change is backed up first, only our own
// entries are ever touched, and re-running is idempotent.
//
// Cost per event, cheapest first:
//   Claude Code tool events → native HTTP hooks (no process at all)
//   other agents' tool events → `curl` via a tiny shim (~10ms, no Node)
//   session start / prompt → Node hook client (wakes the daemon if it is asleep)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { FILES, HOST, HOOK_PATH, CLI_PATH, resolvePort } from './paths.js';
import { OPENCODE_PLUGIN } from './opencode-plugin.js';

const win = process.platform === 'win32';
const MARK = 'copresence';

const home = () => process.env.COPRESENCE_AGENT_HOME || os.homedir();
export const AGENT_PATHS = {
  'claude-code': () => ({ dir: path.join(home(), '.claude'), file: path.join(home(), '.claude', 'settings.json') }),
  codex: () => {
    const dir = process.env.COPRESENCE_AGENT_HOME ? path.join(home(), '.codex') : (process.env.CODEX_HOME || path.join(home(), '.codex'));
    return { dir, file: path.join(dir, 'config.toml') };
  },
  cursor: () => ({ dir: path.join(home(), '.cursor'), file: path.join(home(), '.cursor', 'hooks.json') }),
  gemini: () => ({ dir: path.join(home(), '.gemini'), file: path.join(home(), '.gemini', 'settings.json') }),
  opencode: () => {
    const cfg = process.env.COPRESENCE_AGENT_HOME ? path.join(home(), '.config') : (process.env.XDG_CONFIG_HOME || path.join(home(), '.config'));
    return { dir: path.join(cfg, 'opencode'), file: path.join(cfg, 'opencode', 'plugins', 'copresence.js') };
  },
};
export const AGENT_IDS = Object.keys(AGENT_PATHS);

export function detectAgents() {
  return AGENT_IDS.filter((a) => fs.existsSync(AGENT_PATHS[a]().dir));
}

// ---------- shim ----------

function hasCurl() {
  if (win) return fs.existsSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe'));
  return spawnSync('curl', ['--version'], { stdio: 'ignore' }).status === 0;
}

const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function shimPath() {
  return path.join(FILES.binDir, win ? 'copresence-hook.cmd' : 'copresence-hook');
}

export function shimContent(port = resolvePort(), curl = hasCurl()) {
  const url = `http://${HOST}:${port}/v1/hook/`;
  if (win) {
    const fast = curl
      ? `curl.exe -s -m 2 --connect-timeout 0.3 -H "Content-Type: application/json" --data-binary @- "${url}%~2" 2>nul || echo {}`
      : `"${process.execPath}" "${HOOK_PATH}" %2`;
    return ['@echo off', 'rem managed by copresence', 'if "%~1"=="fast" goto fast',
      `"${process.execPath}" "${HOOK_PATH}" %2`, 'exit /b 0', ':fast', fast, 'exit /b 0', ''].join('\r\n');
  }
  const fast = curl
    ? `curl -s -m 2 --connect-timeout 0.3 -H 'Content-Type: application/json' --data-binary @- "${url}$2" 2>/dev/null || echo '{}'`
    : `${sq(process.execPath)} ${sq(HOOK_PATH)} "$2"`;
  return ['#!/bin/sh', '# managed by copresence', 'if [ "$1" = "fast" ]; then', `  ${fast}`, '  exit 0', 'fi',
    `exec ${sq(process.execPath)} ${sq(HOOK_PATH)} "$2"`, ''].join('\n');
}

function writeShim() {
  fs.mkdirSync(FILES.binDir, { recursive: true });
  fs.writeFileSync(shimPath(), shimContent(), { mode: 0o755 });
}

/** flavor: 'powershell' (Cursor on Windows), 'any' (unknown shell) */
function shimCmd(mode, agent, flavor = 'any') {
  const p = shimPath();
  if (!win) return `${sq(p)} ${mode} ${agent}`;
  if (flavor === 'powershell') return `& '${p.replace(/'/g, "''")}' ${mode} ${agent}`;
  return /\s/.test(p) ? `"${p}" ${mode} ${agent}` : `${p} ${mode} ${agent}`;
}

// ---------- file helpers ----------

function backup(file) {
  if (!fs.existsSync(file)) return null;
  fs.mkdirSync(FILES.backups, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(FILES.backups, `${path.basename(path.dirname(file))}-${path.basename(file)}-${stamp}`);
  fs.copyFileSync(file, dest);
  return dest;
}

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return structuredClone(fallback);
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return structuredClone(fallback);
  try { return JSON.parse(text); } catch {
    throw new Error(`${file} is not plain JSON (comments?) — not touching it. Add the hooks by hand; see README.`);
  }
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.copresence-tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

const isOurs = (entry) => JSON.stringify(entry).includes(MARK);

/** Remove our groups from a `{ hooks: { Event: [group...] } }` object. */
function stripHooks(obj) {
  if (!obj?.hooks || typeof obj.hooks !== 'object') return obj;
  for (const [ev, groups] of Object.entries(obj.hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter((g) => !isOurs(g));
    if (kept.length) obj.hooks[ev] = kept; else delete obj.hooks[ev];
  }
  return obj;
}

// ---------- per-agent plans ----------

function claudePlan(port) {
  const ensure = { hooks: [{ type: 'command', command: process.execPath, args: [HOOK_PATH, 'claude-code', `--${MARK}`], timeout: 5 }] };
  const httpHook = { hooks: [{ type: 'http', url: `http://${HOST}:${port}/v1/hook/claude-code?by=${MARK}`, timeout: 2 }] };
  const events = {};
  for (const e of ['SessionStart', 'UserPromptSubmit']) events[e] = ensure;
  for (const e of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Notification', 'Stop', 'StopFailure',
    'SubagentStart', 'SubagentStop', 'PreCompact', 'SessionEnd']) events[e] = httpHook;
  return events;
}

function cursorPlan() {
  const ps = win ? 'powershell' : 'any';
  const events = {};
  for (const e of ['sessionStart', 'beforeSubmitPrompt']) events[e] = { command: shimCmd('ensure', 'cursor', ps), timeout: 5 };
  // observe-only events: no permission semantics, so a slow or failed hook can never block Cursor
  for (const e of ['postToolUse', 'postToolUseFailure', 'afterFileEdit', 'preCompact', 'stop', 'sessionEnd']) {
    events[e] = { command: shimCmd('fast', 'cursor', ps), timeout: 3 };
  }
  return events;
}

function geminiPlan() {
  const mk = (mode, matcher) => ({ ...(matcher ? { matcher } : {}),
    hooks: [{ name: MARK, type: 'command', command: shimCmd(mode, 'gemini'), timeout: mode === 'ensure' ? 5000 : 3000 }] });
  return {
    SessionStart: mk('ensure'), BeforeAgent: mk('ensure'),
    BeforeTool: mk('fast', '*'), AfterTool: mk('fast', '*'),
    AfterAgent: mk('fast'), Notification: mk('fast'), PreCompress: mk('fast'), SessionEnd: mk('fast'),
  };
}

const CODEX_BEGIN = `# >>> ${MARK} hooks (managed by \`copresence install\`; remove with \`copresence uninstall\`) >>>`;
const CODEX_END = `# <<< ${MARK} hooks <<<`;

function tomlStr(s) {
  return s.includes("'") ? JSON.stringify(s) : `'${s}'`;
}

function codexBlock() {
  const lines = [CODEX_BEGIN];
  const add = (ev, mode) => {
    lines.push(`[[hooks.${ev}]]`, `[[hooks.${ev}.hooks]]`, 'type = "command"', `command = ${tomlStr(shimCmd(mode, 'codex'))}`);
    if (mode === 'fast') lines.push('async = true');
    lines.push('');
  };
  for (const e of ['SessionStart', 'UserPromptSubmit']) add(e, 'ensure');
  for (const e of ['PreToolUse', 'PostToolUse', 'Stop', 'Interrupt', 'SubagentStart', 'SubagentStop', 'PreCompact', 'SessionEnd']) add(e, 'fast');
  lines.pop();
  lines.push(CODEX_END);
  return lines.join('\n');
}

export function codexStrip(text) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  let lines = text.split(/\r?\n/);
  const b = lines.indexOf(CODEX_BEGIN);
  const e = lines.indexOf(CODEX_END);
  if (b >= 0 && e > b) {
    const start = b > 0 && !lines[b - 1].trim() ? b - 1 : b;
    lines.splice(start, e - start + 1);
  }
  lines = lines.filter((l) => !/^\s*hooks\s*=\s*true\s*#\s*copresence\s*$/.test(l));
  // drop a [features] header we added, but only if nothing else lives under it
  const fi = lines.findIndex((l) => /^\s*\[features\]\s*#\s*copresence\s*$/.test(l));
  if (fi >= 0) {
    let j = fi + 1;
    while (j < lines.length && !/^\s*\[/.test(lines[j]) && !lines[j].trim()) j++;
    if (j >= lines.length || /^\s*\[/.test(lines[j])) {
      const start = fi > 0 && !lines[fi - 1].trim() ? fi - 1 : fi;
      lines.splice(start, j - start);
    }
  }
  const out = lines.join(nl);
  return text.trim() ? out.replace(/\s*$/, '') + nl : out;
}

export function codexApply(text) {
  if (/^\s*\[hooks\]\s*(#.*)?$/m.test(text)) {
    throw new Error('config.toml already has a [hooks] table — add the copresence hooks to it by hand (see README).');
  }
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  let out = codexStrip(text);
  const warnings = [];
  const lines = out.split(/\r?\n/);
  const fi = lines.findIndex((l) => /^\s*\[features\]\s*(#.*)?$/.test(l));
  if (fi >= 0) {
    let end = fi + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
    const hk = lines.slice(fi + 1, end).find((l) => /^\s*hooks\s*=/.test(l));
    if (!hk) lines.splice(fi + 1, 0, `hooks = true # ${MARK}`);
    else if (/=\s*false/.test(hk)) warnings.push('Codex hooks are disabled ([features] hooks = false). Set it to true for live status.');
    out = lines.join(nl);
  } else if (!/^\s*features\.hooks\s*=\s*true/m.test(out)) {
    out = out.replace(/\s*$/, '') + `${nl}${nl}[features] # ${MARK}${nl}hooks = true # ${MARK}`;
  }
  out = out.replace(/\s*$/, '') + nl + nl + codexBlock().split('\n').join(nl) + nl;
  return { text: out, warnings };
}

// ---------- install / uninstall ----------

function opencodePlugin(port) {
  return OPENCODE_PLUGIN
    .replace('__URL__', JSON.stringify(`http://${HOST}:${port}/v1/hook/opencode`))
    .replace('__NODE__', JSON.stringify(process.execPath))
    .replace('__CLI__', JSON.stringify(CLI_PATH));
}

/** Returns { agent, file, changed, backup, warnings } */
export function installAgent(agent, { dryRun = false, port = resolvePort() } = {}) {
  const { file } = AGENT_PATHS[agent]();
  const warnings = [];
  let next;
  if (agent === 'claude-code') {
    const obj = stripHooks(readJson(file, {}));
    obj.hooks ||= {};
    for (const [ev, group] of Object.entries(claudePlan(port))) (obj.hooks[ev] ||= []).push(group);
    next = JSON.stringify(obj, null, 2) + '\n';
  } else if (agent === 'cursor') {
    const obj = stripHooks(readJson(file, { version: 1, hooks: {} }));
    obj.version ||= 1;
    obj.hooks ||= {};
    for (const [ev, h] of Object.entries(cursorPlan())) (obj.hooks[ev] ||= []).push(h);
    next = JSON.stringify(obj, null, 2) + '\n';
  } else if (agent === 'gemini') {
    const obj = stripHooks(readJson(file, {}));
    obj.hooks ||= {};
    for (const [ev, group] of Object.entries(geminiPlan())) (obj.hooks[ev] ||= []).push(group);
    next = JSON.stringify(obj, null, 2) + '\n';
  } else if (agent === 'codex') {
    const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const r = codexApply(cur);
    next = r.text;
    warnings.push(...r.warnings);
  } else if (agent === 'opencode') {
    next = opencodePlugin(port);
  } else {
    throw new Error(`unknown agent: ${agent}`);
  }
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const changed = cur !== next;
  let bak = null;
  if (!dryRun && changed) {
    if (agent !== 'opencode') bak = backup(file);
    writeAtomic(file, next);
  }
  return { agent, file, changed, backup: bak, warnings, preview: dryRun ? next : undefined };
}

export function uninstallAgent(agent) {
  const { file } = AGENT_PATHS[agent]();
  if (!fs.existsSync(file)) return { agent, file, changed: false };
  const cur = fs.readFileSync(file, 'utf8');
  if (!cur.includes(MARK)) return { agent, file, changed: false };
  if (agent === 'opencode') { fs.unlinkSync(file); return { agent, file, changed: true }; }
  let next;
  if (agent === 'codex') next = codexStrip(cur);
  else {
    const obj = stripHooks(JSON.parse(cur));
    if (obj.hooks && !Object.keys(obj.hooks).length && agent !== 'cursor') delete obj.hooks;
    next = JSON.stringify(obj, null, 2) + '\n';
  }
  const bak = backup(file);
  writeAtomic(file, next);
  return { agent, file, changed: true, backup: bak };
}

export function isInstalled(agent) {
  try { return fs.readFileSync(AGENT_PATHS[agent]().file, 'utf8').includes(MARK); } catch { return false; }
}

export function install({ only, dryRun = false } = {}) {
  const agents = only?.length ? only : detectAgents();
  if (!dryRun) writeShim();
  const results = [];
  for (const a of agents) {
    try { results.push(installAgent(a, { dryRun })); } catch (e) { results.push({ agent: a, error: e.message }); }
  }
  return { agents, results, shim: shimPath(), curl: hasCurl() };
}

export function uninstall({ only } = {}) {
  const agents = only?.length ? only : AGENT_IDS;
  const results = [];
  for (const a of agents) {
    try { results.push(uninstallAgent(a)); } catch (e) { results.push({ agent: a, error: e.message }); }
  }
  return results;
}
