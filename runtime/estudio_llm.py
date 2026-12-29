# -*- coding: utf-8 -*-
"""
Runtime de LLM local do Estúdio Local — roteiro e QA dos projetos, 100% local, em CPU.

Chamado pela API como processo filho:
    <RUNTIME_PYTHON> -u runtime/estudio_llm.py <llm-job.json>

Motor: transformers + torch (CPU) com um modelo pequeno de instrução (ex.:
Qwen2.5-0.5B-Instruct, ~1 GB, Apache-2.0) baixado pelo Hub de modelos para
MODELS_DIR/<modelId>/ (from_pretrained local_files_only=True — sem internet).

Contexto em ARQUIVO: o job pode apontar `contextFile` (JSONL do projeto em
storage/context/projects/<id>.jsonl). O runtime lê o último snapshot do Cofre de
Contexto e os takes recentes do arquivo e injeta um resumo no system prompt —
nada de contexto residente em memória.

Job (JSON):
  { "task": "storyboard"|"qa"|"text", "modelDir", "system", "prompt",
    "maxNewTokens": 700, "temperature": 0.7, "topP": 0.9, "seed": 42,
    "contextFile": "...jsonl" | null }

Protocolo (stdout, JSON por linha):
  {"type":"progress","percent":0..100,"message":"..."}
  {"type":"log","message":"..."}
  {"type":"result","files":[],"meta":{"text":"...","generatedTokens":N,...}}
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


class LlmError(RuntimeError):
    def __init__(self, message, code="ENGINE_UNAVAILABLE"):
        super().__init__(message)
        self.code = code


def read_context_summary(context_file, max_chars=2800):
    """Lê o JSONL do projeto e devolve um resumo textual (Cofre + takes recentes) e nº de entradas."""
    if not context_file or not os.path.isfile(context_file):
        return "", 0, 0
    entries = []
    chars = 0
    try:
        with open(context_file, "r", encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    entries.append(json.loads(line))
                except Exception:  # noqa: BLE001
                    continue
                chars += len(line)
                if len(entries) > 400:
                    break
    except OSError:
        return "", 0, 0

    snapshot = None
    takes = []
    for entry in entries:
        if entry.get("kind") == "project_context":
            snapshot = entry
        elif entry.get("kind") == "take":
            takes.append(entry)
    parts = []
    if snapshot:
        ctx = snapshot.get("context") or {}
        chars_list = [c.get("name") for c in (ctx.get("characters") or []) if isinstance(c, dict) and c.get("name")]
        prods = [p.get("name") for p in (ctx.get("products") or []) if isinstance(p, dict) and p.get("name")]
        parts.append(
            "Cofre de Contexto do projeto \"%s\": briefing=%s; objetivo=%s; público=%s; tom=%s; estilo visual=%s; restrições=%s; personagens=%s; produtos=%s"
            % (
                snapshot.get("name") or "",
                (ctx.get("briefing") or "")[:500],
                (ctx.get("objective") or "")[:300],
                (ctx.get("audience") or "")[:200],
                (ctx.get("tone") or "")[:80],
                (ctx.get("visualStyle") or "")[:300],
                "; ".join(str(r)[:120] for r in (ctx.get("restrictions") or [])[:8]),
                ", ".join(chars_list) or "nenhum",
                ", ".join(prods) or "nenhum",
            )
        )
        scenes = snapshot.get("scenes") or []
        if scenes:
            parts.append(
                "Cenas atuais do roteiro: "
                + " | ".join(("%s (%ss): %s" % (s.get("title") or "", s.get("durationSec") or "?", (s.get("action") or "")[:120])) for s in scenes[:8])
            )
    if takes:
        parts.append(
            "Takes recentes do projeto: "
            + " | ".join((t.get("prompt") or "")[:140] for t in takes[-4:])
        )
    text = "\n".join(parts).strip()
    if len(text) > max_chars:
        text = text[:max_chars] + "…"
    return text, len(entries), chars


def run(job):
    started = time.time()
    model_dir = job.get("modelDir")
    if not model_dir or not os.path.isdir(model_dir):
        raise LlmError("Os arquivos do LLM local não foram encontrados em %s. Instale o modelo no Hub de modelos." % model_dir, "MODEL_UNAVAILABLE")
    if not os.path.isfile(os.path.join(model_dir, "config.json")):
        raise LlmError("Pasta do LLM sem config.json — instale o modelo de linguagem pelo Hub.", "MODEL_UNAVAILABLE")

    system = str(job.get("system") or "Você é um assistente de roteiro e produção de vídeo. Responda em português do Brasil.")
    prompt = str(job.get("prompt") or "").strip()
    if not prompt:
        raise LlmError("Prompt vazio para o LLM.", "VALIDATION_ERROR")
    max_new = max(16, min(2048, int(job.get("maxNewTokens") or 600)))
    temperature = float(job.get("temperature") if job.get("temperature") is not None else 0.7)
    top_p = float(job.get("topP") if job.get("topP") is not None else 0.9)
    seed = int(job.get("seed") or 42)
    task = str(job.get("task") or "text")

    context_summary, context_entries, context_chars = read_context_summary(job.get("contextFile"))
    if context_summary:
        system = system + "\n\n" + context_summary
        log("Contexto em arquivo lido: %d entrada(s), %d caractere(s) resumidos." % (context_entries, len(context_summary)))

    progress(4, "Carregando bibliotecas de linguagem…")
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer, StoppingCriteria, StoppingCriteriaList

    try:
        torch.set_num_threads(max(1, min(8, (os.cpu_count() or 4) - 1)))
    except Exception:  # noqa: BLE001
        pass
    torch.manual_seed(seed)

    load_started = time.time()
    progress(8, "Carregando o modelo de linguagem (CPU)…")
    try:
        tokenizer = AutoTokenizer.from_pretrained(model_dir, local_files_only=True, trust_remote_code=False)
        model = AutoModelForCausalLM.from_pretrained(
            model_dir,
            torch_dtype=torch.float32,
            local_files_only=True,
            low_cpu_mem_usage=True,
            trust_remote_code=False,
        )
        model.eval()
    except Exception as exc:  # noqa: BLE001
        raise LlmError("Falha ao carregar o LLM local: %s" % str(exc)[:300], "MODEL_UNAVAILABLE")
    load_elapsed = time.time() - load_started
    log("LLM carregado em %.1f s (%s, CPU, %d thread(s))" % (load_elapsed, os.path.basename(model_dir.rstrip("/\\")), torch.get_num_threads()))

    messages = [{"role": "system", "content": system}, {"role": "user", "content": prompt}]
    try:
        if getattr(tokenizer, "chat_template", None):
            text = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        else:
            text = "Sistema: %s\n\nUsuário: %s\n\nResposta:" % (system, prompt)
    except Exception as exc:  # noqa: BLE001
        raise LlmError("Falha ao montar o prompt do chat: %s" % str(exc)[:200], "ENGINE_UNAVAILABLE")
    inputs = tokenizer([text], return_tensors="pt")
    input_len = int(inputs["input_ids"].shape[1])

    class ProgressStopping(StoppingCriteria):
        def __init__(self):
            self.last = 0

        def __call__(self, input_ids, scores, **kwargs):  # noqa: ANN001
            generated = int(input_ids.shape[1]) - input_len
            if generated - self.last >= 8 or generated >= max_new:
                self.last = generated
                pct = 20 + int(70 * min(1.0, generated / float(max_new)))
                progress(pct, "Gerando texto… (%d tokens)" % generated)
            return False

    prompt_tokens = input_len
    progress(18, "Gerando texto com o LLM local (%d tokens de entrada)…" % prompt_tokens)
    gen_started = time.time()
    kwargs = dict(
        max_new_tokens=max_new,
        repetition_penalty=1.05,
        pad_token_id=tokenizer.pad_token_id if tokenizer.pad_token_id is not None else tokenizer.eos_token_id,
        stopping_criteria=StoppingCriteriaList([ProgressStopping()]),
    )
    if temperature > 0:
        kwargs.update(dict(do_sample=True, temperature=max(0.05, min(1.5, temperature)), top_p=max(0.1, min(1.0, top_p))))
    else:
        kwargs.update(dict(do_sample=False))

    try:
        with torch.no_grad():
            outputs = model.generate(**inputs, **kwargs)
    except Exception as exc:  # noqa: BLE001
        raise LlmError("Falha na geração do LLM local: %s" % str(exc)[:300], "ENGINE_UNAVAILABLE")

    new_tokens = outputs[0][input_len:]
    generated_text = tokenizer.decode(new_tokens, skip_special_tokens=True).strip()
    elapsed = time.time() - gen_started
    total = time.time() - started
    log("LLM concluiu: %d tokens em %.1f s (%.1f tok/s) · %s" % (len(new_tokens), elapsed, len(new_tokens) / max(0.1, elapsed), task))
    return {
        "files": [],
        "meta": {
            "engine": "transformers",
            "model": os.path.basename(model_dir.rstrip("/\\")),
            "task": task,
            "text": generated_text,
            "generatedTokens": int(len(new_tokens)),
            "promptTokens": prompt_tokens,
            "loadSec": round(load_elapsed, 2),
            "elapsedSec": round(elapsed, 2),
            "totalSec": round(total, 2),
            "contextFileEntries": context_entries,
            "contextChars": len(context_summary),
            "seed": seed,
        },
    }


def main():
    if len(sys.argv) < 2:
        emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": "Uso: estudio_llm.py <llm-job.json>"})
        return 2
    try:
        with open(sys.argv[1], "r", encoding="utf-8") as handle:
            job = json.load(handle)
    except Exception as exc:  # noqa: BLE001
        emit({"type": "error", "code": "VALIDATION_ERROR", "message": "Job de LLM inválido: %s" % str(exc)[:200]})
        return 2
    try:
        outcome = run(job)
        emit({"type": "result", "files": outcome["files"], "meta": outcome["meta"]})
        return 0
    except LlmError as exc:
        emit({"type": "error", "code": exc.code, "message": str(exc)[:600]})
        return 1
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": "Falha no runtime de LLM: %s" % (str(exc)[:400] or exc.__class__.__name__)})
        return 1


if __name__ == "__main__":
    sys.exit(main() or 0)
