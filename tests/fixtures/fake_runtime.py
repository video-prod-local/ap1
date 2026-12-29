# -*- coding: utf-8 -*-
"""Runtime falso para testes (substitui o Python+diffusers no LocalProvider).

Usa só a stdlib. Lê o runtime-job.json, emite eventos JSON por linha e grava um
PNG 1x1. Comportamentos especiais pelo prompt:
  - contém "FAIL"  -> emite error e sai com código 1
  - contém "SLOW"  -> fica emitindo progresso até ser morto (teste de cancelamento)
"""
import base64
import json
import os
import sys
import time

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


job = json.load(open(sys.argv[1], "r", encoding="utf-8"))
prompt = job.get("prompt") or ""
emit({"type": "log", "message": "fake runtime: task=%s model=%s" % (job.get("task"), os.path.basename(job.get("modelDir", "")))})

if "FAIL" in prompt:
    emit({"type": "progress", "percent": 20, "message": "Gerando…"})
    emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": "falha simulada do runtime"})
    sys.exit(1)

if "NOMEM" in prompt:
    emit({"type": "error", "code": "INSUFFICIENT_MEMORY", "message": "Não foi possível carregar o modelo com a memória disponível (simulado)."})
    sys.exit(1)

context_file = job.get("contextFile")
context_entries = 0
if context_file and os.path.isfile(context_file):
    with open(context_file, "r", encoding="utf-8") as handle:
        context_entries = sum(1 for line in handle if line.strip())

if "SLOW" in prompt:
    for step in range(1, 200):
        emit({"type": "progress", "percent": min(90, 5 + step), "message": "Gerando (passo %d)…" % step})
        time.sleep(0.05)
    sys.exit(0)

emit({"type": "progress", "percent": 8, "message": "Carregando o modelo…"})
time.sleep(0.02)
emit({"type": "progress", "percent": 50, "message": "Gerando imagem (passo 1/2)…"})
time.sleep(0.02)

out_dir = job["outputDir"]
os.makedirs(out_dir, exist_ok=True)
out_path = os.path.join(out_dir, "result.png")
with open(out_path, "wb") as handle:
    handle.write(PNG)

emit({"type": "progress", "percent": 95, "message": "Salvando o resultado…"})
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
        "meta": {
            "device": "FakeRuntime",
            "steps": job.get("steps"),
            "guidance": job.get("guidance"),
            "seed": job.get("seed"),
            "task": job.get("task"),
            "quantizationBits": job.get("quantization"),
            "contextTokens": job.get("contextTokens"),
            "contextFileEntries": context_entries,
        },
    }
)
