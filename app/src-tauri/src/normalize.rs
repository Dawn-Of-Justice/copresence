//! Raw hook payloads from each agent → normalized events. Port of src/normalize.js.
use serde_json::Value;

pub const AGENTS: &[(&str, &str)] = &[
    ("claude-code", "Claude Code"),
    ("codex", "Codex"),
    ("cursor", "Cursor"),
    ("gemini", "Gemini CLI"),
    ("opencode", "OpenCode"),
];

pub fn agent_name(id: &str) -> &str {
    AGENTS.iter().find(|(a, _)| *a == id).map(|(_, n)| *n).unwrap_or(id)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    SessionStart, Prompt, Working, Thinking, ToolStart, ToolEnd, FileEdit, Waiting,
    Compacting, TurnEnd, SubagentStart, SubagentStop, SessionEnd,
}

#[derive(Clone, Debug, Default)]
pub struct Ev {
    pub agent: String,
    pub session_id: Option<String>,
    pub cwd: Option<String>,
    pub kind: Option<Kind>,
    pub tool: Option<String>,
    pub category: &'static str,
    pub target: Option<String>,
    pub command: Option<String>,
    pub tool_use_id: Option<String>,
    pub ok: bool,
    pub model: Option<String>,
    pub transcript: Option<String>,
    /// (completed, total) from a todo/plan tool
    pub plan: Option<(u32, u32)>,
    /// (lines added, lines removed) from an edit tool
    pub lines: Option<(u32, u32)>,
}

/// Plan progress from TodoWrite (Claude Code, Cursor), update_plan (Codex), write_todos (Gemini).
/// Only counts are kept; the step text never leaves this function.
pub fn plan_of(input: &Value) -> Option<(u32, u32)> {
    let list = ["todos", "plan", "items", "steps"].iter().find_map(|k| input[*k].as_array())?;
    let items: Vec<&Value> = list.iter().filter(|x| x.is_object() && !x["status"].is_null()).collect();
    if items.is_empty() { return None; }
    let done = items.iter().filter(|x| matches!(x["status"].as_str(), Some("completed") | Some("done") | Some("complete"))).count();
    Some((done as u32, items.len() as u32))
}

fn count_lines(s: &str) -> u32 { if s.is_empty() { 0 } else { s.lines().count().max(1) as u32 } }

/// Lines written by an edit tool: new text counts as added, replaced text as removed.
pub fn lines_of(input: &Value) -> Option<(u32, u32)> {
    if !input.is_object() { return None; }
    let (mut add, mut del) = (0u32, 0u32);
    let mut pair = |o: &Value| {
        if let Some(n) = o["new_string"].as_str().or(o["newString"].as_str()) { add += count_lines(n); }
        if let Some(n) = o["old_string"].as_str().or(o["oldString"].as_str()) { del += count_lines(n); }
    };
    pair(input);
    if let Some(edits) = input["edits"].as_array() { for e in edits { pair(e); } }
    if let Some(c) = input["content"].as_str().or(input["new_source"].as_str()) { add += count_lines(c); }
    if let Some(patch) = input["input"].as_str().or(input["patch"].as_str()) {
        for l in patch.lines() {
            if l.starts_with("+++") || l.starts_with("---") || l.starts_with("***") { continue; }
            if l.starts_with('+') { add += 1; } else if l.starts_with('-') { del += 1; }
        }
    }
    if add == 0 && del == 0 { None } else { Some((add, del)) }
}

pub fn categorize(tool: &str) -> &'static str {
    let t = tool.to_lowercase();
    if t.starts_with("mcp__") || t.starts_with("mcp:") || t.starts_with("mcp_") { return "mcp"; }
    match t.as_str() {
        "edit" | "write" | "multiedit" | "notebookedit" | "write_file" | "replace" | "apply_patch" | "patch"
        | "str_replace_editor" | "str_replace" | "create_file" | "edit_file" | "search_replace" | "delete_file"
        | "notebook_edit" => "edit",
        "bash" | "powershell" | "shell" | "exec_command" | "local_shell" | "run_shell_command" | "run_terminal_cmd"
        | "terminal" | "container.exec" | "unified_exec" => "run",
        "read" | "grep" | "glob" | "ls" | "list" | "read_file" | "read_many_files" | "list_directory"
        | "search_file_content" | "codebase_search" | "file_search" | "list_dir" | "view" | "view_image" | "lsp" => "read",
        "websearch" | "webfetch" | "web_fetch" | "google_web_search" | "web_search" | "fetch" => "web",
        "task" | "agent" | "subagent" | "spawn_agent" => "delegate",
        "todowrite" | "todoread" | "update_plan" | "exitplanmode" | "enterplanmode" => "plan",
        _ => "tool",
    }
}

