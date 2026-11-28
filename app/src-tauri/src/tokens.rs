//! Incremental token counting from Claude Code / Codex transcripts. Only appended bytes are read,
//! and only lines mentioning "usage" are parsed.
use serde_json::Value;
use std::io::{Read, Seek, SeekFrom};

#[derive(Default, Clone, Debug)]
pub struct Cursor { pub offset: u64, pub last_id: Option<String>, pub partial: String }

pub fn file_size(path: &str) -> u64 { std::fs::metadata(path).map(|m| m.len()).unwrap_or(0) }

fn usage_of(v: &Value, c: &mut Cursor) -> i64 {
    let m = &v["message"];
    if m["usage"].is_object() {
        let id = m["id"].as_str().map(String::from);
        if id.is_some() && id == c.last_id { return 0; }
        c.last_id = id;
        let u = &m["usage"];
        return u["input_tokens"].as_i64().unwrap_or(0) + u["output_tokens"].as_i64().unwrap_or(0)
            + u["cache_creation_input_tokens"].as_i64().unwrap_or(0);
    }
    if v["payload"]["type"] == "token_count" {
        let l = &v["payload"]["info"]["last_token_usage"];
        if l.is_object() {
            return l["input_tokens"].as_i64().unwrap_or(0) - l["cached_input_tokens"].as_i64().unwrap_or(0)
                + l["output_tokens"].as_i64().unwrap_or(0);
        }
    }
    0
}

pub fn read_new(path: &str, c: &mut Cursor) -> i64 {
    let Ok(mut f) = std::fs::File::open(path) else { return 0 };
    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
    if size < c.offset { c.offset = 0; c.partial.clear(); }
    if size == c.offset || f.seek(SeekFrom::Start(c.offset)).is_err() { return 0; }
    let mut buf = Vec::with_capacity((size - c.offset).min(4 << 20) as usize);
    if f.take(size - c.offset).read_to_end(&mut buf).is_err() { return 0; }
    c.offset += buf.len() as u64;
    let text = std::mem::take(&mut c.partial) + &String::from_utf8_lossy(&buf);
    let mut total = 0;
    let mut lines: Vec<&str> = text.split('\n').collect();
    c.partial = lines.pop().unwrap_or("").to_string();
    for line in lines {
        if !line.contains("usage") { continue; }
        if let Ok(v) = serde_json::from_str::<Value>(line) { total += usage_of(&v, c); }
    }
    total.max(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dedupes_and_handles_partial_lines() {
        let p = std::env::temp_dir().join(format!("cp-tok-{}.jsonl", std::process::id()));
        let line = |id: &str, i: i64, o: i64| format!("{{\"message\":{{\"id\":\"{id}\",\"usage\":{{\"input_tokens\":{i},\"output_tokens\":{o}}}}}}}");
        std::fs::write(&p, format!("{}\n", line("old", 1000, 1000))).unwrap();
        let ps = p.to_string_lossy().to_string();
        let mut c = Cursor { offset: file_size(&ps), ..Default::default() };
        std::fs::write(&p, format!("{}\n{}\n{}\n{}\n", line("old", 1000, 1000), line("m1", 10, 5), line("m1", 10, 5), line("m2", 3, 2))).unwrap();
        assert_eq!(read_new(&ps, &mut c), 20);
        let _ = std::fs::remove_file(p);
    }
}
