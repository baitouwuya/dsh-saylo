use crate::audio::{self, FRAME, RATE};
use crate::filter::{Options, Segments};
use crate::sherpa::Models;
use anyhow::Result;
use serde_json::{Value, json};
use std::path::Path;
use std::time::Instant;

const FRAME_MS: u32 = FRAME as u32 * 1000 / RATE as u32;

struct Endpoint {
    stop_ms: Option<u32>,
    speech_ms: u32,
    detected: bool,
    speaking: bool,
    silence_ms: u32,
}

impl Endpoint {
    fn new(auto_stop: bool, pause_ms: i32) -> Self {
        Self {
            stop_ms: auto_stop.then_some(pause_ms.clamp(600, 5000) as u32),
            speech_ms: 0,
            detected: false,
            speaking: false,
            silence_ms: 0,
        }
    }

    fn frame(&mut self, speaking: bool, emitted: bool) {
        self.speaking = speaking;
        if speaking {
            self.speech_ms = self.speech_ms.saturating_add(FRAME_MS);
            self.silence_ms = 0;
        } else if self.speech_ms != 0 || self.detected || emitted {
            self.silence_ms = self.silence_ms.saturating_add(FRAME_MS);
        }
        self.detected |= self.speech_ms >= 300 || emitted;
    }

    fn reached(&self) -> bool {
        self.detected && self.stop_ms.is_some_and(|ms| self.silence_ms >= ms)
    }
}

pub struct Stream {
    pub id: String,
    denoise: bool,
    endpoint: Endpoint,
    segments: Segments,
}

impl Stream {
    pub fn start(
        models: &mut Models,
        path: &Path,
        id: String,
        options: Options,
        auto_stop: bool,
        pause_ms: i32,
    ) -> Result<Self> {
        let segments = Segments::new(models, path, &options)?;
        let denoise = options.noise_suppression || options.speaker_lock || options.auto_voiceprint;
        if denoise {
            models.reset_online();
        }
        if let Some(vad) = &mut models.live_vad {
            vad.reset();
        }
        Ok(Self {
            id,
            denoise,
            endpoint: Endpoint::new(auto_stop, pause_ms),
            segments,
        })
    }

    pub fn process(&mut self, models: &mut Models, pcm: &str, finish: bool) -> Result<Value> {
        let start = Instant::now();
        let pcm = audio::pcm(pcm)?;
        let clean = if self.denoise {
            models.online(pcm, finish)?
        } else {
            pcm
        };
        self.segments.passthrough(clean.len());
        let ep = &mut self.endpoint;
        if let Some(vad) = &mut models.live_vad {
            vad.feed(
                &clean,
                finish,
                |speaking, emitted| ep.frame(speaking, emitted),
                |segment| self.segments.accept(segment, models.speaker.as_ref()),
            )?;
        }
        let mut result = if finish {
            let mut result = self.segments.stream_summary()?;
            result["tailPcmBase64"] = Value::String(audio::pcm_base64(&clean));
            result
        } else {
            json!({
                "pcmBase64": audio::pcm_base64(&clean), "speechDetected": ep.detected,
                "isSpeaking": ep.speaking, "trailingSilenceMs": ep.silence_ms,
                "endpointReached": ep.reached(), "speakerScore": self.segments.score(),
            })
        };
        result["processMs"] = json!(start.elapsed().as_secs_f64() * 1000.);
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn silence_only_counts_after_speech_and_resets_on_resume() {
        let mut ep = Endpoint::new(true, 1200);
        for _ in 0..50 {
            ep.frame(false, false);
        }
        assert!(!ep.reached());
        assert_eq!(ep.silence_ms, 0);
        for _ in 0..9 {
            ep.frame(true, false);
        }
        assert!(!ep.detected);
        ep.frame(true, false);
        assert!(ep.detected);
        for _ in 0..37 {
            ep.frame(false, false);
        }
        assert_eq!(ep.silence_ms, 1184);
        assert!(!ep.reached());
        ep.frame(false, false);
        assert!(ep.reached());
        ep.frame(true, false);
        assert!(!ep.reached());
        assert_eq!(ep.silence_ms, 0);
        assert!(ep.detected);
    }

    #[test]
    fn segment_latches_speech_but_auto_stop_is_optional_and_clamped() {
        for (auto, pause, threshold) in [
            (true, -1, Some(600)),
            (true, 6000, Some(5000)),
            (false, 700, None),
        ] {
            let mut ep = Endpoint::new(auto, pause);
            assert_eq!(ep.stop_ms, threshold);
            ep.frame(false, true);
            assert!(ep.detected);
            for _ in 0..156 {
                ep.frame(false, false);
            }
            assert_eq!(ep.reached(), auto);
        }
    }
}
