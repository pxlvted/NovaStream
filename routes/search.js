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
    ORDER BY plays DESC
    LIMIT 10
  `).all(userId), (row) => 5 + Math.min(row.plays, 5));

  addSeeds(db.prepare(`
    SELECT MIN(pt.artist) AS artist, COUNT(*) AS track_count
    FROM playlist_tracks pt JOIN playlists p ON p.id = pt.playlist_id
    WHERE p.user_id = ?
    GROUP BY lower(trim(pt.artist))
    ORDER BY track_count DESC
    LIMIT 10
  `).all(userId), (row) => 3 + Math.min(row.track_count, 3));

  return [...scores.values()].sort((first, second) => second.score - first.score).slice(0, 5);
}

module.exports = function createSearchRouter({ db, musicSearch, searchLimiter }) {
  const router = express.Router();
  router.use(requireAuth);

  router.get('/recommendations', searchLimiter, catchAsync(async (req, res) => {
    const seeds = getRecommendationSeeds(db, req.user.id);
    if (!seeds.length) return res.json({ basedOn: [], results: [] });

    const knownTracks = db.prepare(`
      SELECT s.source, s.external_id, s.title, s.artist
      FROM songs s JOIN user_songs us ON us.song_id = s.id
      WHERE us.user_id = ?
      UNION
      SELECT pt.source, pt.external_id, pt.title, pt.artist
      FROM playlist_tracks pt JOIN playlists p ON p.id = pt.playlist_id
      WHERE p.user_id = ?
    `).all(req.user.id, req.user.id);
    const knownIds = new Set(knownTracks.map((track) => `${track.source}:${track.external_id}`));
    const knownNames = new Set(knownTracks.map((track) => `${track.title}::${track.artist}`.trim().toLowerCase()));
    const responses = await Promise.allSettled(
      seeds.map((seed) => musicSearch.search(seed.artist, 25)),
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
        if (knownIds.has(id) || knownNames.has(name) || seenIds.has(id) || seenNames.has(name)) continue;
        seenIds.add(id);
        seenNames.add(name);
        results.push({
          ...track,
          songId: null,
          downloadId: null,
          status: null,
          inLibrary: false,
          downloaded: false,
        });
        if (results.length === 25) break;
      }
      if (results.length === 25) break;
    }
    res.json({ basedOn: seeds.map((seed) => seed.artist), results });
  }));

  router.get('/', searchLimiter, catchAsync(async (req, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (query.length < 2 || query.length > 100) {
      throw new HttpError(400, 'Search query must be between 2 and 100 characters');
    }
    const limit = Math.min(25, Math.max(1, Math.floor(Number(req.query.limit) || 20)));
    const results = await musicSearch.search(query, limit);
    const songStatement = db.prepare(`
      SELECT s.id, s.status,
        EXISTS(SELECT 1 FROM user_songs us WHERE us.song_id = s.id AND us.user_id = ?) AS in_library,
        (SELECT d.id FROM downloads d WHERE d.song_id = s.id AND d.status = 'downloading' ORDER BY d.id DESC LIMIT 1) AS download_id
      FROM songs s WHERE s.source = ? AND s.external_id = ?
    `);

    const enriched = results.map((result) => {
      const local = songStatement.get(req.user.id, result.source, result.externalId);
      return {
        ...result,
        songId: local?.id || null,
        downloadId: local?.download_id || null,
        status: local?.status || null,
        inLibrary: Boolean(local?.in_library),
        downloaded: local?.status === 'completed' && Boolean(local?.in_library),
      };
    });
    res.json({ query, results: enriched });
  }));

  return router;
};
