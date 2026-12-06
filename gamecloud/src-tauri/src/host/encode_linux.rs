//! H.264 on the graphics card on Linux, through the system's ffmpeg: NVENC (NVIDIA), VA-API (Intel
//! and AMD, integrated GPUs included) or Quick Sync. Pictures go in through a pipe; ffmpeg marks
//! the start of each picture (an access unit delimiter), which is how the output is split up again.
use super::encode::VideoEncoder;
use std::io::{Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::Duration;

pub struct Ff {
    child: Child,
    stdin: ChildStdin,
    rx: Receiver<Vec<u8>>,
    name: String,
}

/// Encoder settings for each kind of graphics card, most common first.
fn variants(kbps: u32, gop: u32) -> Vec<(&'static str, Vec<String>)> {
    let b = format!("{kbps}k");
    let g = gop.to_string();
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let mut v = vec![("NVIDIA NVENC", s(&["-c:v", "h264_nvenc", "-preset", "p1", "-tune", "ull", "-zerolatency", "1", "-delay", "0", "-rc", "cbr", "-b:v", &b, "-g", &g, "-bf", "0", "-profile:v", "baseline"]))];
    let dri = std::fs::read_dir("/dev/dri").map(|d| d.flatten().map(|e| e.path()).filter(|p| p.to_string_lossy().contains("renderD")).collect::<Vec<_>>()).unwrap_or_default();
    for dev in dri {
        let dev = dev.to_string_lossy().into_owned();
        v.push(("VA-API", s(&["-vaapi_device", &dev, "-vf", "format=nv12,hwupload", "-c:v", "h264_vaapi", "-rc_mode", "CBR", "-b:v", &b, "-maxrate", &b, "-g", &g, "-bf", "0", "-async_depth", "1"])));
    }
    v.push(("Intel Quick Sync", s(&["-c:v", "h264_qsv", "-preset", "veryfast", "-async_depth", "1", "-look_ahead", "0", "-b:v", &b, "-g", &g, "-bf", "0"])));
    v
}

/// Splits ffmpeg's output into pictures at each access unit delimiter (NAL type 9).
fn splitter(mut from: impl Read + Send + 'static, to: std::sync::mpsc::Sender<Vec<u8>>) {
    std::thread::spawn(move || {
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = vec![0u8; 1 << 16];
        loop {
            let n = match from.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            buf.extend_from_slice(&chunk[..n]);
            // Each complete picture ends where the next delimiter starts.
            loop {
                let aud: Vec<usize> = find_auds(&buf);
                if aud.len() < 2 {
                    break;
                }
                let pic: Vec<u8> = buf.drain(..aud[1]).collect();
                if to.send(pic).is_err() {
                    return;
                }
            }
        }
        if !buf.is_empty() {
            let _ = to.send(buf);
        }
    });
}

/// Offsets of access unit delimiters (00 00 01 09 or 00 00 00 01 09).
fn find_auds(b: &[u8]) -> Vec<usize> {
    let mut v = Vec::new();
    let mut i = 0;
    while i + 4 <= b.len() {
        if b[i] == 0 && b[i + 1] == 0 && b[i + 2] == 1 && b[i + 3] & 0x1f == 9 {
            v.push(if i > 0 && b[i - 1] == 0 { i - 1 } else { i });
            i += 4;
        } else {
            i += 1;
        }
    }
    v
}

impl Ff {
    pub fn new(w: u32, h: u32, fps: u32, kbps: u32) -> Result<Ff, String> {
        if Command::new("ffmpeg").arg("-version").stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| !s.success()).unwrap_or(true) {
            return Err("ffmpeg is not installed".into());
        }
        let mut tried = Vec::new();
        for (name, args) in variants(kbps, fps * 5) {
            match Ff::start(name, &args, w, h, fps) {
                Ok(e) => return Ok(e),
                Err(e) => tried.push(format!("{name}: {e}")),
            }
        }
        Err(tried.join("; "))
    }

    fn start(name: &str, args: &[String], w: u32, h: u32, fps: u32) -> Result<Ff, String> {
        let mut cmd = Command::new("ffmpeg");
        cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-fflags", "nobuffer", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", &format!("{w}x{h}"), "-r", &fps.to_string(), "-i", "pipe:0"])
            .args(args)
            .args(["-bsf:v", "h264_metadata=aud=insert", "-flush_packets", "1", "-f", "h264", "pipe:1"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        let stdin = child.stdin.take().ok_or("no stdin")?;
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let (tx, rx) = std::sync::mpsc::channel();
        splitter(stdout, tx);
        let mut enc = Ff { child, stdin, rx, name: format!("{name} (ffmpeg)") };
        // Prove it works: test pictures must come back as H.264 within a second or two.
        let grey = vec![128u8; (w * h * 3 / 2) as usize];
        let mut got = 0;
        for _ in 0..8 {
            got += enc.encode(&grey, false)?.len();
        }
        let end = std::time::Instant::now() + Duration::from_secs(3);
        while got == 0 && std::time::Instant::now() < end {
            got += enc.rx.recv_timeout(Duration::from_millis(100)).map(|v| v.len()).unwrap_or(0);
        }
        if got == 0 {
            return Err("no output".into());
        }
        while enc.rx.try_recv().is_ok() {}
        Ok(enc)
    }
}

impl VideoEncoder for Ff {
    fn encode(&mut self, i420: &[u8], _keyframe: bool) -> Result<Vec<u8>, String> {
        // (ffmpeg can't be asked for a keyframe mid-stream; one comes every 5 seconds, and the
        // browser recovers from a lost picture at the next one.)
        self.stdin.write_all(i420).map_err(|e| format!("ffmpeg stopped: {e}"))?;
        let _ = self.stdin.flush();
        let mut out = Vec::new();
        // The finished picture is the one before the newest delimiter, so take what's ready
        // (waiting briefly for the first).
        match self.rx.recv_timeout(Duration::from_millis(30)) {
            Ok(p) => out.extend(p),
            Err(RecvTimeoutError::Disconnected) => return Err("ffmpeg stopped".into()),
            Err(RecvTimeoutError::Timeout) => {}
        }
        while let Ok(p) = self.rx.try_recv() {
            out.extend(p);
        }
        Ok(out)
    }

    fn name(&self) -> String {
        self.name.clone()
    }

    fn hardware(&self) -> bool {
        true
    }
}

impl Drop for Ff {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_picture_boundaries() {
        let s = [0, 0, 0, 1, 9, 0xf0, 0, 0, 1, 0x65, 1, 0, 0, 0, 1, 9, 0xf0, 0, 0, 1, 0x41];
        assert_eq!(find_auds(&s), vec![0, 11]);
    }
}
