mod db;
mod scan;
mod store;
mod web;

use notify::{RecursiveMode, Watcher};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

const DATA: &str = "https://arthwarrior3201.github.io/FastFlare/shield";

pub struct Shield {
    dir: PathBuf,
    db: Mutex<Option<Arc<db::Db>>>,
    scam: Mutex<Arc<HashSet<String>>>,
    settings: Mutex<store::Settings>,
    cancel: Arc<AtomicBool>,
    scanning: AtomicBool,
    updating: AtomicBool,
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
}

impl Shield {
    fn settings(&self) -> store::Settings {
        self.settings.lock().unwrap().clone()
    }
    fn edit(&self, f: impl FnOnce(&mut store::Settings)) {
        let mut s = self.settings.lock().unwrap();
        f(&mut s);
        s.save(&self.dir);
    }
    fn db(&self) -> Option<Arc<db::Db>> {
        self.db.lock().unwrap().clone()
    }
}

#[derive(Serialize, Clone)]
struct View {
    db_version: u32,
    signatures: usize,
    scam_domains: usize,
    db_checked: u64,
    updating: bool,
    scanning: bool,
    realtime: bool,
    safe_dns: bool,
    scam_block: bool,
    autostart: bool,
    last_scan: Option<store::ScanSummary>,
    quarantined: usize,
    blocked_downloads: u64,
    os: &'static str,
}

fn view(s: &Shield) -> View {
    let st = s.settings();
    let d = s.db();
    View {
        db_version: d.as_ref().map(|d| d.version).unwrap_or(0),
        signatures: d.as_ref().map(|d| d.total()).unwrap_or(0),
        scam_domains: s.scam.lock().unwrap().len(),
        db_checked: st.db_checked,
        updating: s.updating.load(Ordering::Relaxed),
        scanning: s.scanning.load(Ordering::Relaxed),
        realtime: st.realtime,
        safe_dns: st.safe_dns,
        scam_block: st.scam_block,
        autostart: st.autostart,
        last_scan: st.last_scan,
        quarantined: st.quarantine.len(),
        blocked_downloads: st.blocked_downloads,
        os: if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "macos" } else { "linux" },
    }
}

// ---- Threat data --------------------------------------------------------------------------------

fn fetch(url: &str, limit: u64) -> Result<Vec<u8>, String> {
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(120)).build();
    let res = agent.get(url).set("User-Agent", "FastFlare-Shield/1.0").call().map_err(|e| format!("Could not download updates: {e}"))?;
    let mut buf = Vec::new();
    res.into_reader().take(limit).read_to_end(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf)
}

fn load_local(s: &Shield) {
    if let Ok(gz) = std::fs::read(s.dir.join("shield.db.gz")) {
        if let Ok(d) = db::Db::parse_gz(&gz) {
            *s.db.lock().unwrap() = Some(Arc::new(d));
        }
    }
    if let Ok(t) = std::fs::read_to_string(s.dir.join("scam-domains.txt")) {
        *s.scam.lock().unwrap() = Arc::new(t.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect());
    }
}

fn update(s: &Shield, force: bool) -> Result<(), String> {
    if s.updating.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let r = (|| {
        let meta: serde_json::Value = serde_json::from_slice(&fetch(&format!("{DATA}/meta.json"), 1 << 20)?).map_err(|e| e.to_string())?;
        let version = meta["version"].as_u64().unwrap_or(0) as u32;
        let have = s.db().map(|d| d.version).unwrap_or(0);
        if force || version > have {
            let gz = fetch(&format!("{DATA}/shield.db.gz"), 512 << 20)?;
            let want = meta["db"]["sha256"].as_str().unwrap_or_default();
            let got = format!("{:x}", Sha256::digest(&gz));
            if !want.eq_ignore_ascii_case(&got) {
                return Err("The downloaded database did not pass its integrity check.".into());
            }
            let parsed = db::Db::parse_gz(&gz)?;
            std::fs::create_dir_all(&s.dir).map_err(|e| e.to_string())?;
            std::fs::write(s.dir.join("shield.db.gz"), &gz).map_err(|e| e.to_string())?;
            *s.db.lock().unwrap() = Some(Arc::new(parsed));
            let scam = fetch(&format!("{DATA}/scam-domains.txt"), 64 << 20)?;
            std::fs::write(s.dir.join("scam-domains.txt"), &scam).map_err(|e| e.to_string())?;
            let set: HashSet<String> = String::from_utf8_lossy(&scam).lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect();
            *s.scam.lock().unwrap() = Arc::new(set);
        }
        s.edit(|st| st.db_checked = store::now_secs());
        Ok(())
    })();
    s.updating.store(false, Ordering::SeqCst);
    r
}

