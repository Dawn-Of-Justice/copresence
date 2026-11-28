#!/usr/bin/env node
// Hook client: `node hook.js <agent>`. Used only for low-frequency events (session start,
// prompt submit) because it can wake the daemon. High-frequency events go through curl or
// Claude Code's native HTTP hooks and never start a Node process.
//
// Contract: always exit 0, never block the agent for long, print exactly what the agent expects.
import http from 'node:http';
import { HOST, resolvePort, spawnDaemon } from './paths.js';

const agent = process.argv[2] || 'unknown';
const port = resolvePort();

function fallbackOutput(raw) {
  if (agent === 'cursor') return raw.includes('beforeSubmitPrompt') ? '{"continue":true}' : '{}';
  if (agent === 'claude-code') return '';
  return '{}';
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    const chunks = [];
    const done = () => resolve(Buffer.concat(chunks).toString('utf8'));
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', done);
    process.stdin.on('error', done);
    setTimeout(done, 2000).unref(); // never hang on a stdin that never closes
  });
}

function post(body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: HOST, port, path: `/v1/hook/${encodeURIComponent(agent)}`, method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        timeout: 1500 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const raw = await readStdin();
  let out = fallbackOutput(raw);
  try {
    out = await post(raw || '{}');
  } catch (err) {
    if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') {
      await spawnDaemon();
      for (let i = 0; i < 12; i++) { // daemon boots in ~100ms; give it up to ~1.8s
        await wait(150);
        try { out = await post(raw || '{}'); break; } catch {}
      }
    }
  }
  if (out) process.stdout.write(out);
  process.exit(0);
}

main().catch(() => process.exit(0));
