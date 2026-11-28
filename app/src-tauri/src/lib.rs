//! copresence tray app: native daemon + tray icon + on-demand settings window.
//! The settings window is created only when opened and destroyed on close, so the idle cost is
//! the tray + hook server only.
mod config;
mod discord;
mod engine;
mod hooks;
mod normalize;
mod presence;
mod privacy;
mod sessions;
mod stats;
mod tokens;
mod updates;

use config::{b, now_ms, s};
use engine::Engine;
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, Wry};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_opener::OpenerExt;
use updates::Updates;

struct TrayItems { pause: CheckMenuItem<Wry> }

fn open_settings(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let _w = WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("index.html".into()))
        .title("copresence")
        .inner_size(920.0, 680.0)
        .min_inner_size(760.0, 560.0)
        .center()
        .build();
    // a menu-bar-only (accessory) app isn't brought forward by itself on macOS
    #[cfg(target_os = "macos")]
    if let Ok(w) = &_w { let _ = w.set_focus(); }
}

/// The tray icon: on macOS a monochrome template image (derived from assets/copresence.svg) that
/// the menu bar tints for light and dark mode; elsewhere the colour app icon.
fn tray_icon(app: &tauri::App) -> tauri::image::Image<'static> {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png")).expect("tray icon")
    }
    #[cfg(not(target_os = "macos"))]
    { app.default_window_icon().cloned().expect("icon").to_owned() }
}

fn quit(app: &AppHandle) {
    if let Some(e) = app.try_state::<Arc<Engine>>() { e.shutdown(); }
    app.exit(0);
}

fn set_paused(app: &AppHandle, paused: bool) {
    let _ = config::update(&json!({ "presence": { "paused": paused } }));
    if let Some(e) = app.try_state::<Arc<Engine>>() { e.reload(); }
    if let Some(t) = app.try_state::<TrayItems>() { let _ = t.pause.set_checked(paused); }
}

// ---------- commands for the settings window ----------

#[tauri::command]
fn get_state(app: AppHandle, engine: tauri::State<'_, Arc<Engine>>) -> Value {
    let status = engine.status_json();
    let c = engine.core.lock().unwrap();
    let cfg = c.cfg.clone();
    let projects: Vec<Value> = c.stats.projects().into_iter().take(30).map(|cwd| json!({
        "cwd": cwd, "name": privacy::project_name(&cwd), "mode": privacy::project_mode(&cwd, &cfg["privacy"]),
    })).collect();
    let days = c.stats.data["days"].clone();
    drop(c);
    let mut last7 = vec![];
    for i in (0..7).rev() {
        let key = stats::day_key(now_ms() - i * 86_400_000);
        let d = &days[&key];
        last7.push(json!({ "day": key, "agentMs": d["agentMs"].as_i64().unwrap_or(0), "prompts": d["prompts"].as_i64().unwrap_or(0) }));
    }
    let agents: Vec<Value> = hooks::agents().iter().map(|a| json!({
        "id": a.id, "name": a.name, "detected": a.dir.exists(), "installed": hooks::is_installed(a), "file": a.file,
    })).collect();
    let streak = engine.core.lock().unwrap().stats.streak();
    json!({
        "status": status, "config": cfg, "projects": projects, "agents": agents, "last7": last7, "streak": streak,
        "autostart": app.autolaunch().is_enabled().unwrap_or(false),
        "platform": std::env::consts::OS, // "windows" | "macos" | "linux"
        "sharedClientId": config::SHARED_CLIENT_ID,
        "serverError": *engine.server_error.lock().unwrap(),
        "allItems": presence::ITEMS,
        "itemPreview": item_preview(&engine),
    })
}

/// What each status-line item would say right now for the latest session, plus an example.
fn item_preview(engine: &Engine) -> Value {
    let mut guard = engine.core.lock().unwrap();
    let streak = guard.stats.streak() as i64;
    let c = &*guard;
    let latest = c.store.sessions.values().max_by_key(|s| s.last_event_at);
    let examples = [
        ("project", "In my-app"), ("agents", "+1 agent active"), ("autonomous", "Autonomous"), ("plan", "Plan 3/7"),
        ("files", "6 files"), ("lines", "+120 −30 lines"), ("prs", "1 PR today"), ("streak", "12-day streak"),
        ("tokens", "48.2k tokens"), ("tokensToday", "1.2M tokens today"), ("timeToday", "5h 4m today"),
        ("promptsToday", "42 prompts today"), ("tools", "87 tool calls"), ("model", "Opus 5.5"),
    ];
    let mut out = serde_json::Map::new();
    for (id, example) in examples {
        let live = latest.and_then(|s| {
            let vis = privacy::visibility(&s.cwd, &c.cfg["privacy"]);
            let ctx = presence::ItemCtx {
                s, vis: &vis, privacy: &c.cfg["privacy"], p: &c.cfg["presence"], stats: &c.stats,
                streak, others: 0, now: now_ms(),
            };
            presence::status_items(&ctx, &[id.to_string()]).0.into_iter().next()
        });
        out.insert(id.into(), json!({ "live": live, "example": example }));
    }
    Value::Object(out)
}

