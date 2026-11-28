//! Installs / removes copresence hooks per agent. Port of src/install.js for the native app:
//! the tray app is always running, so no hook needs Node — Claude Code uses native HTTP hooks and
//! the others a curl-only launcher. Every change is backed up; only our own entries are touched.
use crate::config::{backups_dir, bin_dir, home_dir, HOST};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

const MARK: &str = "copresence";

pub struct AgentInfo { pub id: &'static str, pub name: &'static str, pub dir: PathBuf, pub file: PathBuf }

pub fn agents() -> Vec<AgentInfo> {
    let h = home_dir();
    let codex = std::env::var_os("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| h.join(".codex"));
    let xdg = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| h.join(".config"));
    vec![
        AgentInfo { id: "claude-code", name: "Claude Code", dir: h.join(".claude"), file: h.join(".claude").join("settings.json") },
        AgentInfo { id: "codex", name: "Codex", dir: codex.clone(), file: codex.join("config.toml") },
        AgentInfo { id: "cursor", name: "Cursor", dir: h.join(".cursor"), file: h.join(".cursor").join("hooks.json") },
        AgentInfo { id: "gemini", name: "Gemini CLI", dir: h.join(".gemini"), file: h.join(".gemini").join("settings.json") },
        AgentInfo { id: "opencode", name: "OpenCode", dir: xdg.join("opencode"), file: xdg.join("opencode").join("plugins").join("copresence.js") },
    ]
}

pub fn is_installed(a: &AgentInfo) -> bool {
    std::fs::read_to_string(&a.file).map(|s| s.contains(MARK)).unwrap_or(false)
}

// ---------- launcher (curl only) ----------

pub fn shim_path() -> PathBuf { bin_dir().join(if cfg!(windows) { "copresence-hook.cmd" } else { "copresence-hook" }) }

/// Accepts both `<agent>` and the Node CLI's `fast|ensure <agent>` form.
fn shim_content(port: u16) -> String {
    let url = format!("http://{HOST}:{port}/v1/hook/");
    if cfg!(windows) {
        [
            "@echo off",
            "rem managed by copresence",
            "set \"A=%~1\"",
            "if /i \"%A%\"==\"fast\" set \"A=%~2\"",
            "if /i \"%A%\"==\"ensure\" set \"A=%~2\"",
            &format!("curl.exe -s -m 2 --connect-timeout 0.3 -H \"Content-Type: application/json\" --data-binary @- \"{url}%A%\" 2>nul || (if \"%A%\"==\"cursor\" (echo {{\"continue\":true}}) else (echo {{}}))"),
            "exit /b 0",
            "",
        ].join("\r\n")
    } else {
        [
            "#!/bin/sh",
            "# managed by copresence",
            "A=\"$1\"; if [ \"$A\" = fast ] || [ \"$A\" = ensure ]; then A=\"$2\"; fi",
            &format!("curl -s -m 2 --connect-timeout 0.3 -H 'Content-Type: application/json' --data-binary @- \"{url}$A\" 2>/dev/null || {{ if [ \"$A\" = cursor ]; then echo '{{\"continue\":true}}'; else echo '{{}}'; fi; }}"),
            "exit 0",
            "",
        ].join("\n")
    }
}

