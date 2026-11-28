import fs from 'node:fs';
import { DATA_DIR, FILES, DEFAULT_PORT } from './paths.js';

export const DEFAULTS = Object.freeze({
  port: DEFAULT_PORT,
  discord: {
    // Discord application shown as "Playing <name>". The shared copresence app ("Coding with AI", with
    // the agent icons) works for everyone; set your own ID only to use a custom name or images.
    clientId: '1576130799433023662',
    activityType: 0,        // 0 Playing, 2 Listening, 3 Watching, 5 Competing
    statusDisplayType: 0,   // what the member list shows: 0 app name, 1 state line, 2 details line
    buttons: [],            // up to 2 × { label, url }
  },
  // Rich Presence asset keys uploaded to your Discord app (Art Assets), or https:// image URLs.
  assets: {
    'claude-code': 'claude-code',
    codex: 'codex',
    cursor: 'cursor',
    gemini: 'gemini',
    opencode: 'copresence', // no OpenCode logo in the shared app yet
    default: 'copresence',
    small: { working: '', thinking: '', waiting: '', idle: '' },
  },
  privacy: {
    showProjectName: false,  // project (folder) names hidden unless listed in publicProjects
    showFileNames: false,    // file names hidden unless the project is in publicProjects
    showCommands: false,     // never show raw shell commands; true shows only the program name
    showModel: true,
    showTokens: true,
    publicProjects: [],      // folder names or absolute paths that may be shown in full
    hiddenProjects: [],      // folder names or absolute paths to mask
    hiddenMode: 'generic',   // 'generic' → shows "coding" only; 'invisible' → not shown at all
  },
  presence: {
    rotateSeconds: 20,         // rotate between several live agents
    autopilotMinutes: 5,       // a turn running this long without you is "on autopilot"
    clearAfterIdleMinutes: 20, // clear the status when every agent has been idle this long
    minUpdateSeconds: 4,       // Discord allows ~5 updates / 20s
  },
  daemon: {
    idleExitMinutes: 10, // exit when no agent session is alive; 0 = never
  },
  crew: {
    enabled: false,
    server: '',
    code: '',
    name: '',
    memberId: '',
    memberToken: '',
  },
});

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }

export function merge(base, over) {
  if (!isObj(over)) return structuredClone(base);
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(over)) {
    out[k] = isObj(v) && isObj(base?.[k]) ? merge(base[k], v) : v;
  }
  return out;
}

export function readUserConfig() {
  try { return JSON.parse(fs.readFileSync(FILES.config, 'utf8')); } catch { return {}; }
}

export function loadConfig() {
  return merge(DEFAULTS, readUserConfig());
}

/** Apply a mutation to the user's config file (only stores what the user changed). */
export function updateConfig(mutator) {
  const user = readUserConfig();
  mutator(user);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(FILES.config, JSON.stringify(user, null, 2) + '\n');
  return merge(DEFAULTS, user);
}
