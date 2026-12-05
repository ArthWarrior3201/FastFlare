//! Windows: a virtual Xbox 360 controller through the ViGEmBus driver, when the host has it.
use vigem_client::{Client, TargetId, XButtons, XGamepad, Xbox360Wired};

pub struct VirtualPad {
    target: Xbox360Wired<Client>,
}

impl VirtualPad {
    pub fn connect() -> Option<VirtualPad> {
        let client = Client::connect().ok()?;
        let mut target = Xbox360Wired::new(client, TargetId::XBOX360_WIRED);
        target.plugin().ok()?;
        target.wait_ready().ok()?;
        Some(VirtualPad { target })
    }

    pub fn update(&mut self, a: &[f64], b: &[bool]) {
        let bt = |i: usize| b.get(i).copied().unwrap_or(false);
        let ax = |i: usize| a.get(i).copied().unwrap_or(0.0).clamp(-1.0, 1.0);
        let map: [(usize, u16); 14] = [
            (0, XButtons::A), (1, XButtons::B), (2, XButtons::X), (3, XButtons::Y),
            (4, XButtons::LB), (5, XButtons::RB), (8, XButtons::BACK), (9, XButtons::START),
            (10, XButtons::LTHUMB), (11, XButtons::RTHUMB),
            (12, XButtons::UP), (13, XButtons::DOWN), (14, XButtons::LEFT), (15, XButtons::RIGHT),
        ];
        let mut raw = 0u16;
        for (i, bit) in map {
            if bt(i) {
                raw |= bit;
            }
        }
        let stick = |v: f64| (v * 32767.0) as i16;
        let pad = XGamepad {
            buttons: XButtons { raw },
            left_trigger: if bt(6) { 255 } else { 0 },
            right_trigger: if bt(7) { 255 } else { 0 },
            thumb_lx: stick(ax(0)),
            thumb_ly: stick(-ax(1)),
            thumb_rx: stick(ax(2)),
            thumb_ry: stick(-ax(3)),
        };
        let _ = self.target.update(&pad);
    }

    pub fn neutral(&mut self) {
        let _ = self.target.update(&XGamepad::default());
    }
}
