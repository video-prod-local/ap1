# Prepara as bibliotecas do runtime local (API/runtime/pylibs) SEM tocar no
# Python global e SEM instalar ComfyUI.
#
# Requisitos:
#   - Um interpretador Python 3.10/3.11 com torch (+ torch-directml no Windows/AMD).
#     Informe o interpretador com -PythonExe (ou ajuste RUNTIME_PYTHON no API/.env).
#   - Este script instala APENAS diffusers/transformers/huggingface_hub/tokenizers/
#     accelerate/safetensors (imagem, vídeo, LLM e visão), piper-tts/pathvalidate
#     e kokoro-onnx/espeakng-loader/phonemizer (áudio/TTS) numa pasta isolada
#     (API/runtime/pylibs). O torch e o onnxruntime são os do interpretador
#     informado — removemos qualquer torch baixado por engano.
#   - Piper: o wheel piper-tts 1.9.3 já traz o espeak-ng embutido; onnxruntime
#     precisa estar instalado no RUNTIME_PYTHON (o Python do DirectML já tem).
#
# Uso (na pasta API/):
#   powershell -ExecutionPolicy Bypass -File scripts\setup_runtime.ps1 -PythonExe "D:\Krita_AI_Server\python\python.exe"

param(
  [string]$PythonExe = "python",
  [string]$Target = ""
)

$ErrorActionPreference = "Stop"
$apiRoot = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($Target)) { $Target = Join-Path $apiRoot "runtime\pylibs" }

Write-Host "[runtime] Python: $PythonExe"
& $PythonExe --version
& $PythonExe -c "import torch; print('torch', torch.__version__)"
& $PythonExe -c "import torch_directml; print('DirectML:', torch_directml.device_name(0))" 2>$null
if ($LASTEXITCODE -ne 0) {
  Write-Warning "torch_directml não encontrado nesse Python — o runtime vai rodar em CPU (ou instale torch-directml)."
}

if (Test-Path $Target) {
  Write-Host "[runtime] Removendo pasta antiga: $Target"
  Remove-Item -Recurse -Force $Target
}
New-Item -ItemType Directory -Force -Path $Target | Out-Null

Write-Host "[runtime] Instalando diffusers 0.31.0 + transformers 4.46.3 (compatíveis com torch 2.4 / DirectML) em $Target ..."
& $PythonExe -m pip install --target $Target `
  "diffusers==0.31.0" "transformers==4.46.3" "huggingface_hub==0.26.2" "tokenizers==0.20.3" "accelerate==1.1.1" "safetensors==0.4.5"
if ($LASTEXITCODE -ne 0) { throw "pip falhou ao instalar as bibliotecas do runtime." }

Write-Host "[runtime] Instalando piper-tts 1.9.3 + pathvalidate (narração/áudio em CPU) em $Target ..."
& $PythonExe -m pip install --target $Target --no-deps "piper-tts==1.9.3" "pathvalidate>=3,<4"
if ($LASTEXITCODE -ne 0) { throw "pip falhou ao instalar as bibliotecas de áudio (piper-tts)." }

Write-Host "[runtime] Instalando kokoro-onnx 0.7.0 + espeakng-loader + phonemizer (vozes Kokoro em CPU) em $Target ..."
& $PythonExe -m pip install --target $Target --no-deps "kokoro-onnx==0.7.0" "espeakng-loader==0.2.4" "phonemizer==3.6.0"
if ($LASTEXITCODE -ne 0) { Write-Warning "kokoro-onnx/espeakng-loader/phonemizer não instalaram — a narradora Kokoro pode não funcionar (o Piper continua funcionando)." }

# O pip pode baixar um torch novo como dependência — removemos para usar o torch
# (com DirectML) do interpretador configurado em RUNTIME_PYTHON.
$removeDirs = @("torch", "torchgen", "functorch", "bin", "_distutils_hack")
$removeGlobs = @("torch-*.dist-info", "sympy*", "mpmath*", "networkx*", "isympy.py", "distutils-precedence.pth")
foreach ($name in $removeDirs) {
  $path = Join-Path $Target $name
  if (Test-Path $path) { Write-Host "[runtime] Removendo $name do target (usaremos o torch do interpretador)"; Remove-Item -Recurse -Force $path }
}
foreach ($pattern in $removeGlobs) {
  Get-ChildItem -Path $Target -Filter $pattern -ErrorAction SilentlyContinue | ForEach-Object {
    Write-Host "[runtime] Removendo $($_.Name) do target"
    Remove-Item -Recurse -Force $_.FullName
  }
}

Write-Host "[runtime] Validando importação..."
$env:PYTHONPATH = $Target
& $PythonExe -c "import torch, diffusers, transformers; print('ok torch', torch.__version__, 'diffusers', diffusers.__version__, 'transformers', transformers.__version__)"
if ($LASTEXITCODE -ne 0) { throw "Falha ao importar as bibliotecas do runtime." }
& $PythonExe -c "import piper_tts, onnxruntime; print('ok audio piper-tts', piper_tts.__version__, 'onnxruntime', onnxruntime.__version__)" 2>$null
if ($LASTEXITCODE -ne 0) { Write-Warning "piper_tts/onnxruntime não importaram — a narração (áudio) pode não funcionar. Instale onnxruntime no interpretador ($PythonExe -m pip install onnxruntime)." }
& $PythonExe -c "import kokoro_onnx, espeakng_loader, phonemizer; print('ok audio kokoro-onnx + espeakng-loader + phonemizer')" 2>$null
if ($LASTEXITCODE -ne 0) { Write-Warning "kokoro_onnx/espeakng_loader/phonemizer não importaram — a narradora Kokoro pode não funcionar." }
Write-Host "[runtime] Pronto. Ajuste RUNTIME_PYTHON no API/.env para '$PythonExe' e use ENGINE_MODE=local."
