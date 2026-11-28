// Template for the OpenCode plugin written to ~/.config/opencode/plugins/copresence.js.
// Placeholders __URL__, __NODE__, __CLI__ are replaced with JSON string literals at install time.
export const OPENCODE_PLUGIN = `// copresence OpenCode plugin — managed by \`copresence install\`; remove with \`copresence uninstall\`.
// Sends live agent status to the local copresence daemon. Fire-and-forget: never slows OpenCode down.
const URL_ = __URL__;
const NODE = __NODE__;
const CLI = __CLI__;
let spawning = false;

function pick(a) {
  if (!a || typeof a !== 'object') return undefined;
  const o = {};
  for (const k of ['filePath', 'path', 'file_path', 'command', 'url']) if (typeof a[k] === 'string') o[k] = a[k].slice(0, 300);
  return o;
}

function send(ev) {
  fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ev), signal: AbortSignal.timeout(1500) })
    .catch(async () => {
      if (spawning) return;
      spawning = true;
      setTimeout(() => { spawning = false; }, 60000);
      try {
        const { spawn } = await import('node:child_process');
        spawn(NODE, ['--max-old-space-size=32', '--max-semi-space-size=1', CLI, 'daemon'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      } catch {}
    });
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
`;
