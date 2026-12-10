const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createTestContext, register, jsonResponse } = require('./helpers');

test('SPA shell is served without authentication', async (t) => {
  const context = await createTestContext();
  t.after(() => context.cleanup());
  const agent = context.agent();
  const response = await agent.get('/').expect(200).expect('Content-Type', /text\/html/);
  assert.match(response.text, /NovaStream/);
  assert.doesNotMatch(response.headers['content-security-policy'], /upgrade-insecure-requests/);

  await agent.get('/css/style.css').expect(200).expect('Content-Type', /text\/css/);
});

test('production CSP upgrades insecure requests', async (t) => {
  const context = await createTestContext({ nodeEnv: 'production' });
  t.after(() => context.cleanup());
  const response = await context.agent().get('/').expect(200);
  assert.match(response.headers['content-security-policy'], /upgrade-insecure-requests/);
});

test('authentication hashes passwords, enforces uniqueness, and maintains secure sessions', async (t) => {
  const context = await createTestContext();
  t.after(() => context.cleanup());
  const agent = context.agent();

  await agent.get('/songs').expect(401, { error: 'Authentication required', code: 401 });
  await agent.post('/auth/register').send({ username: 'x', password: 'short' }).expect(400);
  const registered = await register(agent).expect(201);
  assert.equal(registered.body.user.username, 'listener');
  const cookie = registered.headers['set-cookie'][0];
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);

  const user = context.db.prepare('SELECT * FROM users WHERE username = ?').get('listener');
  assert.notEqual(user.password_hash, 'correct-horse');
  assert.match(user.password_hash, /^\$2[aby]\$/);
  const session = context.db.prepare('SELECT sess FROM sessions').get();
  assert.ok(JSON.parse(session.sess).userId);
  assert.ok(!session.sess.includes('correct-horse'));

  await context.agent().post('/auth/register').send({ username: 'listener', password: 'different-password' }).expect(409);
  await agent.get('/auth/me').expect(200).expect(({ body }) => assert.equal(body.user.id, user.id));
  await agent.post('/auth/logout').expect(200);
  await agent.get('/auth/me').expect(401);
  await agent.post('/auth/login').send({ username: 'listener', password: 'wrong-password' }).expect(401);
  await agent.post('/auth/login').send({ username: 'listener', password: 'correct-horse' }).expect(200);
  await agent.get('/auth/me').expect(200);
});

test('free search falls back to iTunes, normalizes results, and caches metadata', async (t) => {
  let requests = 0;
  const fetchImpl = async (url) => {
    requests += 1;
    const target = String(url);
    if (target.startsWith('https://api.deezer.com')) return jsonResponse({ error: { message: 'down' } }, 500);
    if (target.startsWith('https://itunes.apple.com')) {
      return jsonResponse({
        results: [{
          trackId: 42,
          trackName: 'Test Song',
          artistName: 'Test Artist',
          collectionName: 'Test Album',
          artworkUrl100: 'https://images.test/100x100/cover.jpg',
          trackTimeMillis: 185000,
        }],
      });
    }
    throw new Error(`Unexpected URL: ${target}`);
  };
  const context = await createTestContext({ fetchImpl });
  t.after(() => context.cleanup());
  const agent = context.agent();
  await register(agent);

  const response = await agent.get('/search?q=test').expect(200);
  assert.equal(response.body.results.length, 1);
  assert.deepEqual(response.body.results[0], {
    songName: 'Test Song', artist: 'Test Artist', album: 'Test Album',
    albumCoverUrl: 'https://images.test/600x600/cover.jpg', durationSeconds: 185,
    externalId: 'itunes-42', source: 'itunes', songId: null, downloadId: null,
    status: null, inLibrary: false, downloaded: false,
  });
  await agent.get('/search?q=test').expect(200);
  assert.equal(requests, 2, 'the cached second search should not call either provider again');
  await agent.get('/search?q=x').expect(400);
});

