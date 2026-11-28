// Decides how much of a session may be shown. Default: agent + activity only, no project or file names.
import path from 'node:path';

const win = process.platform === 'win32';

function norm(p) {
  let s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return win || /^[a-z]:\//i.test(s) ? s.toLowerCase() : s;
}

export function projectName(cwd) {
  if (!cwd) return '';
  return path.basename(String(cwd).replace(/[\\/]+$/, ''));
}

function matches(entry, cwd) {
  if (!entry || !cwd) return false;
  const e = norm(entry);
  const c = norm(cwd);
  if (/[\\/]/.test(String(entry))) return c === e || c.startsWith(e + '/');
  return norm(projectName(cwd)) === e || projectName(cwd).toLowerCase() === String(entry).toLowerCase();
}

const cache = new Map();

/** → { invisible, generic, showProject, showFiles } */
export function visibility(cwd, privacy) {
  const key = `${cwd}\0${privacy._rev ?? ''}`;
  const hit = cache.get(key);
  if (hit) return hit;
  let v;
  if ((privacy.hiddenProjects || []).some((e) => matches(e, cwd))) {
    v = privacy.hiddenMode === 'invisible'
      ? { invisible: true, generic: true, showProject: false, showFiles: false }
      : { invisible: false, generic: true, showProject: false, showFiles: false };
  } else {
    const isPublic = (privacy.publicProjects || []).some((e) => matches(e, cwd));
    v = { invisible: false, generic: false,
      showProject: isPublic || !!privacy.showProjectName,
      showFiles: isPublic || !!privacy.showFileNames };
  }
  if (cache.size > 500) cache.clear();
  cache.set(key, v);
  return v;
}

export function clearVisibilityCache() { cache.clear(); }
