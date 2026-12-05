//! Game sound: records what the host PC is playing and encodes it as Opus for the player.
//!
//! - Windows: WASAPI loopback of the default output device (through cpal).
//! - macOS 14.6+: Core Audio tap of the default output device (through cpal).
//! - Linux: the default output's monitor through PulseAudio / PipeWire (`parec`, else `pw-record`).
//!
//! Everything the host PC plays is sent, so hosts should mute other apps while hosting.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::Duration;

pub const RATE: u32 = 48_000;
/// 20 ms of stereo at 48 kHz.
const FRAME: usize = 960;

/// Raw sound from the system: interleaved samples with their rate and channel count.
struct Chunk {
    data: Vec<f32>,
    rate: u32,
    channels: usize,
}

/// Starts recording. Opus packets (20 ms each) go to `out`. Recording stops when `stop` is set.
/// Returns false when this PC has no way to record its sound (the stream then has video only).
pub fn start(out: tokio::sync::mpsc::Sender<Vec<u8>>, stop: Arc<AtomicBool>) -> bool {
    let (tx, rx) = std::sync::mpsc::channel::<Chunk>();
    if !source::start(tx, stop.clone()) {
        return false;
    }
    std::thread::spawn(move || encode_loop(rx, out, stop));
    true
}

fn encode_loop(rx: Receiver<Chunk>, out: tokio::sync::mpsc::Sender<Vec<u8>>, stop: Arc<AtomicBool>) {
    let debug = std::env::var("BLAZE_DEBUG").is_ok();
    let mut enc = match opus::Encoder::new(RATE, opus::Channels::Stereo, opus::Application::Audio) {
        Ok(e) => e,
        Err(e) => {
            if debug {
                eprintln!("[blaze] audio: no Opus encoder: {e}");
            }
            return;
        }
    };
    let _ = enc.set_bitrate(opus::Bitrate::Bits(128_000));
    let mut rs = Resampler::default();
    let mut pcm: Vec<f32> = Vec::with_capacity(FRAME * 8);
    let mut packet = vec![0u8; 4000];
    let mut sent = 0u64;
    while !stop.load(Ordering::SeqCst) {
        let chunk = match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(c) => c,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => break,
        };
        rs.push(&chunk, &mut pcm);
        // Never fall behind: keep at most 200 ms waiting.
        let max = FRAME * 2 * 10;
        if pcm.len() > max {
            let cut = (pcm.len() - max) / (FRAME * 2) * (FRAME * 2);
            pcm.drain(..cut);
        }
        while pcm.len() >= FRAME * 2 {
            if let Ok(n) = enc.encode_float(&pcm[..FRAME * 2], &mut packet) {
                if n > 0 && out.try_send(packet[..n].to_vec()).is_ok() {
                    sent += 1;
                    if debug && sent % 250 == 1 {
                        eprintln!("[blaze] audio: sent {sent} packets");
                    }
                }
            }
            pcm.drain(..FRAME * 2);
        }
    }
}

/// Converts any rate and channel count to 48 kHz stereo (linear interpolation; plenty for game audio).
#[derive(Default)]
struct Resampler {
    pending: Vec<[f32; 2]>,
    pos: f64,
}

impl Resampler {
    fn push(&mut self, c: &Chunk, out: &mut Vec<f32>) {
        if c.channels == 0 || c.rate == 0 {
            return;
        }
        for f in c.data.chunks_exact(c.channels) {
            let (l, r) = if c.channels == 1 { (f[0], f[0]) } else { (f[0], f[1]) };
            self.pending.push([l, r]);
        }
        if c.rate == RATE {
            for [l, r] in self.pending.drain(..) {
                out.push(l);
                out.push(r);
            }
            self.pos = 0.0;
            return;
        }
        let step = c.rate as f64 / RATE as f64;
        while self.pos + 1.0 < self.pending.len() as f64 {
            let i = self.pos as usize;
            let t = (self.pos - i as f64) as f32;
            let (a, b) = (self.pending[i], self.pending[i + 1]);
            out.push(a[0] + (b[0] - a[0]) * t);
            out.push(a[1] + (b[1] - a[1]) * t);
            self.pos += step;
        }
        let used = (self.pos as usize).min(self.pending.len());
        self.pending.drain(..used);
        self.pos -= used as f64;
    }
}

#[cfg(any(windows, target_os = "macos"))]
mod source {
    use super::Chunk;
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::Sender;
    use std::sync::Arc;
    use std::time::Duration;

