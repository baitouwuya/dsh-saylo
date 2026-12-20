#!/usr/bin/env python3
"""Resident NDJSON stdio worker for local Apple Silicon Qwen3-ASR (MLX)
plus local GTCRN neural denoising, Silero VAD, and CAM++ speaker verification.

Keeps the MLX Qwen3-ASR Session warm in unified memory across push-to-talk turns
and lazy-loads MLX only when ASR is invoked so voiceprint & audio-filter commands
respond quickly without allocating GPU memory.
"""

from __future__ import annotations

import base64
import gc
import inspect
import io
import json
import os
import sys
import time
import wave
from dataclasses import dataclass, field
from types import SimpleNamespace

import numpy as np

from audio_filter import AudioFilterEngine, SAMPLE_RATE


def resolve_torch_model_id(model_id: str) -> str:
    low = model_id.strip().lower()
    if low.startswith("mlx-community/qwen3-asr-0.6b"):
        return "Qwen/Qwen3-ASR-0.6B"
    if low.startswith("mlx-community/qwen3-asr-1.7b"):
        return "Qwen/Qwen3-ASR-1.7B"
    return model_id.strip() or "Qwen/Qwen3-ASR-1.7B"


@dataclass
class TorchStreamState:
    context: str = ""
    language: str | None = None
    chunk_size_sec: float = 0.85
    chunks: list[np.ndarray] = field(default_factory=list)
    total_samples: int = 0
    last_infer_samples: int = 0
    text: str = ""
    stable_text: str = ""


class TorchQwenSession:
    """PyTorch / CUDA (or CPU) Qwen3-ASR session matching the mlx_qwen3_asr.Session interface."""

    def __init__(self, model_id: str) -> None:
        import torch
        from qwen_asr import Qwen3ASRModel

        self._torch = torch
        self.model_id = resolve_torch_model_id(model_id)
        if torch.cuda.is_available():
            dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
            device_map = "cuda:0"
        else:
            dtype = torch.float32
            device_map = "cpu"
        self._model = Qwen3ASRModel.from_pretrained(
            self.model_id,
            dtype=dtype,
            device_map=device_map,
            max_inference_batch_size=1,
            max_new_tokens=512,
        )
        sig = inspect.signature(self._model.transcribe)
        self._accepts_context = "context" in sig.parameters

    def transcribe(self, pcm: np.ndarray, context: str = "", language: str | None = None):
        if pcm.size == 0:
            return SimpleNamespace(text="", language=None)
        audio = np.asarray(pcm, dtype=np.float32)
        kwargs: dict = {"audio": (audio, SAMPLE_RATE), "language": language}
        if self._accepts_context and context:
            kwargs["context"] = context
        with self._torch.inference_mode():
            results = self._model.transcribe(**kwargs)
        first = results[0] if isinstance(results, (list, tuple)) and results else results
        return SimpleNamespace(
            text=str(getattr(first, "text", "") or "").strip(),
            language=getattr(first, "language", None),
        )

    def init_streaming(
        self,
        context: str = "",
        chunk_size_sec: float = 1.0,
        unfixed_chunk_num: int = 1,
        finalization_mode: str = "accuracy",
        language: str | None = None,
    ) -> TorchStreamState:
        _ = (unfixed_chunk_num, finalization_mode)
        return TorchStreamState(
            context=context,
            language=language,
            chunk_size_sec=max(0.65, min(1.5, float(chunk_size_sec or 0.85))),
        )

    def feed_audio(self, pcm: np.ndarray, state: TorchStreamState) -> TorchStreamState:
        if pcm.size > 0:
            chunk = np.asarray(pcm, dtype=np.float32)
            state.chunks.append(chunk)
            state.total_samples += int(chunk.size)
            step = int(SAMPLE_RATE * state.chunk_size_sec)
            if state.total_samples >= int(SAMPLE_RATE * 0.35) and (state.total_samples - state.last_infer_samples) >= step:
                full = np.concatenate(state.chunks)
                res = self.transcribe(full, context=state.context, language=state.language)
                state.last_infer_samples = state.total_samples
                if res.text:
                    state.text = res.text
                    state.stable_text = res.text
        return state

    def finish_streaming(self, state: TorchStreamState) -> TorchStreamState:
        if state.total_samples > 0 and state.total_samples > state.last_infer_samples:
            full = np.concatenate(state.chunks)
            res = self.transcribe(full, context=state.context, language=state.language)
            state.last_infer_samples = state.total_samples
            state.text = res.text
            state.stable_text = res.text
        return state

    def close(self) -> None:
        self._model = None
        gc.collect()
        if self._torch.cuda.is_available():
            try:
                self._torch.cuda.empty_cache()
            except Exception:
                pass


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
    return pcm, (nframes / float(SAMPLE_RATE))


