# -*- coding: utf-8 -*-
"""
Quantização de pesos do runtime local (weight-only, simétrica por grupo).

Inspirada na lógica do LM Studio de reduzir bits para caber na memória:
  16 bits -> pesos originais fp16 (sem transformação aqui)
  8 / 4 / 2 / 1 bits -> pesos empacotados em uint8 + escala fp16 por grupo,
                        desquantizados na hora do forward (sem kernels nativos).

Usa apenas operações básicas de tensores (divisão/arredondamento/empilhamento)
para funcionar também no DirectML. 1-bit é experimental (só o sinal do peso +
escala por grupo), com qualidade visivelmente menor; 8 e 4 bits preservam bem.
"""
import math
import torch
import torch.nn as nn
import torch.nn.functional as F

GROUP_SIZE_DEFAULT = 64


def _pack_codes(codes: torch.Tensor, bits: int) -> torch.Tensor:
    """codes: uint8 [..., n] com valores 0..(2^bits-1) -> uint8 [..., ceil(n*bits/8)]."""
    if bits == 8:
        return codes.contiguous()
    per = 8 // bits
    n = codes.shape[-1]
    pad = (per - (n % per)) % per
    if pad:
        codes = F.pad(codes, (0, pad), value=0)
    groups = codes.shape[-1] // per
    view = codes.reshape(*codes.shape[:-1], groups, per).to(torch.int32)
    packed = torch.zeros(*codes.shape[:-1], groups, dtype=torch.int32)
    for i in range(per):
        packed = packed + (view[..., i] << (i * bits))
    return packed.to(torch.uint8).contiguous()


def _unpack_codes(packed: torch.Tensor, bits: int, n: int) -> torch.Tensor:
    """uint8 empacotado -> float32 [..., n] com os códigos originais."""
    if bits == 8:
        return packed.to(torch.float32)[..., :n]
    per = 8 // bits
    p = packed.to(torch.float32)
    digits = []
    for i in range(per):
        d = torch.remainder(torch.floor(p / float(2 ** (i * bits))), float(2 ** bits))
        digits.append(d)
    out = torch.stack(digits, dim=-1).reshape(*packed.shape[:-1], -1)
    return out[..., :n]


def quantize_tensor(weight: torch.Tensor, bits: int, group_size: int = GROUP_SIZE_DEFAULT):
    """Quantiza uma matriz [out, n] (pesos de Linear ou Conv2d achatado).

    Retorna (packed_uint8, scales_fp16, groups, n_original).
    """
    if bits not in (1, 2, 4, 8):
        raise ValueError("bits deve ser 1, 2, 4 ou 8")
    w32 = weight.detach().to(torch.float32).reshape(weight.shape[0], -1)
    out_f, n = w32.shape
    pad = (group_size - (n % group_size)) % group_size
    if pad:
        w32 = F.pad(w32, (0, pad), value=0.0)
    groups = w32.shape[1] // group_size
    wg = w32.view(out_f, groups, group_size)

    if bits == 1:
        scales = wg.abs().mean(dim=-1, keepdim=True).clamp_min(1e-8)
        codes = (wg >= 0).to(torch.uint8)
    else:
        qmax = (1 << (bits - 1)) - 1
        scales = (wg.abs().amax(dim=-1, keepdim=True) / float(qmax)).clamp_min(1e-8)
        q = torch.round(wg / scales).clamp(-qmax, qmax)
        codes = (q + qmax).to(torch.uint8)

    packed = _pack_codes(codes.reshape(out_f, groups * group_size), bits)
    return packed.contiguous(), scales.squeeze(-1).to(torch.float16).contiguous(), groups, n


def dequantize_tensor(
    packed: torch.Tensor,
    scales: torch.Tensor,
    bits: int,
    groups: int,
    n: int,
    group_size: int,
    out_f: int,
    out_dtype: torch.dtype,
    device,
) -> torch.Tensor:
    packed_dev = packed.to(device)
    codes = _unpack_codes(packed_dev, bits, groups * group_size).reshape(out_f, groups, group_size)
    sc = scales.to(device=device, dtype=torch.float32).unsqueeze(-1)
    if bits == 1:
        w = (codes * 2.0 - 1.0) * sc
    else:
        qmax = float((1 << (bits - 1)) - 1)
        w = (codes - qmax) * sc
    w = w.reshape(out_f, groups * group_size)[:, :n]
    return w.to(out_dtype)


