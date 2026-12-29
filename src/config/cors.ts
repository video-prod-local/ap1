import { env } from './env.ts';

// CORS: app local de uso único. Em desenvolvimento libera o FRONT (Vite);
// nunca usamos cookies/credenciais — a API não tem login.
const allowedOrigins = env.CORS_ORIGINS.split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // curl/arquivo local/navegador sem Origin
  if (env.ENVIRONMENT !== 'production') return true;
  return allowedOrigins.includes(origin) || origin === env.FRONTEND_URL;
}
