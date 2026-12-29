# -*- coding: utf-8 -*-
"""
Runtime local do Estúdio Local — inferência própria, sem ComfyUI e sem nuvem.

Dois modos de execução (o Node controla o processo filho):
  1. Job único:  <RUNTIME_PYTHON> -u runtime/estudio_runtime.py <runtime-job.json>
  2. Servidor:   <RUNTIME_PYTHON> -u runtime/estudio_runtime.py --serve
     Mantém os modelos CARREGADOS na memória (GPU/RAM) entre gerações — como no
     LM Studio — e aceita vários modelos carregados ao mesmo tempo, desde que
     caibam no orçamento de VRAM/RAM (o Node reserva a memória de cada um e
     envia `budget.reservedVramBytes` / `budget.reservedRamBytes` no load).
     Comandos por linha no stdin (JSON): load, generate, unload, shutdown.
     Eventos/respostas por linha no stdout (JSON): progress, log, ready, reply,
     result, error — sempre com o `id` do comando quando aplicável.

Lógica de memória (estilo LM Studio):
  1. Planeja o carregamento considerando VRAM (ESTUDIO_GPU_VRAM_GB), RAM
     disponível e o orçamento de contexto (contextTokens).
  2. Tiers: GPU inteira → GPU parcial (text encoder + UNet na GPU, VAE na CPU)
     → RAM (CPU). `gpu_blocks` (streaming de blocos) só com
     ESTUDIO_RUNTIME_FORCE_TIER=gpu_blocks (experimental, muito lento no DirectML).
  3. Quantização weight-only: 16 bits (fp16 original), 8, 4, 2 e 1 bit
     (empacotado em uint8 + escalas fp16 por grupo — ver estudio_quant.py).
     Em "auto": 16/8 bits primeiro (qualidade), depois 4, 2 e 1 bit.
  4. Contexto em ARQUIVO: `contextFile` (JSONL em storage/context) é lido e
     contado; `contextTokens` entra no plano de memória — nada de contexto
     residente em memória.
  5. Se um plano falhar por memória, tenta o próximo candidato; se nada couber,
     emite erro `INSUFFICIENT_MEMORY` (ou `RUNTIME_MEMORY_FULL` quando os
     modelos já carregados ocupam a memória).

Pipelines suportados: `sd15` (DPM++ karras), `sd15-lcm` (LCMScheduler, poucos
passos), `sd-turbo` (Euler Ancestral, 1–4 passos, sem CFG).
"""
import ctypes
import gc
import json
import math
import os
import shutil
import subprocess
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
SUPPORTED_PIPELINES = ("sd15", "sd15-lcm", "sd-turbo", "sdxl", "animatediff")

_REQ_ID = None


def set_request_id(value):
    global _REQ_ID
    _REQ_ID = value


def emit(obj):
    try:
        if _REQ_ID is not None and "id" not in obj:
            obj = dict(obj, id=_REQ_ID)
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

    def __init__(self, message, memory_related=True, tried=None, code=None):
        super().__init__(message)
        self.memory_related = memory_related
        self.tried = tried or []
        self.code = code or ("INSUFFICIENT_MEMORY" if memory_related else "ENGINE_UNAVAILABLE")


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


def vram_budget_bytes(device):
    """Orçamento de VRAM em bytes para o plano de memória.

    ESTUDIO_GPU_VRAM_GB = VRAM total da GPU (0 = desconhecido).
    ESTUDIO_VRAM_TARGET_PERCENT = quanto da VRAM o plano pode ocupar (padrão 80%,
    deixando ~20% de folga para ativações/picos e o restante do sistema).
    """
    try:
        vram_gb = float(os.environ.get("ESTUDIO_GPU_VRAM_GB", "8") or 8)
    except ValueError:
        vram_gb = 8.0
    try:
        target_percent = float(os.environ.get("ESTUDIO_VRAM_TARGET_PERCENT", "80") or 80)
    except ValueError:
        target_percent = 80.0
    target_percent = max(30.0, min(100.0, target_percent))
    if device.type == "cpu" or vram_gb <= 0:
        return None
    return int(vram_gb * (target_percent / 100.0) * GB)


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


def estimate_need(bits, tier, weights_fp16, context_bytes, pipeline=None):
    """Estimativa conservadora (bytes) de memória para um plano (bits, tier) -> (vram, ram)."""
    w = estimate_quantized_bytes(weights_fp16, bits)
    gpu_overhead = int(1.25 * GB)
    cpu_overhead = int(1.0 * GB)
    # SDXL quantizado carrega componente por componente (UNet ~74% dos pesos fp16 →
    # quantiza → GPU; depois CLIP-L e OpenCLIP-bigG separados): o pico de RAM é o
    # do maior componente (~76% dos pesos fp16) + overhead, não o pipeline inteiro.
    sdxl_component_peak = int(weights_fp16 * 0.76) + int(0.6 * GB) + context_bytes
    if tier == "gpu_full":
        # A VRAM precisa dos pesos já quantizados + ativações; a RAM precisa do
        # pico de carga (fp16 é carregado/quantizado em CPU antes de ir para a GPU).
        if pipeline == "sdxl" and bits < 16:
            return w + gpu_overhead + context_bytes, sdxl_component_peak
        return w + gpu_overhead + context_bytes, weights_fp16 + int(0.75 * GB) + context_bytes
    if tier == "gpu_partial":
        # TE (~12%) + UNet (~81%) quantizados na GPU; VAE (~7%) fp32 na CPU (~0,33 GB).
        vram = int(w * 0.93) + int(1.05 * GB) + context_bytes
        if pipeline == "sdxl" and bits < 16:
            return vram, sdxl_component_peak
        return vram, weights_fp16 + int(1.0 * GB) + context_bytes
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


