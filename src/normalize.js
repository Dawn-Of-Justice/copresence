// Turns each agent's raw hook payload into normalized events:
// { agent, sessionId, cwd, kind, tool?, category?, target?, command?, toolUseId?, ok?, model?, transcriptPath? }
// kinds: session_start, prompt, working, thinking, tool_start, tool_end, file_edit, waiting,
//        compacting, turn_end, subagent_start, subagent_stop, session_end

export const AGENTS = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
};

const CATEGORY = new Map();
const add = (cat, names) => names.forEach((n) => CATEGORY.set(n, cat));
add('edit', ['edit', 'write', 'multiedit', 'notebookedit', 'write_file', 'replace', 'apply_patch', 'patch',
  'str_replace_editor', 'str_replace', 'create_file', 'edit_file', 'search_replace', 'delete_file', 'notebook_edit']);
add('run', ['bash', 'powershell', 'shell', 'exec_command', 'local_shell', 'run_shell_command', 'run_terminal_cmd',
  'terminal', 'container.exec', 'unified_exec']);
add('read', ['read', 'grep', 'glob', 'ls', 'list', 'read_file', 'read_many_files', 'list_directory',
  'search_file_content', 'codebase_search', 'file_search', 'list_dir', 'view', 'view_image', 'lsp']);
add('web', ['websearch', 'webfetch', 'web_fetch', 'google_web_search', 'web_search', 'fetch']);
add('delegate', ['task', 'agent', 'subagent', 'spawn_agent']);
add('plan', ['todowrite', 'todoread', 'update_plan', 'exitplanmode', 'enterplanmode']);

export function categorize(tool) {
  if (!tool) return 'tool';
  const t = String(tool).toLowerCase();
  if (t.startsWith('mcp__') || t.startsWith('mcp:') || t.startsWith('mcp_')) return 'mcp';
  return CATEGORY.get(t) || 'tool';
}

function str(v) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string').join(' ');
  return undefined;
}

/** Pull the interesting bits out of a tool's input without keeping big payloads around. */
export function extractTarget(input) {
  if (!input || typeof input !== 'object') return {};
  const target = str(input.file_path ?? input.filePath ?? input.path ?? input.notebook_path ?? input.target_file
    ?? input.absolute_path ?? input.file);
  let command = str(input.command ?? input.cmd);
  if (command && command.length > 300) command = command.slice(0, 300);
  if (!target && typeof input.input === 'string') {
    // Codex apply_patch: "*** Update File: path"
    const m = /\*\*\* (?:Update|Add|Delete) File: (.+)/.exec(input.input.slice(0, 2000));
    if (m) return { target: m[1].trim(), command };
  }
  return { target, command };
}

function toolEvent(kind, tool, input, extra = {}) {
  const { target, command } = extractTarget(input);
  return { kind, tool: tool || 'tool', category: categorize(tool), target, command, ...extra };
}

// Claude Code and Codex share the same hook vocabulary.
function claudeLike(p) {
  const base = { sessionId: p.session_id ?? p.thread_id ?? p.conversation_id, cwd: p.cwd,
    transcriptPath: p.transcript_path, model: typeof p.model === 'string' ? p.model : p.model?.display_name };
  const ev = p.hook_event_name;
  switch (ev) {
    case 'SessionStart': return [{ ...base, kind: 'session_start', source: p.source }];
    case 'UserPromptSubmit': return [{ ...base, kind: 'prompt' }];
    case 'PreToolUse': return [{ ...base, ...toolEvent('tool_start', p.tool_name, p.tool_input, { toolUseId: p.tool_use_id }) }];
    case 'PostToolUse': {
      const failed = typeof p.tool_response === 'object' && p.tool_response && (p.tool_response.is_error || p.tool_response.error);
      return [{ ...base, ...toolEvent('tool_end', p.tool_name, p.tool_input, { toolUseId: p.tool_use_id, ok: !failed }) }];
    }
    case 'PostToolUseFailure': return [{ ...base, ...toolEvent('tool_end', p.tool_name, p.tool_input, { toolUseId: p.tool_use_id, ok: false }) }];
    case 'PermissionRequest': return [{ ...base, kind: 'waiting' }];
    case 'Notification': {
      const t = p.notification_type;
      if (['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input'].includes(t)) return [{ ...base, kind: 'waiting' }];
      if (t === 'idle_prompt') return [{ ...base, kind: 'turn_end' }];
      return [];
    }
    case 'Stop': case 'StopFailure': case 'Interrupt': return [{ ...base, kind: 'turn_end' }];
    case 'SubagentStart': return [{ ...base, kind: 'subagent_start' }];
    case 'SubagentStop': return [{ ...base, kind: 'subagent_stop' }];
    case 'PreCompact': return [{ ...base, kind: 'compacting' }];
    case 'PostCompact': return [{ ...base, kind: 'thinking' }];
    case 'SessionEnd': return [{ ...base, kind: 'session_end' }];
    default: return [];
  }
}

