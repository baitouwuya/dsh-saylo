//! Single-threaded, owning wrappers around the dynamically loaded C API.
mod abi;
mod loader;
mod vad;

use self::abi::*;
use crate::audio::RATE;
use crate::voiceprint::{DIM, MODEL, normalize};
use anyhow::{Context, Result, ensure};
pub(crate) use loader::Api;
use serde_json::{Value, json};
use std::ffi::{CStr, CString};
use std::path::Path;
use std::slice;
pub use vad::Vad;

struct Handle<'a, T> {
    api: &'a Api,
    ptr: *const T,
    destroy: unsafe extern "C" fn(*const T),
}

impl<T> Drop for Handle<'_, T> {
    fn drop(&mut self) {
        // SAFETY: own() pairs each non-null allocation with its C destructor.
        unsafe { (self.destroy)(self.ptr) }
    }
}

impl Api {
    /// `ptr` must be a fresh, uniquely owned result from this library, paired
    /// with its documented destructor. A null result owns nothing.
    unsafe fn own<T>(
        &self,
        ptr: *const T,
        destroy: unsafe extern "C" fn(*const T),
    ) -> Result<Handle<'_, T>> {
        ensure!(
            !ptr.is_null(),
            "sherpa-onnx returned null for {}",
            std::any::type_name::<T>()
        );
        Ok(Handle {
            api: self,
            ptr,
            destroy,
        })
    }

    // SAFETY: `ptr` is the owned result of a successful run or flush. Copy
    // before DestroyDenoisedAudio, including when a later validation fails.
    unsafe fn audio(&self, ptr: *const DenoisedAudio) -> Result<Vec<f32>> {
        let audio = unsafe { self.own(ptr, self.destroy_audio)? };
        let data = unsafe { &*audio.ptr };
        if data.n == 0 {
            return Ok(Vec::new());
        }
        ensure!(
            data.sample_rate == RATE && data.n > 0 && !data.samples.is_null(),
            "Invalid denoised audio"
        );
        Ok(unsafe { slice::from_raw_parts(data.samples, data.n as usize) }.to_vec())
    }
}

struct Denoisers<'a> {
    offline: Handle<'a, Offline>,
    online: Handle<'a, Online>,
}

impl<'a> Denoisers<'a> {
    fn new(api: &'a Api, path: &CStr) -> Result<Self> {
        let config = DenoiserConfig {
            model: DenoiserModel {
                gtcrn: Gtcrn {
                    model: path.as_ptr(),
                },
                num_threads: 2,
                debug: 0,
                provider: c"cpu".as_ptr(),
                dpdfnet: DpdfNet::default(),
                voxlock: VoxLock::default(),
            },
        };
        // SAFETY: the constructors copy the config, including its strings.
        unsafe {
            Ok(Self {
                offline: api.own((api.create_offline)(&config), api.destroy_offline)?,
                online: api.own((api.create_online)(&config), api.destroy_online)?,
            })
        }
    }
}

pub struct Speaker<'a>(Handle<'a, Extractor>);

impl<'a> Speaker<'a> {
    fn new(api: &'a Api, path: &CStr) -> Result<Self> {
        let config = SpeakerConfig {
            model: path.as_ptr(),
            num_threads: 2,
            debug: 0,
            provider: c"cpu".as_ptr(),
        };
        // SAFETY: check the model's actual output width before ever reading it.
        unsafe {
            let handle = api.own((api.create_extractor)(&config), api.destroy_extractor)?;
            ensure!(
                (api.dim)(handle.ptr) == DIM as i32,
                "Expected {DIM}-dimensional CAM++ embeddings"
            );
            Ok(Self(handle))
        }
    }

    pub fn embedding(&self, samples: &[f32]) -> Result<Vec<f32>> {
        let api = self.0.api;
        let extractor = self.0.ptr;
        // SAFETY: input lives through compute; the stream and embedding are
        // independently owned and released in reverse order on every exit.
        unsafe {
            let stream = api.own((api.create_stream)(extractor), api.destroy_stream)?;
            (api.accept)(
                stream.ptr,
                RATE,
                samples.as_ptr(),
                samples.len().try_into()?,
            );
            (api.input_finished)(stream.ptr);
            ensure!(
                (api.ready)(extractor, stream.ptr) != 0,
                "Not enough speech for CAM++"
            );
            let embedding = api.own((api.compute)(extractor, stream.ptr), api.destroy_embedding)?;
            let mut values = slice::from_raw_parts(embedding.ptr, DIM).to_vec();
            normalize(&mut values)?;
            Ok(values)
        }
    }
}

