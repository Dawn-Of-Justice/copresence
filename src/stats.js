// Persistent daily stats + streak. Writes are debounced (at most once per 30s) and flushed on exit.
import fs from 'node:fs';
import path from 'node:path';

const FIELDS = ['sessions', 'prompts', 'toolCalls', 'filesEdited', 'tokens', 'commits', 'prs', 'pushes', 'agentMs'];
const KEEP_DAYS = 400;

export function dayKey(t = Date.now()) {
  const d = new Date(t);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function emptyDay() {
  const o = { byAgent: {} };
  for (const f of FIELDS) o[f] = 0;
  return o;
}

export class Stats {
  constructor(file, { now = Date.now, saveDelayMs = 30_000 } = {}) {
    this.file = file;
    this.now = now;
    this.saveDelayMs = saveDelayMs;
    this.timer = null;
    this.data = { version: 1, days: {} };
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (d && typeof d.days === 'object') this.data = d;
    } catch {}
    this.streakCache = null;
  }

  day(key = dayKey(this.now())) {
    return (this.data.days[key] ||= emptyDay());
  }

  add(agent, field, n = 1) {
    if (!n) return;
    const d = this.day();
    d[field] = (d[field] || 0) + n;
    if (agent && (field === 'agentMs' || field === 'prompts')) {
      const a = (d.byAgent[agent] ||= { prompts: 0, agentMs: 0 });
      a[field] += n;
    }
    if (field === 'prompts') this.streakCache = null;
    this.scheduleSave();
  }

  today() { return this.day(); }

  /** Consecutive days with at least one prompt, ending today (or yesterday if today is empty so far). */
  streak() {
    const key = dayKey(this.now());
    if (this.streakCache?.key === key) return this.streakCache.value;
    let n = 0;
    const t = new Date(this.now());
    t.setHours(12, 0, 0, 0);
    if (!(this.data.days[dayKey(t.getTime())]?.prompts > 0)) t.setDate(t.getDate() - 1);
    while (this.data.days[dayKey(t.getTime())]?.prompts > 0) { n++; t.setDate(t.getDate() - 1); }
    this.streakCache = { key, value: n };
    return n;
  }

  scheduleSave() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.save(); }, this.saveDelayMs);
    this.timer.unref?.();
  }

  save() {
    clearTimeout(this.timer);
    this.timer = null;
    const keys = Object.keys(this.data.days).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - KEEP_DAYS))) delete this.data.days[k];
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.file);
    } catch {}
  }
}
