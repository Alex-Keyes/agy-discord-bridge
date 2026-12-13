#!/usr/bin/env python3
"""
Local STT + TTS persistent worker for agy-discord-bridge.

Protocol:
  - Reads newline-delimited JSON commands from stdin.
  - Writes newline-delimited JSON responses to stdout.
  - Logs diagnostics to stderr.

Supported commands:
  - {"id": "...", "cmd": "ping"}
  - {"id": "...", "cmd": "warmup", "tts_engine": "kokoro"|"piper"}
  - {"id": "...", "cmd": "transcribe", "path": "/tmp/in.pcm", "format": "pcm_s16le_48k_stereo"|"wav"}
  - {"id": "...", "cmd": "synthesize", "text": "...", "out_path": "/tmp/out.pcm",
     "engine": "kokoro"|"piper", "voice": "af_heart", "speed": 1.05}
  - {"id": "...", "cmd": "shutdown"}

Also supports standalone CLI mode for smoke testing:
  python voice_worker.py --smoke-test
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
import traceback
from pathlib import Path
from typing import Any, Optional

import numpy as np

DEFAULT_MODELS_DIR = os.path.expanduser("~/.agy-discord/voice-models")
DISCORD_SAMPLE_RATE = 48000
WHISPER_SAMPLE_RATE = 16000


def log(msg: str) -> None:
    sys.stderr.write(f"[voice-worker] {msg}\n")
    sys.stderr.flush()


def resample_linear(samples: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    if src_sr == dst_sr or samples.size == 0:
        return samples.astype(np.float32, copy=False)
    dst_len = int(round(samples.size * dst_sr / src_sr))
    if dst_len <= 0:
        return np.zeros(0, dtype=np.float32)
    x_old = np.linspace(0.0, 1.0, samples.size, endpoint=False)
    x_new = np.linspace(0.0, 1.0, dst_len, endpoint=False)
    return np.interp(x_new, x_old, samples).astype(np.float32)


def pcm48k_stereo_to_16k_mono(pcm_bytes: bytes) -> np.ndarray:
    """Convert raw 48kHz stereo s16le PCM to 16kHz mono float32 in [-1, 1]."""
    # Trim any incomplete stereo frame (4 bytes = 2 channels * 2 bytes)
    usable = (len(pcm_bytes) // 4) * 4
    if usable == 0:
        return np.zeros(0, dtype=np.float32)
    stereo = np.frombuffer(pcm_bytes[:usable], dtype=np.int16).reshape(-1, 2)
    mono48 = stereo.astype(np.float32).mean(axis=1) / 32768.0
    # Exact 3:1 boxcar decimation (48000 / 3 = 16000)
    n3 = (mono48.size // 3) * 3
    if n3 == 0:
        return np.zeros(0, dtype=np.float32)
    return mono48[:n3].reshape(-1, 3).mean(axis=1).astype(np.float32)


def load_audio_16k_mono(path: str, fmt: str) -> np.ndarray:
    if fmt == "pcm_s16le_48k_stereo":
        with open(path, "rb") as f:
            raw = f.read()
        return pcm48k_stereo_to_16k_mono(raw)

    import soundfile as sf

    data, sr = sf.read(path, dtype="float32", always_2d=True)
    mono = data.mean(axis=1)
    return resample_linear(mono, int(sr), WHISPER_SAMPLE_RATE)


def mono_float_to_discord_pcm48k_stereo(
    samples: np.ndarray,
    src_sr: int,
    trailing_silence_ms: int = 50,
) -> bytes:
    """Resample mono float32 audio to 48kHz stereo s16le PCM bytes for Discord."""
    if samples.size == 0:
        return b""
    resampled = resample_linear(samples, src_sr, DISCORD_SAMPLE_RATE)
    if trailing_silence_ms > 0:
        pad = np.zeros(int(DISCORD_SAMPLE_RATE * trailing_silence_ms / 1000), dtype=np.float32)
        resampled = np.concatenate([resampled, pad])
    clipped = np.clip(resampled, -1.0, 1.0)
    pcm16 = (clipped * 32767.0).astype(np.int16)
    stereo = np.repeat(pcm16[:, None], 2, axis=1)
    return stereo.tobytes()


class VoiceWorker:
    def __init__(
        self,
        models_dir: str,
        stt_model_name: str,
        default_tts_engine: str,
        default_tts_voice: str,
        default_tts_speed: float,
        cpu_threads: int,
    ) -> None:
        self.models_dir = Path(models_dir)
        self.stt_model_name = stt_model_name
        self.default_tts_engine = default_tts_engine
        self.default_tts_voice = default_tts_voice
        self.default_tts_speed = default_tts_speed
        self.cpu_threads = cpu_threads

        self._whisper: Any = None
        self._kokoro: Any = None
        self._piper: Any = None
        self._piper_voice_name: Optional[str] = None

    def _get_whisper(self) -> Any:
        if self._whisper is None:
            from faster_whisper import WhisperModel

            t0 = time.perf_counter()
            whisper_dir = self.models_dir / "whisper"
            whisper_dir.mkdir(parents=True, exist_ok=True)
            self._whisper = WhisperModel(
                self.stt_model_name,
                device="cpu",
                compute_type="int8",
                download_root=str(whisper_dir),
                cpu_threads=self.cpu_threads,
            )
            log(f"Loaded faster-whisper '{self.stt_model_name}' (int8) in {(time.perf_counter() - t0)*1000:.0f}ms")
        return self._whisper

    def _kokoro_paths(self) -> tuple[Path, Path]:
        kokoro_dir = self.models_dir / "kokoro"
        int8_model = kokoro_dir / "kokoro-v1.0.int8.onnx"
        fp32_model = kokoro_dir / "kokoro-v1.0.onnx"
        model_path = int8_model if int8_model.exists() else fp32_model
        voices_path = kokoro_dir / "voices-v1.0.bin"
        return model_path, voices_path

    def _piper_model_path(self, voice_name: str) -> Path:
        piper_dir = self.models_dir / "piper"
        candidate = piper_dir / f"{voice_name}.onnx"
        if candidate.exists():
            return candidate
        # Fallback to any .onnx file present in piper dir
        if piper_dir.exists():
            onnx_files = sorted(piper_dir.glob("*.onnx"))
            if onnx_files:
                return onnx_files[0]
        return candidate

    def _make_ort_session(self, model_path: Path) -> Any:
        import onnxruntime as ort

        so = ort.SessionOptions()
        so.intra_op_num_threads = self.cpu_threads
        so.inter_op_num_threads = 1
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

        avail = ort.get_available_providers()
        if "CUDAExecutionProvider" in avail:
            try:
                return ort.InferenceSession(
                    str(model_path),
                    sess_options=so,
                    providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
                )
            except Exception as exc:
                log(f"CUDAExecutionProvider unavailable for {model_path.name} ({exc}); using CPU")

        return ort.InferenceSession(
            str(model_path),
            sess_options=so,
            providers=["CPUExecutionProvider"],
        )

    def _get_kokoro(self) -> Any:
        if self._kokoro is None:
            from kokoro_onnx import Kokoro

            model_path, voices_path = self._kokoro_paths()
            if not model_path.exists() or not voices_path.exists():
                raise FileNotFoundError(
                    f"Kokoro model files missing in {self.models_dir / 'kokoro'} "
                    f"(expected {model_path.name} and {voices_path.name})"
                )
            t0 = time.perf_counter()
            sess = self._make_ort_session(model_path)
            self._kokoro = Kokoro.from_session(sess, str(voices_path))
            providers = sess.get_providers()
            log(
                f"Loaded kokoro-onnx ({model_path.name}, threads={self.cpu_threads}, "
                f"providers={providers}) in {(time.perf_counter() - t0)*1000:.0f}ms"
            )
        return self._kokoro

    def _get_piper(self, voice_name: str) -> Any:
        model_path = self._piper_model_path(voice_name)
        if self._piper is None or self._piper_voice_name != str(model_path):
            try:
                from piper_tts.voice import PiperVoice
            except ImportError:
                from piper.voice import PiperVoice  # type: ignore

            if not model_path.exists():
                raise FileNotFoundError(f"Piper voice model not found: {model_path}")
            t0 = time.perf_counter()
            piper = PiperVoice.load(str(model_path))
            sess = self._make_ort_session(model_path)
            piper.session = sess
            self._piper = piper
            self._piper_voice_name = str(model_path)
            providers = sess.get_providers()
            log(
                f"Loaded piper-tts ({model_path.name}, threads={self.cpu_threads}, "
                f"providers={providers}) in {(time.perf_counter() - t0)*1000:.0f}ms"
            )
        return self._piper

    def _resolve_tts_engine(self, requested: Optional[str]) -> str:
        engine = (requested or self.default_tts_engine).strip().lower()
        if engine == "kokoro":
            model_path, voices_path = self._kokoro_paths()
            if model_path.exists() and voices_path.exists():
                return "kokoro"
            # Graceful fallback to piper if kokoro files aren't downloaded
            if self._piper_model_path("en_US-lessac-medium").exists():
                log("Kokoro model missing; falling back to piper")
                return "piper"
            return "kokoro"
        # Piper requested; fall back to kokoro if piper model is missing
        if self._piper_model_path("en_US-lessac-medium").exists():
            return "piper"
        model_path, voices_path = self._kokoro_paths()
        if model_path.exists() and voices_path.exists():
            log("Piper model missing; falling back to kokoro")
            return "kokoro"
        return "piper"

    def _make_piper_syn_config(self, speed: float) -> Any:
        try:
            from piper_tts.config import SynthesisConfig
        except ImportError:
            try:
                from piper.config import SynthesisConfig  # type: ignore
            except ImportError:
                return None
        clamped = max(0.5, min(2.0, float(speed)))
        return SynthesisConfig(length_scale=1.0 / clamped, sentence_silence=0.0)

    def warmup(self, tts_engine: Optional[str] = None) -> dict[str, Any]:
        t0 = time.perf_counter()
        self._get_whisper()
        engine = self._resolve_tts_engine(tts_engine)
        if engine == "kokoro":
            kokoro = self._get_kokoro()
            use_voice = (self.default_tts_voice or "af_heart").strip()
            if use_voice.startswith("en_US-") or use_voice.startswith("en_GB-"):
                use_voice = "af_heart"
            # Prime ONNX runtime kernels so the first live sentence has no JIT stall
            kokoro.create("Hi.", voice=use_voice, speed=self.default_tts_speed, lang="en-us")
        else:
            voice = self.default_tts_voice if engine == self.default_tts_engine else "en_US-lessac-medium"
            if "_" in voice and not voice.startswith("en_"):
                voice = "en_US-lessac-medium"
            piper = self._get_piper(voice)
            syn_cfg = self._make_piper_syn_config(self.default_tts_speed)
            for _ in (piper.synthesize("Hi.", syn_config=syn_cfg) if syn_cfg is not None else piper.synthesize("Hi.")):
                pass
        return {
            "stt_model": self.stt_model_name,
            "tts_engine": engine,
            "warmup_ms": round((time.perf_counter() - t0) * 1000),
        }

    def transcribe(self, path: str, fmt: str = "pcm_s16le_48k_stereo", language: str = "en") -> dict[str, Any]:
        t0 = time.perf_counter()
        audio = load_audio_16k_mono(path, fmt)
        audio_duration_s = float(audio.size) / WHISPER_SAMPLE_RATE
        if audio_duration_s < 0.2:
            return {
                "text": "",
                "audio_duration_s": round(audio_duration_s, 3),
                "duration_ms": round((time.perf_counter() - t0) * 1000),
                "rms": 0.0,
            }

        rms = float(np.sqrt(np.mean(np.square(audio))))
        if rms < 0.002:
            return {
                "text": "",
                "audio_duration_s": round(audio_duration_s, 3),
                "duration_ms": round((time.perf_counter() - t0) * 1000),
                "rms": round(rms, 6),
            }

        whisper = self._get_whisper()
        segments, info = whisper.transcribe(
            audio,
            language=language or "en",
            vad_filter=True,
            beam_size=1,
            condition_on_previous_text=False,
            no_repeat_ngram_size=3,
            compression_ratio_threshold=2.2,
            log_prob_threshold=-1.0,
        )
        texts: list[str] = []
        for seg in segments:
            # Skip high no-speech-probability phantom segments
            if getattr(seg, "no_speech_prob", 0.0) > 0.75:
                continue
            piece = seg.text.strip()
            if piece:
                texts.append(piece)

        transcript = " ".join(texts).strip()
        # Strip degenerate trailing punctuation repetition (e.g. "// // //") occasionally emitted on codec tail noise
        import re

        transcript = re.sub(r"(?:\s*(?:/+|\\+|\.+|-+|\*+)){4,}\s*$", "", transcript).strip()
        return {
            "text": transcript,
            "audio_duration_s": round(audio_duration_s, 3),
            "duration_ms": round((time.perf_counter() - t0) * 1000),
            "rms": round(rms, 5),
            "language": getattr(info, "language", language),
        }

    def synthesize(
        self,
        text: str,
        out_path: str,
        engine: Optional[str] = None,
        voice: Optional[str] = None,
        speed: Optional[float] = None,
        trailing_silence_ms: Optional[int] = None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        clean = text.strip()
        if not clean:
            Path(out_path).write_bytes(b"")
            return {
                "out_path": out_path,
                "engine": self._resolve_tts_engine(engine),
                "bytes": 0,
                "audio_duration_s": 0.0,
                "duration_ms": 0,
            }

        resolved_engine = self._resolve_tts_engine(engine)
        use_speed = float(speed if speed is not None else self.default_tts_speed)
        pad_ms = 50 if trailing_silence_ms is None else max(0, int(trailing_silence_ms))

        if resolved_engine == "kokoro":
            kokoro = self._get_kokoro()
            use_voice = (voice or self.default_tts_voice or "af_heart").strip()
            # If user switched from piper voice name, default to af_heart
            if use_voice.startswith("en_US-") or use_voice.startswith("en_GB-"):
                use_voice = "af_heart"
            samples, sr = kokoro.create(clean, voice=use_voice, speed=use_speed, lang="en-us")
            samples_np = np.asarray(samples, dtype=np.float32)
            sample_rate = int(sr)
        else:
            use_voice = (voice or self.default_tts_voice or "en_US-lessac-medium").strip()
            if "_" in use_voice and not use_voice.startswith("en_"):
                use_voice = "en_US-lessac-medium"
            piper = self._get_piper(use_voice)
            syn_cfg = self._make_piper_syn_config(use_speed)
            chunks = []
            sample_rate = int(piper.config.sample_rate)
            gen = (
                piper.synthesize(clean, syn_config=syn_cfg)
                if syn_cfg is not None
                else piper.synthesize(clean)
            )
            for chunk in gen:
                chunks.append(chunk.audio_float_array)
                sample_rate = int(chunk.sample_rate)
            samples_np = np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)

        audio_duration_s = float(samples_np.size) / sample_rate if sample_rate > 0 else 0.0
        pcm_bytes = mono_float_to_discord_pcm48k_stereo(
            samples_np, sample_rate, trailing_silence_ms=pad_ms
        )
        Path(out_path).write_bytes(pcm_bytes)

        return {
            "out_path": out_path,
            "engine": resolved_engine,
            "voice": use_voice,
            "bytes": len(pcm_bytes),
            "audio_duration_s": round(audio_duration_s, 3),
            "duration_ms": round((time.perf_counter() - t0) * 1000),
        }

    def handle_command(self, req: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        req_id = req.get("id")
        cmd = req.get("cmd")
        try:
            if cmd == "ping":
                return {"id": req_id, "ok": True, "result": {"pong": True}}, False
            if cmd == "warmup":
                res = self.warmup(req.get("tts_engine"))
                return {"id": req_id, "ok": True, "result": res}, False
            if cmd == "transcribe":
                res = self.transcribe(
                    path=str(req["path"]),
                    fmt=str(req.get("format", "pcm_s16le_48k_stereo")),
                    language=str(req.get("language", "en")),
                )
                return {"id": req_id, "ok": True, "result": res}, False
            if cmd == "synthesize":
                res = self.synthesize(
                    text=str(req.get("text", "")),
                    out_path=str(req["out_path"]),
                    engine=req.get("engine"),
                    voice=req.get("voice"),
                    speed=req.get("speed"),
                    trailing_silence_ms=req.get("trailing_silence_ms"),
                )
                return {"id": req_id, "ok": True, "result": res}, False
            if cmd == "shutdown":
                return {"id": req_id, "ok": True, "result": {"bye": True}}, True
            return {"id": req_id, "ok": False, "error": f"Unknown command: {cmd}"}, False
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            return {"id": req_id, "ok": False, "error": str(exc)}, False


def run_smoke_test(worker: VoiceWorker, engine: Optional[str]) -> int:
    phrase = "Voice bridge smoke test passed. Ready for Discord voice chat."
    with tempfile.NamedTemporaryFile(suffix=".pcm", delete=False) as f:
        pcm_path = f.name
    try:
        warm = worker.warmup(engine)
        tts = worker.synthesize(phrase, pcm_path, engine=engine)
        stt = worker.transcribe(pcm_path, fmt="pcm_s16le_48k_stereo")
        print(
            json.dumps(
                {
                    "ok": True,
                    "warmup": warm,
                    "tts": tts,
                    "stt": stt,
                    "expected": phrase,
                },
                indent=2,
            )
        )
        return 0 if stt["text"] else 1
    finally:
        try:
            os.unlink(pcm_path)
        except OSError:
            pass


def main() -> int:
    parser = argparse.ArgumentParser(description="Local STT + TTS worker for agy-discord-bridge")
    parser.add_argument("--models-dir", default=os.environ.get("AGY_VOICE_MODELS_DIR", DEFAULT_MODELS_DIR))
    parser.add_argument("--stt-model", default=os.environ.get("AGY_VOICE_STT_MODEL", "base.en"))
    parser.add_argument("--tts-engine", default=os.environ.get("AGY_VOICE_TTS_ENGINE", "piper"))
    parser.add_argument("--tts-voice", default=os.environ.get("AGY_VOICE_TTS_VOICE", "en_US-lessac-medium"))
    parser.add_argument("--tts-speed", type=float, default=float(os.environ.get("AGY_VOICE_TTS_SPEED", "1.1")))
    parser.add_argument("--cpu-threads", type=int, default=int(os.environ.get("AGY_VOICE_CPU_THREADS", "4")))
    parser.add_argument("--smoke-test", action="store_true", help="Run a local TTS -> PCM -> STT roundtrip check")
    args = parser.parse_args()

    worker = VoiceWorker(
        models_dir=args.models_dir,
        stt_model_name=args.stt_model,
        default_tts_engine=args.tts_engine,
        default_tts_voice=args.tts_voice,
        default_tts_speed=args.tts_speed,
        cpu_threads=args.cpu_threads,
    )

    if args.smoke_test:
        return run_smoke_test(worker, args.tts_engine)

    # Emit ready banner on stdout so parent knows the worker started cleanly
    sys.stdout.write(json.dumps({"event": "ready"}) + "\n")
    sys.stdout.flush()

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as exc:
            sys.stdout.write(json.dumps({"id": None, "ok": False, "error": f"Invalid JSON: {exc}"}) + "\n")
            sys.stdout.flush()
            continue

        resp, should_exit = worker.handle_command(req)
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()
        if should_exit:
            break

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
