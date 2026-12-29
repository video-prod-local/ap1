# -*- coding: utf-8 -*-
"""
Runtime de VISÃO local do Estúdio Local — VLM pequeno para analisar referências
(imagens, quadros de vídeo e imagens de links), 100% local, em CPU.

Chamado pela API como processo filho, UM processo por análise:
    <RUNTIME_PYTHON> -u runtime/estudio_vlm.py <vlm-job.json>

O modelo é carregado só durante a análise e o processo termina em seguida —
ou seja, a memória é liberada logo depois (não fica residente no pool).

Motor: transformers + torch (CPU, fp32) com um VLM pequeno (ex.:
SmolVLM-256M-Instruct, ~513 MB, Apache-2.0) baixado pelo Hub de modelos para
MODELS_DIR/<modelId>/ (from_pretrained local_files_only=True — sem internet).

Job (JSON):
  { "modelDir": "...", "images": ["a.png", "b.png"], "prompt": "...",
    "maxNewTokens": 90, "seed": 42 }

Protocolo (stdout, JSON por linha):
  {"type":"progress","percent":0..100,"message":"..."}
  {"type":"log","message":"..."}
  {"type":"result","files":[],"meta":{"text":"...","descriptions":["..."], ...}}
  {"type":"error","code":"...","message":"..."}
"""
import json
import os
import sys
import time
import traceback

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:  # noqa: BLE001
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
LIBS = os.environ.get("ESTUDIO_RUNTIME_LIBS") or os.path.join(HERE, "pylibs")
if os.path.isdir(LIBS) and LIBS not in sys.path:
    sys.path.insert(0, LIBS)
if HERE not in sys.path:
    sys.path.insert(0, HERE)

DEFAULT_PROMPT = (
    "Describe this image in one concise sentence in English: the main subject, "
    "setting, colors, lighting and visual style. Do not mention that this is a description."
)
# Prompts medidos na RX 580/CPU: frases curtas dão melhores descrições que
# pedidos longos com o SmolVLM 256M ("short" = 1 frase objetiva).
MAX_IMAGE_SIDE = 512


def emit(obj):
    try:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception:  # noqa: BLE001
        pass


def progress(percent, message):
    emit({"type": "progress", "percent": max(0, min(100, int(percent))), "message": message})


def log(message):
    emit({"type": "log", "message": str(message)})


class VlmError(RuntimeError):
    def __init__(self, message, code="ENGINE_UNAVAILABLE"):
        super().__init__(message)
        self.code = code


def trim_repetition(text, ngram=4, max_repeats=2):
    """Corta repetições em loop típicas de modelos pequenos (mesmo n-grama repetido)."""
    words = text.split()
    if len(words) < ngram * max_repeats:
        return text
    counts = {}
    for index in range(0, len(words) - ngram + 1):
        key = " ".join(words[index:index + ngram]).lower()
        counts[key] = counts.get(key, 0) + 1
        if counts[key] > max_repeats:
            # Mantém até a primeira ocorrência do trecho repetido.
            cut = index - ngram * (max_repeats - 1)
            return " ".join(words[:max(1, cut)])
    return text


def clean_description(text):
    text = " ".join(str(text or "").replace("\n", " ").split()).strip()
    # Remove prefixos comuns que alguns checkpoints pequenos repetem.
    for prefix in ("Description:", "Descrição:", "The image shows ", "This image shows "):
        if text.lower().startswith(prefix.lower()):
            text = text[len(prefix):].strip()
    text = trim_repetition(text)
    if text and not text.endswith((".", "!", "?")):
        text += "."
    return text


