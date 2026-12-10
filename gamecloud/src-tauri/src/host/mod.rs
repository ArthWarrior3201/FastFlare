//! Hosting: offers this PC's games to Blaze players and runs play sessions.
pub mod audio;
pub mod capture;
pub mod encode;
#[cfg(target_os = "linux")]
pub mod encode_linux;
#[cfg(target_os = "macos")]
pub mod encode_mac;
#[cfg(windows)]
pub mod encode_win;
pub mod input;
pub mod perms;
pub mod saves;
pub mod steam;
pub mod stores;
#[cfg(windows)]
pub mod vpad;

use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::{MediaEngine, MIME_TYPE_H264, MIME_TYPE_OPUS};
use webrtc::api::APIBuilder;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::TrackLocal;

pub const DEFAULT_API: &str = "https://129-225-87-247.sslip.io";

/// The Blaze service address (BLAZE_API overrides it, for testing).
pub fn api() -> String {
    std::env::var("BLAZE_API").unwrap_or_else(|_| DEFAULT_API.to_string())
}
/// Frames per second when the host PC keeps up (it drops to 30 when it can't).
const FPS_MAX: u32 = 60;

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct HostSettings {
    pub hosting: bool,
    pub offered: Vec<String>,
    pub host_id: String,
    pub host_secret: String,
    pub autostart: bool,
    pub max_minutes: u64,
}

impl Default for HostSettings {
    fn default() -> Self {
        HostSettings { hosting: false, offered: Vec::new(), host_id: String::new(), host_secret: String::new(), autostart: false, max_minutes: 60 }
    }
}

#[derive(Serialize, Clone, Default)]
pub struct Status {
    pub hosting: bool,
    pub state: String, // off, waiting, launching, live, ending, error
    pub game: String,
    pub since: u64,
    pub message: String,
}

struct Live {
    id: String,
    signals: tokio::sync::mpsc::UnboundedSender<Value>,
    cancel: Arc<AtomicBool>,
    appid: String,
}

pub struct Host {
    pub dir: PathBuf,
    pub settings: Mutex<HostSettings>,
    pub games: Mutex<Vec<steam::Game>>,
    pub status: Mutex<Status>,
    saves: Mutex<Option<Arc<saves::Table>>>,
    live: Mutex<Option<Live>>,
    poller: AtomicBool,
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn http_post(path: &str, body: &Value) -> Result<Value, String> {
    let r = ureq::post(&format!("{}{path}", api())).timeout(Duration::from_secs(15)).send_json(body.clone());
    match r {
        Ok(res) => res.into_json::<Value>().map_err(|e| e.to_string()),
        Err(ureq::Error::Status(code, res)) => Err(res.into_json::<Value>().ok().and_then(|v| v["error"].as_str().map(String::from)).unwrap_or(format!("HTTP {code}"))),
        Err(e) => Err(e.to_string()),
    }
}

impl Host {
    pub fn new(dir: PathBuf) -> Arc<Host> {
        let settings: HostSettings = std::fs::read(dir.join("host.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let h = Arc::new(Host {
            saves: Mutex::new(saves::load(&dir).map(Arc::new)),
            dir,
            settings: Mutex::new(settings),
            games: Mutex::new(Vec::new()),
            status: Mutex::new(Status::default()),
            live: Mutex::new(None),
            poller: AtomicBool::new(false),
        });
        h.refresh_games();
        h
    }

    pub fn save_settings(&self) {
        let s = self.settings.lock().unwrap().clone();
        let _ = std::fs::create_dir_all(&self.dir);
        if let Ok(b) = serde_json::to_vec_pretty(&s) {
            let _ = std::fs::write(self.dir.join("host.json"), b);
        }
    }

    pub fn refresh_games(&self) {
        *self.games.lock().unwrap() = stores::installed();
    }

    fn table(&self) -> Option<Arc<saves::Table>> {
        if let Some(t) = self.saves.lock().unwrap().clone() {
            return Some(t);
        }
        let t = Arc::new(saves::update(&self.dir).ok()?);
        *self.saves.lock().unwrap() = Some(t.clone());
        Some(t)
    }

    pub fn update_saves_table(&self) {
        if let Ok(t) = saves::update(&self.dir) {
            *self.saves.lock().unwrap() = Some(Arc::new(t));
        }
    }

    pub fn game_rows(&self) -> Vec<Value> {
        let offered: HashSet<String> = self.settings.lock().unwrap().offered.iter().cloned().collect();
        let table = self.saves.lock().unwrap().clone();
        self.games
            .lock()
            .unwrap()
            .iter()
            .map(|g| {
                let protected = table.as_ref().map(|t| !saves::patterns(t, g).is_empty()).unwrap_or(false);
                json!({ "appid": g.appid, "name": g.name, "offered": offered.contains(&g.appid), "saves": protected, "lastBackup": saves::last_backup(&self.dir, &g.appid) })
            })
            .collect()
    }

    fn set_status(&self, app: &AppHandle, state: &str, game: &str, message: &str) {
        let mut s = self.status.lock().unwrap();
        if s.state != state || s.game != game {
            s.since = now();
        }
        s.hosting = self.settings.lock().unwrap().hosting;
        s.state = state.into();
        s.game = game.into();
        s.message = message.into();
        let _ = app.emit("host-status", s.clone());
    }

