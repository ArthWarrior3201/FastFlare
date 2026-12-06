//! Captures only the game's window and encodes it as H.264.
//! Windows and macOS use xcap; Linux talks to X11 directly (no PipeWire needed).
use openh264::encoder::{BitRate, Complexity, Encoder, EncoderConfig, FrameRate, IntraFramePeriod, RateControlMode, UsageType};
use openh264::formats::YUVBuffer;
use openh264::OpenH264API;

/// Resolutions a player can ask for (height in pixels).
pub const HEIGHTS: &[u32] = &[360, 480, 720, 1080, 1440, 2160];

#[derive(Clone, Copy, Debug, Default)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

/// One captured frame: 4 bytes per pixel, RGBA or BGRA.
pub struct Frame {
    pub data: Vec<u8>,
    pub w: u32,
    pub h: u32,
    pub bgra: bool,
}

/// A top-level window as the OS lists it.
#[derive(Clone, Debug, Default)]
pub struct Cand {
    pub id: u64,
    pub pid: u32,
    pub app: String,
    pub title: String,
    pub w: u32,
    pub h: u32,
    pub minimized: bool,
    pub focused: bool,
}

/// What we know about the game while looking for its window.
pub struct Hints<'a> {
    /// The game's processes.
    pub pids: &'a [u32],
    /// Names the game goes by (Steam name, folder, program names).
    pub names: &'a [String],
    /// Windows that were already open before the game started.
    pub before: &'a std::collections::HashSet<u64>,
    /// Also accept a big new window from an unrecognised program (after the game had time to start).
    pub any_new: bool,
}

fn simple(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).collect::<String>().to_lowercase()
}

/// Apps whose windows are never the game, even if their title mentions it.
fn never_game(c: &Cand) -> bool {
    let app = simple(&c.app);
    let own = std::process::id();
    c.pid == own
        || [
            "steam", "steamwebhelper", "blaze", "chrome", "googlechrome", "firefox", "msedge", "microsoftedge", "safari", "opera", "brave", "arc", "vivaldi", "discord", "explorer", "finder", "dock", "windowserver", "systemsettings", "controlcenter", "notificationcenter", "spotlight", "textinputhost", "shellexperiencehost", "searchhost", "startmenuexperiencehost", "epicgameslauncher", "epicwebhelper", "epicgames", "xboxpcapp", "xbox", "gamingservices", "gamebarftserver", "gnomeshell", "plasmashell", "xfdesktop", "nautilus", "dolphin", "code", "terminal", "iterm2", "windowsterminal", "obs", "obs64", "nvidiaoverlay", "nvcontainer", "gamebar", "xboxgamebar",
        ]
        .contains(&app.as_str())
        || app.starts_with("steamwebhelper")
}

fn big(c: &Cand, w: u32, h: u32) -> bool {
    c.w >= w && c.h >= h
}

fn named_like(c: &Cand, names: &[String]) -> bool {
    let (title, app) = (simple(&c.title), simple(&c.app));
    names.iter().map(|n| simple(n)).filter(|n| n.len() >= 3).any(|n| {
        let close = |s: &str| !s.is_empty() && (s == n || s.starts_with(&n) || (s.len() >= 4 && n.starts_with(s)));
        close(&title) || close(&app)
    })
}

/// Picks the game's window from the open windows, most certain match first:
/// 1. a window of one of the game's processes;
/// 2. a window named like the game (by title or app);
/// 3. (if allowed) a big window that appeared after the game started, preferring the focused one.
pub fn pick(cands: &[Cand], hints: &Hints) -> Option<u64> {
    let area = |c: &&Cand| (c.focused as u64) << 40 | (c.w as u64 * c.h as u64);
    let usable = |c: &&Cand| !c.minimized && !never_game(c);
    if let Some(c) = cands.iter().filter(usable).filter(|c| hints.pids.contains(&c.pid) && big(c, 320, 200)).max_by_key(area) {
        return Some(c.id);
    }
    if let Some(c) = cands.iter().filter(usable).filter(|c| big(c, 320, 200) && named_like(c, hints.names)).max_by_key(area) {
        return Some(c.id);
    }
    if hints.any_new {
        if let Some(c) = cands.iter().filter(usable).filter(|c| !hints.before.contains(&c.id) && big(c, 640, 360)).max_by_key(area) {
            return Some(c.id);
        }
    }
    None
}

