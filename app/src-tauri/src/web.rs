//! Web protection, without browser extensions:
//! - Safe DNS: points the computer at Quad9, a free resolver that refuses to look up domains
//!   known for malware and phishing, using threat data from many security companies.
//! - Scam blocking: adds known scam and fraud domains to the system hosts file, so every browser
//!   and app on the computer is stopped from reaching them.
//! - Link check: asks Quad9 and Cloudflare's security resolver about a link before you open it.
use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

const BEGIN: &str = "# >>> FastFlare Shield: scam and fraud sites >>>";
const END: &str = "# <<< FastFlare Shield <<<";

#[cfg(windows)]
fn quiet(cmd: &mut Command) -> &mut Command {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000) // CREATE_NO_WINDOW
}
#[cfg(not(windows))]
fn quiet(cmd: &mut Command) -> &mut Command {
    cmd
}

/// Runs a script with administrator rights, asking the user the system's normal way.
fn run_elevated(script: &str) -> Result<(), String> {
    let dir = std::env::temp_dir();
    let stamp = format!("{}", std::process::id());
    if cfg!(windows) {
        let path = dir.join(format!("fastflare-shield-{stamp}.ps1"));
        fs::write(&path, format!("$ErrorActionPreference = 'Stop'\r\n{}", script.replace('\n', "\r\n"))).map_err(|e| e.to_string())?;
        let inner = format!(
            "try {{ $p = Start-Process -FilePath powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','\"{}\"'; exit $p.ExitCode }} catch {{ exit 1223 }}",
            path.display()
        );
        let status = quiet(Command::new("powershell.exe").args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &inner])).status().map_err(|e| e.to_string())?;
        let _ = fs::remove_file(&path);
        match status.code() {
            Some(0) => Ok(()),
            Some(1223) => Err("Administrator permission was not given.".into()),
            c => Err(format!("The change could not be made (code {}).", c.unwrap_or(-1))),
        }
    } else {
        let path = dir.join(format!("fastflare-shield-{stamp}.sh"));
        fs::write(&path, format!("set -e\n{script}")).map_err(|e| e.to_string())?;
        let status = if cfg!(target_os = "macos") {
            let apple = format!(
                "do shell script \"/bin/sh '{}'\" with prompt \"FastFlare Shield needs your permission to change protection settings.\" with administrator privileges",
                path.display()
            );
            Command::new("osascript").args(["-e", &apple]).status()
        } else {
            Command::new("pkexec").args(["/bin/sh", &path.display().to_string()]).status()
        }
        .map_err(|e| e.to_string())?;
        let _ = fs::remove_file(&path);
        if status.success() {
            Ok(())
        } else {
            Err("Administrator permission was not given, or the change could not be made.".into())
        }
    }
}

// ---- Safe DNS -------------------------------------------------------------------------------------

pub fn set_safe_dns(on: bool) -> Result<(), String> {
    let script = if cfg!(windows) {
        let text = if on {
            "Get-NetAdapter | Where-Object Status -eq 'Up' | ForEach-Object { Set-DnsClientServerAddress -InterfaceIndex $_.ifIndex -ServerAddresses ('9.9.9.9','149.112.112.112','2620:fe::fe','2620:fe::9') }\nClear-DnsClientCache"
        } else {
            "Get-NetAdapter | ForEach-Object { Set-DnsClientServerAddress -InterfaceIndex $_.ifIndex -ResetServerAddresses }\nClear-DnsClientCache"
        };
        text.to_string()
    } else if cfg!(target_os = "macos") {
        let servers = if on { "9.9.9.9 149.112.112.112 2620:fe::fe 2620:fe::9" } else { "Empty" };
        format!(
            "networksetup -listallnetworkservices | tail -n +2 | grep -v '^\\*' | while IFS= read -r s; do networksetup -setdnsservers \"$s\" {servers}; done\ndscacheutil -flushcache || true\nkillall -HUP mDNSResponder || true"
        )
    } else if on {
        "command -v resolvectl >/dev/null || { echo 'systemd-resolved is required'; exit 3; }\nmkdir -p /etc/systemd/resolved.conf.d\nprintf '[Resolve]\\nDNS=9.9.9.9#dns.quad9.net 149.112.112.112#dns.quad9.net 2620:fe::fe#dns.quad9.net\\nDNSOverTLS=opportunistic\\nDomains=~.\\n' > /etc/systemd/resolved.conf.d/fastflare-shield.conf\nsystemctl restart systemd-resolved".to_string()
    } else {
        "rm -f /etc/systemd/resolved.conf.d/fastflare-shield.conf\nsystemctl restart systemd-resolved || true".to_string()
    };
    run_elevated(&script)
}

// ---- Scam blocking (hosts file) -------------------------------------------------------------------

pub fn hosts_path() -> PathBuf {
    if cfg!(windows) {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        PathBuf::from(root).join("System32").join("drivers").join("etc").join("hosts")
    } else {
        PathBuf::from("/etc/hosts")
    }
}

