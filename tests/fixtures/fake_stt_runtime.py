# -*- coding: utf-8 -*-
"""Runtime de STT falso para testes (substitui Whisper no runLocalStt).

Usa só a stdlib. Lê o stt-job.json e devolve texto + SRT com 2 trechos.
Se o modelDir não tiver config.json ou o audioPath não existir -> erro.
"""
import json
import os
import sys
import time


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


job = json.load(open(sys.argv[1], "r", encoding="utf-8"))
model_dir = str(job.get("modelDir") or "")
audio_path = str(job.get("audioPath") or "")
emit({"type": "progress", "percent": 10, "message": "Carregando o modelo de transcrição (fake)…"})
time.sleep(0.01)

if not model_dir or not os.path.isdir(model_dir) or not os.path.isfile(os.path.join(model_dir, "config.json")):
    emit({"type": "error", "code": "MODEL_UNAVAILABLE", "message": "Pesos do modelo de transcrição não encontrados (fake)."})
    sys.exit(1)
if not audio_path or not os.path.isfile(audio_path):
    emit({"type": "error", "code": "VALIDATION_ERROR", "message": "Áudio não encontrado (fake)."})
    sys.exit(1)

language = str(job.get("language") or "pt")
emit({"type": "progress", "percent": 40, "message": "Transcrevendo o áudio (fake)…"})
time.sleep(0.01)

text = "Olá mundo. Segunda frase de teste."
srt = (
    "1\n00:00:00,000 --> 00:00:01,500\nOlá mundo.\n\n"
    "2\n00:00:01,500 --> 00:00:03,000\nSegunda frase de teste.\n"
)
emit({"type": "progress", "percent": 95, "message": "Legendas geradas (fake)…"})
emit(
    {
        "type": "result",
        "files": [],
        "meta": {
            "engine": "fake-stt",
            "task": "stt",
            "model": os.path.basename(model_dir.rstrip("/\\")),
            "language": language,
            "text": text,
            "srt": srt,
            "cues": 2,
            "chunks": 2,
            "durationSec": 3,
            "loadSec": 0.05,
            "elapsedSec": 0.05,
            "totalSec": 0.1,
        },
    }
)
