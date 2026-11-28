//! Core state + event loop + localhost hook server. Event-driven: the loop sleeps until either a
//! hook arrives or the moment the presence would change on its own; nothing polls.
use crate::config::{self, b, log, n, now_ms, s, HOST, VERSION};
use crate::discord::{Desired, Discord};
use crate::normalize::{hook_response, normalize, Kind};
use crate::presence::{self, Live};
use crate::privacy::project_name;
use crate::sessions::{Session, Store};
use crate::stats::Stats;
use crate::tokens;
use serde_json::{json, Value};
use std::io::Read;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

const MAX_BODY: u64 = 16 * 1024 * 1024;
const REASSERT_MS: i64 = 120_000;

pub struct Core {
    pub cfg: Value,
    pub store: Store,
    pub stats: Stats,
    pub activity: Option<Value>,
    pub live: Vec<Live>,
    last_sent: Option<String>,
    last_sent_at: i64,
    release_at: Option<i64>,
    stats_save_at: Option<i64>,
    next_wake: i64,
    crew_last: Option<String>,
    crew_sent_at: i64,
    crew_beat_at: Option<i64>,
}

pub struct Engine {
    pub core: Mutex<Core>,
    pub notify: Notify,
    pub discord: Discord,
    pub port: u16,
    pub started: i64,
    pub server_error: Mutex<Option<String>>,
    crew_failures: Arc<AtomicU32>,
    crew_reset: Arc<Mutex<bool>>,
    on_change: Mutex<Option<Box<dyn Fn(&str) + Send>>>,
}

impl Engine {
    pub fn new() -> Arc<Self> {
        let cfg = config::load();
        let port = config::port(&cfg);
        let discord = Discord::spawn(s(&cfg, &["discord", "clientId"]).to_string());
        Arc::new(Engine {
            core: Mutex::new(Core {
                cfg, store: Store::default(), stats: Stats::load(), activity: None, live: vec![],
                last_sent: None, last_sent_at: 0, release_at: None, stats_save_at: None, next_wake: i64::MAX,
                crew_last: None, crew_sent_at: 0, crew_beat_at: None,
            }),
            notify: Notify::new(), discord, port, started: now_ms(), server_error: Mutex::new(None),
            crew_failures: Arc::new(AtomicU32::new(0)), crew_reset: Arc::new(Mutex::new(false)),
            on_change: Mutex::new(None),
        })
    }

    pub fn set_on_change(&self, f: Box<dyn Fn(&str) + Send>) { *self.on_change.lock().unwrap() = Some(f); }

    pub fn reload(&self) {
        let mut c = self.core.lock().unwrap();
        c.cfg = config::load();
        c.last_sent = None;
        drop(c);
        self.notify.notify_one();
    }

    pub fn handle_hook(&self, agent: &str, payload: &Value) {
        let evs = normalize(agent, payload);
        if evs.is_empty() { return; }
        let mut guard = self.core.lock().unwrap();
        let c = &mut *guard;
        for ev in &evs {
            let Some(key) = c.store.apply(ev, &mut c.stats) else { continue };
            // tokens: Claude Code / Codex transcripts, read incrementally at turn end (and every 30s of tool use)
            let Some(sess) = c.store.sessions.get_mut(&key) else { continue };
            if !(sess.agent == "claude-code" || sess.agent == "codex") || sess.transcript.is_empty() { continue; }
            let now = now_ms();
            if sess.token_cursor.is_none() {
                sess.token_cursor = Some(tokens::Cursor { offset: tokens::file_size(&sess.transcript), ..Default::default() });
                continue;
            }
            let due = ev.kind == Some(Kind::TurnEnd) || (ev.kind == Some(Kind::ToolEnd) && now - sess.last_token_read > 30_000);
            if !due { continue; }
            sess.last_token_read = now;
            let mut cur = sess.token_cursor.take().unwrap();
            let added = tokens::read_new(&sess.transcript.clone(), &mut cur);
            sess.token_cursor = Some(cur);
            c.store.add_tokens(&key, added, &mut c.stats);
        }
        drop(guard);
        self.notify.notify_one();
    }

