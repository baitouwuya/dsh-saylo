#!/usr/bin/env python3
"""Resident NDJSON stdio worker for local Apple Silicon Qwen3-ASR (MLX).

Keeps the MLX Qwen3-ASR Session warm in unified memory across push-to-talk turns
and accepts per-utterance context/hotwords directly into the Qwen3-ASR decoder.
"""

from __future__ import annotations

import base64
import io
import json
import os
import sys
import time
import wave

import numpy as np


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def decode_wav_16k_mono(wav_bytes: bytes) -> tuple[np.ndarray, float]:
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        framerate = wf.getframerate()
        nframes = wf.getnframes()
        if channels != 1 or sampwidth != 2 or framerate != 16000:
            raise ValueError(
                f"Expected 16kHz mono PCM16 WAV, got {framerate}Hz ch={channels} width={sampwidth}"
            )
        raw = wf.readframes(nframes)
    pcm = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    return pcm, (nframes / 16000.0)


def main() -> None:
    from mlx_qwen3_asr import Session
    import mlx.core as mx

    session = None
    loaded_model: str | None = None

    def ensure_session(model_id: str) -> tuple[Session, float]:
        nonlocal session, loaded_model
        if session is not None and loaded_model == model_id:
            return session, 0.0
        session = None
        loaded_model = None
        try:
            mx.clear_cache()
        except Exception:
            pass
        t0 = time.perf_counter()
        session = Session(model_id)
        loaded_model = model_id
        return session, (time.perf_counter() - t0)

    emit({"type": "ready", "pid": os.getpid()})

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            msg = json.loads(line)
            req_id = msg.get("id")
            cmd = msg.get("cmd")
            if cmd == "ping":
                emit({"id": req_id, "ok": True, "pong": True, "loaded": loaded_model})
            elif cmd == "quit":
                emit({"id": req_id, "ok": True})
                break
            elif cmd == "unload":
                session = None
                loaded_model = None
                try:
                    mx.clear_cache()
                except Exception:
                    pass
                emit({"id": req_id, "ok": True, "unloaded": True})
            elif cmd == "warmup":
                model_id = str(msg.get("model") or "mlx-community/Qwen3-ASR-1.7B-8bit").strip()
                _, load_sec = ensure_session(model_id)
                emit({"id": req_id, "ok": True, "loaded": loaded_model, "loadSeconds": round(load_sec, 3)})
            elif cmd == "transcribe":
                model_id = str(msg.get("model") or "mlx-community/Qwen3-ASR-1.7B-8bit").strip()
                wav_b64 = msg.get("wavBase64")
                if not isinstance(wav_b64, str) or not wav_b64:
                    raise ValueError("Missing wavBase64")
                pcm, audio_sec = decode_wav_16k_mono(base64.b64decode(wav_b64))
                context = str(msg.get("context") or "").strip()[:300]
                language = msg.get("language")
                if not language or language == "auto":
                    language = None
                s, load_sec = ensure_session(model_id)
                t0 = time.perf_counter()
                result = s.transcribe(pcm, context=context, language=language)
                infer_sec = time.perf_counter() - t0
                emit({
                    "id": req_id,
                    "ok": True,
                    "text": str(getattr(result, "text", "") or "").strip(),
                    "language": getattr(result, "language", None),
                    "audioSeconds": round(audio_sec, 3),
                    "inferenceSeconds": round(infer_sec, 3),
                    "loadSeconds": round(load_sec, 3),
                    "model": loaded_model,
                })
            else:
                emit({"id": req_id, "ok": False, "error": f"Unknown command: {cmd}"})
        except Exception as exc:
            emit({"id": req_id, "ok": False, "error": str(exc)})


if __name__ == "__main__":
    main()
