// Live session state machine. Pure logic + stats bookkeeping; no timers, no I/O.
// state: 'idle' | 'thinking' | 'working' | 'waiting' | 'compacting'

const STALE_ACTIVE_MS = 15 * 60_000; // an "active" session with no events this long is treated as idle
const SESSION_TTL_MS = 3 * 60 * 60_000; // forget sessions with no events for this long

const RE_COMMIT = /\bgit\b[^|;&\n]*\scommit\b/;
const RE_PUSH = /\bgit\b[^|;&\n]*\spush\b/;
const RE_PR = /\bgh\s+pr\s+create\b/;

export class SessionStore {
  constructor({ stats, now = Date.now } = {}) {
    this.stats = stats;
    this.now = now;
    this.sessions = new Map();
  }

  key(agent, id) { return `${agent}:${id}`; }

  /** Events without a session id attach to the agent's most recent session (same cwd if possible). */
  resolveId(ev) {
    if (ev.sessionId) return ev.sessionId;
    let best = null;
    for (const s of this.sessions.values()) {
      if (s.agent !== ev.agent) continue;
      if (ev.cwd && s.cwd && s.cwd !== ev.cwd) continue;
      if (!best || s.lastEventAt > best.lastEventAt) best = s;
    }
    return best ? best.id : 'default';
  }

  get(agent, id, create = true) {
    const k = this.key(agent, id);
    let s = this.sessions.get(k);
    if (!s && create) {
      const t = this.now();
      s = { key: k, agent, id, cwd: '', model: '', startedAt: t, lastEventAt: t, state: 'idle',
        activity: null, turnStartedAt: null, idleSince: t, waitingSince: null, files: new Set(),
        toolCalls: 0, tokens: 0, subagents: 0, sawToolStart: false, transcriptPath: '',
        tokenCursor: null, lastTokenRead: 0 };
      this.sessions.set(k, s);
      this.stats?.add(agent, 'sessions', 1);
    }
    return s;
  }

  startTurn(s, countPrompt) {
    if (s.turnStartedAt == null) {
      s.turnStartedAt = this.now();
      s.idleSince = null;
      if (countPrompt) this.stats?.add(s.agent, 'prompts', 1);
    }
  }

  endTurn(s, at = this.now()) {
    if (s.turnStartedAt != null) {
      this.stats?.add(s.agent, 'agentMs', Math.max(0, at - s.turnStartedAt));
      s.turnStartedAt = null;
    }
    s.state = 'idle';
    s.activity = null;
    s.waitingSince = null;
    s.idleSince = at;
  }

  addFile(s, file) {
    if (!file || s.files.has(file)) return;
    if (s.files.size >= 5000) return;
    s.files.add(file);
    this.stats?.add(s.agent, 'filesEdited', 1);
  }

  countGit(s, command) {
    if (!command) return;
    if (RE_COMMIT.test(command)) this.stats?.add(s.agent, 'commits', 1);
    if (RE_PUSH.test(command)) this.stats?.add(s.agent, 'pushes', 1);
    if (RE_PR.test(command)) this.stats?.add(s.agent, 'prs', 1);
  }

  /** Returns the session touched (or null when it was removed). */
  apply(ev) {
    const id = this.resolveId(ev);
    if (ev.kind === 'session_end') {
      const s = this.get(ev.agent, id, false);
      if (s) { this.endTurn(s); this.sessions.delete(s.key); }
      return null;
    }
    const s = this.get(ev.agent, id);
    s.lastEventAt = this.now();
    if (ev.cwd) s.cwd = ev.cwd;
    if (ev.model) s.model = ev.model;
    if (ev.transcriptPath) s.transcriptPath = ev.transcriptPath;

    switch (ev.kind) {
      case 'session_start':
        break;
      case 'prompt':
        this.startTurn(s, true);
        s.state = 'thinking'; s.activity = null; s.waitingSince = null;
        break;
      case 'working': // agent became busy without an explicit prompt event (OpenCode)
        this.startTurn(s, true);
        if (s.state === 'idle') { s.state = 'thinking'; s.activity = null; }
        break;
      case 'thinking':
        this.startTurn(s, false);
        s.state = 'thinking'; s.waitingSince = null;
        break;
      case 'tool_start':
        this.startTurn(s, false);
        s.sawToolStart = true;
        s.toolCalls++;
        this.stats?.add(s.agent, 'toolCalls', 1);
        s.state = 'working'; s.waitingSince = null;
        s.activity = { category: ev.category, tool: ev.tool, target: ev.target, command: ev.command, toolUseId: ev.toolUseId };
        if (ev.category === 'edit') this.addFile(s, ev.target);
        break;
      case 'tool_end':
        this.startTurn(s, false);
        if (!s.sawToolStart) { // agent only reports finished tools (Cursor): show the last one
          s.toolCalls++;
          this.stats?.add(s.agent, 'toolCalls', 1);
          s.state = 'working';
          s.activity = { category: ev.category, tool: ev.tool, target: ev.target, command: ev.command };
        } else if (s.state !== 'waiting') {
          s.state = 'thinking';
        }
        if (ev.category === 'edit') this.addFile(s, ev.target);
        if (ev.category === 'run' && ev.ok !== false) this.countGit(s, ev.command);
        break;
      case 'file_edit':
        this.startTurn(s, false);
        this.addFile(s, ev.target);
        s.state = 'working';
        s.activity = { category: 'edit', tool: 'edit', target: ev.target };
        break;
      case 'waiting':
        this.startTurn(s, false);
        s.state = 'waiting';
        s.waitingSince = this.now();
        break;
      case 'compacting':
        s.state = 'compacting';
        break;
      case 'turn_end':
        this.endTurn(s);
        break;
      case 'subagent_start': s.subagents++; break;
      case 'subagent_stop': s.subagents = Math.max(0, s.subagents - 1); break;
    }
    return s;
  }

  addTokens(s, n) {
    if (!n) return;
    s.tokens += n;
    this.stats?.add(s.agent, 'tokens', n);
  }

  /** Expire stale sessions. Returns true when anything changed. */
  prune() {
    const t = this.now();
    let changed = false;
    for (const s of this.sessions.values()) {
      const quiet = t - s.lastEventAt;
      if (quiet > SESSION_TTL_MS) { this.endTurn(s, s.lastEventAt); this.sessions.delete(s.key); changed = true; }
      else if (s.state !== 'idle' && quiet > STALE_ACTIVE_MS) { this.endTurn(s, s.lastEventAt); changed = true; }
    }
    return changed;
  }

  /** When prune() would next change something (ms timestamp) or Infinity. */
  nextPruneAt() {
    let next = Infinity;
    for (const s of this.sessions.values()) {
      next = Math.min(next, s.lastEventAt + (s.state === 'idle' ? SESSION_TTL_MS : STALE_ACTIVE_MS) + 1);
    }
    return next;
  }

  list() { return [...this.sessions.values()]; }
  get size() { return this.sessions.size; }
}
