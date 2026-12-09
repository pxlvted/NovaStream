const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const { loadEnv } = require('../config/env');
const { createApplication } = require('../app');

const PROJECT_ROOT = path.resolve(__dirname, '..');

async function createTestContext(options = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novastream-test-'));
  const config = loadEnv({
    rootDir: PROJECT_ROOT,
    PORT: 0,
    SESSION_SECRET: 'test-only-session-secret-with-at-least-32-characters',
    DB_PATH: path.join(tempDir, 'test.sqlite'),
    STORAGE_DIR: path.join(tempDir, 'storage'),
    MAX_STORAGE_MB: options.maxStorageMb || 1,
    CACHE_TTL_MINUTES: options.cacheTtlMinutes || 60,
    STORAGE_CLEANUP_THRESHOLD_PERCENT: options.storageCleanupThresholdPercent || 90,
    SPOTIFY_API_KEY: options.spotifyApiKey || '',
    NODE_ENV: options.nodeEnv || 'test',
    CACHE_METADATA_ITEMS: 20,
    CACHE_COVER_ITEMS: 10,
    DOWNLOAD_TIMEOUT_MS: 2000,
  });
  let runnerCalls = 0;
  const downloadRunner = options.downloadRunner || (async ({ outputPath, onProgress }) => {
    runnerCalls += 1;
    onProgress(45);
    await fs.promises.writeFile(outputPath, Buffer.alloc(2048, 7));
    onProgress(95);
  });
  const application = await createApplication({
    config,
    fetchImpl: options.fetchImpl || (async () => { throw new Error('Unexpected external request in test'); }),
    downloadRunner,
    scheduleCleanup: false,
    rateLimits: false,
  });
  return {
    ...application,
    tempDir,
    runnerCalls: () => runnerCalls,
    agent: () => request.agent(application.app),
    async cleanup() {
      await application.close();
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    },
  };
}

function register(agent, username = 'listener', password = 'correct-horse') {
  return agent.post('/auth/register').send({ username, password });
}

async function waitForDownload(agent, downloadId, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let job;
  while (Date.now() < deadline) {
    const response = await agent.get(`/download/status/${downloadId}`);
    if (response.status !== 200) throw new Error(`Status request failed: ${response.status} ${JSON.stringify(response.body)}`);
    job = response.body;
    if (job.status !== 'downloading') return job;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Download did not finish: ${JSON.stringify(job)}`);
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

module.exports = { createTestContext, register, waitForDownload, jsonResponse };
