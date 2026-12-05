//! File scanning. Each file's size is checked first: only files whose size matches a known
//! threat are fingerprinted, which keeps full scans fast. Files are read, never run.
use crate::db::Db;
use md5::Md5;
use rayon::prelude::*;
use serde::Serialize;
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use walkdir::WalkDir;

/// Larger files are skipped, like the default limit of most scanners: malware is almost never
/// this big, and it keeps scans quick.
pub const MAX_FILE: u64 = 256 * 1024 * 1024;

#[derive(Serialize, Clone)]
pub struct Threat {
    pub path: String,
    pub name: String,
    pub size: u64,
}

pub fn check_file(db: &Db, path: &Path) -> Option<Threat> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let size = meta.len();
    if size > MAX_FILE {
        return None;
    }
    let (want_md5, want_sha1, want_sha256) = (db.md5.wants(size), db.sha1.wants(size), db.sha256.wants(size));
    if !want_md5 && !want_sha1 && !want_sha256 {
        return None;
    }
    let mut f = fs::File::open(path).ok()?;
    let (mut m, mut s1, mut s2) = (Md5::new(), Sha1::new(), Sha256::new());
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        if want_md5 {
            m.update(&buf[..n]);
        }
        if want_sha1 {
            s1.update(&buf[..n]);
        }
        if want_sha256 {
            s2.update(&buf[..n]);
        }
    }
    let md5 = want_md5.then(|| m.finalize().to_vec());
    let sha1 = want_sha1.then(|| s1.finalize().to_vec());
    let sha256 = want_sha256.then(|| s2.finalize().to_vec());
    let name = db.lookup(md5.as_deref(), sha1.as_deref(), sha256.as_deref(), size)?;
    Some(Threat { path: path.display().to_string(), name, size })
}

fn startup_folders() -> Vec<PathBuf> {
    let mut v = Vec::new();
    if cfg!(windows) {
        if let Some(d) = dirs::config_dir() {
            v.push(d.join("Microsoft").join("Windows").join("Start Menu").join("Programs").join("Startup"));
        }
        if let Ok(pd) = std::env::var("ProgramData") {
            v.push(PathBuf::from(pd).join("Microsoft").join("Windows").join("Start Menu").join("Programs").join("Startup"));
        }
    } else if cfg!(target_os = "macos") {
        if let Some(h) = dirs::home_dir() {
            v.push(h.join("Library").join("LaunchAgents"));
        }
        v.push(PathBuf::from("/Library/LaunchAgents"));
        v.push(PathBuf::from("/Library/LaunchDaemons"));
    } else if let Some(c) = dirs::config_dir() {
        v.push(c.join("autostart"));
    }
    v
}

/// Folders for each kind of scan, with how deep to look.
pub fn roots(kind: &str, custom: Option<String>) -> Vec<(PathBuf, usize)> {
    let mut r: Vec<(PathBuf, usize)> = Vec::new();
    match kind {
        "custom" => {
            if let Some(c) = custom {
                r.push((PathBuf::from(c), usize::MAX));
            }
        }
        "full" => {
            if let Some(h) = dirs::home_dir() {
                r.push((h, usize::MAX));
            }
            r.push((std::env::temp_dir(), usize::MAX));
            if cfg!(windows) {
                if let Ok(pd) = std::env::var("ProgramData") {
                    r.push((PathBuf::from(pd), usize::MAX));
                }
            }
            for s in startup_folders() {
                r.push((s, 3));
            }
        }
        _ => {
            for d in [dirs::download_dir(), dirs::desktop_dir()].into_iter().flatten() {
                r.push((d, 6));
            }
            if let Some(d) = dirs::document_dir() {
                r.push((d, 3));
            }
            r.push((std::env::temp_dir(), 4));
            if cfg!(windows) {
                if let Some(d) = dirs::data_dir() {
                    r.push((d, 2)); // AppData\Roaming, shallow: where droppers like to hide
                }
            }
            for s in startup_folders() {
                r.push((s, 3));
            }
        }
    }
    r.retain(|(p, _)| p.exists());
    r.dedup_by(|a, b| a.0 == b.0);
    r
}

#[derive(Serialize, Clone)]
pub struct Progress {
    pub files: u64,
    pub threats: u64,
    pub current: String,
    pub seconds: f64,
}

pub struct ScanOutcome {
    pub files: u64,
    pub threats: Vec<Threat>,
    pub seconds: f64,
    pub cancelled: bool,
}

