use crate::audio::{self, RATE};
use crate::sherpa::{Models, Speaker};
use crate::voiceprint::Voiceprint;
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;
use std::time::Instant;

#[derive(Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Options {
    pub noise_suppression: bool,
    pub speaker_lock: bool,
    speaker_threshold: f32,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            noise_suppression: true,
            speaker_lock: false,
            speaker_threshold: 0.45,
        }
    }
}

pub fn status(models: &Models, vp: Option<&Voiceprint>) -> Value {
    let mut result = models.availability();
    let count = vp.map_or(0, Voiceprint::count);
    result["enrolled"] = json!(count > 0);
    result["sampleCount"] = json!(count);
    result["updatedAt"] = json!(vp.map(|vp| vp.updated_at));
    result
}

pub fn enroll(models: &mut Models, path: &Path, samples: Vec<f32>) -> Result<Value> {
    let speaker = models
        .speaker
        .as_ref()
        .context("Voiceprint runtime unavailable: CAM++ missing")?;
    let clean = models.offline(samples)?;
    let vad = models
        .offline_vad
        .as_mut()
        .context("Voiceprint runtime unavailable: Silero VAD missing")?;
    vad.reset();
    let mut speech = vec![];
    vad.feed(
        &clean,
        true,
        |_, _| {},
        |segment| {
            speech.extend_from_slice(segment);
            Ok(())
        },
    )?;
    ensure!(
        !speech.is_empty(),
        "未检测到清晰人声，请靠近麦克风说 2-4 秒 · No clear speech detected"
    );
    let seconds = speech.len() as f64 / f64::from(RATE);
    ensure!(
        seconds >= 0.8,
        "有效人声过短（{seconds:.1}s），请至少说 1-3 秒 · Speech too short ({seconds:.1}s)"
    );
    let embedding = speaker.embedding(&speech)?;
    let duration = (seconds * 100.).round_ties_even() / 100.;
    let vp = Voiceprint::enroll(path, embedding, duration)?;
    let mut result = status(models, Some(&vp));
    result["durationSec"] = json!(duration);
    Ok(result)
}

/// Shared by WAV and live processing. Only verified owner audio needs to be
/// retained; no full-turn replay or second pass through CAM++ at finish.
pub struct Segments {
    owner: Option<Voiceprint>,
    threshold: f32,
    bypass: bool,
    total: usize,
    kept: usize,
    speech_samples: usize,
    best: Option<f32>,
    owner_pcm: Vec<f32>,
}

impl Segments {
    pub fn new(models: &Models, path: &Path, options: &Options) -> Result<Self> {
        let owner = if options.speaker_lock && models.speaker.is_some() && models.live_vad.is_some()
        {
            Voiceprint::load(path)?
        } else {
            None
        };
        let bypass = models.live_vad.is_none() || (!options.noise_suppression && owner.is_none());
        Ok(Self {
            owner,
            threshold: options.speaker_threshold.clamp(0.2, 0.85),
            bypass,
            total: 0,
            kept: 0,
            speech_samples: 0,
            best: None,
            owner_pcm: vec![],
        })
    }

    pub fn passthrough(&mut self, len: usize) {
        if self.bypass && len > 0 {
            self.total = 1;
            self.kept = 1;
            self.speech_samples += len;
        }
    }

    pub fn accept(&mut self, samples: &[f32], speaker: Option<&Speaker>) -> Result<()> {
        if self.bypass {
            return Ok(());
        }
        self.total += 1;
        if let Some(owner) = &self.owner {
            if samples.len() < 1600 {
                return Ok(());
            }
            let embedding = speaker.context("CAM++ unavailable")?.embedding(samples)?;
            let score = owner.score(&embedding);
            let owner_already_verified = self.kept > 0;
            self.best = Some(self.best.map_or(score, |best| best.max(score)));
            // Short-word grace (<1.0s) plus turn-level owner hysteresis: once the owner is already
            // verified in this hold, softer/faster continuation clauses must not be amputated mid-sentence.
            let threshold = if owner_already_verified {
                (self.threshold - 0.14).max(0.22)
            } else if samples.len() < 16_000 {
                (self.threshold - 0.10).max(0.24)
            } else {
                self.threshold
            };
            if score < threshold {
                return Ok(());
            }
            const PAD: usize = RATE as usize * 120 / 1000;
            if self.owner_pcm.is_empty() {
                self.owner_pcm.resize(PAD, 0.);
            }
            self.owner_pcm.extend_from_slice(samples);
            self.owner_pcm.resize(self.owner_pcm.len() + PAD, 0.);
        }
        self.kept += 1;
        self.speech_samples += samples.len();
        Ok(())
    }

    pub fn score(&self) -> Option<f64> {
        self.best
            .map(|s| (f64::from(s) * 1000.).round_ties_even() / 1000.)
    }

    fn summary(&self) -> Value {
        let filtered = if self.total == 0 {
            Some("no_speech")
        } else if self.kept == 0 {
            Some("non_owner")
        } else {
            None
        };
        let seconds = self.speech_samples as f64 / f64::from(RATE);
        json!({
            "filtered": filtered, "speakerScore": self.score(), "keptSegments": self.kept,
            "totalSegments": self.total, "speechSeconds": (seconds * 1000.).round() / 1000.,
        })
    }

    pub fn stream_summary(&self) -> Result<Value> {
        let mut result = self.summary();
        let all_kept = self.kept != 0 && self.kept == self.total;
        result["allSegmentsKept"] = json!(all_kept);
        if !all_kept && self.kept > 0 {
            result["ownerWavBase64"] = Value::String(audio::wav_base64(&self.owner_pcm)?);
        }
        Ok(result)
    }
}

pub fn preprocess(
    models: &mut Models,
    path: &Path,
    options: Options,
    pcm: Vec<f32>,
) -> Result<Value> {
    let start = Instant::now();
    let mut segments = Segments::new(models, path, &options)?;
    let clean = if options.noise_suppression || segments.owner.is_some() {
        models.offline(pcm)?
    } else {
        pcm
    };
    segments.passthrough(clean.len());
    if !segments.bypass
        && let Some(vad) = &mut models.offline_vad
    {
        vad.reset();
        vad.feed(
            &clean,
            true,
            |_, _| {},
            |seg| segments.accept(seg, models.speaker.as_ref()),
        )?;
    }
    let mut result = segments.summary();
    result["filterSeconds"] = json!(start.elapsed().as_secs_f64());
    if segments.kept > 0 {
        let audio = if segments.owner.is_some() {
            &segments.owner_pcm
        } else {
            &clean
        };
        result["wavBase64"] = Value::String(audio::wav_base64(audio)?);
    }
    Ok(result)
}
