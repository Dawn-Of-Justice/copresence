//! Discord RPC over the local IPC pipe/socket. Frame: [op u32le][len u32le][json].
//! The connection exists only while `wanted`; otherwise no socket and no timers.
use crate::config::log;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, watch};

const OP_HANDSHAKE: u32 = 0;
const OP_FRAME: u32 = 1;
const OP_CLOSE: u32 = 2;
const OP_PING: u32 = 3;
const OP_PONG: u32 = 4;

#[derive(Clone, Debug, PartialEq)]
pub struct Desired { pub client_id: String, pub wanted: bool, pub activity: Option<Value> }

#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct Status { pub connected: bool, pub user: Option<String> }

#[derive(Clone)]
pub struct Discord { tx: watch::Sender<Desired>, pub status: Arc<Mutex<Status>> }

impl Discord {
    pub fn spawn(client_id: String) -> Self {
        let (tx, rx) = watch::channel(Desired { client_id, wanted: false, activity: None });
        let status = Arc::new(Mutex::new(Status::default()));
        let st = status.clone();
        tauri::async_runtime::spawn(async move { run(rx, st).await });
        Discord { tx, status }
    }
    pub fn set(&self, d: Desired) { self.tx.send_if_modified(|cur| if *cur != d { *cur = d; true } else { false }); }
    pub fn current(&self) -> Desired { self.tx.borrow().clone() }
    /// Send the current activity again even though it hasn't changed.
    pub fn resend(&self) { self.tx.send_modify(|_| {}); }
}

trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Stream for T {}

fn candidates() -> Vec<String> {
    if let Ok(p) = std::env::var("COPRESENCE_DISCORD_IPC_PATH") { return vec![p]; }
    if cfg!(windows) {
        return (0..10).map(|i| format!(r"\\.\pipe\discord-ipc-{i}")).collect();
    }
    unix_candidates(&unix_bases())
}

/// Where Discord puts its socket: $XDG_RUNTIME_DIR on Linux (/run/user/<uid> when unset),
/// $TMPDIR on macOS (the per-user /var/folders/… dir; asked from the OS when TMPDIR is missing,
/// e.g. under launchd), then /tmp.
#[cfg(unix)]
fn unix_bases() -> Vec<String> {
    let mut bases: Vec<String> = ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"].iter()
        .filter_map(|k| std::env::var(k).ok()).filter(|v| !v.is_empty()).collect();
    #[cfg(target_os = "linux")]
    bases.push(format!("/run/user/{}", unsafe { libc::getuid() }));
    #[cfg(target_os = "macos")]
    if let Some(t) = darwin_user_temp_dir() { bases.push(t); }
    bases.push("/tmp".into());
    let mut seen = std::collections::HashSet::new();
    bases.into_iter().map(|b| b.trim_end_matches('/').to_string()).filter(|b| !b.is_empty() && seen.insert(b.clone())).collect()
}
#[cfg(not(unix))]
fn unix_bases() -> Vec<String> { vec![] }

#[cfg(target_os = "macos")]
fn darwin_user_temp_dir() -> Option<String> {
    let mut buf = vec![0u8; 1024];
    let n = unsafe { libc::confstr(libc::_CS_DARWIN_USER_TEMP_DIR, buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
    if n == 0 || n > buf.len() { return None; }
    buf.truncate(n - 1); // drop the NUL
    String::from_utf8(buf).ok()
}

/// Every socket path to try, in order: ipc-0 in each place first, then ipc-1, and so on. Covers
/// the regular app, Flatpak (Discord, Canary, Vesktop) and Snap installs.
fn unix_candidates(bases: &[String]) -> Vec<String> {
    const SUBS: [&str; 7] = [
        "", "app/com.discordapp.Discord/", "app/com.discordapp.DiscordCanary/", "app/dev.vencord.Vesktop/",
        ".flatpak/dev.vencord.Vesktop/xdg-run/", "snap.discord/", "snap.discord-canary/",
    ];
    let mut out = vec![];
    for i in 0..10 {
        for b in bases {
            for sub in SUBS { out.push(format!("{b}/{sub}discord-ipc-{i}")); }
        }
    }
    out
}

async fn open(path: &str) -> std::io::Result<Box<dyn Stream>> {
    #[cfg(windows)]
    {
        let c = tokio::net::windows::named_pipe::ClientOptions::new().open(path)?;
        Ok(Box::new(c))
    }
    #[cfg(not(windows))]
    {
        let c = tokio::net::UnixStream::connect(path).await?;
        Ok(Box::new(c))
    }
}

async fn connect() -> Option<Box<dyn Stream>> {
    for p in candidates() { if let Ok(s) = open(&p).await { return Some(s); } }
    None
}

fn frame(op: u32, v: &Value) -> Vec<u8> {
    let body = v.to_string().into_bytes();
    let mut out = Vec::with_capacity(8 + body.len());
    out.extend_from_slice(&op.to_le_bytes());
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&body);
    out
}

fn nonce() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    format!("{}-{}", crate::config::now_ms(), N.fetch_add(1, Ordering::Relaxed))
}