    pub fn status(&self) -> Status {
        let mut s = self.status.lock().unwrap().clone();
        s.hosting = self.settings.lock().unwrap().hosting;
        if s.state.is_empty() {
            s.state = if s.hosting { "waiting".into() } else { "off".into() };
        }
        s
    }

    fn offered_games(&self) -> Vec<steam::Game> {
        let offered: HashSet<String> = self.settings.lock().unwrap().offered.iter().cloned().collect();
        self.games.lock().unwrap().iter().filter(|g| offered.contains(&g.appid)).cloned().collect()
    }

    /// Tells the server what this PC offers. Returns false if the server is unreachable.
    fn hello(&self) -> bool {
        let (hosting, id, secret) = {
            let s = self.settings.lock().unwrap();
            (s.hosting, s.host_id.clone(), s.host_secret.clone())
        };
        let busy = self.live.lock().unwrap().is_some();
        let games: Vec<Value> = self.offered_games().iter().map(|g| json!({ "id": g.appid, "name": g.name })).collect();
        let mut body = json!({ "games": games, "accepting": hosting && !busy });
        if !id.is_empty() {
            body["hostId"] = json!(id);
            body["secret"] = json!(secret);
        }
        match http_post("/blaze/host/hello", &body) {
            Ok(v) => {
                if let (Some(id), Some(sec)) = (v["hostId"].as_str(), v["secret"].as_str()) {
                    let mut s = self.settings.lock().unwrap();
                    s.host_id = id.into();
                    s.host_secret = sec.into();
                    drop(s);
                    self.save_settings();
                }
                true
            }
            Err(e) if e == "unknown_host" => {
                // The server forgot us (for example after a restart): register again.
                let mut s = self.settings.lock().unwrap();
                s.host_id.clear();
                s.host_secret.clear();
                false
            }
            Err(_) => false,
        }
    }

    pub fn tell_server(self: &Arc<Self>) {
        let h = self.clone();
        std::thread::spawn(move || {
            h.hello();
        });
    }

    /// Starts the background loop that waits for players (once).
    pub fn start(self: &Arc<Self>, app: AppHandle) {
        if self.poller.swap(true, Ordering::SeqCst) {
            return;
        }
        let h = self.clone();
        std::thread::spawn(move || {
            let mut last_hello = Instant::now() - Duration::from_secs(3600);
            loop {
                let hosting = h.settings.lock().unwrap().hosting;
                if !hosting {
                    if h.live.lock().unwrap().is_none() {
                        if last_hello.elapsed() > Duration::from_secs(20) {
                            h.hello(); // tell the server we are not accepting
                            last_hello = Instant::now();
                        }
                        std::thread::sleep(Duration::from_secs(2));
                        continue;
                    }
                }
                if last_hello.elapsed() > Duration::from_secs(20) || h.settings.lock().unwrap().host_id.is_empty() {
                    if !h.hello() {
                        h.set_status(&app, "error", "", "Cannot reach the Blaze service. Retrying…");
                        std::thread::sleep(Duration::from_secs(5));
                        continue;
                    }
                    last_hello = Instant::now();
                    if h.live.lock().unwrap().is_none() {
                        h.set_status(&app, "waiting", "", "");
                    }
                }
                let (id, secret) = {
                    let s = h.settings.lock().unwrap();
                    (s.host_id.clone(), s.host_secret.clone())
                };
                let url = format!("{}/blaze/host/poll?hostId={id}&secret={secret}", api());
                let res = ureq::get(&url).timeout(Duration::from_secs(40)).call();
                let msgs = match res {
                    Ok(r) => r.into_json::<Value>().ok().and_then(|v| v["messages"].as_array().cloned()).unwrap_or_default(),
                    Err(ureq::Error::Status(403, _)) => {
                        let mut s = h.settings.lock().unwrap();
                        s.host_id.clear();
                        s.host_secret.clear();
                        continue;
                    }
                    Err(_) => {
                        std::thread::sleep(Duration::from_secs(3));
                        continue;
                    }
                };
                for m in msgs {
                    h.dispatch(&app, m);
                }
            }
        });

        // Save copies whenever the host closes one of their offered games.
        let h = self.clone();
        std::thread::spawn(move || {
            let mut sys = sysinfo::System::new();
            let mut running: HashSet<String> = HashSet::new();
            let mut matchers: std::collections::HashMap<String, steam::Matcher> = std::collections::HashMap::new();
            let mut table_checked = Instant::now() - Duration::from_secs(86400);
            loop {
                std::thread::sleep(Duration::from_secs(15));
                if table_checked.elapsed() > Duration::from_secs(86400) {
                    h.update_saves_table();
                    table_checked = Instant::now();
                }
                let games = h.offered_games();
                if games.is_empty() {
                    continue;
                }
                sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
                let in_session = h.live.lock().unwrap().as_ref().map(|l| l.appid.clone());
                for g in games {
                    let m = matchers.entry(g.appid.clone()).or_insert_with(|| steam::Matcher::new(&g));
                    let now_running = !m.pids(&sys).is_empty();
                    let was = running.contains(&g.appid);
                    if was && !now_running && in_session.as_deref() != Some(g.appid.as_str()) {
                        if let Some(t) = h.table() {
                            let _ = saves::snapshot(&h.dir, &t, &g, "auto");
                        }
                    }
                    if now_running {
                        running.insert(g.appid.clone());
                    } else {
                        running.remove(&g.appid);
                    }
                }
            }
        });
    }