test('cover images retry through NovaStream before using a placeholder', async (t) => {
  const source = readFileSync(require.resolve('../public/js/utils.js')).toString('base64');
  const { makeCover } = await import(`data:text/javascript;base64,${source}`);
  const originalDocument = global.document;
  t.after(() => { global.document = originalDocument; });
  global.document = {
    createElement() {
      return Object.assign(new EventTarget(), { append(child) { this.child = child; } });
    },
  };

  const url = 'https://cdn-images.dzcdn.net/images/cover/example/500x500.jpg';
  const { child: image } = makeCover(url, 'Example album');
  assert.equal(image.src, url);
  image.dispatchEvent(new Event('error'));
  assert.equal(image.src, `/search/artwork?url=${encodeURIComponent(url)}`);
  image.dispatchEvent(new Event('error'));
  assert.match(image.src, /^data:image\/svg\+xml/);

  const { child: local } = makeCover('/covers/42', 'Saved album');
  local.dispatchEvent(new Event('error'));
  assert.match(local.src, /^data:image\/svg\+xml/);
});

test('provider artwork is available on the app origin and blocks unapproved destinations', async (t) => {
  const requests = [];
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const artwork = 'https://cdn-images.dzcdn.net/images/cover/example/500x500.jpg';
  const redirected = 'https://api.deezer.com/album/42/image';
  const blocked = 'https://api.deezer.com/album/43/image';
  const context = await createTestContext({ fetchImpl: async (url, options) => {
    const target = String(url);
    requests.push(target);
    assert.equal(options.redirect, 'manual');
    if (target === redirected) return Response.redirect(artwork);
    if (target === blocked) return Response.redirect('https://127.0.0.1/');
    if (target === artwork) return new Response(image, { headers: { 'Content-Type': 'image/jpeg' } });
    throw new Error(`Unexpected artwork request: ${target}`);
  } });
  t.after(() => context.cleanup());
  const agent = context.agent();
  await agent.get('/search/artwork').query({ url: artwork }).expect(401);
  await register(agent).expect(201);
  const cover = await agent.get('/search/artwork').query({ url: redirected.replace('https:', 'http:') })
    .expect(200).expect('Content-Type', /image\/jpeg/).expect('Cache-Control', 'private, max-age=900');
  assert.deepEqual(cover.body, image);
  await agent.get('/search/artwork').query({ url: redirected }).expect(200);
  await agent.get('/search/artwork').query({ url: 'https://dzcdn.net.example.org/image.jpg' }).expect(400);
  await agent.get('/search/artwork').query({ url: blocked }).expect(400);
  assert.deepEqual(requests, [redirected, artwork, blocked]);
});

test('Spotify is preferred when configured and provider rate limits fall back gracefully', async (t) => {
  let spotifyAvailable = true;
  let authorization;
  const fetchImpl = async (url, init) => {
    const target = String(url);
    if (target.startsWith('https://api.spotify.com')) {
      authorization = init.headers.Authorization;
      if (!spotifyAvailable) return jsonResponse({ error: 'limited' }, 429);
      return jsonResponse({
        tracks: { items: [{
          id: 'abc', name: 'Spotify Song', duration_ms: 200000,
          artists: [{ name: 'Artist A' }, { name: 'Artist B' }],
          album: { name: 'Spotify Album', images: [{ url: 'https://images.test/spotify.jpg' }] },
        }] },
      });
    }
    if (target.startsWith('https://api.deezer.com')) {
      return jsonResponse({ data: [{
        id: 9, title: 'Deezer Song', duration: 190,
        artist: { name: 'Deezer Artist' }, album: { title: 'Deezer Album', cover: 'https://images.test/deezer.jpg' },
      }] });
    }
    throw new Error(`Unexpected URL: ${target}`);
  };
  const context = await createTestContext({ fetchImpl, spotifyApiKey: 'test-token' });
  t.after(() => context.cleanup());
  const agent = context.agent();
  await register(agent, 'spotify-user');

  const preferred = await agent.get('/search?q=preferred').expect(200);
  assert.equal(preferred.body.results[0].source, 'spotify');
  assert.equal(preferred.body.results[0].artist, 'Artist A, Artist B');
  assert.equal(authorization, 'Bearer test-token');

  spotifyAvailable = false;
  const fallback = await agent.get('/search?q=fallback').expect(200);
  assert.equal(fallback.body.results[0].source, 'deezer');
  assert.equal(fallback.body.results[0].externalId, 'deezer-9');
});
