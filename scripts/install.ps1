# Instalador do Estúdio Local (Windows) — prepara API + FRONT + runtime local.
#
# Uso (na pasta API/):
#   powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -PythonExe "D:\Krita_AI_Server\python\python.exe"
#   (opcional: -SkipRuntime para não rodar o setup_runtime.ps1; -SkipBuild para não compilar)
#
# O que ele faz:
#   1) confere Node.js 20+ e npm;
#   2) instala dependências e compila a API (dist/) e o FRONT (FRONT/dist);
#   3) prepara as bibliotecas do runtime (runtime/pylibs) via setup_runtime.ps1;
#   4) cria API/.env a partir do .env.example se ainda não existir
#      (ENGINE_MODE=local, SERVE_FRONT=true, RUNTIME_PYTHON apontando para o Python);
#   5) cria "Iniciar Estudio Local.bat" na raiz do projeto (sobe a API que também
#      serve o FRONT em http://localhost:3333 e abre o navegador).
#
# Depois: abra o .bat, vá em Motor → Explorador de modelos e instale os modelos
# (imagem, vídeo, Piper/Kokoro, Qwen, SmolVLM, Whisper) pelo próprio app.

param(
  [string]$PythonExe = "python",
  [switch]$SkipRuntime,
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$apiRoot = Split-Path -Parent $PSScriptRoot
$root = Split-Path -Parent $apiRoot
$frontRoot = Join-Path $root "FRONT"

function Invoke-Step([string]$label, [scriptblock]$block) {
  Write-Host "`n[install] $label" -ForegroundColor Cyan
  & $block
  if ($LASTEXITCODE -ne 0 -and $null -ne $LASTEXITCODE) { throw "Falhou: $label (código $LASTEXITCODE)" }
}

# --- 1) Node/npm -------------------------------------------------------------
Write-Host "[install] Verificando Node.js e npm..."
$nodeVersion = (& node -v)
if ($LASTEXITCODE -ne 0) { throw "Node.js não encontrado no PATH. Instale Node.js 20+ (https://nodejs.org)." }
$nodeMajor = [int](($nodeVersion -replace '^v', '').Split('.')[0])
if ($nodeMajor -lt 20) { throw "Node.js 20+ é necessário (encontrado $nodeVersion)." }
& npm -v | Out-Null
if ($LASTEXITCODE -ne 0) { throw "npm não encontrado no PATH." }
Write-Host "[install] Node $nodeVersion · Python: $PythonExe"

# --- 2) API ------------------------------------------------------------------
Push-Location $apiRoot
try {
  Invoke-Step "Instalando dependências da API..." { & npm install }
  if (-not $SkipBuild) {
    Invoke-Step "Compilando a API (npm run build)..." { & npm run build }
  } else {
    Write-Host "[install] -SkipBuild: compilação da API pulada."
  }
} finally {
  Pop-Location
}

# --- 3) FRONT ----------------------------------------------------------------
if (Test-Path (Join-Path $frontRoot "package.json")) {
  Push-Location $frontRoot
  try {
    Invoke-Step "Instalando dependências do FRONT..." { & npm install }
    if (-not $SkipBuild) {
      Invoke-Step "Compilando o FRONT (npm run build)..." { & npm run build }
    } else {
      Write-Host "[install] -SkipBuild: compilação do FRONT pulada."
    }
  } finally {
    Pop-Location
  }
} else {
  Write-Warning "[install] Pasta FRONT não encontrada em $frontRoot — a API será instalada sem o FRONT embutido."
}

# --- 4) Runtime local (bibliotecas isoladas em runtime/pylibs) ----------------
if (-not $SkipRuntime) {
  $setup = Join-Path $PSScriptRoot "setup_runtime.ps1"
  if (Test-Path $setup) {
    Write-Host "`n[install] Preparando o runtime local (diffusers/transformers/piper/kokoro) — pode levar alguns minutos..." -ForegroundColor Cyan
    & $setup -PythonExe $PythonExe
    if ($LASTEXITCODE -ne 0) { Write-Warning "[install] setup_runtime.ps1 terminou com código $LASTEXITCODE — a geração real pode não funcionar até resolver (veja a saída acima)." }
  } else {
    Write-Warning "[install] setup_runtime.ps1 não encontrado — runtime não preparado."
  }
} else {
  Write-Host "[install] -SkipRuntime: setup_runtime.ps1 pulado."
}

# --- 5) API/.env -------------------------------------------------------------
$envFile = Join-Path $apiRoot ".env"
$envExample = Join-Path $apiRoot ".env.example"
if (-not (Test-Path $envFile)) {
  if (-not (Test-Path $envExample)) { throw ".env.example não encontrado em $apiRoot." }
  $content = Get-Content -Raw -Encoding UTF8 $envExample
  $content = [regex]::Replace($content, '(?m)^ENGINE_MODE=.*$', 'ENGINE_MODE=local')
  $content = [regex]::Replace($content, '(?m)^RUNTIME_PYTHON=.*$', ("RUNTIME_PYTHON=" + $PythonExe))
  $content = [regex]::Replace($content, '(?m)^SERVE_FRONT=.*$', 'SERVE_FRONT=true')
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($envFile, $content, $utf8NoBom)
  Write-Host "[install] API/.env criado (ENGINE_MODE=local, SERVE_FRONT=true, RUNTIME_PYTHON=$PythonExe)." -ForegroundColor Green
} else {
  Write-Host "[install] API/.env já existe — mantido. Confira ENGINE_MODE=local, SERVE_FRONT=true e RUNTIME_PYTHON se quiser o app em um só endereço (http://localhost:3333)." -ForegroundColor Yellow
}

# --- 6) Atalho .bat na raiz ----------------------------------------------------
$batPath = Join-Path $root "Iniciar Estudio Local.bat"
$bat = @"
@echo off
setlocal
cd /d "%~dp0API"
if not exist "dist\server.js" (
  echo Compilando a API...
  call npm run build
  if errorlevel 1 ( pause & exit /b 1 )
)
start "" "http://localhost:3333"
node "dist\server.js"
pause
"@
[System.IO.File]::WriteAllText($batPath, $bat, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "[install] Atalho criado: $batPath" -ForegroundColor Green

Write-Host "`n[install] Concluído!" -ForegroundColor Green
Write-Host "  1. Abra 'Iniciar Estudio Local.bat' (sobe a API em http://localhost:3333 e serve o FRONT)."
Write-Host "  2. Em Motor → Explorador de modelos, instale os modelos que quiser (o download é feito pelo próprio app)."
Write-Host "  3. Configure o LLM/QA local em API/.env (LLM_MODE=local, QA_MODE=local) e reinicie o .bat se quiser roteiro/QA reais."
Write-Host "  4. Licença: Configurações → Licença (opcional; veja docs/INSTALACAO.md)."