/// Finds and opens the game's window.
pub fn find_game_window(hints: &Hints) -> Option<Win> {
    let cands = imp::list();
    let id = pick(&cands, hints)?;
    imp::open(id)
}

/// Ids of the windows open right now (taken before launching the game).
pub fn window_ids() -> std::collections::HashSet<u64> {
    imp::list().into_iter().map(|c| c.id).collect()
}

/// For troubleshooting: the windows this app can see.
pub fn describe_windows() -> Vec<String> {
    imp::list().iter().map(|c| format!("id {} pid {} app {:?} title {:?} {}x{} minimized {} focused {}", c.id, c.pid, c.app, c.title, c.w, c.h, c.minimized, c.focused)).collect()
}

/// True when a frame is (almost) entirely black, which is what some OSes hand back for
/// games drawing straight to the GPU instead of an error.
pub fn looks_black(f: &Frame) -> bool {
    let px = (f.w as usize) * (f.h as usize);
    if px == 0 || f.data.len() < px * 4 {
        return true;
    }
    let step = (px / 997).max(1);
    !(0..px).step_by(step).any(|i| {
        let p = &f.data[i * 4..i * 4 + 3];
        p[0] > 8 || p[1] > 8 || p[2] > 8
    })
}

/// Cuts a window-sized piece out of a whole-screen image.
fn crop(src: &[u8], sw: u32, sh: u32, x: i32, y: i32, w: u32, h: u32, bgra: bool) -> Option<Frame> {
    let x0 = x.clamp(0, sw as i32) as u32;
    let y0 = y.clamp(0, sh as i32) as u32;
    let w = w.min(sw - x0);
    let h = h.min(sh - y0);
    if w < 2 || h < 2 || src.len() < (sw * sh * 4) as usize {
        return None;
    }
    let mut data = Vec::with_capacity((w * h * 4) as usize);
    for row in y0..y0 + h {
        let start = ((row * sw + x0) * 4) as usize;
        data.extend_from_slice(&src[start..start + (w * 4) as usize]);
    }
    Some(Frame { data, w, h, bgra })
}

#[cfg(not(target_os = "linux"))]
mod imp {
    use super::{crop, Cand, Frame, Rect};
    use xcap::Window;

    pub struct Win {
        w: Window,
        pub pid: u32,
        /// Capture the screen under the window instead of the window itself.
        pub screen_mode: bool,
    }

    pub fn list() -> Vec<Cand> {
        let Ok(all) = Window::all() else { return Vec::new() };
        all.iter()
            .filter_map(|w| {
                Some(Cand {
                    id: w.id().ok()? as u64,
                    pid: w.pid().unwrap_or(0),
                    app: w.app_name().unwrap_or_default(),
                    title: w.title().unwrap_or_default(),
                    w: w.width().unwrap_or(0),
                    h: w.height().unwrap_or(0),
                    // If the OS can't say, assume it's on screen.
                    minimized: w.is_minimized().unwrap_or(false),
                    focused: w.is_focused().unwrap_or(false),
                })
            })
            .collect()
    }

    pub fn open(id: u64) -> Option<Win> {
        Window::all().ok()?.into_iter().find(|w| w.id().ok().map(|i| i as u64) == Some(id)).map(|w| Win { pid: w.pid().unwrap_or(0), w, screen_mode: false })
    }

