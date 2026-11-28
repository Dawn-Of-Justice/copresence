//! Paths + config. Same files and format as the Node version (~/.copresence/config.json),
//! so settings carry over in both directions.
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const HOST: &str = "127.0.0.1";
pub const DEFAULT_PORT: u16 = 47873;
pub const SHARED_CLIENT_ID: &str = "1576130799433023662";

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Windows: %USERPROFILE% (HOME as a fallback). macOS/Linux: $HOME only, so a stray USERPROFILE
/// (WSL interop, some shells) can't move the config somewhere else.
pub fn home_dir() -> PathBuf {
    let var = if cfg!(windows) { std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) } else { std::env::var_os("HOME") };
    var.filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}

pub fn data_dir() -> PathBuf {
    std::env::var_os("COPRESENCE_HOME").map(PathBuf::from).unwrap_or_else(|| home_dir().join(".copresence"))
}

pub fn config_file() -> PathBuf { data_dir().join("config.json") }
pub fn stats_file() -> PathBuf { data_dir().join("stats.json") }
pub fn log_file() -> PathBuf { data_dir().join("app.log") }
pub fn backups_dir() -> PathBuf { data_dir().join("backups") }
pub fn bin_dir() -> PathBuf { data_dir().join("bin") }

pub fn defaults() -> Value {
    json!({
        "port": DEFAULT_PORT,
        "discord": { "clientId": SHARED_CLIENT_ID, "activityType": 0, "statusDisplayType": 0, "buttons": [] },
        "assets": {
            "claude-code": "claude-code", "codex": "codex", "cursor": "cursor", "gemini": "gemini",
            "opencode": "copresence", "default": "copresence",
            "small": { "working": "", "thinking": "", "waiting": "", "idle": "" }
        },
        "privacy": {
            "showProjectName": false, "showFileNames": false, "showCommands": false,
            "showModel": true, "showTokens": true,
            "publicProjects": [], "hiddenProjects": [], "hiddenMode": "generic"
        },
        "presence": {
            "rotateSeconds": 20, "autopilotMinutes": 5, "clearAfterIdleMinutes": 20,
            "minUpdateSeconds": 4, "paused": false,
            "items": ["project", "agents", "autonomous", "plan", "files", "prs", "streak", "tokens"],
            "maxItems": 3
        },
        "daemon": { "idleExitMinutes": 10 },
        "crew": { "enabled": false, "server": "", "code": "", "name": "", "memberId": "", "memberToken": "" },
        "app": { "autoUpdateCheck": true }
    })
}

/// Deep-merge `over` onto `base` (objects merge, everything else replaces).
pub fn merge(base: &mut Value, over: &Value) {
    match (base, over) {
        (Value::Object(b), Value::Object(o)) => {
            for (k, v) in o {
                match b.get_mut(k) {
                    Some(bv) if bv.is_object() && v.is_object() => merge(bv, v),
                    _ => { b.insert(k.clone(), v.clone()); }
                }
            }
        }
        (b, o) => *b = o.clone(),
    }
}

pub fn read_user_config() -> Value {
    std::fs::read_to_string(config_file())
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| Value::Object(Map::new()))
}

/// The user's overrides on top of the defaults.
pub fn load() -> Value {
    let mut c = defaults();
    merge(&mut c, &read_user_config());
    c
}

/// Merge a patch into the user's config file (only what they changed is stored).
pub fn update(patch: &Value) -> std::io::Result<Value> {
    let mut user = read_user_config();
    merge(&mut user, patch);
    std::fs::create_dir_all(data_dir())?;
    let tmp = config_file().with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(&user)? + "\n")?;
    std::fs::rename(&tmp, config_file())?;
    Ok(load())
}

pub fn port(cfg: &Value) -> u16 {
    if let Some(p) = std::env::var("COPRESENCE_PORT").ok().and_then(|s| s.parse().ok()) { return p; }
    cfg["port"].as_u64().map(|p| p as u16).unwrap_or(DEFAULT_PORT)
}

// small typed accessors
pub fn b(v: &Value, path: &[&str]) -> bool { get(v, path).as_bool().unwrap_or(false) }
pub fn n(v: &Value, path: &[&str]) -> f64 { get(v, path).as_f64().unwrap_or(0.0) }
pub fn s<'a>(v: &'a Value, path: &[&str]) -> &'a str { get(v, path).as_str().unwrap_or("") }
pub fn get<'a>(v: &'a Value, path: &[&str]) -> &'a Value {
    let mut cur = v;
    for p in path { cur = &cur[*p]; }
    cur
}

pub fn log(msg: &str) {
    use std::io::Write;
    let _ = std::fs::create_dir_all(data_dir());
    let path = log_file();
    if std::fs::metadata(&path).map(|m| m.len() > 512 * 1024).unwrap_or(false) {
        let _ = std::fs::write(&path, b"");
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{} {}", chrono::Local::now().format("%Y-%m-%dT%H:%M:%S"), msg);
    }
}
