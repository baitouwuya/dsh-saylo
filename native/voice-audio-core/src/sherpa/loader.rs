use super::abi::*;
use anyhow::{Result, ensure};
use libloading::Library;
use std::env;
use std::ffi::{CStr, c_char};
use std::path::{Path, PathBuf};

// Each function pointer stays private to this module's parent. Every native
// handle borrows Api, so no destructor can outlive the loaded library.
macro_rules! functions {
    ($($name:ident: $symbol:literal ($($arg:ty),*) $(-> $out:ty)?;)+) => {
        pub(crate) struct Api {
            _lib: Library,
            $(pub(super) $name: unsafe extern "C" fn($($arg),*) $(-> $out)?,)+
        }
        impl Api {
            fn bind(lib: Library) -> Result<Self> {
                // SAFETY: this is the version query's stable no-argument ABI.
                // Do not call any config-dependent symbol before matching it.
                unsafe {
                    let version = lib.get::<unsafe extern "C" fn() -> *const c_char>(b"SherpaOnnxGetVersionStr")?();
                    ensure!(!version.is_null(), "Missing sherpa-onnx version");
                    let version = CStr::from_ptr(version);
                    ensure!(version == c"2.0.4", "Expected sherpa-onnx 2.0.4, found {version:?}");
                    Ok(Self {
                        $($name: *lib.get(concat!("SherpaOnnx", $symbol).as_bytes())?,)+
                        _lib: lib,
                    })
                }
            }
        }
    }
}

functions! {
    create_offline: "CreateOfflineSpeechDenoiser" (*const DenoiserConfig) -> *const Offline;
    destroy_offline: "DestroyOfflineSpeechDenoiser" (*const Offline);
    offline_run: "OfflineSpeechDenoiserRun" (*const Offline, *const f32, i32, i32) -> *const DenoisedAudio;
    create_online: "CreateOnlineSpeechDenoiser" (*const DenoiserConfig) -> *const Online;
    destroy_online: "DestroyOnlineSpeechDenoiser" (*const Online);
    online_reset: "OnlineSpeechDenoiserReset" (*const Online);
    online_run: "OnlineSpeechDenoiserRun" (*const Online, *const f32, i32, i32) -> *const DenoisedAudio;
    online_flush: "OnlineSpeechDenoiserFlush" (*const Online) -> *const DenoisedAudio;
    destroy_audio: "DestroyDenoisedAudio" (*const DenoisedAudio);

    create_vad: "CreateVoiceActivityDetector" (*const VadConfig, f32) -> *const Detector;
    destroy_vad: "DestroyVoiceActivityDetector" (*const Detector);
    vad_reset: "VoiceActivityDetectorReset" (*const Detector);
    vad_accept: "VoiceActivityDetectorAcceptWaveform" (*const Detector, *const f32, i32);
    vad_detected: "VoiceActivityDetectorDetected" (*const Detector) -> i32;
    vad_empty: "VoiceActivityDetectorEmpty" (*const Detector) -> i32;
    vad_front: "VoiceActivityDetectorFront" (*const Detector) -> *const SpeechSegment;
    vad_pop: "VoiceActivityDetectorPop" (*const Detector);
    vad_flush: "VoiceActivityDetectorFlush" (*const Detector);
    destroy_segment: "DestroySpeechSegment" (*const SpeechSegment);

    create_extractor: "CreateSpeakerEmbeddingExtractor" (*const SpeakerConfig) -> *const Extractor;
    destroy_extractor: "DestroySpeakerEmbeddingExtractor" (*const Extractor);
    dim: "SpeakerEmbeddingExtractorDim" (*const Extractor) -> i32;
    create_stream: "SpeakerEmbeddingExtractorCreateStream" (*const Extractor) -> *const Stream;
    destroy_stream: "DestroyOnlineStream" (*const Stream);
    accept: "OnlineStreamAcceptWaveform" (*const Stream, i32, *const f32, i32);
    input_finished: "OnlineStreamInputFinished" (*const Stream);
    ready: "SpeakerEmbeddingExtractorIsReady" (*const Extractor, *const Stream) -> i32;
    compute: "SpeakerEmbeddingExtractorComputeEmbedding" (*const Extractor, *const Stream) -> *const f32;
    destroy_embedding: "SpeakerEmbeddingExtractorDestroyEmbedding" (*const f32);
}

fn search_dirs(exe: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<_> = env::var_os("VOICE_ENHANCE_SHERPA_LIB_DIR")
        .map(PathBuf::from)
        .into_iter()
        .collect();
    dirs.push(exe.join("lib"));
    dirs.push(exe.join("../.models/lib"));
    let mut venvs = vec![exe.join("../.venv-asr")];
    if let Some(home) = env::home_dir() {
        let user_base = home.join(".dsh/voice-enhance");
        dirs.push(user_base.join("models/lib"));
        venvs.push(user_base.join(".venv-asr"));
    }
    for venv in venvs {
        #[cfg(windows)]
        dirs.push(venv.join("Lib/site-packages/sherpa_onnx/lib"));
        #[cfg(unix)]
        if let Ok(entries) = venv.join("lib").read_dir() {
            for entry in entries.flatten() {
                if entry.file_name().to_string_lossy().starts_with("python") {
                    dirs.push(entry.path().join("site-packages/sherpa_onnx/lib"));
                }
            }
        }
    }
    dirs
}

#[cfg(target_os = "macos")]
const NAMES: &[&str] = &["libsherpa-onnx-c-api.dylib"];
#[cfg(target_os = "linux")]
const NAMES: &[&str] = &["libsherpa-onnx-c-api.so"];
#[cfg(windows)]
const NAMES: &[&str] = &["sherpa-onnx-c-api.dll", "libsherpa-onnx-c-api.dll"];

impl Api {
    pub fn load(exe: &Path) -> Option<Self> {
        for dir in search_dirs(exe) {
            for name in NAMES {
                let path = dir.join(name);
                if path.is_file() {
                    match Self::open(&path) {
                        Ok(api) => return Some(api),
                        Err(e) => eprintln!("{}: {e}", path.display()),
                    }
                }
            }
        }
        NAMES
            .iter()
            .find_map(|name| Self::open(Path::new(name)).ok())
    }

    fn open(path: &Path) -> Result<Self> {
        // SAFETY: the configured search roots must contain trusted native code.
        // The Unix wheels use @loader_path / $ORIGIN. On Windows explicitly
        // include the DLL's own directory when resolving onnxruntime.dll.
        #[cfg(windows)]
        if path.parent().is_some_and(|p| !p.as_os_str().is_empty()) {
            use libloading::os::windows as win;
            let flags =
                win::LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | win::LOAD_LIBRARY_SEARCH_DEFAULT_DIRS;
            let lib = unsafe { win::Library::load_with_flags(path.canonicalize()?, flags)? };
            return Self::bind(lib.into());
        }
        Self::bind(unsafe { Library::new(path)? })
    }
}