fn st(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Array(a) => {
            let parts: Vec<&str> = a.iter().filter_map(|x| x.as_str()).collect();
            if parts.is_empty() { None } else { Some(parts.join(" ")) }
        }
        _ => None,
    }
}

fn first(input: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| st(&input[*k]))
}

/// File path / command from a tool's input, without keeping big payloads around.
pub fn extract_target(input: &Value) -> (Option<String>, Option<String>) {
    if !input.is_object() { return (None, None); }
    let target = first(input, &["file_path", "filePath", "path", "notebook_path", "target_file", "absolute_path", "file"]);
    let mut command = first(input, &["command", "cmd"]);
    if let Some(c) = &command { if c.len() > 300 { command = Some(c.chars().take(300).collect()); } }
    if target.is_none() {
        if let Some(patch) = input["input"].as_str() {
            let head: String = patch.chars().take(2000).collect();
            for prefix in ["*** Update File: ", "*** Add File: ", "*** Delete File: "] {
                if let Some(i) = head.find(prefix) {
                    let rest = &head[i + prefix.len()..];
                    let line = rest.lines().next().unwrap_or("").trim().to_string();
                    if !line.is_empty() { return (Some(line), command); }
                }
            }
        }
    }
    (target, command)
}

fn tool_ev(mut e: Ev, kind: Kind, tool: Option<String>, input: &Value) -> Ev {
    let (target, command) = extract_target(input);
    e.kind = Some(kind);
    e.category = categorize(tool.as_deref().unwrap_or(""));
    e.tool = Some(tool.unwrap_or_else(|| "tool".into()));
    e.target = target;
    e.command = command;
    e.plan = plan_of(input);
    if e.category == "edit" { e.lines = lines_of(input); }
    e
}

fn claude_like(p: &Value) -> Vec<Ev> {
    let base = Ev {
        session_id: st(&p["session_id"]).or_else(|| st(&p["thread_id"])).or_else(|| st(&p["conversation_id"])),
        cwd: st(&p["cwd"]),
        transcript: st(&p["transcript_path"]),
        model: st(&p["model"]).or_else(|| st(&p["model"]["display_name"])),
        ok: true,
        ..Default::default()
    };
    let with = |k: Kind| Ev { kind: Some(k), ..base.clone() };
    let ev = p["hook_event_name"].as_str().unwrap_or("");
    match ev {
        "SessionStart" => vec![with(Kind::SessionStart)],
        "UserPromptSubmit" => vec![with(Kind::Prompt)],
        "PreToolUse" => {
            let mut e = tool_ev(base.clone(), Kind::ToolStart, st(&p["tool_name"]), &p["tool_input"]);
            e.tool_use_id = st(&p["tool_use_id"]);
            vec![e]
        }
        "PostToolUse" | "PostToolUseFailure" => {
            let mut e = tool_ev(base.clone(), Kind::ToolEnd, st(&p["tool_name"]), &p["tool_input"]);
            e.tool_use_id = st(&p["tool_use_id"]);
            let r = &p["tool_response"];
            let failed = r.is_object() && (r["is_error"].as_bool().unwrap_or(false) || !r["error"].is_null());
            e.ok = ev == "PostToolUse" && !failed;
            vec![e]
        }
        "PermissionRequest" => vec![with(Kind::Waiting)],
        "Notification" => match p["notification_type"].as_str().unwrap_or("") {
            "permission_prompt" | "elicitation_dialog" | "elicitation_url_dialog" | "agent_needs_input" => vec![with(Kind::Waiting)],
            "idle_prompt" => vec![with(Kind::TurnEnd)],
            _ => vec![],
        },
        "Stop" | "StopFailure" | "Interrupt" => vec![with(Kind::TurnEnd)],
        "SubagentStart" => vec![with(Kind::SubagentStart)],
        "SubagentStop" => vec![with(Kind::SubagentStop)],
        "PreCompact" => vec![with(Kind::Compacting)],
        "PostCompact" => vec![with(Kind::Thinking)],
        "SessionEnd" => vec![with(Kind::SessionEnd)],
        _ => vec![],
    }
}

