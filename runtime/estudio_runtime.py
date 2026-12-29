# -*- coding: utf-8 -*-
"""
Runtime local do Estúdio Local — inferência própria, sem ComfyUI e sem nuvem.

Chamado pela API (Node) como processo filho:
    <RUNTIME_PYTHON> -u runtime/estudio_runtime.py <runtime-job.json>

Lógica de memória (estilo LM Studio):
  1. Planeja o carregamento considerando VRAM (ESTUDIO_GPU_VRAM_GB) e RAM disponível.
  2. Ordem de preferência (auto): GPU inteira → GPU parcial (TE+UNet na GPU, VAE na
     CPU) → GPU em blocos do UNet (streaming CPU↔GPU) → tudo na RAM (CPU).
  3. Quantização weight-only: 16 bits (fp16 original), 8, 4, 2 e 1 bit (empacotado
     em uint8 + escalas por grupo, desquantizado no forward — ver estudio_quant.py).
     Em "auto", tenta primeiro os melhores bits que cabem na GPU; se nenhum plano
     couber em VRAM, tenta RAM; só então informa que não é possível carregar.
  4. Contexto em ARQUIVO: o job pode apontar `contextFile` (JSONL em storage/context);
     o runtime lê o arquivo (conta entradas / usa trecho) em vez de manter o contexto
     em memória; `contextTokens` entra na estimativa (pequeno orçamento).
  5. Se um plano falhar por memória (OOM/DirectML), tenta o próximo automaticamente.

Comunicação (stdout, JSON por linha):
  {"type":"progress","percent":0..100,"message":"..."}
  {"type":"log","message":"..."}
  {"type":"result","files":[...],"meta":{...}}
  {"type":"error","code":"...","message":"..."}
"""
import ctypes
import gc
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

GB = 1024 ** 3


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


class PlanError(RuntimeError):
    """Falha ao carregar/executar um plano de memória (permite tentar o próximo)."""

    def __init__(self, message, memory_related=True, tried=None):
        super().__init__(message)
        self.memory_related = memory_related
        self.tried = tried or []


# --- Memória da máquina -------------------------------------------------------

def get_ram_info():
    """(total_bytes, available_bytes) ou (None, None) se não for possível medir."""
    try:
        if os.name == "nt":
            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            status = MEMORYSTATUSEX()
            status.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return int(status.ullTotalPhys), int(status.ullAvailPhys)
            return None, None
        total = available = None
        with open("/proc/meminfo", "r", encoding="utf-8") as handle:
            for line in handle:
                if line.startswith("MemTotal:"):
                    total = int(line.split()[1]) * 1024
                elif line.startswith("MemAvailable:"):
                    available = int(line.split()[1]) * 1024
        return total, available
    except Exception:  # noqa: BLE001
        return None, None


def weights_fp16_bytes(model_dir):
    total = 0
    for root, _dirs, files in os.walk(model_dir):
        for name in files:
            if name.endswith((".safetensors", ".bin", ".ckpt", ".pt")):
                try:
                    total += os.path.getsize(os.path.join(root, name))
                except OSError:
                    pass
    return total


