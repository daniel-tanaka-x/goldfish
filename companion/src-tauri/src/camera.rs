//! Webcam QR reader. Capture happens in Rust, not in the webview: WebKitGTK's
//! getUserMedia is unreliable. Linux reads V4L2 directly: YUYV frames carry the
//! grey image the QR decoder wants in every other byte, so no conversion.
//! macOS (fork) reads AVFoundation through nokhwa, decoded to grey.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::JoinHandle;

#[cfg(target_os = "linux")]
use v4l::{buffer::Type, io::traits::CaptureStream, prelude::*, video::Capture, FourCC};

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::Serialize;

use crate::Res;

/// What the page shows of the camera: a half-size grey frame (base64, one
/// byte a pixel) and the outline of each QR code found in it, `read` once
/// its content was decoded.
#[derive(Serialize, Clone)]
pub struct Preview {
    pub width: usize,
    pub height: usize,
    pub grey: String,
    pub codes: Vec<Outline>,
}

#[derive(Serialize, Clone)]
pub struct Outline {
    pub corners: [(i32, i32); 4],
    pub read: bool,
}

/// About 10 previews a second: enough to aim the camera by, and cheap.
const PREVIEW_EVERY: std::time::Duration = std::time::Duration::from_millis(100);

/// What a person can do about a camera that won't open.
#[cfg(target_os = "linux")]
fn camera_error(device: &str, e: &std::io::Error) -> String {
    match e.raw_os_error() {
        Some(16) => "The camera is in use by another app. Close that app and try again.".into(),
        Some(2) | Some(19) => format!("No camera at {device}. Plug one in, or set GOLDFISH_CAMERA to another device."),
        Some(13) => format!("No permission to use {device}. Add your user to the video group and log in again."),
        _ => format!("The camera at {device} didn't open ({e})."),
    }
}

/// One grey frame: find the QR codes in it, pass on new text and, now and
/// then, a half-size preview. `luma(x, y)` reads a pixel. True: stop.
fn scan_frame(
    w: usize,
    h: usize,
    luma: impl Fn(usize, usize) -> u8,
    last: &mut String,
    last_preview: &mut std::time::Instant,
    on_text: &mut impl FnMut(String) -> bool,
    on_preview: &mut impl FnMut(Preview),
) -> bool {
    let mut img = rqrr::PreparedImage::prepare_from_greyscale(w, h, |x, y| luma(x, y));
    let mut codes = vec![];
    let mut found = None;
    for grid in img.detect_grids() {
        let decoded = grid.decode().ok().map(|(_, text)| text);
        codes.push(Outline {
            corners: grid.bounds.map(|p| (p.x / 2, p.y / 2)),
            read: decoded.is_some(),
        });
        if let Some(text) = decoded {
            if text != *last && found.is_none() {
                found = Some(text);
            }
        }
    }
    if last_preview.elapsed() >= PREVIEW_EVERY {
        *last_preview = std::time::Instant::now();
        let (pw, ph) = (w / 2, h / 2);
        let mut grey = Vec::with_capacity(pw * ph);
        for y in 0..ph {
            grey.extend((0..pw).map(|x| luma(2 * x, 2 * y)));
        }
        on_preview(Preview { width: pw, height: ph, grey: B64.encode(grey), codes });
    }
    if let Some(text) = found {
        *last = text.clone();
        return on_text(text);
    }
    false
}

/// Linux: `device` is a V4L2 path such as /dev/video0.
#[cfg(target_os = "linux")]
fn run(
    device: String,
    stop_flag: Arc<AtomicBool>,
    ready_tx: mpsc::Sender<Res<()>>,
    mut on_text: impl FnMut(String) -> bool,
    mut on_preview: impl FnMut(Preview),
) {
    let opened = (|| -> std::io::Result<_> {
        let dev = Device::with_path(&device)?;
        let mut fmt = dev.format()?;
        fmt.width = 640;
        fmt.height = 480;
        fmt.fourcc = FourCC::new(b"YUYV");
        let fmt = dev.set_format(&fmt)?;
        Ok((dev, fmt))
    })();
    let (dev, fmt) = match opened {
        Ok(v) => v,
        Err(e) => return drop(ready_tx.send(Err(camera_error(&device, &e)))),
    };
    if fmt.fourcc != FourCC::new(b"YUYV") {
        return drop(ready_tx.send(Err(format!(
            "This camera doesn't give the picture format the companion reads (YUYV, it offers {}). Try another one with GOLDFISH_CAMERA.",
            fmt.fourcc
        ))));
    }
    let mut stream = match MmapStream::with_buffers(&dev, Type::VideoCapture, 4) {
        Ok(s) => s,
        Err(e) => return drop(ready_tx.send(Err(camera_error(&device, &e)))),
    };
    let _ = ready_tx.send(Ok(()));
    let (w, h, stride) = (fmt.width as usize, fmt.height as usize, fmt.stride as usize);
    let mut last = String::new();
    let mut last_preview = std::time::Instant::now() - PREVIEW_EVERY;
    while !stop_flag.load(Ordering::Relaxed) {
        let Ok((buf, _)) = stream.next() else { break };
        if buf.len() < h * stride {
            continue;
        }
        let luma = |x: usize, y: usize| buf[y * stride + 2 * x];
        if scan_frame(w, h, luma, &mut last, &mut last_preview, &mut on_text, &mut on_preview) {
            return;
        }
    }
}