fn cursor(p: &Value) -> Vec<Ev> {
    let base = Ev {
        session_id: st(&p["conversation_id"]).or_else(|| st(&p["session_id"])),
        cwd: st(&p["workspace_roots"][0]).or_else(|| st(&p["cwd"])),
        model: st(&p["model"]),
        ok: true,
        ..Default::default()
    };
    let with = |k: Kind| Ev { kind: Some(k), ..base.clone() };
    match p["hook_event_name"].as_str().unwrap_or("") {
        "sessionStart" => vec![with(Kind::SessionStart)],
        "beforeSubmitPrompt" => vec![with(Kind::Prompt)],
        "postToolUse" => { let mut e = tool_ev(base.clone(), Kind::ToolEnd, st(&p["tool_name"]), &p["tool_input"]); e.lines = None; vec![e] } // lines come from afterFileEdit
        "postToolUseFailure" => {
            let mut e = tool_ev(base.clone(), Kind::ToolEnd, st(&p["tool_name"]), &p["tool_input"]);
            e.ok = false;
            vec![e]
        }
        "afterFileEdit" => vec![Ev { kind: Some(Kind::FileEdit), category: "edit", target: st(&p["file_path"]), lines: lines_of(p), ..base.clone() }],
        "afterShellExecution" => vec![Ev { kind: Some(Kind::ToolEnd), tool: Some("shell".into()), category: "run", command: st(&p["command"]), ..base.clone() }],
        "afterAgentThought" | "afterAgentResponse" => vec![with(Kind::Thinking)],
        "preCompact" => vec![with(Kind::Compacting)],
        "stop" => vec![with(Kind::TurnEnd)],
        "sessionEnd" => vec![with(Kind::SessionEnd)],
        _ => vec![],
    }
}

fn gemini(p: &Value) -> Vec<Ev> {
    let base = Ev { session_id: st(&p["session_id"]), cwd: st(&p["cwd"]), ok: true, ..Default::default() };
    let with = |k: Kind| Ev { kind: Some(k), ..base.clone() };
    match p["hook_event_name"].as_str().unwrap_or("") {
        "SessionStart" => vec![with(Kind::SessionStart)],
        "BeforeAgent" => vec![with(Kind::Prompt)],
        "BeforeTool" => vec![tool_ev(base.clone(), Kind::ToolStart, st(&p["tool_name"]), &p["tool_input"])],
        "AfterTool" => {
            let mut e = tool_ev(base.clone(), Kind::ToolEnd, st(&p["tool_name"]), &p["tool_input"]);
            e.ok = p["tool_response"]["error"].is_null();
            vec![e]
        }
        "AfterAgent" => vec![with(Kind::TurnEnd)],
        "Notification" if p["notification_type"] == "ToolPermission" => vec![with(Kind::Waiting)],
        "PreCompress" => vec![with(Kind::Compacting)],
        "SessionEnd" => vec![with(Kind::SessionEnd)],
        _ => vec![],
    }
}

/// Our own OpenCode plugin already sends normalized events.
fn opencode(p: &Value) -> Vec<Ev> {
    let kind = match p["kind"].as_str().unwrap_or("") {
        "session_start" => Kind::SessionStart, "prompt" => Kind::Prompt, "working" => Kind::Working,
        "thinking" => Kind::Thinking, "tool_start" => Kind::ToolStart, "tool_end" => Kind::ToolEnd,
        "file_edit" => Kind::FileEdit, "waiting" => Kind::Waiting, "compacting" => Kind::Compacting,
        "turn_end" => Kind::TurnEnd, "subagent_start" => Kind::SubagentStart, "subagent_stop" => Kind::SubagentStop,
        "session_end" => Kind::SessionEnd, _ => return vec![],
    };
    let base = Ev { kind: Some(kind), session_id: st(&p["sessionId"]), cwd: st(&p["cwd"]), model: st(&p["model"]), ok: true, ..Default::default() };
    match kind {
        Kind::ToolStart | Kind::ToolEnd => {
            let mut e = tool_ev(base, kind, st(&p["tool"]), &p["input"]);
            e.tool_use_id = st(&p["toolUseId"]);
            e.ok = p["ok"].as_bool() != Some(false);
            vec![e]
        }
        Kind::FileEdit => vec![Ev { category: "edit", target: st(&p["target"]), ..base }],
        _ => vec![base],
    }
}

