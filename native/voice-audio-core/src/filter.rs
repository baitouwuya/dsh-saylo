use crate::audio::{self, RATE};
use crate::sherpa::{Models, Speaker};
use crate::voiceprint::{ProfileGeneration, Voiceprint};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Options {
    pub noise_suppression: bool,
    pub speaker_lock: bool,
    pub auto_voiceprint: bool,
    speaker_threshold: f32,
    #[serde(skip)]
    pub profile_generation: ProfileGeneration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            noise_suppression: true,
            speaker_lock: false,
            auto_voiceprint: false,
            speaker_threshold: 0.45,
            profile_generation: ProfileGeneration::default(),
        }
    }
}

pub fn status(models: &Models, vp: Option<&Voiceprint>) -> Value {
    // availability() reflects initialized Sherpa handles, not just model files.
    let mut result = models.availability();
    result["denoiseReady"] = result["denoiserReady"].clone();
    result["ready"] = json!(result["denoiseReady"] == true && result["voiceprintReady"] == true);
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

fn cosine_unit(a: &[f32], b: &[f32]) -> f32 {
    let dot: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();
    let na = a.iter().map(|x| x * x).sum::<f32>().sqrt().max(1e-12);
    let nb = b.iter().map(|x| x * x).sum::<f32>().sqrt().max(1e-12);
    dot / (na * nb)
}

struct ScoredSegment {
    score: f32,
    samples: Vec<f32>,
    embedding: Vec<f32>,
}

/// Shared by WAV and live processing. Evaluates owner verification with retroactive
/// turn-level hysteresis and continuously adapts the owner voiceprint from real daily speech.
pub struct Segments {
    path: PathBuf,
    profile_generation: ProfileGeneration,
    owner: Option<Voiceprint>,
    enforce_lock: bool,
    auto_adapt: bool,
    threshold: f32,
    bypass: bool,
    total: usize,
    speech_samples: usize,
    best: Option<f32>,
    scored: Vec<ScoredSegment>,
}

impl Segments {
    pub fn new(models: &Models, path: &Path, options: &Options) -> Result<Self> {
        let can_embed = models.speaker.is_some() && models.live_vad.is_some();
        let owner = if (options.speaker_lock || options.auto_voiceprint) && can_embed {
            Voiceprint::load(path)?
        } else {
            None
        };
        // Only enforce strict blocking once we have a real voiceprint (or >=3 samples when auto-bootstrapping).
        let enforce_lock = options.speaker_lock
            && owner
                .as_ref()
                .is_some_and(|vp| !options.auto_voiceprint || vp.count() >= 3);
        let auto_adapt = options.auto_voiceprint && can_embed;
        let bypass = models.live_vad.is_none()
            || (!options.noise_suppression && !enforce_lock && !auto_adapt);
        Ok(Self {
            path: path.to_path_buf(),
            profile_generation: options.profile_generation.clone(),
            owner,
            enforce_lock,
            auto_adapt,
            threshold: options.speaker_threshold.clamp(0.2, 0.85),
            bypass,
            total: 0,
            speech_samples: 0,
            best: None,
            scored: vec![],
        })
    }

    pub fn passthrough(&mut self, len: usize) {
        if self.bypass && len > 0 {
            self.total = 1;
            self.speech_samples += len;
        }
    }

    pub fn accept(&mut self, samples: &[f32], speaker: Option<&Speaker>) -> Result<()> {
        if self.bypass {
            return Ok(());
        }
        self.total += 1;
        // Count every VAD segment, even those too short to produce an embedding.
        self.speech_samples += samples.len();
        if (self.enforce_lock || self.auto_adapt)
            && samples.len() >= 1600
            && let Some(speaker) = speaker
        {
            let embedding = speaker.embedding(samples)?;
            let score = self.owner.as_ref().map_or(1.0, |vp| vp.score(&embedding));
            if self.owner.is_some() {
                self.best = Some(self.best.map_or(score, |best| best.max(score)));
            }
            self.scored.push(ScoredSegment {
                score,
                samples: samples.to_vec(),
                embedding,
            });
        }
        Ok(())
    }

    fn is_solo_speaker(&self) -> bool {
        if self.scored.len() <= 1 {
            return true;
        }
        // Check that all speech segments in this turn belong to one consistent speaker.
        // Different speakers in the same turn typically have pairwise cosine < 0.35.
        for i in 0..self.scored.len() {
            for j in (i + 1)..self.scored.len() {
                if cosine_unit(&self.scored[i].embedding, &self.scored[j].embedding) < 0.38 {
                    return false;
                }
            }
        }
        true
    }

    fn resolve_owner(&self, allow_solo: bool) -> (usize, usize, Vec<f32>) {
        if !self.enforce_lock {
            return (self.total, self.speech_samples, vec![]);
        }
        let count = self.owner.as_ref().map_or(0, Voiceprint::count);
        let owner_verified = self.scored.iter().any(|seg| {
            let need = if seg.samples.len() < 16_000 {
                (self.threshold - 0.10).max(0.24)
            } else {
                self.threshold
            };
            seg.score >= need
        });
        // Solo leniency retains dictation on a new mic without authorizing profile changes.
        let solo_floor = if count < 6 {
            0.22
        } else {
            (self.threshold - 0.17).max(0.24)
        };
        let solo_accepted =
            !owner_verified && allow_solo && self.scored.iter().any(|seg| seg.score >= solo_floor);
        if !owner_verified && !solo_accepted {
            return (0, 0, vec![]);
        }
        // Keep softer continuation clauses once the speaker has been accepted.
        let cont_floor = if solo_accepted {
            (solo_floor - 0.06).max(0.18)
        } else {
            (self.threshold - 0.14).max(0.22)
        };
        const PAD: usize = RATE as usize * 120 / 1000;
        let mut kept = 0usize;
        let mut speech_samples = 0usize;
        let mut pcm = vec![];
        for seg in &self.scored {
            if seg.score < cont_floor {
                continue;
            }
            if pcm.is_empty() {
                pcm.resize(PAD, 0.);
            }
            pcm.extend_from_slice(&seg.samples);
            pcm.resize(pcm.len() + PAD, 0.);
            kept += 1;
            speech_samples += seg.samples.len();
        }
        (kept, speech_samples, pcm)
    }

    fn maybe_adapt(&self, eligible: bool) -> Result<(usize, bool)> {
        if !self.profile_generation.is_current() {
            let current = Voiceprint::load(&self.path)?;
            return Ok((current.as_ref().map_or(0, Voiceprint::count), false));
        }
        let count = self.owner.as_ref().map_or(0, Voiceprint::count);
        if !eligible {
            return Ok((count, false));
        }
        // Pick the longest clean segment (>= 0.8s during early learning, >= 1.2s once mature).
        let min_samples = if count < 6 { 12_800 } else { 19_200 };
        let Some(best_seg) = self
            .scored
            .iter()
            .filter(|s| s.samples.len() >= min_samples)
            .max_by_key(|s| s.samples.len())
        else {
            return Ok((count, false));
        };
        if best_seg.score < (self.threshold - 0.05).max(0.36) {
            return Ok((count, false));
        }
        let dur = (best_seg.samples.len() as f64 / f64::from(RATE) * 100.).round_ties_even() / 100.;
        let (vp, adapted) = Voiceprint::adapt(&self.path, best_seg.embedding.clone(), dur)?;
        Ok((vp.count(), adapted))
    }

    pub fn score(&self) -> Option<f64> {
        self.best
            .map(|s| (f64::from(s) * 1000.).round_ties_even() / 1000.)
    }

    fn summary(&self, offline_pcm: Option<&[f32]>) -> Result<Value> {
        let solo = self.auto_adapt && self.is_solo_speaker();
        let (kept, kept_samples, owner_pcm) = self.resolve_owner(solo);
        let all_kept = kept != 0 && kept == self.total;
        let (sample_count, adapted) = self.maybe_adapt(solo && all_kept)?;
        let filtered = if self.total == 0 {
            Some("no_speech")
        } else if kept == 0 {
            Some("non_owner")
        } else {
            None
        };
        let seconds = |n: usize| (n as f64 * 1000. / f64::from(RATE)).round() / 1000.;
        let kept_seconds = seconds(kept_samples);
        let mut result = json!({
            "filtered": filtered, "speakerScore": self.score(), "keptSegments": kept,
            "totalSegments": self.total, "allSegmentsKept": all_kept,
            "speechSeconds": kept_seconds, "keptSpeechSeconds": kept_seconds,
            "rejectedSpeechSeconds": seconds(self.speech_samples - kept_samples),
            "voiceprintSamples": sample_count, "voiceprintAdapted": adapted,
        });
        if kept > 0 {
            if let Some(clean) = offline_pcm {
                let pcm = if self.enforce_lock { &owner_pcm } else { clean };
                result["wavBase64"] = Value::String(audio::wav_base64(pcm)?);
            } else if !all_kept {
                result["ownerWavBase64"] = Value::String(audio::wav_base64(&owner_pcm)?);
            }
        }
        Ok(result)
    }

    pub fn stream_summary(&self) -> Result<Value> {
        self.summary(None)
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
    let clean = if options.noise_suppression || segments.enforce_lock || segments.auto_adapt {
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
    let mut result = segments.summary(Some(&clean))?;
    result["filterSeconds"] = json!(start.elapsed().as_secs_f64());
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voiceprint::DIM;

    fn unit_vec(primary: usize, secondary: usize, cos: f32) -> Vec<f32> {
        let mut v = vec![0.0f32; DIM];
        v[primary] = cos;
        v[secondary] = (1.0 - cos * cos).max(0.0).sqrt();
        v
    }

    fn enroll_owner(path: &Path) {
        for _ in 0..4 {
            Voiceprint::enroll(path, unit_vec(0, 1, 1.0), 1.5).unwrap();
        }
    }

    fn turn(path: &Path, scores: &[(f32, usize)]) -> Segments {
        let owner = Voiceprint::load(path).unwrap();
        Segments {
            path: path.to_path_buf(),
            profile_generation: ProfileGeneration::default(),
            enforce_lock: owner.is_some(),
            owner,
            auto_adapt: true,
            threshold: 0.45,
            bypass: false,
            total: scores.len(),
            speech_samples: scores.iter().map(|(_, len)| len).sum(),
            best: scores.iter().map(|(score, _)| *score).reduce(f32::max),
            scored: scores
                .iter()
                .enumerate()
                .map(|(i, &(score, len))| ScoredSegment {
                    score,
                    samples: vec![0.1; len],
                    embedding: unit_vec(0, i + 1, score),
                })
                .collect(),
        }
    }

    #[test]
    fn solo_retention_does_not_authorize_weak_adaptation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vp.json");
        enroll_owner(&path);
        for (threshold, score) in [(0.45, 0.34), (0.45, 0.39), (0.30, 0.35)] {
            let mut speech = turn(&path, &[(score, 20_000)]);
            speech.threshold = threshold;
            let result = speech.stream_summary().unwrap();
            assert_eq!(result["allSegmentsKept"], true);
            assert_eq!(result["voiceprintAdapted"], false);
            assert_eq!(result["voiceprintSamples"], 4);
        }
        let stranger = turn(&path, &[(0.12, 20_000)]).stream_summary().unwrap();
        assert_eq!(stranger["filtered"], "non_owner");
        assert_eq!(stranger["keptSpeechSeconds"], 0.0);
        assert_eq!(stranger["rejectedSpeechSeconds"], 1.25);
        let confident = turn(&path, &[(0.40, 20_000)]).stream_summary().unwrap();
        assert_eq!(confident["voiceprintAdapted"], true);
        assert_eq!(confident["voiceprintSamples"], 5);
    }

    #[test]
    fn mixed_speech_durations_exclude_padding_and_count_unscored_segments() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vp.json");
        enroll_owner(&path);
        let mut mixed = turn(&path, &[(0.85, 480_000), (0.10, 4_000)]);
        assert!(!mixed.is_solo_speaker());
        mixed.accept(&[0.1; 800], None).unwrap();
        let stream = mixed.stream_summary().unwrap();
        let offline = mixed.summary(Some(&[])).unwrap();
        for summary in [&stream, &offline] {
            assert_eq!(summary["keptSegments"], 1);
            assert_eq!(summary["totalSegments"], 3);
            assert_eq!(summary["allSegmentsKept"], false);
            assert_eq!(summary["speechSeconds"], 30.0);
            assert_eq!(summary["keptSpeechSeconds"], 30.0);
            assert_eq!(summary["rejectedSpeechSeconds"], 0.3);
            assert_eq!(summary["voiceprintAdapted"], false);
        }
        assert!(stream["ownerWavBase64"].is_string());
        assert_eq!(stream["ownerWavBase64"], offline["wavBase64"]);
    }

    #[test]
    fn stale_turns_cannot_recreate_or_change_an_explicitly_reset_profile() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vp.json");
        let mut generation = ProfileGeneration::default();
        let mut bootstrap = turn(&path, &[(1.0, 20_000)]);
        bootstrap.profile_generation = generation.clone();
        Voiceprint::clear(&path).unwrap();
        generation.advance();
        let result = bootstrap.stream_summary().unwrap();
        assert_eq!(result["voiceprintAdapted"], false);
        assert!(!path.exists());

        enroll_owner(&path);
        let mut old = turn(&path, &[(0.85, 20_000)]);
        old.profile_generation = generation.clone();
        Voiceprint::clear(&path).unwrap();
        generation.advance();
        Voiceprint::enroll(&path, unit_vec(0, 1, 1.0), 1.5).unwrap();
        generation.advance();
        let result = old.stream_summary().unwrap();
        assert_eq!(result["allSegmentsKept"], true);
        assert_eq!(result["voiceprintAdapted"], false);
        assert_eq!(result["voiceprintSamples"], 1);
        assert_eq!(Voiceprint::load(&path).unwrap().unwrap().count(), 1);
    }
}
