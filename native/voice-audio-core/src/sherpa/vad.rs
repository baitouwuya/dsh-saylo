use super::{Api, Handle, abi::*};
use crate::audio::{FRAME, RATE};
use anyhow::{Result, ensure};
use std::ffi::CStr;
use std::slice;

pub struct Vad<'a> {
    handle: Handle<'a, Detector>,
    window: [f32; FRAME],
    filled: usize,
}

impl<'a> Vad<'a> {
    pub(super) fn new(api: &'a Api, path: &CStr) -> Result<Self> {
        let config = VadConfig {
            silero_vad: VadNetwork {
                model: path.as_ptr(),
                threshold: 0.45,
                min_silence_duration: 0.25,
                min_speech_duration: 0.15,
                window_size: FRAME as i32,
                max_speech_duration: 6.0,
            },
            sample_rate: RATE,
            num_threads: 1,
            provider: c"cpu".as_ptr(),
            debug: 0,
            ten_vad: VadNetwork::default(),
        };
        // SAFETY: the model path is valid through construction.
        let handle = unsafe { api.own((api.create_vad)(&config, 60.0), api.destroy_vad)? };
        Ok(Self {
            handle,
            window: [0.; FRAME],
            filled: 0,
        })
    }

    pub fn reset(&mut self) {
        self.filled = 0;
        unsafe { (self.handle.api.vad_reset)(self.handle.ptr) };
    }

    pub fn feed(
        &mut self,
        mut samples: &[f32],
        finish: bool,
        mut frame_state: impl FnMut(bool, bool),
        mut segment: impl FnMut(&[f32]) -> Result<()>,
    ) -> Result<()> {
        // GTCRN's frame shift is not Silero's window. Keep the fractional
        // window across chunks and pad only once, on end of input.
        let h = &self.handle;
        while !samples.is_empty() || (finish && self.filled > 0) {
            let take = samples.len().min(FRAME - self.filled);
            self.window[self.filled..self.filled + take].copy_from_slice(&samples[..take]);
            self.filled += take;
            samples = &samples[take..];
            if self.filled < FRAME && !finish {
                break;
            }
            self.window[self.filled..].fill(0.);
            self.filled = 0;
            let speaking = self.accept_window();
            frame_state(speaking, self.drain(&mut segment)?);
        }
        if finish {
            unsafe { (h.api.vad_flush)(h.ptr) };
            self.drain(&mut segment)?;
        }
        Ok(())
    }

    fn accept_window(&self) -> bool {
        let h = &self.handle;
        // SAFETY: exactly one complete window, consumed synchronously.
        unsafe {
            (h.api.vad_accept)(h.ptr, self.window.as_ptr(), FRAME as i32);
            (h.api.vad_detected)(h.ptr) != 0
        }
    }

    fn drain(&self, segment: &mut impl FnMut(&[f32]) -> Result<()>) -> Result<bool> {
        let mut emitted = false;
        let h = &self.handle;
        let api = h.api;
        // SAFETY: Front returns an independent owned copy. The slice cannot
        // escape the callback, and each result is destroyed exactly once.
        unsafe {
            while (api.vad_empty)(h.ptr) == 0 {
                let front = api.own((api.vad_front)(h.ptr), api.destroy_segment)?;
                (api.vad_pop)(h.ptr);
                let data = &*front.ptr;
                ensure!(
                    data.n > 0 && !data.samples.is_null(),
                    "Invalid speech segment"
                );
                emitted = true;
                segment(slice::from_raw_parts(data.samples, data.n as usize))?;
            }
        }
        Ok(emitted)
    }
}
