#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! FastFlare Mail for Mac and Windows. The screens are the same files the Android app uses
//! (mailapp/app/src/main/assets/www); this side does what a page cannot: talk to the mail
//! server, keep the sign-in in the system's own password store, save files, alert and update.
mod api;

use api::{Api, Reply};
use serde_json::{json, Value};
use std::{fs, path::PathBuf, sync::Mutex, time::Duration};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Error as UpdateError, Update, UpdaterExt};

struct Mail { api: Api, settings: Mutex<Value>, update: Mutex<Option<Update>> }

/// Set only while building the copy used by the automatic test (mailapp/e2e/desktop.mjs), never in a release.
const TEST: Option<&str> = option_env!("FFMAIL_SERVER");

const SORRY: &str = "Something went wrong. Please try again.";

fn event(app: &AppHandle, name: &str, data: Value) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.eval(format!("window.FF&&FF.event({},{})", json!(name), data));
    }
}
fn settings_file(app: &AppHandle) -> Option<PathBuf> { app.path().app_config_dir().ok().map(|d| d.join("settings.json")) }
fn set(app: &AppHandle, key: &str, value: Value) {
    let s = app.state::<Mail>();
    let mut all = s.settings.lock().unwrap();
    all[key] = value;
    if let Some(f) = settings_file(app) {
        let _ = fs::create_dir_all(f.parent().unwrap());
        let _ = fs::write(f, all.to_string());
    }
}
fn notify_on(app: &AppHandle) -> bool { app.state::<Mail>().settings.lock().unwrap()["notify"].as_bool().unwrap_or(true) }
fn shown(app: &AppHandle, newest: i64) {
    let before = app.state::<Mail>().settings.lock().unwrap()["newest"].as_i64().unwrap_or(-1);
    if newest > before { set(app, "newest", json!(newest)); }
}
fn result(r: Reply) -> Value {
    let body = serde_json::from_slice::<Value>(&r.body).ok().filter(|v| v.is_object() || v.is_array()).unwrap_or(json!({}));
    json!({ "status": r.status, "body": body })
}

#[tauri::command]
async fn call(app: AppHandle, state: State<'_, Mail>, op: String, args: Value) -> Result<Value, String> {
    match op.as_str() {
        // Everything that waits on the internet through the updater is async; the rest runs on a worker thread.
        "checkUpdate" => {
            let found = match app.updater().map_err(|_| SORRY.to_string())?.check().await {
                Ok(u) => u,
                Err(UpdateError::ReleaseNotFound | UpdateError::TargetNotFound(_) | UpdateError::TargetsNotFound(_)) => None, // nothing published yet
                Err(_) => return Err("Updates can't be checked right now.".into()),
            };
            let out = match &found {
                Some(u) => json!({ "versionCode": 1, "versionName": u.version, "notes": u.body }),
                None => json!({ "versionCode": 0 }),
            };
            *state.update.lock().unwrap() = found;
            Ok(out)
        }
        "installUpdate" => {
            let update = state.update.lock().unwrap().clone().ok_or(SORRY)?;
            let (mut done, a) = (0u64, app.clone());
            update.download_and_install(move |n, total| {
                done += n as u64;
                event(&a, "progress", json!({ "percent": done * 100 / total.unwrap_or(done).max(1) }));
            }, || {}).await.map_err(|_| "The update could not be installed. Please try again.".to_string())?;
            app.restart()
        }
        _ => tauri::async_runtime::spawn_blocking(move || run(&app, &op, args)).await.map_err(|_| SORRY.to_string())?,
    }
}

