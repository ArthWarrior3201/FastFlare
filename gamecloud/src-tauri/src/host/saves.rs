//! Save protection. Blaze knows where thousands of games keep their saves (from the Ludusavi
//! database). It copies the host's saves whenever the host closes one of their offered games,
//! and again just before a player's session starts. When the session ends, the newest copy is put
//! back and any save files the player created are removed, so the host's progress is exactly as
//! they left it.
use super::steam::Game;
use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const DATA: &str = "https://arthwarrior3201.github.io/FastFlare/blaze/saves.json.gz";
const KEEP: usize = 10;
const MAX_FILES: usize = 20_000;
const MAX_BYTES: u64 = 4 << 30;

#[derive(Deserialize, Clone)]
pub struct Rule {
    p: String,
    #[serde(default)]
    os: Vec<String>,
}

pub type Table = HashMap<String, Vec<Rule>>;

pub fn load(dir: &Path) -> Option<Table> {
    let gz = fs::read(dir.join("saves.json.gz")).ok()?;
    let mut s = String::new();
    GzDecoder::new(&gz[..]).read_to_string(&mut s).ok()?;
    serde_json::from_str(&s).ok()
}

pub fn update(dir: &Path) -> Result<Table, String> {
    let res = ureq::get(DATA).timeout(std::time::Duration::from_secs(60)).call().map_err(|e| e.to_string())?;
    let mut gz = Vec::new();
    res.into_reader().take(64 << 20).read_to_end(&mut gz).map_err(|e| e.to_string())?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    fs::write(dir.join("saves.json.gz"), &gz).map_err(|e| e.to_string())?;
    load(dir).ok_or_else(|| "save data is damaged".into())
}

fn this_os() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "mac"
    } else {
        "linux"
    }
}

/// Folder placeholders for Windows paths, inside a Proton prefix on Linux.
fn win_dirs(game: &Game, proton: bool) -> HashMap<&'static str, PathBuf> {
    let mut m = HashMap::new();
    if proton {
        let users = game.library.join("steamapps/compatdata").join(&game.appid).join("pfx/drive_c/users/steamuser");
        m.insert("<winAppData>", users.join("AppData/Roaming"));
        m.insert("<winLocalAppData>", users.join("AppData/Local"));
        m.insert("<winLocalAppDataLow>", users.join("AppData/LocalLow"));
        m.insert("<winDocuments>", users.join("Documents"));
        m.insert("<winPublic>", users.parent().unwrap_or(&users).join("Public"));
        m.insert("<winProgramData>", users.parent().and_then(|p| p.parent()).map(|p| p.join("ProgramData")).unwrap_or_default());
    } else {
        let home = dirs::home_dir().unwrap_or_default();
        m.insert("<winAppData>", dirs::config_dir().unwrap_or_default());
        m.insert("<winLocalAppData>", dirs::data_local_dir().unwrap_or_default());
        m.insert("<winLocalAppDataLow>", home.join("AppData").join("LocalLow"));
        m.insert("<winDocuments>", dirs::document_dir().unwrap_or_default());
        m.insert("<winPublic>", PathBuf::from(std::env::var("PUBLIC").unwrap_or_else(|_| "C:\\Users\\Public".into())));
        m.insert("<winProgramData>", PathBuf::from(std::env::var("ProgramData").unwrap_or_else(|_| "C:\\ProgramData".into())));
    }
    m
}

/// The glob patterns for a game's save files on this computer.
pub fn patterns(table: &Table, game: &Game) -> Vec<String> {
    let Some(rules) = table.get(&game.appid) else { return Vec::new() };
    let os = this_os();
    let home = dirs::home_dir().unwrap_or_default();
    let user = std::env::var("USERNAME").or_else(|_| std::env::var("USER")).unwrap_or_default();
    let installdir = game.install_dir.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let mut out = Vec::new();
    for r in rules {
        let mut variants: Vec<bool> = Vec::new(); // false = native, true = Proton prefix
        if r.os.is_empty() || r.os.iter().any(|o| o == os) {
            variants.push(false);
        }
        if os == "linux" && (r.os.is_empty() || r.os.iter().any(|o| o == "windows")) && r.p.contains("<win") {
            variants.push(true);
        }
        for proton in variants {
            let mut p = r.p.clone();
            let base = game.install_dir.to_string_lossy().into_owned();
            p = p.replace("<base>", &base).replace("<root>", &game.library.to_string_lossy()).replace("<game>", &installdir);
            p = p.replace("<home>", &home.to_string_lossy()).replace("<storeUserId>", "*").replace("<osUserName>", &user);
            for (k, v) in win_dirs(game, proton) {
                p = p.replace(k, &v.to_string_lossy());
            }
            p = p.replace("<xdgData>", &dirs::data_dir().unwrap_or_default().to_string_lossy());
            p = p.replace("<xdgConfig>", &dirs::config_dir().unwrap_or_default().to_string_lossy());
            if p.contains('<') {
                continue; // a placeholder we do not handle (for example the registry)
            }
            if !out.contains(&p) {
                out.push(p);
            }
        }
    }
    out
}

