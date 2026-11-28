//! Builds the Discord activity. Pure: returns the activity and when it would next change on its
//! own, so the engine sleeps until then instead of polling. Port of src/presence.js.
use crate::config::{b, n};
use crate::normalize::agent_name;
use crate::privacy::{project_name, visibility, Vis};
use crate::sessions::{Session, State};
use crate::stats::Stats;
use serde_json::{json, Value};

const MAX: usize = 128;

pub fn clip(s: &str) -> String {
    let t = s.trim();
    let out: String = if t.chars().count() > MAX { t.chars().take(MAX - 1).collect::<String>().trim_end().to_string() + "…" } else { t.to_string() };
    if out.chars().count() < 2 { format!("{out:<2}") } else { out }
}

pub fn fmt_tokens(n: i64) -> String {
    let f = n as f64;
    if f >= 1e9 { format!("{:.1}B", f / 1e9) } else if f >= 1e6 { format!("{:.1}M", f / 1e6) }
    else if f >= 1e3 { format!("{:.1}k", f / 1e3) } else { n.to_string() }
}

fn plural(n: i64, w: &str) -> String { format!("{n} {w}{}", if n == 1 { "" } else { "s" }) }
fn base(p: &str) -> String { project_name(p) }

fn has_word(c: &str, words: &[&str]) -> bool {
    c.split(|ch: char| !ch.is_alphanumeric()).any(|w| words.contains(&w))
}

fn run_phrase(cmd: &str, show_commands: bool) -> String {
    let c = cmd.to_lowercase();
    if has_word(&c, &["test", "tests", "jest", "vitest", "pytest", "mocha", "playwright", "rspec", "phpunit", "ctest"]) { return "Running tests".into(); }
    let toks: Vec<&str> = c.split_whitespace().collect();
    let install = toks.windows(2).any(|w| ["npm", "pnpm", "yarn", "bun", "pip", "pip3", "uv", "cargo", "poetry"].contains(&w[0]) && ["install", "add", "i", "sync"].contains(&w[1]));
    if install { return "Installing packages".into(); }
    if has_word(&c, &["build", "tsc", "webpack", "make", "gradle", "mvn", "compile", "cmake"]) { return "Building".into(); }
    if matches!(toks.first(), Some(&"git") | Some(&"gh")) { return "Using git".into(); }
    if show_commands {
        if let Some(first) = cmd.split_whitespace().next() {
            let prog = base(first.trim_matches(['"', '\'']));
            if !prog.is_empty() { return format!("Running {prog}"); }
        }
    }
    "Running commands".into()
}

pub fn phrase(s: &Session, vis: &Vis, privacy: &Value) -> String {
    if vis.generic { return if s.state == State::Idle { "Idle".into() } else { "Coding".into() }; }
    match s.state {
        State::Waiting => return "Waiting for approval".into(),
        State::Compacting => return "Compacting context".into(),
        State::Idle => return "Idle · waiting for input".into(),
        State::Thinking => return if s.subagents > 0 { format!("Running {}", plural(s.subagents as i64, "subagent")) } else { "Thinking".into() },
        State::Working => {}
    }
    let a = s.activity.clone().unwrap_or_default();
    let file = if vis.show_files { a.target.as_deref().map(base).filter(|f| !f.is_empty()) } else { None };
    match a.category {
        "edit" => file.map(|f| format!("Editing {f}")).unwrap_or_else(|| "Editing code".into()),
        "read" => file.map(|f| format!("Reading {f}")).unwrap_or_else(|| "Reading code".into()),
        "run" => run_phrase(a.command.as_deref().unwrap_or(""), b(privacy, &["showCommands"])),
        "web" => "Researching".into(),
        "delegate" => "Delegating to subagents".into(),
        "mcp" => "Using tools".into(),
        "plan" => "Planning".into(),
        _ => "Working".into(),
    }
}

// ---------- configurable status line ----------

/// Every item someone can put on the second line, in the default order.
pub const ITEMS: &[&str] = &[
    "project", "agents", "autonomous", "plan", "files", "lines", "prs", "streak",
    "tokens", "tokensToday", "timeToday", "promptsToday", "tools", "model",
];
pub const DEFAULT_ITEMS: &[&str] = &["project", "agents", "autonomous", "plan", "files", "prs", "streak", "tokens"];

