//! Captures only the game's window and encodes it as H.264.
//! Windows and macOS use xcap; Linux talks to X11 directly (no PipeWire needed).
use openh264::encoder::{BitRate, Encoder, EncoderConfig, FrameRate, IntraFramePeriod, UsageType};
use openh264::formats::YUVBuffer;
use openh264::OpenH264API;

pub const MAX_W: u32 = 1280;
pub const MAX_H: u32 = 720;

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

#[cfg(not(target_os = "linux"))]
mod imp {
    use super::{Frame, Rect};
    use xcap::Window;

    pub struct Win(Window);

    pub fn find_window(pids: &[u32]) -> Option<Win> {
        let all = Window::all().ok()?;
        all.into_iter()
            .filter(|w| w.pid().map(|p| pids.contains(&p)).unwrap_or(false))
            .filter(|w| !w.is_minimized().unwrap_or(true))
            .filter(|w| w.width().unwrap_or(0) >= 320 && w.height().unwrap_or(0) >= 200)
            .max_by_key(|w| w.width().unwrap_or(0) as u64 * w.height().unwrap_or(0) as u64)
            .map(Win)
    }

    fn simple(s: &str) -> String {
        s.chars().filter(|c| c.is_alphanumeric()).collect::<String>().to_lowercase()
    }

    /// Fallback when no window belongs to the game's processes: a window whose app is named like the game.
    pub fn find_window_named(game: &str) -> Option<Win> {
        let want = simple(game);
        if want.len() < 3 {
            return None;
        }
        Window::all()
            .ok()?
            .into_iter()
            .filter(|w| {
                let app = simple(&w.app_name().unwrap_or_default());
                !app.is_empty() && (app == want || app.starts_with(&want) || want.starts_with(&app))
            })
            .filter(|w| w.width().unwrap_or(0) >= 320 && w.height().unwrap_or(0) >= 200)
            .max_by_key(|w| w.width().unwrap_or(0) as u64 * w.height().unwrap_or(0) as u64)
            .map(Win)
    }

    /// For troubleshooting: the windows this app can see.
    pub fn describe_windows() -> Vec<String> {
        match Window::all() {
            Ok(all) => all
                .iter()
                .map(|w| format!("pid {:?} app {:?} title {:?} {}x{} minimized {:?}", w.pid().ok(), w.app_name().unwrap_or_default(), w.title().unwrap_or_default(), w.width().unwrap_or(0), w.height().unwrap_or(0), w.is_minimized().ok()))
                .collect(),
            Err(e) => vec![format!("window list error: {e}")],
        }
    }

    impl Win {
        pub fn rect(&self) -> Option<Rect> {
            Some(Rect { x: self.0.x().ok()?, y: self.0.y().ok()?, w: self.0.width().ok()?, h: self.0.height().ok()? })
        }
        pub fn focused(&self) -> bool {
            self.0.is_focused().unwrap_or(false)
        }
        pub fn grab(&self) -> Option<Frame> {
            let img = self.0.capture_image().ok()?;
            let (w, h) = (img.width(), img.height());
            Some(Frame { data: img.into_raw(), w, h, bgra: false })
        }
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use super::{Frame, Rect};
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{AtomEnum, ConnectionExt, ImageFormat, Window};
    use x11rb::rust_connection::RustConnection;

    pub struct Win {
        conn: RustConnection,
        root: Window,
        win: Window,
        active: u32,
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

    fn rect_of(c: &RustConnection, root: Window, w: Window) -> Option<Rect> {
        let g = c.get_geometry(w).ok()?.reply().ok()?;
        let t = c.translate_coordinates(w, root, 0, 0).ok()?.reply().ok()?;
        Some(Rect { x: t.dst_x as i32, y: t.dst_y as i32, w: g.width as u32, h: g.height as u32 })
    }

    pub fn find_window_named(_game: &str) -> Option<Win> {
        None
    }

    pub fn describe_windows() -> Vec<String> {
        Vec::new()
    }

    pub fn find_window(pids: &[u32]) -> Option<Win> {
        let (conn, screen) = x11rb::connect(None).ok()?;
        let root = conn.setup().roots[screen].root;
        let pid_atom = atom(&conn, b"_NET_WM_PID")?;
        let list_atom = atom(&conn, b"_NET_CLIENT_LIST")?;
        let active = atom(&conn, b"_NET_ACTIVE_WINDOW")?;
        let mut wins = prop32(&conn, root, list_atom, AtomEnum::WINDOW);
        if wins.is_empty() {
            wins = conn.query_tree(root).ok()?.reply().ok()?.children;
        }
        let best = wins
            .into_iter()
            .filter(|w| prop32(&conn, *w, pid_atom, AtomEnum::CARDINAL).first().map(|p| pids.contains(p)).unwrap_or(false))
            .filter_map(|w| rect_of(&conn, root, w).map(|r| (w, r)))
            .filter(|(_, r)| r.w >= 320 && r.h >= 200)
            .max_by_key(|(_, r)| r.w as u64 * r.h as u64)?;
        Some(Win { conn, root, win: best.0, active })
    }