fn run(app: &AppHandle, op: &str, a: Value) -> Result<Value, String> {
    let s = app.state::<Mail>();
    let text = |k: &str| a[k].as_str().unwrap_or_default().to_string();
    Ok(match op {
        "start" => json!({
            "versionName": app.package_info().version.to_string(), "versionCode": 0, "desktop": true,
            "signedIn": s.api.signed_in(), "stay": s.api.stays(), "notify": notify_on(app), "message": 0 }),
        "request" => {
            let (path, body) = (text("path"), a.get("body").map(Value::to_string));
            let r = if a["open"] == true { s.api.open(&path, body.as_deref()) } else { s.api.request(&path, body.as_deref()) };
            if let (200, Some(next)) = (r.status, a["newPassword"].as_str()) { s.api.remember(next); }
            result(r)
        }
        "signin" => {
            let b = &a["body"];
            let login = (a["stay"] == true).then(|| json!({ "username": b["username"], "password": b["password"] }).to_string());
            set(app, "newest", json!(-1));
            result(s.api.sign_in(&text("path"), &b.to_string(), login))
        }
        "logout" => { s.api.sign_out(); set(app, "newest", json!(-1)); json!({}) }
        "forget" => { s.api.forget(); set(app, "newest", json!(-1)); json!({}) }
        "listed" => { shown(app, a["newest"].as_i64().unwrap_or(0)); json!({}) }
        "ready" | "seen" => json!({}),
        "testAnswer" if TEST.is_some() => { let _ = ureq::post("http://127.0.0.1:8027/answer").send_string(&a.to_string()); json!({}) }
        "notify" => { set(app, "notify", a["on"].clone()); json!({ "on": a["on"] }) }
        "saveFile" => {
            let name: String = text("name").chars().map(|c| if c.is_control() || "\\/:*?\"<>|".contains(c) { '_' } else { c }).collect();
            let Some(to) = app.dialog().file().set_file_name(if name.is_empty() { "attachment".into() } else { name }).blocking_save_file()
                else { return Ok(json!({ "saved": false })) };
            let r = s.api.request(&format!("/api/files/{}", a["id"].as_i64().unwrap_or(0)), None);
            let to = to.into_path().map_err(|_| SORRY)?;
            if r.status != 200 || fs::write(&to, &r.body).is_err() { return Err("The attachment could not be saved.".into()); }
            json!({ "saved": true })
        }
        "openUrl" => {
            let url = text("url");
            if !url.starts_with("https://") && !url.starts_with("http://") { return Err("That link can't be opened.".into()); }
            app.opener().open_url(url, None::<&str>).map_err(|_| "No app can open that link.")?;
            json!({})
        }
        _ => return Err("Please update the app.".into()),
    })
}

/// While the app is open, looks for new mail every minute.
fn watch(app: AppHandle) {
    let every = if TEST.is_some() { 5 } else { 60 };
    loop {
        std::thread::sleep(Duration::from_secs(every));
        let s = app.state::<Mail>();
        let before = s.settings.lock().unwrap()["newest"].as_i64().unwrap_or(-1);
        if !s.api.signed_in() || before < 0 { continue; } // the inbox has not been on screen yet
        let r = s.api.request("/api/mail?folder=inbox&offset=0", None);
        if r.status != 200 { continue; }
        let Ok(v) = serde_json::from_slice::<Value>(&r.body) else { continue };
        let rows = v["rows"].as_array().cloned().unwrap_or_default();
        let fresh: Vec<&Value> = rows.iter().filter(|m| m["id"].as_i64().unwrap_or(0) > before && m["seen"].as_i64() == Some(0)).collect();
        shown(&app, rows.first().and_then(|m| m["id"].as_i64()).unwrap_or(0));
        if fresh.is_empty() { continue; }
        event(&app, "resume", json!({}));
        if !notify_on(&app) { continue; }
        let (title, body) = if fresh.len() == 1 {
            let from = fresh[0]["sender"].as_str().unwrap_or("New mail");
            let name = from.split('<').next().unwrap_or("").trim().trim_matches('"').trim();
            (if name.is_empty() { from.into() } else { name.to_string() }, fresh[0]["subject"].as_str().filter(|t| !t.is_empty()).unwrap_or("(No subject)").to_string())
        } else { (format!("{} new messages", fresh.len()), "FastFlare Mail".to_string()) };
        let _ = app.notification().builder().title(title).body(body).show();
    }
}

/// The automatic test sends small scripts to the page this way.
fn test_driver(app: AppHandle) {
    loop {
        std::thread::sleep(Duration::from_millis(150));
        let Ok(r) = ureq::get("http://127.0.0.1:8027/next").call() else { continue };
        let (Ok(code), Some(w)) = (r.into_string(), app.get_webview_window("main")) else { continue };
        if !code.is_empty() { let _ = w.eval(code); }
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(w) = app.get_webview_window("main") { let _ = w.unminimize(); let _ = w.show(); let _ = w.set_focus(); }
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let h = app.handle().clone();
            // On a small laptop screen, fill the screen instead of hanging off the bottom of it.
            if let Some(w) = h.get_webview_window("main") {
                if let (Ok(Some(m)), Ok(size)) = (w.current_monitor(), w.outer_size()) {
                    let room = m.work_area().size;
                    if size.width > room.width || size.height > room.height { let _ = w.maximize(); }
                }
            }
            let saved = settings_file(&h).and_then(|f| fs::read_to_string(f).ok()).and_then(|t| serde_json::from_str::<Value>(&t).ok()).filter(Value::is_object).unwrap_or(json!({}));
            app.manage(Mail { api: Api::new(TEST.unwrap_or("https://mail.fastflare.org")), settings: Mutex::new(saved), update: Mutex::new(None) });
            if TEST.is_some() { let t = h.clone(); std::thread::spawn(move || test_driver(t)); }
            std::thread::spawn(move || watch(h));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![call])
        .run(tauri::generate_context!())
        .expect("FastFlare Mail could not start");
}