fn write_shim(port: u16) -> std::io::Result<()> {
    std::fs::create_dir_all(bin_dir())?;
    std::fs::write(shim_path(), shim_content(port))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(shim_path(), std::fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

/// The launcher needs curl. Windows 10+ and macOS ship it; a minimal Linux install may not.
fn has_curl() -> bool {
    if cfg!(windows) { return true; }
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path).chain(["/usr/bin".into(), "/bin".into(), "/usr/local/bin".into()]).any(|d| d.join("curl").is_file())
}

fn sq(s: &str) -> String { format!("'{}'", s.replace('\'', "'\\''")) }

/// powershell = Cursor on Windows (runs hooks through PowerShell)
fn shim_cmd(agent: &str, powershell: bool) -> String {
    let p = shim_path().to_string_lossy().to_string();
    if !cfg!(windows) { return format!("{} fast {agent}", sq(&p)); }
    if powershell { return format!("& '{}' fast {agent}", p.replace('\'', "''")); }
    if p.contains(' ') { format!("\"{p}\" fast {agent}") } else { format!("{p} fast {agent}") }
}

// ---------- file helpers ----------

fn backup(file: &Path) -> Option<PathBuf> {
    if !file.exists() { return None; }
    let _ = std::fs::create_dir_all(backups_dir());
    let parent = file.parent().and_then(|p| p.file_name()).map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let name = file.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let dest = backups_dir().join(format!("{parent}-{name}-{}", chrono::Local::now().format("%Y-%m-%dT%H-%M-%S")));
    std::fs::copy(file, &dest).ok().map(|_| dest)
}

fn write_atomic(file: &Path, text: &str) -> std::io::Result<()> {
    if let Some(d) = file.parent() { std::fs::create_dir_all(d)?; }
    let tmp = file.with_extension("copresence-tmp");
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, file)
}

fn read_json(file: &Path, fallback: Value) -> Result<Value, String> {
    match std::fs::read_to_string(file) {
        Err(_) => Ok(fallback),
        Ok(t) if t.trim().is_empty() => Ok(fallback),
        Ok(t) => serde_json::from_str(&t).map_err(|_| format!("{} is not plain JSON (comments?), so it was left alone", file.display())),
    }
}

fn is_ours(v: &Value) -> bool { v.to_string().contains(MARK) }

fn strip_hooks(obj: &mut Value) {
    let Some(hooks) = obj.get_mut("hooks").and_then(|h| h.as_object_mut()) else { return };
    let keys: Vec<String> = hooks.keys().cloned().collect();
    for k in keys {
        if let Some(arr) = hooks.get_mut(&k).and_then(|a| a.as_array_mut()) {
            arr.retain(|g| !is_ours(g));
            if arr.is_empty() { hooks.remove(&k); }
        }
    }
}

fn add_hooks(obj: &mut Value, plan: Vec<(&str, Value)>) {
    if !obj["hooks"].is_object() { obj["hooks"] = json!({}); }
    for (ev, group) in plan {
        let arr = obj["hooks"].as_object_mut().unwrap().entry(ev.to_string()).or_insert_with(|| json!([]));
        if let Some(a) = arr.as_array_mut() { a.push(group); }
    }
}

fn pretty(v: &Value) -> String { serde_json::to_string_pretty(v).unwrap_or_default() + "\n" }

// ---------- per-agent plans ----------

fn claude_plan(port: u16) -> Vec<(&'static str, Value)> {
    let h = json!({ "hooks": [{ "type": "http", "url": format!("http://{HOST}:{port}/v1/hook/claude-code?by={MARK}"), "timeout": 2 }] });
    ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Notification", "Stop",
     "StopFailure", "SubagentStart", "SubagentStop", "PreCompact", "SessionEnd"].iter().map(|e| (*e, h.clone())).collect()
}

fn cursor_plan() -> Vec<(&'static str, Value)> {
    let cmd = shim_cmd("cursor", cfg!(windows));
    // observe-only events + beforeSubmitPrompt: never a permission hook, so we can't block Cursor
    ["sessionStart", "beforeSubmitPrompt", "postToolUse", "postToolUseFailure", "afterFileEdit", "preCompact", "stop", "sessionEnd"]
        .iter().map(|e| (*e, json!({ "command": cmd, "timeout": 3 }))).collect()
}

fn gemini_plan() -> Vec<(&'static str, Value)> {
    let cmd = shim_cmd("gemini", false);
    let mk = |matcher: bool| {
        let mut g = json!({ "hooks": [{ "name": MARK, "type": "command", "command": cmd, "timeout": 3000 }] });
        if matcher { g["matcher"] = json!("*"); }
        g
    };
    vec![("SessionStart", mk(false)), ("BeforeAgent", mk(false)), ("BeforeTool", mk(true)), ("AfterTool", mk(true)),
         ("AfterAgent", mk(false)), ("Notification", mk(false)), ("PreCompress", mk(false)), ("SessionEnd", mk(false))]
}