pub fn normalize(agent: &str, p: &Value) -> Vec<Ev> {
    if !p.is_object() { return vec![]; }
    let evs = match agent {
        "claude-code" | "codex" => claude_like(p),
        "cursor" => cursor(p),
        "gemini" => gemini(p),
        "opencode" => opencode(p),
        _ => vec![],
    };
    evs.into_iter().map(|mut e| { e.agent = agent.to_string(); if e.category.is_empty() { e.category = "tool"; } e }).collect()
}

/// What each agent expects back (stdout for command hooks, body for HTTP hooks).
pub fn hook_response(agent: &str, p: &Value) -> &'static str {
    if agent == "claude-code" { return ""; }
    if agent == "cursor" && p["hook_event_name"] == "beforeSubmitPrompt" { return "{\"continue\":true}"; }
    "{}"
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_tool_and_patch() {
        let e = &normalize("claude-code", &json!({"session_id":"s","hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"/x/a.ts"}}))[0];
        assert_eq!(e.kind, Some(Kind::ToolStart));
        assert_eq!(e.category, "edit");
        assert_eq!(e.target.as_deref(), Some("/x/a.ts"));
        let p = &normalize("codex", &json!({"session_id":"s","hook_event_name":"PreToolUse","tool_name":"apply_patch","tool_input":{"input":"*** Begin Patch\n*** Update File: src/app.rs\n"}}))[0];
        assert_eq!(p.target.as_deref(), Some("src/app.rs"));
        assert_eq!(categorize("mcp__github__x"), "mcp");
        assert_eq!(hook_response("cursor", &json!({"hook_event_name":"beforeSubmitPrompt"})), "{\"continue\":true}");
    }

    #[test]
    fn plan_progress_from_each_agent() {
        // Claude Code TodoWrite
        let e = &normalize("claude-code", &json!({"session_id":"s","hook_event_name":"PreToolUse","tool_name":"TodoWrite",
            "tool_input":{"todos":[{"content":"a","status":"completed"},{"content":"b","status":"in_progress"},{"content":"c","status":"pending"}]}}))[0];
        assert_eq!(e.plan, Some((1, 3)));
        // Codex update_plan
        let e = &normalize("codex", &json!({"session_id":"s","hook_event_name":"PreToolUse","tool_name":"update_plan",
            "tool_input":{"plan":[{"step":"a","status":"completed"},{"step":"b","status":"completed"}]}}))[0];
        assert_eq!(e.plan, Some((2, 2)));
        assert_eq!(plan_of(&json!({"command":"ls"})), None);
    }

    #[test]
    fn lines_from_edits_and_patches() {
        assert_eq!(lines_of(&json!({"old_string":"a\nb","new_string":"a\nb\nc"})), Some((3, 2)));
        assert_eq!(lines_of(&json!({"content":"1\n2\n3\n4"})), Some((4, 0)));
        assert_eq!(lines_of(&json!({"edits":[{"old_string":"x","new_string":"y\nz"}]})), Some((2, 1)));
        let patch = "*** Begin Patch\n*** Update File: a.rs\n@@\n-old\n+new\n+more\n*** End Patch";
        assert_eq!(lines_of(&json!({"input": patch})), Some((2, 1)));
        // lines are only attached to edit tools
        let e = &normalize("claude-code", &json!({"session_id":"s","hook_event_name":"PostToolUse","tool_name":"Bash","tool_input":{"command":"echo hi","content":"x"}}))[0];
        assert_eq!(e.lines, None);
    }
}
