//! Run after copying the release executable to bin/:
//! cargo test macos_e2e -- --ignored --nocapture
use crate::audio::{self, FRAME, RATE};
use base64::{Engine, prelude::BASE64_STANDARD as B64};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Command, Stdio};

fn say(dir: &Path, voice: &str, phrase: &str) -> Vec<f32> {
    let wav = dir.join(format!("{voice}.wav"));
    let status = Command::new("say")
        .args(["-v", voice, "--data-format=LEI16@16000", "-o"])
        .arg(&wav)
        .arg(phrase)
        .status()
        .unwrap();
    assert!(status.success());
    let bytes = std::fs::read(&wav).unwrap();
    std::fs::remove_file(wav).unwrap();
    audio::wav(&B64.encode(bytes)).unwrap()
}

fn stream(
    request: &mut impl FnMut(Value) -> Value,
    name: &str,
    speech: &[f32],
    auto: bool,
) -> Value {
    request(
        json!({"cmd":"stream_start", "streamId":name, "speakerLock":true,
        "noiseSuppression":true, "speakerThreshold":0.45, "autoStopOnPause":auto, "pauseStopMs":1200}),
    );
    let samples = [speech, &vec![0.; RATE as usize * 3 / 2]].concat();
    let mut times = Vec::new();
    let mut endpoint = None;
    let mut last = Value::Null;
    let mut output_samples = 0;
    for frame in samples.chunks(FRAME) {
        last = request(
            json!({"cmd":"stream_chunk", "streamId":name, "pcmBase64":audio::pcm_base64(frame)}),
        );
        output_samples += audio::pcm(last["pcmBase64"].as_str().unwrap())
            .unwrap()
            .len();
        times.push(last["processMs"].as_f64().unwrap());
        if last["endpointReached"] == true {
            assert_eq!(last["speechDetected"], true);
            endpoint.get_or_insert(last["trailingSilenceMs"].as_u64().unwrap());
        }
    }
    let result = request(json!({"cmd":"stream_finish", "streamId":name}));
    output_samples += audio::pcm(result["tailPcmBase64"].as_str().unwrap())
        .unwrap()
        .len();
    assert_eq!(samples.len(), output_samples);
    assert_eq!(endpoint, auto.then_some(1216));
    assert!(
        last["speakerScore"].is_number(),
        "CAM++ was deferred to finish"
    );
    assert_eq!(last["speakerScore"], result["speakerScore"]);
    times.sort_by(f64::total_cmp);
    println!(
        "{name}: score={} kept={}/{} endpoint={endpoint:?} chunk median/p95={:.3}/{:.3} ms, finish={} ms",
        result["speakerScore"],
        result["keptSegments"],
        result["totalSegments"],
        times[times.len() / 2],
        times[times.len() * 95 / 100],
        result["processMs"]
    );
    result
}

#[test]
#[ignore = "requires macOS say, the release binary, sherpa-onnx 2.0.4 and all three models"]
fn real_speech() {
    let dir = tempfile::tempdir().unwrap();
    let profile = dir.path().join("voiceprint.json");
    let mut process = Command::new("../../bin/dsh-voice-audio-macos")
        .env_remove("DYLD_LIBRARY_PATH")
        .env_remove("DYLD_FALLBACK_LIBRARY_PATH")
        .env("VOICE_ENHANCE_VOICEPRINT_PATH", &profile)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = process.stdin.take().unwrap();
    let mut lines = BufReader::new(process.stdout.take().unwrap()).lines();
    let mut read = || serde_json::from_str::<Value>(&lines.next().unwrap().unwrap()).unwrap();
    assert_eq!(
        read(),
        json!({"type":"ready","engine":"rust","pid":process.id()})
    );
    let mut request = |mut body: Value| {
        body["id"] = body["cmd"].clone();
        writeln!(input, "{body}").unwrap();
        let reply = read();
        assert_eq!(reply["id"], body["id"]);
        assert_eq!(reply["ok"], true, "{reply}");
        reply
    };
    let status = request(json!({"cmd":"voiceprint_status"}));
    assert_eq!(status["denoiserReady"], true, "{status}");
    assert_eq!(status["voiceprintReady"], true, "{status}");
    let mut rng = fastrand::Rng::with_seed(42);
    let noise: Vec<_> = (0..3 * RATE).map(|_| rng.f32() * 0.2 - 0.1).collect();
    let noise =
        request(json!({"cmd":"preprocess_audio", "wavBase64":audio::wav_base64(&noise).unwrap()}));
    assert_eq!(noise["filtered"], "no_speech");

    let train = say(
        dir.path(),
        "Tingting",
        "今天北京天气很好，我们一起去公园散步吧。",
    );
    let enrollment =
        request(json!({"cmd":"enroll_voiceprint", "wavBase64":audio::wav_base64(&train).unwrap()}));
    assert_eq!(enrollment["enrolled"], true);
    assert_eq!(enrollment["sampleCount"], 1);
    let mut owner = say(
        dir.path(),
        "Tingting",
        "请帮我整理这份会议记录，下午三点之前发给同事。",
    );
    for s in &mut owner {
        *s += rng.f32() * 0.028 - 0.014;
    }
    let other = say(
        dir.path(),
        "Eddy",
        "This is a different speaker checking the microphone.",
    );
    let accepted = stream(&mut request, "Tingting", &owner, true);
    assert!(accepted["filtered"].is_null());
    assert!(accepted["speakerScore"].as_f64().unwrap() > 0.6);
    assert_eq!(accepted["allSegmentsKept"], true);
    assert!(accepted.get("ownerWavBase64").is_none());
    let rejected = stream(&mut request, "Eddy", &other, false);
    assert_eq!(rejected["filtered"], "non_owner");
    assert!(rejected["speakerScore"].as_f64().unwrap() < 0.35);
    assert!(rejected.get("ownerWavBase64").is_none());
    let mixed = [owner, vec![0.; RATE as usize], other].concat();
    let result = stream(&mut request, "mixed", &mixed, false);
    assert_eq!(result["allSegmentsKept"], false);
    let kept = result["keptSegments"].as_u64().unwrap();
    assert!(kept > 0 && kept < result["totalSegments"].as_u64().unwrap());
    let clean = audio::wav(result["ownerWavBase64"].as_str().unwrap()).unwrap();
    let expected = result["speechSeconds"].as_f64().unwrap() + (kept + 1) as f64 * 0.12;
    assert!((clean.len() as f64 / f64::from(RATE) - expected).abs() < 0.001);
    assert_eq!(
        request(json!({"cmd":"clear_voiceprint"}))["enrolled"],
        false
    );
    assert!(!profile.exists());
    request(json!({"cmd":"quit"}));
    assert!(process.wait().unwrap().success());
}