fn set_activity(activity: &Option<Value>) -> Vec<u8> {
    let mut args = json!({ "pid": std::process::id() });
    if let Some(a) = activity { args["activity"] = a.clone(); }
    frame(OP_FRAME, &json!({ "cmd": "SET_ACTIVITY", "args": args, "nonce": nonce() }))
}

async fn run(mut rx: watch::Receiver<Desired>, status: Arc<Mutex<Status>>) {
    let mut backoff = 2u64;
    loop {
        while !rx.borrow().wanted {
            if rx.changed().await.is_err() { return; }
        }
        match connect().await {
            Some(stream) => {
                backoff = 2;
                session(stream, &mut rx, &status).await;
                *status.lock().unwrap() = Status::default();
            }
            None => {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(backoff)) => {}
                    r = rx.changed() => { if r.is_err() { return; } }
                }
                backoff = (backoff * 2).min(60);
            }
        }
    }
}

async fn session(stream: Box<dyn Stream>, rx: &mut watch::Receiver<Desired>, status: &Arc<Mutex<Status>>) {
    let client_id = rx.borrow().client_id.clone();
    let (mut rd, mut wr) = tokio::io::split(stream);
    let (ftx, mut frx) = mpsc::channel::<(u32, Value)>(16);
    let reader = tokio::spawn(async move {
        loop {
            let mut h = [0u8; 8];
            if rd.read_exact(&mut h).await.is_err() { break; }
            let op = u32::from_le_bytes([h[0], h[1], h[2], h[3]]);
            let len = u32::from_le_bytes([h[4], h[5], h[6], h[7]]) as usize;
            if len > 1 << 20 { break; }
            let mut body = vec![0u8; len];
            if rd.read_exact(&mut body).await.is_err() { break; }
            let v = serde_json::from_slice(&body).unwrap_or(Value::Null);
            if ftx.send((op, v)).await.is_err() { break; }
        }
    });
    if wr.write_all(&frame(OP_HANDSHAKE, &json!({ "v": 1, "client_id": client_id }))).await.is_err() { reader.abort(); return; }
    let mut ready = false;
    loop {
        tokio::select! {
            f = frx.recv() => {
                let Some((op, v)) = f else { break };
                match op {
                    OP_PING => { let _ = wr.write_all(&frame(OP_PONG, &v)).await; }
                    OP_CLOSE => { log(&format!("discord closed: {}", v["message"])); break; }
                    OP_FRAME if v["cmd"] == "DISPATCH" && v["evt"] == "READY" => {
                        ready = true;
                        let user = v["data"]["user"]["username"].as_str().map(String::from);
                        log(&format!("discord ready as {}", user.clone().unwrap_or_default()));
                        *status.lock().unwrap() = Status { connected: true, user };
                        let act = rx.borrow().activity.clone();
                        if wr.write_all(&set_activity(&act)).await.is_err() { break; }
                    }
                    OP_FRAME if v["evt"] == "ERROR" => log(&format!("discord error: {}", v["data"])),
                    _ => {}
                }
            }
            r = rx.changed() => {
                if r.is_err() { break; }
                let d = rx.borrow().clone();
                if !d.wanted || d.client_id != client_id {
                    let _ = wr.write_all(&set_activity(&None)).await;
                    let _ = wr.write_all(&frame(OP_CLOSE, &json!({}))).await;
                    break;
                }
                if ready && wr.write_all(&set_activity(&d.activity)).await.is_err() { break; }
            }
        }
    }
    reader.abort();
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unix_socket_candidates() {
        let c = unix_candidates(&["/run/user/1000".into(), "/tmp".into()]);
        assert_eq!(c[0], "/run/user/1000/discord-ipc-0");
        assert!(c.contains(&"/run/user/1000/app/com.discordapp.Discord/discord-ipc-0".into()));
        assert!(c.contains(&"/run/user/1000/snap.discord/discord-ipc-0".into()));
        assert!(c.contains(&"/tmp/discord-ipc-9".into()));
        // every ipc-0 path comes before any ipc-1 path
        let last0 = c.iter().rposition(|p| p.ends_with("-0")).unwrap();
        let first1 = c.iter().position(|p| p.ends_with("-1")).unwrap();
        assert!(last0 < first1);
    }
    #[cfg(unix)]
    #[test]
    fn unix_bases_are_clean() {
        let b = unix_bases();
        assert!(b.iter().any(|p| p == "/tmp"));
        assert!(b.iter().all(|p| !p.ends_with('/') && !p.is_empty()));
        let mut d = b.clone(); d.sort(); d.dedup();
        assert_eq!(d.len(), b.len());
    }
}
