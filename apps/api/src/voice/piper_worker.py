#!/usr/bin/env python3
"""Persistent Piper TTS worker for the voice service (keeps the voice model warm).
Usage: piper_worker.py MODEL.onnx [SPEAKER]  (SPEAKER = name like p288 or numeric id; ignored for single-speaker models)
Protocol: one JSON line on stdin {"id": n, "text": "...", "out": "/path.pcm"};
writes 16 kHz mono s16le PCM to `out` and replies {"id": n, "ok": true, "samples": N}."""
import json, sys
import numpy as np
from piper import PiperVoice

try:
    from piper import SynthesisConfig
except ImportError:
    SynthesisConfig = None

voice = PiperVoice.load(sys.argv[1])
TARGET = 16000
spk_arg = sys.argv[2].strip() if len(sys.argv) > 2 and sys.argv[2].strip() else None
id_map = voice.config.speaker_id_map or {}
speaker_id = None
if voice.config.num_speakers > 1:
    if spk_arg is None:
        speaker_id = 0
    elif spk_arg in id_map:
        speaker_id = id_map[spk_arg]
    elif spk_arg.isdigit() and int(spk_arg) < voice.config.num_speakers:
        speaker_id = int(spk_arg)
    else:
        sys.stderr.write(f"unknown speaker {spk_arg!r}\n"); sys.exit(3)
syn_config = SynthesisConfig(speaker_id=speaker_id) if (SynthesisConfig and speaker_id is not None) else None
print(json.dumps({"ready": True, "speaker_id": speaker_id, "speaker": spk_arg if speaker_id is not None else None,
                  "model_rate": voice.config.sample_rate}), flush=True)
for line in sys.stdin:
    try:
        req = json.loads(line)
        parts = []
        rate = TARGET
        for chunk in voice.synthesize(req["text"], syn_config=syn_config):
            rate = chunk.sample_rate
            parts.append(chunk.audio_float_array.astype(np.float32))
        audio = np.concatenate(parts) if parts else np.zeros(0, np.float32)
        if rate != TARGET and len(audio):
            n = int(round(len(audio) * TARGET / rate))
            audio = np.interp(np.linspace(0, len(audio) - 1, n), np.arange(len(audio)), audio)
        pcm = (np.clip(audio, -1, 1) * 32767).astype("<i2")
        with open(req["out"], "wb") as f:
            f.write(pcm.tobytes())
        print(json.dumps({"id": req.get("id"), "ok": True, "samples": int(len(pcm))}), flush=True)
    except Exception as e:  # keep the worker alive
        print(json.dumps({"id": req.get("id") if isinstance(req, dict) else None, "ok": False, "error": str(e)}), flush=True)
