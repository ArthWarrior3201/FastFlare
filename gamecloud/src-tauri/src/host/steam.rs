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
    /// How to start it: a launcher link (steam://, com.epicgames.launcher://) or an Xbox app id.
    #[serde(skip)]
    pub launch: String,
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
        if let Ok(out) = {
            use std::os::windows::process::CommandExt;
            std::process::Command::new("reg").args(["query", r"HKCU\Software\Valve\Steam", "/v", "SteamPath"]).creation_flags(0x0800_0000).output()
        } {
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
                let launch = format!("steam://rungameid/{appid}");
                games.push(Game { appid, name: title, install_dir, library: lib.clone(), launch });
            }
        }
    }
    games.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    games
}

/// A path in one comparable form on every OS: no Windows "\\?\" prefix, forward slashes,
/// lower case, no trailing slash. Windows' canonical paths start with "\\?\" while running
/// programs report plain "C:\...", so without this the two never match.
pub fn norm_path(p: &str) -> String {
    let mut s = p.trim().to_string();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        s = format!(r"\\{rest}");
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        s = rest.to_string();
    }
    let mut s = s.replace('\\', "/").to_lowercase();
    while s.len() > 1 && s.ends_with('/') {
        s.pop();
    }
    s
}

/// The game's folder in every spelling a process might report (as found, and with links resolved).
fn game_dirs(game: &Game) -> Vec<String> {
    let mut v = vec![norm_path(&game.install_dir.to_string_lossy())];
    if let Ok(c) = std::fs::canonicalize(&game.install_dir) {
        let c = norm_path(&c.to_string_lossy());
        if !v.contains(&c) {
            v.push(c);
        }
    }
    v
}

fn inside(path: &str, dirs: &[String]) -> bool {
    let p = norm_path(path);
    dirs.iter().any(|d| p == *d || p.starts_with(&format!("{d}/")))
}

/// Program names found in the game's folder (a few levels deep): "forzahorizon5.exe",
/// "geometry dash", "game.x86_64". Used when the OS won't tell us where a process lives,
/// which happens with games that run with anti-cheat or higher privileges.
pub fn program_names(game: &Game) -> Vec<String> {
    fn walk(dir: &Path, depth: u32, out: &mut Vec<String>) {
        let Ok(rd) = fs::read_dir(dir) else { return };
        for e in rd.flatten().take(400) {
            let path = e.path();
            let name = e.file_name().to_string_lossy().to_lowercase();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                if let Some(app) = name.strip_suffix(".app") {
                    // macOS app bundle: its program has the bundle's name.
                    out.push(app.to_string());
                    continue;
                }
                if depth > 0 && !["__macosx", "redist", "_commonredist", "directx", "vcredist", "dotnet"].contains(&name.as_str()) {
                    walk(&path, depth - 1, out);
                }
                continue;
            }
            let is_prog = if cfg!(windows) {
                name.ends_with(".exe")
            } else {
                name.ends_with(".x86_64") || name.ends_with(".x86") || name.ends_with(".exe") || name.ends_with(".sh") || {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        !name.contains('.') && e.metadata().map(|m| m.permissions().mode() & 0o111 != 0).unwrap_or(false)
                    }
                    #[cfg(not(unix))]
                    {
                        false
                    }
                }
            };
            let skip = ["unins", "crashpad", "crashhandler", "crashreport", "vc_redist", "dxsetup", "dotnet", "ue4prereq", "uninstall", "setup.exe", "easyanticheat_setup", "launcher_helper"];
            if is_prog && !skip.iter().any(|s| name.contains(s)) {
                out.push(name);
            }
        }
    }
    let mut out = Vec::new();
    walk(&game.install_dir, 3, &mut out);
    out.sort();
    out.dedup();
    out
}

/// Recognises a game's processes. Build it once per session (it scans the game's folder).
pub struct Matcher {
    dirs: Vec<String>,
    progs: Vec<String>,
}

impl Matcher {
    pub fn new(game: &Game) -> Matcher {
        Matcher { dirs: game_dirs(game), progs: program_names(game) }
    }

    /// Words the game's windows are likely named after: its Steam name, folder name and program names.
    pub fn names(&self, game: &Game) -> Vec<String> {
        let mut v = vec![game.name.clone()];
        if let Some(d) = game.install_dir.file_name() {
            v.push(d.to_string_lossy().into_owned());
        }
        for p in &self.progs {
            let stem = p.trim_end_matches(".exe").trim_end_matches(".x86_64").trim_end_matches(".x86").trim_end_matches(".sh");
            // Generic program names say nothing about the game.
            if !["game", "launcher", "start", "run", "main", "app", "client", "play"].contains(&stem) {
                v.push(stem.to_string());
            }
        }
        v
    }

    /// The game's processes: anything run from its folder (also Proton/Wine running its .exe),
    /// anything named like one of its programs, and their child processes.
    pub fn pids(&self, sys: &sysinfo::System) -> Vec<u32> {
        let procs = sys.processes();
        let mut found: Vec<u32> = procs
            .iter()
            .filter(|(_, p)| {
                if let Some(e) = p.exe() {
                    if inside(&e.to_string_lossy(), &self.dirs) {
                        return true;
                    }
                }
                if p.cmd().iter().any(|a| inside(&a.to_string_lossy(), &self.dirs)) {
                    return true;
                }
                // The OS hid where it runs from: go by its program name.
                if p.exe().is_none() {
                    let n = p.name().to_string_lossy().to_lowercase();
                    return !n.is_empty() && self.progs.iter().any(|g| *g == n || g.trim_end_matches(".exe") == n.trim_end_matches(".exe"));
                }
                false
            })
            .map(|(pid, _)| pid.as_u32())
            .collect();
        // Child processes (the real game started by a bootstrapper in the folder).
        loop {
            let more: Vec<u32> = procs
                .iter()
                .filter(|(pid, p)| !found.contains(&pid.as_u32()) && p.parent().map(|pp| found.contains(&pp.as_u32())).unwrap_or(false))
                .map(|(pid, _)| pid.as_u32())
                .collect();
            if more.is_empty() {
                break;
            }
            found.extend(more);
        }
        found
    }
}

/// The game's processes (see [`Matcher::pids`]).
pub fn game_pids(sys: &sysinfo::System, game: &Game) -> Vec<u32> {
    Matcher::new(game).pids(sys)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_compare_on_every_os() {
        let dirs = vec![norm_path(r"\\?\C:\Program Files (x86)\Steam\steamapps\common\ForzaHorizon5")];
        assert!(inside(r"C:\Program Files (x86)\Steam\steamapps\common\ForzaHorizon5\ForzaHorizon5.exe", &dirs));
        assert!(inside(r"c:/program files (x86)/steam/steamapps/common/forzahorizon5/", &dirs));
        assert!(!inside(r"C:\Program Files (x86)\Steam\steamapps\common\ForzaHorizon5Demo\x.exe", &dirs));
        let mac = vec![norm_path("/Users/a/Library/Application Support/Steam/steamapps/common/Geometry Dash")];
        assert!(inside("/Users/a/Library/Application Support/Steam/steamapps/common/Geometry Dash/Geometry Dash.app/Contents/MacOS/Geometry Dash", &mac));
        assert_eq!(norm_path(r"\\?\UNC\nas\games\x"), "//nas/games/x");
    }
}
