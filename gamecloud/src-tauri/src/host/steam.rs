//! Finds Steam and the games installed through it.
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Clone, serde::Serialize)]
pub struct Game {
    pub appid: String,
    pub name: String,
    #[serde(skip)]
    pub install_dir: PathBuf,
    #[serde(skip)]
    pub library: PathBuf,
}

// Steam tools that are not games.
const NOT_GAMES: &[&str] = &["228980", "1070560", "1391110", "1628350", "1493710", "1826330", "2180100", "961940", "1054830", "1113280", "1245040", "1420170", "1580130", "1887720", "2348590", "250820", "1007", "1161040", "1580130"];

fn kv(line: &str) -> Option<(String, String)> {
    let mut parts = line.trim().split('"').filter(|s| !s.trim().is_empty());
    let k = parts.next()?.to_string();
    let v = parts.next()?.replace("\\\\", "\\");
    Some((k, v))
}

pub fn roots() -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = Vec::new();
    let home = dirs::home_dir().unwrap_or_default();
    if cfg!(windows) {
        #[cfg(windows)]
        if let Ok(out) = std::process::Command::new("reg").args(["query", r"HKCU\Software\Valve\Steam", "/v", "SteamPath"]).output() {
            let s = String::from_utf8_lossy(&out.stdout);
            if let Some(line) = s.lines().find(|l| l.contains("SteamPath")) {
                if let Some(p) = line.split("REG_SZ").nth(1) {
                    v.push(PathBuf::from(p.trim().replace('/', "\\")));
                }
            }
        }
        for env in ["ProgramFiles(x86)", "ProgramFiles"] {
            if let Ok(p) = std::env::var(env) {
                v.push(PathBuf::from(p).join("Steam"));
            }
        }
    } else if cfg!(target_os = "macos") {
        v.push(home.join("Library/Application Support/Steam"));
    } else {
        v.push(home.join(".steam/steam"));
        v.push(home.join(".local/share/Steam"));
        v.push(home.join(".var/app/com.valvesoftware.Steam/.local/share/Steam"));
    }
    let mut out: Vec<PathBuf> = Vec::new();
    for p in v {
        if p.join("steamapps").is_dir() {
            let c = fs::canonicalize(&p).unwrap_or(p);
            if !out.contains(&c) {
                out.push(c);
            }
        }
    }
    out
}

fn libraries(root: &Path) -> Vec<PathBuf> {
    let mut libs = vec![root.to_path_buf()];
    if let Ok(t) = fs::read_to_string(root.join("steamapps").join("libraryfolders.vdf")) {
        for line in t.lines() {
            if let Some((k, v)) = kv(line) {
                if k == "path" {
                    let p = PathBuf::from(v);
                    if p.join("steamapps").is_dir() {
                        let c = fs::canonicalize(&p).unwrap_or(p);
                        if !libs.contains(&c) {
                            libs.push(c);
                        }
                    }
                }
            }
        }
    }
    libs
}

pub fn installed() -> Vec<Game> {
    let mut games: Vec<Game> = Vec::new();
    for root in roots() {
        for lib in libraries(&root) {
            let Ok(rd) = fs::read_dir(lib.join("steamapps")) else { continue };
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if !(name.starts_with("appmanifest_") && name.ends_with(".acf")) {
                    continue;
                }
                let Ok(t) = fs::read_to_string(e.path()) else { continue };
                let (mut appid, mut title, mut dir, mut flags) = (String::new(), String::new(), String::new(), 0u32);
                for line in t.lines() {
                    if let Some((k, v)) = kv(line) {
                        match k.as_str() {
                            "appid" if appid.is_empty() => appid = v,
                            "name" if title.is_empty() => title = v,
                            "installdir" if dir.is_empty() => dir = v,
                            "StateFlags" => flags = v.parse().unwrap_or(0),
                            _ => {}
                        }
                    }
                }
                let lower = title.to_lowercase();
                if appid.is_empty() || dir.is_empty() || flags & 4 == 0 || NOT_GAMES.contains(&appid.as_str()) {
                    continue;
                }
                if ["proton", "steam linux runtime", "steamworks common", "redistributable", "dedicated server", "steamvr"].iter().any(|w| lower.contains(w)) {
                    continue;
                }
                let install_dir = lib.join("steamapps").join("common").join(&dir);
                if !install_dir.is_dir() || games.iter().any(|g| g.appid == appid) {
                    continue;
                }
                games.push(Game { appid, name: title, install_dir, library: lib.clone() });
            }
        }
    }
    games.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    games
}

/// A game counts as one of this game's processes when its program or arguments live inside the
/// game's folder (this also catches Proton/Wine on Linux, which run the game's .exe).
pub fn game_pids(sys: &sysinfo::System, game: &Game) -> Vec<u32> {
    let dir = game.install_dir.to_string_lossy().to_lowercase();
    sys.processes()
        .iter()
        .filter(|(_, p)| {
            let exe = p.exe().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
            exe.starts_with(&dir) || p.cmd().iter().any(|a| a.to_string_lossy().to_lowercase().starts_with(&dir))
        })
        .map(|(pid, _)| pid.as_u32())
        .collect()
}
