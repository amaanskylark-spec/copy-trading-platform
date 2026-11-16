// PM2 alternative to the systemd units (use one or the other, not both).
//   set -a; . /etc/copy-desk/copy-desk.env; set +a
//   pm2 start infra/deployment/ecosystem.config.cjs && pm2 save && pm2 startup
module.exports = {
  apps: [
    {
      name: 'copy-desk-api',
      cwd: './apps/api',
      script: 'dist/server.js',
      node_args: '--enable-source-maps',
      env: { NODE_ENV: 'production' },
      instances: 1, // Socket.IO rooms are in-process; scale only with a sticky load balancer + adapter
      autorestart: true,
      kill_timeout: 20000,
      max_memory_restart: '512M',
    },
    {
      name: 'copy-desk-worker',
      cwd: './apps/worker',
      script: 'dist/worker.js',
      node_args: '--enable-source-maps',
      env: { NODE_ENV: 'production' },
      instances: 1, // safe to run more (SKIP LOCKED + leases + advisory-lock ingestion), but one is enough
      autorestart: true,
      restart_delay: 5000,
      kill_timeout: 30000,
      max_memory_restart: '512M',
    },
    {
      // Market data (quotes, market alerts, news). Informational only; independent of copy trading.
      name: 'copy-desk-market',
      cwd: './apps/worker',
      script: 'dist/market-worker.js',
      node_args: '--enable-source-maps',
      env: { NODE_ENV: 'production' },
      instances: 1, // extra instances wait on an advisory lock (hot standby)
      autorestart: true,
      restart_delay: 10000,
      kill_timeout: 20000,
      max_memory_restart: '512M',
    },
  ],
};
