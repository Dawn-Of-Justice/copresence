import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalize, categorize, hookResponse } from '../src/normalize.js';
import { SessionStore } from '../src/sessions.js';
import { Stats } from '../src/stats.js';
import { buildPresence, fmtTokens } from '../src/presence.js';
import { DEFAULTS, merge } from '../src/config.js';
import { clearVisibilityCache } from '../src/privacy.js';
import { readNewTokens } from '../src/tokens.js';
import { codexApply, codexStrip } from '../src/install.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'copresence-test-'));
const cfg = (over = {}) => { clearVisibilityCache(); return merge(DEFAULTS, over); };

function rig(start = 1_000_000_000_000) {
  let t = start;
  const now = () => t;
  const stats = new Stats(path.join(tmp(), 'stats.json'), { now, saveDelayMs: 1e9 });
  const store = new SessionStore({ stats, now });
  const feed = (agent, payload) => normalize(agent, payload).forEach((e) => store.apply(e));
  return { store, stats, feed, now, advance: (ms) => (t += ms) };
}

const claude = (hook_event_name, extra = {}) => ({ session_id: 'abc', cwd: '/home/me/secret-client', hook_event_name, ...extra });

test('categorize tool names across agents', () => {
  assert.equal(categorize('Edit'), 'edit');
  assert.equal(categorize('write_file'), 'edit');
  assert.equal(categorize('apply_patch'), 'edit');
  assert.equal(categorize('Bash'), 'run');
  assert.equal(categorize('run_shell_command'), 'run');
  assert.equal(categorize('Grep'), 'read');
  assert.equal(categorize('mcp__github__create_pr'), 'mcp');
  assert.equal(categorize('Task'), 'delegate');
  assert.equal(categorize('SomethingNew'), 'tool');
});

