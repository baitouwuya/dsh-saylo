use crate::audio::{self, RATE};
use crate::sherpa::{Models, Speaker};
use crate::voiceprint::Voiceprint;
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
}

impl Default for Options {
    fn default() -> Self {
        Self {
            noise_suppression: true,
            speaker_lock: false,
            auto_voiceprint: false,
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
    owner: Option<Voiceprint>,
    enforce_lock: bool,
    auto_adapt: bool,
    threshold: f32,
    bypass: bool,
    total: usize,
    kept: usize,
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
        let bypass =
            models.live_vad.is_none() || (!options.noise_suppression && !enforce_lock && !auto_adapt);
        Ok(Self {
            path: path.to_path_buf(),
            owner,
            enforce_lock,
            auto_adapt,
            threshold: options.speaker_threshold.clamp(0.2, 0.85),
            bypass,
            total: 0,
            kept: 0,
            speech_samples: 0,
            best: None,
            scored: vec![],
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
        if self.enforce_lock || self.auto_adapt {
            if samples.len() >= 1600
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
            if self.enforce_lock {
                return Ok(());
            }
        }
        self.kept += 1;
        self.speech_samples += samples.len();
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

    fn resolve_owner(&self) -> (usize, usize, Vec<f32>) {
        if !self.enforce_lock {
            return (self.kept, self.speech_samples, vec![]);
        }
        let solo = self.is_solo_speaker();
        let count = self.owner.as_ref().map_or(0, Voiceprint::count);
        let owner_verified = self.scored.iter().any(|seg| {
            let need = if seg.samples.len() < 16_000 {
                (self.threshold - 0.10).max(0.24)
            } else {
                self.threshold
            };
            seg.score >= need
        });
        // When the owner pressed the hotkey themselves and ONLY ONE consistent speaker is talking
        // (no other person interrupting), avoid deadlocking continuous voiceprint learning on a
        // new mic, room, volume, or language: allow acoustic variations above `solo_floor` to pass
        // through AND adapt the voiceprint, while still blocking unrelated voices (< solo_floor).
        let solo_floor = if count < 6 {
            0.22
        } else {
            (self.threshold - 0.17).max(0.24)
        };
        let solo_accepted = !owner_verified
            && solo
            && self.auto_adapt
            && self.scored.iter().any(|seg| seg.score >= solo_floor);
        if !owner_verified && !solo_accepted {
            return (0, 0, vec![]);
        }
        // Once verified (or accepted as solo owner adaptation), keep all consistent segments above
        // the relaxed continuation floor so softer/faster clauses are never dropped mid-sentence.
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

    fn maybe_adapt(&self, all_kept: bool) -> (usize, bool) {
        let count = self.owner.as_ref().map_or(0, Voiceprint::count);
        if !self.auto_adapt || !all_kept || !self.is_solo_speaker() {
            return (count, false);
        }
        // Pick the longest clean segment (>= 0.8s during early learning, >= 1.2s once mature).
        let min_samples = if count < 6 { 12_800 } else { 19_200 };
        let Some(best_seg) = self
            .scored
            .iter()
            .filter(|s| s.samples.len() >= min_samples)
            .max_by_key(|s| s.samples.len())
        else {
            return (count, false);
        };
        let min_score = if count == 0 {
            0.0
        } else if count < 6 {
            0.22
        } else {
            (self.threshold - 0.17).max(0.24)
        };
        if best_seg.score < min_score {
            return (count, false);
        }
        let dur = (best_seg.samples.len() as f64 / f64::from(RATE) * 100.).round_ties_even() / 100.;
        match Voiceprint::adapt(&self.path, best_seg.embedding.clone(), dur) {
            Ok((vp, adapted)) => (vp.count(), adapted),
            Err(_) => (count, false),
        }
    }

    pub fn score(&self) -> Option<f64> {
        self.best
            .map(|s| (f64::from(s) * 1000.).round_ties_even() / 1000.)
    }

    fn summary_with(&self, kept: usize, speech_samples: usize) -> Value {
        let filtered = if self.total == 0 {
            Some("no_speech")
        } else if kept == 0 {
            Some("non_owner")
        } else {
            None
        };
        let seconds = speech_samples as f64 / f64::from(RATE);
        json!({
            "filtered": filtered, "speakerScore": self.score(), "keptSegments": kept,
            "totalSegments": self.total, "speechSeconds": (seconds * 1000.).round() / 1000.,
        })
    }

    pub fn stream_summary(&self) -> Result<Value> {
        let (kept, speech_samples, owner_pcm) = self.resolve_owner();
        let mut result = self.summary_with(kept, speech_samples);
        let all_kept = kept != 0 && kept == self.total;
        let (sample_count, adapted) = self.maybe_adapt(all_kept);
        result["allSegmentsKept"] = json!(all_kept);
        result["voiceprintSamples"] = json!(sample_count);
        result["voiceprintAdapted"] = json!(adapted);
        if !all_kept && kept > 0 {
            result["ownerWavBase64"] = Value::String(audio::wav_base64(&owner_pcm)?);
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
    let (kept, speech_samples, owner_pcm) = segments.resolve_owner();
    let all_kept = kept != 0 && kept == segments.total;
    let (sample_count, adapted) = segments.maybe_adapt(all_kept);
    let mut result = segments.summary_with(kept, speech_samples);
    result["filterSeconds"] = json!(start.elapsed().as_secs_f64());
    result["voiceprintSamples"] = json!(sample_count);
    result["voiceprintAdapted"] = json!(adapted);
    if kept > 0 {
        let audio = if segments.enforce_lock {
            &owner_pcm
        } else {
            &clean
        };
        result["wavBase64"] = Value::String(audio::wav_base64(audio)?);
    }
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

    #[test]
    fn solo_speaker_drift_passes_and_adapts_while_stranger_and_bystander_are_blocked() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vp.json");
        for _ in 0..4 {
            Voiceprint::enroll(&path, unit_vec(0, 1, 1.0), 1.5).unwrap();
        }
        let owner = Voiceprint::load(&path).unwrap();

        // 1. Solo owner on new mic/room scoring 0.34 (< 0.45 threshold, >= 0.22 early solo floor):
        //    must pass through AND adapt instead of deadlocking.
        let drift_emb = unit_vec(0, 2, 0.34);
        let segs = Segments {
            path: path.clone(),
            owner: owner.clone(),
            enforce_lock: true,
            auto_adapt: true,
            threshold: 0.45,
            bypass: false,
            total: 1,
            kept: 0,
            speech_samples: 0,
            best: Some(0.34),
            scored: vec![ScoredSegment {
                score: 0.34,
                samples: vec![0.1; 20_000],
                embedding: drift_emb,
            }],
        };
        let (kept, _, _) = segs.resolve_owner();
        assert_eq!(kept, 1);
        let (count, adapted) = segs.maybe_adapt(true);
        assert!(adapted);
        assert_eq!(count, 5);

        // 2. Unrelated stranger speaking alone (score 0.12 < solo_floor): still blocked.
        let stranger = Segments {
            path: path.clone(),
            owner: Voiceprint::load(&path).unwrap(),
            enforce_lock: true,
            auto_adapt: true,
            threshold: 0.45,
            bypass: false,
            total: 1,
            kept: 0,
            speech_samples: 0,
            best: Some(0.12),
            scored: vec![ScoredSegment {
                score: 0.12,
                samples: vec![0.1; 20_000],
                embedding: unit_vec(0, 3, 0.12),
            }],
        };
        assert_eq!(stranger.resolve_owner().0, 0);

        // 3. Mixed 2-speaker turn (owner 0.85 + bystander 0.10): keeps only owner, does NOT adapt.
        let mixed = Segments {
            path: path.clone(),
            owner: Voiceprint::load(&path).unwrap(),
            enforce_lock: true,
            auto_adapt: true,
            threshold: 0.45,
            bypass: false,
            total: 2,
            kept: 0,
            speech_samples: 0,
            best: Some(0.85),
            scored: vec![
                ScoredSegment {
                    score: 0.85,
                    samples: vec![0.1; 20_000],
                    embedding: unit_vec(0, 4, 0.85),
                },
                ScoredSegment {
                    score: 0.10,
                    samples: vec![0.1; 20_000],
                    embedding: unit_vec(0, 5, 0.10),
                },
            ],
        };
        assert!(!mixed.is_solo_speaker());
        let (mixed_kept, _, _) = mixed.resolve_owner();
        assert_eq!(mixed_kept, 1);
        assert!(!mixed.maybe_adapt(false).1);
    }
}
