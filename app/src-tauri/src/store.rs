//! Settings and quarantine, kept in the app's data folder.
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct ScanSummary {
    pub kind: String,
    pub finished: u64,
    pub files: u64,
    pub threats: u64,
    pub seconds: f64,
    pub cancelled: bool,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct QItem {
    pub id: String,
    pub original: String,
    pub threat: String,
    pub size: u64,
    pub time: u64,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct Settings {
    pub realtime: bool,
    pub safe_dns: bool,
    pub scam_block: bool,
    pub autostart: bool,
    pub last_scan: Option<ScanSummary>,
    pub db_checked: u64,
    pub quarantine: Vec<QItem>,
    pub blocked_downloads: u64,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            realtime: true,
            safe_dns: false,
            scam_block: false,
            autostart: false,
            last_scan: None,
            db_checked: 0,
            quarantine: Vec::new(),
            blocked_downloads: 0,
        }
    }
}

impl Settings {
    pub fn load(dir: &Path) -> Settings {
        fs::read(dir.join("settings.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    pub fn save(&self, dir: &Path) {
        let _ = fs::create_dir_all(dir);
        if let Ok(b) = serde_json::to_vec_pretty(self) {
            let tmp = dir.join("settings.json.tmp");
            if fs::write(&tmp, b).is_ok() {
                let _ = fs::rename(&tmp, dir.join("settings.json"));
            }
        }
    }
}

// Quarantined files are scrambled (every byte XOR 0xA5), so they cannot run or be opened by
// accident, and other security software will not keep re-detecting them.
const KEY: u8 = 0xA5;

fn transform(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut input = fs::File::open(from)?;
    let mut output = fs::File::create(to)?;
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = input.read(&mut buf)?;
        if n == 0 {
            break;
        }
        for b in &mut buf[..n] {
            *b ^= KEY;
        }
        output.write_all(&buf[..n])?;
    }
    output.sync_all()
}

pub fn qdir(dir: &Path) -> PathBuf {
    dir.join("quarantine")
}

pub fn quarantine(dir: &Path, path: &Path, threat: &str) -> Result<QItem, String> {
    let meta = fs::metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let q = qdir(dir);
    fs::create_dir_all(&q).map_err(|e| e.to_string())?;
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let id = format!("{nanos:x}");
    let dest = q.join(format!("{id}.ffq"));
    transform(path, &dest).map_err(|e| format!("Could not move {} to quarantine: {e}", path.display()))?;
    if let Err(e) = fs::remove_file(path) {
        let _ = fs::remove_file(&dest);
        return Err(format!("Could not remove {}: {e}. It may be open in another program.", path.display()));
    }
    Ok(QItem { id, original: path.display().to_string(), threat: threat.to_string(), size: meta.len(), time: now_secs() })
}

pub fn restore(dir: &Path, item: &QItem) -> Result<String, String> {
    let src = qdir(dir).join(format!("{}.ffq", item.id));
    let mut dest = PathBuf::from(&item.original);
    if dest.exists() {
        let stem = dest.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        let ext = dest.extension().map(|s| format!(".{}", s.to_string_lossy())).unwrap_or_default();
        dest.set_file_name(format!("{stem} (restored){ext}"));
    }
    if let Some(p) = dest.parent() {
        fs::create_dir_all(p).map_err(|e| e.to_string())?;
    }
    transform(&src, &dest).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(&src);
    Ok(dest.display().to_string())
}

pub fn delete(dir: &Path, item: &QItem) {
    let _ = fs::remove_file(qdir(dir).join(format!("{}.ffq", item.id)));
}
