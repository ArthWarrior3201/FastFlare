//! H.264 on the Mac's media engine through VideoToolbox (Apple Silicon and Intel Macs alike).
//! Settings are passed by their names as plain strings, so nothing here needs a newer macOS than
//! the app supports: a setting a Mac doesn't know is simply ignored.
#![allow(non_upper_case_globals, non_snake_case)]
use super::encode::VideoEncoder;
use std::ffi::c_void;
use std::sync::Mutex;

type CFTypeRef = *const c_void;
type CFStringRef = *const c_void;
type CFDictionaryRef = *const c_void;
type CFArrayRef = *const c_void;
type OSStatus = i32;
type VTSession = *mut c_void;
type CVPixelBufferRef = *mut c_void;
type CMSampleBufferRef = *mut c_void;

#[repr(C)]
#[derive(Clone, Copy)]
struct CMTime {
    value: i64,
    timescale: i32,
    flags: u32,
    epoch: i64,
}
const CMTIME_VALID: u32 = 1;
const CMTIME_INVALID: CMTime = CMTime { value: 0, timescale: 0, flags: 0, epoch: 0 };

#[repr(C)]
struct CFDictionaryCallBacks([usize; 6]);

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFBooleanTrue: CFTypeRef;
    static kCFBooleanFalse: CFTypeRef;
    static kCFTypeDictionaryKeyCallBacks: CFDictionaryCallBacks;
    static kCFTypeDictionaryValueCallBacks: CFDictionaryCallBacks;
    fn CFStringCreateWithCString(alloc: CFTypeRef, s: *const i8, encoding: u32) -> CFStringRef;
    fn CFNumberCreate(alloc: CFTypeRef, ty: i32, value: *const c_void) -> CFTypeRef;
    fn CFDictionaryCreate(alloc: CFTypeRef, keys: *const CFTypeRef, values: *const CFTypeRef, n: isize, kcb: *const CFDictionaryCallBacks, vcb: *const CFDictionaryCallBacks) -> CFDictionaryRef;
    fn CFDictionaryGetValue(d: CFDictionaryRef, key: CFTypeRef) -> CFTypeRef;
    fn CFArrayGetCount(a: CFArrayRef) -> isize;
    fn CFArrayGetValueAtIndex(a: CFArrayRef, i: isize) -> CFTypeRef;
    fn CFRelease(x: CFTypeRef);
}

#[link(name = "CoreVideo", kind = "framework")]
extern "C" {
    fn CVPixelBufferCreate(alloc: CFTypeRef, w: usize, h: usize, format: u32, attrs: CFDictionaryRef, out: *mut CVPixelBufferRef) -> i32;
    fn CVPixelBufferLockBaseAddress(pb: CVPixelBufferRef, flags: u64) -> i32;
    fn CVPixelBufferUnlockBaseAddress(pb: CVPixelBufferRef, flags: u64) -> i32;
    fn CVPixelBufferGetBaseAddressOfPlane(pb: CVPixelBufferRef, plane: usize) -> *mut u8;
    fn CVPixelBufferGetBytesPerRowOfPlane(pb: CVPixelBufferRef, plane: usize) -> usize;
    fn CVPixelBufferRelease(pb: CVPixelBufferRef);
}

#[link(name = "CoreMedia", kind = "framework")]
extern "C" {
    fn CMSampleBufferGetDataBuffer(sb: CMSampleBufferRef) -> *mut c_void;
    fn CMSampleBufferGetFormatDescription(sb: CMSampleBufferRef) -> *mut c_void;
    fn CMSampleBufferGetSampleAttachmentsArray(sb: CMSampleBufferRef, create: u8) -> CFArrayRef;
    fn CMBlockBufferGetDataLength(bb: *mut c_void) -> usize;
    fn CMBlockBufferCopyDataBytes(bb: *mut c_void, offset: usize, len: usize, dest: *mut c_void) -> OSStatus;
    fn CMVideoFormatDescriptionGetH264ParameterSetAtIndex(desc: *mut c_void, index: usize, ptr: *mut *const u8, size: *mut usize, count: *mut usize, nal_header_len: *mut i32) -> OSStatus;
}

