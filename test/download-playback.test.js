const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');
const { createApplication } = require('../app');
const { createTestContext, register, waitForDownload } = require('./helpers');
const { HttpError } = require('../services/httpError');

const song = {
  songName: 'Local Song', artist: 'Local Artist', album: 'Local Album',
  albumCoverUrl: 'https://images.test/cover.jpg', durationSeconds: 180,
  externalId: 'deezer-local', source: 'deezer',
};

test('download saves audio and cover, deduplicates globally, and streams byte ranges', async (t) => {
  const fetchImpl = async (url) => {
    assert.equal(String(url), song.albumCoverUrl);
    return new Response(Buffer.alloc(128, 3), { headers: { 'Content-Type': 'image/jpeg' } });
  };
  const context = await createTestContext({ fetchImpl });
  t.after(() => context.cleanup());
  const agent = context.agent();
  await register(agent);

  const started = await agent.post('/download').send(song).expect(202);
  assert.ok(started.body.downloadId);
  const completed = await waitForDownload(agent, started.body.downloadId);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.progress, 100);
  assert.equal(context.runnerCalls(), 1);

  const stored = context.db.prepare('SELECT * FROM songs WHERE id = ?').get(started.body.songId);
  assert.equal(stored.status, 'completed');
  assert.equal(stored.file_size_bytes, 2048);
  assert.match(stored.file_path, /storage[\\/]audio[\\/]Local-Artist[\\/]Local-Album[\\/]Local-Song\.mp3$/);
  assert.ok(fs.existsSync(stored.file_path));
  assert.ok(fs.existsSync(stored.cover_path));
  assert.equal(fs.statSync(stored.cover_path).size, 128);

  const library = await agent.get('/songs').expect(200);
  assert.equal(library.body.songs.length, 1);
  assert.equal(library.body.songs[0].title, song.songName);
  assert.equal(library.body.songs[0].coverUrl, `/covers/${stored.id}`);
  await agent.get(`/covers/${stored.id}`).expect(200).expect('Content-Type', /image\/jpeg/);

  await agent.get(`/stream/${stored.id}`).expect(200).expect('Content-Length', '2048');
  const range = await agent.get(`/stream/${stored.id}`).set('Range', 'bytes=10-109').expect(206);
  assert.equal(range.headers['content-range'], 'bytes 10-109/2048');
  assert.equal(range.headers['content-length'], '100');
  assert.equal(range.body.length, 100);
  await agent.get(`/stream/${stored.id}`).set('Range', 'bytes=99999-').expect(416);

  const oldLastAccessed = '2000-01-01 00:00:00';
  context.db.prepare('UPDATE songs SET last_accessed = ? WHERE id = ?').run(oldLastAccessed, stored.id);
  await agent.post('/download').send(song).expect(200).expect(({ body }) => {
    assert.equal(body.duplicate, true);
    assert.equal(body.songId, stored.id);
  });
  assert.notEqual(context.db.prepare('SELECT last_accessed FROM songs WHERE id = ?').get(stored.id).last_accessed, oldLastAccessed);
  assert.equal(context.runnerCalls(), 1);

  context.db.prepare('UPDATE songs SET last_accessed = ? WHERE id = ?').run(oldLastAccessed, stored.id);
  await agent.post(`/history/${stored.id}`).expect(201);
  assert.notEqual(context.db.prepare('SELECT last_accessed FROM songs WHERE id = ?').get(stored.id).last_accessed, oldLastAccessed);

  const otherUser = context.agent();
  await register(otherUser, 'other-listener');
  await otherUser.post('/download').send(song).expect(200);
  await otherUser.get(`/stream/${stored.id}`).expect(200);
  assert.equal(context.runnerCalls(), 1);

  const stranger = context.agent();
  await register(stranger, 'stranger');
  await stranger.get(`/stream/${stored.id}`).expect(404);
});

