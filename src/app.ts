import { existsSync } from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { Request, Response } from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { env } from './config/env.ts';
import { isAllowedOrigin } from './config/cors.ts';
import defaultRouter from './defaultRouter.ts';
import FileRouter from './modules/assets/fileRouter.ts';
import { errorMiddleware } from './middleware/error.middleware.ts';
import { APP_VERSION } from './constants/localUser.ts';

// ============================================================================
// createApp — monta o app Express (usado pelo server.ts e pelos testes).
// ============================================================================

export function createApp(): express.Express {
  const app = express();

  // App local único: sem proxies reversos, não confia em X-Forwarded-For.
  app.set('trust proxy', false);

  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: false,
    }),
  );
  app.use(compression());
  app.use(
    cors({
      origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
      exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'],
    }),
  );
  app.use(express.json({ limit: '1mb' }));

  // Arquivos do storage (takes/uploads) — fora do rate limit da API.
  app.use('/files', FileRouter);

  // Health público (sem rate limit para não atrapalhar diagnóstico local).
  app.get('/api/v1/health', (_req: Request, res: Response) => {
    res.status(200).json({ success: true, data: { status: 'ok', version: APP_VERSION }, systemStatus: 'ok' });
  });

  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 6000,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { success: false, code: 'RATE_LIMITED', message: 'Muitas requisições. Aguarde alguns segundos.' },
  });
  app.use('/api/v1', apiLimiter, defaultRouter);

  // FRONT compilado (produção local / instalador): com SERVE_FRONT=true a própria
  // API serve FRONT/dist e cai em index.html para rotas da SPA (exceto /api e /files).
  if (env.SERVE_FRONT) {
    const distDir = path.resolve(process.cwd(), env.FRONT_DIST_DIR);
    const indexHtml = path.join(distDir, 'index.html');
    const serveStatic = express.static(distDir, { index: 'index.html', fallthrough: true });
    app.use((req: Request, res: Response, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      if (req.path === '/api' || req.path.startsWith('/api/') || req.path === '/files' || req.path.startsWith('/files/')) return next();
      serveStatic(req, res, next);
    });
    app.get(/^(?!\/(?:api|files)(?:\/|$)).*/, (_req: Request, res: Response, next) => {
      if (!existsSync(indexHtml)) {
        next();
        return;
      }
      res.sendFile(indexHtml);
    });
  }

  // 404 em JSON (não vaza stack/HTML do Express)
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Rota não encontrada.' });
  });

  app.use(errorMiddleware);
  return app;
}
