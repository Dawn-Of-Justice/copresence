#!/usr/bin/env node
// copresence CLI. Modules are imported lazily per command so the daemon and hooks stay lean.
import http from 'node:http';
import { HOST, VERSION, FILES, resolvePort, spawnDaemon } from '../src/paths.js';

const [cmd = 'help', ...rest] = process.argv.slice(2);
const flags = {};
const args = [];
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a.startsWith('--')) {
    const [k, v] = a.slice(2).split('=');
    flags[k] = v ?? (rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true);
  } else args.push(a);
}

function api(method, path, timeout = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port: resolvePort(), path, method, timeout,
      headers: { 'content-type': 'application/json', 'content-length': 0 } }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(d); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

const running = () => api('GET', '/v1/health').then(() => true, () => false);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function reloadIfRunning() { if (await running()) await api('POST', '/v1/reload').catch(() => {}); }

const AGENT_NAMES = { 'claude-code': 'Claude Code', codex: 'Codex', cursor: 'Cursor', gemini: 'Gemini CLI', opencode: 'OpenCode' };
const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`; };
const dur = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`; };

const commands = {
  async help() {
    console.log(`copresence ${VERSION} — Discord status for AI coding agents

  copresence setup [--client-id <id>] optional: use your own Discord app instead of the shared one
  copresence install [--only a,b] [--dry-run]
                                      add hooks for detected agents (claude-code, codex, cursor, gemini, opencode)
  copresence uninstall [--only a,b]   remove copresence hooks (only ours; backups kept)
  copresence status                   live sessions and what Discord shows
  copresence stats                    today, streak, last 7 days
  copresence doctor                   check the whole setup
  copresence start | stop | restart   control the daemon (it also starts itself and exits when idle)
  copresence privacy [show | public <name> | private <name> | hide <name> | unhide <name>
                     | files on|off | projects on|off | commands on|off | mode generic|invisible]
  copresence crew create --server <url> --name <you>
  copresence crew join <server>#<code> --name <you>
  copresence crew [show] | crew leave
  copresence config                   show config file path and effective config`);
  },

  async setup() {
    const { updateConfig, DEFAULTS } = await import('../src/config.js');
    const id = flags['client-id'];
    if (flags.reset) {
      updateConfig((c) => { if (c.discord) delete c.discord.clientId; });
      console.log('✓ Using the shared copresence Discord app again');
      return reloadIfRunning();
    }
    if (!id || !/^\d{15,22}$/.test(String(id))) {
      console.log(`copresence works out of the box with the shared Discord app ("Playing Coding with AI").
Nothing to set up: run  copresence install  and start coding.

Optional: use your own Discord app for a custom name or images
  1. https://discord.com/developers/applications → New Application (its name shows as "Playing <name>").
  2. Rich Presence → Art Assets → upload images keyed claude-code, codex, cursor, gemini, opencode, copresence.
  3. copresence setup --client-id <Application ID>      (undo with: copresence setup --reset)`);
      if (id) process.exitCode = 1;
      return;
    }
    updateConfig((c) => { (c.discord ||= {}).clientId = String(id); });
    console.log(`✓ Using your Discord app ${id}${id === DEFAULTS.discord.clientId ? ' (the shared app)' : ''}`);
    await reloadIfRunning();
  },

  async install() {
    const { install } = await import('../src/install.js');
    const only = typeof flags.only === 'string' ? flags.only.split(',').map((s) => s.trim()) : undefined;
    const dryRun = !!flags['dry-run'];
    const r = install({ only, dryRun });
    if (!r.agents.length) { console.log('No supported agents found (looked for ~/.claude, ~/.codex, ~/.cursor, ~/.gemini, ~/.config/opencode).'); return; }
    for (const x of r.results) {
      const name = AGENT_NAMES[x.agent] || x.agent;
      if (x.error) console.log(`✗ ${name}: ${x.error}`);
      else if (dryRun) console.log(`• ${name}: would ${x.changed ? 'update' : 'leave unchanged'} ${x.file}${flags.verbose ? `\n${x.preview}` : ''}`);
      else console.log(`✓ ${name}: ${x.changed ? 'hooks added to' : 'already set up in'} ${x.file}${x.backup ? `\n    backup: ${x.backup}` : ''}`);
      for (const w of x.warnings || []) console.log(`  ! ${w}`);
    }
    if (!r.curl) console.log('  ! curl not found — high-frequency hooks will use Node instead (slower).');
    if (!dryRun) console.log('\nRestart your agents to pick up the hooks. The daemon starts by itself on your next prompt.');
  },

  async uninstall() {
    const { uninstall } = await import('../src/install.js');
    const only = typeof flags.only === 'string' ? flags.only.split(',').map((s) => s.trim()) : undefined;
    for (const x of uninstall({ only })) {
      const name = AGENT_NAMES[x.agent] || x.agent;
      if (x.error) console.log(`✗ ${name}: ${x.error}`);
      else if (x.changed) console.log(`✓ ${name}: removed from ${x.file}${x.backup ? ` (backup: ${x.backup})` : ''}`);
    }
    await commands.stop(true);
  },

  async daemon() {
    const { runDaemon } = await import('../src/daemon.js');
    await runDaemon({ foreground: !!flags.foreground || process.stdout.isTTY });
  },

  async start() {
    if (await running()) return console.log('daemon already running');
    await spawnDaemon();
    for (let i = 0; i < 20; i++) { await wait(100); if (await running()) return console.log('✓ daemon started'); }
    console.log(`daemon did not start — see ${FILES.log}`);
    process.exitCode = 1;
  },

  async stop(quiet) {
    if (!(await running())) { if (quiet !== true) console.log('daemon not running'); return; }
    await api('POST', '/v1/shutdown').catch(() => {});
    if (quiet !== true) console.log('✓ daemon stopped');
  },

  async restart() {
    await commands.stop(true);
    for (let i = 0; i < 20 && (await running()); i++) await wait(100);
    await commands.start();
  },

  async status() {
    let s;
    try { s = await api('GET', '/v1/status'); } catch { return console.log('daemon not running (it starts itself on your next prompt)'); }
    if (flags.json) return console.log(JSON.stringify(s, null, 2));
    console.log(`daemon pid ${s.pid} · up ${dur(s.uptimeSec * 1000)} · ${s.rssMB} MB`);
    console.log(`discord: ${!s.discord.configured ? 'no client ID (run copresence setup)' : s.discord.connected ? `connected${s.discord.user ? ` as ${s.discord.user}` : ''}` : 'waiting for the Discord desktop app'}`);
    if (!s.sessions.length) console.log('no live agent sessions');
    for (const x of s.sessions) {
      console.log(`  ${(AGENT_NAMES[x.agent] || x.agent).padEnd(12)} ${x.state.padEnd(10)} ${(x.activity || '').padEnd(8)} ${x.project || ''}  · ${x.files} files · ${x.toolCalls} tools${x.tokens ? ` · ${x.tokens} tok` : ''} · last event ${ago(x.lastEventAt)} ago`);
    }
    if (s.presence) console.log(`\nDiscord shows:\n  ${s.presence.details}\n  ${s.presence.state}`);
  },

  async stats() {
    const { Stats, dayKey } = await import('../src/stats.js');
    const { fmtTokens } = await import('../src/presence.js');
    const st = new Stats(FILES.stats);
    const t = st.today();
    console.log(`today: ${t.prompts} prompts · ${dur(t.agentMs)} of agent time · ${t.toolCalls} tool calls · ${t.filesEdited} files · ${fmtTokens(t.tokens)} tokens · ${t.commits} commits · ${t.prs} PRs`);
    console.log(`streak: ${st.streak()} day(s)`);
    console.log('\nlast 7 days:');
    for (let i = 6; i >= 0; i--) {
      const d = new Date(); d.setDate(d.getDate() - i);
      const k = dayKey(d.getTime());
      const x = st.data.days[k];
      const bar = x ? '█'.repeat(Math.min(30, Math.round(x.agentMs / 600000))) : '';
      console.log(`  ${k}  ${bar.padEnd(30)} ${x ? `${dur(x.agentMs)} · ${x.prompts} prompts` : '—'}`);
    }
  },

  async doctor() {
    const { loadConfig, DEFAULTS } = await import('../src/config.js');
    const { detectAgents, isInstalled, AGENT_IDS, shimPath } = await import('../src/install.js');
    const fs = await import('node:fs');
    const cfg = loadConfig();
    const ok = (b, msg, fix) => console.log(`${b ? '✓' : '✗'} ${msg}${!b && fix ? `\n    → ${fix}` : ''}`);
    ok(Number(process.versions.node.split('.')[0]) >= 20, `Node ${process.versions.node}`, 'install Node 20+');
    ok(!!cfg.discord.clientId, `Discord app ${cfg.discord.clientId === DEFAULTS.discord.clientId ? 'shared (Coding with AI)' : 'custom (' + cfg.discord.clientId + ')'}`, 'copresence setup --reset');
    ok(fs.existsSync(shimPath()), 'hook shim present', 'copresence install');
    const found = detectAgents();
    for (const a of AGENT_IDS) {
      if (!found.includes(a)) continue;
      ok(isInstalled(a), `${AGENT_NAMES[a]} hooks`, `copresence install --only ${a}`);
    }
    const up = await running();
    ok(true, `daemon ${up ? 'running' : 'asleep (starts on your next prompt)'}`);
    if (up) {
      const s = await api('GET', '/v1/status');
      ok(s.discord.connected, 'connected to Discord', 'open the Discord desktop app (the browser version has no Rich Presence)');
    }
  },

  async privacy() {
    const { updateConfig, loadConfig } = await import('../src/config.js');
    const [sub = 'show', val] = args;
    const toggle = { files: 'showFileNames', projects: 'showProjectName', commands: 'showCommands' };
    const list = { public: 'publicProjects', hide: 'hiddenProjects' };
    const unlist = { private: 'publicProjects', unhide: 'hiddenProjects' };
    if (sub === 'show') {
      const p = loadConfig().privacy;
      return console.log(JSON.stringify(p, null, 2));
    }
    if (toggle[sub]) {
      if (!['on', 'off'].includes(val)) return console.log(`usage: copresence privacy ${sub} on|off`);
      updateConfig((c) => { (c.privacy ||= {})[toggle[sub]] = val === 'on'; });
    } else if (list[sub] || unlist[sub]) {
      if (!val) return console.log(`usage: copresence privacy ${sub} <folder name or path>`);
      updateConfig((c) => {
        c.privacy ||= {};
        const key = list[sub] || unlist[sub];
        const arr = new Set(c.privacy[key] || []);
        if (list[sub]) arr.add(val); else arr.delete(val);
        c.privacy[key] = [...arr];
      });
    } else if (sub === 'mode') {
      if (!['generic', 'invisible'].includes(val)) return console.log('usage: copresence privacy mode generic|invisible');
      updateConfig((c) => { (c.privacy ||= {}).hiddenMode = val; });
    } else return commands.help();
    console.log('✓ privacy updated');
    await reloadIfRunning();
  },

  async crew() {
    const { updateConfig, loadConfig } = await import('../src/config.js');
    const crypto = await import('node:crypto');
    const [sub = 'show', target] = args;
    const name = typeof flags.name === 'string' ? flags.name.slice(0, 32) : '';
    const memberIdent = () => ({ memberId: crypto.randomBytes(6).toString('hex'), memberToken: crypto.randomBytes(24).toString('base64url') });
    if (sub === 'create' || sub === 'join') {
      let server; let code;
      if (sub === 'create') {
        server = flags.server;
        code = crypto.randomBytes(9).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, 'x');
      } else {
        [server, code] = String(target || '').split('#');
      }
      if (!/^https?:\/\//.test(server || '') || !code || !name) {
        return console.log(sub === 'create' ? 'usage: copresence crew create --server https://your-relay --name <you>' : 'usage: copresence crew join <server>#<code> --name <you>');
      }
      updateConfig((c) => {
        const prev = c.crew || {};
        const ident = prev.memberId && prev.memberToken ? { memberId: prev.memberId, memberToken: prev.memberToken } : memberIdent();
        c.crew = { ...prev, enabled: true, server: server.replace(/\/+$/, ''), code, name, ...ident };
      });
      console.log(`✓ ${sub === 'create' ? 'Crew created' : 'Joined crew'}. Friends join with:\n  copresence crew join ${server.replace(/\/+$/, '')}#${code} --name <their name>\nLeaderboard page: ${server.replace(/\/+$/, '')}/c/${code}`);
      console.log('Only what Discord already shows is shared (respects your privacy settings).');
      return reloadIfRunning();
    }
    if (sub === 'leave') {
      updateConfig((c) => { if (c.crew) c.crew.enabled = false; });
      console.log('✓ left crew (sharing stopped)');
      return reloadIfRunning();
    }
    const c = loadConfig().crew;
    if (!c.enabled) return console.log('Not in a crew. Create one: copresence crew create --server <url> --name <you>');
    let data;
    try {
      const r = await fetch(`${c.server}/v1/crews/${encodeURIComponent(c.code)}`, { signal: AbortSignal.timeout(5000) });
      data = await r.json();
    } catch (e) { return console.log(`could not reach crew server: ${e.message}`); }
    console.log(`crew ${c.code} · ${data.members.length} member(s)\n`);
    data.members.forEach((m, i) => {
      const live = m.online && m.live?.length ? m.live.map((l) => `${AGENT_NAMES[l.agent] || l.agent}: ${l.phrase}`).join(' | ') : 'offline';
      console.log(`${String(i + 1).padStart(2)}. ${m.name.padEnd(16)} ${dur(m.today?.agentMs || 0).padStart(7)} today  ${m.streak || 0}d streak  ${live}`);
    });
  },

  async config() {
    const { loadConfig } = await import('../src/config.js');
    console.log(`${FILES.config}\n`);
    console.log(JSON.stringify(loadConfig(), null, 2));
  },

  async version() { console.log(VERSION); },
};

const fn = commands[cmd] || commands[{ '-h': 'help', '--help': 'help', '-v': 'version', '--version': 'version' }[cmd]];
if (!fn) { console.log(`unknown command: ${cmd}\n`); await commands.help(); process.exitCode = 1; }
else await fn();
