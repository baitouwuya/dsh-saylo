import base64
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np


NATIVE = Path(__file__).resolve().parents[1] / "native"
spec = importlib.util.spec_from_file_location("qwen_worker", NATIVE / "qwen3-asr-worker.py")
worker = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = worker
with patch.object(sys, "path", [str(NATIVE), *sys.path]):
    spec.loader.exec_module(worker)

RATE = worker.SAMPLE_RATE
PCM = np.full(2 * RATE, 0.25, dtype=np.float32)
CHUNK = base64.b64encode((PCM * 32768).astype(np.int16)).decode()
WAV = base64.b64encode(worker.encode_wav_16k_mono(PCM)).decode()
PROMPT = "Apps: Mail; Terms: DeepSeek, VoiceCapture; UI: Notes"


def fake_torch_session():
    session = worker.TorchQwenSession.__new__(worker.TorchQwenSession)
    session._accepts_context = True
    session._torch = SimpleNamespace(inference_mode=nullcontext)
    session._model = Mock()
    session._model.transcribe.return_value = [SimpleNamespace(text="hello", language="English")]
    session.close = Mock()
    return session


class QwenWorkerTests(unittest.TestCase):
    def setUp(self):
        self.session = fake_torch_session()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "voiceprint.json"
        self.engine = worker.AudioFilterEngine(models_dir=folder.name, voiceprint_path=self.path)

    def commands(self, *messages):
        lines = [json.dumps({"id": i, **msg}) for i, msg in enumerate(messages)]
        replies = []
        with patch.object(sys, "stdin", io.StringIO("\n".join(lines))), \
             patch.object(sys, "platform", "linux"), \
             patch.object(worker, "emit", replies.append), \
             patch.object(worker, "TorchQwenSession", return_value=self.session), \
             patch.object(worker, "AudioFilterEngine", return_value=self.engine):
            worker.main()
        self.assertEqual(replies[0]["type"], "ready")
        self.assertEqual([r["id"] for r in replies[1:]], list(range(len(messages))))
        return replies[1:]

    def test_hotwords_extracted_once_before_torch_inference(self):
        with patch.object(worker, "extract_clean_hotwords", wraps=worker.extract_clean_hotwords) as extract:
            reply, = self.commands({"cmd": "transcribe", "context": PROMPT, "wavBase64": WAV, "alreadyFiltered": True})
        self.assertEqual(reply["text"], "hello")
        extract.assert_called_once_with(PROMPT)
        self.assertEqual(self.session._model.transcribe.call_args.kwargs["context"], "DeepSeek, VoiceCapture")

    def test_live_prompt_stays_empty_and_stream_survives_unload_and_model_switch(self):
        self.session.init_streaming = Mock(wraps=self.session.init_streaming)
        start, unload, switch, chunk, finish, idle = self.commands(
            {"cmd": "stream_start", "streamId": "a", "context": PROMPT, "alreadyFiltered": True},
            {"cmd": "unload"},
            {"cmd": "stream_start", "streamId": "b", "model": "Qwen/Qwen3-ASR-0.6B"},
            {"cmd": "stream_chunk", "streamId": "a", "pcmBase64": CHUNK},
            {"cmd": "stream_finish", "streamId": "a"},
            {"cmd": "unload"},
        )
        self.assertEqual(start["streamId"], "a")
        for rejected in (unload, switch):
            self.assertFalse(rejected["ok"])
            self.assertIn("active", rejected["error"])
        self.assertEqual(self.session.init_streaming.call_args.kwargs["context"], "")
        self.assertEqual(self.session._model.transcribe.call_args.kwargs["context"], "")
        self.assertEqual((chunk["text"], chunk["stableText"], finish["text"]), ("hello",) * 3)
        self.assertTrue(idle["unloaded"])
        self.session.close.assert_called_once()

    def test_cancel_releases_only_the_named_stream(self):
        replies = self.commands(
            {"cmd": "stream_start", "streamId": "a", "alreadyFiltered": True},
            {"cmd": "stream_start", "streamId": "b", "alreadyFiltered": True},
            {"cmd": "stream_cancel", "streamId": "a"},
            {"cmd": "stream_chunk", "streamId": "a", "pcmBase64": CHUNK},
            {"cmd": "unload"},
            {"cmd": "stream_finish", "streamId": "b", "pcmBase64": CHUNK},
            {"cmd": "unload"},
        )
        self.assertEqual([r["ok"] for r in replies], [True, True, True, False, False, True, True])
        self.assertEqual(replies[5]["text"], "hello")

    def test_window_reuse_rollover_carry_and_tail_stitching(self):
        state = worker.TorchStreamState(chunk_size_sec=1, max_window_sec=2)
        window = state.window
        model = self.session._model.transcribe
        model.side_effect = [SimpleNamespace(text=text) for text in ("one", "one two", "two three")]
        with patch.object(np, "concatenate", side_effect=AssertionError("unexpected audio copy")):
            for i in range(20):
                self.session.feed_audio(PCM[i * 1600:(i + 1) * 1600], state)
                self.assertEqual(model.call_count, (i + 1) // 10)
            self.assertIs(state.window, window)
            self.assertEqual(state.window_samples, 9600)
            self.assertEqual(state.committed_text, "one two")
            self.session.feed_audio(np.zeros(800, dtype=np.float32), state)
            self.session.finish_streaming(state)
        self.assertEqual(state.text, "one two three")
        tail, rate = model.call_args.kwargs["audio"]
        self.assertEqual((tail.size, rate), (10400, RATE))
        np.testing.assert_array_equal(tail[:9600], PCM[-9600:])
        np.testing.assert_array_equal(tail[9600:], 0)

    def enable_speaker(self):
        self.engine.availability = Mock(return_value={
            "voiceprintReady": True, "noiseFilterReady": True, "denoiserReady": False,
        })
        self.engine.start_stream_denoiser = Mock(return_value=False)
        self.engine.segment_speech = lambda pcm: [pcm]
        self.engine.compute_embedding = Mock(return_value=np.array([1., 0.], dtype=np.float32))

    def test_stream_cannot_repopulate_cleared_or_reenrolled_profile(self):
        self.enable_speaker()
        for action in ("clear_voiceprint", "enroll_voiceprint"):
            with self.subTest(action=action):
                self.engine.enroll_voiceprint(PCM)
                replies = self.commands(
                    {"cmd": "stream_start", "streamId": "a", "autoVoiceprint": True},
                    {"cmd": "stream_chunk", "streamId": "a", "pcmBase64": CHUNK},
                    {"cmd": action, "wavBase64": WAV},
                    {"cmd": "stream_finish", "streamId": "a"},
                    {"cmd": "voiceprint_status"},
                )
                self.assertTrue(all(r["ok"] for r in replies), replies)
                self.assertEqual(replies[3]["text"], "hello")
                self.assertEqual(replies[4]["sampleCount"], 0 if action == "clear_voiceprint" else 2)

    def test_fallback_retains_solo_speech_but_adapts_only_confident_matches(self):
        self.enable_speaker()
        for _ in range(3):
            self.engine.enroll_voiceprint(PCM)
        for score, expected_count in [(0.34, 3), (0.39, 3), (0.41, 4)]:
            self.engine.compute_embedding.return_value = np.array([score, (1 - score ** 2) ** 0.5], dtype=np.float32)
            result = self.engine.filter_pcm(PCM, speaker_lock=True, auto_voiceprint=True)
            self.assertTrue(result.all_segments_kept)
            self.assertEqual(self.engine.voiceprint_status()["sampleCount"], expected_count)
        for _ in range(22):
            self.engine.enroll_voiceprint(PCM)
        self.assertEqual(self.engine.voiceprint_status()["sampleCount"], 24)

    def test_fallback_durations_exclude_padding_and_include_unscored_speech(self):
        self.enable_speaker()
        self.engine.enroll_voiceprint(PCM)
        self.engine.segment_speech = lambda pcm: [pcm, pcm[:4000], pcm[:800]]
        self.engine.compute_embedding.side_effect = [np.array([1., 0.]), np.array([0., 1.])] * 2
        offline, _, _, stream = self.commands(
            {"cmd": "preprocess_audio", "wavBase64": WAV, "speakerLock": True},
            {"cmd": "stream_start", "streamId": "a", "speakerLock": True, "context": PROMPT},
            {"cmd": "stream_chunk", "streamId": "a", "pcmBase64": CHUNK},
            {"cmd": "stream_finish", "streamId": "a"},
        )
        for result in (offline, stream):
            self.assertEqual(result["keptSpeechSeconds"], 2.0)
            self.assertEqual(result["rejectedSpeechSeconds"], 0.3)
            self.assertFalse(result["allSegmentsKept"])
        prompts = [call.kwargs["context"] for call in self.session._model.transcribe.call_args_list]
        self.assertEqual(prompts, ["", "DeepSeek, VoiceCapture"])