def encode_wav_16k_mono(pcm: np.ndarray) -> bytes:
    clipped = np.clip(pcm, -1.0, 1.0)
    int16 = (clipped * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(int16.tobytes())
    return buf.getvalue()


def decode_pcm16(pcm_b64: str) -> np.ndarray:
    raw = base64.b64decode(pcm_b64)
    if len(raw) % 2 != 0:
        raw = raw[:-1]
    if not raw:
        return np.zeros(0, dtype=np.float32)
    return np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0


@dataclass
class StreamEntry:
    asr_state: object
    context: str
    language: str | None
    noise_suppression: bool
    speaker_lock: bool
    speaker_threshold: float
    denoiser_active: bool
    # Rust owns segmentation and verification for pre-filtered streams.
    chunks: list[np.ndarray] | None


def main() -> None:
    audio_filter = AudioFilterEngine()
    session = None
    loaded_model: str | None = None
    mlx_mod = None
    streams: dict[str, StreamEntry] = {}

    def ensure_session(model_id: str):
        nonlocal session, loaded_model, mlx_mod
        use_mlx = False
        if sys.platform == "darwin":
            try:
                from mlx_qwen3_asr import Session as MlxSession
                import mlx.core as mx
                use_mlx = True
            except ImportError:
                use_mlx = False

        effective_id = model_id if use_mlx else resolve_torch_model_id(model_id)
        if session is not None and loaded_model == effective_id:
            return session, 0.0

        streams.clear()
        if session is not None and hasattr(session, "close"):
            try:
                session.close()
            except Exception:
                pass
        session = None
        loaded_model = None

        t0 = time.perf_counter()
        if use_mlx:
            mlx_mod = mx
            try:
                mx.clear_cache()
            except Exception:
                pass
            session = MlxSession(effective_id)
        else:
            session = TorchQwenSession(effective_id)
        loaded_model = effective_id
        return session, (time.perf_counter() - t0)

    def parse_filter_opts(msg: dict) -> tuple[bool, bool, float]:
        noise = bool(msg.get("noiseSuppression", True))
        lock = bool(msg.get("speakerLock", False))
        try:
            thresh = float(msg.get("speakerThreshold", 0.45))
        except (TypeError, ValueError):
            thresh = 0.45
        thresh = max(0.2, min(0.85, thresh))
        return noise, lock, thresh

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
            elif cmd == "warmup":
                model_id = str(msg.get("model") or "mlx-community/Qwen3-ASR-1.7B-8bit").strip()
                t0 = time.perf_counter()
                s, load_sec = ensure_session(model_id)
                warm_sec = 0.0
                if load_sec > 0.0:
                    tw = time.perf_counter()
                    try:
                        silence = np.zeros(int(SAMPLE_RATE * 0.12), dtype=np.float32)
                        st = s.init_streaming(
                            context="",
                            chunk_size_sec=1.0,
                            unfixed_chunk_num=1,
                            finalization_mode="accuracy",
                        )
                        st = s.feed_audio(silence, st)
                        s.finish_streaming(st)
                    except Exception:
                        pass
                    warm_sec = time.perf_counter() - tw
                emit({
                    "id": req_id,
                    "ok": True,
                    "loaded": loaded_model,
                    "loadSeconds": round(load_sec, 3),
                    "warmSeconds": round(warm_sec, 3),
                    "totalSeconds": round(time.perf_counter() - t0, 3),
                })
            elif cmd == "quit":
                emit({"id": req_id, "ok": True})
                break
            elif cmd == "unload":
                streams.clear()
                if session is not None and hasattr(session, "close"):
                    try:
                        session.close()
                    except Exception:
                        pass
                session = None
                loaded_model = None
                if mlx_mod is not None:
                    try:
                        mlx_mod.clear_cache()
                    except Exception:
                        pass
                emit({"id": req_id, "ok": True, "unloaded": True})
            elif cmd == "voiceprint_status":
                emit({"id": req_id, "ok": True, **audio_filter.voiceprint_status()})
            elif cmd == "enroll_voiceprint":
                wav_b64 = msg.get("wavBase64")
                if not isinstance(wav_b64, str) or not wav_b64:
                    raise ValueError("Missing wavBase64")
                pcm, _ = decode_wav_16k_mono(base64.b64decode(wav_b64))
                res = audio_filter.enroll_voiceprint(pcm)
                emit({"id": req_id, "ok": True, **res})
            elif cmd == "clear_voiceprint":
                res = audio_filter.clear_voiceprint()
                emit({"id": req_id, "ok": True, **res})
            elif cmd == "preprocess_audio":
                wav_b64 = msg.get("wavBase64")
                if not isinstance(wav_b64, str) or not wav_b64:
                    raise ValueError("Missing wavBase64")
                pcm, _ = decode_wav_16k_mono(base64.b64decode(wav_b64))
                noise, lock, thresh = parse_filter_opts(msg)
                t0 = time.perf_counter()
                filtered = audio_filter.filter_pcm(
                    pcm,
                    already_denoised=False,
                    noise_suppression=noise,
                    speaker_lock=lock,
                    speaker_threshold=thresh,
                )
                payload: dict = {
                    "id": req_id,
                    "ok": True,
                    "filtered": filtered.filtered,
                    "speakerScore": filtered.speaker_score,
                    "keptSegments": filtered.kept_segments,
                    "totalSegments": filtered.total_segments,
                    "speechSeconds": filtered.speech_seconds,
                    "filterSeconds": round(time.perf_counter() - t0, 3),
                }
                if filtered.filtered is None and filtered.pcm.size > 0:
                    payload["wavBase64"] = base64.b64encode(encode_wav_16k_mono(filtered.pcm)).decode("ascii")
                emit(payload)
            elif cmd == "stream_start":
                stream_id = str(msg.get("streamId") or "").strip()
                if not stream_id:
                    raise ValueError("Missing streamId")
                model_id = str(msg.get("model") or "mlx-community/Qwen3-ASR-1.7B-8bit").strip()
                context = str(msg.get("context") or "").strip()[:300]
                language = msg.get("language")
                if not language or language == "auto":
                    language = None
                chunk_sec = float(msg.get("chunkSizeSec") or 1.0)
                noise, lock, thresh = parse_filter_opts(msg)
                s, load_sec = ensure_session(model_id)
                streams.clear()
                already_filtered = msg.get("alreadyFiltered") is True
                denoiser_active = not already_filtered and (noise or lock) and audio_filter.start_stream_denoiser()
                asr_state = s.init_streaming(
                    context=context,
                    chunk_size_sec=chunk_sec,
                    unfixed_chunk_num=1,
                    finalization_mode="accuracy",
                    language=language,
                )
                streams[stream_id] = StreamEntry(
                    asr_state=asr_state,
                    context=context,
                    language=language,
                    noise_suppression=noise,
                    speaker_lock=lock,
                    speaker_threshold=thresh,
                    denoiser_active=denoiser_active,
                    chunks=None if already_filtered else [],
                )
                emit({"id": req_id, "ok": True, "streamId": stream_id, "loadSeconds": round(load_sec, 3)})
            elif cmd == "stream_chunk":
                stream_id = str(msg.get("streamId") or "").strip()
                entry = streams.get(stream_id)
                if entry is None or session is None:
                    raise ValueError("Unknown or expired streamId")
                pcm_b64 = msg.get("pcmBase64")
                pcm = decode_pcm16(pcm_b64) if isinstance(pcm_b64, str) and pcm_b64 else np.zeros(0, dtype=np.float32)
                t0 = time.perf_counter()
                if pcm.size > 0:
                    processed = audio_filter.denoise_stream_chunk(pcm) if entry.denoiser_active else pcm
                    if processed.size > 0:
                        if entry.chunks is not None:
                            entry.chunks.append(processed)
                        entry.asr_state = session.feed_audio(processed, entry.asr_state)
                emit({
                    "id": req_id,
                    "ok": True,
                    "text": str(getattr(entry.asr_state, "text", "") or "").strip(),
                    "stableText": str(getattr(entry.asr_state, "stable_text", "") or "").strip(),
                    "inferenceSeconds": round(time.perf_counter() - t0, 3),
                })
            elif cmd == "stream_finish":
                stream_id = str(msg.get("streamId") or "").strip()
                entry = streams.pop(stream_id, None)
                if entry is None or session is None:
                    raise ValueError("Unknown or expired streamId")
                pcm_b64 = msg.get("pcmBase64")
                tail = decode_pcm16(pcm_b64) if isinstance(pcm_b64, str) and pcm_b64 else np.zeros(0, dtype=np.float32)
                t0 = time.perf_counter()
                if entry.denoiser_active:
                    processed_tail = audio_filter.flush_stream_denoiser(tail if tail.size > 0 else None)
                else:
                    processed_tail = tail
                if processed_tail.size > 0:
                    if entry.chunks is not None:
                        entry.chunks.append(processed_tail)
                    entry.asr_state = session.feed_audio(processed_tail, entry.asr_state)

                filtered = None
                if entry.chunks is not None:
                    full_pcm = np.concatenate(entry.chunks) if entry.chunks else np.zeros(0, dtype=np.float32)
                    filtered = audio_filter.filter_pcm(
                        full_pcm,
                        already_denoised=entry.denoiser_active,
                        noise_suppression=entry.noise_suppression,
                        speaker_lock=entry.speaker_lock,
                        speaker_threshold=entry.speaker_threshold,
                    )

                if filtered is not None and filtered.filtered is not None:
                    emit({
                        "id": req_id,
                        "ok": True,
                        "text": "",
                        "filtered": filtered.filtered,
                        "speakerScore": filtered.speaker_score,
                        "inferenceSeconds": round(time.perf_counter() - t0, 3),
                        "model": loaded_model,
                    })
                elif filtered is None or filtered.all_segments_kept:
                    state = session.finish_streaming(entry.asr_state)
                    emit({
                        "id": req_id,
                        "ok": True,
                        "text": str(getattr(state, "text", "") or "").strip(),
                        "speakerScore": filtered.speaker_score if filtered is not None else None,
                        "inferenceSeconds": round(time.perf_counter() - t0, 3),
                        "model": loaded_model,
                    })
                else:
                    # Mixed speaker turn: re-transcribe only the owner's verified speech segments.
                    result = session.transcribe(filtered.pcm, context=entry.context, language=entry.language)
                    emit({
                        "id": req_id,
                        "ok": True,
                        "text": str(getattr(result, "text", "") or "").strip(),
                        "speakerScore": filtered.speaker_score,
                        "keptSegments": filtered.kept_segments,
                        "totalSegments": filtered.total_segments,
                        "inferenceSeconds": round(time.perf_counter() - t0, 3),
                        "model": loaded_model,
                    })
            elif cmd == "stream_cancel":
                stream_id = str(msg.get("streamId") or "").strip()
                streams.pop(stream_id, None)
                emit({"id": req_id, "ok": True})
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
                noise, lock, thresh = parse_filter_opts(msg)
                t0 = time.perf_counter()
                filtered = None if msg.get("alreadyFiltered") is True else audio_filter.filter_pcm(
                    pcm,
                    already_denoised=False,
                    noise_suppression=noise,
                    speaker_lock=lock,
                    speaker_threshold=thresh,
                )
                if filtered is not None and filtered.filtered is not None:
                    emit({
                        "id": req_id,
                        "ok": True,
                        "text": "",
                        "filtered": filtered.filtered,
                        "speakerScore": filtered.speaker_score,
                        "audioSeconds": round(audio_sec, 3),
                        "inferenceSeconds": round(time.perf_counter() - t0, 3),
                        "loadSeconds": 0.0,
                        "model": loaded_model,
                    })
                else:
                    s, load_sec = ensure_session(model_id)
                    t1 = time.perf_counter()
                    result = s.transcribe(pcm if filtered is None else filtered.pcm, context=context, language=language)
                    infer_sec = time.perf_counter() - t1
                    emit({
                        "id": req_id,
                        "ok": True,
                        "text": str(getattr(result, "text", "") or "").strip(),
                        "language": getattr(result, "language", None),
                        "speakerScore": filtered.speaker_score if filtered is not None else None,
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
