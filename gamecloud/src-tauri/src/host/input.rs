//! Turns the player's input into keyboard, mouse and controller input for the game, and only the
//! game: nothing is sent unless the game's window is in front, the mouse is kept inside the game's
//! window, and system shortcuts are dropped.
use super::capture::Rect;
use enigo::{Axis, Button, Coordinate, Direction, Enigo, Key, Keyboard, Mouse, Settings};
use serde::Deserialize;
use std::collections::HashSet;

#[derive(Deserialize, Debug, Clone)]
#[serde(tag = "t")]
pub enum Msg {
    #[serde(rename = "k")]
    Key { c: String, d: bool },
    #[serde(rename = "m")]
    MoveAbs { x: f64, y: f64 },
    #[serde(rename = "r")]
    MoveRel { dx: f64, dy: f64 },
    #[serde(rename = "b")]
    Button { b: u8, d: bool },
    #[serde(rename = "w")]
    Wheel { dy: f64 },
    #[serde(rename = "g")]
    Pad { a: Vec<f64>, b: Vec<bool> },
    #[serde(rename = "p")]
    Ping { ts: f64 },
    #[serde(other)]
    Other,
}

fn key_for(code: &str) -> Option<Key> {
    if let Some(c) = code.strip_prefix("Key") {
        return c.chars().next().map(|ch| Key::Unicode(ch.to_ascii_lowercase()));
    }
    if let Some(d) = code.strip_prefix("Digit") {
        return d.chars().next().map(Key::Unicode);
    }
    if let Some(n) = code.strip_prefix('F').and_then(|n| n.parse::<u8>().ok()) {
        return match n {
            1 => Some(Key::F1), 2 => Some(Key::F2), 3 => Some(Key::F3), 4 => Some(Key::F4), 5 => Some(Key::F5), 6 => Some(Key::F6),
            7 => Some(Key::F7), 8 => Some(Key::F8), 9 => Some(Key::F9), 10 => Some(Key::F10), 11 => Some(Key::F11), 12 => Some(Key::F12),
            _ => None,
        };
    }
    Some(match code {
        "Space" => Key::Space,
        "Enter" | "NumpadEnter" => Key::Return,
        "Escape" => Key::Escape,
        "Tab" => Key::Tab,
        "Backspace" => Key::Backspace,
        "Delete" => Key::Delete,
        "Home" => Key::Home,
        "End" => Key::End,
        "PageUp" => Key::PageUp,
        "PageDown" => Key::PageDown,
        "ArrowUp" => Key::UpArrow,
        "ArrowDown" => Key::DownArrow,
        "ArrowLeft" => Key::LeftArrow,
        "ArrowRight" => Key::RightArrow,
        "ShiftLeft" | "ShiftRight" => Key::Shift,
        "ControlLeft" | "ControlRight" => Key::Control,
        "AltLeft" | "AltRight" => Key::Alt,
        "CapsLock" => Key::CapsLock,
        "Minus" => Key::Unicode('-'),
        "Equal" => Key::Unicode('='),
        "BracketLeft" => Key::Unicode('['),
        "BracketRight" => Key::Unicode(']'),
        "Backslash" => Key::Unicode('\\'),
        "Semicolon" => Key::Unicode(';'),
        "Quote" => Key::Unicode('\''),
        "Comma" => Key::Unicode(','),
        "Period" => Key::Unicode('.'),
        "Slash" => Key::Unicode('/'),
        "Backquote" => Key::Unicode('`'),
        _ => return None,
    })
}

pub struct Injector {
    enigo: Enigo,
    held: HashSet<String>,
    buttons: HashSet<u8>,
    pad_keys: HashSet<&'static str>,
    pad_mouse: [bool; 2],
    last_pad_buttons: Vec<bool>,
    #[cfg(windows)]
    vpad: Option<super::vpad::VirtualPad>,
}

impl Injector {
    pub fn new() -> Result<Injector, String> {
        let enigo = Enigo::new(&Settings::default()).map_err(|e| format!("input is not available: {e}"))?;
        Ok(Injector {
            enigo,
            held: HashSet::new(),
            buttons: HashSet::new(),
            pad_keys: HashSet::new(),
            pad_mouse: [false; 2],
            last_pad_buttons: Vec::new(),
            #[cfg(windows)]
            vpad: super::vpad::VirtualPad::connect(),
        })
    }

    fn blocked(&self, code: &str) -> bool {
        let alt = self.held.contains("AltLeft") || self.held.contains("AltRight");
        let ctrl = self.held.contains("ControlLeft") || self.held.contains("ControlRight");
        let shift = self.held.contains("ShiftLeft") || self.held.contains("ShiftRight");
        code.starts_with("Meta") || code.starts_with("OS") || code == "ContextMenu"
            || (alt && (code == "Tab" || code == "F4" || code == "Escape" || code == "Space"))
            || (ctrl && code == "Escape")
            || (shift && code == "Tab") // Steam overlay (it has a web browser)
            || (ctrl && alt)
    }

    fn clamp(&mut self, r: Rect) {
        if let Ok((x, y)) = self.enigo.location() {
            let cx = x.clamp(r.x + 1, r.x + r.w as i32 - 2);
            let cy = y.clamp(r.y + 1, r.y + r.h as i32 - 2);
            if cx != x || cy != y {
                let _ = self.enigo.move_mouse(cx, cy, Coordinate::Abs);
            }
        }
    }

