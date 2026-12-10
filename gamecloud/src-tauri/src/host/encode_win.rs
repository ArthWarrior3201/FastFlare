//! H.264 on the graphics card through Media Foundation. GPU makers ship their encoders as Media
//! Foundation transforms: NVIDIA (NVENC), AMD (AMF/VCE) and Intel (Quick Sync, integrated GPUs
//! included). Each candidate is tried in Windows' preferred order and must encode a few test
//! pictures before it is used; if none works, Windows' own software encoder is tried, then the
//! caller falls back to OpenH264.
use super::encode::{i420_to_nv12, VideoEncoder};
use std::mem::ManuallyDrop;
use std::time::{Duration, Instant};
use windows::core::{Interface, GUID, HRESULT, PCSTR};
use windows::Win32::Foundation::{HMODULE, VARIANT_FALSE, VARIANT_TRUE};
use windows::Win32::System::Variant::{VARIANT, VARIANT_0, VARIANT_0_0, VARIANT_0_0_0, VT_BOOL, VT_UI4};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::{D3D11CreateDevice, ID3D11Device, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_SDK_VERSION};
use windows::Win32::Graphics::Direct3D10::ID3D10Multithread;
use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIAdapter, IDXGIFactory1};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, COINIT_MULTITHREADED};

pub struct Mf {
    mft: IMFTransform,
    events: Option<IMFMediaEventGenerator>,
    codec: Option<ICodecAPI>,
    _dm: Option<IMFDXGIDeviceManager>,
    w: usize,
    h: usize,
    fps: u32,
    frame: i64,
    need_input: u32,
    out_size: u32,
    makes_samples: bool,
    name: String,
    hardware: bool,
    nv12: Vec<u8>,
}

// Media Foundation transforms are free-threaded (MTA); this one is only used from the encoding thread.
unsafe impl Send for Mf {}

/// Media Foundation, loaded at run time: Windows "N" editions don't have it, and Blaze must still
/// start there (it then uses the CPU encoder).
struct Api {
    enum_ex: unsafe extern "system" fn(GUID, u32, *const MFT_REGISTER_TYPE_INFO, *const MFT_REGISTER_TYPE_INFO, *mut *mut Option<IMFActivate>, *mut u32) -> HRESULT,
    media_type: unsafe extern "system" fn(*mut Option<IMFMediaType>) -> HRESULT,
    sample: unsafe extern "system" fn(*mut Option<IMFSample>) -> HRESULT,
    buffer: unsafe extern "system" fn(u32, *mut Option<IMFMediaBuffer>) -> HRESULT,
    device_manager: unsafe extern "system" fn(*mut u32, *mut Option<IMFDXGIDeviceManager>) -> HRESULT,
}

fn api() -> Option<&'static Api> {
    static API: std::sync::OnceLock<Option<Api>> = std::sync::OnceLock::new();
    API.get_or_init(|| unsafe {
        let lib = LoadLibraryW(windows::core::w!("mfplat.dll")).ok()?;
        let f = |name: &[u8]| GetProcAddress(lib, PCSTR(name.as_ptr()));
        let startup: unsafe extern "system" fn(u32, u32) -> HRESULT = std::mem::transmute(f(b"MFStartup\0")?);
        let api = Api {
            enum_ex: std::mem::transmute(f(b"MFTEnumEx\0")?),
            media_type: std::mem::transmute(f(b"MFCreateMediaType\0")?),
            sample: std::mem::transmute(f(b"MFCreateSample\0")?),
            buffer: std::mem::transmute(f(b"MFCreateMemoryBuffer\0")?),
            device_manager: std::mem::transmute(f(b"MFCreateDXGIDeviceManager\0")?),
        };
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        startup(0x0002_0070, 0).ok().ok()?; // MF_VERSION, MFSTARTUP_FULL
        Some(api)
    })
    .as_ref()
}

fn new_media_type() -> windows::core::Result<IMFMediaType> {
    let a = api().ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_NOTIMPL))?;
    let mut t = None;
    unsafe { (a.media_type)(&mut t).ok()? };
    t.ok_or_else(|| windows::Win32::Foundation::E_POINTER.into())
}

fn new_sample() -> Result<IMFSample, String> {
    let a = api().ok_or("Media Foundation missing")?;
    let mut s = None;
    unsafe { (a.sample)(&mut s).ok().map_err(|e| e.to_string())? };
    s.ok_or_else(|| "no sample".into())
}

fn new_buffer(len: u32) -> Result<IMFMediaBuffer, String> {
    let a = api().ok_or("Media Foundation missing")?;
    let mut b = None;
    unsafe { (a.buffer)(len, &mut b).ok().map_err(|e| e.to_string())? };
    b.ok_or_else(|| "no buffer".into())
}