def run(job):
    started = time.time()
    model_dir = job.get("modelDir")
    if not model_dir or not os.path.isdir(model_dir):
        raise VlmError(
            "Os arquivos do modelo de visão não foram encontrados em %s. Instale o modelo no Hub de modelos." % model_dir,
            "MODEL_UNAVAILABLE",
        )
    if not os.path.isfile(os.path.join(model_dir, "config.json")):
        raise VlmError("Pasta do modelo de visão sem config.json — instale pelo Hub.", "MODEL_UNAVAILABLE")

    images = [str(p) for p in (job.get("images") or []) if p]
    images = [p for p in images if os.path.isfile(p)]
    if not images:
        raise VlmError("Nenhuma imagem válida para analisar.", "VALIDATION_ERROR")
    prompt = str(job.get("prompt") or DEFAULT_PROMPT).strip() or DEFAULT_PROMPT
    max_new = max(16, min(240, int(job.get("maxNewTokens") or 90)))
    seed = int(job.get("seed") or 42)

    progress(4, "Carregando bibliotecas de visão…")
    import torch
    from PIL import Image
    from transformers import AutoModelForVision2Seq, AutoProcessor

    try:
        torch.set_num_threads(max(1, min(8, (os.cpu_count() or 4) - 1)))
    except Exception:  # noqa: BLE001
        pass
    torch.manual_seed(seed)

    load_started = time.time()
    progress(10, "Carregando o modelo de visão (CPU) — carregado só para esta análise…")
    try:
        processor = AutoProcessor.from_pretrained(model_dir, local_files_only=True, trust_remote_code=False)
        image_processor = getattr(processor, "image_processor", None)
        if image_processor is not None:
            # Sem divisão em tiles (mais rápido e evita o erro de redimensionamento
            # do Idefics3/SmolVLM no transformers 4.46) e no máximo 512 px no lado maior.
            try:
                if hasattr(image_processor, "do_image_splitting"):
                    image_processor.do_image_splitting = False
                if hasattr(image_processor, "size"):
                    image_processor.size = {"longest_edge": MAX_IMAGE_SIDE}
                if hasattr(image_processor, "max_image_size"):
                    image_processor.max_image_size = {"longest_edge": MAX_IMAGE_SIDE}
            except Exception:  # noqa: BLE001
                pass
        model = AutoModelForVision2Seq.from_pretrained(
            model_dir,
            torch_dtype=torch.float32,
            local_files_only=True,
            low_cpu_mem_usage=True,
            trust_remote_code=False,
        )
        model.eval()
    except Exception as exc:  # noqa: BLE001
        raise VlmError("Falha ao carregar o modelo de visão: %s" % str(exc)[:300], "MODEL_UNAVAILABLE")
    load_elapsed = time.time() - load_started
    log(
        "Modelo de visão carregado em %.1f s (%s, CPU, %d thread(s))"
        % (load_elapsed, os.path.basename(model_dir.rstrip("/\\")), torch.get_num_threads())
    )

    descriptions = []
    gen_started = time.time()
    total = len(images)
    for index, image_path in enumerate(images):
        base = 16 + int(74 * index / max(1, total))
        progress(base, "Analisando imagem %d/%d com o modelo de visão…" % (index + 1, total))
        try:
            image = Image.open(image_path)
            if getattr(image, "is_animated", False):
                image.seek(0)
            image = image.convert("RGB")
            image.thumbnail((MAX_IMAGE_SIDE, MAX_IMAGE_SIDE))
        except Exception as exc:  # noqa: BLE001
            raise VlmError("Não foi possível abrir a imagem %s: %s" % (os.path.basename(image_path), str(exc)[:160]), "VALIDATION_ERROR")

        messages = [{"role": "user", "content": [{"type": "image"}, {"type": "text", "text": prompt}]}]
        try:
            text_prompt = processor.apply_chat_template(messages, add_generation_prompt=True)
        except Exception:  # noqa: BLE001
            text_prompt = "User: <image>%s\nAssistant:" % prompt
        try:
            inputs = processor(text=text_prompt, images=[image], return_tensors="pt")
            with torch.no_grad():
                # repetition_penalty evita que o modelo pequeno entre em loop
                # repetindo o mesmo trecho (medido: 1.1 mantém boa descrição).
                output = model.generate(
                    **inputs,
                    max_new_tokens=max_new,
                    do_sample=False,
                    repetition_penalty=1.1,
                )
            generated = output[:, inputs["input_ids"].shape[1]:]
            raw = processor.batch_decode(generated, skip_special_tokens=True)[0]
        except Exception as exc:  # noqa: BLE001
            raise VlmError("Falha na análise de visão: %s" % str(exc)[:300], "ENGINE_UNAVAILABLE")
        description = clean_description(raw)
        descriptions.append(description)
        log("Imagem %d/%d analisada: %s" % (index + 1, total, description[:140]))

    elapsed = time.time() - gen_started
    total_elapsed = time.time() - started
    joined = " ".join(d for d in descriptions if d).strip()
    progress(96, "Análise concluída — liberando o modelo de visão…")
    return {
        "files": [],
        "meta": {
            "engine": "transformers",
            "task": "vlm",
            "model": os.path.basename(model_dir.rstrip("/\\")),
            "text": joined,
            "descriptions": descriptions,
            "images": total,
            "loadSec": round(load_elapsed, 2),
            "elapsedSec": round(elapsed, 2),
            "totalSec": round(total_elapsed, 2),
            "seed": seed,
        },
    }


def main():
    if len(sys.argv) < 2:
        emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": "Uso: estudio_vlm.py <vlm-job.json>"})
        return 2
    try:
        with open(sys.argv[1], "r", encoding="utf-8") as handle:
            job = json.load(handle)
    except Exception as exc:  # noqa: BLE001
        emit({"type": "error", "code": "VALIDATION_ERROR", "message": "Job de visão inválido: %s" % str(exc)[:200]})
        return 2
    try:
        outcome = run(job)
        emit({"type": "result", "files": outcome["files"], "meta": outcome["meta"]})
        return 0
    except VlmError as exc:
        emit({"type": "error", "code": exc.code, "message": str(exc)[:600]})
        return 1
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": "Falha no runtime de visão: %s" % (str(exc)[:400] or exc.__class__.__name__)})
        return 1


if __name__ == "__main__":
    sys.exit(main() or 0)