test('unavailable and failed downloads expose terminal status and cannot be played', async (t) => {
  const downloadRunner = async ({ query, onProgress }) => {
    onProgress(20);
    const error = new HttpError(422, 'No accessible audio source was found for this song');
    error.reason = query.includes('Unavailable') ? 'MEDIA_UNAVAILABLE' : 'DOWNLOAD_FAILED';
    throw error;
  };
  const context = await createTestContext({ downloadRunner });
  t.after(() => context.cleanup());
  const agent = context.agent();
  await register(agent);

  const unavailable = { ...song, songName: 'Unavailable Song', externalId: 'deezer-unavailable', albumCoverUrl: null };
  const started = await agent.post('/download').send(unavailable).expect(202);
  const job = await waitForDownload(agent, started.body.downloadId);
  assert.equal(job.status, 'unavailable');
  await agent.get(`/stream/${started.body.songId}`).expect(404);
  const library = await agent.get('/songs').expect(200);
  assert.equal(library.body.songs[0].status, 'unavailable');
  assert.match(library.body.songs[0].error, /No accessible audio/);
});

test('a deleted audio file can be installed again', async (t) => {
  const context = await createTestContext();
  t.after(() => context.cleanup());
  const agent = context.agent();
  await register(agent);

  const started = await agent.post('/download').send(song).expect(202);
  await waitForDownload(agent, started.body.downloadId);
  const stored = context.db.prepare('SELECT * FROM songs WHERE id = ?').get(started.body.songId);
  await fs.promises.rm(stored.file_path);

  const restarted = await agent.post('/download').send(song).expect(202);
  assert.notEqual(restarted.body.downloadId, started.body.downloadId);
  assert.equal((await waitForDownload(agent, restarted.body.downloadId)).status, 'completed');
  await agent.get(`/stream/${stored.id}`).expect(200).expect('Content-Length', '2048');
  assert.equal(context.runnerCalls(), 2);
});

test('a restart clears interrupted downloads so they can be retried', async (t) => {
  const context = await createTestContext();
  let restarted;
  t.after(async () => {
    await restarted?.close();
    await context.cleanup();
  });
  const registered = await register(context.agent()).expect(201);
  const userId = registered.body.user.id;
  const { lastInsertRowid: songId } = context.db.prepare(`
    INSERT INTO songs (external_id, source, title, artist, last_accessed)
    VALUES (?, ?, ?, ?, '2000-01-01 00:00:00')
  `).run(song.externalId, song.source, song.songName, song.artist);
  const { lastInsertRowid: downloadId } = context.db.prepare(`
    INSERT INTO downloads (song_id, user_id, progress) VALUES (?, ?, 45)
  `).run(songId, userId);

  const { tempDir } = context.config;
  const workDir = await fs.promises.mkdtemp(path.join(tempDir, `download-${songId}-`));
  const legacyFile = path.join(tempDir, `${songId}-00000000-0000-4000-8000-000000000000.webm.part`);
  const unrelatedFile = path.join(tempDir, 'keep.txt');
  await fs.promises.writeFile(path.join(workDir, 'audio.webm.part'), 'partial audio');
  await fs.promises.writeFile(legacyFile, 'partial audio');
  await fs.promises.writeFile(unrelatedFile, 'keep');
  await context.close();

  restarted = await createApplication({
    config: context.config,
    downloadRunner: async ({ outputPath }) => fs.promises.writeFile(outputPath, Buffer.alloc(2048, 1)),
    scheduleCleanup: false,
  });
  await restarted.services.cleanup();
  const agent = request.agent(restarted.app);
  await agent.post('/auth/login').send({ username: 'listener', password: 'correct-horse' }).expect(200);
  const interrupted = await agent.get(`/download/status/${downloadId}`).expect(200);
  assert.equal(interrupted.body.status, 'failed');
  assert.match(interrupted.body.message, /interrupted/i);
  assert.deepEqual(await fs.promises.readdir(tempDir), ['keep.txt']);

  const retried = await agent.post('/download').send({ ...song, albumCoverUrl: null }).expect(202);
  assert.notEqual(retried.body.downloadId, downloadId);
  assert.equal((await waitForDownload(agent, retried.body.downloadId)).status, 'completed');
  await agent.get(`/stream/${songId}`).expect(200);
});
