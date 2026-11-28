//! Live session state machine. Port of src/sessions.js.
use crate::config::now_ms;
use crate::normalize::{Ev, Kind};
use crate::stats::Stats;
use crate::tokens;
use std::collections::{HashMap, HashSet};

const STALE_ACTIVE_MS: i64 = 15 * 60_000;
const SESSION_TTL_MS: i64 = 3 * 60 * 60_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State { Idle, Thinking, Working, Waiting, Compacting }

impl State {
    pub fn as_str(&self) -> &'static str {
        match self { State::Idle => "idle", State::Thinking => "thinking", State::Working => "working", State::Waiting => "waiting", State::Compacting => "compacting" }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Activity { pub category: &'static str, pub target: Option<String>, pub command: Option<String> }

#[derive(Clone, Debug)]
pub struct Session {
    pub key: String,
    pub agent: String,
    pub id: String,
    pub cwd: String,
    pub model: String,
    pub started_at: i64,
    pub last_event_at: i64,
    pub state: State,
    pub activity: Option<Activity>,
    pub turn_started_at: Option<i64>,
    pub idle_since: Option<i64>,
    pub files: HashSet<String>,
    pub tool_calls: u64,
    pub tokens: i64,
    pub subagents: u32,
    pub saw_tool_start: bool,
    pub transcript: String,
    pub token_cursor: Option<tokens::Cursor>,
    pub last_token_read: i64,
    pub plan: Option<(u32, u32)>,
    pub lines_added: u64,
    pub lines_removed: u64,
}

#[derive(Default)]
pub struct Store { pub sessions: HashMap<String, Session>, roots: HashMap<String, String> }

fn is_git(cmd: &str, word: &str) -> bool {
    // "git … commit" / "git … push" within one shell segment
    cmd.split(['|', ';', '&', '\n']).any(|seg| {
        let toks: Vec<&str> = seg.split_whitespace().collect();
        toks.iter().position(|t| *t == "git").map(|i| toks[i + 1..].contains(&word)).unwrap_or(false)
    })
}

impl Store {
    /// Git repo root for a folder, else the folder itself. Cached: hooks fire often.
    fn root_for(&mut self, cwd: &str) -> String {
        if let Some(r) = self.roots.get(cwd) { return r.clone(); }
        let r = crate::privacy::git_root(cwd).unwrap_or_else(|| cwd.to_string());
        if self.roots.len() > 500 { self.roots.clear(); }
        self.roots.insert(cwd.to_string(), r.clone());
        r
    }

    fn resolve_id(&self, ev: &Ev) -> String {
        if let Some(id) = &ev.session_id { return id.clone(); }
        self.sessions.values()
            .filter(|s| s.agent == ev.agent && ev.cwd.as_ref().map(|c| s.cwd.is_empty() || crate::privacy::is_inside(c, &s.cwd)).unwrap_or(true))
            .max_by_key(|s| s.last_event_at)
            .map(|s| s.id.clone())
            .unwrap_or_else(|| "default".into())
    }

    fn start_turn(s: &mut Session, stats: &mut Stats, count_prompt: bool) {
        if s.turn_started_at.is_none() {
            s.turn_started_at = Some(now_ms());
            s.idle_since = None;
            if count_prompt { stats.add(&s.agent, "prompts", 1); }
        }
    }

    fn end_turn(s: &mut Session, stats: &mut Stats, at: i64) {
        if let Some(t) = s.turn_started_at.take() { stats.add(&s.agent, "agentMs", (at - t).max(0)); }
        s.state = State::Idle;
        s.activity = None;
        s.idle_since = Some(at);
    }

    fn add_file(s: &mut Session, stats: &mut Stats, f: &Option<String>) {
        if let Some(f) = f {
            if s.files.len() < 5000 && s.files.insert(f.clone()) { stats.add(&s.agent, "filesEdited", 1); }
        }
    }

    /// Returns the touched session's key (None when it ended).
    pub fn apply(&mut self, ev: &Ev, stats: &mut Stats) -> Option<String> {
        let kind = ev.kind?;
        let id = self.resolve_id(ev);
        let key = format!("{}:{}", ev.agent, id);
        if kind == Kind::SessionEnd {
            if let Some(mut s) = self.sessions.remove(&key) { Self::end_turn(&mut s, stats, now_ms()); }
            return None;
        }
        let now = now_ms();
        // a project is the folder the session started in (or its git repo root); moving into
        // subfolders never creates a new project
        let root = ev.cwd.as_deref().map(|c| self.root_for(c));
        let s = self.sessions.entry(key.clone()).or_insert_with(|| {
            stats.add(&ev.agent, "sessions", 1);
            Session {
                key: key.clone(), agent: ev.agent.clone(), id, cwd: String::new(), model: String::new(),
                started_at: now, last_event_at: now, state: State::Idle, activity: None, turn_started_at: None,
                idle_since: Some(now), files: HashSet::new(), tool_calls: 0, tokens: 0, subagents: 0,
                saw_tool_start: false, transcript: String::new(), token_cursor: None, last_token_read: 0,
                plan: None, lines_added: 0, lines_removed: 0,
            }
        });
        s.last_event_at = now;
        if let Some(r) = root {
            let keep = !s.cwd.is_empty() && crate::privacy::is_inside(&r, &s.cwd);
            if !keep { s.cwd = r; stats.touch_project(&s.cwd); }
        }
        if let Some(m) = &ev.model { s.model = m.clone(); }
        if let Some(t) = &ev.transcript { s.transcript = t.clone(); }
        if let Some(p) = ev.plan { s.plan = Some(p); }
        let finished_edit = (ev.kind == Some(Kind::ToolEnd) && ev.ok) || ev.kind == Some(Kind::FileEdit);
        if let (true, Some((a, r))) = (finished_edit, ev.lines) {
            s.lines_added += a as u64;
            s.lines_removed += r as u64;
            stats.add(&s.agent, "linesAdded", a as i64);
            stats.add(&s.agent, "linesRemoved", r as i64);
        }
        let act = || Activity { category: ev.category, target: ev.target.clone(), command: ev.command.clone() };

        match kind {
            Kind::SessionStart | Kind::SessionEnd => {}
            Kind::Prompt => { Self::start_turn(s, stats, true); s.state = State::Thinking; s.activity = None; }
            Kind::Working => { Self::start_turn(s, stats, true); if s.state == State::Idle { s.state = State::Thinking; s.activity = None; } }
            Kind::Thinking => { Self::start_turn(s, stats, false); s.state = State::Thinking; }
            Kind::ToolStart => {
                Self::start_turn(s, stats, false);
                s.saw_tool_start = true;
                s.tool_calls += 1;
                stats.add(&s.agent, "toolCalls", 1);
                s.state = State::Working;
                s.activity = Some(act());
                if ev.category == "edit" { Self::add_file(s, stats, &ev.target); }
            }
            Kind::ToolEnd => {
                Self::start_turn(s, stats, false);
                if !s.saw_tool_start {
                    s.tool_calls += 1;
                    stats.add(&s.agent, "toolCalls", 1);
                    s.state = State::Working;
                    s.activity = Some(act());
                } else if s.state != State::Waiting {
                    s.state = State::Thinking;
                }
                if ev.category == "edit" { Self::add_file(s, stats, &ev.target); }
                if ev.category == "run" && ev.ok {
                    if let Some(c) = &ev.command {
                        if is_git(c, "commit") { stats.add(&s.agent, "commits", 1); }
                        if is_git(c, "push") { stats.add(&s.agent, "pushes", 1); }
                        if c.contains("gh pr create") { stats.add(&s.agent, "prs", 1); }
                    }
                }
            }
            Kind::FileEdit => {
                Self::start_turn(s, stats, false);
                Self::add_file(s, stats, &ev.target);
                s.state = State::Working;
                s.activity = Some(Activity { category: "edit", target: ev.target.clone(), command: None });
            }
            Kind::Waiting => { Self::start_turn(s, stats, false); s.state = State::Waiting; }
            Kind::Compacting => s.state = State::Compacting,
            Kind::TurnEnd => Self::end_turn(s, stats, now),
            Kind::SubagentStart => s.subagents += 1,
            Kind::SubagentStop => s.subagents = s.subagents.saturating_sub(1),
        }
        Some(key)
    }

    pub fn add_tokens(&mut self, key: &str, n: i64, stats: &mut Stats) {
        if n <= 0 { return; }
        if let Some(s) = self.sessions.get_mut(key) { s.tokens += n; stats.add(&s.agent, "tokens", n); }
    }

    pub fn prune(&mut self, stats: &mut Stats) -> bool {
        let t = now_ms();
        let mut changed = false;
        let mut remove = vec![];
        for s in self.sessions.values_mut() {
            let quiet = t - s.last_event_at;
            if quiet > SESSION_TTL_MS { Self::end_turn(s, stats, s.last_event_at); remove.push(s.key.clone()); changed = true; }
            else if s.state != State::Idle && quiet > STALE_ACTIVE_MS { Self::end_turn(s, stats, s.last_event_at); changed = true; }
        }
        for k in remove { self.sessions.remove(&k); }
        changed
    }

    pub fn next_prune_at(&self) -> i64 {
        self.sessions.values()
            .map(|s| s.last_event_at + if s.state == State::Idle { SESSION_TTL_MS } else { STALE_ACTIVE_MS } + 1)
            .min().unwrap_or(i64::MAX)
    }
}
