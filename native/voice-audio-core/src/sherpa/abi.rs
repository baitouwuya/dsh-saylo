//! sherpa-onnx/c-api/c-api.h, 2.0.4 (b8291d8e). Only the types we pass by
//! address. The two denoiser wrappers and both VAD networks have identical
//! layouts in this version. All other model handles are opaque.
use std::ffi::c_char;
use std::mem::{align_of, offset_of, size_of};

pub(super) enum Offline {}
pub(super) enum Online {}
pub(super) enum Detector {}
pub(super) enum Extractor {}
pub(super) enum Stream {}

#[repr(C)]
pub(super) struct Gtcrn {
    pub model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
pub(super) struct DpdfNet {
    pub model: *const c_char,
    pub attenuation_limit_db: f32,
}

#[repr(C)]
#[derive(Default)]
pub(super) struct VoxLock {
    pub enroll_model: *const c_char,
    pub chunk_model: *const c_char,
    pub voice_sample: *const c_char,
}

#[repr(C)]
pub(super) struct DenoiserModel {
    pub gtcrn: Gtcrn,
    pub num_threads: i32,
    pub debug: i32,
    pub provider: *const c_char,
    pub dpdfnet: DpdfNet,
    pub voxlock: VoxLock,
}

#[repr(C)]
pub(super) struct DenoiserConfig {
    pub model: DenoiserModel,
}

#[repr(C)]
pub(super) struct DenoisedAudio {
    pub samples: *const f32,
    pub n: i32,
    pub sample_rate: i32,
}

#[repr(C)]
#[derive(Default)]
pub(super) struct VadNetwork {
    pub model: *const c_char,
    pub threshold: f32,
    pub min_silence_duration: f32,
    pub min_speech_duration: f32,
    pub window_size: i32,
    pub max_speech_duration: f32,
}

#[repr(C)]
pub(super) struct VadConfig {
    pub silero_vad: VadNetwork,
    pub sample_rate: i32,
    pub num_threads: i32,
    pub provider: *const c_char,
    pub debug: i32,
    pub ten_vad: VadNetwork,
}

#[repr(C)]
pub(super) struct SpeechSegment {
    pub start: i64,
    pub samples: *mut f32,
    pub n: i32,
}

#[repr(C)]
pub(super) struct SpeakerConfig {
    pub model: *const c_char,
    pub num_threads: i32,
    pub debug: i32,
    pub provider: *const c_char,
}

// sizeof / _Alignof / offsetof from the wheel's C header, checked at compile
// time (including when cross-compiling without the header or a C compiler).
macro_rules! layout {
    ($ty:ty, $size:expr, $align:expr, $($field:ident: $offset:expr),+) => {
        const _: () = {
            assert!(size_of::<$ty>() == $size);
            assert!(align_of::<$ty>() == $align);
            $(assert!(offset_of!($ty, $field) == $offset);)+
        };
    };
}

const P: usize = size_of::<*const c_char>();
layout!(Gtcrn, P, P, model: 0);
layout!(DpdfNet, 2*P, P, model: 0, attenuation_limit_db: P);
layout!(VoxLock, 3*P, P, enroll_model: 0, chunk_model: P, voice_sample: 2*P);
layout!(DenoiserModel, 7*P+8, P, gtcrn: 0, num_threads: P, debug: P+4, provider: P+8, dpdfnet: 2*P+8, voxlock: 4*P+8);
layout!(DenoiserConfig, 7*P+8, P, model: 0);
layout!(DenoisedAudio, P+8, P, samples: 0, n: P, sample_rate: P+4);
layout!(SpeakerConfig, 2*P+8, P, model: 0, num_threads: P, debug: P+4, provider: P+8);
layout!(SpeechSegment, 8+2*P, align_of::<i64>(), start: 0, samples: 8, n: 8+P);
#[cfg(target_pointer_width = "64")]
layout!(VadNetwork, 32, 8, model: 0, threshold: 8, min_silence_duration: 12, min_speech_duration: 16, window_size: 20, max_speech_duration: 24);
#[cfg(target_pointer_width = "32")]
layout!(VadNetwork, 24, 4, model: 0, threshold: 4, min_silence_duration: 8, min_speech_duration: 12, window_size: 16, max_speech_duration: 20);
#[cfg(target_pointer_width = "64")]
layout!(VadConfig, 88, 8, silero_vad: 0, sample_rate: 32, num_threads: 36, provider: 40, debug: 48, ten_vad: 56);
#[cfg(target_pointer_width = "32")]
layout!(VadConfig, 64, 4, silero_vad: 0, sample_rate: 24, num_threads: 28, provider: 32, debug: 36, ten_vad: 40);