    fn dispatch(self: &Arc<Self>, app: &AppHandle, m: Value) {
        let session = m["session"].as_str().unwrap_or_default().to_string();
        if std::env::var("BLAZE_DEBUG").is_ok() {
            eprintln!("[blaze] message: {} {}", m["type"].as_str().unwrap_or("?"), session);
        }
        match m["type"].as_str() {
            Some("session") => {
                let appid = m["appid"].as_str().unwrap_or_default().to_string();
                let busy = self.live.lock().unwrap().is_some();
                let ours = self.offered_games().into_iter().find(|g| g.appid == appid);
                let creds = self.creds();
                if busy || ours.is_none() || !self.settings.lock().unwrap().hosting {
                    let _ = http_post(&format!("/blaze/session/{session}/state"), &json!({ "hostId": creds.0, "secret": creds.1, "state": "failed", "reason": "host_unavailable" }));
                    return;
                }
                let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
                let cancel = Arc::new(AtomicBool::new(false));
                *self.live.lock().unwrap() = Some(Live { id: session.clone(), signals: tx, cancel: cancel.clone(), appid: appid.clone() });
                let h = self.clone();
                let app2 = app.clone();
                let game = ours.unwrap();
                let ice = m["iceServers"].clone();
                tauri::async_runtime::spawn(async move {
                    let name = game.name.clone();
                    let result = h.clone().run(app2.clone(), session.clone(), game, rx, cancel, ice).await;
                    let reason = result.err().unwrap_or_else(|| "finished".into());
                    *h.live.lock().unwrap() = None;
                    let creds = h.creds();
                    let _ = tauri::async_runtime::spawn_blocking(move || http_post(&format!("/blaze/session/{session}/end"), &json!({ "hostId": creds.0, "secret": creds.1, "reason": reason }))).await;
                    h.set_status(&app2, if h.settings.lock().unwrap().hosting { "waiting" } else { "off" }, "", &format!("Session for {name} ended."));
                    h.tell_server();
                });
            }
            Some("signal") => {
                if let Some(l) = self.live.lock().unwrap().as_ref() {
                    if l.id == session {
                        let _ = l.signals.send(m["data"].clone());
                    }
                }
            }
            Some("end") => {
                if let Some(l) = self.live.lock().unwrap().as_ref() {
                    if l.id == session {
                        l.cancel.store(true, Ordering::SeqCst);
                    }
                }
            }
            _ => {}
        }
    }

    fn creds(&self) -> (String, String) {
        let s = self.settings.lock().unwrap();
        (s.host_id.clone(), s.host_secret.clone())
    }

    pub fn end_session(&self) {
        if let Some(l) = self.live.lock().unwrap().as_ref() {
            l.cancel.store(true, Ordering::SeqCst);
        }
    }

    async fn post(&self, path: String, body: Value) -> Result<Value, String> {
        tauri::async_runtime::spawn_blocking(move || http_post(&path, &body)).await.map_err(|e| e.to_string())?
    }

    /// One play session, from launch to clean-up. Returns why it ended.
    async fn run(self: Arc<Self>, app: AppHandle, session: String, game: steam::Game, mut signals: tokio::sync::mpsc::UnboundedReceiver<Value>, cancel: Arc<AtomicBool>, ice: Value) -> Result<(), String> {
        let (id, secret) = self.creds();
        let state = |s: &str| json!({ "hostId": id, "secret": secret, "state": s });
        self.set_status(&app, "launching", &game.name, "A player is starting this game.");
        let _ = self.post(format!("/blaze/session/{session}/state"), state("launching")).await;
        let _ = tauri_plugin_notification::NotificationExt::notification(&app).builder().title("Blaze").body(format!("A player is starting {} on this PC. Press Ctrl+Alt+B to end the session.", game.name)).show();

        // 1. Copy the host's saves before anything can change them.
        let table = { let h = self.clone(); tauri::async_runtime::spawn_blocking(move || h.table()).await.ok().flatten() };
        if let Some(t) = table.clone() {
            let (dir, g) = (self.dir.clone(), game.clone());
            let _ = tauri::async_runtime::spawn_blocking(move || saves::snapshot(&dir, &t, &g, "before-session")).await;
        }

        let result = self.clone().stream(&app, &session, &game, &mut signals, cancel.clone(), &ice).await;

        // 2. Close the game and put the host's saves back.
        // If this Mac couldn't show the game, nobody played it: leave it open for the host.
        let unseen = matches!(&result, Err(e) if e == "host_needs_permission");
        self.set_status(&app, "ending", &game.name, if unseen { "Restoring your saves…" } else { "Closing the game and restoring your saves…" });
        if !unseen {
            let g = game.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || close_game(&g)).await;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
        if table.is_some() {
            let (dir, appid) = (self.dir.clone(), game.appid.clone());
            let _ = tauri::async_runtime::spawn_blocking(move || saves::restore_latest(&dir, &appid)).await;
        }
        result
    }