    pub async fn run(self: Arc<Self>) {
        loop {
            let wake = self.core.lock().unwrap().next_wake;
            let wait = (wake - now_ms()).clamp(0, 6 * 3600 * 1000) as u64;
            tokio::select! {
                _ = self.notify.notified() => { tokio::time::sleep(Duration::from_millis(250)).await; }
                _ = tokio::time::sleep(Duration::from_millis(wait.max(50))) => {}
            }
            self.flush();
        }
    }

    pub fn flush(&self) {
        let now = now_ms();
        let mut guard = self.core.lock().unwrap();
        let c = &mut *guard;
        c.store.prune(&mut c.stats);
        let sessions: Vec<&Session> = c.store.sessions.values().collect();
        let built = presence::build(&sessions, &mut c.stats, &c.cfg, now);
        let paused = b(&c.cfg, &["presence", "paused"]);
        let activity = if paused { None } else { built.activity };
        c.live = if paused { vec![] } else { built.live };
        let mut next = built.next_change_at.min(c.store.next_prune_at());

        let json = serde_json::to_string(&activity).unwrap_or_default();
        let client_id = s(&c.cfg, &["discord", "clientId"]).to_string();
        let gap = (n(&c.cfg, &["presence", "minUpdateSeconds"]) * 1000.0) as i64;
        if c.last_sent.as_deref() != Some(json.as_str()) {
            if now - c.last_sent_at < gap {
                next = next.min(c.last_sent_at + gap);
            } else {
                let wanted = activity.is_some() || self.discord.current().wanted;
                self.discord.set(Desired { client_id: client_id.clone(), wanted, activity: activity.clone() });
                c.last_sent = Some(json);
                c.last_sent_at = now;
                // nothing to show: let go of the Discord pipe after a minute
                c.release_at = if activity.is_none() { Some(now + 60_000) } else { None };
            }
        } else if self.discord.current().client_id != client_id {
            let d = self.discord.current();
            self.discord.set(Desired { client_id, ..d });
        }
        if let Some(r) = c.release_at {
            if now >= r { self.discord.set(Desired { client_id: s(&c.cfg, &["discord", "clientId"]).into(), wanted: false, activity: None }); c.release_at = None; }
            else { next = next.min(r); }
        }
        if c.stats.dirty && c.stats_save_at.is_none() { c.stats_save_at = Some(now + 30_000); }
        if let Some(t) = c.stats_save_at {
            if now >= t { c.stats.save(); c.stats_save_at = None; } else { next = next.min(t); }
        }
        // Self-heal: Discord can drop an activity (its own reconnects, another client using the same
        // app). While something is shown, re-assert it every 2 minutes; one tiny write, no polling.
        if activity.is_some() && c.last_sent.is_some() {
            if now - c.last_sent_at >= REASSERT_MS {
                self.discord.resend();
                c.last_sent_at = now;
            }
            next = next.min(c.last_sent_at + REASSERT_MS);
        }
        next = next.min(self.crew_tick(c, now));
        c.next_wake = next;
        c.activity = activity.clone();
        let label = if paused { "Paused: not sharing".to_string() }
            else if let Some(a) = &activity { a["details"].as_str().unwrap_or("").to_string() }
            else { "No active agents".to_string() };
        drop(guard);
        if let Some(f) = self.on_change.lock().unwrap().as_ref() { f(&label); }
    }

    // ---------- crew (opt-in; shares only the sanitized `live` text Discord already shows) ----------