/// The encoders Windows offers for NV12 to H.264, best first.
fn candidates(flags: MFT_ENUM_FLAG) -> Vec<IMFActivate> {
    let input = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: MFVideoFormat_NV12 };
    let output = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: MFVideoFormat_H264 };
    let mut list: *mut Option<IMFActivate> = std::ptr::null_mut();
    let mut n = 0u32;
    let mut out = Vec::new();
    let Some(a) = api() else { return out };
    unsafe {
        if (a.enum_ex)(MFT_CATEGORY_VIDEO_ENCODER, flags.0 as u32, &input, &output, &mut list, &mut n).is_ok() && !list.is_null() {
            for i in 0..n as usize {
                if let Some(a) = (*list.add(i)).take() {
                    out.push(a);
                }
            }
            CoTaskMemFree(Some(list as *const _));
        }
    }
    out
}

/// A Direct3D 11 device on the GPU the encoder belongs to, shared with it through a device manager
/// (Intel and AMD encoders need one).
unsafe fn device_manager(a: &IMFActivate) -> Option<IMFDXGIDeviceManager> {
    let luid = a.GetUINT64(&MFT_ENUM_ADAPTER_LUID).ok();
    let adapter: Option<IDXGIAdapter> = luid.and_then(|l| {
        let f: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
        let mut i = 0;
        while let Ok(ad) = f.EnumAdapters1(i) {
            if let Ok(d) = ad.GetDesc1() {
                let v = ((d.AdapterLuid.HighPart as u32 as u64) << 32) | d.AdapterLuid.LowPart as u64;
                if v == l {
                    return ad.cast().ok();
                }
            }
            i += 1;
        }
        None
    });
    let mut dev: Option<ID3D11Device> = None;
    D3D11CreateDevice(adapter.as_ref(), D3D_DRIVER_TYPE_UNKNOWN, HMODULE::default(), D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT, None, D3D11_SDK_VERSION, Some(&mut dev), None, None).ok()?;
    let dev = dev?;
    if let Ok(mt) = dev.cast::<ID3D10Multithread>() {
        let _ = mt.SetMultithreadProtected(true);
    }
    let mut token = 0u32;
    let mut dm: Option<IMFDXGIDeviceManager> = None;
    (api()?.device_manager)(&mut token, &mut dm).ok().ok()?;
    let dm = dm?;
    dm.ResetDevice(&dev, token).ok()?;
    Some(dm)
}

fn media_type(sub: &GUID, w: u32, h: u32, fps: u32, kbps: u32, profile: Option<u32>) -> windows::core::Result<IMFMediaType> {
    unsafe {
        let t = new_media_type()?;
        t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        t.SetGUID(&MF_MT_SUBTYPE, sub)?;
        t.SetUINT64(&MF_MT_FRAME_SIZE, ((w as u64) << 32) | h as u64)?;
        t.SetUINT64(&MF_MT_FRAME_RATE, ((fps as u64) << 32) | 1)?;
        t.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1u64 << 32) | 1)?;
        t.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        if *sub == MFVideoFormat_H264 {
            t.SetUINT32(&MF_MT_AVG_BITRATE, kbps * 1000)?;
            if let Some(p) = profile {
                t.SetUINT32(&MF_MT_MPEG2_PROFILE, p)?;
            }
        }
        Ok(t)
    }
}

/// A VARIANT holding a number or a yes/no, for encoder settings.
fn var_u32(v: u32) -> VARIANT {
    VARIANT { Anonymous: VARIANT_0 { Anonymous: ManuallyDrop::new(VARIANT_0_0 { vt: VT_UI4, wReserved1: 0, wReserved2: 0, wReserved3: 0, Anonymous: VARIANT_0_0_0 { ulVal: v } }) } }
}
fn var_bool(v: bool) -> VARIANT {
    VARIANT { Anonymous: VARIANT_0 { Anonymous: ManuallyDrop::new(VARIANT_0_0 { vt: VT_BOOL, wReserved1: 0, wReserved2: 0, wReserved3: 0, Anonymous: VARIANT_0_0_0 { boolVal: if v { VARIANT_TRUE } else { VARIANT_FALSE } } }) } }
}

fn set(codec: &ICodecAPI, key: &GUID, v: VARIANT) {
    unsafe {
        let _ = codec.SetValue(key, &v);
    }
}

impl Mf {
    pub fn new(w: u32, h: u32, fps: u32, kbps: u32) -> Result<Mf, String> {
        if api().is_none() {
            return Err("Media Foundation is not installed (Windows N edition?)".into());
        }
        let mut tried = Vec::new();
        let hw = candidates(MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER);
        for a in &hw {
            match Mf::open(a, true, w, h, fps, kbps) {
                Ok(e) => return Ok(e),
                Err(e) => tried.push(e),
            }
        }
        // No working graphics card encoder: Windows' own encoder still beats OpenH264 on speed.
        for a in candidates(MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER) {
            match Mf::open(&a, false, w, h, fps, kbps) {
                Ok(e) => return Ok(e),
                Err(e) => tried.push(e),
            }
        }
        Err(if tried.is_empty() { "no Media Foundation H.264 encoder".into() } else { tried.join("; ") })
    }

