const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTestContext, register } = require('./helpers');

const track = {
  songName: 'Midnight Signal',
  artist: 'Nova',
  album: 'After Hours',
  albumCoverUrl: 'https://images.test/midnight.jpg',
  durationSeconds: 214,
  externalId: 'deezer-midnight',
  source: 'deezer',
};

test('playlists are private, persistent, and support adding and removing tracks', async (t) => {
  const context = await createTestContext();
  t.after(() => context.cleanup());
  const listener = context.agent();
  await register(listener);

  await listener.get('/playlists').expect(200).expect(({ body }) => {
    assert.equal(body.playlists.length, 1);
    assert.equal(body.playlists[0].name, 'Favorites');
  });
  const created = await listener.post('/playlists').send({ name: 'Late Night' }).expect(201);
  const playlistId = created.body.playlist.id;
  assert.equal(created.body.playlist.name, 'Late Night');
  assert.equal(created.body.playlist.description, 'A playlist made for your listening.');
  await listener.post('/playlists').send({ name: 'Late Night' }).expect(409);
  await listener.patch(`/playlists/${playlistId}`).send({
    name: 'After Dark',
    description: 'Songs for late nights.',
  }).expect(200).expect(({ body }) => {
    assert.equal(body.playlist.name, 'After Dark');
    assert.equal(body.playlist.description, 'Songs for late nights.');
  });
  await listener.patch(`/playlists/${playlistId}`).send({ name: 'Favorites' }).expect(409);
  await listener.patch(`/playlists/${playlistId}`).send({ description: 'x'.repeat(301) }).expect(400);

  const added = await listener.post(`/playlists/${playlistId}/tracks`).send(track).expect(201);
  assert.equal(added.body.track.title, track.songName);
  assert.equal(added.body.alreadyAdded, false);
  await listener.post(`/playlists/${playlistId}/tracks`).send(track).expect(200).expect(({ body }) => {
    assert.equal(body.alreadyAdded, true);
  });

  await listener.get(`/playlists/${playlistId}`).expect(200).expect(({ body }) => {
    assert.equal(body.playlist.name, 'After Dark');
    assert.equal(body.playlist.description, 'Songs for late nights.');
    assert.equal(body.tracks.length, 1);
    assert.equal(body.tracks[0].externalId, track.externalId);
    assert.equal(body.tracks[0].coverUrl, track.albumCoverUrl);
    assert.equal(body.tracks[0].downloaded, false);
  });
  await listener.get('/playlists').expect(200).expect(({ body }) => {
    assert.equal(body.playlists[0].trackCount, 1);
  });

  const stranger = context.agent();
  await register(stranger, 'other-listener');
  await stranger.get(`/playlists/${playlistId}`).expect(404);
  await stranger.delete(`/playlists/${playlistId}`).expect(404);
  await stranger.post(`/playlists/${playlistId}/tracks`).send(track).expect(404);
  await context.agent().get('/playlists').expect(401);

  await listener.delete(`/playlists/${playlistId}/tracks/${added.body.track.id}`).expect(200);
  await listener.get(`/playlists/${playlistId}`).expect(200).expect(({ body }) => {
    assert.equal(body.tracks.length, 0);
  });
  await listener.delete(`/playlists/${playlistId}`).expect(200);
  await listener.get(`/playlists/${playlistId}`).expect(404);
});

test('Favorites is created on signup and restored on login when missing', async (t) => {
  const context = await createTestContext();
  t.after(() => context.cleanup());
  const listener = context.agent();

  await register(listener);
  const favorites = await listener.get('/playlists').expect(200);
  assert.equal(favorites.body.playlists.length, 1);
  assert.equal(favorites.body.playlists[0].name, 'Favorites');

  context.db.prepare('DELETE FROM playlists WHERE id = ?').run(favorites.body.playlists[0].id);
  await listener.post('/auth/logout').expect(200);
  await listener.post('/auth/login').send({ username: 'listener', password: 'correct-horse' }).expect(200);

  await listener.get('/playlists').expect(200).expect(({ body }) => {
    assert.equal(body.playlists.length, 1);
    assert.equal(body.playlists[0].name, 'Favorites');
  });
});

