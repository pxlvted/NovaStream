const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDatabase } = require('../db/database');
const { createTestContext, register, jsonResponse } = require('./helpers');

test('catalog results open by provider ID and an album saves as an ordered, private copy', async (t) => {
  const artist = { id: 31, name: 'Atlas', picture_big: 'https://images.test/artist.jpg', nb_fan: 120 };
  const album = { id: 77, title: 'North', artist, nb_tracks: 3, cover_big: 'https://images.test/north.jpg' };
  const first = { id: 11, title: 'Intro', artist, duration: 125 };
  const second = { id: 12, title: 'Overlook', artist, duration: 212 };
  let pages = 0;
  const context = await createTestContext({ fetchImpl: async (url) => {
    switch (url.pathname) {
      case '/search': return jsonResponse({ data: [] });
      case '/search/artist': return jsonResponse({ data: [artist] });
      case '/search/album': return jsonResponse({ data: [album] });
      case '/artist/31': return jsonResponse(artist);
      case '/artist/31/top': return jsonResponse({ data: [{ ...second, album }] });
      case '/artist/31/albums': return jsonResponse({ data: [album] });
      case '/album/77': return jsonResponse({ ...album, tracks: { data: [first] } });
      case '/album/77/tracks':
        assert.equal(url.searchParams.get('index'), '1');
        pages++;
        return jsonResponse({ data: [second, first] });
      default: throw new Error('Unexpected provider request');
    }
  } });
  t.after(context.cleanup);
  const listener = context.agent();
  await listener.get('/search/artists/deezer/31').expect(401);
  await listener.post('/playlists/import/album').send({ source: 'deezer', id: 77 }).expect(401);
  await register(listener);
  const search = await listener.get('/search?q=atlas&include=catalog').expect(200);
  assert.deepEqual(search.body.results, []);
  assert.equal(search.body.artists[0].id, artist.id);
  assert.equal(search.body.albums[0].id, album.id);
  const profile = await listener.get('/search/artists/deezer/31').expect(200);
  assert.equal(profile.body.name, 'Atlas');
  assert.equal(profile.body.albums[0].id, album.id);
  assert.equal(profile.body.tracks[0].externalId, 'deezer-12');
  const release = await listener.get('/search/albums/deezer/77').expect(200);
  assert.deepEqual(release.body.tracks.map((track) => track.songName), ['Intro', 'Overlook', 'Intro']);
  assert.ok(release.body.tracks.every((track) => track.albumCoverUrl === album.cover_big));
  await listener.post('/playlists').send({ name: 'North' }).expect(201);
  const saved = await listener.post('/playlists/import/album').send({ source: 'deezer', id: 77 }).expect(201);
  assert.equal(saved.body.playlist.name, 'North (2)');
  assert.equal(saved.body.playlist.trackCount, 3);
  assert.equal(pages, 1);
  const playlistUrl = '/playlists/' + saved.body.playlist.id;
  const savedTracks = (await listener.get(playlistUrl).expect(200)).body.tracks;
  assert.deepEqual(savedTracks.map((track) => track.externalId), ['deezer-11', 'deezer-12', 'deezer-11']);
  await listener.delete(playlistUrl + '/tracks/' + savedTracks[0].id).expect(200);
  await listener.post(playlistUrl + '/tracks').send(release.body.tracks[0]).expect(200);
  assert.equal((await listener.get(playlistUrl)).body.tracks.length, 2);
  assert.equal((await listener.get('/search/albums/deezer/77')).body.tracks.length, 3);
  const other = context.agent();
  await register(other, 'another-listener');
  await other.get(playlistUrl).expect(404);
  await listener.get('/search/albums/deezer/bad-id').expect(400);
  await listener.post('/playlists/import/album').send({ source: 'unknown', id: 77 }).expect(400);
});