// ---- Real-time protection -----------------------------------------------------------------------

fn notify_user(app: &AppHandle, title: &str, body: &str) {
    let _ = app.notification().builder().title(title).body(body).show();
}

fn handle_threat(app: &AppHandle, t: &scan::Threat) {
    let s = app.state::<Shield>();
    match store::quarantine(&s.dir, Path::new(&t.path), &t.name) {
        Ok(item) => {
            s.edit(|st| {
                st.quarantine.push(item);
                st.blocked_downloads += 1;
            });
            let file = Path::new(&t.path).file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default();
            notify_user(app, "Threat blocked", &format!("{file} is known malware ({}). It was moved to quarantine.", t.name));
            let _ = app.emit("realtime-threat", t);
        }
        Err(e) => notify_user(app, "Threat found", &format!("{} is known malware ({}), but could not be quarantined: {e}", t.path, t.name)),
    }
}

/// Downloads and Desktop, falling back to the usual folder names when the system does not say.
fn watched_folders() -> Vec<PathBuf> {
    let home = dirs::home_dir();
    let pick = |d: Option<PathBuf>, name: &str| d.or_else(|| home.as_ref().map(|h| h.join(name))).filter(|p| p.is_dir());
    [pick(dirs::download_dir(), "Downloads"), pick(dirs::desktop_dir(), "Desktop")].into_iter().flatten().collect()
}

fn start_watch(app: &AppHandle) {
    let s = app.state::<Shield>();
    let (tx, rx) = std::sync::mpsc::channel::<PathBuf>();
    let watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(ev) = res {
            if matches!(ev.kind, notify::EventKind::Create(_) | notify::EventKind::Modify(_)) {
                for p in ev.paths {
                    let _ = tx.send(p);
                }
            }
        }
    });
    let mut watcher = match watcher {
        Ok(w) => w,
        Err(_) => return,
    };
    for d in watched_folders() {
        let _ = watcher.watch(&d, RecursiveMode::NonRecursive);
    }
    *s.watcher.lock().unwrap() = Some(watcher);

    let app = app.clone();
    std::thread::spawn(move || {
        let mut pending: HashMap<PathBuf, Instant> = HashMap::new();
        loop {
            match rx.recv_timeout(Duration::from_millis(700)) {
                Ok(p) => {
                    pending.insert(p, Instant::now());
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
                Err(_) => {}
            }
            // Wait until a file has been quiet for 2 seconds: the download has finished.
            let ready: Vec<PathBuf> = pending.iter().filter(|(_, t)| t.elapsed() > Duration::from_secs(2)).map(|(p, _)| p.clone()).collect();
            for p in ready {
                pending.remove(&p);
                let ext = p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
                if ["crdownload", "part", "partial", "download", "tmp"].contains(&ext.as_str()) {
                    continue;
                }
                let s = app.state::<Shield>();
                if !s.settings().realtime {
                    continue;
                }
                if let Some(d) = s.db() {
                    if let Some(t) = scan::check_file(&d, &p) {
                        handle_threat(&app, &t);
                    }
                }
            }
        }
    });
}

// ---- Commands -----------------------------------------------------------------------------------

#[tauri::command]
fn get_state(s: State<Shield>) -> View {
    view(&s)
}

#[tauri::command]
async fn update_now(app: AppHandle) -> Result<View, String> {
    let a = app.clone();
    tauri::async_runtime::spawn_blocking(move || update(&a.state::<Shield>(), true)).await.map_err(|e| e.to_string())??;
    Ok(view(&app.state::<Shield>()))
}

#[derive(Serialize, Clone)]
struct Finished {
    summary: store::ScanSummary,
    threats: Vec<scan::Threat>,
}