test('Favorites metadata and artwork are fixed while its tracks remain editable', async (t) => {
  const context = await createTestContext();
  t.after(() => context.cleanup());
  const listener = context.agent();
  await register(listener);
  const favorites = (await listener.get('/playlists').expect(200)).body.playlists[0];
  assert.equal(favorites.name, 'Favorites');
  assert.equal(favorites.coverUrl, '/images/favorites.jpg');
  await listener.get(favorites.coverUrl).expect(200).expect('Content-Type', /image\/jpeg/);
  context.db.prepare('UPDATE playlists SET description = ?, cover_path = ? WHERE id = ?')
    .run('User-edited description', 'storage/covers/legacy-favorites.jpg', favorites.id);
  const restored = (await listener.get('/playlists').expect(200)).body.playlists[0];
  assert.equal(restored.description, 'A playlist made for your listening.');
  assert.equal(restored.coverUrl, '/images/favorites.jpg');
  assert.equal(context.db.prepare('SELECT cover_path FROM playlists WHERE id = ?').get(favorites.id).cover_path, null);

  await listener.patch(`/playlists/${favorites.id}`).send({
    name: 'My Mix',
    description: 'Changed description',
  }).expect(403);
  await listener.put(`/playlists/${favorites.id}/cover`)
    .set('Content-Type', 'image/png')
    .send(Buffer.from('not an image'))
    .expect(403);
  await listener.delete(`/playlists/${favorites.id}`).expect(403);
  await listener.post('/playlists').send({ name: 'favorites' }).expect(409);

  const added = await listener.post(`/playlists/${favorites.id}/tracks`).send(track).expect(201);
  await listener.delete(`/playlists/${favorites.id}/tracks/${added.body.track.id}`).expect(200);
});

test('playlist covers upload locally, obey ownership, and remain protected from TTL cleanup', async (t) => {
  const context = await createTestContext();
  t.after(() => context.cleanup());
  const listener = context.agent();
  await register(listener);
  const created = await listener.post('/playlists').send({ name: 'Artwork' }).expect(201);
  const playlistId = created.body.playlist.id;
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXxkAAAAASUVORK5CYII=',
    'base64',
  );

  const uploaded = await listener.put(`/playlists/${playlistId}/cover`)
    .set('Content-Type', 'image/png')
    .send(png)
    .expect(201);
  assert.match(uploaded.body.playlist.coverUrl, /^\/playlists\/\d+\/cover\?v=/);
  const stored = context.db.prepare('SELECT cover_path FROM playlists WHERE id = ?').get(playlistId);
  const coverPath = context.services.storage.resolveStoredPath(stored.cover_path, context.config.coversDir);
  assert.ok(fs.existsSync(coverPath));
  await listener.get(`/playlists/${playlistId}`).expect(200).expect(({ body }) => {
    assert.equal(body.playlist.coverUrl, uploaded.body.playlist.coverUrl);
  });
  await listener.get('/playlists').expect(200).expect(({ body }) => {
    assert.equal(body.playlists.find((playlist) => playlist.id === playlistId).coverUrl, uploaded.body.playlist.coverUrl);
  });

  const served = await listener.get(uploaded.body.playlist.coverUrl).expect(200);
  assert.match(served.headers['content-type'], /image\/png/);
  assert.deepEqual(served.body, png);
  await listener.put(`/playlists/${playlistId}/cover`)
    .set('Content-Type', 'image/png')
    .send(Buffer.from('not an image'))
    .expect(400);

  const stranger = context.agent();
  await register(stranger, 'other-listener');
  await stranger.get(uploaded.body.playlist.coverUrl).expect(404);

  const staleDate = new Date('2000-01-01T00:00:00Z');
  fs.utimesSync(coverPath, staleDate, staleDate);
  await context.services.storage.cleanup();
  assert.ok(fs.existsSync(coverPath));
});

test('playlist cover uploads are rejected when they would exceed the storage cap', async (t) => {
  const context = await createTestContext({ maxStorageMb: 1 });
  t.after(() => context.cleanup());
  const listener = context.agent();
  await register(listener);
  const created = await listener.post('/playlists').send({ name: 'Artwork' }).expect(201);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXxkAAAAASUVORK5CYII=',
    'base64',
  );
  fs.writeFileSync(path.join(context.config.coversDir, 'storage-limit.bin'), Buffer.alloc(context.config.maxStorageBytes));

  await listener.put(`/playlists/${created.body.playlist.id}/cover`)
    .set('Content-Type', 'image/png')
    .send(png)
    .expect(507);
  assert.equal(context.db.prepare('SELECT cover_path FROM playlists WHERE id = ?').get(created.body.playlist.id).cover_path, null);
});

