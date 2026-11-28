// The daemon: receives hook events over localhost HTTP, keeps session state, and drives Discord.
// Fully event-driven: no polling. At most one wake-up timer is armed, for the next moment the
// presence would change on its own (rotation / autopilot / idle-clear / stale session).
import http from 'node:http';
import fs from 'node:fs';
import { DATA_DIR, FILES, HOST, VERSION, resolvePort } from './paths.js';
import { loadConfig } from './config.js';
import { normalize, hookResponse } from './normalize.js';
import { SessionStore } from './sessions.js';
import { Stats } from './stats.js';
import { buildPresence } from './presence.js';
import { DiscordClient } from './discord-ipc.js';
import { clearVisibilityCache, projectName } from './privacy.js';
import { readNewTokens, fileSize } from './tokens.js';
import { CrewClient } from './crew-client.js';

const MAX_BODY = 16 * 1024 * 1024;
const TOKEN_AGENTS = new Set(['claude-code', 'codex']);

function makeLogger(foreground) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.statSync(FILES.log).size > 512 * 1024) fs.truncateSync(FILES.log, 0);
  } catch {}
  return (msg) => {
    const line = `${new Date().toISOString()} ${msg}\n`;
    if (foreground) process.stdout.write(line);
    fs.appendFile(FILES.log, line, () => {});
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= MAX_BODY) chunks.push(c); });
    req.on('end', () => resolve(size <= MAX_BODY ? Buffer.concat(chunks).toString('utf8') : ''));
    req.on('error', () => resolve(''));
  });
}

function sendJson(res, code, obj) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

