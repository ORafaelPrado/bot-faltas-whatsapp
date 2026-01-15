/**
 * PM2 — uso opcional: pm2 start ecosystem.config.cjs
 * Reinício se memória alta; cron 4h só se iniciar via este ficheiro (senão use scripts/configurar-restart-4h.sh).
 */
const CRON_4H = process.env.BOT_CRON_RESTART || '0 4 * * *';

module.exports = {
  apps: [
    {
      name: 'bot-whatsapp',
      script: 'index.js',
      cwd: __dirname,
      max_memory_restart: '600M',
      exp_backoff_restart_delay: 200,
      cron_restart: CRON_4H,
      merge_logs: true,
      time: true,
      env: { TZ: 'America/Sao_Paulo' }
    },
    {
      name: 'bot-dashboard',
      script: 'server.js',
      cwd: __dirname,
      max_memory_restart: '400M',
      cron_restart: CRON_4H,
      merge_logs: true,
      time: true,
      env: { TZ: 'America/Sao_Paulo' }
    }
  ]
};