pub fn item_list(p: &Value) -> Vec<String> {
    match p["items"].as_array() {
        Some(a) => a.iter().filter_map(|x| x.as_str()).filter(|x| ITEMS.contains(x)).map(String::from).collect(),
        None => DEFAULT_ITEMS.iter().map(|s| s.to_string()).collect(),
    }
}

pub struct ItemCtx<'a> {
    pub s: &'a Session,
    pub vis: &'a Vis,
    pub privacy: &'a Value,
    pub p: &'a Value,
    pub stats: &'a Stats,
    pub streak: i64,
    pub others: i64,
    pub now: i64,
}

fn dur(ms: i64) -> String {
    let m = ms / 60_000;
    if m < 60 { format!("{m}m") } else { format!("{}h {}m", m / 60, m % 60) }
}

/// Text for one item, or None when it has nothing to say right now.
fn item_text(id: &str, c: &ItemCtx, auto_next: &mut i64) -> Option<String> {
    let s = c.s;
    let open = !c.vis.generic; // hidden projects only get project-free items
    let tokens_ok = b(c.privacy, &["showTokens"]);
    match id {
        "project" => (c.vis.show_project && open && !s.cwd.is_empty()).then(|| format!("In {}", project_name(&s.cwd))),
        "agents" => (c.others > 0).then(|| format!("+{} active", plural(c.others, "agent"))),
        "autonomous" => {
            let t = s.turn_started_at?;
            let at = t + (n(c.p, &["autopilotMinutes"]) * 60_000.0) as i64;
            if c.now >= at && s.state != State::Waiting { Some("Autonomous".into()) }
            else { if c.now < at { *auto_next = (*auto_next).min(at); } None }
        }
        "plan" => s.plan.filter(|(_, t)| *t > 0).map(|(d, t)| format!("Plan {d}/{t}")),
        "files" => (open && !s.files.is_empty()).then(|| plural(s.files.len() as i64, "file")),
        "lines" => (open && s.lines_added + s.lines_removed > 0).then(|| format!("+{} −{} lines", s.lines_added, s.lines_removed)),
        "prs" => {
            let (prs, commits) = (c.stats.today_n("prs"), c.stats.today_n("commits"));
            if prs > 0 { Some(format!("{} today", plural(prs, "PR"))) }
            else if commits > 0 { Some(format!("{} today", plural(commits, "commit"))) } else { None }
        }
        "streak" => (c.streak >= 2).then(|| format!("{}-day streak", c.streak)),
        "tokens" => (tokens_ok && open && s.tokens > 0).then(|| format!("{} tokens", fmt_tokens(s.tokens))),
        "tokensToday" => { let t = c.stats.today_n("tokens"); (tokens_ok && t > 0).then(|| format!("{} tokens today", fmt_tokens(t))) }
        "timeToday" => { let t = c.stats.today_n("agentMs"); (t >= 60_000).then(|| format!("{} today", dur(t))) }
        "promptsToday" => { let t = c.stats.today_n("prompts"); (t > 0).then(|| format!("{} today", plural(t, "prompt"))) }
        "tools" => (s.tool_calls > 0).then(|| plural(s.tool_calls as i64, "tool call")),
        "model" => (open && b(c.privacy, &["showModel"]) && !s.model.is_empty()).then(|| s.model.clone()),
        _ => None,
    }
}