    async fn stream(self: Arc<Self>, app: &AppHandle, session: &str, game: &steam::Game, signals: &mut tokio::sync::mpsc::UnboundedReceiver<Value>, cancel: Arc<AtomicBool>, ice: &Value) -> Result<(), String> {
        let (id, secret) = self.creds();
        // Launch through Steam and wait for the game's window.
        let matcher = steam::Matcher::new(game);
        let names = matcher.names(game);
        let before = capture::window_ids();
        let already_open = { let mut sys = sysinfo::System::new(); sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true); !matcher.pids(&sys).is_empty() };
        match std::env::var("BLAZE_TEST_LAUNCH") {
            // Testing without Steam: run a program from the game's folder instead.
            Ok(cmd) if !cmd.is_empty() => {
                let _ = std::process::Command::new("sh").arg("-c").arg(cmd).spawn();
            }
            _ => stores::launch(game),
        }
        let mut sys = sysinfo::System::new();
        let started = Instant::now();
        let window = loop {
            if cancel.load(Ordering::SeqCst) {
                return Err("cancelled".into());
            }
            if started.elapsed() > Duration::from_secs(180) {
                return Err("game_did_not_start".into());
            }
            sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
            let pids = matcher.pids(&sys);
            // A brand-new window from an unknown program counts only once the game had time to
            // start, and never if the game was already running (its window isn't new then).
            let any_new = !already_open && started.elapsed() > Duration::from_secs(20);
            if let Some(w) = capture::find_game_window(&capture::Hints { pids: &pids, names: &names, before: &before, any_new }) {
                break w;
            }
            // Still nothing after a while and this Mac can't see other apps' windows: tell the player now.
            if started.elapsed() > Duration::from_secs(25) && perms::missing().contains(&"screen") {
                return Err("host_needs_permission".into());
            }
            if std::env::var("BLAZE_DEBUG").is_ok() && started.elapsed().as_secs() % 10 == 0 {
                eprintln!("[blaze] waiting for {} (install dir {}): game processes {:?}, names {:?}", game.name, game.install_dir.display(), pids, names);
                for w in capture::describe_windows() {
                    eprintln!("[blaze]   window: {w}");
                }
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        };
        let win_pid = window.pid;
        if std::env::var("BLAZE_DEBUG").is_ok() {
            eprintln!("[blaze] found the game window: {:?} (process {win_pid})", window.rect());
        }
        tokio::time::sleep(Duration::from_secs(2)).await;

        // WebRTC: one H.264 video track and one data channel for input.
        let mut m = MediaEngine::default();
        m.register_default_codecs().map_err(|e| e.to_string())?;
        let mut registry = Registry::new();
        registry = register_default_interceptors(registry, &mut m).map_err(|e| e.to_string())?;
        // Resolve the private ".local" addresses browsers use for players on the same network.
        let mut se = webrtc::api::setting_engine::SettingEngine::default();
        se.set_ice_multicast_dns_mode(webrtc::ice::mdns::MulticastDnsMode::QueryOnly);
        // This PC answers and starts the encrypted handshake (DTLS client), the most compatible way.
        let _ = se.set_answering_dtls_role(webrtc::dtls_transport::dtls_role::DTLSRole::Client);
        let api = APIBuilder::new().with_media_engine(m).with_interceptor_registry(registry).with_setting_engine(se).build();
        let mut config = RTCConfiguration { ice_servers: ice_servers(ice), ..Default::default() };
        if std::env::var("BLAZE_FORCE_RELAY").is_ok() {
            // Testing: only use the relay.
            config.ice_transport_policy = webrtc::peer_connection::policy::ice_transport_policy::RTCIceTransportPolicy::Relay;
        }
        let pc = Arc::new(api.new_peer_connection(config).await.map_err(|e| e.to_string())?);
        let track = Arc::new(TrackLocalStaticSample::new(
            RTCRtpCodecCapability {
                mime_type: MIME_TYPE_H264.to_owned(),
                clock_rate: 90000,
                channels: 0,
                sdp_fmtp_line: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f".to_owned(),
                rtcp_feedback: vec![],
            },
            "video".to_owned(),
            "blaze".to_owned(),
        ));
        let audio_track = Arc::new(TrackLocalStaticSample::new(
            RTCRtpCodecCapability {
                mime_type: MIME_TYPE_OPUS.to_owned(),
                clock_rate: audio::RATE,
                channels: 2,
                sdp_fmtp_line: "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1".to_owned(),
                rtcp_feedback: vec![],
            },
            "audio".to_owned(),
            "blaze-audio".to_owned(),
        ));
        let alive = Arc::new(AtomicBool::new(true));
        let debug = std::env::var("BLAZE_DEBUG").is_ok();
        if debug {
            pc.on_ice_connection_state_change(Box::new(move |s| {
                eprintln!("[blaze] ICE state: {s}");
                Box::pin(async {})
            }));
        }
        {
            let alive = alive.clone();
            pc.on_peer_connection_state_change(Box::new(move |s: RTCPeerConnectionState| {
                if debug {
                    eprintln!("[blaze] peer state: {s}");
                }
                if matches!(s, RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed) {
                    alive.store(false, Ordering::SeqCst);
                }
                Box::pin(async {})
            }));
        }

        // Window position and focus, shared by the capture and input threads.
        let geo = Arc::new(Mutex::new((window.rect().unwrap_or_default(), false)));
        let (in_tx, in_rx) = std::sync::mpsc::channel::<input::Msg>();
        let input_stop = Arc::new(AtomicBool::new(false));
        let input_thread = {
            let geo = geo.clone();
            let input_stop = input_stop.clone();
            std::thread::spawn(move || {
                let Ok(mut inj) = input::Injector::new() else { return };
                // The data channel keeps a sender alive until it is torn down, so check a stop flag
                // instead of waiting for the channel to close.
                while !input_stop.load(Ordering::SeqCst) {
                    match in_rx.recv_timeout(Duration::from_millis(200)) {
                        Ok(m) => {
                            let (r, focused) = *geo.lock().unwrap();
                            inj.apply(&m, focused, r);
                        }
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                        Err(_) => break,
                    }
                }
                inj.release_all();
            })
        };

        // Sound: bind to the player's audio slot the same way (older players have none; then it is unused).
        {
            let audio_sender = pc.add_track(Arc::clone(&audio_track) as Arc<dyn TrackLocal + Send + Sync>).await.map_err(|e| e.to_string())?;
            tokio::spawn(async move {
                let mut buf = vec![0u8; 1500];
                while audio_sender.read(&mut buf).await.is_ok() {}
            });
        }
        // Add the video track before the offer arrives, so it binds to the player's video slot.
        let sender = pc.add_track(Arc::clone(&track) as Arc<dyn TrackLocal + Send + Sync>).await.map_err(|e| e.to_string())?;
        let want_key = Arc::new(AtomicBool::new(true));
        // The picture the player asked for: (height, kbps; 0 = default for the height). 720p until they say.
        let quality: Arc<Mutex<(u32, u32)>> = Arc::new(Mutex::new((720, 0)));
        // Which encoder is running ("NVIDIA NVENC", "OpenH264 (CPU)"...), and whether it's on the graphics card.
        let enc_info: Arc<Mutex<(String, bool)>> = Arc::new(Mutex::new((String::new(), false)));
        {
            let want_key = want_key.clone();
            tokio::spawn(async move {
                while let Ok((pkts, _)) = sender.read_rtcp().await {
                    if pkts.iter().any(|p| p.as_any().downcast_ref::<PictureLossIndication>().is_some()) {
                        want_key.store(true, Ordering::SeqCst);
                    }
                }
            });
        }
        // The player's browser makes the offer (with its input channel); this PC answers.
        let channel: Arc<Mutex<Option<Arc<webrtc::data_channel::RTCDataChannel>>>> = Arc::new(Mutex::new(None));
        {
            let channel = channel.clone();
            let quality = quality.clone();
            let enc_info = enc_info.clone();
            pc.on_data_channel(Box::new(move |dc: Arc<webrtc::data_channel::RTCDataChannel>| {
                // "input" is reliable (keys, clicks); "move" is fast and may drop (mouse movement).
                if dc.label() == "input" {
                    *channel.lock().unwrap() = Some(dc.clone());
                }
                let tx = in_tx.clone();
                let quality = quality.clone();
                let enc_info = enc_info.clone();
                let dc2 = dc.clone();
                Box::pin(async move {
                    dc2.on_message(Box::new(move |msg: DataChannelMessage| {
                        let parsed: Option<input::Msg> = serde_json::from_slice(&msg.data).ok();
                        let dc3 = dc.clone();
                        let tx = tx.clone();
                        let quality = quality.clone();
                        let (enc_name, enc_gpu) = enc_info.lock().unwrap().clone();
                        Box::pin(async move {
                            match parsed {
                                Some(input::Msg::Ping { ts }) => {
                                    let _ = dc3.send_text(json!({ "t": "p", "ts": ts, "enc": enc_name, "gpu": enc_gpu }).to_string()).await;
                                }
                                Some(input::Msg::Quality { h, kbps }) => {
                                    let h = capture::HEIGHTS.iter().copied().min_by_key(|x| (*x as i64 - h as i64).abs()).unwrap_or(720);
                                    *quality.lock().unwrap() = (h, kbps.min(60_000));
                                }
                                Some(m) => {
                                    let _ = tx.send(m);
                                }
                                None => {}
                            }
                        })
                    }));
                })
            }));
        }
        self.post("/blaze/signal".into(), json!({ "session": session, "role": "host", "hostId": id, "secret": secret, "data": { "type": "ready" } })).await?;
        let offer = loop {
            if cancel.load(Ordering::SeqCst) {
                return Err("cancelled".into());
            }
            match tokio::time::timeout(Duration::from_millis(500), signals.recv()).await {
                Ok(Some(v)) if v["type"] == "offer" => break v["sdp"].as_str().unwrap_or_default().to_string(),
                Ok(None) => return Err("cancelled".into()),
                _ => {}
            }
            if started.elapsed() > Duration::from_secs(240) {
                return Err("player_did_not_answer".into());
            }
        };
        if debug {
            eprintln!("[blaze] offer from player:\n{offer}");
        }
        pc.set_remote_description(RTCSessionDescription::offer(offer).map_err(|e| e.to_string())?).await.map_err(|e| e.to_string())?;
        let answer = pc.create_answer(None).await.map_err(|e| e.to_string())?;
        let mut gathered = pc.gathering_complete_promise().await;
        pc.set_local_description(answer).await.map_err(|e| e.to_string())?;
        let _ = tokio::time::timeout(Duration::from_secs(8), gathered.recv()).await;
        let local = pc.local_description().await.ok_or("no local description")?;
        if debug {
            let video: Vec<&str> = local.sdp.split("m=").filter(|m| m.starts_with("video")).flat_map(|m| m.lines()).filter(|l| !l.starts_with("a=candidate") && !l.starts_with("a=rtcp-fb")).collect();
            eprintln!("[blaze] answer video section:\n m={}", video.join("\n "));
        }
        self.post("/blaze/signal".into(), json!({ "session": session, "role": "host", "hostId": id, "secret": secret, "data": { "type": "answer", "sdp": local.sdp } })).await?;
        let _ = self.post(format!("/blaze/session/{session}/state"), json!({ "hostId": id, "secret": secret, "state": "live" })).await;
        self.set_status(app, "live", &game.name, "A player is playing.");

        // Capture and encode on two plain threads (so grabbing the next picture overlaps encoding
        // this one); hand frames to WebRTC. Only the newest picture is ever encoded: if encoding
        // falls behind, older pictures are skipped instead of queueing up as delay.
        let (frame_tx, mut frame_rx) = tokio::sync::mpsc::channel::<(Vec<u8>, Duration)>(2);
        let stop = Arc::new(AtomicBool::new(false));
        let latest: Arc<(Mutex<Option<(capture::Frame, Instant)>>, std::sync::Condvar)> = Arc::new((Mutex::new(None), std::sync::Condvar::new()));
        let fps_now = Arc::new(std::sync::atomic::AtomicU32::new(FPS_MAX));
        let capture_thread = {
            let (stop, geo, game, latest, fps_now) = (stop.clone(), geo.clone(), game.clone(), latest.clone(), fps_now.clone());
            let (names, before) = (names.clone(), before.clone());
            std::thread::spawn(move || {
                let mut window = window;
                let matcher = steam::Matcher::new(&game);
                let mut black = 0u32;
                let mut sys = sysinfo::System::new();
                let mut misses = 0;
                let debug = std::env::var("BLAZE_DEBUG").is_ok();
                let (mut grabbed, mut last_log, mut grab_ms) = (0u64, Instant::now(), 0f64);
                while !stop.load(Ordering::SeqCst) {
                    let t0 = Instant::now();
                    let frame = Duration::from_secs_f64(1.0 / fps_now.load(Ordering::Relaxed).max(1) as f64);
                    match window.grab() {
                        Some(img) => {
                            misses = 0;
                            grab_ms = grab_ms * 0.9 + t0.elapsed().as_secs_f64() * 100.0;
                            // Full-screen games often come back as black frames: switch to grabbing
                            // the screen under the window once that shows the game instead.
                            if !window.screen_mode && capture::looks_black(&img) {
                                black += 1;
                                if black == 60 && window.grab_screen().map(|f| !capture::looks_black(&f)).unwrap_or(false) {
                                    if debug {
                                        eprintln!("[blaze] window capture is black; capturing the screen under it instead");
                                    }
                                    window.screen_mode = true;
                                }
                            } else {
                                black = 0;
                            }
                            if let Some(r) = window.rect() {
                                *geo.lock().unwrap() = (r, window.focused());
                            }
                            grabbed += 1;
                            let (slot, cv) = &*latest;
                            *slot.lock().unwrap() = Some((img, t0));
                            cv.notify_one();
                        }
                        None => {
                            misses += 1;
                            if misses % 30 == 0 {
                                // The game may have replaced its window (launcher, then game).
                                sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
                                let pids = matcher.pids(&sys);
                                if pids.is_empty() && misses > 150 {
                                    break;
                                }
                                if let Some(w) = capture::find_game_window(&capture::Hints { pids: &pids, names: &names, before: &before, any_new: false }) {
                                    window = w;
                                    black = 0;
                                }
                            }
                        }
                    }
                    if debug && last_log.elapsed() > Duration::from_secs(2) {
                        eprintln!("[blaze] capture: grabbed {grabbed}, {grab_ms:.1} ms per grab, misses {misses}, screen mode {}", window.screen_mode);
                        last_log = Instant::now();
                    }
                    if let Some(rest) = frame.checked_sub(t0.elapsed()) {
                        std::thread::sleep(rest);
                    }
                }
                stop.store(true, Ordering::SeqCst);
                latest.1.notify_all();
            })
        };
        let encode_thread = {
            let (stop, want_key, latest, fps_now, quality, enc_info) = (stop.clone(), want_key.clone(), latest.clone(), fps_now.clone(), quality.clone(), enc_info.clone());
            std::thread::spawn(move || {
                // A fresh session gets to try the graphics card encoder again.
                encode::reset();
                let mut enc: Option<Box<dyn encode::VideoEncoder>> = None;
                let mut cur = (0u32, 0u32, 0u32, 0u32); // width, height, fps, kbps of `enc`
                let mut errors = 0u32;
                let debug = std::env::var("BLAZE_DEBUG").is_ok();
                let (mut encoded, mut bytes, mut sent, mut last_log) = (0u64, 0usize, 0u64, Instant::now());
                // How long one picture takes to convert and encode (ms, smoothed), to pick 60 or 30 fps.
                let (mut work_ms, mut fast_since) = (0f64, Instant::now());
                let mut last_t: Option<Instant> = None;
                loop {
                    let (img, t_cap) = {
                        let (slot, cv) = &*latest;
                        let mut g = slot.lock().unwrap();
                        loop {
                            if let Some(v) = g.take() {
                                break v;
                            }
                            if stop.load(Ordering::SeqCst) {
                                return;
                            }
                            g = cv.wait_timeout(g, Duration::from_millis(200)).unwrap().0;
                        }
                    };
                    let t0 = Instant::now();
                    let (want_h, want_kbps) = { let q = quality.lock().unwrap(); (q.0, q.1) };
                    let fps = fps_now.load(Ordering::Relaxed);
                    let (ow, oh) = capture::out_size(img.w, img.h, want_h);
                    let kbps = if want_kbps > 0 { want_kbps } else { capture::default_kbps(want_h) * fps / FPS_MAX };
                    // Size or frame rate changes need a new encoder; bitrate changes are applied in
                    // place when the encoder allows it (else a new one, if the change is big enough).
                    let mut rebuild = enc.is_none() || (cur.0, cur.1, cur.2) != (ow, oh, fps);
                    if !rebuild && kbps != cur.3 {
                        if enc.as_mut().map(|e| e.set_kbps(kbps)).unwrap_or(false) {
                            cur.3 = kbps;
                        } else if (cur.3 as f64 - kbps as f64).abs() > cur.3 as f64 * 0.15 {
                            rebuild = true;
                        }
                    }
                    if rebuild {
                        drop(enc.take()); // release the old encoder (and its GPU session) first
                        enc = match encode::open(ow, oh, fps, kbps) {
                            Ok(e) => Some(e),
                            Err(err) => {
                                if debug {
                                    eprintln!("[blaze] encoder error: {err}");
                                }
                                None
                            }
                        };
                        cur = (ow, oh, fps, kbps);
                        *enc_info.lock().unwrap() = enc.as_ref().map(|e| (e.name(), e.hardware())).unwrap_or_default();
                        if debug {
                            eprintln!("[blaze] encoder: {} at {ow}x{oh}, {fps} fps, {kbps} kbps", enc.as_ref().map(|e| e.name()).unwrap_or_default());
                        }
                        want_key.store(true, Ordering::SeqCst);
                    }
                    let Some(e) = enc.as_mut() else { continue };
                    let key = want_key.swap(false, Ordering::SeqCst);
                    let yuv = capture::to_i420(&img, ow, oh);
                    drop(img);
                    match e.encode(&yuv, key) {
                        Ok(data) => {
                            errors = 0;
                            encoded += 1;
                            bytes += data.len();
                            if !data.is_empty() {
                                // The picture lasts until the next one: use real capture times so playback is even.
                                let dur = last_t.map(|l| t_cap.saturating_duration_since(l)).unwrap_or(Duration::from_secs_f64(1.0 / fps as f64));
                                last_t = Some(t_cap);
                                if frame_tx.try_send((data, dur.clamp(Duration::from_millis(5), Duration::from_millis(200)))).is_err() {
                                    want_key.store(true, Ordering::SeqCst); // a frame was dropped
                                } else {
                                    sent += 1;
                                }
                            }
                        }
                        Err(err) => {
                            errors += 1;
                            if debug {
                                eprintln!("[blaze] encode error ({}): {err}", e.name());
                            }
                            // A graphics card encoder that keeps failing is replaced by the CPU one.
                            if errors >= 3 {
                                if e.hardware() {
                                    encode::gpu_failed();
                                }
                                enc = None;
                                errors = 0;
                                *enc_info.lock().unwrap() = Default::default();
                            }
                        }
                    }
                    // 60 fps when this PC keeps up, 30 when it can't (big resolutions, slow CPUs).
                    work_ms = work_ms * 0.9 + t0.elapsed().as_secs_f64() * 100.0;
                    if fps > 30 && work_ms > 14.5 {
                        fps_now.store(30, Ordering::Relaxed);
                        fast_since = Instant::now();
                    } else if fps <= 30 && work_ms < 9.0 {
                        if fast_since.elapsed() > Duration::from_secs(5) {
                            fps_now.store(FPS_MAX, Ordering::Relaxed);
                        }
                    } else {
                        fast_since = Instant::now();
                    }
                    if debug && last_log.elapsed() > Duration::from_secs(2) {
                        eprintln!("[blaze] encode: {encoded} frames ({bytes} bytes), sent {sent}, {work_ms:.1} ms per frame, {fps} fps");
                        last_log = Instant::now();
                    }
                }
            })
        };
        let writer = {
            let track = track.clone();
            tokio::spawn(async move {
                let debug = std::env::var("BLAZE_DEBUG").is_ok();
                while let Some((data, duration)) = frame_rx.recv().await {
                    let sample = Sample { data: Bytes::from(data), duration, ..Default::default() };
                    if let Err(e) = track.write_sample(&sample).await {
                        if debug {
                            eprintln!("[blaze] write_sample error: {e}");
                        }
                    }
                }
            })
        };

        // Game sound.
        let (audio_tx, mut audio_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(25);
        let audio_on = audio::start(audio_tx, stop.clone());
        if debug {
            eprintln!("[blaze] game sound: {}", if audio_on { "on" } else { "unavailable" });
        }
        let audio_writer = {
            let audio_track = audio_track.clone();
            tokio::spawn(async move {
                while let Some(data) = audio_rx.recv().await {
                    let sample = Sample { data: Bytes::from(data), duration: Duration::from_millis(20), ..Default::default() };
                    let _ = audio_track.write_sample(&sample).await;
                }
            })
        };

        // Watch for the end: host or player ends it, the connection drops, the game closes,
        // or the time limit is reached.
        let limit = Duration::from_secs(self.settings.lock().unwrap().max_minutes.max(5) * 60);
        let live_since = Instant::now();
        let mut game_gone = 0;
        let mut ticks = 0u32;
        let reason = loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            ticks += 1;
            if debug && ticks % 3 == 0 {
                eprintln!("[blaze] watching: cancel={} alive={}", cancel.load(Ordering::SeqCst), alive.load(Ordering::SeqCst));
            }
            if cancel.load(Ordering::SeqCst) {
                break "ended";
            }
            if !alive.load(Ordering::SeqCst) {
                break "connection_lost";
            }
            if live_since.elapsed() > limit {
                break "time_limit";
            }
            if capture_thread.is_finished() {
                break "game_closed";
            }
            sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
            // Gone when none of its processes run, including the one that owns the window we stream.
            if matcher.pids(&sys).is_empty() && (win_pid == 0 || sys.process(sysinfo::Pid::from_u32(win_pid)).is_none()) {
                game_gone += 1;
                if game_gone > 8 {
                    break "game_closed";
                }
            } else {
                game_gone = 0;
            }
        };
        let dc = channel.lock().unwrap().clone();
        if let Some(dc) = dc.as_ref() {
            let _ = dc.send_text(json!({ "t": "bye", "reason": reason }).to_string()).await;
        }
        if debug {
            eprintln!("[blaze] session ending: {reason}");
        }
        stop.store(true, Ordering::SeqCst);
        input_stop.store(true, Ordering::SeqCst);
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let _ = capture_thread.join();
            let _ = encode_thread.join();
            let _ = input_thread.join();
        })
        .await;
        writer.abort();
        audio_writer.abort();
        let _ = tokio::time::timeout(Duration::from_secs(5), pc.close()).await;
        drop(dc);
        drop(pc);
        if debug {
            eprintln!("[blaze] stream torn down");
        }
        Err(reason.to_string())
    }
}