const CODEX_BEGIN: &str = "# >>> copresence hooks (managed by `copresence install`; remove with `copresence uninstall`) >>>";
const CODEX_END: &str = "# <<< copresence hooks <<<";

fn toml_str(s: &str) -> String { if s.contains('\'') { serde_json::to_string(s).unwrap() } else { format!("'{s}'") } }

fn codex_block() -> String {
    let cmd = toml_str(&shim_cmd("codex", false));
    let mut lines = vec![CODEX_BEGIN.to_string()];
    for ev in ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "Interrupt", "SubagentStart", "SubagentStop", "PreCompact", "SessionEnd"] {
        lines.push(format!("[[hooks.{ev}]]"));
        lines.push(format!("[[hooks.{ev}.hooks]]"));
        lines.push("type = \"command\"".into());
        lines.push(format!("command = {cmd}"));
        lines.push("async = true".into());
        lines.push(String::new());
    }
    lines.pop();
    lines.push(CODEX_END.into());
    lines.join("\n")
}

fn is_hooks_true_ours(l: &str) -> bool {
    let t: String = l.split_whitespace().collect();
    t == "hooks=true#copresence"
}
fn is_features_ours(l: &str) -> bool {
    let t: String = l.split_whitespace().collect();
    t == "[features]#copresence"
}
fn is_table(l: &str) -> bool { l.trim_start().starts_with('[') }

pub fn codex_strip(text: &str) -> String {
    let nl = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let mut lines: Vec<String> = text.split('\n').map(|l| l.trim_end_matches('\r').to_string()).collect();
    if let (Some(b), Some(e)) = (lines.iter().position(|l| l == CODEX_BEGIN), lines.iter().position(|l| l == CODEX_END)) {
        if e > b {
            let start = if b > 0 && lines[b - 1].trim().is_empty() { b - 1 } else { b };
            lines.drain(start..=e);
        }
    }
    lines.retain(|l| !is_hooks_true_ours(l));
    if let Some(fi) = lines.iter().position(|l| is_features_ours(l)) {
        let mut j = fi + 1;
        while j < lines.len() && !is_table(&lines[j]) && lines[j].trim().is_empty() { j += 1; }
        if j >= lines.len() || is_table(&lines[j]) {
            let start = if fi > 0 && lines[fi - 1].trim().is_empty() { fi - 1 } else { fi };
            lines.drain(start..j);
        }
    }
    let out = lines.join(nl);
    if text.trim().is_empty() { out } else { out.trim_end().to_string() + nl }
}

pub fn codex_apply(text: &str) -> Result<(String, Vec<String>), String> {
    if text.lines().any(|l| { let t = l.trim(); t == "[hooks]" || t.starts_with("[hooks] #") }) {
        return Err("config.toml already has a [hooks] table, so add the copresence hooks to it by hand".into());
    }
    let nl = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let stripped = codex_strip(text);
    let mut warnings = vec![];
    let mut lines: Vec<String> = stripped.split('\n').map(|l| l.trim_end_matches('\r').to_string()).collect();
    let mut out;
    if let Some(fi) = lines.iter().position(|l| { let t = l.trim(); t == "[features]" || t.starts_with("[features] #") || t.starts_with("[features]#") }) {
        let mut end = fi + 1;
        while end < lines.len() && !is_table(&lines[end]) { end += 1; }
        let hk = lines[fi + 1..end].iter().find(|l| l.trim_start().starts_with("hooks") && l.contains('=')).cloned();
        match hk {
            None => lines.insert(fi + 1, format!("hooks = true # {MARK}")),
            Some(l) if l.contains("false") => warnings.push("Codex hooks are turned off ([features] hooks = false). Set it to true for live status.".into()),
            _ => {}
        }
        out = lines.join(nl);
    } else {
        out = stripped.clone();
        if !out.lines().any(|l| l.split_whitespace().collect::<String>().starts_with("features.hooks=true")) {
            out = format!("{}{nl}{nl}[features] # {MARK}{nl}hooks = true # {MARK}", out.trim_end());
        }
    }
    out = format!("{}{nl}{nl}{}{nl}", out.trim_end(), codex_block().replace('\n', nl));
    Ok((out, warnings))
}