    fn open(a: &IMFActivate, hardware: bool, w: u32, h: u32, fps: u32, kbps: u32) -> Result<Mf, String> {
        let name = unsafe {
            let mut p = windows::core::PWSTR::null();
            let mut n = 0u32;
            if a.GetAllocatedString(&MFT_FRIENDLY_NAME_Attribute, &mut p, &mut n).is_ok() && !p.is_null() {
                let s = p.to_string().unwrap_or_default();
                CoTaskMemFree(Some(p.0 as *const _));
                s
            } else {
                "Media Foundation encoder".into()
            }
        };
        let fail = |what: &str, e: windows::core::Error| format!("{name}: {what} ({e})");
        unsafe {
            let mft: IMFTransform = a.ActivateObject().map_err(|e| fail("activate", e))?;
            let attrs = mft.GetAttributes().ok();
            let is_async = attrs.as_ref().and_then(|at| at.GetUINT32(&MF_TRANSFORM_ASYNC).ok()).unwrap_or(0) != 0;
            if let Some(at) = &attrs {
                if is_async {
                    let _ = at.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1);
                }
                let _ = at.SetUINT32(&MF_LOW_LATENCY, 1);
            }
            let dm = if hardware { device_manager(a) } else { None };
            if let Some(dm) = &dm {
                let _ = mft.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, dm.as_raw() as usize);
            }
            // Output first, then input (encoders require this order). Baseline profile matches what
            // browsers are offered; some encoders only take Main, so retry without a profile.
            let out_ok = [Some(66u32), Some(77), None].into_iter().any(|p| media_type(&MFVideoFormat_H264, w, h, fps, kbps, p).map(|t| mft.SetOutputType(0, &t, 0).is_ok()).unwrap_or(false));
            if !out_ok {
                return Err(format!("{name}: output type refused"));
            }
            let t = media_type(&MFVideoFormat_NV12, w, h, fps, kbps, None).map_err(|e| fail("input type", e))?;
            mft.SetInputType(0, &t, 0).map_err(|e| fail("input type", e))?;
            let codec = mft.cast::<ICodecAPI>().ok();
            if let Some(c) = &codec {
                set(c, &CODECAPI_AVLowLatencyMode, var_bool(true));
                set(c, &CODECAPI_AVEncCommonRateControlMode, var_u32(eAVEncCommonRateControlMode_CBR.0 as u32));
                set(c, &CODECAPI_AVEncCommonMeanBitRate, var_u32(kbps * 1000));
                set(c, &CODECAPI_AVEncMPVGOPSize, var_u32(fps * 5));
                set(c, &CODECAPI_AVEncMPVDefaultBPictureCount, var_u32(0u32));
                set(c, &CODECAPI_AVEncCommonQualityVsSpeed, var_u32(0u32)); // fastest
            }
            let info = mft.GetOutputStreamInfo(0).map_err(|e| fail("stream info", e))?;
            let makes_samples = info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32 | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES.0 as u32) != 0;
            let _ = mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
            let _ = mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
            let events = if is_async { Some(mft.cast::<IMFMediaEventGenerator>().map_err(|e| fail("events", e))?) } else { None };
            let mut enc = Mf {
                mft,
                events,
                codec,
                _dm: dm,
                w: w as usize,
                h: h as usize,
                fps,
                frame: 0,
                need_input: 0,
                out_size: info.cbSize.max((w * h * 3 / 2).max(1 << 16)),
                makes_samples,
                name: name.clone(),
                hardware,
                nv12: Vec::new(),
            };
            // Prove it works: a few grey pictures must come out as H.264.
            let grey = vec![128u8; (w * h * 3 / 2) as usize];
            let mut got = 0usize;
            for i in 0..6 {
                got += enc.encode(&grey, i == 0).map_err(|e| format!("{name}: test picture: {e}"))?.len();
            }
            if got == 0 {
                return Err(format!("{name}: no output for test pictures"));
            }
            enc.frame = 0;
            Ok(enc)
        }
    }

    /// Takes everything the encoder has ready.
    unsafe fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), String> {
        loop {
            let sample = if self.makes_samples {
                None
            } else {
                let s = new_sample()?;
                let b = new_buffer(self.out_size)?;
                s.AddBuffer(&b).map_err(|e| e.to_string())?;
                Some(s)
            };
            let mut buf = [MFT_OUTPUT_DATA_BUFFER { dwStreamID: 0, pSample: ManuallyDrop::new(sample), dwStatus: 0, pEvents: ManuallyDrop::new(None) }];
            let mut status = 0u32;
            let r = self.mft.ProcessOutput(0, &mut buf, &mut status);
            let sample = ManuallyDrop::take(&mut buf[0].pSample);
            drop(ManuallyDrop::take(&mut buf[0].pEvents));
            match r {
                Ok(()) => {
                    if let Some(s) = sample {
                        let b = s.ConvertToContiguousBuffer().map_err(|e| e.to_string())?;
                        let mut p = std::ptr::null_mut();
                        let mut len = 0u32;
                        b.Lock(&mut p, None, Some(&mut len)).map_err(|e| e.to_string())?;
                        out.extend_from_slice(std::slice::from_raw_parts(p, len as usize));
                        let _ = b.Unlock();
                    }
                    if self.events.is_some() {
                        return Ok(()); // async encoders announce each output separately
                    }
                }
                Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(()),
                Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                    // The encoder changed its output format: accept what it now offers.
                    let t = self.mft.GetOutputAvailableType(0, 0).map_err(|e| e.to_string())?;
                    self.mft.SetOutputType(0, &t, 0).map_err(|e| e.to_string())?;
                }
                Err(e) => return Err(e.to_string()),
            }
        }
    }

    /// Async (hardware) encoders say when they want input and when output is ready.
    unsafe fn pump(&mut self, until_input: bool, out: &mut Vec<u8>, wait: Duration) -> Result<(), String> {
        let Some(ev) = self.events.clone() else { return Ok(()) };
        let end = Instant::now() + wait;
        loop {
            if until_input && self.need_input > 0 {
                return Ok(());
            }
            match ev.GetEvent(MF_EVENT_FLAG_NO_WAIT) {
                Ok(e) => {
                    let t = e.GetType().map_err(|e| e.to_string())?;
                    if t == METransformNeedInput.0 as u32 {
                        self.need_input += 1;
                    } else if t == METransformHaveOutput.0 as u32 {
                        self.drain(out)?;
                        if !until_input {
                            return Ok(());
                        }
                    }
                }
                Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => {
                    if Instant::now() > end {
                        return if until_input { Err("encoder stopped asking for pictures".into()) } else { Ok(()) };
                    }
                    std::thread::sleep(Duration::from_micros(300));
                }
                Err(e) => return Err(e.to_string()),
            }
        }
    }
}