/// Asks the game to close, then makes sure it does.
fn close_game(game: &steam::Game) {
    let mut sys = sysinfo::System::new();
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let pids = steam::game_pids(&sys, game);
    if std::env::var("BLAZE_DEBUG").is_ok() {
        eprintln!("[blaze] closing game, processes {pids:?}");
    }
    #[cfg(windows)]
    for pid in &pids {
        let _ = std::process::Command::new("taskkill").args(["/PID", &pid.to_string()]).status();
    }
    #[cfg(unix)]
    for pid in &pids {
        if let Some(p) = sys.process(sysinfo::Pid::from_u32(*pid)) {
            let _ = p.kill_with(sysinfo::Signal::Term);
        }
    }
    std::thread::sleep(Duration::from_secs(5));
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    for pid in steam::game_pids(&sys, game) {
        if let Some(p) = sys.process(sysinfo::Pid::from_u32(pid)) {
            p.kill();
        }
    }
}

/// Connection servers for this session, as sent by the Blaze server (STUN, and a relay login when it has a relay).
fn ice_servers(v: &Value) -> Vec<RTCIceServer> {
    let mut list = Vec::new();
    for s in v.as_array().into_iter().flatten() {
        let urls: Vec<String> = match &s["urls"] {
            Value::String(u) => vec![u.clone()],
            Value::Array(a) => a.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
            _ => vec![],
        };
        // This WebRTC library relays over UDP only; browsers use the TCP entries.
        let urls: Vec<String> = urls.into_iter().filter(|u| !u.contains("transport=tcp") && !u.starts_with("turns:")).collect();
        if urls.is_empty() {
            continue;
        }
        list.push(RTCIceServer {
            urls,
            username: s["username"].as_str().unwrap_or_default().to_string(),
            credential: s["credential"].as_str().unwrap_or_default().to_string(),
            ..Default::default()
        });
    }
    if list.is_empty() {
        list.push(RTCIceServer { urls: vec!["stun:stun.l.google.com:19302".into(), "stun:stun.cloudflare.com:3478".into()], ..Default::default() });
    }
    list
}