/// The chosen items that currently have something to show, in the user's order.
pub fn status_items(c: &ItemCtx, ids: &[String]) -> (Vec<String>, i64) {
    let mut auto_next = i64::MAX;
    let parts = ids.iter().filter_map(|id| item_text(id, c, &mut auto_next)).collect();
    (parts, auto_next)
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct Live { pub agent: String, pub state: String, pub phrase: String, pub project: Option<String> }

pub struct Built { pub activity: Option<Value>, pub next_change_at: i64, pub live: Vec<Live> }

pub fn build(sessions: &[&Session], stats: &mut Stats, cfg: &Value, now: i64) -> Built {
    let privacy = &cfg["privacy"];
    let p = &cfg["presence"];
    let shown: Vec<(&Session, Vis)> = sessions.iter().map(|s| (*s, visibility(&s.cwd, privacy))).filter(|(_, v)| !v.invisible).collect();
    let live: Vec<Live> = shown.iter().map(|(s, v)| Live {
        agent: s.agent.clone(), state: s.state.as_str().into(), phrase: phrase(s, v, privacy),
        project: if v.show_project && !v.generic { Some(project_name(&s.cwd)) } else { None },
    }).collect();
    if shown.is_empty() { return Built { activity: None, next_change_at: i64::MAX, live }; }

    let mut next = i64::MAX;
    let mut active: Vec<&(&Session, Vis)> = shown.iter().filter(|(s, _)| s.state != State::Idle).collect();
    active.sort_by_key(|(s, _)| -s.last_event_at);
    let featured: &(&Session, Vis);
    if !active.is_empty() {
        if let Some(w) = active.iter().find(|(s, _)| s.state == State::Waiting) { featured = *w; }
        else if active.len() == 1 { featured = active[0]; }
        else {
            let slot = (n(p, &["rotateSeconds"]).max(5.0) * 1000.0) as i64;
            let mut ordered = active.clone();
            ordered.sort_by(|a, b| a.0.key.cmp(&b.0.key));
            featured = ordered[((now / slot) as usize) % ordered.len()];
            next = next.min((now / slot + 1) * slot);
        }
    } else {
        let latest = shown.iter().max_by_key(|(s, _)| s.idle_since.unwrap_or(0)).unwrap();
        let clear_at = latest.0.idle_since.unwrap_or(now) + (n(p, &["clearAfterIdleMinutes"]) * 60_000.0) as i64;
        if now >= clear_at { return Built { activity: None, next_change_at: i64::MAX, live }; }
        featured = latest;
        next = next.min(clear_at);
    }

    let (s, vis) = (featured.0, featured.1);
    let name = agent_name(&s.agent);
    let streak = stats.streak() as i64;
    let others = active.len() as i64 - if s.state != State::Idle { 1 } else { 0 };
    let ctx = ItemCtx { s, vis: &vis, privacy, p, stats: &*stats, streak, others, now };
    let (parts, auto_next) = status_items(&ctx, &item_list(p));
    next = next.min(auto_next);
    let max_items = (n(p, &["maxItems"]) as usize).clamp(1, 4);

    let mut state = String::new();
    for part in parts.iter().take(max_items) {
        let nx = if state.is_empty() { part.clone() } else { format!("{state} · {part}") };
        if nx.chars().count() > MAX { break; }
        state = nx;
    }
    if state.is_empty() { state = if vis.generic { "Heads down".into() } else { "Pair programming".into() }; }

    let ph = phrase(s, &vis, privacy);
    let model = if b(privacy, &["showModel"]) && !s.model.is_empty() && !vis.generic { format!(" · {}", s.model) } else { String::new() };
    let assets = &cfg["assets"];
    let large = if vis.generic { assets["default"].as_str() } else { assets[s.agent.as_str()].as_str() }.or(assets["default"].as_str()).unwrap_or("copresence");
    let start = if s.state != State::Idle { s.turn_started_at.unwrap_or(s.started_at) } else { s.started_at };
    let at = cfg["discord"]["activityType"].as_i64().filter(|t| [0, 2, 3, 5].contains(t)).unwrap_or(0);

    let mut activity = json!({
        "details": clip(&if vis.generic { ph.clone() } else { format!("{name} · {ph}") }),
        "state": clip(&state),
        "timestamps": { "start": start },
        "assets": { "large_image": large, "large_text": clip(&if vis.generic { "Coding".into() } else { format!("{name}{model}") }) },
        "type": at,
        "instance": false,
    });
    if let Some(sd) = cfg["discord"]["statusDisplayType"].as_i64().filter(|t| (0..=2).contains(t)) { activity["status_display_type"] = json!(sd); }
    let buttons: Vec<Value> = cfg["discord"]["buttons"].as_array().map(|a| a.iter()
        .filter(|x| x["label"].is_string() && x["url"].as_str().map(|u| u.starts_with("https://")).unwrap_or(false))
        .take(2)
        .map(|x| json!({ "label": x["label"].as_str().unwrap().chars().take(32).collect::<String>(), "url": x["url"] }))
        .collect()).unwrap_or_default();
    if !buttons.is_empty() { activity["buttons"] = json!(buttons); }

    Built { activity: Some(activity), next_change_at: next, live }
}
