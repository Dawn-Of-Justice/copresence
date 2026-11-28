// Builds the Discord activity from live sessions. Pure function: returns the activity plus the
// timestamp at which the output would change on its own (rotation, autopilot, idle-clear), so the
// daemon can sleep until then instead of polling. Elapsed time is rendered by Discord itself.
import path from 'node:path';
import { AGENTS } from './normalize.js';
import { visibility, projectName } from './privacy.js';

const MAX = 128;

export function clip(s, n = MAX) {
  s = String(s ?? '').trim();
  if (s.length > n) s = s.slice(0, n - 1).trimEnd() + '…';
  return s.length < 2 ? (s + '  ').slice(0, 2) : s;
}

export function fmtTokens(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const base = (p) => path.basename(String(p).replace(/[\\/]+$/, ''));

const RE_TEST = /\b(test|tests|jest|vitest|pytest|mocha|playwright|rspec|phpunit|ctest)\b/;
const RE_BUILD = /\b(build|tsc|webpack|make|gradle|mvn|compile|cmake)\b/;
const RE_INSTALL = /\b(npm|pnpm|yarn|bun|pip|pip3|uv|cargo|poetry)\s+(install|add|i|sync)\b/;
const RE_GIT = /^\s*(git|gh)\b/;

function runPhrase(command, showCommands) {
  const c = command || '';
  if (RE_TEST.test(c)) return 'Running tests';
  if (RE_INSTALL.test(c)) return 'Installing packages';
  if (RE_BUILD.test(c)) return 'Building';
  if (RE_GIT.test(c)) return 'Using git';
  if (showCommands && c) {
    const prog = base(c.trim().split(/\s+/)[0].replace(/^["']|["']$/g, ''));
    if (prog) return `Running ${prog}`;
  }
  return 'Running commands';
}

export function phrase(s, vis, privacy) {
  if (vis.generic) return s.state === 'idle' ? 'Idle' : 'Coding';
  switch (s.state) {
    case 'waiting': return 'Waiting for approval';
    case 'compacting': return 'Compacting context';
    case 'idle': return 'Idle · waiting for input';
    case 'thinking': return s.subagents > 0 ? `Running ${plural(s.subagents, 'subagent')}` : 'Thinking';
  }
  const a = s.activity || {};
  const file = vis.showFiles && a.target ? base(a.target) : '';
  switch (a.category) {
    case 'edit': return file ? `Editing ${file}` : 'Editing code';
    case 'read': return file ? `Reading ${file}` : 'Reading code';
    case 'run': return runPhrase(a.command, privacy.showCommands);
    case 'web': return 'Researching';
    case 'delegate': return 'Delegating to subagents';
    case 'mcp': return 'Using tools';
    case 'plan': return 'Planning';
    default: return 'Working';
  }
}

function isActive(s) { return s.state !== 'idle'; }

/**
 * @returns {{ activity: object|null, nextChangeAt: number, live: object[] }}
 */
export function buildPresence({ sessions, stats, config, now = Date.now() }) {
  const { privacy, presence: P, assets, discord } = config;
  const shown = [];
  for (const s of sessions) {
    const vis = visibility(s.cwd, privacy);
    if (!vis.invisible) shown.push({ s, vis });
  }
  const live = shown.map(({ s, vis }) => ({
    agent: s.agent,
    state: s.state,
    phrase: phrase(s, vis, privacy),
    project: vis.showProject && !vis.generic ? projectName(s.cwd) : undefined,
  }));
  if (!shown.length) return { activity: null, nextChangeAt: Infinity, live };

  let nextChangeAt = Infinity;
  const active = shown.filter(({ s }) => isActive(s)).sort((a, b) => b.s.lastEventAt - a.s.lastEventAt);
  let featured;
  if (active.length) {
    const waiting = active.filter(({ s }) => s.state === 'waiting');
    if (waiting.length) featured = waiting[0];
    else if (active.length === 1) featured = active[0];
    else {
      // rotate deterministically by wall-clock slot: no counters, no timers while nothing changes
      const slot = Math.max(5, P.rotateSeconds) * 1000;
      const ordered = [...active].sort((a, b) => (a.s.key < b.s.key ? -1 : 1));
      featured = ordered[Math.floor(now / slot) % ordered.length];
      nextChangeAt = Math.min(nextChangeAt, (Math.floor(now / slot) + 1) * slot);
    }
  } else {
    const latest = shown.reduce((a, b) => ((b.s.idleSince ?? 0) > (a.s.idleSince ?? 0) ? b : a));
    const clearAt = (latest.s.idleSince ?? now) + P.clearAfterIdleMinutes * 60_000;
    if (now >= clearAt) return { activity: null, nextChangeAt: Infinity, live };
    featured = latest;
    nextChangeAt = Math.min(nextChangeAt, clearAt);
  }

  const { s, vis } = featured;
  const name = AGENTS[s.agent] || s.agent;
  const today = stats?.today() || {};
  const streak = stats?.streak() || 0;

  // state line parts, most interesting first; keep at most 3
  const parts = [];
  const othersActive = active.length - (isActive(s) ? 1 : 0);
  if (vis.showProject && !vis.generic && s.cwd) parts.push(`In ${projectName(s.cwd)}`);
  if (othersActive > 0) parts.push(`+${plural(othersActive, 'agent')} active`);
  if (s.turnStartedAt != null) {
    const autoAt = s.turnStartedAt + P.autopilotMinutes * 60_000;
    if (now >= autoAt && s.state !== 'waiting') parts.push('Autonomous');
    else if (now < autoAt) nextChangeAt = Math.min(nextChangeAt, autoAt);
  }
  if (!vis.generic && s.files.size) parts.push(plural(s.files.size, 'file'));
  if (today.prs > 0) parts.push(`${plural(today.prs, 'PR')} today`);
  else if (today.commits > 0) parts.push(`${plural(today.commits, 'commit')} today`);
  if (streak >= 2) parts.push(`${streak}-day streak`);
  if (privacy.showTokens && s.tokens > 0 && !vis.generic) parts.push(`${fmtTokens(s.tokens)} tokens`);

  let state = '';
  for (const p of parts.slice(0, 3)) {
    const next = state ? `${state} · ${p}` : p;
    if (next.length > MAX) break;
    state = next;
  }

  const model = privacy.showModel && s.model && !vis.generic ? ` · ${s.model}` : '';
  const activity = {
    details: clip(vis.generic ? phrase(s, vis, privacy) : `${name} · ${phrase(s, vis, privacy)}`),
    state: clip(state || (vis.generic ? 'Heads down' : 'Pair programming')),
    timestamps: { start: isActive(s) && s.turnStartedAt ? s.turnStartedAt : s.startedAt },
    assets: {
      large_image: (vis.generic ? assets.default : assets[s.agent]) || assets.default,
      large_text: clip(vis.generic ? 'Coding' : `${name}${model}`),
    },
    type: [0, 2, 3, 5].includes(discord.activityType) ? discord.activityType : 0,
    instance: false,
  };
  if ([0, 1, 2].includes(discord.statusDisplayType)) activity.status_display_type = discord.statusDisplayType;
  const small = assets.small?.[s.state === 'compacting' ? 'thinking' : s.state];
  if (small) {
    const bits = [];
    if (streak >= 1) bits.push(`${streak}-day streak`);
    if (privacy.showTokens && today.tokens) bits.push(`${fmtTokens(today.tokens)} tokens today`);
    else if (today.prompts) bits.push(`${plural(today.prompts, 'prompt')} today`);
    activity.assets.small_image = small;
    activity.assets.small_text = clip(bits.join(' · ') || s.state);
  }
  const buttons = (discord.buttons || [])
    .filter((b) => b && typeof b.label === 'string' && /^https:\/\//.test(b.url || ''))
    .slice(0, 2)
    .map((b) => ({ label: b.label.slice(0, 32), url: b.url.slice(0, 512) }));
  if (buttons.length) activity.buttons = buttons;

  return { activity, nextChangeAt, live };
}
