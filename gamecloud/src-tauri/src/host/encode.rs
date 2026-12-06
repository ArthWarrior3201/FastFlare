//! Video encoding: the graphics card's own H.264 encoder when there is one (NVIDIA, AMD and Intel,
//! integrated GPUs included, and every Mac), else OpenH264 on the CPU. Any failure of the GPU
//! encoder falls back to the CPU one, so streaming always works.
use std::sync::atomic::{AtomicBool, Ordering};

pub trait VideoEncoder: Send {
    /// One picture in I420 (Y, then U, then V; video range) to H.264 Annex B. May return nothing
    /// for a skipped picture.
    fn encode(&mut self, i420: &[u8], keyframe: bool) -> Result<Vec<u8>, String>;
    /// Change the bitrate without restarting, if the encoder can.
    fn set_kbps(&mut self, _kbps: u32) -> bool {
        false
    }
    fn name(&self) -> String;
    fn hardware(&self) -> bool;
}

/// Set once the GPU encoder failed during a session: the CPU encoder is used from then on.
static GPU_FAILED: AtomicBool = AtomicBool::new(false);

pub fn gpu_failed() {
    GPU_FAILED.store(true, Ordering::SeqCst);
}

/// Each session tries the graphics card again.
pub fn reset() {
    GPU_FAILED.store(false, Ordering::SeqCst);
}

fn gpu_allowed() -> bool {
    !GPU_FAILED.load(Ordering::SeqCst) && std::env::var("BLAZE_ENCODER").map(|v| v != "software").unwrap_or(true)
}

/// The best encoder available for this size, frame rate and bitrate.
pub fn open(w: u32, h: u32, fps: u32, kbps: u32) -> Result<Box<dyn VideoEncoder>, String> {
    let debug = std::env::var("BLAZE_DEBUG").is_ok();
    if gpu_allowed() {
        #[cfg(target_os = "macos")]
        let gpu = super::encode_mac::Vt::new(w, h, fps, kbps).map(|e| Box::new(e) as Box<dyn VideoEncoder>);
        #[cfg(windows)]
        let gpu = super::encode_win::Mf::new(w, h, fps, kbps).map(|e| Box::new(e) as Box<dyn VideoEncoder>);
        #[cfg(target_os = "linux")]
        let gpu = super::encode_linux::Ff::new(w, h, fps, kbps).map(|e| Box::new(e) as Box<dyn VideoEncoder>);
        match gpu {
            Ok(e) => return Ok(e),
            Err(err) => {
                // Don't keep probing (it takes time) every time the resolution changes.
                gpu_failed();
                if debug {
                    eprintln!("[blaze] graphics card encoder unavailable ({err}); using the CPU");
                }
            }
        }
    }
    Ok(Box::new(Soft(super::capture::H264::new(w, h, fps, kbps)?)))
}

/// OpenH264 on the CPU.
struct Soft(super::capture::H264);

impl VideoEncoder for Soft {
    fn encode(&mut self, i420: &[u8], keyframe: bool) -> Result<Vec<u8>, String> {
        if keyframe {
            self.0.keyframe();
        }
        self.0.encode(i420.to_vec())
    }
    fn name(&self) -> String {
        "OpenH264 (CPU)".into()
    }
    fn hardware(&self) -> bool {
        false
    }
}

/// I420 to NV12 (the layout graphics card encoders take): same Y plane, U and V interleaved.
pub fn i420_to_nv12(i420: &[u8], w: usize, h: usize, out: &mut Vec<u8>) {
    let (ys, cs) = (w * h, (w / 2) * (h / 2));
    out.clear();
    out.extend_from_slice(&i420[..ys]);
    let (u, v) = (&i420[ys..ys + cs], &i420[ys + cs..ys + 2 * cs]);
    out.reserve(cs * 2);
    for i in 0..cs {
        out.push(u[i]);
        out.push(v[i]);
    }
}

/// Splits an H.264 Annex B stream into NAL units (without start codes).
pub fn nal_units(data: &[u8]) -> Vec<&[u8]> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 3 <= data.len() {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            starts.push(i + 3);
            i += 3;
        } else {
            i += 1;
        }
    }
    let mut out = Vec::new();
    for (k, &s) in starts.iter().enumerate() {
        let mut e = if k + 1 < starts.len() { starts[k + 1] - 3 } else { data.len() };
        while e > s && data[e - 1] == 0 {
            e -= 1; // the zero of a 4-byte start code belongs to the next one
        }
        out.push(&data[s..e]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nv12_layout() {
        // 4x2: Y = 8 bytes, U = 2, V = 2.
        let i420 = [1, 1, 1, 1, 1, 1, 1, 1, 10, 11, 20, 21];
        let mut out = Vec::new();
        i420_to_nv12(&i420, 4, 2, &mut out);
        assert_eq!(out, vec![1, 1, 1, 1, 1, 1, 1, 1, 10, 20, 11, 21]);
    }

    #[test]
    fn splits_nal_units() {
        let s = [0, 0, 0, 1, 0x67, 1, 2, 0, 0, 1, 0x68, 3, 0, 0, 0, 1, 0x65, 9];
        let n = nal_units(&s);
        assert_eq!(n, vec![&[0x67, 1, 2][..], &[0x68, 3][..], &[0x65, 9][..]]);
    }

    /// Encodes a few pictures with whatever encoder this machine picks and checks real H.264
    /// comes out, starting with SPS and PPS and a keyframe.
    #[test]
    fn best_encoder_makes_h264() {
        let (w, h) = (640u32, 360u32);
        let mut enc = match open(w, h, 30, 2000) {
            Ok(e) => e,
            Err(e) => panic!("no encoder at all: {e}"),
        };
        eprintln!("encoder: {}", enc.name());
        let mut got = Vec::new();
        for f in 0..20u32 {
            let mut img = vec![0u8; (w * h * 3 / 2) as usize];
            for (i, p) in img.iter_mut().enumerate().take((w * h) as usize) {
                *p = ((i as u32 % w + f * 8) % 220 + 16) as u8; // moving gradient
            }
            for p in img.iter_mut().skip((w * h) as usize) {
                *p = 128;
            }
            got.extend(enc.encode(&img, f == 0).expect("encode"));
        }
        let types: Vec<u8> = nal_units(&got).iter().filter(|n| !n.is_empty()).map(|n| n[0] & 0x1f).collect();
        eprintln!("{} bytes, NAL types {:?}", got.len(), &types[..types.len().min(12)]);
        assert!(types.contains(&7), "has SPS");
        assert!(types.contains(&8), "has PPS");
        assert!(types.contains(&5), "has a keyframe");
        assert!(types.iter().filter(|t| **t == 1 || **t == 5).count() >= 10, "most pictures came out");
    }
}