def build_plan(job, vram_bytes, ram_avail_bytes, device, device_name_str, weights_override=None, reserved_vram=0, reserved_ram=0):
    """Lista de planos possíveis (candidatos ordenados) dentro do orçamento disponível.

    `reserved_vram` / `reserved_ram` são bytes já reservados por OUTROS modelos
    carregados no mesmo runtime (LM Studio-like: vários modelos carregados ao
    mesmo tempo desde que caibam juntos).
    """
    weights_fp16 = int(weights_override) if weights_override is not None else weights_fp16_bytes(job["modelDir"])
    context_tokens = int(job.get("contextTokens") or 2048)
    context_bytes = context_tokens * 4096  # orçamento conservador de KV/contexto
    requested = parse_quantization(job.get("quantization"))
    bits_list = [16, 8, 4, 2, 1] if requested == "auto" else [requested]
    forced = (os.environ.get("ESTUDIO_RUNTIME_FORCE_TIER") or "").strip().lower() or None

    pipeline = (job.get("pipeline") or "sd15").strip()
    if forced:
        tiers = [forced]
    elif pipeline == "animatediff":
        # AnimateDiff (vídeo) só roda com o pipeline inteiro na GPU: o decode do
        # VAE acontece dentro do pipeline e o tier RAM em CPU seria inviável.
        tiers = ["gpu_full"] if device.type != "cpu" else []
    elif device.type == "cpu":
        tiers = ["ram"]
    else:
        # gpu_blocks (streaming de blocos do UNet) é experimental e MUITO lento no
        # DirectML; no automático tentamos GPU inteira → GPU parcial → RAM/CPU.
        tiers = ["gpu_full", "gpu_partial", "ram"]

    reserved_vram = max(0, int(reserved_vram or 0))
    reserved_ram = max(0, int(reserved_ram or 0))
    ram_total, ram_avail = get_ram_info()
    ram_budget = max(0, int((ram_avail_bytes if ram_avail_bytes is not None else (ram_avail or 0)) * 0.85) - reserved_ram) if ram_avail_bytes else None
    vram_free = (vram_bytes - reserved_vram) if vram_bytes is not None else None

    def fits(need_vram, need_ram):
        if device.type != "cpu" and vram_free is not None and need_vram > vram_free:
            return False
        if ram_budget is not None and need_ram > ram_budget:
            return False
        return True

    # Ordem dos planos (qualidade primeiro, estilo LM Studio):
    #   1) 16/8 bits (8 bits é ~idêntico ao fp16) na GPU inteira → GPU parcial → RAM;
    #   2) só então 4 bits (experimental) em GPU inteira → GPU parcial → RAM;
    #   3) por último 2 e 1 bits (experimentais, qualidade baixa) nos mesmos tiers.
    if requested == "auto":
        preferred_tiers = tiers if tiers else []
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
        need_vram, need_ram = estimate_need(bits, tier, weights_fp16, context_bytes, pipeline=pipeline)
        if fits(need_vram, need_ram):
            candidates.append({"bits": bits, "tier": tier, "need_vram": need_vram, "need_ram": need_ram})
        else:
            rejected.append({"bits": bits, "tier": tier, "need_vram": need_vram, "need_ram": need_ram})

    info = {
        "weightsFp16Bytes": weights_fp16,
        "vramBudgetGb": round(vram_bytes / GB, 1) if vram_bytes is not None else None,
        "ramTotalGb": round(ram_total / GB, 1) if ram_total else None,
        "ramAvailGb": round(ram_avail / GB, 1) if ram_avail else None,
        "reservedVramBytes": reserved_vram,
        "reservedRamBytes": reserved_ram,
        "reservedVramGb": round(reserved_vram / GB, 2) if reserved_vram else 0,
        "reservedRamGb": round(reserved_ram / GB, 2) if reserved_ram else 0,
        "contextTokens": context_tokens,
        "requestedQuantization": requested,
        "device": device_name_str,
        "pipeline": pipeline,
        "candidates": candidates,
        "rejected": rejected,
    }
    return info


def insufficient_message(info):
    vram = info.get("vramBudgetGb")
    ram = info.get("ramAvailGb")
    message = (
        "Não foi possível carregar o modelo com a memória disponível "
        "(VRAM orçada: %s GB; RAM livre: %s GB; pesos fp16: %.2f GB)."
        % (vram if vram is not None else "?", ram if ram is not None else "?", info.get("weightsFp16Bytes", 0) / GB)
    )
    if info.get("reservedVramBytes") or info.get("reservedRamBytes"):
        message += (
            " Outros modelos já carregados ocupam ~%.2f GB de VRAM e ~%.2f GB de RAM — ejete um deles em Motor → Modelos carregados e tente de novo."
            % (info.get("reservedVramGb", 0), info.get("reservedRamGb", 0))
        )
    if info.get("pipeline") == "animatediff":
        message += " Para vídeo (AnimateDiff) é preciso GPU: escolha 8/4 bits ou use o modelo de vídeo “Simulado”."
    else:
        message += " Tente uma quantização menor (8, 4, 2 ou 1 bit), reduza a resolução/etapas ou feche outros programas."
    return message


def log_plan(info):
    try:
        log(
            "Plano de memória: pesos fp16 %.2f GB · VRAM orçada %s GB%s · RAM livre %s GB · quantização pedida: %s · %d candidato(s)"
            % (
                info["weightsFp16Bytes"] / GB,
                info["vramBudgetGb"] if info["vramBudgetGb"] is not None else "?",
                (" (reservado por outros modelos: %.2f GB)" % info["reservedVramGb"]) if info.get("reservedVramGb") else "",
                info["ramAvailGb"] if info["ramAvailGb"] is not None else "?",
                info["requestedQuantization"],
                len(info["candidates"]),
            )
        )
    except Exception:  # noqa: BLE001
        pass


# --- Carregamento e execução --------------------------------------------------

def load_pipe(model_dir, dtype, torch, variant="fp16"):
    from diffusers import StableDiffusionPipeline

    kwargs = dict(
        torch_dtype=dtype,
        safety_checker=None,
        requires_safety_checker=False,
        local_files_only=True,
        low_cpu_mem_usage=False,
    )
    if variant:
        kwargs["variant"] = variant
    return StableDiffusionPipeline.from_pretrained(model_dir, **kwargs)


def load_with_variants(model_dir, dtype, torch):
    last_error = None
    for variant in ("fp16", None):
        try:
            return load_pipe(model_dir, dtype, torch, variant=variant)
        except Exception as exc:  # noqa: BLE001
            last_error = exc
    raise last_error if last_error else RuntimeError("Não foi possível carregar o modelo.")


def load_sdxl_with_variants(model_dir, dtype, torch):
    """Carrega SDXL (StableDiffusionXLPipeline) sem safety checker (16 bits / não quantizado)."""
    from diffusers import StableDiffusionXLPipeline

    last_error = None
    for variant in ("fp16", None):
        kwargs = dict(torch_dtype=dtype, local_files_only=True, low_cpu_mem_usage=False, add_watermarker=False)
        if variant:
            kwargs["variant"] = variant
        try:
            return StableDiffusionXLPipeline.from_pretrained(model_dir, **kwargs)
        except Exception as exc:  # noqa: BLE001
            last_error = exc
    raise last_error if last_error else RuntimeError("Não foi possível carregar o pipeline SDXL.")


