# -*- coding: utf-8 -*-
"""Runtime de áudio falso para testes (substitui Piper no LocalProvider).

Usa só a stdlib. Lê o audio-job.json, emite progresso e grava um WAV válido de
0,25 s (silêncio). Comportamentos especiais pelo texto:
  - contém "FAIL" -> emite error ENGINE_UNAVAILABLE
  - voice == "missing" -> emite error MODEL_UNAVAILABLE
"""
import json
import os
import sys
import time
import wave


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


job = json.load(open(sys.argv[1], "r", encoding="utf-8"))
text = job.get("text") or ""
emit({"type": "log", "message": "fake audio runtime: voice=%s emotion=%s" % (job.get("voice"), job.get("emotion"))})
emit({"type": "progress", "percent": 5, "message": "Carregando a voz falsa…"})
time.sleep(0.01)

if job.get("voice") == "missing":
    emit({"type": "error", "code": "MODEL_UNAVAILABLE", "message": "A voz 'missing' não está instalada."})
    sys.exit(1)
if "FAIL" in text:
    emit({"type": "progress", "percent": 30, "message": "Sintetizando…"})
    emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": "falha simulada do áudio"})
    sys.exit(1)

emit({"type": "progress", "percent": 50, "message": "Sintetizando narração (1/2)…"})
time.sleep(0.01)
emit({"type": "progress", "percent": 88, "message": "Sintetizando narração (2/2)…"})
out_dir = job["outputDir"]
os.makedirs(out_dir, exist_ok=True)
out_path = os.path.join(out_dir, "result.wav")
sample_rate = 22050
frames = int(sample_rate * 0.25)
with wave.open(out_path, "wb") as wav:
    wav.setnchannels(1)
    wav.setsampwidth(2)
    wav.setframerate(sample_rate)
    wav.writeframes(b"\x00\x00" * frames)
emit({"type": "progress", "percent": 94, "message": "Salvando o áudio…"})
emit(
    {
        "type": "result",
        "files": [{"path": os.path.abspath(out_path), "mime": "audio/wav", "kind": "audio", "durationSec": 0.25, "sampleRate": sample_rate}],
        "meta": {
            "engine": "fake-piper",
            "voice": job.get("voice"),
            "emotion": job.get("emotion"),
            "emotionIntensity": job.get("emotionIntensity"),
            "speed": job.get("speed"),
            "pitch": job.get("pitch"),
            "volume": job.get("volume"),
            "sentencePauseMs": job.get("sentencePauseMs"),
            "durationSec": 0.25,
            "sampleRate": sample_rate,
            "chars": len(text),
        },
    }
)
