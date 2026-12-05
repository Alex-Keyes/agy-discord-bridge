#!/usr/bin/env bash
set -euo pipefail

STATE_DIR="${DISCORD_STATE_DIR:-$HOME/.agy-discord}"
VENV_DIR="${AGY_VOICE_VENV:-$STATE_DIR/voice-venv}"
MODELS_DIR="${AGY_VOICE_MODELS_DIR:-$STATE_DIR/voice-models}"
STT_MODEL="${AGY_VOICE_STT_MODEL:-base.en}"
PIPER_VOICE="${AGY_VOICE_PIPER_VOICE:-en_US-lessac-medium}"

echo "[setup-voice] State dir:  $STATE_DIR"
echo "[setup-voice] Venv dir:   $VENV_DIR"
echo "[setup-voice] Models dir: $MODELS_DIR"

mkdir -p "$MODELS_DIR/kokoro" "$MODELS_DIR/piper" "$MODELS_DIR/whisper"

if command -v uv >/dev/null 2>&1; then
  if [ ! -x "$VENV_DIR/bin/python" ]; then
    uv venv --python 3.12 "$VENV_DIR"
  fi
  uv pip install --python "$VENV_DIR/bin/python" \
    faster-whisper kokoro-onnx piper-tts soundfile numpy
else
  if [ ! -x "$VENV_DIR/bin/python" ]; then
    python3 -m venv "$VENV_DIR"
  fi
  "$VENV_DIR/bin/pip" install --upgrade pip
  "$VENV_DIR/bin/pip" install faster-whisper kokoro-onnx piper-tts soundfile numpy
fi

if [ ! -f "$MODELS_DIR/kokoro/kokoro-v1.0.int8.onnx" ]; then
  echo "[setup-voice] Downloading Kokoro v1.0 int8 ONNX model..."
  curl -fL --progress-bar -o "$MODELS_DIR/kokoro/kokoro-v1.0.int8.onnx" \
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx"
fi

if [ ! -f "$MODELS_DIR/kokoro/voices-v1.0.bin" ]; then
  echo "[setup-voice] Downloading Kokoro v1.0 voices..."
  curl -fL --progress-bar -o "$MODELS_DIR/kokoro/voices-v1.0.bin" \
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin"
fi

if [ ! -f "$MODELS_DIR/piper/${PIPER_VOICE}.onnx" ]; then
  echo "[setup-voice] Downloading Piper voice ${PIPER_VOICE}..."
  "$VENV_DIR/bin/python" -m piper.download_voices --download-dir "$MODELS_DIR/piper" "$PIPER_VOICE"
fi

echo "[setup-voice] Running TTS -> PCM -> STT smoke test..."
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
"$VENV_DIR/bin/python" "$SCRIPT_DIR/voice_worker.py" \
  --models-dir "$MODELS_DIR" \
  --stt-model "$STT_MODEL" \
  --smoke-test

echo "[setup-voice] Done! Voice runtime is ready."
