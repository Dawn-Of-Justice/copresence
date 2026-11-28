// Incremental token counting from agent transcripts (Claude Code JSONL; Codex rollout JSONL).
// Only bytes appended since the last read are scanned, and only lines mentioning usage are parsed.
import fs from 'node:fs/promises';

const CHUNK = 256 * 1024;

export async function fileSize(p) {
  try { return (await fs.stat(p)).size; } catch { return 0; }
}

function usageOf(obj, cursor) {
  // Claude Code: { message: { id, usage: { input_tokens, output_tokens, cache_creation_input_tokens } } }
  const m = obj?.message;
  if (m?.usage) {
    // one assistant message is split across several lines that repeat the same usage → count once per id
    if (m.id && m.id === cursor.lastId) return 0;
    cursor.lastId = m.id;
    const u = m.usage;
    return (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0);
  }
  // Codex: { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: {...} } } }
  const last = obj?.payload?.type === 'token_count' ? obj.payload.info?.last_token_usage : null;
  if (last) return (last.input_tokens || 0) - (last.cached_input_tokens || 0) + (last.output_tokens || 0);
  return 0;
}

/** cursor = { offset, lastId, partial } — mutated in place. Returns tokens added since last call. */
export async function readNewTokens(file, cursor) {
  let fh;
  let total = 0;
  try {
    fh = await fs.open(file, 'r');
    const { size } = await fh.stat();
    if (size < cursor.offset) { cursor.offset = 0; cursor.partial = ''; } // file was rewritten
    const buf = Buffer.alloc(CHUNK);
    while (cursor.offset < size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, size - cursor.offset), cursor.offset);
      if (!bytesRead) break;
      cursor.offset += bytesRead;
      const text = cursor.partial + buf.toString('utf8', 0, bytesRead);
      const lines = text.split('\n');
      cursor.partial = lines.pop();
      for (const line of lines) {
        if (!line.includes('usage')) continue;
        try { total += usageOf(JSON.parse(line), cursor); } catch {}
      }
    }
  } catch {
  } finally {
    await fh?.close();
  }
  return Math.max(0, total);
}
