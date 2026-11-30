module.exports = {
  apps: [
    {
      name: 'softbook-api',
      script: 'server/index.mjs',
      cwd: __dirname,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
        SERVER_PORT: 3752,
      },
    },
    {
      name: 'softbook-admin',
      script: 'admin/server.mjs',
      cwd: __dirname,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
        ADMIN_PORT: 3751,
      },
    },
  ],
}