impl VideoEncoder for Mf {
    fn encode(&mut self, i420: &[u8], keyframe: bool) -> Result<Vec<u8>, String> {
        let mut out = Vec::new();
        unsafe {
            self.pump(true, &mut out, Duration::from_millis(500))?;
            if keyframe {
                if let Some(c) = &self.codec {
                    set(c, &CODECAPI_AVEncVideoForceKeyFrame, var_u32(1u32));
                }
            }
            let mut nv12 = std::mem::take(&mut self.nv12);
            i420_to_nv12(i420, self.w, self.h, &mut nv12);
            let b = new_buffer(nv12.len() as u32)?;
            let mut p = std::ptr::null_mut();
            b.Lock(&mut p, None, None).map_err(|e| e.to_string())?;
            std::ptr::copy_nonoverlapping(nv12.as_ptr(), p, nv12.len());
            let _ = b.Unlock();
            b.SetCurrentLength(nv12.len() as u32).map_err(|e| e.to_string())?;
            self.nv12 = nv12;
            let s = new_sample()?;
            s.AddBuffer(&b).map_err(|e| e.to_string())?;
            let dur = 10_000_000i64 / self.fps as i64;
            s.SetSampleTime(self.frame * dur).map_err(|e| e.to_string())?;
            s.SetSampleDuration(dur).map_err(|e| e.to_string())?;
            self.frame += 1;
            self.mft.ProcessInput(0, &s, 0).map_err(|e| e.to_string())?;
            if self.events.is_some() {
                self.need_input = self.need_input.saturating_sub(1);
                // Low-latency encoders hand the picture back within a few milliseconds.
                self.pump(false, &mut out, Duration::from_millis(40))?;
            } else {
                self.drain(&mut out)?;
            }
        }
        Ok(out)
    }

    fn set_kbps(&mut self, kbps: u32) -> bool {
        match &self.codec {
            Some(c) => unsafe { c.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &var_u32(kbps * 1000)).is_ok() },
            None => false,
        }
    }

    fn name(&self) -> String {
        self.name.clone()
    }

    fn hardware(&self) -> bool {
        self.hardware
    }
}

impl Drop for Mf {
    fn drop(&mut self) {
        unsafe {
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            if let Some(e) = &self.events {
                if let Ok(s) = e.cast::<IMFShutdown>() {
                    let _ = s.Shutdown();
                }
            }
        }
    }
}