test('iTunes catalog fallback resolves an artist and sorts album tracks by disc and track', async (t) => {
  const artist = { wrapperType: 'artist', artistId: 4, artistName: 'Atlas', primaryGenreName: 'Rock' };
  const album = { wrapperType: 'collection', artistId: 4, artistName: 'Atlas', collectionId: 8,
    collectionName: 'North', trackCount: 3 };
  const song = (id, disc, pos) => ({ ...album, wrapperType: 'track', kind: 'song', trackId: id,
    trackName: 'Track ' + id, discNumber: disc, trackNumber: pos });
  const tracks = [song(3, 2, 1), song(2, 1, 2), song(1, 1, 1)];
  const context = await createTestContext({ fetchImpl: async (url) => {
    if (url.hostname === 'api.deezer.com') return jsonResponse({}, 503);
    const entity = url.searchParams.get('entity');
    if (url.pathname === '/search') {
      return jsonResponse({ results: entity === 'album' ? [album] : entity === 'musicArtist' ? [artist] : tracks });
    }
    const id = url.searchParams.get('id');
    if (id === '4') return jsonResponse({ results: [artist, ...(entity === 'album' ? [album] : tracks)] });
    if (id === '8') return jsonResponse({ results: [album, ...tracks] });
    if (id === '9') return jsonResponse({ results: [{ ...album, collectionId: 9 }, { ...tracks[0], collectionId: 9 }] });
    return jsonResponse({ results: [] });
  } });
  t.after(context.cleanup);
  const listener = context.agent();
  await register(listener);
  const search = await listener.get('/search?q=atlas&include=catalog').expect(200);
  assert.equal(search.body.artists[0].source, 'itunes');
  assert.equal(search.body.albums[0].name, 'North');
  const profile = await listener.get('/search/artists/itunes/4').expect(200);
  assert.equal(profile.body.albums[0].id, 8);
  assert.equal(profile.body.tracks.length, 3);
  const detail = await listener.get('/search/albums/itunes/8').expect(200);
  assert.deepEqual(detail.body.tracks.map((track) => track.externalId), ['itunes-1', 'itunes-2', 'itunes-3']);
  await listener.get('/search/artists/itunes/999').expect(404);
  await listener.get('/search/albums/itunes/999').expect(404);
  await listener.post('/playlists/import/album').send({ source: 'itunes', id: 9 }).expect(422);
  assert.deepEqual((await listener.get('/playlists')).body.playlists.map((p) => p.name), ['Favorites']);
  const copy = await listener.post('/playlists/import/album')
    .send({ source: 'itunes', id: 9, availableTracksOnly: true }).expect(201);
  assert.equal(copy.body.playlist.trackCount, 1);
});

test('opening a pre-album database preserves playlist track IDs, order and metadata', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'novastream-migration-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const config = { dbPath: path.join(directory, 'legacy.sqlite') };
  const Database = require('better-sqlite3');
  const legacy = new Database(config.dbPath);
  legacy.exec(`
    CREATE TABLE playlist_tracks (id INTEGER PRIMARY KEY AUTOINCREMENT, playlist_id INTEGER,
      external_id TEXT, source TEXT, title TEXT, artist TEXT, album TEXT, duration_seconds INTEGER,
      cover_url TEXT, added_at DATETIME, UNIQUE(playlist_id, source, external_id));
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT, created_at DATETIME);
    INSERT INTO users VALUES (1, 'listener', '', '2020-01-01');
    CREATE TABLE playlists (id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, created_at DATETIME, updated_at DATETIME);
    INSERT INTO playlists VALUES (1, 1, 'Old playlist', '2020-01-01', '2020-01-01');
    INSERT INTO playlist_tracks VALUES (42, 1, 'deezer-7', 'deezer', 'Echo', 'Atlas', 'North', 120, NULL, '2020-01-01');
    UPDATE sqlite_sequence SET seq = 84 WHERE name = 'playlist_tracks';
  `);
  const original = legacy.prepare('SELECT * FROM playlist_tracks').get();
  legacy.close();
  const migrated = createDatabase(config);
  try {
    assert.deepEqual(migrated.prepare('SELECT * FROM playlist_tracks').all(), [original]);
    assert.equal(migrated.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'playlist_tracks'").get().seq, 84);
    assert.deepEqual(migrated.pragma('foreign_key_check'), []);
  } finally { migrated.close(); }
});
