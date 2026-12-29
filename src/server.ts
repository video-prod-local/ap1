import './config/timezone.ts'; // DEVE ser o 1º import: fixa o fuso do processo
import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { env } from './config/env.ts';
import { createApp } from './app.ts';
import { APP_VERSION } from './constants/localUser.ts';
import { reloadCatalog, getCatalogIssues, getModels } from './catalog/loader.ts';
import { db } from './providers/jsonDb.ts';
import { storageRoot } from './helpers/paths.ts';
import { getFfmpegInfo } from './helpers/ffmpeg.ts';
import { runtimePool } from './providers/engine/runtimePool.ts';
import { startWorker, stopWorker } from './modules/jobs/worker.ts';

const app = createApp();
const server = http.createServer(app);

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`\n[Server] ❌ Porta ${env.PORT} já está em uso.`);
    console.error('[Server] Encerre o processo antigo (ou use outra PORT no .env) e suba de novo.\n');
  } else {
    console.error('[Server] Erro no servidor HTTP:', error);
  }
  process.exit(1);
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Server] ${signal} recebido — encerrando (porta ${env.PORT})…`);
  stopWorker();
  // Libera os modelos carregados (processos Python filhos) antes de sair.
  runtimePool.shutdownSync();
  server.close(() => {
    void db.flush().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  console.error('[Process] unhandledRejection:', reason);
});
process.on('uncaughtException', (error) => {
  console.error('[Process] uncaughtException:', error);
  process.exit(1);
});

function boot(): void {
  // 1) Persistência local (arquivo JSON) + pastas de storage
  db.load();
  mkdirSync(storageRoot(), { recursive: true });

  // 2) Catálogo de modelos (YAML) — arquivo inválido vira aviso, não derruba o boot
  reloadCatalog();
  const models = getModels();
  const issues = getCatalogIssues();
  console.log(`[Catalog] ${models.length} modelo(s) carregado(s) de ${env.CATALOG_DIR}/models.`);
  for (const issue of issues) console.warn(`[Catalog] ⚠️ ${issue.file}: ${issue.message}`);

  // 3) Diagnóstico do ambiente
  const ffmpeg = getFfmpegInfo(true);
  console.log(
    ffmpeg.available
      ? `[FFmpeg] ok — ${ffmpeg.version ?? 'versão desconhecida'} (drawtext: ${ffmpeg.drawtext ? 'sim' : 'não'})`
      : `[FFmpeg] ⚠️ não encontrado em "${env.FFMPEG_PATH}" — takes de vídeo (mesmo mock) vão falhar com FFMPEG_UNAVAILABLE.`,
  );
  console.log(`[Engine] modo=${env.ENGINE_MODE} | banco=${env.DATA_FILE} | storage=${env.STORAGE_DIR}`);

  // 4) HTTP
  server.listen(env.PORT, () => {
    console.log(`🚀 Estúdio Local API v${APP_VERSION} rodando em http://localhost:${env.PORT} (pid ${process.pid})`);
  });

  // 5) Worker embutido
  if (env.WORKER_ENABLED) startWorker();
  else console.log('[Worker] desligado (WORKER_ENABLED=false).');
}

try {
  boot();
} catch (error) {
  console.error('[Server] ❌ Falha ao inicializar:', error);
  process.exit(1);
}

export default app;