export async function runDaemon({ foreground = false } = {}) {
  const log = makeLogger(foreground);
  let config = loadConfig();
  const port = resolvePort();
  const stats = new Stats(FILES.stats);
  const store = new SessionStore({ stats });
  const crew = new CrewClient(() => config, log);
  const startedAt = Date.now();

  let discord = null;
  let lastSentJson;          // JSON of the last activity handed to Discord (sent or pending)
  let lastSentAt = 0;
  let lastPresence = null;
  let flushTimer = null;
  let wakeTimer = null;
  let idleTimer = null;
  let releaseTimer = null;

  function setupDiscord() {
    const id = String(config.discord.clientId || '');
    if (discord && discord.clientId === id) return;
    discord?.close();
    discord = null;
    lastSentJson = undefined;
    if (!id) { log('no discord.clientId configured — tracking only (run `copresence setup --client-id <id>`)'); return; }
    discord = new DiscordClient(id, log);
    discord.on('ready', () => schedule(0));
    discord.on('disconnected', () => { lastSentJson = undefined; log('discord disconnected'); });
  }

  function schedule(delay = 250) {
    if (flushTimer) return;
    const gap = lastSentAt + config.presence.minUpdateSeconds * 1000 - Date.now();
    flushTimer = setTimeout(flush, Math.max(delay, gap, 0));
  }

  function flush() {
    flushTimer = null;
    store.prune();
    const now = Date.now();
    const p = buildPresence({ sessions: store.list(), stats, config, now });
    lastPresence = p;
    const json = JSON.stringify(p.activity);
    if (discord && json !== lastSentJson) {
      if (p.activity) {
        clearTimeout(releaseTimer); releaseTimer = null;
        discord.want(true);
      }
      if (p.activity || discord.ready) {
        if (discord.setActivity(p.activity)) lastSentAt = now;
        lastSentJson = json;
      }
      if (!p.activity && !releaseTimer) {
        // nothing to show: let go of the Discord pipe after a minute
        releaseTimer = setTimeout(() => { releaseTimer = null; if (lastSentJson === 'null' || !discord?.ready) discord?.want(false); }, 60_000);
      }
    }
    clearTimeout(wakeTimer); wakeTimer = null;
    const next = Math.min(p.nextChangeAt, store.nextPruneAt());
    if (Number.isFinite(next)) wakeTimer = setTimeout(() => schedule(0), Math.min(Math.max(1000, next - now + 50), 2 ** 31 - 1));
    crew.update(p.live, stats);
    armIdleExit();
  }

  function armIdleExit() {
    const mins = Number(config.daemon.idleExitMinutes) || 0;
    if (store.size > 0 || mins <= 0) { clearTimeout(idleTimer); idleTimer = null; return; }
    if (!idleTimer) idleTimer = setTimeout(() => { log('idle — exiting'); shutdown(); }, mins * 60_000);
  }

  async function maybeReadTokens(s, kind) {
    if (!TOKEN_AGENTS.has(s.agent) || !s.transcriptPath || s.tokenReading) return;
    const now = Date.now();
    if (!s.tokenCursor) {
      // first sight of this transcript: skip history, count only what happens from now on
      s.tokenReading = true;
      s.tokenCursor = { offset: await fileSize(s.transcriptPath), lastId: null, partial: '' };
      s.tokenReading = false;
      return;
    }
    if (kind !== 'turn_end' && !(kind === 'tool_end' && now - s.lastTokenRead > 30_000)) return;
    s.tokenReading = true;
    s.lastTokenRead = now;
    const n = await readNewTokens(s.transcriptPath, s.tokenCursor);
    s.tokenReading = false;
    if (n) { store.addTokens(s, n); schedule(); }
  }

  function handleEvents(agent, payload) {
    for (const ev of normalize(agent, payload)) {
      const s = store.apply(ev);
      if (s) maybeReadTokens(s, ev.kind).catch(() => {});
    }
    clearTimeout(idleTimer); idleTimer = null;
    schedule();
  }

  function status() {
    return {
      version: VERSION, pid: process.pid, uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      rssMB: +(process.memoryUsage.rss() / 1048576).toFixed(1),
      discord: { configured: !!discord, connected: !!discord?.ready, user: discord?.user?.username },
      sessions: store.list().map((s) => ({
        agent: s.agent, id: String(s.id).slice(0, 8), project: projectName(s.cwd), state: s.state,
        activity: s.activity?.category, files: s.files.size, toolCalls: s.toolCalls, tokens: s.tokens,
        model: s.model, turnStartedAt: s.turnStartedAt, lastEventAt: s.lastEventAt,
      })),
      presence: lastPresence?.activity ?? null,
      today: stats.today(),
      streak: stats.streak(),
      crew: config.crew.enabled ? { server: config.crew.server, name: config.crew.name } : null,
    };
  }

  const allowedHosts = new Set([`${HOST}:${port}`, `localhost:${port}`]);
  const server = http.createServer(async (req, res) => {
    // Block browsers (CSRF / DNS rebinding): they always send Origin on cross-site POSTs.
    if (req.headers.origin || !allowedHosts.has(req.headers.host)) return sendJson(res, 403, { error: 'forbidden' });
    const url = (req.url || '').split('?')[0];
    if (req.method === 'POST' && url.startsWith('/v1/hook/')) {
      const agent = decodeURIComponent(url.slice('/v1/hook/'.length));
      const raw = await readBody(req);
      let payload = null;
      try { payload = raw ? JSON.parse(raw) : null; } catch {}
      sendJson(res, 200, hookResponse(agent, payload)); // answer first: never make the agent wait on us
      if (payload) handleEvents(agent, payload);
      return;
    }
    if (req.method === 'GET' && url === '/v1/health') return sendJson(res, 200, { ok: true, version: VERSION, pid: process.pid });
    if (req.method === 'GET' && url === '/v1/status') return sendJson(res, 200, status());
    if (req.method === 'POST' && url === '/v1/reload') {
      await readBody(req);
      config = loadConfig();
      clearVisibilityCache();
      setupDiscord();
      lastSentJson = undefined;
      schedule(0);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url === '/v1/shutdown') {
      await readBody(req);
      sendJson(res, 200, { ok: true });
      return setImmediate(shutdown);
    }
    sendJson(res, 404, { error: 'not found' });
  });
  server.keepAliveTimeout = 2000;

  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    stats.save();
    try { discord?.setActivity(null); } catch {}
    await crew.offline().catch(() => {});
    discord?.close();
    server.close();
    try { if (fs.readFileSync(FILES.pid, 'utf8').trim() === String(process.pid)) fs.unlinkSync(FILES.pid); } catch {}
    setTimeout(() => process.exit(0), 50).unref();
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('uncaughtException', (e) => log(`error: ${e.stack || e}`));
  process.on('unhandledRejection', (e) => log(`error: ${e?.stack || e}`));

  await new Promise((resolve) => {
    server.once('error', (e) => {
      if (e.code === 'EADDRINUSE') { if (foreground) console.error(`copresence daemon already running on port ${port}`); process.exit(0); }
      log(`listen error: ${e.message}`); process.exit(1);
    });
    server.listen(port, HOST, resolve);
  });
  fs.writeFileSync(FILES.pid, String(process.pid));
  log(`daemon ${VERSION} listening on ${HOST}:${port} (pid ${process.pid})`);
  setupDiscord();
  armIdleExit();
}