pub struct Models<'a> {
    installed: bool,
    missing: Vec<&'static str>,
    denoisers: Option<Denoisers<'a>>,
    pub offline_vad: Option<Vad<'a>>,
    pub live_vad: Option<Vad<'a>>,
    pub speaker: Option<Speaker<'a>>,
}

impl<'a> Models<'a> {
    pub fn load(api: Option<&'a Api>, dir: &Path) -> Self {
        let mut missing = vec![];
        let mut path = |name, file: &str| {
            let path = dir.join(file);
            if !path.is_file() {
                missing.push(name);
                return None;
            }
            Some((api?, path))
        };
        let denoisers = load(path("denoiser", "gtcrn_simple.onnx"), Denoisers::new);
        // Offline requests may arrive between live chunks; do not reset the
        // live Silero state when processing a WAV or enrolling a sample.
        let (offline_vad, live_vad) = load(path("vad", "silero_vad.onnx"), |api, model| {
            Ok((Vad::new(api, model)?, Vad::new(api, model)?))
        })
        .unzip();
        let speaker = load(path("speaker", MODEL), Speaker::new);
        Self {
            installed: api.is_some(),
            missing,
            denoisers,
            offline_vad,
            live_vad,
            speaker,
        }
    }

    pub fn availability(&self) -> Value {
        let denoiser = self.denoisers.is_some();
        let vad = self.live_vad.is_some();
        let speaker = self.speaker.is_some();
        json!({
            "sherpaInstalled": self.installed, "missingModels": self.missing,
            "denoiserReady": denoiser, "vadReady": vad, "speakerReady": speaker,
            "noiseFilterReady": denoiser || vad, "voiceprintReady": vad && speaker,
        })
    }

    pub fn offline(&self, samples: Vec<f32>) -> Result<Vec<f32>> {
        let Some(den) = &self.denoisers else {
            return Ok(samples);
        };
        if samples.is_empty() {
            return Ok(samples);
        }
        let h = &den.offline;
        // SAFETY: synchronous input; the returned allocation belongs to us.
        unsafe {
            let out = (h.api.offline_run)(h.ptr, samples.as_ptr(), samples.len().try_into()?, RATE);
            h.api.audio(out)
        }
    }

    pub fn reset_online(&mut self) {
        if let Some(den) = &self.denoisers {
            let h = &den.online;
            unsafe { (h.api.online_reset)(h.ptr) };
        }
    }

    pub fn online(&mut self, samples: Vec<f32>, finish: bool) -> Result<Vec<f32>> {
        let Some(den) = &self.denoisers else {
            return Ok(samples);
        };
        let h = &den.online;
        let mut clean = Vec::new();
        // SAFETY: exclusive online session; NULL is documented buffering,
        // not permission to substitute raw samples and duplicate them later.
        unsafe {
            if !samples.is_empty() {
                let out =
                    (h.api.online_run)(h.ptr, samples.as_ptr(), samples.len().try_into()?, RATE);
                if !out.is_null() {
                    clean = h.api.audio(out)?;
                }
            }
            if finish {
                let tail = (h.api.online_flush)(h.ptr);
                if !tail.is_null() {
                    clean.extend(h.api.audio(tail)?);
                }
            }
        }
        Ok(clean)
    }
}

fn load<'a, T>(
    source: Option<(&'a Api, std::path::PathBuf)>,
    create: impl FnOnce(&'a Api, &CStr) -> Result<T>,
) -> Option<T> {
    let (api, path) = source?;
    let result = path
        .to_str()
        .context("Model path must be UTF-8")
        .and_then(|s| Ok(CString::new(s)?))
        .and_then(|s| create(api, &s));
    match result {
        Ok(model) => Some(model),
        Err(e) => {
            eprintln!("{}: {e}", path.display());
            None
        }
    }
}