    impl Win {
        pub fn rect(&self) -> Option<Rect> {
            Some(Rect { x: self.w.x().ok()?, y: self.w.y().ok()?, w: self.w.width().ok()?, h: self.w.height().ok()? })
        }
        pub fn focused(&self) -> bool {
            self.w.is_focused().unwrap_or(false)
        }
        /// Grab the window; if the OS won't capture it (common for full-screen games), grab the
        /// part of the screen it covers instead.
        pub fn grab(&mut self) -> Option<Frame> {
            if !self.screen_mode {
                if let Ok(img) = self.w.capture_image() {
                    let (w, h) = (img.width(), img.height());
                    if w >= 2 && h >= 2 {
                        return Some(Frame { data: img.into_raw(), w, h, bgra: false });
                    }
                }
            }
            self.grab_screen()
        }
        pub fn grab_screen(&self) -> Option<Frame> {
            let m = self.w.current_monitor().ok()?;
            let img = m.capture_image().ok()?;
            let r = self.rect()?;
            let (mx, my, mw) = (m.x().ok()?, m.y().ok()?, m.width().ok()?.max(1));
            // Screen images can be in physical pixels (Retina, Windows scaling): scale the window's position to match.
            let s = img.width() as f64 / mw as f64;
            let (iw, ih) = (img.width(), img.height());
            let raw = img.into_raw();
            crop(&raw, iw, ih, ((r.x - mx) as f64 * s) as i32, ((r.y - my) as f64 * s) as i32, (r.w as f64 * s) as u32, (r.h as f64 * s) as u32, false)
        }
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use super::{crop, Cand, Frame, Rect};
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{AtomEnum, ConnectionExt, ImageFormat, Window};
    use x11rb::rust_connection::RustConnection;

    pub struct Win {
        conn: RustConnection,
        root: Window,
        win: Window,
        active: u32,
        pub pid: u32,
        pub screen_mode: bool,
    }

    fn atom(c: &RustConnection, name: &[u8]) -> Option<u32> {
        Some(c.intern_atom(false, name).ok()?.reply().ok()?.atom)
    }

    fn prop32(c: &RustConnection, w: Window, a: u32, ty: AtomEnum) -> Vec<u32> {
        c.get_property(false, w, a, ty, 0, u32::MAX / 4)
            .ok()
            .and_then(|r| r.reply().ok())
            .and_then(|r| r.value32().map(|v| v.collect()))
            .unwrap_or_default()
    }

    fn text(c: &RustConnection, w: Window, a: u32, ty: u32) -> String {
        c.get_property(false, w, a, ty, 0, 1024)
            .ok()
            .and_then(|r| r.reply().ok())
            .map(|r| String::from_utf8_lossy(&r.value).into_owned())
            .unwrap_or_default()
    }

    fn rect_of(c: &RustConnection, root: Window, w: Window) -> Option<Rect> {
        let g = c.get_geometry(w).ok()?.reply().ok()?;
        let t = c.translate_coordinates(w, root, 0, 0).ok()?.reply().ok()?;
        Some(Rect { x: t.dst_x as i32, y: t.dst_y as i32, w: g.width as u32, h: g.height as u32 })
    }