class QuantLinear(nn.Module):
    def __init__(self, linear: nn.Linear, bits: int, group_size: int = GROUP_SIZE_DEFAULT):
        super().__init__()
        self.in_features = linear.in_features
        self.out_features = linear.out_features
        self.bits = bits
        self.group_size = group_size
        packed, scales, groups, n = quantize_tensor(linear.weight.data, bits, group_size)
        self.register_buffer('qweight', packed)
        self.register_buffer('scales', scales)
        self.groups = groups
        self.n = n
        self.has_bias = linear.bias is not None
        if linear.bias is not None:
            self.register_buffer('qbias', linear.bias.detach().to(torch.float16).clone())
        else:
            self.register_buffer('qbias', None)

    def forward(self, input: torch.Tensor) -> torch.Tensor:
        # Aceita chamada posicional (`layer(x)`) e por palavra-chave (`layer(input=x)`),
        # como o nn.Linear original — o pipeline do AnimateDiff chama `input=`.
        x = input
        w = dequantize_tensor(
            self.qweight, self.scales, self.bits, self.groups, self.n, self.group_size, self.out_features, x.dtype, x.device
        )
        bias = self.qbias.to(device=x.device, dtype=x.dtype) if self.qbias is not None else None
        return F.linear(x, w, bias)

    def extra_repr(self) -> str:
        return "in=%d, out=%d, bits=%d, group=%d" % (self.in_features, self.out_features, self.bits, self.group_size)


class QuantConv2d(nn.Module):
    def __init__(self, conv: nn.Conv2d, bits: int, group_size: int = GROUP_SIZE_DEFAULT):
        super().__init__()
        self.in_channels = conv.in_channels
        self.out_channels = conv.out_channels
        self.kernel_size = conv.kernel_size
        self.stride = conv.stride
        self.padding = conv.padding
        self.dilation = conv.dilation
        self.groups_conv = conv.groups
        self.padding_mode = conv.padding_mode
        self.bits = bits
        self.group_size = group_size
        w = conv.weight.data
        self.out_f = w.shape[0]
        self.spatial = (w.shape[1] // conv.groups) * w.shape[2] * w.shape[3]
        if conv.groups != 1:
            raise ValueError("QuantConv2d suporta apenas groups=1")
        packed, scales, groups, n = quantize_tensor(w, bits, group_size)
        self.register_buffer('qweight', packed)
        self.register_buffer('scales', scales)
        self.groups = groups
        self.n = n
        self.weight_shape = tuple(w.shape)
        if conv.bias is not None:
            self.register_buffer('qbias', conv.bias.detach().to(torch.float16).clone())
        else:
            self.register_buffer('qbias', None)

    def forward(self, input: torch.Tensor) -> torch.Tensor:
        x = input
        w = dequantize_tensor(
            self.qweight, self.scales, self.bits, self.groups, self.n, self.group_size, self.out_f, x.dtype, x.device
        ).reshape(self.weight_shape)
        bias = self.qbias.to(device=x.device, dtype=x.dtype) if self.qbias is not None else None
        # UNet/diffusers usam padding_mode='zeros'; mantemos o caminho simples.
        return F.conv2d(x, w, bias, self.stride, self.padding, self.dilation, 1)

    def extra_repr(self) -> str:
        return "in=%d, out=%d, kernel=%s, bits=%d" % (self.in_channels, self.out_channels, self.kernel_size, self.bits)


def quantize_model(module: nn.Module, bits: int, group_size: int = GROUP_SIZE_DEFAULT, min_numel: int = 4096, prefix: str = "") -> int:
    """Substitui Linear/Conv2d (groups=1, grandes) por versões quantizadas recursivamente.

    Retorna a quantidade de camadas substituídas. Ignora camadas pequenas (normas,
    projeções minúsculas) para não perder qualidade à toa.
    """
    replaced = 0
    for name, child in list(module.named_children()):
        full = (prefix + "." + name).lstrip(".")
        if isinstance(child, nn.Linear) and child.weight.numel() >= min_numel:
            setattr(module, name, QuantLinear(child, bits, group_size))
            replaced += 1
        elif isinstance(child, nn.Conv2d) and child.groups == 1 and child.weight.numel() >= min_numel:
            setattr(module, name, QuantConv2d(child, bits, group_size))
            replaced += 1
        else:
            replaced += quantize_model(child, bits, group_size, min_numel, full)
    return replaced


def estimate_quantized_bytes(model_fp16_bytes: int, bits: int) -> int:
    """Tamanho aproximado dos pesos depois de quantizar.

    Só UNet+text encoder (~93%) são quantizados, com escala fp16 por grupo de 64
    (~0,25 bit/peso); o VAE (~7%) fica em fp16 sem quantizar.
    """
    if bits >= 16:
        return model_fp16_bytes
    quant = int(model_fp16_bytes * 0.93)
    packed = int(quant * (bits / 16.0)) + int(quant * (0.25 / 16.0))
    vae = model_fp16_bytes - quant
    return packed + vae + 512 * 1024