#[tauri::command]
fn set_config(engine: tauri::State<'_, Arc<Engine>>, patch: Value) -> Result<(), String> {
    config::update(&patch).map_err(|e| e.to_string())?;
    engine.reload();
    Ok(())
}

#[tauri::command]
fn set_pause(app: AppHandle, paused: bool) { set_paused(&app, paused); }

#[tauri::command]
fn set_project_mode(engine: tauri::State<'_, Arc<Engine>>, cwd: String, mode: String) -> Result<(), String> {
    let cfg = config::load();
    let without = |key: &str| -> Vec<Value> {
        cfg["privacy"][key].as_array().cloned().unwrap_or_default().into_iter().filter(|v| v.as_str() != Some(cwd.as_str())).collect()
    };
    let (mut public, mut hidden) = (without("publicProjects"), without("hiddenProjects"));
    match mode.as_str() { "public" => public.push(json!(cwd)), "hidden" => hidden.push(json!(cwd)), _ => {} }
    config::update(&json!({ "privacy": { "publicProjects": public, "hiddenProjects": hidden } })).map_err(|e| e.to_string())?;
    engine.reload();
    Ok(())
}

#[tauri::command]
fn set_agent(engine: tauri::State<'_, Arc<Engine>>, id: String, enabled: bool) -> Result<Value, String> {
    let r = if enabled { hooks::install(&id, engine.port)? } else { hooks::uninstall(&id)? };
    Ok(json!({ "changed": r.changed, "backup": r.backup, "warnings": r.warnings }))
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    let al = app.autolaunch();
    if enabled { al.enable() } else { al.disable() }.map_err(|e| e.to_string())
}

fn rand_hex(n: usize) -> String {
    // good enough for crew codes/tokens: OS-seeded hasher state + time
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let mut out = String::new();
    while out.len() < n {
        let mut h = RandomState::new().build_hasher();
        h.write_i64(now_ms());
        h.write_usize(out.len());
        out.push_str(&format!("{:016x}", h.finish()));
    }
    out.truncate(n);
    out
}

#[tauri::command]
fn crew_join(engine: tauri::State<'_, Arc<Engine>>, server: String, code: Option<String>, name: String) -> Result<Value, String> {
    let server = server.trim().trim_end_matches('/').to_string();
    if !(server.starts_with("https://") || server.starts_with("http://")) { return Err("Enter the relay address, starting with https://".into()); }
    let name: String = name.trim().chars().take(32).collect();
    if name.is_empty() { return Err("Enter a display name".into()); }
    let code = code.map(|c| c.trim().to_lowercase()).filter(|c| !c.is_empty()).unwrap_or_else(|| rand_hex(12));
    if !(8..=64).contains(&code.len()) || !code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') { return Err("That crew code doesn't look right".into()); }
    let cur = config::load();
    let (mid, tok) = (s(&cur, &["crew", "memberId"]).to_string(), s(&cur, &["crew", "memberToken"]).to_string());
    let (mid, tok) = if mid.is_empty() || tok.is_empty() { (rand_hex(12), rand_hex(48)) } else { (mid, tok) };
    config::update(&json!({ "crew": { "enabled": true, "server": server, "code": code, "name": name, "memberId": mid, "memberToken": tok } })).map_err(|e| e.to_string())?;
    engine.reload();
    Ok(json!({ "invite": format!("{server}#{code}"), "page": format!("{server}/c/{code}") }))
}

#[tauri::command]
fn crew_leave(engine: tauri::State<'_, Arc<Engine>>) -> Result<(), String> {
    config::update(&json!({ "crew": { "enabled": false } })).map_err(|e| e.to_string())?;
    engine.reload();
    Ok(())
}