    fn crew_body(c: &mut Core) -> Option<(String, String, Value)> {
        let cr = &c.cfg["crew"];
        if !b(cr, &["enabled"]) { return None; }
        let (server, code, id, token) = (s(cr, &["server"]), s(cr, &["code"]), s(cr, &["memberId"]), s(cr, &["memberToken"]));
        if server.is_empty() || code.is_empty() || id.is_empty() || token.is_empty() { return None; }
        let today = c.stats.today();
        let pick = |f: &str| today[f].as_i64().unwrap_or(0);
        let body = json!({
            "name": s(cr, &["name"]).chars().take(32).collect::<String>(),
            "live": c.live.iter().take(5).collect::<Vec<_>>(),
            "today": { "prompts": pick("prompts"), "toolCalls": pick("toolCalls"), "filesEdited": pick("filesEdited"),
                       "tokens": pick("tokens"), "commits": pick("commits"), "prs": pick("prs"), "agentMs": pick("agentMs") },
            "streak": c.stats.streak(),
        });
        let url = format!("{}/v1/crews/{}/members/{}", server.trim_end_matches('/'), code, id);
        Some((url, token.to_string(), body))
    }

    fn crew_tick(&self, c: &mut Core, now: i64) -> i64 {
        if std::mem::take(&mut *self.crew_reset.lock().unwrap()) { c.crew_last = None; }
        let Some((url, token, body)) = Self::crew_body(c) else { return i64::MAX };
        let js = body.to_string();
        let beat_due = c.crew_beat_at.map(|t| now >= t).unwrap_or(false);
        if c.crew_last.as_deref() == Some(js.as_str()) && !beat_due { return c.crew_beat_at.unwrap_or(i64::MAX); }
        let fails = self.crew_failures.load(Ordering::Relaxed);
        let backoff = if fails > 0 { (5000i64 << fails.min(6)).min(300_000) } else { 0 };
        let earliest = c.crew_sent_at + 15_000 + backoff;
        if now < earliest { return earliest; }
        c.crew_sent_at = now;
        c.crew_last = Some(js.clone());
        c.crew_beat_at = if c.live.is_empty() { None } else { Some(now + 90_000) };
        let (failures, reset) = (self.crew_failures.clone(), self.crew_reset.clone());
        std::thread::spawn(move || {
            let r = ureq::post(&url).timeout(Duration::from_secs(4))
                .set("authorization", &format!("Bearer {token}")).set("content-type", "application/json").send_string(&js);
            match r {
                Ok(_) => failures.store(0, Ordering::Relaxed),
                Err(e) => {
                    let f = failures.fetch_add(1, Ordering::Relaxed) + 1;
                    if f == 1 || f % 10 == 0 { log(&format!("crew sync failed: {e}")); }
                    *reset.lock().unwrap() = true;
                }
            }
        });
        c.crew_beat_at.unwrap_or(i64::MAX).min(now + 15_000)
    }

    /// Final crew "offline" + stats save, before quitting.
    pub fn shutdown(&self) {
        let mut guard = self.core.lock().unwrap();
        let c = &mut *guard;
        c.stats.save();
        c.live.clear();
        if let Some((url, token, body)) = Self::crew_body(c) {
            let _ = ureq::post(&url).timeout(Duration::from_secs(3))
                .set("authorization", &format!("Bearer {token}")).set("content-type", "application/json").send_string(&body.to_string());
        }
    }

    pub fn status_json(&self) -> Value {
        let c = self.core.lock().unwrap();
        let st = self.discord.status.lock().unwrap().clone();
        let sessions: Vec<Value> = c.store.sessions.values().map(|s| json!({
            "agent": s.agent, "id": s.id.chars().take(8).collect::<String>(), "project": project_name(&s.cwd),
            "cwd": s.cwd, "state": s.state.as_str(), "activity": s.activity.as_ref().map(|a| a.category),
            "files": s.files.len(), "toolCalls": s.tool_calls, "tokens": s.tokens, "model": s.model,
            "turnStartedAt": s.turn_started_at, "lastEventAt": s.last_event_at,
        })).collect();
        let mut stats_today = c.stats.today();
        if stats_today.is_null() { stats_today = json!({}); }
        json!({
            "version": VERSION, "native": true, "pid": std::process::id(),
            "uptimeSec": (now_ms() - self.started) / 1000, "rssMB": Value::Null,
            "discord": { "configured": true, "connected": st.connected, "user": st.user },
            "sessions": sessions, "presence": c.activity, "today": stats_today,
            "paused": b(&c.cfg, &["presence", "paused"]),
            "crew": if b(&c.cfg, &["crew", "enabled"]) { json!({ "server": c.cfg["crew"]["server"], "name": c.cfg["crew"]["name"] }) } else { Value::Null },
        })
    }
}

