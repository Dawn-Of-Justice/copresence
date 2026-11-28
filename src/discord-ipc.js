// Minimal Discord RPC client over the local IPC socket / named pipe. No dependencies.
// Frame: [opcode u32le][length u32le][json]. Opcodes: 0 HANDSHAKE, 1 FRAME, 2 CLOSE, 3 PING, 4 PONG.
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 };

export function ipcCandidates() {
  if (process.env.COPRESENCE_DISCORD_IPC_PATH) return [process.env.COPRESENCE_DISCORD_IPC_PATH];
  const out = [];
  if (process.platform === 'win32') {
    for (let i = 0; i < 10; i++) out.push(`\\\\?\\pipe\\discord-ipc-${i}`);
    return out;
  }
  const { XDG_RUNTIME_DIR, TMPDIR, TMP, TEMP } = process.env;
  const bases = [...new Set([XDG_RUNTIME_DIR, TMPDIR, TMP, TEMP, '/tmp'].filter(Boolean))];
  const subs = ['', 'app/com.discordapp.Discord', 'snap.discord', '.flatpak/dev.vencord.Vesktop/xdg-run'];
  for (let i = 0; i < 10; i++) {
    for (const b of bases) for (const s of subs) out.push(path.join(b, s, `discord-ipc-${i}`));
  }
  return out;
}

function encode(op, data) {
  const json = Buffer.from(JSON.stringify(data));
  const header = Buffer.alloc(8);
  header.writeUInt32LE(op, 0);
  header.writeUInt32LE(json.length, 4);
  return Buffer.concat([header, json]);
}

function tryConnect(p) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(p);
    const onErr = (e) => { sock.destroy(); reject(e); };
    sock.once('error', onErr);
    sock.once('connect', () => { sock.off('error', onErr); resolve(sock); });
  });
}

/**
 * Keeps a connection to Discord while `wanted` is true, with exponential backoff.
 * Holds no timers and no socket when not wanted, so idle cost is zero.
 */
export class DiscordClient extends EventEmitter {
  constructor(clientId, log = () => {}) {
    super();
    this.clientId = String(clientId);
    this.log = log;
    this.sock = null;
    this.ready = false;
    this.user = null;
    this.wanted = false;
    this.backoff = 2000;
    this.retryTimer = null;
    this.connecting = false;
    this.pending = undefined; // last activity requested while not ready (undefined = none)
    this.buf = Buffer.alloc(0);
  }

  want(on) {
    if (on === this.wanted) return;
    this.wanted = on;
    if (on) this.connect();
    else this.close();
  }

  async connect() {
    if (!this.wanted || this.sock || this.connecting) return;
    this.connecting = true;
    let sock = null;
    for (const p of ipcCandidates()) {
      try { sock = await tryConnect(p); break; } catch {}
    }
    this.connecting = false;
    if (!sock) return this.scheduleRetry();
    if (!this.wanted) { sock.destroy(); return; }
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    sock.on('data', (d) => this.onData(d));
    sock.on('close', () => this.onClose());
    sock.on('error', () => {});
    sock.write(encode(OP.HANDSHAKE, { v: 1, client_id: this.clientId }));
  }

  scheduleRetry() {
    if (!this.wanted || this.retryTimer) return;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.connect(); }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, 60_000);
  }

  onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 8) {
      const op = this.buf.readUInt32LE(0);
      const len = this.buf.readUInt32LE(4);
      if (this.buf.length < 8 + len) return;
      const body = this.buf.subarray(8, 8 + len).toString('utf8');
      this.buf = this.buf.subarray(8 + len);
      let msg = null;
      try { msg = JSON.parse(body); } catch { continue; }
      this.onMessage(op, msg);
    }
  }

  onMessage(op, msg) {
    if (op === OP.PING) return this.sock?.write(encode(OP.PONG, msg));
    if (op === OP.CLOSE) { this.log(`discord closed: ${msg?.message || msg?.code}`); return this.sock?.destroy(); }
    if (op !== OP.FRAME) return;
    if (msg.cmd === 'DISPATCH' && msg.evt === 'READY') {
      this.ready = true;
      this.backoff = 2000;
      this.user = msg.data?.user ? { id: msg.data.user.id, username: msg.data.user.username } : null;
      this.log(`discord ready${this.user ? ` as ${this.user.username}` : ''}`);
      this.emit('ready');
      if (this.pending !== undefined) { const a = this.pending; this.pending = undefined; this.setActivity(a); }
    } else if (msg.evt === 'ERROR') {
      this.log(`discord error: ${msg.data?.message || JSON.stringify(msg.data)}`);
    }
  }

  onClose() {
    const was = this.ready;
    this.sock = null;
    this.ready = false;
    if (was) this.emit('disconnected');
    this.scheduleRetry();
  }

  /** activity = object to show, or null to clear. */
  setActivity(activity) {
    if (!this.ready) { this.pending = activity; return false; }
    const args = { pid: process.pid };
    if (activity) args.activity = activity;
    this.sock.write(encode(OP.FRAME, { cmd: 'SET_ACTIVITY', args, nonce: randomUUID() }));
    return true;
  }

  close() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.pending = undefined;
    if (this.sock) {
      try { this.sock.write(encode(OP.CLOSE, {})); } catch {}
      this.sock.destroy();
      this.sock = null;
    }
    this.ready = false;
  }
}
