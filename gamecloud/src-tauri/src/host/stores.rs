//! Games from every supported launcher: Steam, Epic Games and the Xbox app (Game Pass for PC).
use super::steam::{self, Game};
use std::path::{Path, PathBuf};

/// All installed games, sorted by name. Ids: Steam app id, "epic:<AppName>", "xbox:<PackageFamilyName>".
pub fn installed() -> Vec<Game> {
    let mut games = steam::installed();
    games.extend(epic());
    games.extend(xbox());
    games.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    games
}

/// The launchers found on this PC, for the host screen.
pub fn found() -> Vec<&'static str> {
    let mut v = Vec::new();
    if !steam::roots().is_empty() {
        v.push("Steam");
    }
    if epic_manifests().map(|d| d.is_dir()).unwrap_or(false) {
        v.push("Epic Games");
    }
    if cfg!(windows) && xbox_present() {
        v.push("Xbox app");
    }
    v
}

/// Starts a game through its launcher.
pub fn launch(game: &Game) {
    if let Some(id) = game.launch.strip_prefix("xbox:") {
        // Xbox app games start through the Windows app list: shell:AppsFolder\<family>!<app>.
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let _ = std::process::Command::new("explorer.exe").arg(format!(r"shell:AppsFolder\{id}")).creation_flags(0x0800_0000).spawn();
        }
        #[cfg(not(windows))]
        let _ = id;
        return;
    }
    let _ = open::that_detached(&game.launch);
}

// ---- Epic Games ---------------------------------------------------------------------------------

fn epic_manifests() -> Option<PathBuf> {
    if cfg!(windows) {
        let pd = std::env::var("PROGRAMDATA").unwrap_or_else(|_| r"C:\ProgramData".into());
        Some(PathBuf::from(pd).join(r"Epic\EpicGamesLauncher\Data\Manifests"))
    } else if cfg!(target_os = "macos") {
        Some(dirs::home_dir()?.join("Library/Application Support/Epic/EpicGamesLauncher/Data/Manifests"))
    } else {
        None
    }
}

/// Reads the launcher's install manifests (*.item, JSON). Skips DLC, engines, plugins and
/// unfinished installs.
pub fn epic_from(dir: &Path) -> Vec<Game> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out = Vec::new();
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("item") {
            continue;
        }
        let Ok(t) = std::fs::read_to_string(&p) else { continue };
        let Ok(m) = serde_json::from_str::<serde_json::Value>(&t) else { continue };
        let s = |k: &str| m[k].as_str().unwrap_or_default().to_string();
        let (app, name, loc, ns, item) = (s("AppName"), s("DisplayName"), s("InstallLocation"), s("CatalogNamespace"), s("CatalogItemId"));
        if app.is_empty() || name.is_empty() || loc.is_empty() || m["bIsIncompleteInstall"].as_bool() == Some(true) {
            continue;
        }
        let main = s("MainGameAppName");
        if !main.is_empty() && main != app {
            continue; // DLC
        }
        if let Some(cats) = m["AppCategories"].as_array() {
            let cats: Vec<&str> = cats.iter().filter_map(|c| c.as_str()).collect();
            if !cats.is_empty() && !cats.contains(&"games") {
                continue; // Unreal Engine, plugins, tools
            }
        }
        if !app.chars().all(|c| c.is_ascii_alphanumeric() || "._!~-".contains(c)) {
            continue;
        }
        let install_dir = PathBuf::from(&loc);
        if !install_dir.is_dir() {
            continue;
        }
        let launch = format!("com.epicgames.launcher://apps/{ns}%3A{item}%3A{app}?action=launch&silent=true");
        let library = install_dir.parent().map(Path::to_path_buf).unwrap_or_default();
        out.push(Game { appid: format!("epic:{app}"), name, install_dir, library, launch });
    }
    out
}

fn epic() -> Vec<Game> {
    epic_manifests().map(|d| epic_from(&d)).unwrap_or_default()
}

// ---- Xbox app (Game Pass for PC, Microsoft Store games) --------------------------------------------

#[cfg(windows)]
fn xbox_present() -> bool {
    // Gaming Services installs a .GamingRoot file on each drive that holds Xbox games.
    (b'C'..=b'Z').any(|d| Path::new(&format!("{}:\\.GamingRoot", d as char)).is_file())
}
#[cfg(not(windows))]
fn xbox_present() -> bool {
    false
}

/// One row per installed Xbox app game, as the PowerShell below prints it.
#[derive(serde::Deserialize)]
struct XboxRow {
    pfn: String,
    app: String,
    name: String,
    loc: String,
}