#[tauri::command]
fn start_scan(app: AppHandle, kind: String, path: Option<String>) -> Result<(), String> {
    let s = app.state::<Shield>();
    let d = s.db().ok_or("The threat database is still downloading. Try again in a moment.")?;
    if s.scanning.swap(true, Ordering::SeqCst) {
        return Err("A scan is already running.".into());
    }
    s.cancel.store(false, Ordering::SeqCst);
    let roots = scan::roots(&kind, path);
    let cancel = s.cancel.clone();
    let app2 = app.clone();
    std::thread::spawn(move || {
        let a = app2.clone();
        let out = scan::run(d, roots, cancel, move |p| {
            let _ = a.emit("scan-progress", p);
        });
        let s = app2.state::<Shield>();
        let summary = store::ScanSummary { kind, finished: store::now_secs(), files: out.files, threats: out.threats.len() as u64, seconds: out.seconds, cancelled: out.cancelled };
        s.edit(|st| st.last_scan = Some(summary.clone()));
        s.scanning.store(false, Ordering::SeqCst);
        if !out.threats.is_empty() {
            let hidden = app2.get_webview_window("main").map(|w| !w.is_visible().unwrap_or(true)).unwrap_or(true);
            if hidden {
                notify_user(&app2, "Threats found", &format!("The scan found {} known threat(s). Open FastFlare Shield to remove them.", out.threats.len()));
            }
        }
        let _ = app2.emit("scan-finished", Finished { summary, threats: out.threats });
    });
    Ok(())
}

#[tauri::command]
fn cancel_scan(s: State<Shield>) {
    s.cancel.store(true, Ordering::SeqCst);
}

#[tauri::command]
async fn pick_folder(app: AppHandle) -> Option<String> {
    app.dialog().file().blocking_pick_folder().and_then(|p| p.into_path().ok()).map(|p| p.display().to_string())
}

#[derive(serde::Deserialize)]
struct Target {
    path: String,
    name: String,
}

#[tauri::command]
fn quarantine_files(s: State<Shield>, items: Vec<Target>) -> Vec<String> {
    let mut errors = Vec::new();
    for t in items {
        match store::quarantine(&s.dir, Path::new(&t.path), &t.name) {
            Ok(q) => s.edit(|st| st.quarantine.push(q)),
            Err(e) => errors.push(e),
        }
    }
    errors
}

#[tauri::command]
fn quarantine_list(s: State<Shield>) -> Vec<store::QItem> {
    let mut v = s.settings().quarantine;
    v.reverse();
    v
}

#[tauri::command]
fn quarantine_restore(s: State<Shield>, id: String) -> Result<String, String> {
    let item = s.settings().quarantine.into_iter().find(|q| q.id == id).ok_or("Not found")?;
    let to = store::restore(&s.dir, &item)?;
    s.edit(|st| st.quarantine.retain(|q| q.id != id));
    Ok(to)
}

#[tauri::command]
fn quarantine_delete(s: State<Shield>, id: String) {
    if let Some(item) = s.settings().quarantine.into_iter().find(|q| q.id == id) {
        store::delete(&s.dir, &item);
    }
    s.edit(|st| st.quarantine.retain(|q| q.id != id));
}

#[tauri::command]
fn set_realtime(s: State<Shield>, on: bool) -> View {
    s.edit(|st| st.realtime = on);
    view(&s)
}

#[tauri::command]
async fn set_safe_dns(app: AppHandle, on: bool) -> Result<View, String> {
    tauri::async_runtime::spawn_blocking(move || web::set_safe_dns(on)).await.map_err(|e| e.to_string())??;
    let s = app.state::<Shield>();
    s.edit(|st| st.safe_dns = on);
    Ok(view(&s))
}

#[tauri::command]
async fn set_scam_block(app: AppHandle, on: bool) -> Result<View, String> {
    let s = app.state::<Shield>();
    let mut list: Vec<String> = s.scam.lock().unwrap().iter().cloned().collect();
    if on && list.is_empty() {
        return Err("The scam list is still downloading. Try again in a moment.".into());
    }
    list.sort();
    tauri::async_runtime::spawn_blocking(move || web::set_scam_block(on, &list)).await.map_err(|e| e.to_string())??;
    s.edit(|st| st.scam_block = on);
    Ok(view(&s))
}