/// macOS: `device` is the camera's number, 0 for the built-in one (a path
/// such as the Linux default counts as 0). The first use asks for camera
/// access; the app's Info.plist says why.
#[cfg(target_os = "macos")]
fn run(
    device: String,
    stop_flag: Arc<AtomicBool>,
    ready_tx: mpsc::Sender<Res<()>>,
    mut on_text: impl FnMut(String) -> bool,
    mut on_preview: impl FnMut(Preview),
) {
    use nokhwa::pixel_format::LumaFormat;
    use nokhwa::utils::{CameraIndex, FrameFormat, RequestedFormat, RequestedFormatType, Resolution};

    if !nokhwa::nokhwa_check() {
        let (tx, rx) = mpsc::channel::<bool>();
        nokhwa::nokhwa_initialize(move |granted| {
            let _ = tx.send(granted);
        });
        let granted = rx.recv_timeout(std::time::Duration::from_secs(120)).unwrap_or(false);
        if !granted {
            return drop(ready_tx.send(Err(
                "No permission to use the camera. Allow Dove in System Settings > Privacy & Security > Camera, then try again.".into(),
            )));
        }
    }
    let index = device.parse::<u32>().unwrap_or(0);
    // Uncompressed formats only: MJPEG would need nokhwa's JPEG decoder.
    const FORMATS: &[FrameFormat] = &[FrameFormat::NV12, FrameFormat::YUYV, FrameFormat::GRAY];
    let format =
        RequestedFormat::with_formats(RequestedFormatType::HighestResolution(Resolution::new(640, 480)), FORMATS);
    let mut cam = match nokhwa::Camera::new(CameraIndex::Index(index), format) {
        Ok(c) => c,
        Err(e) => {
            return drop(ready_tx.send(Err(format!(
                "Camera {index} didn't open ({e}). Close other apps using it, or set GOLDFISH_CAMERA to another number."
            ))))
        }
    };
    if let Err(e) = cam.open_stream() {
        return drop(ready_tx.send(Err(format!("Camera {index} didn't start ({e})."))));
    }
    let _ = ready_tx.send(Ok(()));
    let mut last = String::new();
    let mut last_preview = std::time::Instant::now() - PREVIEW_EVERY;
    while !stop_flag.load(Ordering::Relaxed) {
        let Ok(frame) = cam.frame() else { break };
        let Ok(img) = frame.decode_image::<LumaFormat>() else { continue };
        let (w, h) = (img.width() as usize, img.height() as usize);
        let raw = img.as_raw();
        if raw.len() < w * h {
            continue;
        }
        let luma = |x: usize, y: usize| raw[y * w + x];
        if scan_frame(w, h, luma, &mut last, &mut last_preview, &mut on_text, &mut on_preview) {
            break;
        }
    }
    let _ = cam.stop_stream();
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn run(
    _device: String,
    _stop_flag: Arc<AtomicBool>,
    ready_tx: mpsc::Sender<Res<()>>,
    _on_text: impl FnMut(String) -> bool,
    _on_preview: impl FnMut(Preview),
) {
    let _ = ready_tx.send(Err("The camera works on Linux and macOS only.".into()));
}

pub struct Camera {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Camera {
    /// Opens `device` and reads QR codes until stopped. `on_text` gets each
    /// QR whose content differs from the last one; returning true stops.
    /// `on_preview` gets a picture of what the camera sees, ~10 times a second.
    pub fn start(
        device: &str,
        on_text: impl FnMut(String) -> bool + Send + 'static,
        on_preview: impl FnMut(Preview) + Send + 'static,
    ) -> Res<Camera> {
        let stop = Arc::new(AtomicBool::new(false));
        let (ready_tx, ready_rx) = mpsc::channel::<Res<()>>();
        let device = device.to_string();
        let stop_flag = stop.clone();
        let thread = std::thread::spawn(move || run(device, stop_flag, ready_tx, on_text, on_preview));
        ready_rx.recv().map_err(|e| e.to_string())??;
        Ok(Camera { stop, thread: Some(thread) })
    }
}

impl Drop for Camera {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            if t.thread().id() != std::thread::current().id() {
                let _ = t.join();
            }
        }
    }
}
