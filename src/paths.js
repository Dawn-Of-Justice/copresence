// Tiny module shared by the hook client and the daemon. Keep it dependency-light:
// the hook client imports it on every prompt, so it must load fast.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const VERSION = '0.1.0';
export const HOST = '127.0.0.1';
export const DEFAULT_PORT = 47873;

export const DATA_DIR = process.env.COPRESENCE_HOME || path.join(os.homedir(), '.copresence');

export const FILES = {
  config: path.join(DATA_DIR, 'config.json'),
  stats: path.join(DATA_DIR, 'stats.json'),
  log: path.join(DATA_DIR, 'daemon.log'),
  pid: path.join(DATA_DIR, 'daemon.pid'),
  binDir: path.join(DATA_DIR, 'bin'),
  backups: path.join(DATA_DIR, 'backups'),
};

const here = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(here, '..');
export const CLI_PATH = path.join(PKG_ROOT, 'bin', 'copresence.js');
export const HOOK_PATH = path.join(PKG_ROOT, 'src', 'hook.js');

/** Port: env var > config.json > default. One tiny sync read; no full config parse needed. */
export function resolvePort() {
  const env = Number(process.env.COPRESENCE_PORT);
  if (env > 0) return env;
  try {
    const m = /"port"\s*:\s*(\d+)/.exec(fs.readFileSync(FILES.config, 'utf8'));
    if (m) return Number(m[1]);
  } catch {}
  return DEFAULT_PORT;
}

/** Spawn the daemon fully detached, with a small heap cap. */
export async function spawnDaemon() {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['--max-old-space-size=32', '--max-semi-space-size=1', CLI_PATH, 'daemon'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  child.unref();
}