type OutputCallback = extern "C" fn(refcon: *mut c_void, frame_refcon: *mut c_void, status: OSStatus, flags: u32, sb: CMSampleBufferRef);

#[link(name = "VideoToolbox", kind = "framework")]
extern "C" {
    fn VTCompressionSessionCreate(alloc: CFTypeRef, w: i32, h: i32, codec: u32, spec: CFDictionaryRef, src_attrs: CFDictionaryRef, data_alloc: CFTypeRef, cb: OutputCallback, refcon: *mut c_void, out: *mut VTSession) -> OSStatus;
    fn VTSessionSetProperty(s: VTSession, key: CFStringRef, value: CFTypeRef) -> OSStatus;
    fn VTCompressionSessionPrepareToEncodeFrames(s: VTSession) -> OSStatus;
    fn VTCompressionSessionEncodeFrame(s: VTSession, pb: CVPixelBufferRef, pts: CMTime, dur: CMTime, props: CFDictionaryRef, frame_refcon: *mut c_void, info: *mut u32) -> OSStatus;
    fn VTCompressionSessionCompleteFrames(s: VTSession, until: CMTime) -> OSStatus;
    fn VTCompressionSessionInvalidate(s: VTSession);
}

const AVC1: u32 = u32::from_be_bytes(*b"avc1");
/// kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange ('420v', NV12): what the media engine takes natively.
const NV12: u32 = u32::from_be_bytes(*b"420v");

fn cfstr(s: &str) -> CFStringRef {
    let c = std::ffi::CString::new(s).unwrap();
    unsafe { CFStringCreateWithCString(std::ptr::null(), c.as_ptr(), 0x0800_0100) }
}

fn cfnum(v: i32) -> CFTypeRef {
    unsafe { CFNumberCreate(std::ptr::null(), 3, &v as *const i32 as *const c_void) }
}

fn dict(pairs: &[(&str, CFTypeRef)]) -> CFDictionaryRef {
    let keys: Vec<CFTypeRef> = pairs.iter().map(|(k, _)| cfstr(k)).collect();
    let vals: Vec<CFTypeRef> = pairs.iter().map(|(_, v)| *v).collect();
    let d = unsafe { CFDictionaryCreate(std::ptr::null(), keys.as_ptr(), vals.as_ptr(), keys.len() as isize, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks) };
    for k in keys {
        unsafe { CFRelease(k) };
    }
    d
}

/// Encoded pictures handed over by VideoToolbox's callback.
struct Out {
    frames: Mutex<Vec<Vec<u8>>>,
    errors: Mutex<u32>,
}

extern "C" fn on_output(refcon: *mut c_void, _f: *mut c_void, status: OSStatus, _flags: u32, sb: CMSampleBufferRef) {
    let out = unsafe { &*(refcon as *const Out) };
    if status != 0 || sb.is_null() {
        *out.errors.lock().unwrap() += 1;
        return;
    }
    if let Some(au) = unsafe { annex_b(sb) } {
        out.frames.lock().unwrap().push(au);
    }
}

