use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::cell::Cell;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::Path;
use std::rc::Rc;
use std::time::{SystemTime, UNIX_EPOCH};
use tempfile::NamedTempFile;
use uuid::Uuid;

pub const DIM: usize = 192;
pub const MAX_SAMPLES: usize = 24;
pub const MODEL: &str = "campplus_zh_en.onnx";

/// A turn clones the store's generation at admission. Manual profile changes
/// invalidate earlier turns even if the file was absent both before and after.
#[derive(Clone, Default)]
pub struct ProfileGeneration {
    captured: u64,
    current: Rc<Cell<u64>>,
}

impl ProfileGeneration {
    pub fn advance(&mut self) {
        self.captured = self.current.get() + 1;
        self.current.set(self.captured);
    }

    pub fn is_current(&self) -> bool {
        self.captured == self.current.get()
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sample {
    id: String,
    created_at: u64,
    duration_sec: f64,
    embedding: Vec<f32>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Voiceprint {
    version: u8,
    model: String,
    dim: usize,
    pub updated_at: u64,
    samples: Vec<Sample>,
    centroid: Vec<f32>,
}

fn dot(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

pub fn normalize(v: &mut [f32]) -> Result<()> {
    let norm = dot(v, v).sqrt();
    ensure!(
        norm.is_finite() && norm > 1e-12,
        "Invalid speaker embedding"
    );
    for x in v {
        *x /= norm;
    }
    Ok(())
}

fn round_embedding(v: &mut [f32]) {
    for x in v {
        *x = (*x * 1e6).round_ties_even() / 1e6;
    }
}

impl Voiceprint {
    // Read once per request/turn, not per segment. This also sees atomic
    // replacements made by the Python worker without a second file cache.
    pub fn load(path: &Path) -> Result<Option<Self>> {
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let vp: Self = serde_json::from_slice(&bytes)?;
        ensure!(
            vp.dim == DIM
                && vp.centroid.len() == DIM
                && vp.samples.iter().all(|s| s.embedding.len() == DIM),
            "Invalid voiceprint dimensions"
        );
        Ok(Some(vp))
    }

    pub fn count(&self) -> usize {
        self.samples.len()
    }

    fn save_samples(path: &Path, mut samples: Vec<Sample>) -> Result<Self> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64;
        samples.drain(..samples.len().saturating_sub(MAX_SAMPLES));
        let mut centroid = vec![0.0; DIM];
        for sample in &samples {
            for (dst, src) in centroid.iter_mut().zip(&sample.embedding) {
                *dst += src;
            }
        }
        // Normalizing the sum yields the same unit vector as the mean.
        normalize(&mut centroid)?;
        round_embedding(&mut centroid);
        let vp = Self {
            version: 1,
            model: MODEL.into(),
            dim: DIM,
            updated_at: now,
            samples,
            centroid,
        };
        let parent = path.parent().context("Invalid voiceprint path")?;
        fs::create_dir_all(parent)?;
        let mut file = NamedTempFile::new_in(parent)?;
        file.write_all(&serde_json::to_vec(&vp)?)?;
        file.persist(path)?;
        Ok(vp)
    }

    fn append(
        path: &Path,
        mut samples: Vec<Sample>,
        mut embedding: Vec<f32>,
        duration_sec: f64,
    ) -> Result<Self> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64;
        round_embedding(&mut embedding);
        samples.push(Sample {
            id: Uuid::new_v4().simple().to_string()[..10].to_owned(),
            created_at: now,
            duration_sec,
            embedding,
        });
        Self::save_samples(path, samples)
    }

    pub fn enroll(path: &Path, embedding: Vec<f32>, duration_sec: f64) -> Result<Self> {
        let samples = Self::load(path)?.map(|vp| vp.samples).unwrap_or_default();
        Self::append(path, samples, embedding, duration_sec)
    }

    /// Continuously adapts the owner's voiceprint from real daily dictations (up to 24 diverse
    /// embeddings covering different rooms, microphones, volumes, and languages).
    pub fn adapt(path: &Path, embedding: Vec<f32>, duration_sec: f64) -> Result<(Self, bool)> {
        let samples = if let Some(vp) = Self::load(path)? {
            let max_sim = vp.max_sample_cosine(&embedding);
            // Rapidly collect the first 8 samples; once mature, only absorb genuinely novel
            // acoustic variations so diverse environments are retained without drift.
            let novelty_cap = if vp.samples.len() >= MAX_SAMPLES {
                0.92
            } else {
                0.94
            };
            if vp.samples.len() >= 8 && max_sim >= novelty_cap {
                return Ok((vp, false));
            }
            vp.samples
        } else {
            vec![]
        };
        Ok((Self::append(path, samples, embedding, duration_sec)?, true))
    }

    pub fn max_sample_cosine(&self, unit: &[f32]) -> f32 {
        let cosine = |v: &[f32]| dot(unit, v) / dot(v, v).sqrt().max(1e-12);
        self.samples
            .iter()
            .fold(0.0f32, |best, sample| best.max(cosine(&sample.embedding)))
    }

    pub fn clear(path: &Path) -> Result<()> {
        match fs::remove_file(path) {
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            result => Ok(result?),
        }
    }

    pub fn score(&self, unit: &[f32]) -> f32 {
        // The serialized vectors have been rounded to six decimal places.
        let cosine = |v: &[f32]| dot(unit, v) / dot(v, v).sqrt().max(1e-12);
        self.samples
            .iter()
            .fold(cosine(&self.centroid), |best, sample| {
                best.max(0.97 * cosine(&sample.embedding))
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unit_vector_and_cosine() {
        let mut v = [3., 4.];
        normalize(&mut v).unwrap();
        assert_eq!(v, [0.6, 0.8]);
        assert_eq!(dot(&v, &v), 1.0);
        assert_eq!(dot(&v, &[-0.8, 0.6]), 0.0);
        assert!(normalize(&mut [0., 0.]).is_err());
    }

    #[test]
    fn python_schema_round_trip_centroid_sample_score_and_clear() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/voiceprint.json");
        for i in 0..(MAX_SAMPLES + 2) {
            let mut v = vec![0.; DIM];
            v[i] = 1.;
            Voiceprint::enroll(&path, v, 1.25).unwrap();
        }
        let raw: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(raw["version"], 1);
        assert_eq!(raw["model"], MODEL);
        assert_eq!(raw["dim"], DIM);
        assert_eq!(raw["samples"][0]["durationSec"], 1.25);
        assert!(raw["samples"][0]["createdAt"].is_u64());
        assert_eq!(raw["samples"][0]["id"].as_str().unwrap().len(), 10);
        let vp = Voiceprint::load(&path).unwrap().unwrap();
        assert_eq!(vp.count(), MAX_SAMPLES);
        assert_eq!(vp.centroid[0], 0.);
        assert!((dot(&vp.centroid, &vp.centroid) - 1.).abs() < 1e-5);
        assert_eq!(vp.score(&vp.samples[0].embedding), 0.97);

        // Near-duplicate embedding is skipped by adapt() once mature (>=8 samples)
        let dup = vp.samples[0].embedding.clone();
        let (_, adapted_dup) = Voiceprint::adapt(&path, dup, 1.8).unwrap();
        assert!(!adapted_dup);
        // Novel embedding is absorbed into the rolling 24-sample bank
        let mut novel = vec![0.; DIM];
        novel[DIM - 1] = 1.;
        let (vp2, adapted_novel) = Voiceprint::adapt(&path, novel, 1.8).unwrap();
        assert!(adapted_novel);
        assert_eq!(vp2.count(), MAX_SAMPLES);

        Voiceprint::clear(&path).unwrap();
        assert!(Voiceprint::load(&path).unwrap().is_none());
    }
}