test('public Spotify playlist links import without an API token and save tracks to the library', async (t) => {
  const playlistUrl = 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=share';
  const requestedUrls = [];
  const embedData = {
    props: { pageProps: { state: { data: { entity: {
      type: 'playlist',
      name: 'Public Mix',
      coverArt: { sources: [{ url: 'https://i.scdn.co/image/playlist-cover' }] },
      trackList: [
        {
          uri: 'spotify:track:3sK8wGT43QFpWrvNQsrQya',
          title: 'First Song',
          subtitle: 'Artist One',
          duration: 237117,
        },
        {
          uri: 'spotify:track:4HCOHRCSQelz2GPX8iTamO',
          title: 'Second Song',
          subtitle: 'Artist Two',
          duration: 224877,
        },
        {
          uri: 'spotify:track:3sK8wGT43QFpWrvNQsrQya',
          title: 'First Song',
          subtitle: 'Artist One',
          duration: 237117,
        },
      ],
    } } } } },
  };
  const fetchImpl = async (url, options) => {
    const requestedUrl = String(url);
    requestedUrls.push(requestedUrl);
    if (requestedUrl.startsWith('https://open.spotify.com/embed/track/')) {
      const id = requestedUrl.split('/').pop();
      const imageUrl = `https://i.scdn.co/image/album-${id}`;
      const trackData = {
        props: { pageProps: { state: { data: { entity: {
          type: 'track',
          visualIdentity: { image: [{ url: imageUrl, maxWidth: 640 }] },
        } } } } },
      };
      return new Response(
        `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(trackData)}</script>`,
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      );
    }
    assert.equal(options.headers.Accept, 'text/html');
    assert.equal(options.headers.Authorization, undefined);
    return new Response(
      `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(embedData)}</script>`,
      { status: 200, headers: { 'Content-Type': 'text/html' } },
    );
  };
  const context = await createTestContext({ fetchImpl });
  t.after(() => context.cleanup());
  const listener = context.agent();
  await register(listener);

  const imported = await listener.post('/playlists/import/spotify').send({ url: playlistUrl }).expect(201);
  assert.deepEqual(requestedUrls.sort(), [
    'https://open.spotify.com/embed/playlist/37i9dQZF1DXcBWIGoYBM5M',
    'https://open.spotify.com/embed/track/3sK8wGT43QFpWrvNQsrQya',
    'https://open.spotify.com/embed/track/4HCOHRCSQelz2GPX8iTamO',
  ]);
  assert.equal(imported.body.playlist.name, 'Public Mix');
  assert.equal(imported.body.playlist.trackCount, 2);

  await listener.get(`/playlists/${imported.body.playlist.id}`).expect(200).expect(({ body }) => {
    assert.equal(body.tracks.length, 2);
    assert.deepEqual(body.tracks.map(({ title, artist, externalId, source, durationSeconds, coverUrl }) => ({
      title, artist, externalId, source, durationSeconds, coverUrl,
    })), [
      {
        title: 'First Song',
        artist: 'Artist One',
        externalId: 'spotify-3sK8wGT43QFpWrvNQsrQya',
        source: 'spotify',
        durationSeconds: 237,
        coverUrl: 'https://i.scdn.co/image/album-3sK8wGT43QFpWrvNQsrQya',
      },
      {
        title: 'Second Song',
        artist: 'Artist Two',
        externalId: 'spotify-4HCOHRCSQelz2GPX8iTamO',
        source: 'spotify',
        durationSeconds: 225,
        coverUrl: 'https://i.scdn.co/image/album-4HCOHRCSQelz2GPX8iTamO',
      },
    ]);
  });
  await listener.get('/playlists').expect(200).expect(({ body }) => {
    assert.equal(body.playlists.find((playlist) => playlist.name === 'Public Mix').trackCount, 2);
  });
});

test('Spotify playlist import rejects non-Spotify links and unavailable playlist pages', async (t) => {
  let requests = 0;
  const context = await createTestContext({
    fetchImpl: async () => {
      requests += 1;
      return new Response('<html><body>Private playlist</body></html>', { status: 200 });
    },
  });
  t.after(() => context.cleanup());
  const listener = context.agent();
  await register(listener);

  await listener.post('/playlists/import/spotify')
    .send({ url: 'https://example.com/playlist/37i9dQZF1DXcBWIGoYBM5M' })
    .expect(400);
  assert.equal(requests, 0);
  await listener.post('/playlists/import/spotify')
    .send({ url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' })
    .expect(422);
  assert.equal(requests, 1);
  await listener.get('/playlists').expect(200).expect(({ body }) => {
    assert.equal(body.playlists.length, 1);
    assert.equal(body.playlists[0].name, 'Favorites');
  });
});
