// Opt-in "crew": shares the same sanitized status Discord shows (never more) with a small relay
// server so friends can see each other's live agents and a daily leaderboard.
// Sends only on change (≥15s apart) plus a 90s heartbeat while an agent is live; silent when idle.
const MIN_GAP = 15_000;
const HEARTBEAT = 90_000;
const TODAY_FIELDS = ['prompts', 'toolCalls', 'filesEdited', 'tokens', 'commits', 'prs', 'agentMs'];

export class CrewClient {
  constructor(getConfig, log = () => {}) {
    this.getConfig = getConfig;
    this.log = log;
    this.body = null;
    this.lastJson = null;
    this.lastSentAt = 0;
    this.timer = null;
    this.beat = null;
    this.failures = 0;
  }

  cfg() {
    const c = this.getConfig().crew;
    return c.enabled && c.server && c.code && c.memberId && c.memberToken ? c : null;
  }

  update(live, stats) {
    const c = this.cfg();
    if (!c) return;
    const today = stats.today();
    this.body = {
      name: String(c.name || 'anon').slice(0, 32),
      live: live.slice(0, 5).map(({ agent, state, phrase, project }) => ({ agent, state, phrase, project })),
      today: Object.fromEntries(TODAY_FIELDS.map((f) => [f, Math.round(today[f] || 0)])),
      streak: stats.streak(),
    };
    const json = JSON.stringify(this.body);
    if (json === this.lastJson) return;
    this.queue();
  }

  queue() {
    if (this.timer) return;
    const backoff = this.failures ? Math.min(2 ** this.failures * 5000, 300_000) : 0;
    const wait = Math.max(0, this.lastSentAt + MIN_GAP + backoff - Date.now());
    this.timer = setTimeout(() => { this.timer = null; this.send(); }, wait);
    this.timer.unref?.();
  }

  async send() {
    const c = this.cfg();
    if (!c || !this.body) return;
    const json = JSON.stringify(this.body);
    this.lastSentAt = Date.now();
    try {
      const url = `${c.server.replace(/\/+$/, '')}/v1/crews/${encodeURIComponent(c.code)}/members/${encodeURIComponent(c.memberId)}`;
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${c.memberToken}` },
        body: json,
        signal: AbortSignal.timeout(4000),
      });
      if (!r.ok) throw new Error(`crew server ${r.status}`);
      this.failures = 0;
      this.lastJson = json;
    } catch (e) {
      this.failures++;
      if (this.failures === 1 || this.failures % 10 === 0) this.log(`crew sync failed: ${e.message}`);
      this.queue();
    }
    clearTimeout(this.beat);
    this.beat = null;
    if (this.body.live.length) {
      this.beat = setTimeout(() => { this.beat = null; this.lastJson = null; this.queue(); }, HEARTBEAT);
      this.beat.unref?.();
    }
  }

  async offline() {
    clearTimeout(this.timer); clearTimeout(this.beat);
    if (!this.cfg() || !this.body?.live.length) return;
    this.body = { ...this.body, live: [] };
    await this.send();
    clearTimeout(this.timer); clearTimeout(this.beat);
  }
}
