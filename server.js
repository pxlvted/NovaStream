const os = require('node:os');
const { loadEnv } = require('./config/env');
const { createApplication } = require('./app');

function getLanAddresses() {
  return Object.values(os.networkInterfaces())
    .flatMap((network) => network || [])
    .filter((address) => !address.internal && address.family === 'IPv4')
    .map((address) => address.address);
}

async function startServer() {
  const config = loadEnv();
  const application = await createApplication({ config });
  const server = application.app.listen(config.port, '0.0.0.0', () => {
    const address = server.address();
    console.log(`NovaStream listening on all IPv4 interfaces (port ${address.port})`);
    console.log(`Local access: http://localhost:${address.port}`);
    for (const lanAddress of getLanAddresses()) {
      console.log(`LAN access: http://${lanAddress}:${address.port}`);
    }
    console.log(`Storage cap: ${config.maxStorageMb} MB · Cache TTL: ${config.cacheTtlMinutes} minutes`);
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(async () => {
      await application.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { server, application };
}

if (require.main === module) {
  startServer().catch((error) => {
    console.error(`NovaStream failed to start: ${error.message}`);
    process.exit(1);
  });
}

module.exports = { startServer };