def load_sdxl_quantized(model_dir, dtype, torch, bits, move_device=None):
    """Carrega SDXL (fp16) componente por componente, quantiza e já move para a GPU.

    Carregar o pipeline inteiro em fp16 de uma vez (~6,9 GB de pesos) estouraria a
    RAM em máquinas de 14 GB. Aqui o UNet (~5,1 GB fp16) é carregado, quantizado
    (8 bits ≈ 2,6 GB) e movido para a GPU antes de carregar os text encoders — o
    pico de RAM cai para ~5,5 GB. Devolve (pipe, camadas_quantizadas).
    """
    import gc

    from diffusers import StableDiffusionXLPipeline, UNet2DConditionModel
    from transformers import CLIPTextModel, CLIPTextModelWithProjection
    import estudio_quant

    last_error = None
    for variant in ("fp16", None):
        unet = None
        te1 = None
        te2 = None
        try:
            kwargs = dict(torch_dtype=dtype, local_files_only=True, low_cpu_mem_usage=False)
            if variant:
                kwargs["variant"] = variant
            q_layers = 0
            unet = UNet2DConditionModel.from_pretrained(model_dir, subfolder="unet", **kwargs)
            q_layers += estudio_quant.quantize_model(unet, bits)
            if move_device is not None:
                unet.to(move_device)
            te1 = CLIPTextModel.from_pretrained(model_dir, subfolder="text_encoder", **kwargs)
            q_layers += estudio_quant.quantize_model(te1, bits)
            if move_device is not None:
                te1.to(move_device)
            te2 = CLIPTextModelWithProjection.from_pretrained(model_dir, subfolder="text_encoder_2", **kwargs)
            q_layers += estudio_quant.quantize_model(te2, bits)
            if move_device is not None:
                te2.to(move_device)
            pipe_kwargs = dict(
                unet=unet,
                text_encoder=te1,
                text_encoder_2=te2,
                torch_dtype=dtype,
                local_files_only=True,
                low_cpu_mem_usage=False,
                add_watermarker=False,
            )
            if variant:
                pipe_kwargs["variant"] = variant
            pipe = StableDiffusionXLPipeline.from_pretrained(model_dir, **pipe_kwargs)
            return pipe, q_layers
        except Exception as exc:  # noqa: BLE001
            last_error = exc
            for obj in (te2, te1, unet):
                try:
                    del obj
                except Exception:  # noqa: BLE001
                    pass
            gc.collect()
    raise last_error if last_error else RuntimeError("Não foi possível carregar o pipeline SDXL quantizado.")


def load_animatediff(model_dir, dtype, torch):
    """Carrega o pipeline AnimateDiff (SD 1.5 + motion adapter Lightning).

    O checkpoint de movimento fica em `modelDir/motion/*.safetensors` (formato
    MotionAdapter — ex.: animatediff_lightning_4step_diffusers.safetensors).
    """
    import glob

    from diffusers import AnimateDiffPipeline, MotionAdapter
    from safetensors.torch import load_file

    motion_files = sorted(glob.glob(os.path.join(model_dir, "motion", "*.safetensors")))
    if not motion_files:
        raise PlanError(
            "Checkpoint de movimento (motion adapter) não encontrado em %s." % os.path.join(model_dir, "motion"),
            memory_related=False,
            code="MODEL_NOT_FOUND",
        )
    state = load_file(motion_files[0])
    adapter = MotionAdapter()
    adapter.load_state_dict(state, strict=True)
    adapter = adapter.to(dtype)

    last_error = None
    for variant in ("fp16", None):
        try:
            kwargs = dict(motion_adapter=adapter, torch_dtype=dtype, local_files_only=True, low_cpu_mem_usage=False)
            if variant:
                kwargs["variant"] = variant
            return AnimateDiffPipeline.from_pretrained(model_dir, **kwargs)
        except Exception as exc:  # noqa: BLE001
            last_error = exc
    raise last_error if last_error else RuntimeError("Não foi possível carregar o pipeline AnimateDiff.")


