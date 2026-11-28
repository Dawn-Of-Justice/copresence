//! Daily stats + streak, stored in the same stats.json as the Node version (streaks carry over).
use crate::config::{now_ms, stats_file};
use chrono::{Duration, Local, NaiveDate, TimeZone};
use serde_json::{json, Map, Value};

const FIELDS: &[&str] = &["sessions", "prompts", "toolCalls", "filesEdited", "tokens", "commits", "prs", "pushes", "agentMs", "linesAdded", "linesRemoved"];
const KEEP_DAYS: usize = 400;
const KEEP_PROJECTS: usize = 60;

pub fn day_key(ms: i64) -> String {
    Local.timestamp_millis_opt(ms).single().unwrap_or_else(Local::now).format("%Y-%m-%d").to_string()
}

pub struct Stats {
    pub data: Value,
    pub dirty: bool,
    streak_cache: Option<(String, u32)>,
}

impl Stats {
    pub fn load() -> Self {
        let data = std::fs::read_to_string(stats_file())
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .filter(|v| v["days"].is_object())
            .unwrap_or_else(|| json!({ "version": 1, "days": {} }));
        Stats { data, dirty: false, streak_cache: None }
    }

    fn day_mut(&mut self, key: &str) -> &mut Map<String, Value> {
        let days = self.data["days"].as_object_mut().expect("days");
        let d = days.entry(key.to_string()).or_insert_with(|| {
            let mut m = Map::new();
            for f in FIELDS { m.insert((*f).into(), json!(0)); }
            m.insert("byAgent".into(), json!({}));
            Value::Object(m)
        });
        d.as_object_mut().expect("day")
    }

    pub fn add(&mut self, agent: &str, field: &str, n: i64) {
        if n == 0 { return; }
        let key = day_key(now_ms());
        let d = self.day_mut(&key);
        let cur = d.get(field).and_then(|v| v.as_i64()).unwrap_or(0);
        d.insert(field.into(), json!(cur + n));
        if field == "agentMs" || field == "prompts" {
            let by = d.entry("byAgent").or_insert_with(|| json!({}));
            let a = by.as_object_mut().unwrap().entry(agent.to_string()).or_insert_with(|| json!({"prompts":0,"agentMs":0}));
            let c = a[field].as_i64().unwrap_or(0);
            a[field] = json!(c + n);
        }
        if field == "prompts" { self.streak_cache = None; }
        self.dirty = true;
    }

    pub fn today(&self) -> Value {
        self.data["days"].get(day_key(now_ms())).cloned().unwrap_or_else(|| json!({}))
    }

    pub fn today_n(&self, field: &str) -> i64 {
        self.data["days"][day_key(now_ms())][field].as_i64().unwrap_or(0)
    }

    /// Consecutive days with a prompt, ending today (or yesterday if today is still empty).
    pub fn streak(&mut self) -> u32 {
        let today = day_key(now_ms());
        if let Some((k, v)) = &self.streak_cache { if *k == today { return *v; } }
        let days = &self.data["days"];
        let has = |d: NaiveDate| days[d.format("%Y-%m-%d").to_string()]["prompts"].as_i64().unwrap_or(0) > 0;
        let mut d = Local::now().date_naive();
        if !has(d) { d -= Duration::days(1); }
        let mut n = 0;
        while has(d) { n += 1; d -= Duration::days(1); }
        self.streak_cache = Some((today, n));
        n
    }

    pub fn touch_project(&mut self, cwd: &str) {
        if cwd.is_empty() { return; }
        if !self.data["projects"].is_object() { self.data["projects"] = json!({}); }
        let p = self.data["projects"].as_object_mut().unwrap();
        p.insert(cwd.to_string(), json!(now_ms()));
        if p.len() > KEEP_PROJECTS {
            let mut v: Vec<(String, i64)> = p.iter().map(|(k, t)| (k.clone(), t.as_i64().unwrap_or(0))).collect();
            v.sort_by_key(|(_, t)| -*t);
            for (k, _) in v.into_iter().skip(KEEP_PROJECTS) { p.remove(&k); }
        }
        self.dirty = true;
    }

    /// Recent project folders, newest first.
    pub fn projects(&self) -> Vec<String> {
        let mut v: Vec<(String, i64)> = self.data["projects"].as_object()
            .map(|p| p.iter().map(|(k, t)| (k.clone(), t.as_i64().unwrap_or(0))).collect())
            .unwrap_or_default();
        v.sort_by_key(|(_, t)| -*t);
        // one entry per project: subfolders fold into their parent, deleted folders drop out
        let existing: Vec<String> = v.into_iter().map(|(k, _)| k).filter(|k| std::path::Path::new(k).is_dir()).collect();
        crate::privacy::collapse_nested(existing)
    }

    pub fn save(&mut self) {
        if let Some(days) = self.data["days"].as_object_mut() {
            if days.len() > KEEP_DAYS {
                let mut keys: Vec<String> = days.keys().cloned().collect();
                keys.sort();
                for k in keys.iter().take(keys.len() - KEEP_DAYS) { days.remove(k); }
            }
        }
        let path = stats_file();
        if let Some(dir) = path.parent() { let _ = std::fs::create_dir_all(dir); }
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, self.data.to_string()).is_ok() { let _ = std::fs::rename(&tmp, &path); }
        self.dirty = false;
    }
}
