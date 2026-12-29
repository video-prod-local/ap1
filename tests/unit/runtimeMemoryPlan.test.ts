import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';

// Testa o planejador de memória do runtime Python (lógica estilo LM Studio:
// GPU inteira → GPU parcial → GPU em blocos → RAM, com 16/8/4/2/1 bits) sem
// carregar torch: importa só a parte stdlib de runtime/estudio_runtime.py.

const HAS_PYTHON = (() => {
  const probe = spawnSync('python', ['--version'], { encoding: 'utf-8', timeout: 8000 });
  return !probe.error && probe.status === 0;
})();

const SCRIPT = path.resolve('runtime');
const GB = 1024 ** 3;

interface PlanOut {
  candidates: Array<[number, string]>;
  rejected: Array<[number, string]>;
  requested: number | 'auto';
  weights: number;
  message: string;
}

function runPlan(payload: Record<string, unknown>): PlanOut {
  const code = `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(SCRIPT)})
os.environ["ESTUDIO_RUNTIME_LIBS"] = ${JSON.stringify(path.join(SCRIPT, 'pylibs'))}
import estudio_runtime as rt
args = json.loads(sys.argv[1])
class DummyDevice:
    type = "dml"
class CpuDevice:
    type = "cpu"
device = DummyDevice() if args["device"] == "dml" else CpuDevice()
# Pesos fp16 do DreamShaper 8 (2.134.195.192 bytes) passados como override (sem criar arquivo).
info = rt.build_plan(dict(args["job"], modelDir="ignorado"), args["vram"], args["ram"], device, "Dummy", weights_override=args.get("weights", 2134195192))
print(json.dumps({
  "candidates": [[c["bits"], c["tier"]] for c in info["candidates"]],
  "rejected": [[c["bits"], c["tier"]] for c in info["rejected"]],
  "requested": info["requestedQuantization"],
  "weights": info["weightsFp16Bytes"],
  "message": rt.insufficient_message(info),
}))
`;
  const result = spawnSync('python', ['-c', code, JSON.stringify(payload)], { encoding: 'utf-8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim()) as PlanOut;
}

// Pesos fp16 ~2,13 GB (como o DreamShaper 8).
const MODEL = { modelDir: '', quantization: 'auto' };
const opts = { skip: HAS_PYTHON ? false : 'python indisponível' };

test('plano de memória: 8 GB de VRAM + RAM folgada começa em GPU inteira 16 bits', opts, () => {
  const out = runPlan({ job: MODEL, vram: 8 * GB, ram: 10 * GB, device: 'dml' });
  assert.equal(out.weights, 2134195192);
  assert.deepEqual(out.candidates[0], [16, 'gpu_full']);
  assert.equal(out.requested, 'auto');
  // Há alternativas menores/na RAM depois do 16 bits, para o caso de OOM.
  assert.ok(out.candidates.some(([bits, tier]: [number, string]) => bits === 8 && tier === 'gpu_full'));
  assert.ok(out.candidates.some(([, tier]: [number, string]) => tier === 'gpu_partial'));
  assert.ok(out.candidates.some(([, tier]: [number, string]) => tier === 'ram'));
  // O streaming em blocos (gpu_blocks) é experimental e fica fora do automático.
  assert.equal(out.candidates.some(([, tier]: [number, string]) => tier === 'gpu_blocks'), false);
  // Ordem: GPU inteira → GPU parcial → RAM.
  const order = out.candidates.map(([, tier]: [number, string]) => tier);
  assert.ok(order.indexOf('gpu_full') < order.indexOf('gpu_partial'));
  assert.ok(order.indexOf('gpu_partial') < order.indexOf('ram'));
});

test('plano de memória: GPU apertada (3 GB) prefere 8 bits na GPU (quase sem perda) a RAM 16 bits', opts, () => {
  const out = runPlan({ job: MODEL, vram: 3 * GB, ram: 10 * GB, device: 'dml' });
  assert.equal(out.rejected.some(([bits, tier]: [number, string]) => bits === 16 && tier === 'gpu_full'), true);
  assert.deepEqual(out.candidates[0], [8, 'gpu_full']);
  assert.ok(out.candidates.some(([bits, tier]: [number, string]) => bits === 16 && tier === 'ram'));
});

test('plano de memória: GPU de 2,2 GB → 8 bits em GPU parcial (VAE na CPU) antes de cair para RAM', opts, () => {
  const out = runPlan({ job: MODEL, vram: 2.2 * GB, ram: 10 * GB, device: 'dml' });
  assert.deepEqual(out.candidates[0], [8, 'gpu_partial']);
  assert.equal(out.rejected.some(([bits, tier]: [number, string]) => (bits === 8 && tier === 'gpu_full') || (bits === 16 && tier === 'gpu_partial')), true);
  assert.ok(out.candidates.some(([bits, tier]: [number, string]) => bits === 16 && tier === 'ram'));
});

test('plano de memória: sem espaço na VRAM (1,95 GB) e com RAM sobrando → usa RAM em 16 bits', opts, () => {
  const out = runPlan({ job: MODEL, vram: 1.95 * GB, ram: 10 * GB, device: 'dml' });
  assert.deepEqual(out.candidates[0], [16, 'ram']);
  // Ainda oferece 4 bits na GPU como alternativa mais rápida (menor qualidade).
  assert.ok(out.candidates.some(([bits, tier]: [number, string]) => bits === 4 && tier === 'gpu_full'));
});

test('plano de memória: VRAM apertada (1,6 GB) e RAM curta (4 GB) → reduz bits na GPU para caber', opts, () => {
  const out = runPlan({ job: MODEL, vram: 1.6 * GB, ram: 4 * GB, device: 'dml' });
  const first = out.candidates[0];
  assert.ok(first, 'deve haver pelo menos um plano possível');
  assert.equal(first[0] < 16, true);
  assert.equal(first[1] !== 'ram', true);
});

test('plano de memória: quantização fixa (2 bits, 1 bit, 4 bits) é respeitada', opts, () => {
  for (const bits of [2, 1, 4]) {
    const out = runPlan({ job: { ...MODEL, quantization: String(bits) }, vram: 8 * GB, ram: 10 * GB, device: 'dml' });
    assert.equal(out.requested, bits);
    assert.ok(out.candidates.length > 0);
    assert.ok(out.candidates.every(([b]: [number, string]) => b === bits));
  }
});

test('plano de memória: sem VRAM e sem RAM para nenhum plano → lista vazia + mensagem acionável', opts, () => {
  const out = runPlan({ job: { ...MODEL, quantization: '16' }, vram: 0.2 * GB, ram: 0.2 * GB, device: 'dml' });
  assert.equal(out.candidates.length, 0);
  assert.ok(String(out.message).includes('Não foi possível carregar o modelo'));
  assert.ok(String(out.message).includes('quantização'));
});

test('plano de memória: dispositivo CPU usa só o tier RAM', opts, () => {
  const out = runPlan({ job: MODEL, vram: null, ram: 10 * GB, device: 'cpu' });
  assert.ok(out.candidates.length > 0);
  assert.ok(out.candidates.every(([, tier]: [number, string]) => tier === 'ram'));
});

test('vídeo: durações de 2 a 10 s viram trechos de 16 quadros com sobreposição que preserva o total pedido', opts, () => {
  const code = `
import json, os, sys
os.environ["ESTUDIO_RUNTIME_LIBS"] = ${JSON.stringify(path.join(SCRIPT, 'pylibs'))}
sys.path.insert(0, ${JSON.stringify(SCRIPT)})
import estudio_runtime as rt
out = {}
for total in (16, 17, 24, 32, 40, 64, 80):
    plan = rt.video_segment_plan(total)
    merged = plan["segments"] * 16 - sum(plan["overlaps"])
    out[str(total)] = {"segments": plan["segments"], "overlaps": plan["overlaps"], "merged": merged}
print(json.dumps(out))
`;
  const result = spawnSync('python', ['-c', code], { encoding: 'utf-8', timeout: 20000 });
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout.trim()) as Record<string, { segments: number; overlaps: number[]; merged: number }>;
  assert.equal(data['16']?.segments, 1);
  assert.deepEqual(data['16']?.overlaps, []);
  assert.equal(data['24']?.segments, 2);
  assert.deepEqual(data['24']?.overlaps, [8]);
  assert.equal(data['32']?.segments, 2);
  assert.deepEqual(data['32']?.overlaps, [0]);
  assert.equal(data['40']?.segments, 3);
  assert.deepEqual(data['40']?.overlaps, [4, 4]);
  assert.equal(data['80']?.segments, 5);
  assert.deepEqual(data['80']?.overlaps, [0, 0, 0, 0]);
  for (const key of Object.keys(data)) {
    assert.equal(data[key]?.merged, Number(key), `total de quadros preservado para ${key}`);
  }
  // 10 s a 8 fps = 80 quadros; 5 s = 40; 4 s = 32; 2 s = 16
  assert.equal(rtSafePlan(80), 80);
});

function rtSafePlan(total: number): number {
  // checagem redundante em JS da mesma aritmética (16*n - soma das sobreposições)
  const segments = Math.ceil(total / 16);
  if (segments <= 1) return total;
  const overlapTotal = segments * 16 - total;
  const base = Math.floor(overlapTotal / (segments - 1));
  const extra = overlapTotal % (segments - 1);
  const overlaps = Array.from({ length: segments - 1 }, (_, i) => Math.max(0, Math.min(15, base + (i < extra ? 1 : 0))));
  return segments * 16 - overlaps.reduce((sum, value) => sum + value, 0);
}

test('plano de memória: orçamento de VRAM respeita RUNTIME_VRAM_TARGET_PERCENT (padrão 80%)', opts, () => {
  const code = `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(SCRIPT)})
import estudio_runtime as rt
class DummyDevice:
    type = "dml"
os.environ["ESTUDIO_GPU_VRAM_GB"] = "8"
os.environ.pop("ESTUDIO_VRAM_TARGET_PERCENT", None)
default_budget = rt.vram_budget_bytes(DummyDevice())
os.environ["ESTUDIO_VRAM_TARGET_PERCENT"] = "100"
full_budget = rt.vram_budget_bytes(DummyDevice())
os.environ["ESTUDIO_VRAM_TARGET_PERCENT"] = "70"
low_budget = rt.vram_budget_bytes(DummyDevice())
os.environ["ESTUDIO_VRAM_TARGET_PERCENT"] = "5"
clamped_budget = rt.vram_budget_bytes(DummyDevice())
print(json.dumps([default_budget, full_budget, low_budget, clamped_budget]))
`;
  const result = spawnSync('python', ['-c', code], { encoding: 'utf-8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  const [defaultBudget, fullBudget, lowBudget, clampedBudget] = JSON.parse(result.stdout.trim()) as number[];
  assert.equal(defaultBudget, Math.floor(8 * 0.8 * GB));
  assert.equal(fullBudget, 8 * GB);
  assert.equal(lowBudget, Math.floor(8 * 0.7 * GB));
  assert.equal(clampedBudget, Math.floor(8 * 0.3 * GB)); // mínimo 30%
});

test('plano de memória: modelo grande (SDXL ~6,94 GB) entra em 8 bits na GPU dentro de 80% de 8 GB', opts, () => {
  const SDXL_WEIGHTS = 6944000000;
  const out = runPlan({ job: MODEL, vram: Math.floor(8 * 0.8 * GB), ram: 10 * GB, device: 'dml', weights: SDXL_WEIGHTS });
  // 16 bits não cabe em 6,4 GB (8,2 GB necessários); 8 bits cabe (~4,8 GB) e é a primeira opção
  assert.deepEqual(out.candidates[0], [8, 'gpu_full']);
  assert.equal(out.rejected.some(([bits, tier]: [number, string]) => bits === 16 && tier === 'gpu_full'), true);
  assert.ok(out.candidates.some(([bits, tier]: [number, string]) => bits === 8 && tier === 'gpu_full'));
  assert.ok(out.candidates.some(([bits, tier]: [number, string]) => bits === 4 && tier === 'gpu_full'));
  // Com orçamento de 100% (8 GB) o 16 bits (~7,72 GiB de plano) caberia; é o alvo de
  // 80% (6,4 GB) que força o modelo grande a entrar quantizado em 8 bits.
  const full = runPlan({ job: MODEL, vram: 8 * GB, ram: 10 * GB, device: 'dml', weights: SDXL_WEIGHTS });
  assert.deepEqual(full.candidates[0], [16, 'gpu_full']);
  // E em 6,4 GB (80% de 8 GB) o 16 bits é explicitamente rejeitado
  assert.equal(out.rejected.some(([bits, tier]: [number, string]) => bits === 16 && tier === 'gpu_full'), true);

  // SDXL quantizado carrega componente por componente: com RAM apertada (8 GB disponíveis →
  // orçamento 6,8 GiB) o 8 bits ainda cabe (pico ~5,5 GiB), enquanto o 16 bits não cabe.
  const tightRam = runPlan({ job: { modelDir: '', quantization: 'auto', pipeline: 'sdxl' }, vram: Math.floor(8 * 0.8 * GB), ram: 8 * GB, device: 'dml', weights: SDXL_WEIGHTS });
  assert.deepEqual(tightRam.candidates[0], [8, 'gpu_full']);
  // Mesmo modelo sem o pipeline sdxl (carregaria o pipeline inteiro em fp16) seria rejeitado por RAM
  const genericTight = runPlan({ job: { modelDir: '', quantization: 'auto', pipeline: 'sd15' }, vram: Math.floor(8 * 0.8 * GB), ram: 8 * GB, device: 'dml', weights: SDXL_WEIGHTS });
  assert.equal(genericTight.candidates.some(([bits, tier]: [number, string]) => bits === 8 && tier === 'gpu_full'), false);
});