/// A compressed picture (length-prefixed NAL units) as Annex B, with SPS and PPS ahead of keyframes.
unsafe fn annex_b(sb: CMSampleBufferRef) -> Option<Vec<u8>> {
    let bb = CMSampleBufferGetDataBuffer(sb);
    if bb.is_null() {
        return None;
    }
    let len = CMBlockBufferGetDataLength(bb);
    let mut data = vec![0u8; len];
    if CMBlockBufferCopyDataBytes(bb, 0, len, data.as_mut_ptr() as *mut c_void) != 0 {
        return None;
    }
    // A keyframe is a sample without the "NotSync" attachment.
    let mut key = true;
    let atts = CMSampleBufferGetSampleAttachmentsArray(sb, 0);
    if !atts.is_null() && CFArrayGetCount(atts) > 0 {
        let d = CFArrayGetValueAtIndex(atts, 0);
        let k = cfstr("NotSync");
        let v = CFDictionaryGetValue(d, k);
        CFRelease(k);
        key = v.is_null() || v == kCFBooleanFalse;
    }
    let mut out = Vec::with_capacity(len + 64);
    let mut nal_len = 4usize;
    if key {
        let desc = CMSampleBufferGetFormatDescription(sb);
        let mut count = 0usize;
        let mut hl = 4i32;
        if !desc.is_null() && CMVideoFormatDescriptionGetH264ParameterSetAtIndex(desc, 0, std::ptr::null_mut(), std::ptr::null_mut(), &mut count, &mut hl) == 0 {
            nal_len = hl.clamp(1, 4) as usize;
            for i in 0..count {
                let (mut p, mut n) = (std::ptr::null(), 0usize);
                if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(desc, i, &mut p, &mut n, std::ptr::null_mut(), std::ptr::null_mut()) == 0 && !p.is_null() {
                    out.extend_from_slice(&[0, 0, 0, 1]);
                    out.extend_from_slice(std::slice::from_raw_parts(p, n));
                }
            }
        }
    }
    let mut i = 0;
    while i + nal_len <= data.len() {
        let mut n = 0usize;
        for b in &data[i..i + nal_len] {
            n = (n << 8) | *b as usize;
        }
        i += nal_len;
        if n == 0 || i + n > data.len() {
            break;
        }
        out.extend_from_slice(&[0, 0, 0, 1]);
        out.extend_from_slice(&data[i..i + n]);
        i += n;
    }
    Some(out)
}

pub struct Vt {
    session: VTSession,
    out: Box<Out>,
    w: usize,
    h: usize,
    fps: u32,
    frame: i64,
    hardware: bool,
}

// The session is only used from the encoding thread; VideoToolbox sessions may move between threads.
unsafe impl Send for Vt {}

impl Vt {
    pub fn new(w: u32, h: u32, fps: u32, kbps: u32) -> Result<Vt, String> {
        let out = Box::new(Out { frames: Mutex::new(Vec::new()), errors: Mutex::new(0) });
        let mut session: VTSession = std::ptr::null_mut();
        unsafe {
            // Ask for the hardware encoder and its low-delay mode; VideoToolbox picks software if a Mac has no media engine.
            let spec = dict(&[("EnableHardwareAcceleratedVideoEncoder", kCFBooleanTrue), ("EnableLowLatencyRateControl", kCFBooleanTrue)]);
            let st = VTCompressionSessionCreate(std::ptr::null(), w as i32, h as i32, AVC1, spec, std::ptr::null(), std::ptr::null(), on_output, &*out as *const Out as *mut c_void, &mut session);
            CFRelease(spec);
            if st != 0 || session.is_null() {
                return Err(format!("VideoToolbox session error {st}"));
            }
            let set = |k: &str, v: CFTypeRef| {
                let key = cfstr(k);
                let r = VTSessionSetProperty(session, key, v);
                CFRelease(key);
                r
            };
            set("RealTime", kCFBooleanTrue);
            set("AllowFrameReordering", kCFBooleanFalse);
            let profile = cfstr("H264_Baseline_AutoLevel");
            set("ProfileLevel", profile);
            CFRelease(profile);
            for (k, v) in [("AverageBitRate", (kbps * 1000) as i32), ("ExpectedFrameRate", fps as i32), ("MaxKeyFrameInterval", (fps * 5) as i32), ("MaxFrameDelayCount", 0)] {
                let n = cfnum(v);
                set(k, n);
                CFRelease(n);
            }
            let st = VTCompressionSessionPrepareToEncodeFrames(session);
            if st != 0 {
                VTCompressionSessionInvalidate(session);
                CFRelease(session);
                return Err(format!("VideoToolbox prepare error {st}"));
            }
        }
        // Find out whether the media engine is actually in use (for the debug log and the player).
        let hardware = unsafe {
            let key = cfstr("UsingHardwareAcceleratedVideoEncoder");
            let mut v: CFTypeRef = std::ptr::null();
            let r = VTSessionCopyProperty(session, key, std::ptr::null(), &mut v);
            CFRelease(key);
            let hw = r == 0 && v == kCFBooleanTrue;
            if !v.is_null() {
                CFRelease(v);
            }
            hw
        };
        Ok(Vt { session, out, w: w as usize, h: h as usize, fps, frame: 0, hardware })
    }
}