// ---------- localhost HTTP server ----------

fn respond(req: tiny_http::Request, code: u16, body: &str) {
    let h = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap();
    let _ = req.respond(tiny_http::Response::from_string(body).with_status_code(code).with_header(h));
}

fn header<'a>(req: &'a tiny_http::Request, name: &str) -> Option<&'a str> {
    req.headers().iter().find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name)).map(|h| h.value.as_str())
}

/// Bind the hook port. If an older Node daemon holds it, ask it to step aside.
fn bind(port: u16) -> Result<tiny_http::Server, String> {
    for attempt in 0..6 {
        match tiny_http::Server::http((HOST, port)) {
            Ok(s) => return Ok(s),
            Err(e) => {
                if attempt == 0 {
                    let _ = ureq::post(&format!("http://{HOST}:{port}/v1/shutdown")).timeout(Duration::from_secs(2)).send_string("");
                }
                if attempt == 5 { return Err(format!("port {port} is in use: {e}")); }
                std::thread::sleep(Duration::from_millis(400));
            }
        }
    }
    Err("unreachable".into())
}

pub fn serve(engine: Arc<Engine>, on_quit: Box<dyn Fn() + Send>) {
    let port = engine.port;
    let server = match bind(port) {
        Ok(s) => s,
        Err(e) => { log(&e); *engine.server_error.lock().unwrap() = Some(e); return; }
    };
    log(&format!("copresence {VERSION} listening on {HOST}:{port}"));
    std::thread::spawn(move || {
        let allowed = [format!("{HOST}:{port}"), format!("localhost:{port}")];
        for mut req in server.incoming_requests() {
            // Block browsers (CSRF / DNS rebinding): they always send Origin on cross-site requests.
            let host_ok = header(&req, "Host").map(|h| allowed.iter().any(|a| a == h)).unwrap_or(false);
            if header(&req, "Origin").is_some() || !host_ok { respond(req, 403, "{\"error\":\"forbidden\"}"); continue; }
            let path = req.url().split('?').next().unwrap_or("").to_string();
            let method = req.method().clone();
            let mut body = String::new();
            let mut raw = vec![];
            let _ = req.as_reader().take(MAX_BODY).read_to_end(&mut raw);
            if !raw.is_empty() { body = String::from_utf8_lossy(&raw).into_owned(); }
            match (method, path.as_str()) {
                (tiny_http::Method::Post, p) if p.starts_with("/v1/hook/") => {
                    let agent = p["/v1/hook/".len()..].to_string();
                    let payload: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                    respond(req, 200, hook_response(&agent, &payload)); // answer first: never make the agent wait
                    engine.handle_hook(&agent, &payload);
                }
                (tiny_http::Method::Get, "/v1/health") => respond(req, 200, &json!({ "ok": true, "version": VERSION, "pid": std::process::id(), "native": true }).to_string()),
                (tiny_http::Method::Get, "/v1/status") => respond(req, 200, &engine.status_json().to_string()),
                (tiny_http::Method::Post, "/v1/reload") => { engine.reload(); respond(req, 200, "{\"ok\":true}"); }
                (tiny_http::Method::Post, "/v1/shutdown") => { respond(req, 200, "{\"ok\":true}"); on_quit(); }
                _ => respond(req, 404, "{\"error\":\"not found\"}"),
            }
        }
    });
}
