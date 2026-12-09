const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTestContext, register, waitForDownload } = require('./helpers');
const { LruCache } = require('../services/cacheManager');
const { loadEnv } = require('../config/env');

const baseSong = {
  songName: 'Cache Song', artist: 'Cache Artist', album: 'Cache Album',
  albumCoverUrl: null, durationSeconds: 120, source: 'deezer',
};

test('storage directories are created automatically when the app starts', async (t) => {
  const context = await createTestContext();
  t.after(() => context.cleanup());

  for (const directory of [context.config.audioDir, context.config.coversDir, context.config.tempDir]) {
    assert.ok(fs.existsSync(directory));
    assert.ok(fs.statSync(directory).isDirectory());
  }
});

test('LRU cache evicts the least recently used item and prunes stale entries', () => {
  const cache = new LruCache(2);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1);
  cache.set('c', 3);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('c'), 3);
  cache.entries.get('a').lastUsed = 1;
  assert.equal(cache.pruneOlderThan(Date.now()), 1);
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('c'), 3);
});

test('oversized downloads fail with 507 and never exceed the storage cap', async (t) => {
  const context = await createTestContext({
    maxStorageMb: 0.001,
    downloadRunner: async ({ outputPath }) => fs.promises.writeFile(outputPath, Buffer.alloc(2048, 1)),
  });
  t.after(() => context.cleanup());
  const agent = context.agent();
  await register(agent);
  const started = await agent.post('/download').send({ ...baseSong, externalId: 'deezer-large' }).expect(202);
  const failed = await waitForDownload(agent, started.body.downloadId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorCode, 507);
  assert.match(failed.message, /Storage limit/);
  const stats = await agent.get('/storage/stats').expect(200);
  assert.equal(stats.body.usedBytes, 0);
  assert.ok(stats.body.usedBytes <= stats.body.maxBytes);

  await fs.promises.writeFile(path.join(context.config.audioDir, 'filled.mp3'), Buffer.alloc(context.config.maxStorageBytes));
  await agent.post('/download').send({ ...baseSong, externalId: 'deezer-no-space' }).expect(507);
});

test('TTL cleanup deletes stale songs and covers but preserves recently accessed media', async (t) => {
  const context = await createTestContext({ cacheTtlMinutes: 60 });
  t.after(() => context.cleanup());
  const agent = context.agent();
  await register(agent);
  const coverResponse = async () => new Response(Buffer.alloc(64, 5), { headers: { 'Content-Type': 'image/png' } });
  context.services.cache.fetch = coverResponse;

  const staleStart = await agent.post('/download').send({
    ...baseSong, externalId: 'deezer-stale', albumCoverUrl: 'https://images.test/stale.png',
  }).expect(202);
  await waitForDownload(agent, staleStart.body.downloadId);
  const freshStart = await agent.post('/download').send({
    ...baseSong, externalId: 'deezer-fresh', albumCoverUrl: 'https://images.test/fresh.png',
  }).expect(202);
  await waitForDownload(agent, freshStart.body.downloadId);

  const stale = context.db.prepare('SELECT * FROM songs WHERE id = ?').get(staleStart.body.songId);
  const fresh = context.db.prepare('SELECT * FROM songs WHERE id = ?').get(freshStart.body.songId);
  context.db.prepare("UPDATE songs SET last_accessed = '2000-01-01 00:00:00' WHERE id = ?").run(stale.id);
  const old = new Date('2000-01-01T00:00:00Z');
  await fs.promises.utimes(stale.cover_path, old, old);

  const cleanup = await agent.post('/storage/cleanup').expect(200);
  assert.equal(cleanup.body.deletedSongs, 1);
  assert.ok(cleanup.body.deletedCovers >= 1);
  assert.ok(!fs.existsSync(stale.file_path));
  assert.ok(!fs.existsSync(stale.cover_path));
  assert.ok(fs.existsSync(fresh.file_path));
  assert.ok(fs.existsSync(fresh.cover_path));
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM songs').get().count, 1);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM user_songs WHERE song_id = ?').get(fresh.id).count, 1);
});

test('environment validation fails fast for missing or insecure required settings', () => {
  assert.throws(() => loadEnv({
    PORT: '', SESSION_SECRET: '', DB_PATH: '', MAX_STORAGE_MB: '', CACHE_TTL_MINUTES: '',
  }), /Missing required environment variables/);
  assert.throws(() => loadEnv({
    PORT: 3000, SESSION_SECRET: 'too-short', DB_PATH: './test.sqlite',
    MAX_STORAGE_MB: 500, CACHE_TTL_MINUTES: 1440,
  }), /at least 32 characters/);
});