/// Every existing save file for the game, following its patterns (folders are walked).
fn files(patterns: &[String]) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut seen = HashSet::new();
    for pat in patterns {
        let Ok(paths) = glob::glob(pat) else { continue };
        for p in paths.flatten() {
            let list: Vec<PathBuf> = if p.is_dir() {
                walkdir::WalkDir::new(&p).follow_links(false).into_iter().flatten().filter(|e| e.file_type().is_file()).map(|e| e.into_path()).collect()
            } else if p.is_file() {
                vec![p]
            } else {
                vec![]
            };
            for f in list {
                if seen.insert(f.clone()) {
                    out.push(f);
                }
                if out.len() >= MAX_FILES {
                    return out;
                }
            }
        }
    }
    out
}

#[derive(Serialize, Deserialize)]
struct Entry {
    orig: String,
    stored: String,
}

#[derive(Serialize, Deserialize)]
struct Index {
    appid: String,
    time: u64,
    label: String,
    patterns: Vec<String>,
    files: Vec<Entry>,
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn game_dir(dir: &Path, appid: &str) -> PathBuf {
    dir.join("saves").join(appid)
}

/// Copies the game's current saves. Returns how many files were copied.
pub fn snapshot(dir: &Path, table: &Table, game: &Game, label: &str) -> Result<usize, String> {
    let pats = patterns(table, game);
    if pats.is_empty() {
        return Ok(0);
    }
    let list = files(&pats);
    let total: u64 = list.iter().filter_map(|f| fs::metadata(f).ok()).map(|m| m.len()).sum();
    if total > MAX_BYTES {
        return Err("This game's save folder is too large to copy.".into());
    }
    let snap = game_dir(dir, &game.appid).join(format!("{}-{label}", now()));
    fs::create_dir_all(&snap).map_err(|e| e.to_string())?;
    let mut idx = Index { appid: game.appid.clone(), time: now(), label: label.into(), patterns: pats, files: Vec::new() };
    for (i, f) in list.iter().enumerate() {
        let stored = format!("{i}.bin");
        if fs::copy(f, snap.join(&stored)).is_ok() {
            idx.files.push(Entry { orig: f.to_string_lossy().into_owned(), stored });
        }
    }
    fs::write(snap.join("index.json"), serde_json::to_vec(&idx).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    // Keep the newest copies only.
    let mut all = list_snapshots(dir, &game.appid);
    while all.len() > KEEP {
        let old = all.remove(0);
        let _ = fs::remove_dir_all(old);
    }
    Ok(idx.files.len())
}

fn list_snapshots(dir: &Path, appid: &str) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = fs::read_dir(game_dir(dir, appid)).map(|rd| rd.flatten().map(|e| e.path()).filter(|p| p.join("index.json").is_file()).collect()).unwrap_or_default();
    v.sort();
    v
}

pub fn last_backup(dir: &Path, appid: &str) -> Option<u64> {
    let last = list_snapshots(dir, appid).pop()?;
    let idx: Index = serde_json::from_slice(&fs::read(last.join("index.json")).ok()?).ok()?;
    Some(idx.time)
}

/// Puts the newest copy back: files the player created are removed, files they changed or
/// deleted are restored. Returns (restored, removed).
pub fn restore_latest(dir: &Path, appid: &str) -> Result<(usize, usize), String> {
    let Some(snap) = list_snapshots(dir, appid).pop() else { return Ok((0, 0)) };
    let idx: Index = serde_json::from_slice(&fs::read(snap.join("index.json")).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let keep: HashSet<PathBuf> = idx.files.iter().map(|e| PathBuf::from(&e.orig)).collect();
    let mut removed = 0;
    for f in files(&idx.patterns) {
        if !keep.contains(&f) && fs::remove_file(&f).is_ok() {
            removed += 1;
        }
    }
    let mut restored = 0;
    for e in &idx.files {
        let to = PathBuf::from(&e.orig);
        if let Some(p) = to.parent() {
            let _ = fs::create_dir_all(p);
        }
        if fs::copy(snap.join(&e.stored), &to).is_ok() {
            restored += 1;
        }
    }
    Ok((restored, removed))
}
