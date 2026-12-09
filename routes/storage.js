const express = require('express');
const { catchAsync, requireAuth } = require('./helpers');

function formatStats(usage, config) {
  return {
    ...usage,
    maxStorageMb: config.maxStorageMb,
    storageCleanupThresholdPercent: config.storageCleanupThresholdPercent,
    usedMb: Number((usage.usedBytes / 1024 / 1024).toFixed(2)),
    availableMb: Number((usage.availableBytes / 1024 / 1024).toFixed(2)),
    percentUsed: Number(usage.percentUsed.toFixed(1)),
    cacheTtlMinutes: config.cacheTtlMinutes,
  };
}

module.exports = function createStorageRouter({ config, storage, cache, sessionStore }) {
  const router = express.Router();
  router.use(requireAuth);

  router.get('/stats', catchAsync(async (req, res) => {
    res.json(formatStats(await storage.getUsage(), config));
  }));

  router.post('/cleanup', catchAsync(async (req, res) => {
    const files = await storage.cleanup();
    const memory = cache.prune(config.cacheTtlMinutes);
    sessionStore.prune();
    res.json({ ...files, memory, storage: formatStats(await storage.getUsage(), config) });
  }));

  return router;
};
