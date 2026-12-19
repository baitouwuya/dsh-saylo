"""Local neural speech denoising (GTCRN), Silero VAD, and CAM++ speaker verification.

Runs completely locally on CPU via sherpa-onnx (~28 MB total models, ~15-80 ms latency)
with graceful degradation when optional models or sherpa-onnx are not installed.
"""

from __future__ import annotations

import json
import os
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

SAMPLE_RATE = 16000
DEFAULT_MODELS_DIR = Path(__file__).resolve().parent.parent / ".models"
DEFAULT_VOICEPRINT_PATH = Path.home() / ".dsh" / "voice-enhance" / "voiceprint.json"

GTCRN_FILE = "gtcrn_simple.onnx"
SILERO_VAD_FILE = "silero_vad.onnx"
CAMPPLUS_FILE = "campplus_zh_en.onnx"


@dataclass
class FilterResult:
    pcm: np.ndarray
    filtered: str | None = None  # "no_speech" | "non_owner" | None
    speaker_score: float | None = None
    kept_segments: int = 0
    total_segments: int = 0
    speech_seconds: float = 0.0
    all_segments_kept: bool = True


def _l2_normalize(vec: np.ndarray) -> np.ndarray:
    norm = float(np.linalg.norm(vec))
    if norm <= 1e-12:
        return vec
    return (vec / norm).astype(np.float32)


def _trim_silence_fallback(pcm: np.ndarray) -> np.ndarray:
    if pcm.size == 0:
        return pcm
    return pcm