#[link(name = "VideoToolbox", kind = "framework")]
extern "C" {
    fn VTSessionCopyProperty(s: VTSession, key: CFStringRef, alloc: CFTypeRef, value: *mut CFTypeRef) -> OSStatus;
}

impl VideoEncoder for Vt {
    fn encode(&mut self, i420: &[u8], keyframe: bool) -> Result<Vec<u8>, String> {
        let (w, h) = (self.w, self.h);
        if i420.len() < w * h * 3 / 2 {
            return Err("short picture".into());
        }
        unsafe {
            let mut pb: CVPixelBufferRef = std::ptr::null_mut();
            if CVPixelBufferCreate(std::ptr::null(), w, h, NV12, std::ptr::null(), &mut pb) != 0 || pb.is_null() {
                return Err("CVPixelBufferCreate failed".into());
            }
            CVPixelBufferLockBaseAddress(pb, 0);
            let (y, ys) = (CVPixelBufferGetBaseAddressOfPlane(pb, 0), CVPixelBufferGetBytesPerRowOfPlane(pb, 0));
            let (c, cs) = (CVPixelBufferGetBaseAddressOfPlane(pb, 1), CVPixelBufferGetBytesPerRowOfPlane(pb, 1));
            for row in 0..h {
                std::ptr::copy_nonoverlapping(i420.as_ptr().add(row * w), y.add(row * ys), w);
            }
            let (u, v) = (&i420[w * h..w * h + w * h / 4], &i420[w * h + w * h / 4..]);
            for row in 0..h / 2 {
                let dst = std::slice::from_raw_parts_mut(c.add(row * cs), w);
                for x in 0..w / 2 {
                    dst[x * 2] = u[row * (w / 2) + x];
                    dst[x * 2 + 1] = v[row * (w / 2) + x];
                }
            }
            CVPixelBufferUnlockBaseAddress(pb, 0);
            let pts = CMTime { value: self.frame, timescale: self.fps as i32, flags: CMTIME_VALID, epoch: 0 };
            let dur = CMTime { value: 1, timescale: self.fps as i32, flags: CMTIME_VALID, epoch: 0 };
            self.frame += 1;
            let props = if keyframe { dict(&[("ForceKeyFrame", kCFBooleanTrue)]) } else { std::ptr::null() };
            let st = VTCompressionSessionEncodeFrame(self.session, pb, pts, dur, props, std::ptr::null_mut(), std::ptr::null_mut());
            if !props.is_null() {
                CFRelease(props);
            }
            CVPixelBufferRelease(pb);
            if st != 0 {
                return Err(format!("VideoToolbox encode error {st}"));
            }
            // No reordering and real-time mode: the picture is ready right away; collect it now.
            VTCompressionSessionCompleteFrames(self.session, pts);
        }
        if *self.out.errors.lock().unwrap() > 3 {
            return Err("VideoToolbox reported errors".into());
        }
        let frames = std::mem::take(&mut *self.out.frames.lock().unwrap());
        Ok(frames.concat())
    }

    fn set_kbps(&mut self, kbps: u32) -> bool {
        unsafe {
            let key = cfstr("AverageBitRate");
            let n = cfnum((kbps * 1000) as i32);
            let r = VTSessionSetProperty(self.session, key, n);
            CFRelease(key);
            CFRelease(n);
            r == 0
        }
    }

    fn name(&self) -> String {
        if self.hardware { "VideoToolbox (Mac media engine)".into() } else { "VideoToolbox (software)".into() }
    }

    fn hardware(&self) -> bool {
        self.hardware
    }
}

impl Drop for Vt {
    fn drop(&mut self) {
        unsafe {
            VTCompressionSessionCompleteFrames(self.session, CMTIME_INVALID);
            VTCompressionSessionInvalidate(self.session);
            CFRelease(self.session);
        }
    }
}
