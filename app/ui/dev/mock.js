// Preview mode: only loaded when the page is opened outside the app (no window.__TAURI__),
// so the settings UI can be designed and checked in a normal browser with sample data.
(() => {
  const now = Date.now();
  const items = ['project', 'agents', 'autonomous', 'plan', 'files', 'prs', 'streak', 'tokens'];
  const state = {
    status: {
      version: '0.1.0', native: true, paused: false,
      discord: { configured: true, connected: true, user: 'dawn_of_justize' },
      presence: {
        details: 'Claude Code · Editing code', state: '+1 agent active · Plan 3/7 · 6 files',
        timestamps: { start: now - 23 * 60000 }, assets: { large_image: 'claude-code', large_text: 'Claude Code · Opus 5.5' },
      },
      sessions: [
        { agent: 'claude-code', project: 'copresence', cwd: 'C:/code/copresence', state: 'working', activity: 'edit', lastEventAt: now - 2000 },
        { agent: 'codex', project: 'tovi', cwd: 'C:/code/tovi', state: 'thinking', activity: null, lastEventAt: now - 9000 },
        { agent: 'gemini', project: 'notes', cwd: 'C:/code/notes', state: 'idle', activity: null, lastEventAt: now - 600000 },
      ],
      today: { agentMs: 18240000, prompts: 117, prs: 1, commits: 4, tokens: 6700000, toolCalls: 412, filesEdited: 38 },
    },
    config: {
      discord: { clientId: '1576130799433023662', activityType: 0, statusDisplayType: 0 },
      privacy: { showProjectName: false, showFileNames: false, showCommands: false, showModel: true, showTokens: true, publicProjects: ['C:/code/copresence'], hiddenProjects: [], hiddenMode: 'generic' },
      presence: { items, maxItems: 3, autopilotMinutes: 5, clearAfterIdleMinutes: 20, rotateSeconds: 20, paused: false },
      crew: { enabled: false, server: '', code: '', name: '' },
    },
    projects: [
      { cwd: 'C:/code/copresence', name: 'copresence', mode: 'public' },
      { cwd: 'C:/code/tovi', name: 'tovi', mode: 'private' },
      { cwd: 'C:/work/client-x', name: 'client-x', mode: 'hidden' },
    ],
    agents: [
      { id: 'claude-code', name: 'Claude Code', detected: true, installed: true, file: 'C:/Users/me/.claude/settings.json' },
      { id: 'codex', name: 'Codex', detected: true, installed: true, file: 'C:/Users/me/.codex/config.toml' },
      { id: 'cursor', name: 'Cursor', detected: false, installed: false, file: 'C:/Users/me/.cursor/hooks.json' },
      { id: 'gemini', name: 'Gemini CLI', detected: true, installed: true, file: 'C:/Users/me/.gemini/settings.json' },
      { id: 'opencode', name: 'OpenCode', detected: false, installed: false, file: '' },
    ],
    last7: Array.from({ length: 7 }, (_, i) => ({ day: new Date(now - (6 - i) * 864e5).toISOString().slice(0, 10), agentMs: [0, 1.2, 3.1, 0.4, 2.2, 6.8, 5.1][i] * 3600000, prompts: [0, 12, 40, 5, 22, 96, 117][i] })),
    streak: 3, autostart: false, sharedClientId: '1576130799433023662', serverError: null,
    allItems: ['project', 'agents', 'autonomous', 'plan', 'files', 'lines', 'prs', 'streak', 'tokens', 'tokensToday', 'timeToday', 'promptsToday', 'tools', 'model'],
    itemPreview: {
      project: { live: 'In copresence', example: 'In my-app' }, agents: { live: '+1 agent active', example: '+1 agent active' },
      autonomous: { live: null, example: 'Autonomous' }, plan: { live: 'Plan 3/7', example: 'Plan 3/7' },
      files: { live: '6 files', example: '6 files' }, lines: { live: '+120 −30 lines', example: '+120 −30 lines' },
      prs: { live: '1 PR today', example: '1 PR today' }, streak: { live: '3-day streak', example: '12-day streak' },
      tokens: { live: '48.2k tokens', example: '48.2k tokens' }, tokensToday: { live: '6.7M tokens today', example: '1.2M tokens today' },
      timeToday: { live: '5h 4m today', example: '5h 4m today' }, promptsToday: { live: '117 prompts today', example: '42 prompts today' },
      tools: { live: '412 tool calls', example: '87 tool calls' }, model: { live: 'Opus 5.5', example: 'Opus 5.5' },
    },
  };
  const merge = (a, b) => { for (const [k, v] of Object.entries(b)) { if (v && typeof v === 'object' && !Array.isArray(v) && a[k]) merge(a[k], v); else a[k] = v; } };
  window.__TAURI__ = { core: { invoke: async (cmd, args = {}) => {
    if (cmd === 'get_state') return JSON.parse(JSON.stringify(state));
    if (cmd === 'set_config') merge(state.config, args.patch);
    if (cmd === 'set_pause') state.status.paused = state.config.presence.paused = args.paused;
    if (cmd === 'set_autostart') state.autostart = args.enabled;
    if (cmd === 'set_project_mode') state.projects.find((p) => p.cwd === args.cwd).mode = args.mode;
    if (cmd === 'set_agent') { state.agents.find((a) => a.id === args.id).installed = args.enabled; return { warnings: [] }; }
    if (cmd === 'crew_members') return { members: [] };
    if (cmd === 'update_status' || cmd === 'check_updates') return { state: 'available', version: '0.2.0', current: '0.1.0', repo: 'https://github.com/Dawn-Of-Justice/copresence', auto: true, checkedAt: Date.now() - 60000 };
    return null;
  } } };
  window.__COPRESENCE_PREVIEW__ = true;
})();