    pub fn list() -> Vec<Cand> {
        let Ok((conn, screen)) = x11rb::connect(None) else { return Vec::new() };
        let root = conn.setup().roots[screen].root;
        let (Some(pid_atom), Some(list_atom), Some(active), Some(name_atom), Some(utf8), Some(state), Some(hidden)) = (
            atom(&conn, b"_NET_WM_PID"),
            atom(&conn, b"_NET_CLIENT_LIST"),
            atom(&conn, b"_NET_ACTIVE_WINDOW"),
            atom(&conn, b"_NET_WM_NAME"),
            atom(&conn, b"UTF8_STRING"),
            atom(&conn, b"_NET_WM_STATE"),
            atom(&conn, b"_NET_WM_STATE_HIDDEN"),
        ) else {
            return Vec::new();
        };
        let mut wins = prop32(&conn, root, list_atom, AtomEnum::WINDOW);
        if wins.is_empty() {
            wins = conn.query_tree(root).ok().and_then(|r| r.reply().ok()).map(|r| r.children).unwrap_or_default();
        }
        let focus = prop32(&conn, root, active, AtomEnum::WINDOW).first().copied();
        wins.into_iter()
            .filter_map(|w| {
                let r = rect_of(&conn, root, w)?;
                let mut title = text(&conn, w, name_atom, utf8);
                if title.is_empty() {
                    title = text(&conn, w, AtomEnum::WM_NAME.into(), AtomEnum::STRING.into());
                }
                // WM_CLASS is "instance\0Class\0": use the class as the app name.
                let class = text(&conn, w, AtomEnum::WM_CLASS.into(), AtomEnum::STRING.into());
                let app = class.split('\0').filter(|s| !s.is_empty()).last().unwrap_or("").to_string();
                Some(Cand {
                    id: w as u64,
                    pid: prop32(&conn, w, pid_atom, AtomEnum::CARDINAL).first().copied().unwrap_or(0),
                    app,
                    title,
                    w: r.w,
                    h: r.h,
                    minimized: prop32(&conn, w, state, AtomEnum::ATOM).contains(&hidden),
                    focused: focus == Some(w),
                })
            })
            .collect()
    }

    pub fn open(id: u64) -> Option<Win> {
        let (conn, screen) = x11rb::connect(None).ok()?;
        let root = conn.setup().roots[screen].root;
        let active = atom(&conn, b"_NET_ACTIVE_WINDOW")?;
        let pid = atom(&conn, b"_NET_WM_PID").and_then(|a| prop32(&conn, id as Window, a, AtomEnum::CARDINAL).first().copied()).unwrap_or(0);
        Some(Win { conn, root, win: id as Window, active, pid, screen_mode: false })
    }

    impl Win {
        pub fn rect(&self) -> Option<Rect> {
            rect_of(&self.conn, self.root, self.win)
        }
        pub fn focused(&self) -> bool {
            prop32(&self.conn, self.root, self.active, AtomEnum::WINDOW).first() == Some(&self.win)
        }
        pub fn grab(&mut self) -> Option<Frame> {
            if !self.screen_mode {
                if let Some(f) = self.grab_window() {
                    return Some(f);
                }
            }
            self.grab_screen()
        }
        fn grab_window(&self) -> Option<Frame> {
            let g = self.conn.get_geometry(self.win).ok()?.reply().ok()?;
            let img = self.conn.get_image(ImageFormat::Z_PIXMAP, self.win, 0, 0, g.width, g.height, !0).ok()?.reply().ok()?;
            let (w, h) = (g.width as u32, g.height as u32);
            if img.data.len() < (w * h * 4) as usize {
                return None;
            }
            Some(Frame { data: img.data, w, h, bgra: true })
        }
        /// The part of the screen the window covers (for windows X won't hand over directly).
        pub fn grab_screen(&self) -> Option<Frame> {
            let r = self.rect()?;
            let g = self.conn.get_geometry(self.root).ok()?.reply().ok()?;
            let img = self.conn.get_image(ImageFormat::Z_PIXMAP, self.root, 0, 0, g.width, g.height, !0).ok()?.reply().ok()?;
            crop(&img.data, g.width as u32, g.height as u32, r.x, r.y, r.w, r.h, true)
        }
    }
}

pub use imp::Win;

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn c(id: u64, pid: u32, app: &str, title: &str, w: u32, h: u32) -> Cand {
        Cand { id, pid, app: app.into(), title: title.into(), w, h, ..Default::default() }
    }

