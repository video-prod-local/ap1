import './env.ts';

// Fuso canônico do PROCESSO (mesmo padrão do AUTOMATIZE).
export const APP_TIMEZONE = (process.env['APP_TIMEZONE'] ?? '').trim() || 'America/Sao_Paulo';

if (!process.env['TZ']) {
  process.env['TZ'] = APP_TIMEZONE;
}