class AudioFilterEngine:
    """Manages GTCRN denoiser, Silero VAD, CAM++ speaker embeddings, and local voiceprint."""

    def __init__(
        self,
        models_dir: str | Path | None = None,
        voiceprint_path: str | Path | None = None,
    ) -> None:
        env_models = os.environ.get("VOICE_ENHANCE_MODELS_DIR")
        env_vp = os.environ.get("VOICE_ENHANCE_VOICEPRINT_PATH")
        self.models_dir = Path(models_dir or env_models or DEFAULT_MODELS_DIR)
        self.voiceprint_path = Path(voiceprint_path or env_vp or DEFAULT_VOICEPRINT_PATH)
        self._sherpa = None
        self._sherpa_checked = False
        self._offline_denoiser = None
        self._online_denoiser = None
        self._vad = None
        self._speaker = None
        self._voiceprint: dict[str, Any] | None = None
        self._voiceprint_mtime: float = -1.0

    def _import_sherpa(self):
        if not self._sherpa_checked:
            self._sherpa_checked = True
            try:
                import sherpa_onnx  # type: ignore

                self._sherpa = sherpa_onnx
            except Exception:
                self._sherpa = None
        return self._sherpa

    def model_paths(self) -> dict[str, Path]:
        return {
            "denoiser": self.models_dir / GTCRN_FILE,
            "vad": self.models_dir / SILERO_VAD_FILE,
            "speaker": self.models_dir / CAMPPLUS_FILE,
        }

    def availability(self) -> dict[str, Any]:
        sherpa = self._import_sherpa()
        paths = self.model_paths()
        denoiser_ok = sherpa is not None and paths["denoiser"].is_file()
        vad_ok = sherpa is not None and paths["vad"].is_file()
        speaker_ok = sherpa is not None and paths["speaker"].is_file()
        missing = [name for name, p in paths.items() if not p.is_file()]
        return {
            "sherpaInstalled": sherpa is not None,
            "denoiserReady": denoiser_ok,
            "vadReady": vad_ok,
            "speakerReady": speaker_ok,
            "noiseFilterReady": denoiser_ok or vad_ok,
            "voiceprintReady": vad_ok and speaker_ok,
            "missingModels": missing,
        }

    def _get_offline_denoiser(self):
        if self._offline_denoiser is not None:
            return self._offline_denoiser
        s = self._import_sherpa()
        path = self.models_dir / GTCRN_FILE
        if s is None or not path.is_file():
            return None
        cfg = s.OfflineSpeechDenoiserConfig(
            model=s.OfflineSpeechDenoiserModelConfig(
                gtcrn=s.OfflineSpeechDenoiserGtcrnModelConfig(model=str(path)),
                num_threads=2,
            )
        )
        self._offline_denoiser = s.OfflineSpeechDenoiser(cfg)
        return self._offline_denoiser

    def _get_online_denoiser(self):
        if self._online_denoiser is not None:
            return self._online_denoiser
        s = self._import_sherpa()
        path = self.models_dir / GTCRN_FILE
        if s is None or not path.is_file():
            return None
        cfg = s.OnlineSpeechDenoiserConfig(
            model=s.OfflineSpeechDenoiserModelConfig(
                gtcrn=s.OfflineSpeechDenoiserGtcrnModelConfig(model=str(path)),
                num_threads=2,
            )
        )
        self._online_denoiser = s.OnlineSpeechDenoiser(cfg)
        return self._online_denoiser

    def _get_vad(self):
        if self._vad is not None:
            return self._vad
        s = self._import_sherpa()
        path = self.models_dir / SILERO_VAD_FILE
        if s is None or not path.is_file():
            return None
        cfg = s.VadModelConfig(
            silero_vad=s.SileroVadModelConfig(
                model=str(path),
                threshold=0.45,
                min_silence_duration=0.25,
                min_speech_duration=0.15,
                window_size=512,
                max_speech_duration=6.0,
            ),
            sample_rate=SAMPLE_RATE,
            num_threads=1,
        )
        self._vad = s.VoiceActivityDetector(cfg, buffer_size_in_seconds=60)
        return self._vad

    def _get_speaker(self):
        if self._speaker is not None:
            return self._speaker
        s = self._import_sherpa()
        path = self.models_dir / CAMPPLUS_FILE
        if s is None or not path.is_file():
            return None
        cfg = s.SpeakerEmbeddingExtractorConfig(
            model=str(path),
            num_threads=2,
        )
        self._speaker = s.SpeakerEmbeddingExtractor(cfg)
        return self._speaker

    def start_stream_denoiser(self) -> bool:
        den = self._get_online_denoiser()
        if den is None:
            return False
        den.reset()
        return True

    def denoise_stream_chunk(self, pcm: np.ndarray) -> np.ndarray:
        if pcm.size == 0:
            return pcm
        den = self._get_online_denoiser()
        if den is None:
            return pcm
        out = den.run(pcm.astype(np.float32, copy=False), SAMPLE_RATE)
        return np.asarray(out.samples, dtype=np.float32)

    def flush_stream_denoiser(self, tail: np.ndarray | None = None) -> np.ndarray:
        den = self._get_online_denoiser()
        if den is None:
            return tail if tail is not None else np.zeros(0, dtype=np.float32)
        parts: list[np.ndarray] = []
        if tail is not None and tail.size > 0:
            out = den.run(tail.astype(np.float32, copy=False), SAMPLE_RATE)
            if len(out.samples) > 0:
                parts.append(np.asarray(out.samples, dtype=np.float32))
        flushed = den.flush()
        if len(flushed.samples) > 0:
            parts.append(np.asarray(flushed.samples, dtype=np.float32))
        return np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32)

    def denoise_offline(self, pcm: np.ndarray) -> np.ndarray:
        if pcm.size == 0:
            return pcm
        den = self._get_offline_denoiser()
        if den is None:
            return pcm
        out = den(pcm.astype(np.float32, copy=False), SAMPLE_RATE)
        return np.asarray(out.samples, dtype=np.float32)

    def segment_speech(self, pcm: np.ndarray) -> list[np.ndarray]:
        if pcm.size == 0:
            return []
        vad = self._get_vad()
        if vad is None:
            return [_trim_silence_fallback(pcm)]
        vad.reset()
        arr = np.ascontiguousarray(pcm, dtype=np.float32)
        window = 512
        n = arr.size
        pos = 0
        while pos + window <= n:
            vad.accept_waveform(arr[pos : pos + window])
            pos += window
        if pos < n:
            pad = np.zeros(window, dtype=np.float32)
            pad[: n - pos] = arr[pos:]
            vad.accept_waveform(pad)
        vad.flush()
        segments: list[np.ndarray] = []
        while not vad.empty():
            seg = vad.front
            samples = np.asarray(seg.samples, dtype=np.float32)
            if samples.size > 0:
                segments.append(samples)
            vad.pop()
        vad.reset()
        return segments

    def compute_embedding(self, pcm: np.ndarray) -> np.ndarray:
        extractor = self._get_speaker()
        if extractor is None:
            raise RuntimeError("Speaker verification model is not installed")
        if pcm.size < 1600:
            raise ValueError("Speech segment too short for speaker embedding")
        stream = extractor.create_stream()
        stream.accept_waveform(SAMPLE_RATE, np.ascontiguousarray(pcm, dtype=np.float32))
        stream.input_finished()
        emb = np.asarray(extractor.compute(stream), dtype=np.float32)
        return _l2_normalize(emb)

    def _load_voiceprint(self) -> dict[str, Any] | None:
        if not self.voiceprint_path.is_file():
            self._voiceprint = None
            self._voiceprint_mtime = -1.0
            return None
        try:
            mtime = self.voiceprint_path.stat().st_mtime
            if self._voiceprint is not None and mtime == self._voiceprint_mtime:
                return self._voiceprint
            data = json.loads(self.voiceprint_path.read_text(encoding="utf-8"))
            if not isinstance(data, dict) or not isinstance(data.get("centroid"), list):
                return None
            self._voiceprint = data
            self._voiceprint_mtime = mtime
            return data
        except Exception:
            return None

    def _save_voiceprint(self, data: dict[str, Any]) -> None:
        self.voiceprint_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.voiceprint_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        tmp.replace(self.voiceprint_path)
        self._voiceprint = data
        self._voiceprint_mtime = self.voiceprint_path.stat().st_mtime

    def voiceprint_status(self) -> dict[str, Any]:
        avail = self.availability()
        vp = self._load_voiceprint()
        samples = vp.get("samples", []) if isinstance(vp, dict) else []
        return {
            **avail,
            "enrolled": bool(vp and samples),
            "sampleCount": len(samples),
            "updatedAt": vp.get("updatedAt") if isinstance(vp, dict) else None,
        }

    def enroll_voiceprint(self, pcm: np.ndarray) -> dict[str, Any]:
        avail = self.availability()
        if not avail["voiceprintReady"]:
            missing = ", ".join(avail["missingModels"]) or "sherpa-onnx"
            raise RuntimeError(f"Voiceprint runtime unavailable (missing: {missing})")
        denoised = self.denoise_offline(pcm) if avail["denoiserReady"] else pcm
        segments = self.segment_speech(denoised)
        if not segments:
            raise ValueError("未检测到清晰人声，请靠近麦克风说 2-4 秒 · No clear speech detected")
        speech = np.concatenate(segments)
        speech_sec = speech.size / float(SAMPLE_RATE)
        if speech_sec < 0.8:
            raise ValueError(
                f"有效人声过短（{speech_sec:.1f}s），请至少说 1-3 秒 · Speech too short ({speech_sec:.1f}s)"
            )
        emb = self.compute_embedding(speech)

        existing = self._load_voiceprint()
        samples: list[dict[str, Any]] = []
        if isinstance(existing, dict) and isinstance(existing.get("samples"), list):
            for s in existing["samples"]:
                if isinstance(s, dict) and isinstance(s.get("embedding"), list) and len(s["embedding"]) == emb.size:
                    samples.append(s)

        # Keep up to 5 most recent enrollment samples.
        samples.append({
            "id": uuid.uuid4().hex[:10],
            "createdAt": int(time.time() * 1000),
            "durationSec": round(speech_sec, 2),
            "embedding": [round(float(x), 6) for x in emb.tolist()],
        })
        if len(samples) > 5:
            samples = samples[-5:]

        matrix = np.stack([np.asarray(s["embedding"], dtype=np.float32) for s in samples], axis=0)
        centroid = _l2_normalize(matrix.mean(axis=0))
        payload = {
            "version": 1,
            "model": CAMPPLUS_FILE,
            "dim": int(emb.size),
            "updatedAt": int(time.time() * 1000),
            "samples": samples,
            "centroid": [round(float(x), 6) for x in centroid.tolist()],
        }
        self._save_voiceprint(payload)
        return {
            **self.voiceprint_status(),
            "durationSec": round(speech_sec, 2),
        }

    def clear_voiceprint(self) -> dict[str, Any]:
        if self.voiceprint_path.exists():
            self.voiceprint_path.unlink()
        self._voiceprint = None
        self._voiceprint_mtime = -1.0
        return self.voiceprint_status()

    def _score_embedding(self, emb: np.ndarray, vp: dict[str, Any]) -> float:
        centroid = _l2_normalize(np.asarray(vp["centroid"], dtype=np.float32))
        best = float(np.dot(emb, centroid))
        for s in vp.get("samples") or []:
            vec = s.get("embedding")
            if isinstance(vec, list) and len(vec) == emb.size:
                sample_score = float(np.dot(emb, _l2_normalize(np.asarray(vec, dtype=np.float32))))
                best = max(best, sample_score * 0.97)
        return best

    def filter_pcm(
        self,
        pcm: np.ndarray,
        *,
        already_denoised: bool = False,
        noise_suppression: bool = True,
        speaker_lock: bool = False,
        speaker_threshold: float = 0.45,
    ) -> FilterResult:
        if pcm.size == 0:
            return FilterResult(pcm=pcm, filtered="no_speech", all_segments_kept=False)

        avail = self.availability()
        vp = self._load_voiceprint() if speaker_lock else None
        active_speaker_lock = bool(speaker_lock and vp and avail["voiceprintReady"])
        active_noise = bool(noise_suppression and avail["noiseFilterReady"])

        if not active_noise and not active_speaker_lock:
            return FilterResult(
                pcm=pcm,
                filtered=None,
                kept_segments=1,
                total_segments=1,
                speech_seconds=pcm.size / float(SAMPLE_RATE),
                all_segments_kept=True,
            )

        # Ensure acoustic domain matches enrollment (GTCRN-denoised) for VAD and speaker scoring.
        need_denoise = not already_denoised and avail["denoiserReady"] and (active_noise or active_speaker_lock)
        clean_pcm = self.denoise_offline(pcm) if need_denoise else pcm
        output_source_pcm = clean_pcm if (active_noise or already_denoised) else pcm

        segments = self.segment_speech(clean_pcm)
        if not segments:
            return FilterResult(
                pcm=np.zeros(0, dtype=np.float32),
                filtered="no_speech",
                kept_segments=0,
                total_segments=0,
                speech_seconds=0.0,
                all_segments_kept=False,
            )

        total_speech_sec = sum(seg.size for seg in segments) / float(SAMPLE_RATE)

        if not active_speaker_lock:
            return FilterResult(
                pcm=output_source_pcm,
                filtered=None,
                kept_segments=len(segments),
                total_segments=len(segments),
                speech_seconds=round(total_speech_sec, 3),
                all_segments_kept=True,
            )

        assert vp is not None
        kept: list[np.ndarray] = []
        best_score = -1.0
        for seg in segments:
            seg_sec = seg.size / float(SAMPLE_RATE)
            if seg.size < 1600:
                continue
            emb = self.compute_embedding(seg)
            score = self._score_embedding(emb, vp)
            if score > best_score:
                best_score = score
            # Give a modest grace margin on ultra-short (<0.8s) command words ("允许", "发送").
            effective_thresh = max(0.25, speaker_threshold - 0.06) if seg_sec < 0.8 else speaker_threshold
            if score >= effective_thresh:
                kept.append(seg)

        score_out = round(best_score, 3) if best_score > -1.0 else None
        if not kept:
            return FilterResult(
                pcm=np.zeros(0, dtype=np.float32),
                filtered="non_owner",
                speaker_score=score_out,
                kept_segments=0,
                total_segments=len(segments),
                speech_seconds=0.0,
                all_segments_kept=False,
            )

        pad = np.zeros(int(0.12 * SAMPLE_RATE), dtype=np.float32)
        if len(kept) == 1:
            joined = np.concatenate([pad, kept[0], pad])
        else:
            pieces: list[np.ndarray] = [pad]
            for seg in kept:
                pieces.append(seg)
                pieces.append(pad)
            joined = np.concatenate(pieces)

        kept_sec = sum(seg.size for seg in kept) / float(SAMPLE_RATE)
        return FilterResult(
            pcm=joined,
            filtered=None,
            speaker_score=score_out,
            kept_segments=len(kept),
            total_segments=len(segments),
            speech_seconds=round(kept_sec, 3),
            all_segments_kept=(len(kept) == len(segments)),
        )