#[tauri::command]
async fn crew_members() -> Result<Value, String> {
    let cfg = config::load();
    if !b(&cfg, &["crew", "enabled"]) { return Ok(json!({ "members": [] })); }
    let url = format!("{}/v1/crews/{}", s(&cfg, &["crew", "server"]), s(&cfg, &["crew", "code"]));
    tauri::async_runtime::spawn_blocking(move || {
        ureq::get(&url).timeout(std::time::Duration::from_secs(5)).call()
            .map_err(|e| e.to_string())?.into_json::<Value>().map_err(|e| e.to_string())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn update_status(app: AppHandle) -> Value { app.state::<Updates>().status(&app) }

#[tauri::command]
async fn check_updates(app: AppHandle) -> Value { updates::check(&app).await }

#[tauri::command]
async fn install_update(app: AppHandle) -> Result<(), String> { updates::install(&app).await }

#[tauri::command]
fn open_repo(app: AppHandle, page: Option<String>) -> Result<(), String> {
    let path = match page.as_deref() { Some("releases") => "/releases", Some("issues") => "/issues", _ => "" };
    app.opener().open_url(format!("{}{}", updates::REPO_URL, path), None::<&str>).map_err(|e| e.to_string())
}

pub fn run() {
    // WebKitGTK's DMA-BUF renderer leaves the window blank on some GPU/Wayland setups (NVIDIA
    // especially). The settings window is small and static, so the plain renderer costs nothing.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| open_settings(app)))
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec!["--background"])))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .manage(Updates::new())
        .invoke_handler(tauri::generate_handler![get_state, set_config, set_pause, set_project_mode, set_agent, set_autostart, crew_join, crew_leave, crew_members, update_status, check_updates, install_update, open_repo])
        .setup(|app| {
            // menu-bar app: no Dock icon, no app switcher entry
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let engine = Engine::new();
            app.manage(engine.clone());

            // tray
            let paused = b(&engine.core.lock().unwrap().cfg, &["presence", "paused"]);
            let status = MenuItem::with_id(app, "status", "Starting…", false, None::<&str>)?;
            let pause = CheckMenuItem::with_id(app, "pause", "Pause sharing", true, paused, None::<&str>)?;
            let settings = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
            let update_item = MenuItem::with_id(app, "update", "Check for updates", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit copresence", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&status, &PredefinedMenuItem::separator(app)?, &pause, &settings, &update_item, &PredefinedMenuItem::separator(app)?, &quit_item])?;
            // macOS: clicking a menu-bar item opens its menu. Windows: left click opens Settings,
            // right click the menu. Linux (AppIndicator): any click opens the menu.
            let tray = TrayIconBuilder::with_id("main")
                .icon(tray_icon(app))
                .icon_as_template(cfg!(target_os = "macos"))
                .tooltip("copresence")
                .menu(&menu)
                .show_menu_on_left_click(cfg!(target_os = "macos"))
                .on_menu_event(|app, ev| match ev.id().as_ref() {
                    "pause" => {
                        let now = !b(&config::load(), &["presence", "paused"]);
                        set_paused(app, now);
                    }
                    "settings" => open_settings(app),
                    "update" => updates::tray_clicked(app),
                    "quit" => quit(app),
                    _ => {}
                })
                .on_tray_icon_event(|tray, ev| {
                    if cfg!(target_os = "macos") { return; }
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                        open_settings(tray.app_handle());
                    }
                })
                .build(app)?;
            app.manage(TrayItems { pause });
            app.state::<Updates>().set_tray_item(update_item);

            // keep the tray label + tooltip in sync with what Discord shows
            let (st, tr) = (status.clone(), tray.clone());
            engine.set_on_change(Box::new(move |label: &str| {
                let _ = st.set_text(label);
                let _ = tr.set_tooltip(Some(format!("copresence · {label}")));
            }));

            // hook server (also replaces an older Node daemon on the same port)
            let handle = app.handle().clone();
            engine::serve(engine.clone(), Box::new(move || { let h = handle.clone(); quit(&h); }));
            hooks::migrate(engine.port);
            tauri::async_runtime::spawn(engine.clone().run());
            updates::start_schedule(app.handle());
            engine.notify.notify_one();

            // first run: show settings so people can pick agents; later launches start quietly in the tray
            let first_run = !config::read_user_config()["app"]["onboarded"].as_bool().unwrap_or(false);
            if first_run {
                let _ = config::update(&json!({ "app": { "onboarded": true } }));
            }
            if first_run || !std::env::args().any(|a| a == "--background") && std::env::args().any(|a| a == "--settings") {
                open_settings(app.handle());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building copresence")
        .run(|_app, event| {
            // closing the settings window must not quit the tray app
            if let tauri::RunEvent::ExitRequested { code, api, .. } = event {
                if code.is_none() { api.prevent_exit(); }
            }
        });
}
