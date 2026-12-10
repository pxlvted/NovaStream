const express = require('express');
const { catchAsync, requireAuth } = require('./helpers');
const { HttpError } = require('../services/httpError');

function getRecommendationSeeds(db, userId) {
  const scores = new Map();
  const addSeeds = (rows, scoreFor) => {
    for (const row of rows) {
      const key = row.artist.trim().toLowerCase();
      const seed = scores.get(key) || { artist: row.artist.trim(), score: 0 };
      seed.score += scoreFor(row);
      scores.set(key, seed);
    }
  };

  addSeeds(db.prepare(`
    SELECT MIN(s.artist) AS artist, COUNT(*) AS plays
    FROM listening_history h JOIN songs s ON s.id = h.song_id
    WHERE h.user_id = ? AND h.played_at >= datetime('now', '-90 days')
    GROUP BY lower(trim(s.artist))
  `).all(userId), (row) => 5 + Math.min(row.plays, 5));

  addSeeds(db.prepare(`
    SELECT MIN(pt.artist) AS artist, COUNT(*) AS track_count
    FROM playlist_tracks pt JOIN playlists p ON p.id = pt.playlist_id
    WHERE p.user_id = ?
    GROUP BY lower(trim(pt.artist))
  `).all(userId), (row) => 3 + Math.min(row.track_count, 3));

  addSeeds(db.prepare(`
    SELECT DISTINCT s.artist
    FROM songs s JOIN user_songs us ON us.song_id = s.id
    WHERE us.user_id = ? AND s.status = 'completed'
  `).all(userId), () => 2);

  // Weighted sampling without replacement keeps favorites likely while rotating artists.
  return [...scores.values()]
    .map((seed) => ({ ...seed, rank: Math.random() ** (1 / seed.score) }))
    .sort((a, b) => b.rank - a.rank).slice(0, 5);
}

module.exports = function createSearchRouter({ db, musicSearch, cache, searchLimiter }) {
  const router = express.Router();
  router.use(requireAuth);

  router.get('/artwork', catchAsync(async (req, res) => {
    const { url } = req.query;
    if (typeof url !== 'string' || url.length > 2048) throw new HttpError(400, 'Invalid artwork URL');
    const cover = await cache.getProviderCover(url);
    res.set('Cache-Control', 'private, max-age=900');
    res.type(cover.contentType).send(cover.buffer);
  }));

  function enrichTracks(results, userId) {
    const songStatement = db.prepare(`
      SELECT s.id, s.status,
        EXISTS(SELECT 1 FROM user_songs us WHERE us.song_id = s.id AND us.user_id = ?) AS in_library,
        (SELECT d.id FROM downloads d WHERE d.song_id = s.id AND d.status = 'downloading' ORDER BY d.id DESC LIMIT 1) AS download_id
      FROM songs s WHERE s.source = ? AND s.external_id = ?
    `);

    return results.map((result) => {
      const local = songStatement.get(userId, result.source, result.externalId);
      return {
        ...result,
        songId: local?.id || null,
        downloadId: local?.download_id || null,
        status: local?.status || null,
        inLibrary: Boolean(local?.in_library),
        downloaded: local?.status === 'completed' && Boolean(local?.in_library),
      };
    });
  }

  router.get('/recommendations', searchLimiter, catchAsync(async (req, res) => {
    const seeds = getRecommendationSeeds(db, req.user.id);
    if (!seeds.length) return res.json({ basedOn: [], results: [] });

    const responses = await Promise.allSettled(
      seeds.map((seed) => musicSearch.search(seed.artist, 50)),
    );
    const failures = responses.filter((response) => response.status === 'rejected');
    if (failures.length === responses.length) {
      if (failures.some((failure) => failure.reason.status === 429)) {
        throw new HttpError(429, 'Music providers are temporarily rate limited. Please try again shortly.');
      }
      throw new HttpError(502, 'Personalized recommendations are temporarily unavailable.');
    }

    const seenIds = new Set();
    const seenNames = new Set();
    const results = [];
    for (const response of responses) {
      if (response.status !== 'fulfilled') continue;
      for (const track of response.value) {
        const id = `${track.source}:${track.externalId}`;
        const name = `${track.songName}::${track.artist}`.trim().toLowerCase();
        if (seenIds.has(id) || seenNames.has(name)) continue;
        seenIds.add(id);
        seenNames.add(name);
        results.push(track);
      }
    }
    for (let i = results.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [results[i], results[j]] = [results[j], results[i]];
    }
    const recent = req.session.discoveryHistory || [];
    const recency = new Map(recent.map((id, index) => [id, index]));
    const rank = (track) => recency.get(track.externalId) ?? -1;
    results.sort((a, b) => rank(a) - rank(b));
    // Keep a second set in reserve even when just one artist returns matches.
    const picks = results.slice(0, Math.min(25, Math.max(1, Math.floor(results.length / 2))));
    const ids = new Set(picks.map((track) => track.externalId));
    req.session.discoveryHistory = [...recent.filter((id) => !ids.has(id)), ...ids].slice(-100);
    res.set('Cache-Control', 'no-store');
    res.json({ basedOn: seeds.map((seed) => seed.artist), results: enrichTracks(picks, req.user.id) });
  }));

  for (const kind of ['artist', 'album']) {
    router.get(`/${kind}s/:source/:id`, searchLimiter, catchAsync(async (req, res) => {
      const detail = await musicSearch.catalog.detail(kind, req.params.source, req.params.id);
      res.json({ ...detail, tracks: enrichTracks(detail.tracks, req.user.id) });
    }));
  }

  router.get('/', searchLimiter, catchAsync(async (req, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (query.length < 2 || query.length > 100) {
      throw new HttpError(400, 'Search query must be between 2 and 100 characters');
    }
    const limit = Math.min(25, Math.max(1, Math.floor(Number(req.query.limit) || 20)));
    const tracks = musicSearch.search(query, limit);
    if (req.query.include !== 'catalog') {
      return res.json({ query, results: enrichTracks(await tracks, req.user.id) });
    }
    const count = Math.min(limit, 6);
    const groups = await Promise.allSettled([tracks, musicSearch.catalog.search('artist', query, count),
      musicSearch.catalog.search('album', query, count)]);
    if (groups.every((group) => group.status === 'rejected')) throw groups[0].reason;
    const [songs, artists, albums] = groups.map((group) => group.value || []);
    const unavailable = ['Songs', 'Artists', 'Albums'].filter((_, i) => groups[i].status === 'rejected');
    res.json({ query, results: enrichTracks(songs, req.user.id), artists, albums, unavailable });
  }));

  return router;
};