function cursor(p) {
  const base = { sessionId: p.conversation_id ?? p.session_id, cwd: p.workspace_roots?.[0] ?? p.cwd,
    model: p.model, transcriptPath: undefined };
  switch (p.hook_event_name) {
    case 'sessionStart': return [{ ...base, kind: 'session_start' }];
    case 'beforeSubmitPrompt': return [{ ...base, kind: 'prompt' }];
    case 'postToolUse': return [{ ...base, ...toolEvent('tool_end', p.tool_name, p.tool_input, { toolUseId: p.tool_use_id, ok: true }) }];
    case 'postToolUseFailure': return [{ ...base, ...toolEvent('tool_end', p.tool_name, p.tool_input, { toolUseId: p.tool_use_id, ok: false }) }];
    case 'afterFileEdit': return [{ ...base, kind: 'file_edit', category: 'edit', target: p.file_path }];
    case 'afterShellExecution': return [{ ...base, kind: 'tool_end', tool: 'shell', category: 'run', command: str(p.command), ok: true }];
    case 'afterAgentThought': return [{ ...base, kind: 'thinking' }];
    case 'afterAgentResponse': return [{ ...base, kind: 'thinking' }];
    case 'preCompact': return [{ ...base, kind: 'compacting' }];
    case 'stop': return [{ ...base, kind: 'turn_end' }];
    case 'sessionEnd': return [{ ...base, kind: 'session_end' }];
    default: return [];
  }
}

function gemini(p) {
  const base = { sessionId: p.session_id, cwd: p.cwd, transcriptPath: undefined };
  switch (p.hook_event_name) {
    case 'SessionStart': return [{ ...base, kind: 'session_start' }];
    case 'BeforeAgent': return [{ ...base, kind: 'prompt' }];
    case 'BeforeTool': return [{ ...base, ...toolEvent('tool_start', p.tool_name, p.tool_input) }];
    case 'AfterTool': return [{ ...base, ...toolEvent('tool_end', p.tool_name, p.tool_input, { ok: !p.tool_response?.error }) }];
    case 'AfterAgent': return [{ ...base, kind: 'turn_end' }];
    case 'Notification': return p.notification_type === 'ToolPermission' ? [{ ...base, kind: 'waiting' }] : [];
    case 'PreCompress': return [{ ...base, kind: 'compacting' }];
    case 'SessionEnd': return [{ ...base, kind: 'session_end' }];
    default: return [];
  }
}

const KINDS = new Set(['session_start', 'prompt', 'working', 'thinking', 'tool_start', 'tool_end', 'file_edit',
  'waiting', 'compacting', 'turn_end', 'subagent_start', 'subagent_stop', 'session_end']);

// Our own OpenCode plugin already sends normalized events; just validate and categorize.
function opencode(p) {
  if (!KINDS.has(p.kind)) return [];
  const ev = { kind: p.kind, sessionId: str(p.sessionId), cwd: str(p.cwd), model: str(p.model) };
  if (p.kind === 'tool_start' || p.kind === 'tool_end') {
    Object.assign(ev, toolEvent(p.kind, str(p.tool), p.input, { toolUseId: str(p.toolUseId), ok: p.ok !== false }));
  } else if (p.kind === 'file_edit') {
    Object.assign(ev, { category: 'edit', target: str(p.target) });
  }
  return [ev];
}

const NORMALIZERS = { 'claude-code': claudeLike, codex: claudeLike, cursor, gemini, opencode };

export function normalize(agent, payload) {
  const fn = NORMALIZERS[agent];
  if (!fn || !payload || typeof payload !== 'object') return [];
  return fn(payload).map((e) => ({ ...e, agent, sessionId: e.sessionId ? String(e.sessionId) : undefined }));
}

/** What each agent expects on stdout / in the HTTP response body. */
export function hookResponse(agent, payload) {
  if (agent === 'claude-code') return '';
  if (agent === 'cursor' && payload?.hook_event_name === 'beforeSubmitPrompt') return '{"continue":true}';
  return '{}';
}