def read_context_file(context_file, max_chars=200_000):
    """Conta/valida o arquivo de contexto JSONL (não carrega o histórico inteiro em memória)."""
    if not context_file or not os.path.isfile(context_file):
        return 0, 0
    entries = 0
    chars = 0
    try:
        with open(context_file, "r", encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                entries += 1
                chars += len(line)
                if chars >= max_chars:
                    break
    except OSError:
        return 0, 0
    return entries, chars


def device_name(torch_directml):
    try:
        return "DirectML (%s)" % str(torch_directml.device_name(0)).replace("\x00", "").strip()
    except Exception:  # noqa: BLE001
        return "DirectML"


def pick_device(torch):
    want = (os.environ.get("ESTUDIO_RUNTIME_DEVICE") or "auto").strip().lower()
    if want in ("auto", "dml"):
        try:
            import torch_directml  # type: ignore

            return torch_directml.device(), device_name(torch_directml), torch_directml
        except Exception as exc:  # noqa: BLE001
            if want == "dml":
                raise RuntimeError("RUNTIME_DEVICE=dml, mas o DirectML não está disponível: %s" % exc)
            log("DirectML indisponível (%s) — usando CPU." % exc)
    return torch.device("cpu"), "CPU", None


# --- Plano de memória (LM Studio-like) ---------------------------------------

def parse_quantization(value):
    raw = str(value if value is not None else "auto").strip().lower().replace("bits", "").replace("-bit", "").strip()
    if raw in ("", "auto", "automatic", "automatico", "automático"):
        return "auto"
    if raw in ("16", "8", "4", "2", "1"):
        return int(raw)
    return "auto"


def estimate_quantized_bytes(weights_fp16, bits):
    """Tamanho dos pesos depois de quantizar.

    Só UNet+text encoder (~93% dos pesos) são quantizados, com escala fp16 por
    grupo de 64 (~0,25 bit por peso); o VAE (~7%) fica em fp16 sem quantizar.
    """
    if bits >= 16:
        return weights_fp16
    quant = int(weights_fp16 * 0.93)
    packed = int(quant * (bits / 16.0)) + int(quant * (0.25 / 16.0))
    vae = weights_fp16 - quant
    return packed + vae + 512 * 1024


TIER_LABELS = {
    "gpu_full": "GPU inteira (DirectML)",
    "gpu_partial": "GPU parcial (Texto+UNet na GPU · VAE na CPU)",
    "gpu_blocks": "GPU em blocos (experimental, streaming CPU↔GPU)",
    "ram": "RAM (CPU)",
}


def estimate_need(bits, tier, weights_fp16, context_bytes):
    """Estimativa conservadora (bytes) de memória para um plano (bits, tier)."""
    w = estimate_quantized_bytes(weights_fp16, bits)
    gpu_overhead = int(1.25 * GB)
    cpu_overhead = int(1.0 * GB)
    if tier == "gpu_full":
        # A VRAM precisa dos pesos já quantizados + ativações; a RAM precisa do
        # pico de carga (fp16 é carregado/quantizado em CPU antes de ir para a GPU).
        return w + gpu_overhead + context_bytes, weights_fp16 + int(0.75 * GB) + context_bytes
    if tier == "gpu_partial":
        # TE (~12%) + UNet (~81%) quantizados na GPU; VAE (~7%) fp32 na CPU (~0,33 GB).
        vram = int(w * 0.93) + int(1.05 * GB) + context_bytes
        ram = weights_fp16 + int(1.0 * GB) + context_bytes
        return vram, ram
    if tier == "gpu_blocks":
        # Um bloco do UNet por vez na GPU (~0.45 GB); pesos ficam na RAM (inclui o
        # pico de carga em fp16 antes de quantizar).
        vram = int(0.45 * GB) + int(1.0 * GB)
        ram = weights_fp16 + w + int(0.85 * GB) + context_bytes
        return vram, ram
    # ram: 16 bits na CPU carrega em fp32 (2x o tamanho fp16) e depois (se quantizado)
    # mantém os pesos comprimidos; o pico é o da carga.
    if bits >= 16:
        ram = weights_fp16 * 2 + cpu_overhead + context_bytes
    else:
        ram = weights_fp16 * 2 + w + cpu_overhead + context_bytes
    return 0, ram


def build_plan(job, vram_bytes, ram_avail_bytes, device, device_name_str, weights_override=None):
    weights_fp16 = int(weights_override) if weights_override is not None else weights_fp16_bytes(job["modelDir"])
    context_tokens = int(job.get("contextTokens") or 2048)
    context_bytes = context_tokens * 4096  # orçamento conservador de KV/contexto
    requested = parse_quantization(job.get("quantization"))
    bits_list = [16, 8, 4, 2, 1] if requested == "auto" else [requested]
    forced = (os.environ.get("ESTUDIO_RUNTIME_FORCE_TIER") or "").strip().lower() or None

    if device.type == "cpu":
        tiers = ["ram"]
    elif forced:
        tiers = [forced]
    else:
        # gpu_blocks (streaming de blocos do UNet) é experimental e MUITO lento no
        # DirectML; no automático tentamos GPU inteira → GPU parcial → RAM/CPU.
        tiers = ["gpu_full", "gpu_partial", "ram"]

    ram_budget = int(ram_avail_bytes * 0.85) if ram_avail_bytes else None

    def fits(need_vram, need_ram):
        if device.type != "cpu" and vram_bytes is not None and need_vram > vram_bytes:
            return False
        if ram_budget is not None and need_ram > ram_budget:
            return False
        return True

    # Ordem dos planos (qualidade primeiro, estilo LM Studio):
    #   1) 16/8 bits (8 bits é ~idêntico ao fp16) na GPU inteira → GPU parcial → RAM;
    #   2) só então 4 bits (experimental) em GPU inteira → GPU parcial → RAM;
    #   3) por último 2 e 1 bits (experimentais, qualidade baixa) nos mesmos tiers.
    if requested == "auto":
        if device.type == "cpu":
            ordered = [(bits, "ram") for bits in (16, 8, 4, 2, 1)]
        elif forced:
            ordered = [(bits, forced) for bits in (16, 8, 4, 2, 1)]
        else:
            preferred_tiers = ["gpu_full", "gpu_partial", "ram"]
            ordered = []
            for pair in ((16, 8), (4,), (2,), (1,)):
                for tier in preferred_tiers:
                    for bits in pair:
                        ordered.append((bits, tier))
    else:
        ordered = [(bits_list[0], tier) for tier in tiers]

    candidates = []
    rejected = []
    for bits, tier in ordered:
        need_vram, need_ram = estimate_need(bits, tier, weights_fp16, context_bytes)
        if fits(need_vram, need_ram):
            candidates.append({"bits": bits, "tier": tier, "need_vram": need_vram, "need_ram": need_ram})
        else:
            rejected.append({"bits": bits, "tier": tier, "need_vram": need_vram, "need_ram": need_ram})

    info = {
        "weightsFp16Bytes": weights_fp16,
        "vramBudgetGb": round(vram_bytes / GB, 1) if vram_bytes is not None else None,
        "ramTotalGb": round(get_ram_info()[0] / GB, 1) if get_ram_info()[0] else None,
        "ramAvailGb": round(ram_avail_bytes / GB, 1) if ram_avail_bytes else None,
        "contextTokens": context_tokens,
        "requestedQuantization": requested,
        "device": device_name_str,
        "candidates": candidates,
        "rejected": rejected,
    }
    return info


def insufficient_message(info):
    vram = info.get("vramBudgetGb")
    ram = info.get("ramAvailGb")
    return (
        "Não foi possível carregar o modelo com a memória disponível "
        "(VRAM orçada: %s GB; RAM livre: %s GB; pesos fp16: %.2f GB). "
        "Tente uma quantização menor (8, 4, 2 ou 1 bits), reduza a resolução/etapas ou feche outros programas."
        % (vram if vram is not None else "?", ram if ram is not None else "?", info.get("weightsFp16Bytes", 0) / GB)
    )


# --- Carregamento e execução --------------------------------------------------

def load_pipe(task, model_dir, dtype, torch, variant="fp16"):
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


def load_with_variants(task, model_dir, dtype, torch):
    last_error = None
    for variant in ("fp16", None):
        try:
            return load_pipe(task, model_dir, dtype, torch, variant=variant)
        except Exception as exc:  # noqa: BLE001
            last_error = exc
    raise last_error if last_error else RuntimeError("Não foi possível carregar o modelo.")


def _move(value, device):
    import torch

    if torch.is_tensor(value):
        return value.to(device)
    if isinstance(value, tuple):
        return tuple(_move(v, device) for v in value)
    if isinstance(value, list):
        return [_move(v, device) for v in value]
    if isinstance(value, dict):
        return {k: _move(v, device) for k, v in value.items()}
    return value


def attach_unet_block_offload(unet, device):
    """Move cada bloco do UNet para a GPU só durante o forward (streaming)."""
    handles = []
    blocks = []
    if hasattr(unet, "down_blocks"):
        blocks.extend(list(unet.down_blocks.children()))
    if hasattr(unet, "mid_block") and unet.mid_block is not None:
        blocks.append(unet.mid_block)
    if hasattr(unet, "up_blocks"):
        blocks.extend(list(unet.up_blocks.children()))

    for block in blocks:
        def pre(module, args, kwargs, _dev=device):
            module.to(_dev)
            return _move(args, _dev), _move(kwargs, _dev)

        def post(module, args, kwargs, output):
            module.to("cpu")
            return _move(output, "cpu")

        handles.append(block.register_forward_pre_hook(pre, with_kwargs=True))
        handles.append(block.register_forward_hook(post, with_kwargs=True))
    return handles


def release_memory(pipe, torch_directml):
    try:
        del pipe
    except Exception:  # noqa: BLE001
        pass
    gc.collect()
    if torch_directml is not None:
        for fn_name in ("clear_execution_cache", "empty_cache"):
            fn = getattr(torch_directml, fn_name, None)
            if callable(fn):
                try:
                    fn()
                except Exception:  # noqa: BLE001
                    pass


def override_execution_device(pipe, device):
    """Garante que o pipeline crie latentes/embeddings no dispositivo de execução.

    No `gpu_partial` o VAE fica na CPU (primeiro módulo da assinatura), então o
    `_execution_device` padrão do diffusers devolveria CPU e misturaria tensores
    CPU com módulos DirectML. Sobrescrevemos só nesta instância do pipeline.
    """
    cls = pipe.__class__
    patched = type(cls.__name__ + "FixedDevice", (cls,), {"_execution_device": property(lambda self: device)})
    pipe.__class__ = patched


def is_memory_error(exc):
    text = str(exc).lower()
    # Padrões específicos de falta de memória/device perdido — nada genérico como
    # "directml" ou "alloc", para não transformar erro de backend em falso OOM.
    patterns = (
        "out of memory",
        "oom",
        "bad_alloc",
        "cannot allocate",
        "could not allocate",
        "failed to allocate",
        "not enough memory",
        "insufficient memory",
        "d3d12",
        "dxgi_error_device_removed",
        "dxgi_error_device_hung",
        "device removed",
        "device hung",
        "vram",
    )
    return any(p in text for p in patterns)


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
    device, device_name_str, torch_directml = pick_device(torch)
    log("Dispositivo de inferência: %s" % device_name_str)

    # Orçamento de VRAM (LM Studio-like): configurável; 0 = desconhecido (tenta GPU inteira).
    try:
        vram_gb = float(os.environ.get("ESTUDIO_GPU_VRAM_GB", "8") or 8)
    except ValueError:
        vram_gb = 8.0
    vram_bytes = int(vram_gb * GB) if (vram_gb > 0 and device.type != "cpu") else None
    _ram_total, ram_avail = get_ram_info()
    context_file = job.get("contextFile")
    context_entries, context_chars = read_context_file(context_file)
    if context_entries:
        log("Contexto em arquivo: %d entrada(s), %d caractere(s) (lido de %s)." % (context_entries, context_chars, os.path.basename(str(context_file))))

    info = build_plan(job, vram_bytes, ram_avail, device, device_name_str)
    candidates = info["candidates"]
    log(
        "Plano de memória: pesos fp16 %.2f GB · VRAM orçada %s GB · RAM livre %s GB · quantização pedida: %s · %d candidato(s)"
        % (
            info["weightsFp16Bytes"] / GB,
            info["vramBudgetGb"] if info["vramBudgetGb"] is not None else "?",
            info["ramAvailGb"] if info["ramAvailGb"] is not None else "?",
            info["requestedQuantization"],
            len(candidates),
        )
    )

    if not candidates:
        raise PlanError(insufficient_message(info), memory_related=True)

    tried = []
    for plan in candidates:
        label = "%s · %d bits" % (plan["tier"], plan["bits"])
        if tried:
            progress(5, "Tentando plano alternativo de memória: %s…" % label)
        try:
            outcome = execute_plan(job, plan, torch, device, device_name_str, torch_directml, info, context_entries, context_chars, tried)
            emit({"type": "result", "files": outcome["files"], "meta": outcome["meta"]})
            return 0
        except PlanError as exc:
            tried.append({"plan": label, "error": str(exc)[:200]})
            if not exc.memory_related:
                emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": str(exc)[:600]})
                return 1
            log("Plano %s falhou por memória (%s) — tentando o próximo." % (label, str(exc)[:160]))
            gc.collect()
            continue

    # Chegou aqui: todos os planos falharam por memória (erro de negócio retorna no loop).
    all_tried = "; ".join("%s: %s" % (t["plan"], t["error"]) for t in tried)
    message = (
        "Não foi possível carregar/executar o modelo com a memória disponível. "
        "Planos tentados: %s. Dica: escolha 8, 4, 2 ou 1 bits no Avançado, reduza a resolução/etapas ou feche outros programas."
        % all_tried[:400]
    )
    emit({"type": "error", "code": "INSUFFICIENT_MEMORY", "message": message[:700]})
    return 1


def execute_plan(job, plan, torch, device, device_name_str, torch_directml, info, context_entries, context_chars, tried):
    """Carrega e executa UM plano de memória (bits + tier); devolve files/meta.

    Libera a memória do pipeline em caso de erro e lança PlanError (com
    `memory_related` indicando se vale tentar o próximo plano ou abortar).
    """
    from diffusers import DPMSolverMultistepScheduler
    from PIL import Image
    import estudio_quant

    bits = plan["bits"]
    tier = plan["tier"]
    task = job.get("task") or "txt2img"
    model_dir = job["modelDir"]
    output_dir = job["outputDir"]
    use_cpu = tier == "ram" or device.type == "cpu"
    dtype = torch.float32 if use_cpu else torch.float16
    started = time.time()
    pipe = None
    progress(6, "Carregando o modelo (plano: %s · %d bits)…" % (TIER_LABELS.get(tier, tier), bits))

    try:
        try:
            pipe = load_with_variants(task, model_dir, dtype, torch)
        except Exception as exc:  # noqa: BLE001
            raise PlanError("Falha ao carregar o modelo: %s" % str(exc)[:300], memory_related=is_memory_error(exc))

        quantized_layers = 0
        if bits < 16:
            quantized_layers += estudio_quant.quantize_model(pipe.unet, bits)
            if getattr(pipe, "text_encoder", None) is not None:
                quantized_layers += estudio_quant.quantize_model(pipe.text_encoder, bits)
            log("Quantização %d bits aplicada em %d camadas (UNet + text encoder)." % (bits, quantized_layers))

        try:
            pipe.scheduler = DPMSolverMultistepScheduler.from_config(
                pipe.scheduler.config, use_karras_sigmas=True, algorithm_type="dpmsolver++", final_sigmas_type="sigma_min"
            )
        except Exception as exc:  # noqa: BLE001
            try:
                pipe.scheduler = DPMSolverMultistepScheduler.from_config(pipe.scheduler.config)
            except Exception:  # noqa: BLE001
                log("Scheduler padrão mantido (%s)" % str(exc)[:120])

        for method in ("enable_attention_slicing", "enable_vae_slicing"):
            try:
                getattr(pipe, method)()
            except Exception:  # noqa: BLE001
                pass
        try:
            pipe.set_progress_bar_config(disable=True)
        except Exception:  # noqa: BLE001
            pass

        if tier == "gpu_full":
            pipe = pipe.to(device)
        elif tier == "gpu_partial":
            # Texto + UNet (quantizados ou não) na GPU; VAE fica na CPU em float32
            # (conv fp16 na CPU é lento demais). O pipeline é avisado que a execução é na GPU.
            if getattr(pipe, "text_encoder", None) is not None:
                pipe.text_encoder.to(device)
            pipe.unet.to(device)
            pipe.vae.to(device="cpu", dtype=torch.float32)
            override_execution_device(pipe, device)
        if tier == "gpu_blocks" and device.type != "cpu":
            pipe.vae.to(device="cpu", dtype=torch.float32)
            attach_unet_block_offload(pipe.unet, device)

        steps = max(1, int(job.get("steps") or 16))
        guidance = float(job.get("guidance") or 6.5)
        seed = int(job.get("seed") or 0)
        width = int(job.get("width") or 512)
        height = int(job.get("height") or 512)
        prompt = job.get("prompt") or ""
        negative = job.get("negativePrompt") or None
        generator = torch.Generator(device="cpu").manual_seed(seed)
        load_elapsed = time.time() - started
        device_label = (device_name_str + " · CPU (RAM)") if use_cpu else device_name_str
        log("Modelo carregado em %.1f s — %s · %d bits" % (load_elapsed, device_label, bits))
        progress(10, "Modelo carregado (%.1f s) — iniciando a geração…" % load_elapsed)

        def on_step(_pipe, step, _timestep, callback_kwargs):
            percent = 12 + int(74 * (step + 1) / max(1, steps))
            progress(percent, "Gerando imagem (passo %d/%d)…" % (step + 1, steps))
            return callback_kwargs

        gen_started = time.time()
        if task == "img2img":
            init_path = job.get("initImagePath")
            if not init_path or not os.path.isfile(init_path):
                raise PlanError("Imagem inicial (i2i) não encontrada.", memory_related=False)
            init_image = Image.open(init_path).convert("RGB").resize((width, height))
            strength = float(job.get("strength") or 0.65)
            pipeline_image = init_image
            if tier == "gpu_partial" and device.type != "cpu":
                # Aqui o VAE está na CPU (fp32) mas o pipeline executa na GPU: se
                # passássemos a PIL, o diffusers moveria a imagem para a GPU e
                # chamaria vae.encode com o VAE da CPU (erro de device/dtype).
                # Pré-codificamos na CPU e entregamos os latentes (4 canais), que
                # o prepare_latents do diffusers aceita direto (pula o vae.encode).
                vae = pipe.vae
                vae_params = list(vae.parameters())
                vae_device = vae_params[0].device if vae_params else torch.device("cpu")
                vae_dtype = vae_params[0].dtype if vae_params else torch.float32
                with torch.no_grad():
                    pixels = pipe.image_processor.preprocess(init_image).to(device=vae_device, dtype=vae_dtype)
                    init_latents = vae.encode(pixels).latent_dist.sample(generator).detach().float()
                pipeline_image = init_latents * vae.config.scaling_factor
            latents = pipe(
                prompt=prompt,
                negative_prompt=negative,
                image=pipeline_image,
                strength=strength,
                num_inference_steps=steps,
                guidance_scale=guidance,
                generator=generator,
                callback_on_step_end=on_step,
                output_type="latent",
            ).images
        else:
            latents = pipe(
                prompt=prompt,
                negative_prompt=negative,
                width=width,
                height=height,
                num_inference_steps=steps,
                guidance_scale=guidance,
                generator=generator,
                callback_on_step_end=on_step,
                output_type="latent",
            ).images

        progress(88, "Decodificando a imagem (VAE)…")
        vae = pipe.vae
        vae_params = list(vae.parameters())
        vae_device = vae_params[0].device if vae_params else torch.device("cpu")
        vae_dtype = vae_params[0].dtype if vae_params else torch.float32
        with torch.no_grad():
            latents_cpu = latents.detach().to(device="cpu", dtype=torch.float32)
            latents_vae = latents_cpu.to(device=vae_device, dtype=vae_dtype) / vae.config.scaling_factor
            image_tensor = vae.decode(latents_vae, return_dict=False)[0].detach().float()
            images = pipe.image_processor.postprocess(image_tensor, output_type="pil")
        result = images[0]

        progress(94, "Salvando o resultado…")
        out_path = os.path.join(output_dir, "result.png")
        result.save(out_path)
        elapsed = time.time() - gen_started
        log("Geração concluída em %.1f s (%dx%d, %d passos, seed %d, plano %s · %d bits)" % (elapsed, width, height, steps, seed, tier, bits))

        meta = {
            "device": device_label,
            "steps": steps,
            "guidance": guidance,
            "seed": seed,
            "width": width,
            "height": height,
            "elapsedSec": round(elapsed, 1),
            "loadSec": round(load_elapsed, 1),
            "memoryTier": tier,
            "memoryTierLabel": TIER_LABELS.get(tier, tier),
            "quantizationBits": bits,
            "quantizedLayers": quantized_layers,
            "vramBudgetGb": info.get("vramBudgetGb"),
            "ramAvailGb": info.get("ramAvailGb"),
            "weightsFp16Bytes": info.get("weightsFp16Bytes"),
            "contextTokens": info.get("contextTokens"),
            "contextFileEntries": context_entries,
            "fallbackAttempts": tried,
        }
        return {
            "files": [
                {
                    "path": os.path.abspath(out_path),
                    "mime": "image/png",
                    "kind": "image",
                    "width": result.width,
                    "height": result.height,
                }
            ],
            "meta": meta,
        }
    except PlanError:
        release_memory(pipe, torch_directml)
        raise
    except Exception as exc:  # noqa: BLE001
        release_memory(pipe, torch_directml)
        raise PlanError(str(exc)[:400] or exc.__class__.__name__, memory_related=is_memory_error(exc))


if __name__ == "__main__":
    try:
        sys.exit(main() or 0)
    except PlanError as exc:
        traceback.print_exc()
        emit({"type": "error", "code": "INSUFFICIENT_MEMORY" if exc.memory_related else "ENGINE_UNAVAILABLE", "message": str(exc)[:600]})
        sys.exit(1)
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": str(exc)[:600] or exc.__class__.__name__})
        sys.exit(1)