test('normalize Claude Code / Codex payloads', () => {
  assert.deepEqual(normalize('claude-code', claude('UserPromptSubmit', { prompt: 'hi' })).map((e) => e.kind), ['prompt']);
  const [t] = normalize('claude-code', claude('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: '/x/auth.ts', old_string: 'a' }, tool_use_id: 't1' }));
  assert.equal(t.kind, 'tool_start');
  assert.equal(t.category, 'edit');
  assert.equal(t.target, '/x/auth.ts');
  assert.deepEqual(normalize('claude-code', claude('Notification', { notification_type: 'permission_prompt' })).map((e) => e.kind), ['waiting']);
  assert.deepEqual(normalize('claude-code', claude('Notification', { notification_type: 'auth_success' })), []);
  const [p] = normalize('codex', { session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { input: '*** Begin Patch\n*** Update File: src/app.rs\n' } });
  assert.equal(p.target, 'src/app.rs');
  assert.equal(hookResponse('claude-code', {}), '');
});

test('normalize Cursor, Gemini, OpenCode payloads', () => {
  const c = { conversation_id: 'c1', workspace_roots: ['/w/proj'] };
  assert.equal(normalize('cursor', { ...c, hook_event_name: 'beforeSubmitPrompt' })[0].kind, 'prompt');
  const fe = normalize('cursor', { ...c, hook_event_name: 'afterFileEdit', file_path: '/w/proj/a.ts' })[0];
  assert.equal(fe.kind, 'file_edit');
  assert.equal(fe.cwd, '/w/proj');
  assert.equal(hookResponse('cursor', { hook_event_name: 'beforeSubmitPrompt' }), '{"continue":true}');
  assert.equal(hookResponse('cursor', { hook_event_name: 'stop' }), '{}');
  const g = normalize('gemini', { session_id: 'g', hook_event_name: 'BeforeTool', tool_name: 'run_shell_command', tool_input: { command: 'npm test' } })[0];
  assert.equal(g.category, 'run');
  assert.equal(g.command, 'npm test');
  assert.equal(normalize('opencode', { kind: 'tool_start', sessionId: 'o', tool: 'edit', input: { filePath: '/a/b.ts' } })[0].target, '/a/b.ts');
  assert.deepEqual(normalize('opencode', { kind: 'rm -rf' }), []);
});

test('presence: private by default, no project or file names', () => {
  const { store, stats, feed, now } = rig();
  feed('claude-code', claude('SessionStart', { model: 'claude-opus-5-5' }));
  feed('claude-code', claude('UserPromptSubmit'));
  feed('claude-code', claude('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: '/home/me/secret-client/auth.ts' } }));
  const { activity } = buildPresence({ sessions: store.list(), stats, config: cfg(), now: now() });
  assert.equal(activity.details, 'Claude Code · Editing code');
  assert.ok(!JSON.stringify(activity).includes('secret-client'));
  assert.ok(!JSON.stringify(activity).includes('auth.ts'));
  assert.match(activity.state, /1 file/);
  assert.equal(activity.assets.large_image, 'claude-code');
});

test('presence: public project shows project and file', () => {
  const { store, stats, feed, now } = rig();
  feed('claude-code', claude('UserPromptSubmit'));
  feed('claude-code', claude('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: '/home/me/secret-client/auth.ts' } }));
  const { activity } = buildPresence({ sessions: store.list(), stats, config: cfg({ privacy: { publicProjects: ['secret-client'] } }), now: now() });
  assert.equal(activity.details, 'Claude Code · Editing auth.ts');
  assert.match(activity.state, /In secret-client/);
});

test('presence: hidden projects are generic or invisible', () => {
  const { store, stats, feed, now } = rig();
  feed('claude-code', claude('UserPromptSubmit'));
  let r = buildPresence({ sessions: store.list(), stats, config: cfg({ privacy: { hiddenProjects: ['secret-client'] } }), now: now() });
  assert.equal(r.activity.details, 'Coding');
  assert.equal(r.activity.assets.large_image, 'copresence');
  r = buildPresence({ sessions: store.list(), stats, config: cfg({ privacy: { hiddenProjects: ['/home/me'], hiddenMode: 'invisible' } }), now: now() });
  assert.equal(r.activity, null);
});

test('presence: waiting, tests, autopilot, idle clear', () => {
  const { store, stats, feed, now, advance } = rig();
  const config = cfg();
  feed('claude-code', claude('UserPromptSubmit'));
  feed('claude-code', claude('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'npx vitest run' } }));
  let r = buildPresence({ sessions: store.list(), stats, config, now: now() });
  assert.equal(r.activity.details, 'Claude Code · Running tests');
  assert.equal(r.nextChangeAt, store.list()[0].turnStartedAt + 5 * 60_000); // wakes exactly when autopilot flips
  advance(6 * 60_000);
  r = buildPresence({ sessions: store.list(), stats, config, now: now() });
  assert.match(r.activity.state, /Autonomous/);
  feed('claude-code', claude('Notification', { notification_type: 'permission_prompt' }));
  r = buildPresence({ sessions: store.list(), stats, config, now: now() });
  assert.equal(r.activity.details, 'Claude Code · Waiting for approval');
  feed('claude-code', claude('Stop'));
  r = buildPresence({ sessions: store.list(), stats, config, now: now() });
  assert.equal(r.activity.details, 'Claude Code · Idle · waiting for input');
  assert.ok(Number.isFinite(r.nextChangeAt));
  advance(21 * 60_000);
  r = buildPresence({ sessions: store.list(), stats, config, now: now() });
  assert.equal(r.activity, null);
  assert.ok(stats.today().agentMs >= 6 * 60_000);
  assert.equal(stats.today().prompts, 1);
});

test('presence: several agents → count + deterministic rotation; waiting wins', () => {
  const { store, stats, feed, now } = rig();
  const config = cfg();
  feed('claude-code', claude('UserPromptSubmit'));
  feed('codex', { session_id: 'x', cwd: '/p', hook_event_name: 'UserPromptSubmit' });
  feed('gemini', { session_id: 'g', cwd: '/q', hook_event_name: 'BeforeAgent' });
  const r = buildPresence({ sessions: store.list(), stats, config, now: now() });
  assert.match(r.activity.state, /\+2 agents active/);
  assert.equal(r.nextChangeAt % 20_000, 0);
  feed('gemini', { session_id: 'g', cwd: '/q', hook_event_name: 'Notification', notification_type: 'ToolPermission' });
  const w = buildPresence({ sessions: store.list(), stats, config, now: now() });
  assert.equal(w.activity.details, 'Gemini CLI · Waiting for approval');
});

test('stats: git commits / PRs from shell commands, streak', () => {
  const { stats, feed } = rig();
  feed('claude-code', claude('UserPromptSubmit'));
  feed('claude-code', claude('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'git add -A && git commit -m "x"' } }));
  feed('claude-code', claude('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'gh pr create --fill' } }));
  assert.equal(stats.today().commits, 1);
  assert.equal(stats.today().prs, 1);
  assert.equal(stats.streak(), 1);
});

test('Cursor (finished-tools only) still shows the last action', () => {
  const { store, stats, feed, now } = rig();
  const c = { conversation_id: 'c1', workspace_roots: ['/w/proj'] };
  feed('cursor', { ...c, hook_event_name: 'beforeSubmitPrompt' });
  feed('cursor', { ...c, hook_event_name: 'postToolUse', tool_name: 'Shell', tool_input: { command: 'cargo build' } });
  const r = buildPresence({ sessions: store.list(), stats, config: cfg(), now: now() });
  assert.equal(r.activity.details, 'Cursor · Building');
});

test('tokens: incremental, deduped per message id, skips history', async () => {
  const f = path.join(tmp(), 't.jsonl');
  const line = (id, i, o) => JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: i, output_tokens: o, cache_read_input_tokens: 99999 } } });
  fs.writeFileSync(f, line('old', 1000, 1000) + '\n');
  const cur = { offset: fs.statSync(f).size, lastId: null, partial: '' };
  fs.appendFileSync(f, [line('m1', 10, 5), line('m1', 10, 5), line('m2', 3, 2)].join('\n') + '\n');
  assert.equal(await readNewTokens(f, cur), 20);
  fs.appendFileSync(f, line('m3', 1, 1)); // partial line (no newline yet)
  assert.equal(await readNewTokens(f, cur), 0);
  fs.appendFileSync(f, '\n');
  assert.equal(await readNewTokens(f, cur), 2);
  assert.equal(fmtTokens(1_234_567), '1.2M');
});

test('codex config.toml: add + remove round-trips and respects existing [features]', () => {
  const original = 'model = "gpt"\nnotify = ["x"]\n\n[features]\nweb_search = true\n\n[desktop]\nfoo = "bar"\n';
  const { text } = codexApply(original);
  assert.match(text, /\[features\]\nhooks = true # copresence\nweb_search = true/);
  assert.equal((text.match(/^\[features\]/gm) || []).length, 1);
  assert.match(text, /\[\[hooks\.PreToolUse\.hooks\]\]\ntype = "command"\ncommand = '.*fast codex'\nasync = true/);
  assert.equal(codexApply(text).text, text, 'idempotent');
  assert.equal(codexStrip(text), original);

  const bare = 'model = "gpt"\n';
  const a = codexApply(bare).text;
  assert.match(a, /\[features\] # copresence\nhooks = true # copresence/);
  assert.equal(codexStrip(a), bare);
  assert.throws(() => codexApply('[hooks]\nPreToolUse = []\n'), /already has a \[hooks\] table/);
});
