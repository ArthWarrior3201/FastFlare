//! Talks to the mail server. Same rules as the Android app's Api.java: sign-ins last 12 hours on the
//! server, and when one runs out for someone who chose to stay signed in, it is renewed quietly.
use serde_json::{json, Value};
use std::{io::Read, sync::Mutex, time::Duration};

const COOKIE: &str = "__Host-ffmail=";

pub struct Reply { pub status: u16, pub body: Vec<u8> } // status 0 = the server could not be reached
impl Reply {
    fn none(status: u16) -> Self { Reply { status, body: vec![] } }
    fn ok(&self) -> bool { (200..300).contains(&self.status) }
}

#[derive(Default, Clone)]
struct SignIn { cookie: Option<String>, login: Option<String> }

pub struct Api { base: String, now: Mutex<SignIn>, renewing: Mutex<()> }

/// Where "Keep me signed in" is remembered. Windows: Credential Manager.
#[cfg(windows)]
mod vault {
    fn entry() -> Option<keyring::Entry> { keyring::Entry::new("FastFlare Mail", "sign-in").ok() }
    pub fn load() -> Option<String> { entry()?.get_password().ok() }
    pub fn save(text: Option<&str>) {
        if let Some(e) = entry() { let _ = match text { Some(t) => e.set_password(t), None => e.delete_credential() }; }
    }
}
/// Mac: a file only this Mac user can open. The Keychain would ask for the Mac password after every
/// update, because it only recognises updated apps signed with a paid Apple Developer ID.
#[cfg(not(windows))]
mod vault {
    use std::{fs, io::Write, os::unix::fs::{DirBuilderExt, OpenOptionsExt}, path::PathBuf};
    fn file() -> Option<PathBuf> {
        let home = PathBuf::from(std::env::var_os("HOME")?);
        Some(home.join(if cfg!(target_os = "macos") { "Library/Application Support/org.fastflare.mail" } else { ".local/share/org.fastflare.mail" }).join("sign-in"))
    }
    pub fn load() -> Option<String> { fs::read_to_string(file()?).ok() }
    pub fn save(text: Option<&str>) {
        let Some(f) = file() else { return };
        let Some(t) = text else { let _ = fs::remove_file(f); return };
        let _ = fs::DirBuilder::new().recursive(true).mode(0o700).create(f.parent().unwrap());
        let new = f.with_extension("new");
        let _ = fs::remove_file(&new);
        let wrote = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&new).and_then(|mut o| o.write_all(t.as_bytes()));
        if wrote.is_ok() { let _ = fs::rename(new, f); }
    }
}

impl Api {
    pub fn new(base: &str) -> Self {
        let v: Value = vault::load().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(json!({}));
        let get = |k: &str| v[k].as_str().map(String::from);
        Api { base: base.into(), now: Mutex::new(SignIn { cookie: get("cookie"), login: get("login") }), renewing: Mutex::new(()) }
    }
    fn state(&self) -> SignIn { self.now.lock().unwrap().clone() }
    fn change(&self, f: impl FnOnce(&mut SignIn)) {
        let mut s = self.now.lock().unwrap();
        let kept = s.login.is_some();
        f(&mut s);
        if s.login.is_some() { vault::save(Some(&json!({ "cookie": s.cookie, "login": s.login }).to_string())); }
        else if kept { vault::save(None); }
    }
    pub fn signed_in(&self) -> bool { let s = self.state(); s.cookie.is_some() || s.login.is_some() }
    pub fn stays(&self) -> bool { self.state().login.is_some() }
    pub fn forget(&self) { self.change(|s| *s = SignIn::default()); }

    pub fn sign_in(&self, path: &str, body: &str, login: Option<String>) -> Reply {
        let _one = self.renewing.lock().unwrap();
        self.forget();
        let r = self.send(path, Some(body));
        if r.ok() { self.change(|s| s.login = login); }
        r
    }
    pub fn sign_out(&self) {
        if self.state().cookie.is_some() { self.send("/api/logout", Some("{}")); }
        self.forget();
    }
    pub fn request(&self, path: &str, body: Option<&str>) -> Reply {
        let used = self.state().cookie;
        let r = if used.is_some() { self.send(path, body) } else { Reply::none(401) };
        if r.status != 401 || !self.stays() { return r; }
        {
            let _one = self.renewing.lock().unwrap();
            let s = self.state();
            if s.cookie.is_none() || s.cookie == used { // nobody else has renewed it meanwhile
                let Some(login) = s.login else { return r };
                self.now.lock().unwrap().cookie = None;
                let again = self.send("/api/login", Some(&login));
                if again.status == 401 { return again; } // the password no longer works
                if !again.ok() { return Reply::none(0); } // busy or unreachable: try later, stay signed in
            }
        }
        self.send(path, body)
    }

    fn send(&self, path: &str, body: Option<&str>) -> Reply {
        // A new connection each time, so a POST is never silently repeated (that could send a mail twice).
        let agent = ureq::AgentBuilder::new().redirects(0).max_idle_connections(0)
            .timeout_connect(Duration::from_secs(15)).timeout_read(Duration::from_secs(60)).build();
        let mut q = agent.request(if body.is_some() { "POST" } else { "GET" }, &format!("{}{}", self.base, path))
            .set("Accept", "application/json").set("User-Agent", "FastFlareMail-Desktop");
        if let Some(c) = self.state().cookie { q = q.set("Cookie", &format!("{COOKIE}{c}")); }
        let sent = match body {
            Some(b) => q.set("Content-Type", "application/json").set("X-Webmail", "1").send_string(b),
            None => q.call(),
        };
        let r = match sent { Ok(r) | Err(ureq::Error::Status(_, r)) => r, Err(_) => return Reply::none(0) };
        let status = r.status();
        for v in r.all("Set-Cookie") {
            if let Some(c) = v.strip_prefix(COOKIE) {
                let c = c.split(';').next().unwrap_or("").replace('"', "");
                self.change(|s| s.cookie = (!c.is_empty()).then_some(c));
            }
        }
        let mut data = vec![];
        if r.into_reader().take(64 << 20).read_to_end(&mut data).is_err() { return Reply::none(0); }
        Reply { status, body: data }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    /// Needs the test mail server on port 8025 (see mailapp/e2e/mock.py).
    #[test]
    fn against_the_test_server() {
        let a = Api::new("http://127.0.0.1:8025");
        let good = r#"{"username":"nova","password":"correct-horse-1"}"#;
        assert_eq!(a.request("/api/me", None).status, 401);
        assert_eq!(a.sign_in("/api/login", r#"{"username":"nova","password":"no"}"#, Some(good.into())).status, 401);
        assert!(!a.signed_in());
        assert_eq!(a.sign_in("/api/login", good, Some(good.into())).status, 200);
        assert_eq!(a.request("/api/me", None).status, 200);
        a.now.lock().unwrap().cookie = Some("expired.value".into());
        assert_eq!(a.request("/api/send", Some(r#"{"recipient":"amy@example.com","subject":"नमस्ते","body":"x"}"#)).status, 200, "renews, then sends");
        assert_eq!(a.request("/api/mail/1", None).status, 200);
        a.now.lock().unwrap().login = None;
        a.now.lock().unwrap().cookie = Some("expired.value".into());
        assert_eq!(a.request("/api/me", None).status, 401, "not kept signed in");
        let off = Api::new("http://127.0.0.1:9");
        off.now.lock().unwrap().login = Some(good.into());
        assert_eq!(off.request("/api/me", None).status, 0);
        assert!(off.signed_in(), "offline keeps the sign-in");
        a.sign_out();
        assert!(!a.signed_in());
    }
}
