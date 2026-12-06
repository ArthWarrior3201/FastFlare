#[cfg(desktop)]
mod host;

#[cfg(desktop)]
mod desktop {
    use crate::host::{Host, Status};
    use serde_json::Value;
    use std::sync::Arc;
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    use tauri::{AppHandle, Manager, State, WindowEvent};
    use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
    use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

    pub struct H(pub Arc<Host>);

    #[tauri::command]
    fn platform() -> &'static str {
        "desktop"
    }

    // Commands run off the main thread so the window never freezes.
    #[tauri::command(async)]
    fn host_state(h: State<H>) -> Value {
        let s = h.0.settings.lock().unwrap().clone();
        serde_json::json!({
            "status": h.0.status(),
            "games": h.0.game_rows(),
            "steam": !crate::host::steam::roots().is_empty(),
            "stores": crate::host::stores::found(),
            "autostart": s.autostart,
            "maxMinutes": s.max_minutes,
            "missing": crate::host::perms::missing(),
        })
    }

    #[tauri::command(async)]
    fn request_permission(kind: String) {
        crate::host::perms::request(&kind);
    }

    #[tauri::command(async)]
    fn set_hosting(app: AppHandle, h: State<H>, on: bool) -> Status {
        h.0.settings.lock().unwrap().hosting = on;
        h.0.save_settings();
        if !on {
            h.0.end_session();
        }
        h.0.start(app);
        h.0.tell_server();
        h.0.status()
    }

    #[tauri::command]
    fn set_offered(h: State<H>, appid: String, on: bool) {
        {
            let mut s = h.0.settings.lock().unwrap();
            s.offered.retain(|a| a != &appid);
            if on {
                s.offered.push(appid);
            }
        }
        h.0.save_settings();
        h.0.tell_server();
    }

    #[tauri::command]
    fn refresh_games(h: State<H>) -> Vec<Value> {
        h.0.refresh_games();
        h.0.tell_server();
        h.0.game_rows()
    }

    #[tauri::command]
    fn end_session(h: State<H>) {
        h.0.end_session();
    }

    #[tauri::command]
    fn set_max_minutes(h: State<H>, minutes: u64) {
        h.0.settings.lock().unwrap().max_minutes = minutes.clamp(5, 240);
        h.0.save_settings();
    }

    #[tauri::command]
    fn set_autostart(app: AppHandle, h: State<H>, on: bool) -> Result<(), String> {
        let al = app.autolaunch();
        (if on { al.enable() } else { al.disable() }).map_err(|e| e.to_string())?;
        h.0.settings.lock().unwrap().autostart = on;
        h.0.save_settings();
        Ok(())
    }

    fn show(app: &AppHandle) {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
    }

    pub fn run() {
        tauri::Builder::default()
            .plugin(tauri_plugin_single_instance::init(|app, _a, _c| show(app)))
            .plugin(tauri_plugin_opener::init())
            .plugin(tauri_plugin_notification::init())
            .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--minimized"])))
            .plugin(
                tauri_plugin_global_shortcut::Builder::new()
                    .with_handler(|app, shortcut, event| {
                        if event.state() == ShortcutState::Pressed && shortcut.matches(Modifiers::CONTROL | Modifiers::ALT, Code::KeyB) {
                            app.state::<H>().0.end_session();
                        }
                    })
                    .build(),
            )
            .setup(|app| {
                let dir = app.path().app_data_dir().unwrap_or_else(|_| std::env::temp_dir().join("blaze"));
                let _ = std::fs::create_dir_all(&dir);
                let host = Host::new(dir);
                app.manage(H(host.clone()));
                host.start(app.handle().clone());
                let _ = app.global_shortcut().register(Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyB));

                let open = MenuItem::with_id(app, "open", "Open Blaze", true, None::<&str>)?;
                let end = MenuItem::with_id(app, "end", "End Current Session", true, None::<&str>)?;
                let stop = MenuItem::with_id(app, "stop", "Stop Hosting", true, None::<&str>)?;
                let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&open, &end, &stop, &quit])?;
                let mut tray = TrayIconBuilder::with_id("main").tooltip("Blaze").menu(&menu).show_menu_on_left_click(false);
                if let Some(icon) = app.default_window_icon() {
                    tray = tray.icon(icon.clone());
                }
                tray.on_menu_event(|app, e| match e.id.as_ref() {
                    "open" => show(app),
                    "end" => app.state::<H>().0.end_session(),
                    "stop" => {
                        let h = app.state::<H>().0.clone();
                        h.settings.lock().unwrap().hosting = false;
                        h.save_settings();
                        h.end_session();
                        h.tell_server();
                    }
                    "quit" => {
                        let h = app.state::<H>().0.clone();
                        h.end_session();
                        h.settings.lock().unwrap().hosting = false;
                        h.tell_server();
                        std::thread::sleep(std::time::Duration::from_millis(600));
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                        show(tray.app_handle());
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
                // Closing the window keeps hosting running in the tray.
                if let WindowEvent::CloseRequested { api, .. } = e {
                    if w.app_handle().state::<H>().0.settings.lock().unwrap().hosting {
                        let _ = w.hide();
                        api.prevent_close();
                    }
                }
            })
            .invoke_handler(tauri::generate_handler![platform, host_state, request_permission, set_hosting, set_offered, refresh_games, end_session, set_max_minutes, set_autostart])
            .run(tauri::generate_context!())
            .expect("error while running Blaze");
    }
}

#[cfg(mobile)]
#[tauri::command]
fn platform() -> &'static str {
    "mobile"
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(desktop)]
    desktop::run();
    #[cfg(mobile)]
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![platform])
        .run(tauri::generate_context!())
        .expect("error while running Blaze");
}
