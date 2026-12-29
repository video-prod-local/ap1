# -*- coding: utf-8 -*-
"""Runtime de VISÃO falso para testes (substitui transformers/SmolVLM no runLocalVlm).

Usa só a stdlib. Lê o vlm-job.json e devolve uma descrição fake por imagem:
  - "Fake vision description N (based on <nome do arquivo>)."
Se `modelDir` não existir ou não tiver config.json -> erro MODEL_UNAVAILABLE
(igual ao runtime real).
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
emit({"type": "progress", "percent": 10, "message": "Carregando o modelo de visão (fake)…"})
time.sleep(0.01)

if not model_dir or not os.path.isdir(model_dir) or not os.path.isfile(os.path.join(model_dir, "config.json")):
    emit({"type": "error", "code": "MODEL_UNAVAILABLE", "message": "Pesos do modelo de visão não encontrados (fake)."})
    sys.exit(1)

images = [str(p) for p in (job.get("images") or []) if p]
if not images:
    emit({"type": "error", "code": "VALIDATION_ERROR", "message": "Nenhuma imagem (fake)."})
    sys.exit(1)

descriptions = []
for index, image in enumerate(images, start=1):
    if not os.path.isfile(image):
        emit({"type": "error", "code": "VALIDATION_ERROR", "message": "Imagem ausente: %s" % os.path.basename(image)})
        sys.exit(1)
    emit({"type": "progress", "percent": 20 + int(60 * index / len(images)), "message": "Analisando imagem %d/%d (fake)…" % (index, len(images))})
    descriptions.append("Fake vision description %d (based on %s)." % (index, os.path.basename(image)))

text = " ".join(descriptions)
emit({"type": "progress", "percent": 96, "message": "Análise concluída (fake)…"})
emit(
    {
        "type": "result",
        "files": [],
        "meta": {
            "engine": "fake-vlm",
            "task": "vlm",
            "model": os.path.basename(model_dir.rstrip("/\\")),
            "text": text,
            "descriptions": descriptions,
            "images": len(images),
            "loadSec": 0.05,
            "elapsedSec": 0.05,
            "totalSec": 0.1,
            "seed": job.get("seed"),
        },
    }
)