/// Parses the PowerShell output (one object, or a list of them).
fn xbox_parse(json: &str) -> Vec<Game> {
    let rows: Vec<XboxRow> = match serde_json::from_str::<serde_json::Value>(json.trim()) {
        Ok(serde_json::Value::Array(a)) => a.into_iter().filter_map(|v| serde_json::from_value(v).ok()).collect(),
        Ok(v @ serde_json::Value::Object(_)) => serde_json::from_value(v).ok().into_iter().collect(),
        _ => Vec::new(),
    };
    rows.into_iter()
        .filter(|r| !r.pfn.is_empty() && !r.app.is_empty() && !r.name.is_empty() && r.pfn.chars().all(|c| c.is_ascii_alphanumeric() || "._!~-".contains(c)))
        .map(|r| {
            let install_dir = PathBuf::from(&r.loc);
            let library = install_dir.parent().map(Path::to_path_buf).unwrap_or_default();
            Game { appid: format!("xbox:{}", r.pfn), name: r.name, install_dir, library, launch: format!("xbox:{}!{}", r.pfn, r.app) }
        })
        .collect()
}

/// Packages that are games carry a MicrosoftGame.config; their display name comes from the
/// package, or from that file when the package only has a resource reference.
#[cfg(windows)]
const XBOX_PS: &str = r#"
$ErrorActionPreference = 'SilentlyContinue'
$out = @()
foreach ($p in Get-AppxPackage) {
  $loc = $p.InstallLocation
  if (-not $loc) { continue }
  $cfg = Join-Path $loc 'MicrosoftGame.config'
  if (-not (Test-Path -LiteralPath $cfg)) { continue }
  $m = Get-AppxPackageManifest $p
  $app = @($m.Package.Applications.Application)[0].Id
  $name = [string]$m.Package.Properties.DisplayName
  if (-not $name -or $name -like 'ms-resource*') {
    $x = [xml](Get-Content -LiteralPath $cfg -Raw)
    $name = [string]$x.Game.ShellVisuals.DefaultDisplayName
  }
  if (-not $name -or $name -like 'ms-resource*') { $name = $p.Name }
  $out += [pscustomobject]@{ pfn = $p.PackageFamilyName; app = [string]$app; name = $name; loc = $loc }
}
ConvertTo-Json -InputObject $out -Compress
"#;

#[cfg(windows)]
fn xbox() -> Vec<Game> {
    if !xbox_present() {
        return Vec::new();
    }
    use std::os::windows::process::CommandExt;
    let out = std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", XBOX_PS])
        .creation_flags(0x0800_0000)
        .output();
    match out {
        Ok(o) => xbox_parse(&String::from_utf8_lossy(&o.stdout)).into_iter().filter(|g| g.install_dir.is_dir()).collect(),
        Err(_) => Vec::new(),
    }
}
#[cfg(not(windows))]
fn xbox() -> Vec<Game> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_epic_manifests() {
        let d = std::env::temp_dir().join(format!("blaze-epic-{}", std::process::id()));
        let game = d.join("Fortnite");
        std::fs::create_dir_all(&game).unwrap();
        let item = |app: &str, extra: &str| format!(r#"{{"AppName":"{app}","DisplayName":"Name {app}","InstallLocation":{loc},"CatalogNamespace":"fn","CatalogItemId":"4fe7","AppCategories":["public","games"]{extra}}}"#, loc = serde_json::to_string(&game.to_string_lossy()).unwrap());
        std::fs::write(d.join("a.item"), item("Fortnite", "")).unwrap();
        std::fs::write(d.join("b.item"), item("FortniteDLC", r#","MainGameAppName":"Fortnite""#)).unwrap();
        std::fs::write(d.join("c.item"), item("Half", r#","bIsIncompleteInstall":true"#)).unwrap();
        std::fs::write(d.join("d.item"), item("UE_5.4", "").replace(r#""games""#, r#""engines""#)).unwrap();
        let g = epic_from(&d);
        let _ = std::fs::remove_dir_all(&d);
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].appid, "epic:Fortnite");
        assert_eq!(g[0].launch, "com.epicgames.launcher://apps/fn%3A4fe7%3AFortnite?action=launch&silent=true");
    }

    #[test]
    fn reads_xbox_rows() {
        let one = r#"{"pfn":"Microsoft.624F8B84B80_8wekyb3d8bbwe","app":"Game","name":"Forza Horizon 5","loc":"C:\\XboxGames\\Forza Horizon 5\\Content"}"#;
        let g = xbox_parse(one);
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].appid, "xbox:Microsoft.624F8B84B80_8wekyb3d8bbwe");
        assert_eq!(g[0].launch, "xbox:Microsoft.624F8B84B80_8wekyb3d8bbwe!Game");
        assert_eq!(xbox_parse(&format!("[{one},{one}]")).len(), 2);
        assert!(xbox_parse("").is_empty());
    }
}