/// Scans the given folders, calling `report` about four times a second.
pub fn run(db: Arc<Db>, roots: Vec<(PathBuf, usize)>, cancel: Arc<AtomicBool>, report: impl Fn(Progress) + Send + Sync) -> ScanOutcome {
    let started = Instant::now();
    let files = Arc::new(AtomicU64::new(0));
    let threats: Arc<Mutex<Vec<Threat>>> = Arc::new(Mutex::new(Vec::new()));
    let current = Arc::new(Mutex::new(String::new()));
    let done = Arc::new(AtomicBool::new(false));

    std::thread::scope(|scope| {
        {
            let (files, threats, current, done) = (files.clone(), threats.clone(), current.clone(), done.clone());
            let report = &report;
            scope.spawn(move || {
                while !done.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(250));
                    report(Progress {
                        files: files.load(Ordering::Relaxed),
                        threats: threats.lock().map(|t| t.len() as u64).unwrap_or(0),
                        current: current.lock().map(|c| c.clone()).unwrap_or_default(),
                        seconds: started.elapsed().as_secs_f64(),
                    });
                }
            });
        }
        for (root, depth) in &roots {
            if cancel.load(Ordering::Relaxed) {
                break;
            }
            WalkDir::new(root)
                .max_depth(*depth)
                .follow_links(false)
                .into_iter()
                .filter_map(|e| e.ok())
                .filter(|e| e.file_type().is_file())
                .par_bridge()
                .for_each(|e| {
                    if cancel.load(Ordering::Relaxed) {
                        return;
                    }
                    let n = files.fetch_add(1, Ordering::Relaxed);
                    if n % 64 == 0 {
                        if let Ok(mut c) = current.lock() {
                            *c = e.path().display().to_string();
                        }
                    }
                    if let Some(t) = check_file(&db, e.path()) {
                        if let Ok(mut v) = threats.lock() {
                            v.push(t);
                        }
                    }
                });
        }
        done.store(true, Ordering::Relaxed);
    });

    let threats = threats.lock().map(|t| t.clone()).unwrap_or_default();
    ScanOutcome { files: files.load(Ordering::Relaxed), threats, seconds: started.elapsed().as_secs_f64(), cancelled: cancel.load(Ordering::Relaxed) }
}

#[cfg(test)]
mod tests {
    //! Run in CI on Windows, macOS and Linux against the real threat database:
    //!   FF_SHIELD_DB=path/to/shield.db.gz FF_CLEAN_DIRS="dir1;dir2" cargo test --release --lib
    use super::*;

    fn db() -> Option<Arc<Db>> {
        let path = std::env::var("FF_SHIELD_DB").ok()?;
        let gz = fs::read(path).expect("read database");
        Some(Arc::new(Db::parse_gz(&gz).expect("parse database")))
    }

    #[test]
    fn finds_the_eicar_test_file() {
        let Some(db) = db() else { return };
        let dir = std::env::temp_dir().join("ff-shield-test");
        fs::create_dir_all(&dir).unwrap();
        let f = dir.join("eicar.com");
        fs::write(&f, ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"].concat()).unwrap();
        let t = check_file(&db, &f).expect("EICAR must be detected");
        assert!(t.name.contains("EICAR"), "{}", t.name);
        fs::write(&f, "an ordinary text file").unwrap();
        assert!(check_file(&db, &f).is_none(), "an ordinary file must not be flagged");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn ordinary_programs_and_scripts_are_not_flagged() {
        let Some(db) = db() else { return };
        let dirs: Vec<(PathBuf, usize)> = std::env::var("FF_CLEAN_DIRS")
            .unwrap_or_default()
            .split(';')
            .filter(|s| !s.is_empty())
            .map(|s| (PathBuf::from(s), 3))
            .filter(|(p, _)| p.exists())
            .collect();
        assert!(!dirs.is_empty(), "set FF_CLEAN_DIRS");
        let out = run(db.clone(), dirs, Arc::new(AtomicBool::new(false)), |_| {});
        eprintln!("checked {} ordinary system files in {:.1}s ({} signatures)", out.files, out.seconds, db.total());
        assert!(out.files > 500, "too few files checked: {}", out.files);
        assert!(out.threats.is_empty(), "false positives: {:?}", out.threats.iter().map(|t| (&t.path, &t.name)).collect::<Vec<_>>());
    }
}
