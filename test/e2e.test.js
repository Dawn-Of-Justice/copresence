// End-to-end: real daemon process + fake Discord IPC server + real hook client + installer + crew relay.
// Never touches the real Discord, real ~/.copresence or real agent configs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'copresence-e2e-'));
const PORT = 47000 + Math.floor(Math.random() * 900);
const pipe = process.platform === 'win32'
  ? `\\\\?\\pipe\\copresence-test-${process.pid}`
  : path.join(tmp, 'discord-ipc-test');
const env = { ...process.env, COPRESENCE_HOME: path.join(tmp, 'home'), COPRESENCE_PORT: String(PORT),
  COPRESENCE_DISCORD_IPC_PATH: pipe, COPRESENCE_AGENT_HOME: path.join(tmp, 'agents') };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

fs.mkdirSync(env.COPRESENCE_HOME, { recursive: true });
fs.writeFileSync(path.join(env.COPRESENCE_HOME, 'config.json'), JSON.stringify({
  discord: { clientId: '123456789012345678' }, presence: { minUpdateSeconds: 0 },
}));

// ---- fake Discord ----
const activities = [];
let handshake = null;
const discord = net.createServer((sock) => {
  let buf = Buffer.alloc(0);
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 8) {
      const op = buf.readUInt32LE(0); const len = buf.readUInt32LE(4);
      if (buf.length < 8 + len) break;
      const msg = JSON.parse(buf.subarray(8, 8 + len).toString()); buf = buf.subarray(8 + len);
      if (op === 0) {
        handshake = msg;
        const body = Buffer.from(JSON.stringify({ cmd: 'DISPATCH', evt: 'READY', data: { user: { id: '1', username: 'tester' } } }));
        const h = Buffer.alloc(8); h.writeUInt32LE(1, 0); h.writeUInt32LE(body.length, 4);
        sock.write(Buffer.concat([h, body]));
      } else if (op === 1 && msg.cmd === 'SET_ACTIVITY') activities.push(msg.args.activity ?? null);
    }
  });
  sock.on('error', () => {});
});
await new Promise((r) => discord.listen(pipe, r));

async function hookCli(agent, payload) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(root, 'src', 'hook.js'), agent], { env });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
    p.stdin.end(JSON.stringify(payload));
  });
}

async function post(agent, payload) {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/hook/${agent}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  return r.text();
}

async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await wait(50); }
  return fn();
}

after(async () => {
  await fetch(`http://127.0.0.1:${PORT}/v1/shutdown`, { method: 'POST' }).catch(() => {});
  await wait(200);
  discord.close();
});

