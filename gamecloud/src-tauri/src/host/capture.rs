//! Captures only the game's window and encodes it as H.264.
use openh264::encoder::{BitRate, Encoder, EncoderConfig, FrameRate, IntraFramePeriod, UsageType};
use openh264::formats::YUVBuffer;
use openh264::OpenH264API;
use xcap::Window;

pub const MAX_W: u32 = 1280;
pub const MAX_H: u32 = 720;

#[derive(Clone, Copy, Debug, Default)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

pub fn rect(w: &Window) -> Option<Rect> {
    Some(Rect { x: w.x().ok()?, y: w.y().ok()?, w: w.width().ok()?, h: w.height().ok()? })
}

/// The game's largest visible window, among windows owned by the game's processes.
pub fn find_window(pids: &[u32]) -> Option<Window> {
    let all = Window::all().ok()?;
    all.into_iter()
        .filter(|w| w.pid().map(|p| pids.contains(&p)).unwrap_or(false))
        .filter(|w| !w.is_minimized().unwrap_or(true))
        .filter(|w| w.width().unwrap_or(0) >= 320 && w.height().unwrap_or(0) >= 200)
        .max_by_key(|w| w.width().unwrap_or(0) as u64 * w.height().unwrap_or(0) as u64)
}

pub fn is_focused(w: &Window) -> bool {
    w.is_focused().unwrap_or(false)
}

/// Output size: the window scaled down to fit 1280x720, both sides even (H.264 needs that).
pub fn out_size(w: u32, h: u32) -> (u32, u32) {
    let s = (MAX_W as f64 / w as f64).min(MAX_H as f64 / h as f64).min(1.0);
    let ow = ((w as f64 * s) as u32).max(2) & !1;
    let oh = ((h as f64 * s) as u32).max(2) & !1;
    (ow, oh)
}

/// RGBA (any size) to I420 at (ow, oh), scaling with simple 2x2 sampling in one pass.
pub fn rgba_to_i420(src: &[u8], sw: u32, sh: u32, ow: u32, oh: u32) -> Vec<u8> {
    let (sw, sh, ow, oh) = (sw as usize, sh as usize, ow as usize, oh as usize);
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
            let (r, g, b) = (row[i] as i32, row[i + 1] as i32, row[i + 2] as i32);
            yrow[x] = (((66 * r + 129 * g + 25 * b + 128) >> 8) + 16).clamp(0, 255) as u8;
        }
        if y % 2 == 0 {
            let cw = ow / 2;
            for cx in 0..cw {
                let i = xmap[cx * 2] * 4;
                let (r, g, b) = (row[i] as i32, row[i + 1] as i32, row[i + 2] as i32);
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
