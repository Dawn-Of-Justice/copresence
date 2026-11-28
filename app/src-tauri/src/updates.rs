//! Signed auto-updates from GitHub Releases.
//!
//! A release is a git tag (v0.2.0); CI builds the installer, signs it with the private key kept in
//! 1Password / GitHub secrets, and publishes `latest.json`. The app checks that file at startup and
//! every 6 hours (one small HTTPS request), shows "Update to x.y.z" in the tray and in Settings, and
//! installs only when the person clicks. Updates whose signature doesn't match the public key baked
//! into the app are rejected by the updater plugin.
use crate::config::{self, b, log, now_ms};
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::MenuItem;
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_updater::{Update, UpdaterExt};

pub const REPO_URL: &str = "https://github.com/Dawn-Of-Justice/copresence";
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(20);
const CHECK_EVERY: Duration = Duration::from_secs(6 * 3600);

pub struct Updates {
    pending: Mutex<Option<Update>>,
    status: Mutex<Value>,
    tray_item: Mutex<Option<MenuItem<Wry>>>,
}

impl Updates {
    pub fn new() -> Self {
        Updates { pending: Mutex::new(None), status: Mutex::new(json!({ "state": "idle" })), tray_item: Mutex::new(None) }
    }
    pub fn set_tray_item(&self, item: MenuItem<Wry>) { *self.tray_item.lock().unwrap() = Some(item); }

    fn set(&self, v: Value) {
        if let Some(item) = self.tray_item.lock().unwrap().as_ref() {
            let label = match v["state"].as_str() {
                Some("available") => format!("Update to {}…", v["version"].as_str().unwrap_or("")),
                Some("checking") => "Checking for updates…".into(),
                Some("installing") => "Installing update…".into(),
                _ => "Check for updates".into(),
            };
            let _ = item.set_text(label);
        }
        *self.status.lock().unwrap() = v;
    }

    pub fn status(&self, app: &AppHandle) -> Value {
        let mut v = self.status.lock().unwrap().clone();
        v["current"] = json!(app.package_info().version.to_string());
        v["repo"] = json!(REPO_URL);
        v["auto"] = json!(auto_enabled());
        v
    }

    pub fn has_pending(&self) -> bool { self.pending.lock().unwrap().is_some() }
}

fn auto_enabled() -> bool {
    let c = config::load();
    c["app"]["autoUpdateCheck"].as_bool().unwrap_or(true) && !b(&c, &["app", "updatesDisabled"])
}

/// Ask GitHub whether a newer signed release exists.
pub async fn check(app: &AppHandle) -> Value {
    let u = app.state::<Updates>();
    if u.status.lock().unwrap()["state"] == "installing" { return u.status(app); }
    u.set(json!({ "state": "checking" }));
    let res = match app.updater() {
        Ok(up) => up.check().await.map_err(|e| e.to_string()),
        Err(e) => Err(e.to_string()),
    };
    match res {
        Ok(Some(update)) => {
            let version = update.version.clone();
            let notes = update.body.clone().unwrap_or_default();
            *u.pending.lock().unwrap() = Some(update);
            u.set(json!({ "state": "available", "version": version, "notes": notes, "checkedAt": now_ms() }));
        }
        Ok(None) => {
            *u.pending.lock().unwrap() = None;
            u.set(json!({ "state": "current", "checkedAt": now_ms() }));
        }
        Err(e) => {
            log(&format!("update check failed: {e}"));
            // keep any update we already found; otherwise report the failure quietly
            if !u.has_pending() { u.set(json!({ "state": "error", "error": friendly(&e), "checkedAt": now_ms() })); }
        }
    }
    u.status(app)
}

fn friendly(e: &str) -> String {
    let l = e.to_lowercase();
    if l.contains("404") || l.contains("not found") || l.contains("valid release json") { "No releases have been published yet.".into() }
    else if l.contains("dns") || l.contains("connect") || l.contains("timed out") || l.contains("network") { "Couldn't reach GitHub. Check your connection.".into() }
    else { "Couldn't check for updates right now.".into() }
}

/// Download, verify the signature, install, restart.
pub async fn install(app: &AppHandle) -> Result<(), String> {
    let u = app.state::<Updates>();
    let update = u.pending.lock().unwrap().take().ok_or("No update is ready to install. Check for updates first.")?;
    let version = update.version.clone();
    u.set(json!({ "state": "installing", "version": version }));
    if let Some(e) = app.try_state::<std::sync::Arc<crate::engine::Engine>>() { e.shutdown(); }
    match update.download_and_install(|_, _| {}, || {}).await {
        Ok(()) => {
            log(&format!("installed update {version}, restarting"));
            app.restart();
        }
        Err(e) => {
            log(&format!("update install failed: {e}"));
            u.set(json!({ "state": "error", "error": "The update couldn't be installed. Try again later.", "checkedAt": now_ms() }));
            Err(e.to_string())
        }
    }
}

/// Tray click: install if an update is waiting, otherwise check now.
pub fn tray_clicked(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if app.state::<Updates>().has_pending() { let _ = install(&app).await; } else { check(&app).await; }
    });
}

/// Background schedule: once shortly after start, then every 6 hours.
pub fn start_schedule(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK_DELAY).await;
        loop {
            if auto_enabled() { check(&app).await; }
            tokio::time::sleep(CHECK_EVERY).await;
        }
    });
}