const OPENCODE_PLUGIN: &str = r#"// copresence OpenCode plugin — managed by copresence; remove it from the copresence app or with `copresence uninstall`.
// Sends live agent status to the local copresence app. Fire-and-forget: never slows OpenCode down.
const URL_ = __URL__;
function pick(a) {
  if (!a || typeof a !== 'object') return undefined;
  const o = {};
  for (const k of ['filePath', 'path', 'file_path', 'command', 'url']) if (typeof a[k] === 'string') o[k] = a[k].slice(0, 300);
  return o;
}
function send(ev) {
  fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ev), signal: AbortSignal.timeout(1500) }).catch(() => {});
}
export const CopresencePlugin = async ({ directory }) => {
  const sid = (p) => p?.sessionID ?? p?.info?.id ?? p?.part?.sessionID;
  return {
    event: async ({ event }) => {
      const p = event?.properties || {};
      switch (event?.type) {
        case 'session.created': return send({ kind: 'session_start', sessionId: p.info?.id, cwd: p.info?.directory || directory });
        case 'session.status':
          if (p.status?.type === 'busy') return send({ kind: 'working', sessionId: sid(p), cwd: directory });
          if (p.status?.type === 'idle') return send({ kind: 'turn_end', sessionId: sid(p), cwd: directory });
          return;
        case 'session.idle': return send({ kind: 'turn_end', sessionId: sid(p), cwd: directory });
        case 'session.deleted': return send({ kind: 'session_end', sessionId: p.info?.id, cwd: directory });
        case 'permission.updated':
        case 'permission.asked': return send({ kind: 'waiting', sessionId: sid(p), cwd: directory });
        case 'permission.replied': return send({ kind: 'thinking', sessionId: sid(p), cwd: directory });
        case 'file.edited': return send({ kind: 'file_edit', sessionId: sid(p), cwd: directory, target: p.file });
      }
    },
    'tool.execute.before': async (input, output) => {
      send({ kind: 'tool_start', sessionId: input?.sessionID, cwd: directory, tool: input?.tool, toolUseId: input?.callID, input: pick(output?.args) });
    },
    'tool.execute.after': async (input, output) => {
      send({ kind: 'tool_end', sessionId: input?.sessionID, cwd: directory, tool: input?.tool, toolUseId: input?.callID, input: pick(input?.args ?? output?.metadata) });
    },
  };
};
"#;

pub struct Outcome { pub changed: bool, pub backup: Option<PathBuf>, pub warnings: Vec<String> }

