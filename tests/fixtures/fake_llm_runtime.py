# -*- coding: utf-8 -*-
"""Runtime de LLM falso para testes (substitui transformers/Qwen no runLocalLlm).

Usa só a stdlib. Lê o llm-job.json e devolve, conforme `task`:
  - storyboard -> JSON com 2 cenas (dentro de cerca ```json para testar o parser)
  - qa         -> JSON com score 0.9, 2 checks ok e nota "QA fake aprovada"
  - texto contendo "INVALID_JSON" no prompt -> devolve texto sem JSON
"""
import json
import os
import sys
import time


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


job = json.load(open(sys.argv[1], "r", encoding="utf-8"))
task = job.get("task") or "text"
context_entries = 0
ctx = job.get("contextFile")
if ctx and os.path.isfile(ctx):
    with open(ctx, "r", encoding="utf-8") as handle:
        context_entries = sum(1 for line in handle if line.strip())

emit({"type": "progress", "percent": 10, "message": "Carregando o modelo de linguagem (fake)…"})
time.sleep(0.01)
emit({"type": "progress", "percent": 60, "message": "Gerando texto… (fake)"})

if "INVALID_JSON" in (job.get("prompt") or ""):
    text = "Desculpe, não consegui produzir JSON desta vez."
elif task == "storyboard":
    text = "```json\n" + json.dumps(
        {
            "scenes": [
                {
                    "title": "Cena Fake 1",
                    "action": "Abrir com o produto sobre a mesa",
                    "durationSec": 5,
                    "camera": "Plano aberto",
                    "onScreenText": "Café Aurora",
                    "narration": "Conheça o Café Aurora.",
                    "prompt": "coffee cup on wooden table, morning light, cinematic",
                    "negativePrompt": "blurry",
                },
                {
                    "title": "Cena Fake 2",
                    "action": "Close no detalhe do café sendo servido",
                    "durationSec": 5,
                    "camera": "Close",
                    "onScreenText": "",
                    "narration": "Feito com calma, do jeito artesanal.",
                    "prompt": "close-up coffee being poured, warm light, photo",
                    "negativePrompt": "",
                },
            ]
        },
        ensure_ascii=False,
    ) + "\n```"
elif task == "qa":
    text = json.dumps(
        {
            "score": 0.9,
            "checks": [
                {"name": "clareza do prompt", "ok": True, "note": "Prompt objetivo."},
                {"name": "aderência ao contexto", "ok": True, "note": "Alinhado ao briefing."},
            ],
            "notes": ["QA fake aprovada"],
        },
        ensure_ascii=False,
    )
else:
    text = "Resposta de texto fake."

emit({"type": "progress", "percent": 95, "message": "Salvando o resultado…"})
emit(
    {
        "type": "result",
        "files": [],
        "meta": {
            "engine": "fake-llm",
            "model": os.path.basename(str(job.get("modelDir") or "fake")),
            "task": task,
            "text": text,
            "generatedTokens": 42,
            "promptTokens": 100,
            "loadSec": 0.1,
            "elapsedSec": 0.1,
            "totalSec": 0.2,
            "contextFileEntries": context_entries,
            "contextChars": 0,
            "seed": job.get("seed"),
        },
    }
)
