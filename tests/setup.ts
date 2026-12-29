// SETUP DE TESTES — executado antes de tudo via `--import ./tests/setup.ts`.
// Injeta o ambiente de teste: banco em memória (arquivo JSON não é tocado),
// storage em pasta temporária, mock rápido e worker controlado pelos testes.
import os from 'node:os';
import path from 'node:path';

process.env['ENVIRONMENT'] = 'test';
process.env['DATA_FILE'] = ':memory:';
// Pasta única por execução (pid + timestamp): evita herdar arquivos de contexto
// de execuções anteriores quando o Windows reutiliza um PID.
process.env['STORAGE_DIR'] = path.join(os.tmpdir(), 'estudio-local-tests', `${process.pid}-${Date.now()}`);
process.env['ENGINE_MODE'] = 'mock';
// Por padrão os testes usam o caminho de job único (runtime fake por arquivo);
// os testes do pool de modelos carregados ligam RUNTIME_POOL_ENABLED explicitamente.
process.env['RUNTIME_POOL_ENABLED'] = 'false';
process.env['RUNTIME_IDLE_UNLOAD_MS'] = '0';
process.env['MOCK_STEP_MS'] = '5';
process.env['WORKER_ENABLED'] = 'false';
process.env['WORKER_POLL_MS'] = '50';
process.env['WORKER_HEARTBEAT_MS'] = '500';
process.env['WORKER_ORPHAN_MS'] = '60000';
process.env['QUEUE_MAX_ACTIVE_PER_USER'] = '10';
process.env['UPLOAD_MAX_IMAGE_MB'] = '10';
process.env['TZ'] = 'America/Sao_Paulo';
// Isola os testes de configurações locais do API/.env (ex.: Real-ESRGAN apontando
// para um exe real na máquina): o dotenv não sobrescreve variáveis já definidas.
process.env['REALESRGAN_EXE'] = '';
process.env['REALESRGAN_MODELS_DIR'] = '';
process.env['REALESRGAN_MODEL'] = 'realesrgan-x4plus';
process.env['LICENSE_PUBLIC_KEY'] = '';
process.env['LICENSE_ENFORCEMENT'] = 'off';
process.env['SERVE_FRONT'] = 'false';