    pub fn start(tx: Sender<Chunk>, stop: Arc<AtomicBool>) -> bool {
        let (ok_tx, ok_rx) = std::sync::mpsc::channel();
        // The stream must stay on the thread that made it.
        std::thread::spawn(move || {
            let debug = std::env::var("BLAZE_DEBUG").is_ok();
            let stream = match open(tx) {
                Ok(s) => s,
                Err(e) => {
                    if debug {
                        eprintln!("[blaze] audio: cannot record this PC's sound: {e}");
                    }
                    let _ = ok_tx.send(false);
                    return;
                }
            };
            let _ = ok_tx.send(true);
            while !stop.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(200));
            }
            drop(stream);
        });
        ok_rx.recv_timeout(Duration::from_secs(10)).unwrap_or(false)
    }

    fn on_error<E: std::fmt::Display>(e: E) {
        eprintln!("[blaze] audio stream error: {e}");
    }

    fn open(tx: Sender<Chunk>) -> Result<cpal::Stream, String> {
        let host = cpal::default_host();
        // Recording from the output device is loopback: what the PC is playing.
        let dev = host.default_output_device().ok_or("no sound output device")?;
        let sup = dev.default_output_config().map_err(|e| e.to_string())?;
        let config: cpal::StreamConfig = sup.config();
        let rate: u32 = config.sample_rate;
        let channels = config.channels as usize;
        let stream = match sup.sample_format() {
            cpal::SampleFormat::F32 => dev.build_input_stream(
                config.clone(),
                move |d: &[f32], _: &cpal::InputCallbackInfo| {
                    let _ = tx.send(Chunk { data: d.to_vec(), rate, channels });
                },
                on_error,
                None,
            ),
            cpal::SampleFormat::I16 => dev.build_input_stream(
                config.clone(),
                move |d: &[i16], _: &cpal::InputCallbackInfo| {
                    let _ = tx.send(Chunk { data: d.iter().map(|&s| s as f32 / 32768.0).collect(), rate, channels });
                },
                on_error,
                None,
            ),
            cpal::SampleFormat::I32 => dev.build_input_stream(
                config.clone(),
                move |d: &[i32], _: &cpal::InputCallbackInfo| {
                    let _ = tx.send(Chunk { data: d.iter().map(|&s| s as f32 / 2147483648.0).collect(), rate, channels });
                },
                on_error,
                None,
            ),
            other => return Err(format!("unsupported sample format {other:?}")),
        }
        .map_err(|e| e.to_string())?;
        stream.play().map_err(|e| e.to_string())?;
        Ok(stream)
    }
}

#[cfg(target_os = "linux")]
mod source {
    use super::{Chunk, RATE};
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::Sender;
    use std::sync::Arc;

    pub fn start(tx: Sender<Chunk>, stop: Arc<AtomicBool>) -> bool {
        let debug = std::env::var("BLAZE_DEBUG").is_ok();
        let rate = RATE.to_string();
        let tries: [Vec<&str>; 2] = [
            vec!["parec", "--device=@DEFAULT_MONITOR@", "--format=float32le", "--rate", &rate, "--channels=2", "--latency-msec=20"],
            vec!["pw-record", "--format=f32", "--rate", &rate, "--channels=2", "-P", "{ stream.capture.sink=true }", "-"],
        ];
        for cmd in tries {
            let child = Command::new(cmd[0]).args(&cmd[1..]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn();
            let Ok(mut child) = child else { continue };
            // Give it a moment: it exits at once when there is no sound server.
            std::thread::sleep(std::time::Duration::from_millis(300));
            if let Ok(Some(_)) = child.try_wait() {
                continue;
            }
            if debug {
                eprintln!("[blaze] audio: recording with {}", cmd[0]);
            }
            let mut out = child.stdout.take().unwrap();
            let tx = tx.clone();
            let stop = stop.clone();
            std::thread::spawn(move || {
                let mut buf = vec![0u8; 3840]; // 10 ms of stereo float
                let mut carry: Vec<u8> = Vec::new();
                while !stop.load(Ordering::SeqCst) {
                    let n = match out.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    carry.extend_from_slice(&buf[..n]);
                    let whole = carry.len() / 4 * 4;
                    let data = carry[..whole].chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
                    carry.drain(..whole);
                    if tx.send(Chunk { data, rate: RATE, channels: 2 }).is_err() {
                        break;
                    }
                }
                let _ = child.kill();
                let _ = child.wait();
            });
            return true;
        }
        if debug {
            eprintln!("[blaze] audio: no PulseAudio/PipeWire recorder found (install pulseaudio-utils or pipewire-bin)");
        }
        false
    }
}
