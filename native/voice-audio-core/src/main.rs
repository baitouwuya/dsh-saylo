mod audio;
mod filter;
#[cfg(all(test, target_os = "macos"))]
mod macos_e2e;
mod sherpa;
mod stream;
mod voiceprint;

use anyhow::{Context, Result, ensure};
use filter::Options;
use serde::Deserialize;
use serde_json::{Value, json};
use sherpa::{Api, Models};
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::{env, process};
use stream::Stream;
use voiceprint::{ProfileGeneration, Voiceprint};

#[derive(Deserialize)]
#[serde(
    tag = "cmd",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Command {
    Ping,
    Quit,
    #[serde(alias = "status")]
    VoiceprintStatus,
    EnrollVoiceprint {
        wav_base64: String,
    },
    ClearVoiceprint,
    #[serde(alias = "filter")]
    PreprocessAudio {
        wav_base64: String,
        #[serde(flatten)]
        options: Options,
    },
    StreamStart {
        stream_id: String,
        #[serde(flatten)]
        options: Options,
        #[serde(default)]
        auto_stop_on_pause: bool,
        pause_stop_ms: Option<i32>,
    },
    StreamChunk {
        stream_id: String,
        pcm_base64: String,
    },
    StreamFinish {
        stream_id: String,
        #[serde(default)]
        pcm_base64: String,
    },
    StreamCancel {
        stream_id: String,
    },
}

struct Engine<'a> {
    models: Models<'a>,
    path: PathBuf,
    profile_generation: ProfileGeneration,
    stream: Option<Stream>,
}

impl Engine<'_> {
    fn handle(&mut self, command: Command) -> Result<Value> {
        let path = &self.path;
        let models = &mut self.models;
        match command {
            Command::Ping => Ok(json!({"pong": true, "engine": "rust"})),
            Command::Quit => Ok(json!({})),
            Command::VoiceprintStatus => {
                Ok(filter::status(models, Voiceprint::load(path)?.as_ref()))
            }
            Command::ClearVoiceprint => {
                Voiceprint::clear(path)?;
                self.profile_generation.advance();
                Ok(filter::status(models, None))
            }
            Command::EnrollVoiceprint { wav_base64 } => {
                let result = filter::enroll(models, path, audio::wav(&wav_base64)?)?;
                self.profile_generation.advance();
                Ok(result)
            }
            Command::PreprocessAudio {
                wav_base64,
                mut options,
            } => {
                options.profile_generation = self.profile_generation.clone();
                filter::preprocess(models, path, options, audio::wav(&wav_base64)?)
            }
            Command::StreamStart {
                stream_id,
                mut options,
                auto_stop_on_pause,
                pause_stop_ms,
            } => {
                ensure!(!stream_id.trim().is_empty(), "Missing streamId");
                options.profile_generation = self.profile_generation.clone();
                let stream = Stream::start(
                    models,
                    path,
                    stream_id,
                    options,
                    auto_stop_on_pause,
                    pause_stop_ms.unwrap_or(1200),
                )?;
                let result = json!({"streamId": stream.id});
                self.stream = Some(stream);
                Ok(result)
            }
            Command::StreamChunk {
                stream_id,
                pcm_base64,
            } => {
                let stream = self
                    .stream
                    .as_mut()
                    .filter(|s| s.id == stream_id)
                    .context("Unknown or expired streamId")?;
                stream.process(models, &pcm_base64, false)
            }
            Command::StreamFinish {
                stream_id,
                pcm_base64,
            } => {
                let mut stream = self
                    .stream
                    .take_if(|s| s.id == stream_id)
                    .context("Unknown or expired streamId")?;
                stream.process(models, &pcm_base64, true)
            }
            Command::StreamCancel { stream_id } => {
                self.stream.take_if(|s| s.id == stream_id);
                Ok(json!({}))
            }
        }
    }
}

fn emit(output: &mut impl Write, payload: &Value) -> Result<()> {
    serde_json::to_writer(&mut *output, payload)?;
    output.write_all(b"\n")?;
    Ok(output.flush()?)
}

fn main() -> Result<()> {
    let executable = env::current_exe()?;
    let exe = executable
        .parent()
        .context("Executable has no parent directory")?;
    let dir = env::var_os("VOICE_ENHANCE_MODELS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| exe.join("../.models"));
    let path = env::var_os("VOICE_ENHANCE_VOICEPRINT_PATH")
        .map(PathBuf::from)
        .or_else(|| env::home_dir().map(|p| p.join(".dsh/voice-enhance/voiceprint.json")))
        .context("No home directory for voiceprint")?;
    let api = Api::load(exe);
    let mut engine = Engine {
        models: Models::load(api.as_ref(), &dir),
        path,
        profile_generation: ProfileGeneration::default(),
        stream: None,
    };
    let mut output = io::BufWriter::new(io::stdout().lock());
    emit(
        &mut output,
        &json!({"type":"ready", "pid":process::id(), "engine":"rust"}),
    )?;
    for line in io::stdin().lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let mut id = Value::Null;
        let mut quit = false;
        let result = serde_json::from_str::<Value>(&line)
            .and_then(|mut value| {
                if let Some(value) = value.get_mut("id") {
                    id = value.take();
                }
                serde_json::from_value::<Command>(value)
            })
            .map_err(anyhow::Error::from)
            .and_then(|cmd| {
                quit = matches!(cmd, Command::Quit);
                engine.handle(cmd)
            });
        let mut reply = match result {
            Ok(mut value) => {
                value["ok"] = Value::Bool(true);
                value
            }
            Err(e) => json!({"ok":false, "error":e.to_string()}),
        };
        reply["id"] = id;
        emit(&mut output, &reply)?;
        if quit {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_without_an_initialized_library_are_not_ready() {
        let dir = tempfile::tempdir().unwrap();
        for file in ["gtcrn_simple.onnx", "silero_vad.onnx", voiceprint::MODEL] {
            std::fs::write(dir.path().join(file), b"not a model").unwrap();
        }
        let mut engine = Engine {
            models: Models::load(None, dir.path()),
            path: dir.path().join("vp.json"),
            profile_generation: ProfileGeneration::default(),
            stream: None,
        };
        let command = |value| serde_json::from_value::<Command>(value).unwrap();
        let status = engine.handle(command(json!({"cmd": "status"}))).unwrap();
        assert_eq!(status, engine.handle(Command::VoiceprintStatus).unwrap());
        assert_eq!(status["missingModels"], json!([]));
        for key in [
            "sherpaInstalled",
            "ready",
            "denoiserReady",
            "denoiseReady",
            "vadReady",
            "speakerReady",
            "noiseFilterReady",
            "voiceprintReady",
        ] {
            assert_eq!(status[key], false, "{key}");
        }
        let old = engine.profile_generation.clone();
        engine.handle(Command::ClearVoiceprint).unwrap();
        assert!(!old.is_current());

        let samples = vec![0.1; 8000];
        let offline = engine
            .handle(command(json!({
                "cmd": "filter", "wavBase64": audio::wav_base64(&samples).unwrap(),
            })))
            .unwrap();
        engine
            .handle(command(json!({"cmd": "stream_start", "streamId": "a"})))
            .unwrap();
        let stream = engine
            .handle(command(json!({
                "cmd": "stream_finish", "streamId": "a", "pcmBase64": audio::pcm_base64(&samples),
            })))
            .unwrap();
        for summary in [offline, stream] {
            assert_eq!(summary["allSegmentsKept"], true);
            assert_eq!(summary["keptSpeechSeconds"], 0.5);
            assert_eq!(summary["rejectedSpeechSeconds"], 0.0);
        }
    }
}
