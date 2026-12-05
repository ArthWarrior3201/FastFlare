//! macOS privacy permissions a host needs. Other systems need none.
//! - Screen Recording: without it macOS hides other apps' windows, so the game can't be found or captured.
//! - Accessibility: without it the player's keyboard, mouse and controller can't reach the game.

#[cfg(target_os = "macos")]
mod mac {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }
    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
    }
    pub fn screen() -> bool {
        unsafe { CGPreflightScreenCaptureAccess() }
    }
    pub fn request_screen() {
        unsafe {
            CGRequestScreenCaptureAccess();
        }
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

/// Asks macOS for a permission: shows the system prompt where possible and opens the right Settings page.
pub fn request(kind: &str) {
    #[cfg(target_os = "macos")]
    {
        if kind == "screen" {
            mac::request_screen();
        }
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
