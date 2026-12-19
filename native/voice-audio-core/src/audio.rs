use anyhow::{Result, ensure};
use base64::{Engine, prelude::BASE64_STANDARD as B64};
use hound::{SampleFormat, WavReader, WavSpec, WavWriter};
use std::io::Cursor;

pub const RATE: i32 = 16_000;
pub const FRAME: usize = 512;
const WAV: WavSpec = WavSpec {
    channels: 1,
    sample_rate: RATE as u32,
    bits_per_sample: 16,
    sample_format: SampleFormat::Int,
};

fn decode(value: i16) -> f32 {
    f32::from(value) / 32768.0
}

fn encode(value: f32) -> i16 {
    // Float-to-int casts saturate, including +1.0; raw PCM round-trips exactly.
    (value * 32768.0).round() as i16
}

pub fn pcm(encoded: &str) -> Result<Vec<f32>> {
    let bytes = B64.decode(encoded)?;
    let (pairs, rest) = bytes.as_chunks::<2>();
    ensure!(rest.is_empty(), "Incomplete PCM16 sample");
    Ok(pairs
        .iter()
        .map(|&pair| decode(i16::from_le_bytes(pair)))
        .collect())
}

pub fn pcm_base64(samples: &[f32]) -> String {
    let mut bytes = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        bytes.extend_from_slice(&encode(s).to_le_bytes());
    }
    B64.encode(bytes)
}

pub fn wav(encoded: &str) -> Result<Vec<f32>> {
    let mut reader = WavReader::new(Cursor::new(B64.decode(encoded)?))?;
    ensure!(reader.spec() == WAV, "Expected 16kHz mono PCM16 WAV");
    Ok(reader
        .samples::<i16>()
        .map(|s| s.map(decode))
        .collect::<hound::Result<_>>()?)
}

pub fn wav_base64(samples: &[f32]) -> Result<String> {
    let mut bytes = Vec::with_capacity(44 + samples.len() * 2);
    let mut writer = WavWriter::new(Cursor::new(&mut bytes), WAV)?;
    for &s in samples {
        writer.write_sample(encode(s))?;
    }
    writer.finalize()?;
    Ok(B64.encode(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pcm16_is_little_endian_and_bit_exact() {
        let raw: Vec<_> = (i16::MIN..=i16::MAX).flat_map(i16::to_le_bytes).collect();
        let encoded = B64.encode(raw);
        let samples = pcm(&encoded).unwrap();
        assert_eq!(samples[0], -1.0);
        assert_eq!(samples[32769], 1.0 / 32768.0);
        assert_eq!(pcm_base64(&samples), encoded);
        assert!(pcm("AA==").is_err());
    }

    #[test]
    fn wav_round_trip_clips_and_checks_format() {
        let encoded = wav_base64(&[-2.0, -0.5, 0.0, 0.25, 1.5]).unwrap();
        assert_eq!(
            wav(&encoded).unwrap(),
            [-1.0, -0.5, 0.0, 0.25, 32767.0 / 32768.0]
        );
        let mut bytes = B64.decode(encoded).unwrap();
        bytes[24..28].copy_from_slice(&8000_u32.to_le_bytes());
        assert!(wav(&B64.encode(bytes)).is_err());
    }
}