    impl Win {
        pub fn rect(&self) -> Option<Rect> {
            rect_of(&self.conn, self.root, self.win)
        }
        pub fn focused(&self) -> bool {
            prop32(&self.conn, self.root, self.active, AtomEnum::WINDOW).first() == Some(&self.win)
        }
        pub fn grab(&self) -> Option<Frame> {
            let g = self.conn.get_geometry(self.win).ok()?.reply().ok()?;
            let img = self.conn.get_image(ImageFormat::Z_PIXMAP, self.win, 0, 0, g.width, g.height, !0).ok()?.reply().ok()?;
            let (w, h) = (g.width as u32, g.height as u32);
            if img.data.len() < (w * h * 4) as usize {
                return None;
            }
            Some(Frame { data: img.data, w, h, bgra: true })
        }
    }
}

pub use imp::{describe_windows, find_window, find_window_named, Win};

/// Output size: the window scaled down to fit 1280x720, both sides even (H.264 needs that).
pub fn out_size(w: u32, h: u32) -> (u32, u32) {
    let s = (MAX_W as f64 / w as f64).min(MAX_H as f64 / h as f64).min(1.0);
    let ow = ((w as f64 * s) as u32).max(2) & !1;
    let oh = ((h as f64 * s) as u32).max(2) & !1;
    (ow, oh)
}

/// RGBA/BGRA (any size) to I420 at (ow, oh), scaling by sampling, in one pass.
pub fn to_i420(f: &Frame, ow: u32, oh: u32) -> Vec<u8> {
    let (sw, sh, ow, oh) = (f.w as usize, f.h as usize, ow as usize, oh as usize);
    let (ri, bi) = if f.bgra { (2, 0) } else { (0, 2) };
    let src = &f.data;
    let mut out = vec![0u8; ow * oh * 3 / 2];
    let (y_plane, uv) = out.split_at_mut(ow * oh);
    let (u_plane, v_plane) = uv.split_at_mut(ow * oh / 4);
    let xmap: Vec<usize> = (0..ow).map(|x| (x * sw / ow).min(sw - 1)).collect();
    for y in 0..oh {
        let sy = (y * sh / oh).min(sh - 1);
        let row = &src[sy * sw * 4..(sy + 1) * sw * 4];
        let yrow = &mut y_plane[y * ow..(y + 1) * ow];
        for x in 0..ow {
            let i = xmap[x] * 4;
            let (r, g, b) = (row[i + ri] as i32, row[i + 1] as i32, row[i + bi] as i32);
            yrow[x] = (((66 * r + 129 * g + 25 * b + 128) >> 8) + 16).clamp(0, 255) as u8;
        }
        if y % 2 == 0 {
            let cw = ow / 2;
            for cx in 0..cw {
                let i = xmap[cx * 2] * 4;
                let (r, g, b) = (row[i + ri] as i32, row[i + 1] as i32, row[i + bi] as i32);
                u_plane[(y / 2) * cw + cx] = (((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128).clamp(0, 255) as u8;
                v_plane[(y / 2) * cw + cx] = (((112 * r - 94 * g - 18 * b + 128) >> 8) + 128).clamp(0, 255) as u8;
            }
        }
    }
    out
}

pub struct H264 {
    enc: Encoder,
    pub w: u32,
    pub h: u32,
}

impl H264 {
    pub fn new(w: u32, h: u32, fps: f32) -> Result<H264, String> {
        let bps = ((w * h) as f32 * fps * 0.18) as u32; // about 5 Mbps at 720p30
        let config = EncoderConfig::new()
            .bitrate(BitRate::from_bps(bps.clamp(1_500_000, 8_000_000)))
            .max_frame_rate(FrameRate::from_hz(fps))
            .usage_type(UsageType::CameraVideoRealTime)
            .intra_frame_period(IntraFramePeriod::from_num_frames((fps * 2.0) as u32))
            .skip_frames(true);
        let enc = Encoder::with_api_config(OpenH264API::from_source(), config).map_err(|e| e.to_string())?;
        Ok(H264 { enc, w, h })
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