    /// Releases everything the player was holding (on focus loss and at the end of a session).
    pub fn release_all(&mut self) {
        for code in std::mem::take(&mut self.held) {
            if let Some(k) = key_for(&code) {
                let _ = self.enigo.key(k, Direction::Release);
            }
        }
        for b in std::mem::take(&mut self.buttons) {
            let _ = self.enigo.button(Self::button(b), Direction::Release);
        }
        for k in std::mem::take(&mut self.pad_keys) {
            if let Some(key) = key_for(k) {
                let _ = self.enigo.key(key, Direction::Release);
            }
        }
        for (i, held) in self.pad_mouse.iter_mut().enumerate() {
            if *held {
                let _ = self.enigo.button(if i == 0 { Button::Left } else { Button::Right }, Direction::Release);
                *held = false;
            }
        }
        #[cfg(windows)]
        if let Some(p) = self.vpad.as_mut() {
            p.neutral();
        }
    }

    fn button(b: u8) -> Button {
        match b {
            1 => Button::Middle,
            2 => Button::Right,
            _ => Button::Left,
        }
    }

    /// Applies one message. `focused` says whether the game is in front; `r` is its window.
    pub fn apply(&mut self, m: &Msg, focused: bool, r: Rect) {
        if !focused {
            if !self.held.is_empty() || !self.buttons.is_empty() || !self.pad_keys.is_empty() {
                self.release_all();
            }
            return;
        }
        match m {
            Msg::Key { c, d } => {
                if *d && self.blocked(c) {
                    return;
                }
                let Some(k) = key_for(c) else { return };
                if *d {
                    self.held.insert(c.clone());
                } else if !self.held.remove(c) {
                    return;
                }
                let _ = self.enigo.key(k, if *d { Direction::Press } else { Direction::Release });
            }
            Msg::MoveAbs { x, y } => {
                let px = r.x + (x.clamp(0.0, 1.0) * (r.w.saturating_sub(1)) as f64) as i32;
                let py = r.y + (y.clamp(0.0, 1.0) * (r.h.saturating_sub(1)) as f64) as i32;
                let _ = self.enigo.move_mouse(px, py, Coordinate::Abs);
            }
            Msg::MoveRel { dx, dy } => {
                let _ = self.enigo.move_mouse(dx.clamp(-500.0, 500.0) as i32, dy.clamp(-500.0, 500.0) as i32, Coordinate::Rel);
                self.clamp(r);
            }
            Msg::Button { b, d } => {
                self.clamp(r);
                if *d {
                    self.buttons.insert(*b);
                } else if !self.buttons.remove(b) {
                    return;
                }
                let _ = self.enigo.button(Self::button(*b), if *d { Direction::Press } else { Direction::Release });
            }
            Msg::Wheel { dy } => {
                let _ = self.enigo.scroll((dy / 100.0).round().clamp(-10.0, 10.0) as i32, Axis::Vertical);
            }
            Msg::Pad { a, b } => self.pad(a, b, r),
            _ => {}
        }
    }

    /// A controller: a real virtual Xbox controller on Windows when the ViGEmBus driver is
    /// installed, otherwise mapped to keyboard and mouse (works with most PC games).
    fn pad(&mut self, a: &[f64], b: &[bool], r: Rect) {
        #[cfg(windows)]
        if let Some(p) = self.vpad.as_mut() {
            p.update(a, b);
            return;
        }
        let ax = |i: usize| a.get(i).copied().unwrap_or(0.0);
        let bt = |i: usize| b.get(i).copied().unwrap_or(false);
        let want: Vec<(&'static str, bool)> = vec![
            ("KeyW", ax(1) < -0.5),
            ("KeyS", ax(1) > 0.5),
            ("KeyA", ax(0) < -0.5),
            ("KeyD", ax(0) > 0.5),
            ("Space", bt(0)),
            ("Escape", bt(1)),
            ("KeyE", bt(2)),
            ("KeyR", bt(3)),
            ("KeyQ", bt(4)),
            ("KeyF", bt(5)),
            ("Tab", bt(8)),
            ("Enter", bt(9)),
            ("ShiftLeft", bt(10)),
            ("KeyV", bt(11)),
            ("ArrowUp", bt(12)),
            ("ArrowDown", bt(13)),
            ("ArrowLeft", bt(14)),
            ("ArrowRight", bt(15)),
        ];
        for (code, on) in want {
            let was = self.pad_keys.contains(code);
            if on != was {
                if let Some(k) = key_for(code) {
                    let _ = self.enigo.key(k, if on { Direction::Press } else { Direction::Release });
                }
                if on {
                    self.pad_keys.insert(code);
                } else {
                    self.pad_keys.remove(code);
                }
            }
        }
        // Triggers are the mouse buttons; the right stick moves the mouse.
        for (i, idx) in [(0usize, 7usize), (1, 6)] {
            let on = bt(idx);
            if on != self.pad_mouse[i] {
                self.pad_mouse[i] = on;
                let _ = self.enigo.button(if i == 0 { Button::Left } else { Button::Right }, if on { Direction::Press } else { Direction::Release });
            }
        }
        let (rx, ry) = (ax(2), ax(3));
        if rx.abs() > 0.15 || ry.abs() > 0.15 {
            let _ = self.enigo.move_mouse((rx * 14.0) as i32, (ry * 14.0) as i32, Coordinate::Rel);
            self.clamp(r);
        }
        self.last_pad_buttons = b.to_vec();
    }
}