#[tauri::command]
async fn check_link(app: AppHandle, url: String) -> Result<web::LinkVerdict, String> {
    let scam = app.state::<Shield>().scam.lock().unwrap().clone();
    tauri::async_runtime::spawn_blocking(move || web::check_link(&url, &scam)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn set_autostart(app: AppHandle, on: bool) -> Result<View, String> {
    let al = app.autolaunch();
    (if on { al.enable() } else { al.disable() }).map_err(|e| e.to_string())?;
    let s = app.state::<Shield>();
    s.edit(|st| st.autostart = on);
    Ok(view(&s))
}

#[tauri::command]
fn open_external(app: AppHandle, url: String) {
    if url.starts_with("https://") {
        let _ = app.opener().open_url(url, None::<&str>);
    }
}

/// Puts the standard antivirus test file (EICAR, harmless by design) in Downloads, so real-time
/// protection can be seen working.
#[tauri::command]
fn create_test_file() -> Result<String, String> {
    let dir = watched_folders().into_iter().next().ok_or("No Downloads folder found.")?;
    let path = dir.join("fastflare-test-eicar.com");
    let body = [
        "X5O!P%@AP[4\\PZX54(P^)7CC)7}$",
        "EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*",
    ]
    .concat();
    std::fs::write(&path, body).map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

#[tauri::command]
fn reveal(app: AppHandle, path: String) {
    let _ = app.opener().reveal_item_in_dir(path);
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--minimized"])))
        .setup(|app| {
            let dir = app.path().app_data_dir().unwrap_or_else(|_| std::env::temp_dir().join("fastflare-shield"));
            let _ = std::fs::create_dir_all(&dir);
            let settings = store::Settings::load(&dir);
            let shield = Shield {
                dir,
                db: Mutex::new(None),
                scam: Mutex::new(Arc::new(HashSet::new())),
                settings: Mutex::new(settings),
                cancel: Arc::new(AtomicBool::new(false)),
                scanning: AtomicBool::new(false),
                updating: AtomicBool::new(false),
                watcher: Mutex::new(None),
            };
            load_local(&shield);
            app.manage(shield);

            // Hosts file is the source of truth for scam blocking (it may have been edited by hand).
            {
                let s = app.state::<Shield>();
                let on = web::hosts_has_block();
                s.edit(|st| st.scam_block = on);
            }

            start_watch(app.handle());

            // Keep the threat data fresh: check at start and every few hours.
            let h = app.handle().clone();
            std::thread::spawn(move || loop {
                let s = h.state::<Shield>();
                let stale = store::now_secs().saturating_sub(s.settings().db_checked) > 6 * 3600 || s.db().is_none();
                if stale && update(&s, false).is_ok() {
                    let _ = h.emit("state-changed", view(&s));
                }
                std::thread::sleep(Duration::from_secs(1800));
            });

            // Tray icon: protection keeps running when the window is closed.
            let open = MenuItem::with_id(app, "open", "Open FastFlare Shield", true, None::<&str>)?;
            let quick = MenuItem::with_id(app, "scan", "Run a Quick Scan", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quick, &quit])?;
            let mut tray = TrayIconBuilder::with_id("main").tooltip("FastFlare Shield").menu(&menu).show_menu_on_left_click(false);
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.on_menu_event(|app, e| match e.id.as_ref() {
                "open" => show_main(app),
                "scan" => {
                    show_main(app);
                    let _ = app.emit("tray-scan", ());
                }
                "quit" => app.exit(0),
                _ => {}
            })
            .on_tray_icon_event(|tray, e| {
                if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                    show_main(tray.app_handle());
                }
            })
            .build(app)?;

            if std::env::args().any(|a| a == "--minimized") {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.hide();
                }
            }
            Ok(())
        })
        .on_window_event(|w, e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                let _ = w.hide();
                api.prevent_close();
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_state,
            update_now,
            start_scan,
            cancel_scan,
            pick_folder,
            quarantine_files,
            quarantine_list,
            quarantine_restore,
            quarantine_delete,
            set_realtime,
            set_safe_dns,
            set_scam_block,
            check_link,
            set_autostart,
            open_external,
            create_test_file,
            reveal
        ])
        .run(tauri::generate_context!())
        .expect("error while running FastFlare Shield");
}