pub fn install(id: &str, port: u16) -> Result<Outcome, String> {
    let a = agents().into_iter().find(|a| a.id == id).ok_or("unknown agent")?;
    write_shim(port).map_err(|e| e.to_string())?;
    let mut warnings = vec![];
    let next = match id {
        "claude-code" => { let mut o = read_json(&a.file, json!({}))?; strip_hooks(&mut o); add_hooks(&mut o, claude_plan(port)); pretty(&o) }
        "cursor" => {
            let mut o = read_json(&a.file, json!({ "version": 1, "hooks": {} }))?;
            strip_hooks(&mut o);
            if o["version"].is_null() { o["version"] = json!(1); }
            add_hooks(&mut o, cursor_plan());
            pretty(&o)
        }
        "gemini" => { let mut o = read_json(&a.file, json!({}))?; strip_hooks(&mut o); add_hooks(&mut o, gemini_plan()); pretty(&o) }
        "codex" => {
            let cur = std::fs::read_to_string(&a.file).unwrap_or_default();
            let (t, w) = codex_apply(&cur)?;
            warnings = w;
            t
        }
        "opencode" => OPENCODE_PLUGIN.replace("__URL__", &serde_json::to_string(&format!("http://{HOST}:{port}/v1/hook/opencode")).unwrap()),
        _ => return Err("unknown agent".into()),
    };
    if matches!(id, "codex" | "cursor" | "gemini") && !has_curl() {
        warnings.push("curl wasn't found. Install it (for example with your package manager) so this agent can report its status.".into());
    }
    let cur = std::fs::read_to_string(&a.file).ok();
    let changed = cur.as_deref() != Some(next.as_str());
    let mut bak = None;
    if changed {
        if id != "opencode" { bak = backup(&a.file); }
        write_atomic(&a.file, &next).map_err(|e| e.to_string())?;
    }
    Ok(Outcome { changed, backup: bak, warnings })
}

pub fn uninstall(id: &str) -> Result<Outcome, String> {
    let a = agents().into_iter().find(|a| a.id == id).ok_or("unknown agent")?;
    let Ok(cur) = std::fs::read_to_string(&a.file) else { return Ok(Outcome { changed: false, backup: None, warnings: vec![] }) };
    if !cur.contains(MARK) { return Ok(Outcome { changed: false, backup: None, warnings: vec![] }); }
    if id == "opencode" { std::fs::remove_file(&a.file).map_err(|e| e.to_string())?; return Ok(Outcome { changed: true, backup: None, warnings: vec![] }); }
    let next = if id == "codex" { codex_strip(&cur) } else {
        let mut o: Value = serde_json::from_str(&cur).map_err(|e| e.to_string())?;
        strip_hooks(&mut o);
        if id != "cursor" && o["hooks"].as_object().map(|h| h.is_empty()).unwrap_or(false) { o.as_object_mut().unwrap().remove("hooks"); }
        pretty(&o)
    };
    let bak = backup(&a.file);
    write_atomic(&a.file, &next).map_err(|e| e.to_string())?;
    Ok(Outcome { changed: true, backup: bak, warnings: vec![] })
}

/// Rewrite the launcher + any installed agents to the native (Node-free) form.
pub fn migrate(port: u16) {
    let _ = write_shim(port);
    for a in agents() {
        if is_installed(&a) { let _ = install(a.id, port); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn codex_round_trip() {
        let original = "model = \"gpt\"\nnotify = [\"x\"]\n\n[features]\nweb_search = true\n\n[desktop]\nfoo = \"bar\"\n";
        let (t, _) = codex_apply(original).unwrap();
        assert!(t.contains("[features]\nhooks = true # copresence\nweb_search = true"));
        assert_eq!(t.matches("[features]").count(), 1);
        assert_eq!(codex_apply(&t).unwrap().0, t);
        assert_eq!(codex_strip(&t), original);
        let bare = "model = \"gpt\"\n";
        let a = codex_apply(bare).unwrap().0;
        assert!(a.contains("[features] # copresence\nhooks = true # copresence"));
        assert_eq!(codex_strip(&a), bare);
        assert!(codex_apply("[hooks]\nPreToolUse = []\n").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn posix_launcher() {
        let sh = shim_content(47873);
        assert!(sh.starts_with("#!/bin/sh\n"));
        assert!(sh.contains("curl -s -m 2"));
        assert!(sh.contains("http://127.0.0.1:47873/v1/hook/$A"));
        assert!(!sh.contains('\r'));
        assert!(shim_path().ends_with("bin/copresence-hook"));
        // POSIX agents (Cursor included) get a single-quoted path, never the PowerShell form
        let cmd = shim_cmd("cursor", true);
        assert!(cmd.starts_with('\'') && cmd.ends_with("' fast cursor"));
        assert_eq!(sq("/a b/it's"), r"'/a b/it'\''s'");
    }
}