pub fn set_scam_block(on: bool, domains: &[String]) -> Result<(), String> {
    let current = fs::read_to_string(hosts_path()).unwrap_or_default();
    // Keep everything that is not ours.
    let mut out = String::new();
    let mut inside = false;
    for line in current.lines() {
        if line.trim() == BEGIN {
            inside = true;
            continue;
        }
        if line.trim() == END {
            inside = false;
            continue;
        }
        if !inside {
            out.push_str(line);
            out.push('\n');
        }
    }
    while out.ends_with("\n\n") {
        out.pop();
    }
    if on {
        out.push('\n');
        out.push_str(BEGIN);
        out.push('\n');
        for d in domains {
            out.push_str("0.0.0.0 ");
            out.push_str(d);
            out.push('\n');
            if !d.starts_with("www.") {
                out.push_str("0.0.0.0 www.");
                out.push_str(d);
                out.push('\n');
            }
        }
        out.push_str(END);
        out.push('\n');
    }
    let eol = if cfg!(windows) { "\r\n" } else { "\n" };
    let tmp = std::env::temp_dir().join(format!("fastflare-hosts-{}", std::process::id()));
    fs::write(&tmp, out.replace('\n', eol)).map_err(|e| e.to_string())?;
    let hosts = hosts_path();
    let script = if cfg!(windows) {
        format!("Copy-Item -LiteralPath '{}' -Destination '{}' -Force\nipconfig /flushdns | Out-Null", tmp.display(), hosts.display())
    } else if cfg!(target_os = "macos") {
        format!("cat '{}' > '{}'\ndscacheutil -flushcache || true\nkillall -HUP mDNSResponder || true", tmp.display(), hosts.display())
    } else {
        format!("cat '{}' > '{}'\nresolvectl flush-caches 2>/dev/null || true", tmp.display(), hosts.display())
    };
    let r = run_elevated(&script);
    let _ = fs::remove_file(&tmp);
    r
}

pub fn hosts_has_block() -> bool {
    fs::read_to_string(hosts_path()).map(|s| s.contains(BEGIN)).unwrap_or(false)
}

// ---- Link check -----------------------------------------------------------------------------------

#[derive(Serialize)]
pub struct LinkVerdict {
    pub host: String,
    /// "safe", "suspicious", "scam" or "dangerous"
    pub verdict: String,
    pub reasons: Vec<String>,
}

fn doh(endpoint: &str, name: &str) -> Option<(u64, Vec<String>)> {
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(6)).build();
    let v: serde_json::Value = agent
        .get(endpoint)
        .query("name", name)
        .query("type", "A")
        .set("accept", "application/dns-json")
        .call()
        .ok()?
        .into_json()
        .ok()?;
    let status = v.get("Status")?.as_u64()?;
    let answers = v
        .get("Answer")
        .and_then(|a| a.as_array())
        .map(|a| a.iter().filter_map(|r| r.get("data").and_then(|d| d.as_str()).map(String::from)).collect())
        .unwrap_or_default();
    Some((status, answers))
}

pub fn in_list(host: &str, list: &HashSet<String>) -> bool {
    let mut h = host;
    loop {
        if list.contains(h) {
            return true;
        }
        match h.find('.') {
            Some(i) if h[i + 1..].contains('.') => h = &h[i + 1..],
            _ => return false,
        }
    }
}

pub fn check_link(input: &str, scam: &HashSet<String>) -> Result<LinkVerdict, String> {
    let text = input.trim();
    let with_scheme = if text.contains("://") { text.to_string() } else { format!("https://{text}") };
    let url = url::Url::parse(&with_scheme).map_err(|_| "That does not look like a web address.".to_string())?;
    let host = url.host_str().ok_or("That does not look like a web address.")?.trim_end_matches('.').to_lowercase();
    let mut reasons = Vec::new();
    let mut verdict = "safe";

    if in_list(&host, scam) {
        verdict = "scam";
        reasons.push("Listed as a scam or fraud website.".into());
    }
    let is_ip = host.parse::<std::net::IpAddr>().is_ok() || host.starts_with('[');
    if !is_ip {
        if let Some((_, answers)) = doh("https://security.cloudflare-dns.com/dns-query", &host) {
            if answers.iter().any(|a| a == "0.0.0.0" || a == "::") {
                verdict = "dangerous";
                reasons.push("Cloudflare's security service blocks this site for malware or phishing.".into());
            }
        }
        let open = doh("https://cloudflare-dns.com/dns-query", &host);
        let quad9 = doh("https://dns.quad9.net:5053/dns-query", &host);
        if let (Some((0, a)), Some((3, _))) = (&open, &quad9) {
            if !a.is_empty() {
                verdict = "dangerous";
                reasons.push("Quad9's threat intelligence blocks this site.".into());
            }
        }
        if let Some((3, _)) = open {
            if reasons.is_empty() {
                reasons.push("This site does not exist (the address may be mistyped).".into());
                verdict = "suspicious";
            }
        }
    }
    if verdict == "safe" {
        if is_ip {
            reasons.push("The link uses a bare IP address instead of a name, which scam links often do.".into());
            verdict = "suspicious";
        }
        if host.split('.').any(|l| l.starts_with("xn--")) {
            reasons.push("The name uses look-alike international characters. Check it is the site you expect.".into());
            verdict = "suspicious";
        }
        if url.username() != "" || text.contains('@') && !text.starts_with("mailto:") {
            reasons.push("The link contains an @ sign, which can hide the real destination.".into());
            verdict = "suspicious";
        }
        if url.scheme() == "http" {
            reasons.push("The link is not encrypted (http instead of https).".into());
        }
    }
    if reasons.is_empty() {
        reasons.push("Not on any threat or scam list we check.".into());
    }
    Ok(LinkVerdict { host, verdict: verdict.into(), reasons })
}
