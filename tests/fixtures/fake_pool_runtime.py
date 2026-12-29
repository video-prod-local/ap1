# -*- coding: utf-8 -*-
"""Runtime falso em modo SERVIDOR (--serve) para testar o RuntimePool (estilo LM Studio).

Só stdlib. Mantém "modelos carregados" num dicionário e responde aos comandos
JSON por linha (load/generate/unload/unload_all/ping/shutdown), emitindo eventos
com o `id` do comando.

Comportamentos especiais:
  - modelId "pool-big" com budget reservado > 0 -> reply ok=false RUNTIME_MEMORY_FULL
  - prompt contendo "SLOW" -> emite progresso até o processo ser morto (cancelamento)
  - prompt contendo "FAIL" -> emite error ENGINE_UNAVAILABLE
"""
import base64
import json
import os
import sys
import time

GB = 1024 ** 3
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


LOADED = {}
BUDGETS = {}
LOADS = 0


def handle(cmd):
    global LOADS
    rid = cmd.get("id")
    name = cmd.get("cmd")
    if name == "ping":
        emit({"type": "reply", "id": rid, "ok": True, "pid": os.getpid()})
        return True
    if name == "shutdown":
        emit({"type": "reply", "id": rid, "ok": True})
        return False
    if name == "load":
        model = cmd.get("model") or {}
        options = cmd.get("options") or {}
        budget = cmd.get("budget") or {}
        model_id = model.get("modelId")
        LOADS += 1
        emit({"type": "progress", "id": rid, "percent": 6, "message": "Carregando %s…" % model_id})
        time.sleep(0.03)
        BUDGETS[model_id] = budget
        if model_id == "pool-big" and (budget.get("reservedVramBytes") or budget.get("reservedRamBytes")):
            emit({
                "type": "reply",
                "id": rid,
                "ok": False,
                "code": "RUNTIME_MEMORY_FULL",
                "message": "Outros modelos já carregados ocupam memória — ejete um deles.",
            })
            return True
        quant = str(options.get("quantization") or "auto")
        bits = 16 if quant in ("auto", "16") else int(quant)
        LOADED[model_id] = {
            "options": options,
            "bits": bits,
            "contextTokens": int(options.get("contextTokens") or 2048),
            "loads": LOADS,
            "pipeline": model.get("pipeline") or "sd15",
        }
        meta = {
            "modelId": model_id,
            "options": options,
            "pipeline": model.get("pipeline") or "sd15",
            "precision": model.get("precision") or "fp16",
            "device": "FakePoolRuntime",
            "memoryTier": "gpu_full",
            "memoryTierLabel": "GPU inteira (Fake)",
            "quantizationBits": bits,
            "quantizedLayers": 3 if bits < 16 else 0,
            "scheduler": "FakeScheduler",
            "loadSec": 0.1,
            "planVramBytes": 2 * GB,
            "planRamBytes": 1 * GB,
            "weightsFp16Bytes": 3 * GB,
            "vramBudgetGb": 8,
            "ramTotalGb": 14,
            "contextTokens": int(options.get("contextTokens") or 2048),
            "loads": LOADS,
        }
        emit({"type": "reply", "id": rid, "ok": True, "meta": meta})
        return True
    if name == "unload":
        model_id = cmd.get("modelId")
        was = LOADED.pop(model_id, None) is not None
        emit({"type": "reply", "id": rid, "ok": True, "unloaded": was})
        return True
    if name == "unload_all":
        count = len(LOADED)
        LOADED.clear()
        emit({"type": "reply", "id": rid, "ok": True, "unloaded": count})
        return True
    if name == "generate":
        model_id = cmd.get("modelId")
        job = cmd.get("job") or {}
        rec = LOADED.get(model_id)
        if rec is None:
            emit({"type": "error", "id": rid, "code": "MODEL_NOT_LOADED", "message": "não carregado"})
            return True
        prompt = job.get("prompt") or ""
        if "SLOW" in prompt:
            for step in range(1, 300):
                emit({"type": "progress", "id": rid, "percent": min(90, 5 + step), "message": "Gerando (passo %d)…" % step})
                time.sleep(0.05)
            return True
        if "FAIL" in prompt:
            emit({"type": "error", "id": rid, "code": "ENGINE_UNAVAILABLE", "message": "falha simulada do pool"})
            return True
        emit({"type": "progress", "id": rid, "percent": 10, "message": "Modelo pronto — iniciando a geração…"})
        time.sleep(0.02)
        emit({"type": "progress", "id": rid, "percent": 50, "message": "Gerando imagem (passo 1/2)…"})
        out_dir = job.get("outputDir")
        os.makedirs(out_dir, exist_ok=True)
        context_entries = 0
        ctx = job.get("contextFile")
        if ctx and os.path.isfile(ctx):
            with open(ctx, "r", encoding="utf-8") as handle_file:
                context_entries = sum(1 for line in handle_file if line.strip())
        if (job.get("task") == "txt2video") or (rec.get("pipeline") == "animatediff"):
            out_path = os.path.join(out_dir, "result.mp4")
            with open(out_path, "wb") as handle_file:
                handle_file.write(b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 64)
            frames = int(job.get("frames") or 16)
            fps = float(job.get("fps") or 8)
            width = int(job.get("width") or 854)
            height = int(job.get("height") or 480)
            duration = round(frames / fps, 2)
            emit({
                "type": "result",
                "id": rid,
                "files": [{"path": os.path.abspath(out_path), "mime": "video/mp4", "kind": "video", "width": width, "height": height, "durationSec": duration, "fps": fps}],
                "meta": {
                    "device": "FakePoolRuntime",
                    "steps": job.get("steps"),
                    "guidance": job.get("guidance"),
                    "seed": job.get("seed"),
                    "width": width,
                    "height": height,
                    "frames": frames,
                    "fps": fps,
                    "durationSec": duration,
                    "quantizationBits": rec["bits"],
                    "memoryTier": "gpu_full",
                    "memoryTierLabel": "GPU inteira (Fake)",
                    "contextTokens": rec["contextTokens"],
                    "contextFileEntries": context_entries,
                    "elapsedSec": 0.1,
                    "loadSec": 0.1,
                    "task": job.get("task"),
                    "pipeline": rec.get("pipeline"),
                    "loads": rec.get("loads"),
                },
            })
            return True
        out_path = os.path.join(out_dir, "result.png")
        with open(out_path, "wb") as handle_file:
            handle_file.write(PNG)
        emit({
            "type": "result",
            "id": rid,
            "files": [{"path": os.path.abspath(out_path), "mime": "image/png", "kind": "image", "width": 512, "height": 512}],
            "meta": {
                "device": "FakePoolRuntime",
                "steps": job.get("steps"),
                "guidance": job.get("guidance"),
                "seed": job.get("seed"),
                "quantizationBits": rec["bits"],
                "memoryTier": "gpu_full",
                "memoryTierLabel": "GPU inteira (Fake)",
                "contextTokens": rec["contextTokens"],
                "contextFileEntries": context_entries,
                "elapsedSec": 0.1,
                "loadSec": 0.1,
                "task": job.get("task"),
                "loads": rec.get("loads"),
            },
        })
        return True
    emit({"type": "reply", "id": rid, "ok": False, "code": "UNKNOWN_COMMAND", "message": "comando desconhecido: %s" % name})
    return True


def main():
    emit({"type": "ready", "pid": os.getpid()})
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except Exception:  # noqa: BLE001
            continue
        if isinstance(cmd, dict) and not handle(cmd):
            break
    return 0


if __name__ == "__main__":
    sys.exit(main() or 0)