    #[test]
    fn picks_the_game_window() {
        let wins = vec![
            c(1, 10, "Steam", "Steam", 1200, 800),
            c(2, 11, "chrome", "Forza Horizon 5 - YouTube", 1600, 900),
            c(3, 99, "ForzaHorizon5.exe", "Forza Horizon 5", 1920, 1080),
            c(4, 12, "Code", "main.rs", 1600, 1000),
        ];
        let names = vec!["Forza Horizon 5".to_string(), "ForzaHorizon5".to_string()];
        let none = HashSet::new();
        // By process.
        assert_eq!(pick(&wins, &Hints { pids: &[99], names: &[], before: &none, any_new: false }), Some(3));
        // By name only (process not recognised); the browser tab is never picked.
        assert_eq!(pick(&wins, &Hints { pids: &[], names: &names, before: &none, any_new: false }), Some(3));
        // By being new: everything but the game existed before launch.
        let before: HashSet<u64> = [1, 2, 4].into_iter().collect();
        assert_eq!(pick(&wins, &Hints { pids: &[], names: &[], before: &before, any_new: true }), Some(3));
        // Nothing known yet and new windows not allowed yet: wait.
        assert_eq!(pick(&wins, &Hints { pids: &[], names: &[], before: &before, any_new: false }), None);
    }

    #[test]
    fn sizes_and_colour_conversion() {
        assert_eq!(out_size(1920, 1080, 720), (1280, 720));
        assert_eq!(out_size(1280, 720, 2160), (1280, 720)); // never scaled up
        assert_eq!(out_size(1080, 2340, 1080), (498, 1080));
        // Every output row and chroma row gets written (odd sizes, many threads).
        for (ow, oh) in [(1280u32, 720u32), (854, 480), (18, 22), (640, 362)] {
            let f = Frame { data: vec![255; 300 * 200 * 4], w: 300, h: 200, bgra: false };
            let out = to_i420(&f, ow, oh);
            assert_eq!(out.len() as u32, ow * oh * 3 / 2);
            assert!(out[..(ow * oh) as usize].iter().all(|&y| y == 235), "luma {ow}x{oh}");
            assert!(out[(ow * oh) as usize..].iter().all(|&c| c == 128), "chroma {ow}x{oh}");
        }
    }

    #[test]
    fn crops_and_detects_black() {
        let mut src = vec![0u8; 4 * 4 * 4];
        let f = Frame { data: src.clone(), w: 4, h: 4, bgra: false };
        assert!(looks_black(&f));
        src[(1 * 4 + 1) * 4] = 200;
        let f = crop(&src, 4, 4, 1, 1, 2, 2, false).unwrap();
        assert_eq!((f.w, f.h), (2, 2));
        assert!(!looks_black(&f));
    }
}

/// Output size: the window scaled down to fit a 16:9 box `max_h` tall (never scaled up), both
/// sides even (H.264 needs that).
pub fn out_size(w: u32, h: u32, max_h: u32) -> (u32, u32) {
    let max_w = max_h * 16 / 9;
    let s = (max_w as f64 / w.max(1) as f64).min(max_h as f64 / h.max(1) as f64).min(1.0);
    let ow = ((w as f64 * s) as u32).max(16) & !1;
    let oh = ((h as f64 * s) as u32).max(16) & !1;
    (ow, oh)
}

/// A sensible bitrate (kbps) for a height at 60 fps; the player lowers it on weak connections.
pub fn default_kbps(h: u32) -> u32 {
    match h {
        0..=360 => 1200,
        361..=480 => 2000,
        481..=720 => 4500,
        721..=1080 => 8000,
        1081..=1440 => 14000,
        _ => 25000,
    }
}

