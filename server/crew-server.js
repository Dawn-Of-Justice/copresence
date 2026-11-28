#!/usr/bin/env node
// copresence crew relay — tiny, zero-dependency, in-memory (optionally persisted) relay that lets a
// group of friends see each other's live agents and a daily leaderboard.
//
//   PORT=8787 HOST=0.0.0.0 SAVE_FILE=./crews.json node server/crew-server.js
//
// The crew code is the shared secret for reading/joining. Each member proves ownership of their
// slot with a private token (first write claims the slot; only its SHA-256 is stored).
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '0.0.0.0';
const SAVE_FILE = process.env.SAVE_FILE || '';
const ONLINE_MS = 3 * 60_000;
const FORGET_MS = 14 * 24 * 60 * 60_000;
const MAX_CREWS = 10_000;
const MAX_MEMBERS = 50;
const MAX_BODY = 8 * 1024;
const RATE = { perMin: 60 };

const RE_CODE = /^[a-z0-9_-]{8,64}$/;
const RE_ID = /^[a-z0-9_-]{1,32}$/i;

/** crews: Map<code, Map<memberId, member>> */
let crews = new Map();
let dirty = false;

if (SAVE_FILE) {
  try {
    const raw = JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8'));
    crews = new Map(Object.entries(raw).map(([c, ms]) => [c, new Map(Object.entries(ms))]));
  } catch {}
  setInterval(() => {
    if (!dirty) return;
    dirty = false;
    const obj = Object.fromEntries([...crews].map(([c, ms]) => [c, Object.fromEntries(ms)]));
    fs.writeFile(`${SAVE_FILE}.tmp`, JSON.stringify(obj), (e) => { if (!e) fs.rename(`${SAVE_FILE}.tmp`, SAVE_FILE, () => {}); });
  }, 60_000).unref();
}

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const s = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);
const num = (v) => (Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), 1e13) : 0);
const today = () => new Date().toISOString().slice(0, 10);

function sanitize(body) {
  const live = Array.isArray(body.live) ? body.live.slice(0, 5).map((l) => ({
    agent: s(l?.agent, 24), state: s(l?.state, 16), phrase: s(l?.phrase, 80), project: s(l?.project, 64),
  })) : [];
  const t = body.today && typeof body.today === 'object' ? body.today : {};
  return {
    name: s(body.name, 32) || 'anon',
    live,
    today: { prompts: num(t.prompts), toolCalls: num(t.toolCalls), filesEdited: num(t.filesEdited),
      tokens: num(t.tokens), commits: num(t.commits), prs: num(t.prs), agentMs: num(t.agentMs) },
    streak: Math.min(num(body.streak), 10_000),
  };
}

const buckets = new Map();
function limited(ip) {
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b || now - b.t > 60_000) { b = { t: now, n: 0 }; buckets.set(ip, b); }
  return ++b.n > RATE.perMin;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, b] of buckets) if (now - b.t > 60_000) buckets.delete(ip);
  for (const [code, ms] of crews) {
    for (const [id, m] of ms) if (now - m.updatedAt > FORGET_MS) { ms.delete(id); dirty = true; }
    if (!ms.size) crews.delete(code);
  }
}, 60_000).unref();

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function view(code) {
  const ms = crews.get(code);
  const now = Date.now();
  const day = today();
  const members = ms ? [...ms.values()].map((m) => ({
    name: m.name,
    online: now - m.updatedAt < ONLINE_MS,
    live: now - m.updatedAt < ONLINE_MS ? m.live : [],
    today: m.day === day ? m.today : { prompts: 0, toolCalls: 0, filesEdited: 0, tokens: 0, commits: 0, prs: 0, agentMs: 0 },
    streak: m.streak,
    lastSeen: m.updatedAt,
  })) : [];
  members.sort((a, b) => (b.online - a.online) || (b.today.agentMs - a.today.agentMs));
  return { members };
}

const PAGE = (code) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>copresence crew</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;background:#111214;color:#e8e8ea}
h1{font-size:20px}li{list-style:none;padding:12px 14px;margin:8px 0;background:#1c1d21;border-radius:10px}
.n{font-weight:600}.m{color:#9a9ba1;font-size:13px}.on{color:#3ba55d}.off{color:#6b6c72}ol{padding:0}</style>
<h1>copresence crew</h1><ol id="l"></ol><p class="m">Updates every 15s.</p>
<script>
const code=${JSON.stringify(code)};
const dur=ms=>{const m=Math.round(ms/60000);return m<60?m+'m':Math.floor(m/60)+'h '+(m%60)+'m'};
async function load(){const r=await fetch('/v1/crews/'+encodeURIComponent(code));const d=await r.json();const l=document.getElementById('l');l.replaceChildren();
d.members.forEach((m,i)=>{const li=document.createElement('li');const a=document.createElement('div');a.className='n';
a.textContent=(i+1)+'. '+m.name+'  ·  '+m.streak+'-day streak';const b=document.createElement('div');b.className=m.online?'on':'off';
b.textContent=m.online&&m.live.length?m.live.map(x=>x.phrase+(x.project?' · '+x.project:'')).join('  |  '):'offline';
const c=document.createElement('div');c.className='m';c.textContent=dur(m.today.agentMs)+' agent time today · '+m.today.prompts+' prompts · '+m.today.prs+' PRs';
li.append(a,b,c);l.append(li)})}
load();setInterval(load,15000);
</script>`;

const server = http.createServer((req, res) => {
  const ip = req.socket.remoteAddress || '';
  if (limited(ip)) return json(res, 429, { error: 'slow down' });
  const url = new URL(req.url || '/', 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);

  if (req.method === 'GET' && parts[0] === 'c' && RE_CODE.test(parts[1] || '')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'" });
    return res.end(PAGE(parts[1]));
  }
  if (parts[0] !== 'v1' || parts[1] !== 'crews' || !RE_CODE.test(parts[2] || '')) {
    if (req.method === 'GET' && url.pathname === '/') return json(res, 200, { service: 'copresence-crew', ok: true });
    return json(res, 404, { error: 'not found' });
  }
  const code = parts[2];

  if (req.method === 'GET' && parts.length === 3) return json(res, 200, view(code));

  if (req.method === 'POST' && parts[3] === 'members' && RE_ID.test(parts[4] || '') && parts.length === 5) {
    const token = /^Bearer (.{16,128})$/.exec(req.headers.authorization || '')?.[1];
    if (!token) return json(res, 401, { error: 'missing token' });
    let size = 0;
    const chunks = [];
    req.on('data', (c) => { size += c.length; if (size <= MAX_BODY) chunks.push(c); else req.destroy(); });
    req.on('end', () => {
      if (size > MAX_BODY) return json(res, 413, { error: 'too large' });
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return json(res, 400, { error: 'bad json' }); }
      let ms = crews.get(code);
      if (!ms) {
        if (crews.size >= MAX_CREWS) return json(res, 503, { error: 'full' });
        ms = new Map();
        crews.set(code, ms);
      }
      const id = parts[4];
      const prev = ms.get(id);
      const th = hash(token);
      if (prev && prev.tokenHash !== th) return json(res, 403, { error: 'member id taken' });
      if (!prev && ms.size >= MAX_MEMBERS) return json(res, 403, { error: 'crew full' });
      ms.set(id, { ...sanitize(body), tokenHash: th, updatedAt: Date.now(), day: today() });
      dirty = true;
      json(res, 200, { ok: true });
    });
    return;
  }
  json(res, 405, { error: 'method not allowed' });
});

server.listen(PORT, HOST, () => console.log(`copresence crew relay on http://${HOST}:${PORT}`));
