// Builds the updater manifest (latest.json) from a release's signed assets, once every platform
// has uploaded. Doing it in one place (instead of each build job merging into the file) means
// parallel jobs can't overwrite each other's entries.
//
// usage: node latest-json.mjs <repo> <tag> <sig-dir> <notes-file> <out-file>
//   sig-dir holds the release's *.sig files, named exactly like their release assets.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ARCH = { x64: 'x86_64', x86_64: 'x86_64', amd64: 'x86_64', aarch64: 'aarch64', arm64: 'aarch64', x86: 'i686', i686: 'i686', i386: 'i686' };

function archOf(name, fallback) {
  for (const [k, v] of Object.entries(ARCH)) if (new RegExp(`[_.-]${k}[_.-]`).test(name)) return [v];
  return fallback;
}

/** Updater keys for one installer: `{os}-{arch}` (generic, if this is the default kind) and `{os}-{arch}-{bundle}`. */
export function keysFor(file) {
  const rules = [
    { re: /-setup\.exe$/i, os: 'windows', bundle: 'nsis', generic: true, arch: ['x86_64'] },
    { re: /\.msi$/i, os: 'windows', bundle: 'msi', generic: false, arch: ['x86_64'] },
    // a universal macOS build serves both Intel and Apple silicon
    { re: /\.app\.tar\.gz$/i, os: 'darwin', bundle: 'app', generic: true, arch: ['x86_64', 'aarch64'], universal: true },
    { re: /\.AppImage$/i, os: 'linux', bundle: 'appimage', generic: true, arch: ['x86_64'] },
    { re: /\.deb$/i, os: 'linux', bundle: 'deb', generic: false, arch: ['x86_64'] },
    { re: /\.rpm$/i, os: 'linux', bundle: 'rpm', generic: false, arch: ['x86_64'] },
  ];
  const r = rules.find((r) => r.re.test(file));
  if (!r) return [];
  const archs = r.universal && /universal/i.test(file) ? r.arch : archOf(file, r.arch);
  return archs.flatMap((a) => [...(r.generic ? [`${r.os}-${a}`] : []), `${r.os}-${a}-${r.bundle}`]);
}

export function manifest({ repo, tag, notes, sigs, pubDate = new Date().toISOString() }) {
  const platforms = {};
  for (const [sigName, signature] of Object.entries(sigs).sort()) {
    const file = sigName.replace(/\.sig$/, '');
    const url = `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(file)}`;
    for (const key of keysFor(file)) platforms[key] = { signature: signature.trim(), url };
  }
  return { version: tag.replace(/^v/, ''), notes, pub_date: pubDate, platforms };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  const [repo, tag, sigDir, notesFile, out] = process.argv.slice(2);
  const sigs = Object.fromEntries(readdirSync(sigDir).filter((f) => f.endsWith('.sig')).map((f) => [f, readFileSync(join(sigDir, f), 'utf8')]));
  const m = manifest({ repo, tag, notes: readFileSync(notesFile, 'utf8').trim(), sigs });
  const want = ['windows-x86_64', 'darwin-x86_64', 'darwin-aarch64', 'linux-x86_64'];
  const missing = want.filter((k) => !m.platforms[k]);
  if (missing.length) { console.error(`latest.json would be missing: ${missing.join(', ')} (signatures found: ${Object.keys(sigs).join(', ') || 'none'})`); process.exit(1); }
  writeFileSync(out, JSON.stringify(m, null, 2) + '\n');
  console.log(`latest.json for ${tag}: ${Object.keys(m.platforms).join(', ')}`);
}