def install_chunked_sdpa(limit_bytes=220 * 1024 * 1024):
    """Troca `F.scaled_dot_product_attention` por uma versão em blocos.

    No DirectML (sem flash attention) o SDPA matemático materializa a matriz de
    atenção inteira: no AnimateDiff (16 quadros, 2304 tokens no nível 64×64) isso
    passa de 1,3 GB e estoura a VRAM. A versão em blocos divide o batch (quadros)
    ou as queries para limitar cada bloco a ~220 MB sem mudar o resultado.
    """
    import torch
    import torch.nn.functional as F

    current = F.scaled_dot_product_attention
    if getattr(current, "_estudio_chunked", False):
        return
    original = current

    def chunked(query, key, value, attn_mask=None, dropout_p=0.0, is_causal=False, scale=None, **kwargs):
        try:
            shape = query.shape
            if len(shape) != 4:
                return original(query, key, value, attn_mask=attn_mask, dropout_p=dropout_p, is_causal=is_causal, scale=scale, **kwargs)
            b, h, lq, _d = shape
            lk = key.shape[-2]
            elem = query.element_size()
            if b * h * lq * lk * elem <= limit_bytes:
                return original(query, key, value, attn_mask=attn_mask, dropout_p=dropout_p, is_causal=is_causal, scale=scale, **kwargs)
            if b > 1:
                chunk_b = max(1, int(limit_bytes // max(1, h * lq * lk * elem)))
                outputs = []
                for start in range(0, b, chunk_b):
                    end = min(b, start + chunk_b)
                    mask = attn_mask[start:end] if attn_mask is not None and attn_mask.shape[0] == b else attn_mask
                    k = key[start:end] if key.shape[0] == b else key
                    v = value[start:end] if value.shape[0] == b else value
                    outputs.append(original(query[start:end], k, v, attn_mask=mask, dropout_p=dropout_p, is_causal=is_causal, scale=scale, **kwargs))
                return torch.cat(outputs, dim=0)
            chunk_q = max(1, int(limit_bytes // max(1, b * h * lk * elem)))
            outputs = []
            for start in range(0, lq, chunk_q):
                end = min(lq, start + chunk_q)
                mask = attn_mask[..., start:end, :] if attn_mask is not None and attn_mask.shape[-2] == lq else attn_mask
                outputs.append(
                    original(query[:, :, start:end, :], key, value, attn_mask=mask, dropout_p=dropout_p, is_causal=is_causal, scale=scale, **kwargs)
                )
            return torch.cat(outputs, dim=2)
        except Exception:  # noqa: BLE001
            return original(query, key, value, attn_mask=attn_mask, dropout_p=dropout_p, is_causal=is_causal, scale=scale, **kwargs)

    chunked._estudio_chunked = True  # type: ignore[attr-defined]
    F.scaled_dot_product_attention = chunked  # type: ignore[assignment]


def _make_studio_lcm_scheduler():
    """LCMScheduler com correção para o DirectML.

    No DirectML, `LCMScheduler.step` travava a partir do 2º passo ao indexar os
    tensores CPU (`alphas_cumprod`) com o `timestep` que o pipeline mantinha na
    GPU (tensor 0-dim DML). A subclasse mantém `self.timesteps` no CPU e converte
    o `timestep` recebido para int antes de delegar ao scheduler original.
    """
    from diffusers import LCMScheduler

    class StudioLcmScheduler(LCMScheduler):
        def step(self, model_output, timestep, sample, generator=None, return_dict=True):
            if self.timesteps is not None and self.timesteps.device.type != "cpu":
                self.timesteps = self.timesteps.to("cpu")
            if hasattr(timestep, "detach"):
                timestep = int(timestep.detach().to("cpu").item())
            else:
                timestep = int(timestep)
            return super().step(model_output, timestep, sample, generator=generator, return_dict=return_dict)

    return StudioLcmScheduler


_StudioLcmScheduler = None


def configure_scheduler(pipe, pipeline):
    """Ajusta o scheduler conforme o pipeline declarado no catálogo."""
    global _StudioLcmScheduler
    if _StudioLcmScheduler is None:
        _StudioLcmScheduler = _make_studio_lcm_scheduler()
    if pipeline == "sd15-lcm":
        from diffusers import LCMScheduler

        try:
            pipe.scheduler = _StudioLcmScheduler.from_config(pipe.scheduler.config)
            return "LCMScheduler"
        except Exception as exc:  # noqa: BLE001
            raise PlanError("Não foi possível configurar o scheduler LCM: %s" % str(exc)[:200], memory_related=False)
    if pipeline == "animatediff":
        try:
            from diffusers import EulerDiscreteScheduler

            pipe.scheduler = EulerDiscreteScheduler.from_config(pipe.scheduler.config, timestep_spacing="trailing", beta_schedule="linear")
            return "EulerDiscreteScheduler"
        except Exception as exc:  # noqa: BLE001
            raise PlanError("Não foi possível configurar o scheduler do AnimateDiff: %s" % str(exc)[:200], memory_related=False)
    if pipeline == "sd-turbo":
        try:
            from diffusers import EulerAncestralDiscreteScheduler

            pipe.scheduler = EulerAncestralDiscreteScheduler.from_config(pipe.scheduler.config, timestep_spacing="trailing")
            return "EulerAncestralDiscreteScheduler"
        except Exception as exc:  # noqa: BLE001
            try:
                from diffusers import EulerDiscreteScheduler

                pipe.scheduler = EulerDiscreteScheduler.from_config(pipe.scheduler.config, timestep_spacing="trailing")
                return "EulerDiscreteScheduler"
            except Exception:  # noqa: BLE001
                raise PlanError("Não foi possível configurar o scheduler do SD-Turbo: %s" % str(exc)[:200], memory_related=False)
    if pipeline == "sdxl":
        # SDXL-Turbo (model_index com EulerAncestral) usa spacing "trailing";
        # SDXL base/Juggernaut (EulerDiscrete) também usa "trailing".
        try:
            from diffusers import EulerAncestralDiscreteScheduler, EulerDiscreteScheduler

            if pipe.scheduler.__class__.__name__ == "EulerAncestralDiscreteScheduler":
                pipe.scheduler = EulerAncestralDiscreteScheduler.from_config(pipe.scheduler.config, timestep_spacing="trailing")
                return "EulerAncestralDiscreteScheduler"
            pipe.scheduler = EulerDiscreteScheduler.from_config(pipe.scheduler.config, timestep_spacing="trailing")
            return "EulerDiscreteScheduler"
        except Exception as exc:  # noqa: BLE001
            raise PlanError("Não foi possível configurar o scheduler do SDXL: %s" % str(exc)[:200], memory_related=False)
    # sd15 (e fallback): DPM++ multistep com karras
    from diffusers import DPMSolverMultistepScheduler

    try:
        pipe.scheduler = DPMSolverMultistepScheduler.from_config(
            pipe.scheduler.config, use_karras_sigmas=True, algorithm_type="dpmsolver++", final_sigmas_type="sigma_min"
        )
        return "DPMSolverMultistepScheduler"
    except Exception as exc:  # noqa: BLE001
        try:
            pipe.scheduler = DPMSolverMultistepScheduler.from_config(pipe.scheduler.config)
            return "DPMSolverMultistepScheduler"
        except Exception:  # noqa: BLE001
            log("Scheduler padrão mantido (%s)" % str(exc)[:120])
            return pipe.scheduler.__class__.__name__


def override_execution_device(pipe, device):
    """Garante que o pipeline crie latentes/embeddings no dispositivo de execução.

    No `gpu_partial` o VAE fica na CPU (primeiro módulo da assinatura), então o
    `_execution_device` padrão do diffusers devolveria CPU e misturaria tensores
    CPU com módulos DirectML. Sobrescrevemos só nesta instância do pipeline.
    """
    cls = pipe.__class__
    patched = type(cls.__name__ + "FixedDevice", (cls,), {"_execution_device": property(lambda self: device)})
    pipe.__class__ = patched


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
    """Move cada bloco do UNet para a GPU só durante o forward (streaming, experimental)."""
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


def create_loaded(job, plan, torch, device, device_name_str, torch_directml, info):
    """Carrega UM plano (bits + tier) e devolve a entrada com o pipeline carregado.

    Lança PlanError (com `memory_related`) em caso de falha; libera memória antes.
    """
    from diffusers import StableDiffusionPipeline  # noqa: F401 (garante lib carregada)

    bits = plan["bits"]
    tier = plan["tier"]
    pipeline = (job.get("pipeline") or "sd15").strip()
    precision = job.get("precision") or "fp16"
    model_dir = job["modelDir"]
    if pipeline not in SUPPORTED_PIPELINES:
        raise PlanError(
            "O pipeline \"%s\" ainda não é suportado pelo runtime local (suportados: %s)." % (pipeline, ", ".join(SUPPORTED_PIPELINES)),
            memory_related=False,
            code="PIPELINE_UNSUPPORTED",
        )
    if not model_dir or not os.path.isdir(model_dir):
        raise PlanError("Os arquivos do modelo não foram encontrados em %s. Instale pelo Hub de modelos." % model_dir, memory_related=False, code="MODEL_NOT_FOUND")

    use_cpu = tier == "ram" or device.type == "cpu"
    dtype = torch.float32 if use_cpu else torch.float16
    started = time.time()
    pipe = None
    pre_quantized = False
    pre_quantized_layers = 0
    progress(6, "Carregando o modelo (plano: %s · %d bits)…" % (TIER_LABELS.get(tier, tier), bits))

    try:
        try:
            if pipeline == "animatediff":
                pipe = load_animatediff(model_dir, dtype, torch)
            elif pipeline == "sdxl" and bits < 16 and not use_cpu:
                # SDXL quantizado: carrega componente por componente (UNet → quantiza → GPU,
                # depois os text encoders) para não estourar a RAM no pico de carga.
                pipe, pre_quantized_layers = load_sdxl_quantized(
                    model_dir, dtype, torch, bits, move_device=device if tier in ("gpu_full", "gpu_partial") else None
                )
                pre_quantized = True
            elif pipeline == "sdxl":
                pipe = load_sdxl_with_variants(model_dir, dtype, torch)
            else:
                pipe = load_with_variants(model_dir, dtype, torch)
        except PlanError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise PlanError("Falha ao carregar o modelo: %s" % str(exc)[:300], memory_related=is_memory_error(exc))

        quantized_layers = pre_quantized_layers if pre_quantized else 0
        if bits < 16 and not pre_quantized:
            import estudio_quant

            quantized_layers += estudio_quant.quantize_model(pipe.unet, bits)
            for encoder_attr in ("text_encoder", "text_encoder_2"):
                encoder = getattr(pipe, encoder_attr, None)
                if encoder is not None:
                    quantized_layers += estudio_quant.quantize_model(encoder, bits)
            log("Quantização %d bits aplicada em %d camadas (UNet + text encoder(s))." % (bits, quantized_layers))

        scheduler_name = configure_scheduler(pipe, pipeline)

        slice_methods = ("enable_attention_slicing", "enable_vae_slicing")
        if pipeline in ("animatediff", "sdxl"):
            slice_methods = ("enable_attention_slicing", "enable_vae_slicing", "enable_vae_tiling")
        for method in slice_methods:
            try:
                getattr(pipe, method)()
            except Exception:  # noqa: BLE001
                pass
        if pipeline == "animatediff" and device.type != "cpu":
            install_chunked_sdpa()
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
        elif tier == "gpu_blocks" and device.type != "cpu":
            pipe.vae.to(device="cpu", dtype=torch.float32)
            attach_unet_block_offload(pipe.unet, device)

        load_elapsed = time.time() - started
        device_label = (device_name_str + " · CPU (RAM)") if use_cpu else device_name_str
        log("Modelo carregado em %.1f s — %s · %d bits · %s · %s" % (load_elapsed, device_label, bits, pipeline, scheduler_name))
        return {
            "pipe": pipe,
            "modelDir": model_dir,
            "pipeline": pipeline,
            "precision": precision,
            "bits": bits,
            "tier": tier,
            "deviceLabel": device_label,
            "quantizedLayers": quantized_layers,
            "scheduler": scheduler_name,
            "loadSec": load_elapsed,
            "planVramBytes": int(plan["need_vram"]),
            "planRamBytes": int(plan["need_ram"]),
            "info": info,
        }
    except PlanError:
        to_free = pipe
        pipe = None
        release_memory(to_free, torch_directml)
        raise
    except Exception as exc:  # noqa: BLE001
        to_free = pipe
        pipe = None
        release_memory(to_free, torch_directml)
        raise PlanError(str(exc)[:400] or exc.__class__.__name__, memory_related=is_memory_error(exc))


def load_with_fallback(job, torch, device, device_name_str, torch_directml, vram_bytes, ram_avail, reserved_vram=0, reserved_ram=0, weights_override=None):
    """Tenta os planos candidatos em ordem até um carregar. Devolve (entry, info)."""
    info = build_plan(
        job,
        vram_bytes,
        ram_avail,
        device,
        device_name_str,
        weights_override=weights_override,
        reserved_vram=reserved_vram,
        reserved_ram=reserved_ram,
    )
    log_plan(info)
    candidates = info["candidates"]
    if not candidates:
        code = "RUNTIME_MEMORY_FULL" if (reserved_vram or reserved_ram) else "INSUFFICIENT_MEMORY"
        raise PlanError(insufficient_message(info), memory_related=True, code=code)

    tried = []
    for plan in candidates:
        label = "%s · %d bits" % (plan["tier"], plan["bits"])
        if tried:
            progress(5, "Tentando plano alternativo de memória: %s…" % label)
        try:
            entry = create_loaded(job, plan, torch, device, device_name_str, torch_directml, info)
            entry["tried"] = tried
            return entry, info
        except PlanError as exc:
            tried.append({"plan": label, "error": str(exc)[:200]})
            if not exc.memory_related:
                raise
            log("Plano %s falhou por memória (%s) — tentando o próximo." % (label, str(exc)[:160]))
            gc.collect()
            continue

    all_tried = "; ".join("%s: %s" % (t["plan"], t["error"]) for t in tried)
    message = (
        "Não foi possível carregar/executar o modelo com a memória disponível. "
        "Planos tentados: %s. Dica: escolha 8, 4, 2 ou 1 bits no Avançado, reduza a resolução/etapas ou feche outros programas."
        % all_tried[:400]
    )
    code = "RUNTIME_MEMORY_FULL" if (reserved_vram or reserved_ram) else "INSUFFICIENT_MEMORY"
    raise PlanError(message, memory_related=True, tried=tried, code=code)


VIDEO_SEGMENT_FRAMES = 16  # 2 s a 8 fps — o AnimateDiff-Lightning foi treinado/validado com 16 quadros


def video_segment_plan(total_frames, segment_frames=VIDEO_SEGMENT_FRAMES):
    """Planeja a geração de vídeos com mais de 16 quadros em trechos de 16.

    Cada trecho é gerado pelo AnimateDiff (16 quadros) e os trechos são unidos
    com uma transição suave (cross-dissolve) de `overlaps[i]` quadros, de modo
    que o total de quadros seja exatamente `total_frames` (duração pedida).
    """
    total = max(1, int(total_frames))
    seg = max(2, int(segment_frames))
    segments = max(1, int(math.ceil(total / float(seg))))
    if segments <= 1:
        return {"segments": 1, "overlaps": [], "total_frames": total}
    overlap_total = max(0, segments * seg - total)
    base = overlap_total // (segments - 1)
    extra = overlap_total % (segments - 1)
    overlaps = [max(0, min(seg - 1, base + (1 if i < extra else 0))) for i in range(segments - 1)]
    return {"segments": segments, "overlaps": overlaps, "total_frames": total}


def merge_segment_frames(prev_frames, next_frames, overlap):
    """Junta dois trechos aplicando cross-dissolve nos `overlap` quadros da transição."""
    if overlap <= 0 or not prev_frames:
        return list(prev_frames) + list(next_frames)
    ov = min(int(overlap), len(prev_frames), len(next_frames))
    if ov <= 0:
        return list(prev_frames) + list(next_frames)
    from PIL import Image

    head = list(prev_frames[:-ov])
    tail_prev = list(prev_frames[-ov:])
    blended = []
    for idx in range(ov):
        alpha = (idx + 1) / float(ov + 1)
        blended.append(Image.blend(tail_prev[idx].convert("RGB"), next_frames[idx].convert("RGB"), alpha))
    return head + blended + list(next_frames[ov:])


def generate_video_with_entry(entry, job, torch, device, torch_directml, context_entries=0):
    """Gera um clipe (AnimateDiff) reutilizando o pipeline carregado.

    Duração de 2 a 10 s (8 fps): cada trecho de até 2 s (16 quadros) é gerado
    pelo AnimateDiff; para durações maiores os trechos são unidos por
    cross-dissolve até o total de quadros pedido. Gera nativamente até
    `nativeMaxSide` (512 px; ex.: 512×288) e o ffmpeg amplia para a resolução
    pedida (ex.: 854×480) e codifica H.264 MP4.
    """
    pipe = entry["pipe"]
    tier = entry["tier"]
    bits = entry["bits"]
    device_label = entry["deviceLabel"]
    task = job.get("task") or "txt2video"
    if task != "txt2video":
        raise PlanError("O modelo AnimateDiff gera vídeo a partir de texto (t2v); a tarefa \"%s\" não é suportada." % task, memory_related=False)
    output_dir = job.get("outputDir")
    if not output_dir:
        raise PlanError("Job sem outputDir.", memory_related=False)
    os.makedirs(output_dir, exist_ok=True)

    frames_n = max(2, int(job.get("frames") or 16))
    fps = float(job.get("fps") or 8)
    steps = max(1, int(job.get("steps") or 4))
    guidance = float(job.get("guidance") if job.get("guidance") is not None else 1.0)
    seed = int(job.get("seed") or 0)
    out_w = max(64, int(job.get("width") or 854))
    out_h = max(64, int(job.get("height") or 480))
    max_side = int(job.get("nativeMaxSide") or 512)
    factor = min(1.0, float(max_side) / float(max(out_w, out_h)))
    native_w = max(64, int(round(out_w * factor / 8.0)) * 8)
    native_h = max(64, int(round(out_h * factor / 8.0)) * 8)
    prompt = job.get("prompt") or ""
    negative = job.get("negativePrompt") or None

    plan = video_segment_plan(frames_n, VIDEO_SEGMENT_FRAMES)
    segments = int(plan["segments"])
    overlaps = list(plan["overlaps"])
    progress(
        8,
        "Preparando vídeo (%d quadros = %.1f s · %d trecho(s) de até 2 s · %dx%d nativo → %dx%d)…"
        % (frames_n, frames_n / fps, segments, native_w, native_h, out_w, out_h),
    )
    if segments > 1:
        log("Duração %.1f s: gerando %d trechos de 16 quadros com cross-dissolve (%s quadros de transição)." % (frames_n / fps, segments, overlaps))

    gen_started = time.time()
    all_frames = []
    total_units = segments * steps
    unit = 0
    try:
        for seg_index in range(segments):
            generator = torch.Generator(device="cpu").manual_seed((seed + seg_index * 7919) % (2 ** 31 - 1))

            def on_step(_pipe, step, _timestep, callback_kwargs, _seg=seg_index):
                nonlocal unit
                unit += 1
                percent = 12 + int(68 * unit / max(1, total_units))
                progress(percent, "Gerando vídeo (trecho %d/%d · passo %d/%d)…" % (_seg + 1, segments, step + 1, steps))
                return callback_kwargs

            call_kwargs = dict(
                prompt=prompt,
                num_frames=VIDEO_SEGMENT_FRAMES,
                height=native_h,
                width=native_w,
                num_inference_steps=steps,
                guidance_scale=guidance,
                generator=generator,
                callback_on_step_end=on_step,
                decode_chunk_size=4,
                output_type="pil",
            )
            if negative and guidance > 1.0:
                call_kwargs["negative_prompt"] = negative
            result = pipe(**call_kwargs)
            seg_frames = list(result.frames[0])
            if seg_index == 0:
                all_frames = seg_frames
            else:
                ov = overlaps[seg_index - 1] if seg_index - 1 < len(overlaps) else 0
                all_frames = merge_segment_frames(all_frames, seg_frames, ov)
    except Exception as exc:  # noqa: BLE001
        raise PlanError(str(exc)[:400] or exc.__class__.__name__, memory_related=is_memory_error(exc))

    frames = all_frames[:frames_n] if len(all_frames) > frames_n else all_frames
    progress(84, "Decodificando quadros…")
    frames_dir = os.path.join(output_dir, "frames")
    if os.path.isdir(frames_dir):
        shutil.rmtree(frames_dir, ignore_errors=True)
    os.makedirs(frames_dir, exist_ok=True)
    for index, frame in enumerate(frames):
        frame.save(os.path.join(frames_dir, "frame_%04d.png" % index))

    progress(90, "Codificando vídeo (MP4 H.264 %dx%d · %g fps)…" % (out_w, out_h, fps))
    out_path = os.path.join(output_dir, "result.mp4")
    ffmpeg = (os.environ.get("ESTUDIO_FFMPEG") or "ffmpeg").strip() or "ffmpeg"
    cmd = [
        ffmpeg,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-framerate",
        "%g" % fps,
        "-i",
        os.path.join(frames_dir, "frame_%04d.png"),
        "-vf",
        "scale=%d:%d:flags=lanczos,format=yuv420p" % (out_w, out_h),
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "20",
        "-movflags",
        "+faststart",
        "-t",
        "%.3f" % (len(frames) / fps),
        out_path,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
    except FileNotFoundError:
        raise PlanError("ffmpeg não encontrado para codificar o vídeo (instale o ffmpeg ou ajuste FFMPEG_PATH).", memory_related=False, code="FFMPEG_UNAVAILABLE")
    except Exception as exc:  # noqa: BLE001
        raise PlanError("Falha ao executar o ffmpeg: %s" % str(exc)[:200], memory_related=False, code="FFMPEG_UNAVAILABLE")
    if proc.returncode != 0 or not os.path.isfile(out_path):
        raise PlanError(
            "O ffmpeg não conseguiu codificar o vídeo: %s" % ((proc.stderr or "").strip()[-300:] or "erro desconhecido"),
            memory_related=False,
            code="FFMPEG_UNAVAILABLE",
        )
    shutil.rmtree(frames_dir, ignore_errors=True)

    elapsed = time.time() - gen_started
    duration = round(len(frames) / fps, 2)
    log(
        "Vídeo concluído em %.1f s (%d quadros, %dx%d a partir de %dx%d, %d passos, seed %d, plano %s · %d bits)"
        % (elapsed, len(frames), out_w, out_h, native_w, native_h, steps, seed, tier, bits)
    )
    info = entry["info"]
    meta = {
        "device": device_label,
        "steps": steps,
        "guidance": guidance,
        "seed": seed,
        "width": out_w,
        "height": out_h,
        "nativeWidth": native_w,
        "nativeHeight": native_h,
        "frames": len(frames),
        "segments": segments,
        "segmentOverlaps": overlaps,
        "fps": fps,
        "durationSec": duration,
        "elapsedSec": round(elapsed, 1),
        "loadSec": round(entry["loadSec"], 1),
        "memoryTier": tier,
        "memoryTierLabel": TIER_LABELS.get(tier, tier),
        "quantizationBits": bits,
        "quantizedLayers": entry["quantizedLayers"],
        "scheduler": entry["scheduler"],
        "pipeline": "animatediff",
        "precision": entry["precision"],
        "vramBudgetGb": info.get("vramBudgetGb"),
        "ramAvailGb": info.get("ramAvailGb"),
        "weightsFp16Bytes": info.get("weightsFp16Bytes"),
        "contextTokens": info.get("contextTokens"),
        "contextFileEntries": context_entries,
        "fallbackAttempts": entry.get("tried", []),
    }
    return {
        "files": [
            {
                "path": os.path.abspath(out_path),
                "mime": "video/mp4",
                "kind": "video",
                "width": out_w,
                "height": out_h,
                "durationSec": duration,
                "fps": fps,
            }
        ],
        "meta": meta,
    }


def generate_with_entry(entry, job, torch, device, torch_directml, context_entries=0, context_chars=0):
    """Gera uma imagem/vídeo reutilizando o pipeline já carregado em `entry`."""
    if entry["pipeline"] == "animatediff":
        return generate_video_with_entry(entry, job, torch, device, torch_directml, context_entries)
    from PIL import Image
    from diffusers import StableDiffusionImg2ImgPipeline

    pipe = entry["pipe"]
    task = job.get("task") or "txt2img"
    output_dir = job.get("outputDir")
    if not output_dir:
        raise PlanError("Job sem outputDir.", memory_related=False)
    os.makedirs(output_dir, exist_ok=True)

    bits = entry["bits"]
    tier = entry["tier"]
    pipeline = entry["pipeline"]
    device_label = entry["deviceLabel"]
    use_cpu = tier == "ram" or device.type == "cpu"

    run_pipe = pipe
    if task == "img2img":
        if pipeline == "sdxl":
            raise PlanError("Imagem para imagem (i2i) com SDXL ainda não é suportado — use texto para imagem.", memory_related=False)
        run_pipe = StableDiffusionImg2ImgPipeline.from_pipe(pipe)
        if tier == "gpu_partial" and device.type != "cpu":
            override_execution_device(run_pipe, device)

    steps = max(1, int(job.get("steps") or 16))
    guidance = float(job.get("guidance") if job.get("guidance") is not None else 6.5)
    seed = int(job.get("seed") or 0)
    width = int(job.get("width") or 512)
    height = int(job.get("height") or 512)
    prompt = job.get("prompt") or ""
    negative = job.get("negativePrompt") or None
    generator = torch.Generator(device="cpu").manual_seed(seed)

    try:
        progress(10, "Modelo pronto (%s · %d bits) — iniciando a geração…" % (device_label, bits))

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
            latents = run_pipe(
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
            latents = run_pipe(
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
            image_processor = getattr(pipe, "image_processor", None)
            if image_processor is None:
                from diffusers.image_processor import VaeImageProcessor

                image_processor = VaeImageProcessor()
            images = image_processor.postprocess(image_tensor, output_type="pil")
        result = images[0]

        progress(94, "Salvando o resultado…")
        out_path = os.path.join(output_dir, "result.png")
        result.save(out_path)
        elapsed = time.time() - gen_started
        log("Geração concluída em %.1f s (%dx%d, %d passos, seed %d, plano %s · %d bits)" % (elapsed, width, height, steps, seed, tier, bits))

        info = entry["info"]
        meta = {
            "device": device_label,
            "steps": steps,
            "guidance": guidance,
            "seed": seed,
            "width": width,
            "height": height,
            "elapsedSec": round(elapsed, 1),
            "loadSec": round(entry["loadSec"], 1),
            "memoryTier": tier,
            "memoryTierLabel": TIER_LABELS.get(tier, tier),
            "quantizationBits": bits,
            "quantizedLayers": entry["quantizedLayers"],
            "scheduler": entry["scheduler"],
            "pipeline": pipeline,
            "precision": entry["precision"],
            "vramBudgetGb": info.get("vramBudgetGb"),
            "ramAvailGb": info.get("ramAvailGb"),
            "weightsFp16Bytes": info.get("weightsFp16Bytes"),
            "contextTokens": info.get("contextTokens"),
            "contextFileEntries": context_entries,
            "fallbackAttempts": entry.get("tried", []),
            "reusedLoadedModel": True,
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
        raise
    except Exception as exc:  # noqa: BLE001
        raise PlanError(str(exc)[:400] or exc.__class__.__name__, memory_related=is_memory_error(exc))


# --- Modo 1: job único (uma execução) ----------------------------------------

def run_job_once(job):
    pipeline = (job.get("pipeline") or "sd15").strip()
    output_dir = job.get("outputDir")
    model_dir = job.get("modelDir")
    if not model_dir or not output_dir:
        raise PlanError("Job sem modelDir/outputDir.", memory_related=False)
    os.makedirs(output_dir, exist_ok=True)

    progress(2, "Carregando bibliotecas de inferência…")
    import torch  # noqa: WPS433

    emit({"type": "log", "message": "torch %s · pipeline %s · precisão %s" % (torch.__version__, pipeline, job.get("precision") or "fp16")})
    device, device_name_str, torch_directml = pick_device(torch)
    log("Dispositivo de inferência: %s" % device_name_str)

    vram_bytes = vram_budget_bytes(device)
    _ram_total, ram_avail = get_ram_info()
    context_file = job.get("contextFile")
    context_entries, context_chars = read_context_file(context_file)
    if context_entries:
        log("Contexto em arquivo: %d entrada(s), %d caractere(s) (lido de %s)." % (context_entries, context_chars, os.path.basename(str(context_file))))

    entry, _info = load_with_fallback(job, torch, device, device_name_str, torch_directml, vram_bytes, ram_avail)
    outcome = generate_with_entry(entry, job, torch, device, torch_directml, context_entries, context_chars)
    emit({"type": "result", "files": outcome["files"], "meta": outcome["meta"]})
    return 0


# --- Modo 2: servidor (modelos carregados, vários ao mesmo tempo) ------------

class RuntimeServer:
    def __init__(self):
        self.loaded = {}  # modelId -> rec {entry, key, options, model, loadedAt}
        self.torch = None
        self.device = None
        self.device_label = None
        self.torch_directml = None
        self.vram_bytes = None
        self.ram_avail = None
        self.ram_total = None

    def ensure_inference(self):
        if self.torch is not None:
            return
        progress(2, "Carregando bibliotecas de inferência…")
        import torch  # noqa: WPS433

        self.torch = torch
        self.device, self.device_label, self.torch_directml = pick_device(torch)
        self.vram_bytes = vram_budget_bytes(self.device)
        self.ram_total, self.ram_avail = get_ram_info()
        log("Servidor de runtime: dispositivo %s · orçamento VRAM %s GB · RAM livre %s GB" % (
            self.device_label,
            round(self.vram_bytes / GB, 1) if self.vram_bytes is not None else "?",
            round(self.ram_avail / GB, 1) if self.ram_avail else "?",
        ))

    def view(self, rec):
        entry = rec["entry"]
        return {
            "modelId": rec["modelId"],
            "options": rec["options"],
            "pipeline": entry["pipeline"],
            "precision": entry["precision"],
            "device": entry["deviceLabel"],
            "memoryTier": entry["tier"],
            "memoryTierLabel": TIER_LABELS.get(entry["tier"], entry["tier"]),
            "quantizationBits": entry["bits"],
            "quantizedLayers": entry["quantizedLayers"],
            "scheduler": entry["scheduler"],
            "loadSec": round(entry["loadSec"], 1),
            "planVramBytes": entry["planVramBytes"],
            "planRamBytes": entry["planRamBytes"],
            "weightsFp16Bytes": entry["info"].get("weightsFp16Bytes"),
            "vramBudgetGb": entry["info"].get("vramBudgetGb"),
            "ramTotalGb": entry["info"].get("ramTotalGb"),
            "contextTokens": rec["options"].get("contextTokens"),
            "loadedAt": rec["loadedAt"],
        }

    def drop(self, model_id):
        rec = self.loaded.pop(model_id, None)
        if rec is None:
            return False
        to_free = rec["entry"].pop("pipe", None)
        release_memory(to_free, self.torch_directml)
        return True

    def handle_load(self, cmd, rid):
        model = cmd.get("model") or {}
        options_in = cmd.get("options") or {}
        model_id = str(model.get("modelId") or "")
        if not model_id:
            emit({"type": "reply", "id": rid, "ok": False, "code": "VALIDATION_ERROR", "message": "load sem modelId."})
            return
        quantization = parse_quantization(options_in.get("quantization"))
        try:
            context_tokens = int(options_in.get("contextTokens") or 2048)
        except (TypeError, ValueError):
            context_tokens = 2048
        key = (
            quantization,
            context_tokens,
            str(model.get("pipeline") or "sd15"),
            str(model.get("precision") or "fp16"),
            str(model.get("modelDir") or ""),
        )
        existing = self.loaded.get(model_id)
        if existing is not None and existing["key"] == key:
            emit({"type": "reply", "id": rid, "ok": True, "meta": self.view(existing), "cached": True})
            return
        if existing is not None:
            self.drop(model_id)

        self.ensure_inference()
        config = dict(model)
        config["quantization"] = quantization
        config["contextTokens"] = context_tokens
        job = {
            "task": "txt2img",
            "pipeline": config.get("pipeline") or "sd15",
            "precision": config.get("precision") or "fp16",
            "modelDir": config.get("modelDir"),
            "quantization": quantization,
            "contextTokens": context_tokens,
        }
        budget = cmd.get("budget") or {}
        reserved_vram = int(budget.get("reservedVramBytes") or 0)
        reserved_ram = int(budget.get("reservedRamBytes") or 0)
        try:
            entry, _info = load_with_fallback(
                job,
                self.torch,
                self.device,
                self.device_label,
                self.torch_directml,
                self.vram_bytes,
                self.ram_avail,
                reserved_vram=reserved_vram,
                reserved_ram=reserved_ram,
            )
        except PlanError as exc:
            emit({"type": "reply", "id": rid, "ok": False, "code": exc.code, "message": str(exc)[:700]})
            return
        rec = {
            "modelId": model_id,
            "key": key,
            "options": {"quantization": options_in.get("quantization", "auto"), "contextTokens": context_tokens},
            "entry": entry,
            "loadedAt": int(time.time() * 1000),
        }
        self.loaded[model_id] = rec
        emit({"type": "reply", "id": rid, "ok": True, "meta": self.view(rec), "cached": False})

    def handle_generate(self, cmd, rid):
        model_id = str(cmd.get("modelId") or "")
        rec = self.loaded.get(model_id)
        if rec is None:
            emit({"type": "error", "id": rid, "code": "MODEL_NOT_LOADED", "message": "O modelo \"%s\" não está carregado no runtime." % model_id})
            return
        job = cmd.get("job") or {}
        context_file = job.get("contextFile")
        context_entries, context_chars = read_context_file(context_file)
        if context_entries:
            log("Contexto em arquivo: %d entrada(s), %d caractere(s) (lido de %s)." % (context_entries, context_chars, os.path.basename(str(context_file))))
        try:
            outcome = generate_with_entry(rec["entry"], job, self.torch, self.device, self.torch_directml, context_entries, context_chars)
        except PlanError as exc:
            if exc.memory_related:
                # Memória apertada na geração: descarrega o modelo para liberar e
                # permitir tentar de novo com resolução/quantização menor.
                self.drop(model_id)
                emit({"type": "error", "id": rid, "code": exc.code, "message": (str(exc) + " O modelo foi descarregado.")[:800]})
            else:
                emit({"type": "error", "id": rid, "code": exc.code, "message": str(exc)[:700]})
            return
        rec["entry"]["lastUsedAt"] = int(time.time() * 1000)
        emit({"type": "result", "id": rid, "files": outcome["files"], "meta": outcome["meta"]})

    def handle_command(self, cmd):
        rid = cmd.get("id")
        set_request_id(rid)
        name = cmd.get("cmd")
        try:
            if name == "load":
                self.handle_load(cmd, rid)
            elif name == "generate":
                self.handle_generate(cmd, rid)
            elif name == "unload":
                model_id = str(cmd.get("modelId") or "")
                unloaded = self.drop(model_id)
                emit({"type": "reply", "id": rid, "ok": True, "unloaded": unloaded})
            elif name == "unload_all":
                ids = list(self.loaded.keys())
                for model_id in ids:
                    self.drop(model_id)
                emit({"type": "reply", "id": rid, "ok": True, "unloaded": len(ids)})
            elif name == "ping":
                emit({"type": "reply", "id": rid, "ok": True, "pid": os.getpid()})
            elif name == "shutdown":
                for model_id in list(self.loaded.keys()):
                    self.drop(model_id)
                emit({"type": "reply", "id": rid, "ok": True})
                return False
            else:
                emit({"type": "reply", "id": rid, "ok": False, "code": "UNKNOWN_COMMAND", "message": "Comando desconhecido: %s" % name})
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            emit({"type": "reply", "id": rid, "ok": False, "code": "ENGINE_UNAVAILABLE", "message": str(exc)[:600] or exc.__class__.__name__})
        finally:
            set_request_id(None)
        return True

    def serve(self):
        for raw in sys.stdin:
            line = raw.strip()
            if not line:
                continue
            try:
                cmd = json.loads(line)
            except Exception:  # noqa: BLE001
                emit({"type": "log", "message": "comando JSON inválido recebido no servidor de runtime"})
                continue
            if not isinstance(cmd, dict):
                continue
            if not self.handle_command(cmd):
                break
        for model_id in list(self.loaded.keys()):
            self.drop(model_id)
        return 0


def serve():
    emit({"type": "ready", "pid": os.getpid()})
    return RuntimeServer().serve()


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == "--serve":
        return serve()
    if len(sys.argv) < 2:
        emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": "Uso: estudio_runtime.py <job.json> | --serve"})
        return 2
    with open(sys.argv[1], "r", encoding="utf-8") as handle:
        job = json.load(handle)
    return run_job_once(job)


if __name__ == "__main__":
    try:
        sys.exit(main() or 0)
    except PlanError as exc:
        traceback.print_exc()
        emit({"type": "error", "code": exc.code or ("INSUFFICIENT_MEMORY" if exc.memory_related else "ENGINE_UNAVAILABLE"), "message": str(exc)[:600]})
        sys.exit(1)
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        emit({"type": "error", "code": "ENGINE_UNAVAILABLE", "message": str(exc)[:600] or exc.__class__.__name__})
        sys.exit(1)
