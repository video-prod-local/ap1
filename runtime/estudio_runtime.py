# -*- coding: utf-8 -*-
"""
Runtime local do Estúdio Local — inferência própria, sem ComfyUI e sem nuvem.

Chamado pela API (Node) como processo filho:
    <RUNTIME_PYTHON> -u runtime/estudio_runtime.py <runtime-job.json>

Lê o job JSON (modelDir com os arquivos baixados pelo Hub, prompt, tamanho, seed…),
roda o pipeline diffusers em torch-directml (GPU) ou CPU e escreve o resultado em
`outputDir`. Comunica progresso por linhas JSON no stdout:
    {"type":"progress","percent":0..100,"message":"..."}
    {"type":"log","message":"..."}
    {"type":"result","files":[{path,mime,kind,width,height}],"meta":{...}}
    {"type":"error","code":"...","message":"..."}

Nada aqui acessa a internet: os pesos já foram baixados pelo Hub da API.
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


def emit(obj):
    try:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


def progress(percent, message):
    emit({"type": "progress", "percent": max(0, min(100, int(percent))), "message": message})


def log(message):
    emit({"type": "log", "message": str(message)})


def pick_device(torch):
    want = (os.environ.get("ESTUDIO_RUNTIME_DEVICE") or "auto").strip().lower()
    if want in ("auto", "dml"):
        try:
            import torch_directml  # type: ignore

            device = torch_directml.device()
            name = str(torch_directml.device_name(0)).replace("\x00", "").strip()
            return device, "DirectML (%s)" % name
        except Exception as exc:  # noqa: BLE001
            if want == "dml":
                raise RuntimeError("RUNTIME_DEVICE=dml, mas o DirectML não está disponível: %s" % exc)
            log("DirectML indisponível (%s) — usando CPU." % exc)
    return torch.device("cpu"), "CPU"


def load_pipe(task, model_dir, dtype, torch, variant=None):
    from diffusers import StableDiffusionImg2ImgPipeline, StableDiffusionPipeline

    kwargs = dict(
        torch_dtype=dtype,
        safety_checker=None,
        requires_safety_checker=False,
        local_files_only=True,
        low_cpu_mem_usage=False,
    )
    if variant:
        kwargs["variant"] = variant
    cls = StableDiffusionImg2ImgPipeline if task == "img2img" else StableDiffusionPipeline
    return cls.from_pretrained(model_dir, **kwargs)


def load_pipe_with_fallbacks(task, model_dir, precision, torch):
    """Tenta fp16 (arquivos .fp16.safetensors, variant='fp16'), depois fp16 sem variant e por fim fp32."""
    dtypes = [torch.float16, torch.float32] if precision == "fp16" else [torch.float32, torch.float16]
    variants = ["fp16", None]
    last_error = None
    for dtype in dtypes:
        for variant in variants:
            try:
                pipe = load_pipe(task, model_dir, dtype, torch, variant=variant)
                label = "fp16" if dtype == torch.float16 else "fp32"
                log("Modelo carregado (%s%s)." % (label, ", variant=fp16" if variant else ""))
                return pipe
            except Exception as exc:  # noqa: BLE001
                last_error = exc
                log("Falha ao carregar (%s/%s): %s" % ("fp16" if dtype == torch.float16 else "fp32", variant or "padrão", str(exc)[:160]))
    raise last_error if last_error else RuntimeError("Não foi possível carregar o modelo.")


def main():
    if len(sys.argv) < 2:
        emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": "Uso: estudio_runtime.py <job.json>"})
        return 2
    with open(sys.argv[1], "r", encoding="utf-8") as handle:
        job = json.load(handle)

    task = job.get("task") or "txt2img"
    pipeline = job.get("pipeline") or "sd15"
    precision = job.get("precision") or "fp16"
    model_dir = job.get("modelDir")
    output_dir = job.get("outputDir")
    if not model_dir or not output_dir:
        raise RuntimeError("Job sem modelDir/outputDir.")
    os.makedirs(output_dir, exist_ok=True)

    progress(2, "Carregando bibliotecas de inferência…")
    import torch  # noqa: WPS433

    emit({"type": "log", "message": "torch %s · pipeline %s · precisão %s" % (torch.__version__, pipeline, precision)})
    device, device_name = pick_device(torch)
    log("Dispositivo de inferência: %s" % device_name)

    from diffusers import DPMSolverMultistepScheduler

    torch_dtype = torch.float16 if precision == "fp16" else torch.float32
    progress(5, "Carregando o modelo na memória…")
    started = time.time()
    pipe = load_pipe_with_fallbacks(task, model_dir, precision, torch)

    try:
        if pipeline in ("sd15", "sd15-lcm", "sd-turbo"):
            pipe.scheduler = DPMSolverMultistepScheduler.from_config(
                pipe.scheduler.config,
                use_karras_sigmas=True,
                algorithm_type="dpmsolver++",
                final_sigmas_type="sigma_min",
            )
    except Exception as exc:  # noqa: BLE001
        try:
            pipe.scheduler = DPMSolverMultistepScheduler.from_config(pipe.scheduler.config)
        except Exception:  # noqa: BLE001
            log("Scheduler padrão mantido (%s)" % str(exc)[:160])

    pipe = pipe.to(device)
    for method in ("enable_attention_slicing", "enable_vae_slicing"):
        try:
            getattr(pipe, method)()
        except Exception:  # noqa: BLE001
            pass
    try:
        pipe.set_progress_bar_config(disable=True)
    except Exception:  # noqa: BLE001
        pass

    steps = max(1, int(job.get("steps") or 16))
    guidance = float(job.get("guidance") or 6.5)
    seed = int(job.get("seed") or 0)
    width = int(job.get("width") or 512)
    height = int(job.get("height") or 512)
    prompt = job.get("prompt") or ""
    negative = job.get("negativePrompt") or None
    generator = torch.Generator(device="cpu").manual_seed(seed)
    progress(10, "Modelo carregado (%.1f s) — iniciando a geração…" % (time.time() - started))

    def on_step(_pipe, step, _timestep, callback_kwargs):
        percent = 12 + int(78 * (step + 1) / max(1, steps))
        progress(percent, "Gerando imagem (passo %d/%d)…" % (step + 1, steps))
        return callback_kwargs

    gen_started = time.time()
    if task == "img2img":
        from PIL import Image  # noqa: WPS433

        init_path = job.get("initImagePath")
        if not init_path or not os.path.isfile(init_path):
            raise RuntimeError("Imagem inicial (i2i) não encontrada.")
        init_image = Image.open(init_path).convert("RGB").resize((width, height))
        strength = float(job.get("strength") or 0.65)
        result = pipe(
            prompt=prompt,
            negative_prompt=negative,
            image=init_image,
            strength=strength,
            num_inference_steps=steps,
            guidance_scale=guidance,
            generator=generator,
            callback_on_step_end=on_step,
        ).images[0]
    else:
        result = pipe(
            prompt=prompt,
            negative_prompt=negative,
            width=width,
            height=height,
            num_inference_steps=steps,
            guidance_scale=guidance,
            generator=generator,
            callback_on_step_end=on_step,
        ).images[0]

    progress(94, "Salvando o resultado…")
    out_path = os.path.join(output_dir, "result.png")
    result.save(out_path)
    elapsed = time.time() - gen_started
    log("Geração concluída em %.1f s (%dx%d, %d passos, seed %d)" % (elapsed, width, height, steps, seed))
    emit(
        {
            "type": "result",
            "files": [
                {
                    "path": os.path.abspath(out_path),
                    "mime": "image/png",
                    "kind": "image",
                    "width": result.width,
                    "height": result.height,
                }
            ],
            "meta": {
                "device": device_name,
                "steps": steps,
                "guidance": guidance,
                "seed": seed,
                "width": width,
                "height": height,
                "elapsedSec": round(elapsed, 1),
            },
        }
    )
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main() or 0)
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": str(exc)[:600] or exc.__class__.__name__})
        sys.exit(1)