test('hook client wakes the daemon, which drives Discord', async () => {
  const s = { session_id: 'e2e-1', cwd: path.join(tmp, 'my-app'), transcript_path: path.join(tmp, 't.jsonl') };
  fs.writeFileSync(s.transcript_path, '');
  const t0 = Date.now();
  const r = await hookCli('claude-code', { ...s, hook_event_name: 'UserPromptSubmit', prompt: 'build it' });
  const coldMs = Date.now() - t0;
  assert.equal(r.code, 0);
  assert.equal(r.out, '', 'Claude Code UserPromptSubmit must print nothing');
  assert.equal((await until(() => handshake))?.client_id, '123456789012345678');
  const a1 = await until(() => activities.find((a) => a?.details?.includes('Thinking')));
  assert.equal(a1.details, 'Claude Code · Thinking');
  console.log(`    cold start (spawn daemon + deliver): ${coldMs}ms`);

  // high-frequency path: plain HTTP (what Claude Code's http hooks / curl do)
  assert.equal(await post('claude-code', { ...s, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' } }), '');
  const a2 = await until(() => activities.find((a) => a?.details?.includes('Running tests')));
  assert.ok(a2);

  fs.appendFileSync(s.transcript_path, JSON.stringify({ message: { id: 'm1', usage: { input_tokens: 1200, output_tokens: 300 } } }) + '\n');
  await post('claude-code', { ...s, hook_event_name: 'Stop' });
  const a3 = await until(() => activities.find((a) => a?.details?.includes('Idle')));
  assert.match(a3.state, /1\.5k tok/);

  const status = await (await fetch(`http://127.0.0.1:${PORT}/v1/status`)).json();
  assert.equal(status.discord.connected, true);
  assert.equal(status.sessions[0].tokens, 1500);
  console.log(`    daemon RSS: ${status.rssMB} MB`);

  // warm hook latency
  const t1 = Date.now();
  await hookCli('cursor', { conversation_id: 'c', workspace_roots: [tmp], hook_event_name: 'beforeSubmitPrompt' }).then((x) => assert.equal(x.out, '{"continue":true}'));
  console.log(`    warm node hook: ${Date.now() - t1}ms`);
  const t2 = Date.now();
  for (let i = 0; i < 20; i++) await post('cursor', { conversation_id: 'c', hook_event_name: 'postToolUse', tool_name: 'Read' });
  console.log(`    http event round-trip: ${((Date.now() - t2) / 20).toFixed(1)}ms avg`);
});

test('daemon rejects browser-originated requests', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/hook/claude-code`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' });
  assert.equal(r.status, 403);
});

test('session end clears presence', async () => {
  const n = activities.length;
  await post('claude-code', { session_id: 'e2e-1', hook_event_name: 'SessionEnd' });
  await post('cursor', { conversation_id: 'c', hook_event_name: 'sessionEnd' });
  assert.equal(await until(() => activities.slice(n).includes(null)), true);
});

test('curl shim fast path works (if curl exists)', async (t) => {
  const curl = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe') : 'curl';
  if (spawnSync(curl, ['--version']).status !== 0) return t.skip('no curl');
  const t0 = Date.now();
  const r = spawnSync(curl, ['-s', '-m', '2', '-H', 'Content-Type: application/json', '--data-binary', '@-', `http://127.0.0.1:${PORT}/v1/hook/gemini`],
    { input: JSON.stringify({ session_id: 'g', hook_event_name: 'BeforeTool', tool_name: 'read_file' }) });
  console.log(`    curl hook: ${Date.now() - t0}ms`);
  assert.equal(r.stdout.toString(), '{}');
});

test('installer: install, idempotent re-install, uninstall keeps user hooks', async () => {
  const agents = env.COPRESENCE_AGENT_HOME;
  for (const d of ['.claude', '.codex', '.cursor', '.gemini', '.config/opencode']) fs.mkdirSync(path.join(agents, d), { recursive: true });
  const userHook = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-guard.sh' }] }] }, model: 'opus' };
  fs.writeFileSync(path.join(agents, '.claude', 'settings.json'), JSON.stringify(userHook, null, 2));
  fs.writeFileSync(path.join(agents, '.codex', 'config.toml'), 'model = "gpt"\n');
  const cli = (...a) => spawnSync(process.execPath, [path.join(root, 'bin', 'copresence.js'), ...a], { env, encoding: 'utf8' });

  let r = cli('install');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Claude Code: hooks added/);
  assert.match(r.stdout, /OpenCode: hooks added/);
  const claude = JSON.parse(fs.readFileSync(path.join(agents, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claude.model, 'opus');
  assert.equal(claude.hooks.PreToolUse.length, 2);
  assert.equal(claude.hooks.PreToolUse[1].hooks[0].type, 'http');
  assert.equal(claude.hooks.UserPromptSubmit[0].hooks[0].command, process.execPath);
  const cursor = JSON.parse(fs.readFileSync(path.join(agents, '.cursor', 'hooks.json'), 'utf8'));
  assert.equal(cursor.version, 1);
  assert.ok(!cursor.hooks.beforeShellExecution, 'never registers permission hooks in Cursor');
  const gem = JSON.parse(fs.readFileSync(path.join(agents, '.gemini', 'settings.json'), 'utf8'));
  assert.equal(gem.hooks.BeforeTool[0].matcher, '*');
  assert.ok(fs.existsSync(path.join(agents, '.config', 'opencode', 'plugins', 'copresence.js')));

  r = cli('install');
  assert.match(r.stdout, /already set up/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(agents, '.claude', 'settings.json'), 'utf8')).hooks.PreToolUse.length, 2);

  // the generated OpenCode plugin must at least be valid JS
  const check = spawnSync(process.execPath, ['--check', path.join(agents, '.config', 'opencode', 'plugins', 'copresence.js')]);
  assert.equal(check.status, 0, check.stderr?.toString());

  r = cli('uninstall');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agents, '.claude', 'settings.json'), 'utf8')), userHook);
  assert.equal(fs.readFileSync(path.join(agents, '.codex', 'config.toml'), 'utf8'), 'model = "gpt"\n');
  assert.ok(!fs.existsSync(path.join(agents, '.config', 'opencode', 'plugins', 'copresence.js')));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agents, '.cursor', 'hooks.json'), 'utf8')).hooks, {});
});

test('crew relay: members, auth, leaderboard', async () => {
  const port = PORT + 1;
  const srv = spawn(process.execPath, [path.join(root, 'server', 'crew-server.js')], { env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' } });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 20; i++) { try { await fetch(base); break; } catch { await wait(100); } }
    const put = (id, token, body) => fetch(`${base}/v1/crews/testcrew01/members/${id}`, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    assert.equal((await put('alice', 'a'.repeat(32), { name: 'alice', live: [{ agent: 'codex', state: 'working', phrase: 'Running tests' }], today: { agentMs: 60000 }, streak: 3 })).status, 200);
    assert.equal((await put('bob', 'b'.repeat(32), { name: 'bob', live: [], today: { agentMs: 120000 }, streak: 1 })).status, 200);
    assert.equal((await put('alice', 'x'.repeat(32), { name: 'mallory' })).status, 403, 'cannot hijack a member');
    const d = await (await fetch(`${base}/v1/crews/testcrew01`)).json();
    assert.deepEqual(d.members.map((m) => m.name), ['bob', 'alice']);
    assert.equal(d.members.find((m) => m.name === 'alice').live[0].phrase, 'Running tests');
    assert.equal((await fetch(`${base}/c/testcrew01`)).status, 200);
  } finally { srv.kill(); }
});