/// RGBA/BGRA (any size) to I420 at (ow, oh), scaling by sampling, in one pass, split across CPU cores.
pub fn to_i420(f: &Frame, ow: u32, oh: u32) -> Vec<u8> {
    let (sw, sh, ow, oh) = (f.w as usize, f.h as usize, ow as usize, oh as usize);
    let (ri, bi) = if f.bgra { (2, 0) } else { (0, 2) };
    let src = &f.data;
    let cw = ow / 2;
    let mut out = vec![0u8; ow * oh * 3 / 2];
    let (y_plane, uv) = out.split_at_mut(ow * oh);
    let (u_plane, v_plane) = uv.split_at_mut(ow * oh / 4);
    let xmap: Vec<usize> = (0..ow).map(|x| (x * sw / ow).min(sw - 1)).collect();
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).clamp(1, 8);
    // Rows per piece, kept even so each piece owns whole chroma rows.
    let rows = (((oh + threads - 1) / threads) + 1) & !1;
    let xmap = &xmap;
    std::thread::scope(|scope| {
        let ys = y_plane.chunks_mut(rows * ow);
        let us = u_plane.chunks_mut(rows / 2 * cw);
        let vs = v_plane.chunks_mut(rows / 2 * cw);
        for (i, ((yc, uc), vc)) in ys.zip(us).zip(vs).enumerate() {
            scope.spawn(move || {
                let y0 = i * rows;
                let n = yc.len() / ow;
                for dy in 0..n {
                    let y = y0 + dy;
                    let sy = (y * sh / oh).min(sh - 1);
                    let row = &src[sy * sw * 4..(sy + 1) * sw * 4];
                    let yrow = &mut yc[dy * ow..(dy + 1) * ow];
                    for x in 0..ow {
                        let i = xmap[x] * 4;
                        let (r, g, b) = (row[i + ri] as i32, row[i + 1] as i32, row[i + bi] as i32);
                        yrow[x] = (((66 * r + 129 * g + 25 * b + 128) >> 8) + 16).clamp(0, 255) as u8;
                    }
                    if dy % 2 == 0 {
                        let base = (dy / 2) * cw;
                        for cx in 0..cw {
                            let i = xmap[cx * 2] * 4;
                            let (r, g, b) = (row[i + ri] as i32, row[i + 1] as i32, row[i + bi] as i32);
                            uc[base + cx] = (((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128).clamp(0, 255) as u8;
                            vc[base + cx] = (((112 * r - 94 * g - 18 * b + 128) >> 8) + 128).clamp(0, 255) as u8;
                        }
                    }
                }
            });
        }
    });
    out
}

pub struct H264 {
    enc: Encoder,
    pub w: u32,
    pub h: u32,
    pub fps: u32,
    pub kbps: u32,
}

impl H264 {
    /// A fast, low-delay encoder: no B-frames, fastest preset, few keyframes (lost pictures are
    /// repaired by asking for a keyframe instead), work split across cores.
    pub fn new(w: u32, h: u32, fps: u32, kbps: u32) -> Result<H264, String> {
        let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).clamp(1, 4) as u16;
        let config = EncoderConfig::new()
            .bitrate(BitRate::from_bps(kbps.clamp(300, 60_000) * 1000))
            .max_frame_rate(FrameRate::from_hz(fps as f32))
            .usage_type(UsageType::CameraVideoRealTime)
            .rate_control_mode(RateControlMode::Bitrate)
            .complexity(Complexity::Low)
            .num_threads(threads)
            .scene_change_detect(false)
            .background_detection(false)
            .adaptive_quantization(false)
            .intra_frame_period(IntraFramePeriod::from_num_frames(fps * 5))
            .skip_frames(true);
        let enc = Encoder::with_api_config(OpenH264API::from_source(), config).map_err(|e| e.to_string())?;
        Ok(H264 { enc, w, h, fps, kbps })
    }

    pub fn keyframe(&mut self) {
        self.enc.force_intra_frame();
    }

    pub fn encode(&mut self, i420: Vec<u8>) -> Result<Vec<u8>, String> {
        let yuv = YUVBuffer::from_vec(i420, self.w as usize, self.h as usize);
        let bs = self.enc.encode(&yuv).map_err(|e| e.to_string())?;
        Ok(bs.to_vec())
    }
}
