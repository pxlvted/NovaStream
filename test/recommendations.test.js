const test = require('node:test');
const assert = require('node:assert/strict');
const { createTestContext, register, jsonResponse } = require('./helpers');

test('recommendations use playlists and listening history and include downloaded songs', async (t) => {
  const fetchImpl = async (url) => {
    const artist = new URL(String(url)).searchParams.get('q');
    const baseId = artist === 'Listen Artist' ? 1000 : 2000;
    const knownId = artist === 'Listen Artist' ? 900 : 800;
    const data = Array.from({ length: 12 }, (_, index) => {
      const id = index === 0 ? knownId : baseId + index;
      return {
        id,
        title: `Recommended ${id}`,
        artist: { name: artist },
        album: { title: `${artist} album`, cover: null },
        duration: 180,
      };
    });
    return jsonResponse({ data });
  };
  const context = await createTestContext({ fetchImpl });
  t.after(() => context.cleanup());
  const listener = context.agent();
  await register(listener);

  const playlist = await listener.post('/playlists').send({ name: 'Electronic' }).expect(201);
  await listener.post(`/playlists/${playlist.body.playlist.id}/tracks`).send({
    songName: 'Playlist Track',
    artist: 'Playlist Artist',
    externalId: 'deezer-800',
    source: 'deezer',
  }).expect(201);

  const listenedSong = context.db.prepare(`
    INSERT INTO songs (source, external_id, title, artist, status)
    VALUES ('deezer', 'deezer-900', 'Listened Track', 'Listen Artist', 'completed')
  `).run();
  const songId = Number(listenedSong.lastInsertRowid);
  const userId = (await listener.get('/auth/me').expect(200)).body.user.id;
  context.db.prepare('INSERT INTO user_songs (user_id, song_id) VALUES (?, ?)').run(userId, songId);
  await listener.post(`/history/${songId}`).expect(201);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM listening_history WHERE user_id = ?')
    .get(userId).count, 1);
  await context.agent().get('/search/recommendations').expect(401);

  const recommendations = await listener.get('/search/recommendations').expect(200);
  const next = await listener.get('/search/recommendations').expect(200);
  assert.equal(recommendations.body.results.length, 12);
  assert.equal(next.body.results.length, 12);
  const bothVisits = [...recommendations.body.results, ...next.body.results];
  assert.equal(new Set(bothVisits.map((track) => track.externalId)).size, 24);
  assert.ok(recommendations.body.basedOn.includes('Listen Artist'));
  assert.ok(recommendations.body.basedOn.includes('Playlist Artist'));
  const downloaded = bothVisits.find((track) => track.externalId === 'deezer-900');
  assert.equal(downloaded.songId, songId);
  assert.equal(downloaded.downloaded, true);
  assert.ok(recommendations.body.results.some((track) => !track.downloaded));
});
