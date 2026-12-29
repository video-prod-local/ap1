# -*- coding: utf-8 -*-
"""Runtime falso para Projetos com mídia real (substitui diffusers/AnimateDiff).

Lê o runtime-job.json e devolve:
  - task txt2img (ou image): PNG 1x1 (mesmo formato do fake_runtime.py)
  - task txt2video (ou video): MP4 H.264 pequeno (160x90) gerado com ffmpeg
    (ESTUDIO_FFMPEG ou 'ffmpeg'); duração = frames/fps (default 16/8 = 2 s)
Usa só stdlib + ffmpeg.
"""
import base64
import json
import os
import subprocess
import sys
import time

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


job = json.load(open(sys.argv[1], "r", encoding="utf-8"))
task = str(job.get("task") or "")
prompt = str(job.get("prompt") or "")
emit({"type": "log", "message": "fake project runtime: task=%s" % task})
emit({"type": "progress", "percent": 10, "message": "Carregando o modelo (fake)…"})
time.sleep(0.01)

if "FAIL" in prompt:
    emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": "falha simulada do runtime de projetos"})
    sys.exit(1)

out_dir = job["outputDir"]
os.makedirs(out_dir, exist_ok=True)
emit({"type": "progress", "percent": 55, "message": "Gerando (fake)…"})

if task in ("txt2video", "img2video", "video"):
    ffmpeg = os.environ.get("ESTUDIO_FFMPEG") or "ffmpeg"
    fps = int(job.get("fps") or 8)
    frames = int(job.get("frames") or 16)
    duration = max(0.5, frames / float(fps or 8))
    width, height = 160, 90
    out_path = os.path.join(out_dir, "result.mp4")
    cmd = [
        ffmpeg,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=%dx%d:r=%d:d=%.3f" % (width, height, fps, duration),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-an",
        out_path,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0 or not os.path.isfile(out_path):
        emit({"type": "error", "code": "FFMPEG_UNAVAILABLE", "message": "ffmpeg falhou no runtime fake de projetos: %s" % (proc.stderr or "")[:200]})
        sys.exit(1)
    emit({"type": "progress", "percent": 95, "message": "Salvando o vídeo…"})
    emit(
        {
            "type": "result",
            "files": [
                {
                    "path": os.path.abspath(out_path),
                    "mime": "video/mp4",
                    "kind": "video",
                    "width": width,
                    "height": height,
                    "durationSec": round(duration, 3),
                    "fps": fps,
                }
            ],
            "meta": {"task": task, "seed": job.get("seed"), "steps": job.get("steps"), "device": "FakeProjectRuntime"},
        }
    )
else:
    out_path = os.path.join(out_dir, "result.png")
    with open(out_path, "wb") as handle:
        handle.write(PNG)
    emit({"type": "progress", "percent": 95, "message": "Salvando a imagem…"})
    emit(
        {
            "type": "result",
            "files": [
                {
                    "path": os.path.abspath(out_path),
                    "mime": "image/png",
                    "kind": "image",
                    "width": int(job.get("width") or 512),
                    "height": int(job.get("height") or 512),
                }
            ],
            "meta": {"task": task, "seed": job.get("seed"), "steps": job.get("steps"), "device": "FakeProjectRuntime"},
        }
    )
