//! macOS privacy permissions a host needs. Other systems need none.
//! - Screen Recording: without it macOS hides other apps' windows, so the game can't be found or captured.
//! - Accessibility: without it the player's keyboard, mouse and controller can't reach the game.

#[cfg(target_os = "macos")]
mod mac {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
    }
    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
    }
    /// The quick system check can say "no" for apps without an Apple signature even when allowed,
    /// so also check what actually matters: whether other apps' windows are visible to us.
    pub fn screen() -> bool {
        if unsafe { CGPreflightScreenCaptureAccess() } {
            return true;
        }
        let me = std::process::id();
        xcap::Window::all().map(|all| all.iter().any(|w| w.pid().map(|p| p != me).unwrap_or(false))).unwrap_or(false)
    }
    pub fn accessibility() -> bool {
        unsafe { AXIsProcessTrusted() }
    }
}

/// Permissions still missing: "screen", "accessibility".
pub fn missing() -> Vec<&'static str> {
    #[allow(unused_mut)]
    let mut v = Vec::new();
    #[cfg(target_os = "macos")]
    {
        if !mac::screen() {
            v.push("screen");
        }
        if !mac::accessibility() {
            v.push("accessibility");
        }
    }
    v
}

/// Opens the right page of System Settings. Only when the person clicks the button; never on its own.
pub fn request(kind: &str) {
    #[cfg(target_os = "macos")]
    {
        let pane = match kind {
            "screen" => "Privacy_ScreenCapture",
            "accessibility" => "Privacy_Accessibility",
            _ => "Privacy_AudioCapture",
        };
        let _ = open::that_detached(format!("x-apple.systempreferences:com.apple.preference.security?{pane}"));
    }
    #[cfg(not(target_os = "macos"))]
    let _ = kind;
}
