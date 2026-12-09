const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { catchAsync, ensureFavoritesPlaylist, parseId, requireAuth } = require('./helpers');
const { HttpError } = require('../services/httpError');

const SOURCES = new Set(['deezer', 'itunes', 'spotify', 'youtube', 'musicbrainz']);
const MAX_PLAYLIST_COVER_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = new Map([
  ['image/jpeg', { extension: 'jpg', matches: (buffer) => buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff }],
  ['image/png', { extension: 'png', matches: (buffer) => buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) }],
  ['image/webp', { extension: 'webp', matches: (buffer) => buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP' }],
]);

function playlistCoverUrl(playlist) {
  if (playlist.name.trim().toLowerCase() === 'favorites') return '/images/favorites.jpg';
  if (!playlist.cover_path) return null;
  const version = encodeURIComponent(path.basename(playlist.cover_path));
  return `/playlists/${playlist.id}/cover?v=${version}`;
}

function playlistForUser(db, userId, playlistId) {
  const playlist = db.prepare(`
    SELECT id, name, description, cover_path, created_at, updated_at
    FROM playlists
    WHERE id = ? AND user_id = ?
  `).get(playlistId, userId);
  if (!playlist) throw new HttpError(404, 'Playlist not found');
  return playlist;
}

function validateTrack(body) {
  const text = (value, max) => typeof value === 'string' && value.trim()
    ? value.trim().slice(0, max)
    : null;
  const title = text(body?.songName || body?.title, 300);
  const artist = text(body?.artist, 300);
  const externalId = text(body?.externalId, 200);
  const source = text(body?.source, 30);
  if (!title || !artist || !externalId || !SOURCES.has(source)) {
    throw new HttpError(400, 'Song title, artist, externalId, and a supported source are required');
  }

  const coverUrl = text(body?.albumCoverUrl || body?.coverUrl, 2000);
  if (coverUrl) {
    try {
      if (new URL(coverUrl).protocol !== 'https:') throw new Error('Invalid protocol');
    } catch {
      throw new HttpError(400, 'Album cover URL must use HTTPS');
    }
  }

  const duration = Number(body?.durationSeconds);
  return {
    title,
    artist,
    externalId,
    source,
    album: text(body?.album, 500),
    durationSeconds: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : null,
    coverUrl,
  };
}

function serializeTrack(track) {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    externalId: track.external_id,
    source: track.source,
    durationSeconds: track.duration_seconds,
    coverUrl: track.song_cover_path ? `/covers/${track.song_id}` : track.cover_url,
    addedAt: track.added_at,
    songId: track.song_id,
    songStatus: track.song_status,
    downloaded: track.song_status === 'completed',
    progress: track.song_progress || 0,
    downloadId: track.download_id || null,
  };
}

module.exports = function createPlaylistsRouter({ db, storage, spotifyService, catalog, searchLimiter }) {
  const router = express.Router();
  router.use(requireAuth);

  router.get('/', (req, res) => {
    ensureFavoritesPlaylist(db, req.user.id);
    const playlists = db.prepare(`
      SELECT p.id, p.name, p.description, p.cover_path, p.created_at, p.updated_at,
        COUNT(pt.id) AS track_count,
        (SELECT pt2.title FROM playlist_tracks pt2 WHERE pt2.playlist_id = p.id ORDER BY pt2.added_at, pt2.id LIMIT 1) AS first_title,
        (SELECT pt2.cover_url FROM playlist_tracks pt2 WHERE pt2.playlist_id = p.id ORDER BY pt2.added_at, pt2.id LIMIT 1) AS cover_url,
        (SELECT s.id FROM playlist_tracks pt2
          JOIN songs s ON s.external_id = pt2.external_id AND s.source = pt2.source
          JOIN user_songs us ON us.song_id = s.id AND us.user_id = p.user_id
          WHERE pt2.playlist_id = p.id AND s.status = 'completed'
          ORDER BY pt2.added_at, pt2.id LIMIT 1) AS cover_song_id
      FROM playlists p
      LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
      WHERE p.user_id = ?
      GROUP BY p.id
      ORDER BY p.created_at DESC, p.id DESC
    `).all(req.user.id);
    res.json({
      playlists: playlists.map((playlist) => ({
        id: playlist.id,
        name: playlist.name,
        description: playlist.description,
        trackCount: playlist.track_count,
        coverUrl: playlistCoverUrl(playlist)
          || (playlist.cover_song_id ? `/covers/${playlist.cover_song_id}` : playlist.cover_url),
        firstTrack: playlist.first_title,
        createdAt: playlist.created_at,
      })),
    });
  });

  router.post('/', catchAsync(async (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (name.length < 1 || name.length > 60) {
      throw new HttpError(400, 'Playlist name must be between 1 and 60 characters');
    }
    if (name.toLowerCase() === 'favorites') {
      throw new HttpError(409, 'The Favorites playlist is created automatically');
    }
    try {
      const result = db.prepare('INSERT INTO playlists (user_id, name) VALUES (?, ?)').run(req.user.id, name);
      res.status(201).json({
        playlist: {
          id: Number(result.lastInsertRowid),
          name,
          description: 'A playlist made for your listening.',
          coverUrl: null,
          trackCount: 0,
        },
      });
    } catch (error) {
      if (String(error.code).startsWith('SQLITE_CONSTRAINT_UNIQUE')) {
        throw new HttpError(409, 'You already have a playlist with that name');
      }
      throw error;
    }
  }));

  function saveImportedPlaylist(userId, imported, copyAlbum = false) {
    let name = imported.name;
    let result;
    try {
      result = db.transaction(() => {
        if (copyAlbum) {
          const exists = db.prepare('SELECT 1 FROM playlists WHERE user_id = ? AND name = ?');
          let copy = 1;
          while (name.toLowerCase() === 'favorites' || exists.get(userId, name)) {
            const suffix = ` (${++copy})`;
            name = imported.name.slice(0, 60 - suffix.length) + suffix;
          }
        }
        const playlistResult = db.prepare(`
          INSERT INTO playlists (user_id, name) VALUES (?, ?)
        `).run(userId, name);
        const playlistId = Number(playlistResult.lastInsertRowid);
        const insertTrack = db.prepare(`
          INSERT INTO playlist_tracks
            (playlist_id, external_id, source, title, artist, album, duration_seconds, cover_url)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        let trackCount = 0;
        const seen = new Set();
        for (const track of imported.tracks) {
          if (!copyAlbum) {
            const key = `${track.source}:${track.externalId}`;
            if (seen.has(key)) continue;
            seen.add(key);
          }
          trackCount += insertTrack.run(playlistId, track.externalId, track.source, track.title,
            track.artist, track.album, track.durationSeconds, track.coverUrl).changes;
        }
        return { id: playlistId, trackCount };
      }).immediate();
    } catch (error) {
      if (String(error.code).startsWith('SQLITE_CONSTRAINT_UNIQUE')) {
        throw new HttpError(409, `You already have a playlist named “${imported.name}”`);
      }
      throw error;
    }

    return { ...result, name, description: 'A playlist made for your listening.', coverUrl: imported.tracks[0].coverUrl };
  }

  router.post('/import/spotify', catchAsync(async (req, res) => {
    if (typeof req.body?.url !== 'string' || req.body.url.length > 1000) {
      throw new HttpError(400, 'Enter a valid Spotify playlist link');
    }
    const imported = await spotifyService.importPublicPlaylist(req.body.url.trim());
    if (imported.name.toLowerCase() === 'favorites') imported.name = 'Favorites (Spotify)';
    res.status(201).json({ playlist: saveImportedPlaylist(req.user.id, imported) });
  }));

  router.post('/import/album', searchLimiter, catchAsync(async (req, res) => {
    const album = await catalog.detail('album', req.body?.source, String(req.body?.id));
    if (!album.tracks.length) throw new HttpError(422, 'This album has no available tracks');
    if (album.incomplete && req.body?.availableTracksOnly !== true) {
      throw new HttpError(422, 'The full album track list is unavailable');
    }
    const imported = { name: album.name.trim().slice(0, 60), tracks: album.tracks.map(validateTrack) };
    res.status(201).json({ playlist: saveImportedPlaylist(req.user.id, imported, true) });
  }));

  router.patch('/:playlistId', catchAsync(async (req, res) => {
    const playlistId = parseId(req.params.playlistId, 'playlist id');
    const playlist = playlistForUser(db, req.user.id, playlistId);
    if (playlist.name.trim().toLowerCase() === 'favorites') {
      throw new HttpError(403, 'The Favorites playlist name and description cannot be changed');
    }
    const updates = [];
    const values = [];

    if (Object.hasOwn(req.body || {}, 'name')) {
      const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
      if (name.length < 1 || name.length > 60) {
        throw new HttpError(400, 'Playlist name must be between 1 and 60 characters');
      }
      if (name.toLowerCase() === 'favorites') {
        throw new HttpError(409, 'The Favorites playlist name is reserved');
      }
      updates.push('name = ?');
      values.push(name);
    }

    if (Object.hasOwn(req.body || {}, 'description')) {
      const description = typeof req.body.description === 'string' ? req.body.description.trim() : null;
      if (description === null || description.length > 300) {
        throw new HttpError(400, 'Playlist description must be 300 characters or fewer');
      }
      updates.push('description = ?');
      values.push(description);
    }

    if (!updates.length) throw new HttpError(400, 'Provide a playlist name or description to update');

    try {
      db.prepare(`
        UPDATE playlists
        SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND user_id = ?
      `).run(...values, playlistId, req.user.id);
    } catch (error) {
      if (String(error.code).startsWith('SQLITE_CONSTRAINT_UNIQUE')) {
        throw new HttpError(409, 'You already have a playlist with that name');
      }
      throw error;
    }

    const updated = playlistForUser(db, req.user.id, playlistId);
    res.json({
      playlist: {
        id: updated.id,
        name: updated.name,
        description: updated.description,
        coverUrl: playlistCoverUrl(updated),
        createdAt: updated.created_at,
      },
    });
  }));

  router.put('/:playlistId/cover', express.raw({
    type: [...IMAGE_TYPES.keys()],
    limit: MAX_PLAYLIST_COVER_BYTES,
  }), catchAsync(async (req, res) => {
    const playlistId = parseId(req.params.playlistId, 'playlist id');
    const previous = playlistForUser(db, req.user.id, playlistId);
    if (previous.name.trim().toLowerCase() === 'favorites') {
      throw new HttpError(403, 'The Favorites playlist image cannot be changed');
    }
    const contentType = (req.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const imageType = IMAGE_TYPES.get(contentType);
    const image = req.body;
    if (!Buffer.isBuffer(image) || !image.length || image.length > MAX_PLAYLIST_COVER_BYTES
        || !imageType?.matches(image)) {
      throw new HttpError(400, 'Upload a valid JPEG, PNG, or WebP image (maximum 5 MB)');
    }

    const reservation = await storage.reserve(image.length);
    const fileName = `playlist-${playlistId}-${crypto.randomUUID()}.${imageType.extension}`;
    const absolutePath = path.join(storage.config.coversDir, fileName);
    const storedPath = path.relative(storage.config.rootDir, absolutePath);
    let fileCreated = false;
    try {
      await fs.writeFile(absolutePath, image, { flag: 'wx' });
      fileCreated = true;
      db.prepare(`
        UPDATE playlists SET cover_path = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND user_id = ?
      `).run(storedPath, playlistId, req.user.id);
    } catch (error) {
      if (fileCreated) await fs.rm(absolutePath, { force: true });
      throw error;
    } finally {
      storage.release(reservation);
    }

    if (previous.cover_path && previous.cover_path !== storedPath) {
      const stillReferenced = db.prepare('SELECT 1 FROM playlists WHERE cover_path = ? LIMIT 1').get(previous.cover_path);
      if (!stillReferenced) {
        try {
          await storage.removeStoredFile(previous.cover_path, storage.config.coversDir);
        } catch (error) {
          console.error('Failed to remove replaced playlist cover:', error);
        }
      }
    }

    const updated = playlistForUser(db, req.user.id, playlistId);
    res.status(201).json({
      playlist: {
        id: updated.id,
        name: updated.name,
        description: updated.description,
        coverUrl: playlistCoverUrl(updated),
      },
    });
  }));

  router.get('/:playlistId/cover', catchAsync(async (req, res) => {
    const playlistId = parseId(req.params.playlistId, 'playlist id');
    const playlist = playlistForUser(db, req.user.id, playlistId);
    if (!playlist.cover_path) throw new HttpError(404, 'Playlist image not found');
    const filePath = storage.resolveStoredPath(playlist.cover_path, storage.config.coversDir);
    let image;
    try {
      image = await fs.readFile(filePath);
    } catch (error) {
      if (error.code === 'ENOENT') throw new HttpError(404, 'Playlist image not found');
      throw error;
    }
    const contentType = `image/${path.extname(filePath).slice(1)}`;
    res.set({
      'Content-Type': contentType === 'image/jpg' ? 'image/jpeg' : contentType,
      'Content-Length': image.length,
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    });
    res.send(image);
  }));

  router.get('/:playlistId', (req, res) => {
    const playlistId = parseId(req.params.playlistId, 'playlist id');
    const playlist = playlistForUser(db, req.user.id, playlistId);
    const tracks = db.prepare(`
      SELECT pt.*,
        s.id AS song_id,
        s.status AS song_status,
        s.cover_path AS song_cover_path,
        d.id AS download_id,
        d.progress AS song_progress
      FROM playlist_tracks pt
      LEFT JOIN songs s ON s.external_id = pt.external_id AND s.source = pt.source
        AND EXISTS (SELECT 1 FROM user_songs us WHERE us.song_id = s.id AND us.user_id = ?)
      LEFT JOIN downloads d ON d.id = (
        SELECT d2.id FROM downloads d2
        WHERE d2.song_id = s.id AND d2.user_id = ?
        ORDER BY d2.id DESC LIMIT 1
      )
      WHERE pt.playlist_id = ?
      ORDER BY pt.added_at, pt.id
    `).all(req.user.id, req.user.id, playlistId);
    res.json({
      playlist: {
        id: playlist.id,
        name: playlist.name,
        description: playlist.description,
        coverUrl: playlistCoverUrl(playlist),
        createdAt: playlist.created_at,
      },
      tracks: tracks.map(serializeTrack),
    });
  });

  router.post('/:playlistId/tracks', catchAsync(async (req, res) => {
    const playlistId = parseId(req.params.playlistId, 'playlist id');
    playlistForUser(db, req.user.id, playlistId);
    const track = validateTrack(req.body);
    const result = db.prepare(`
      INSERT INTO playlist_tracks
        (playlist_id, external_id, source, title, artist, album, duration_seconds, cover_url)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND source = ? AND external_id = ?)
    `).run(playlistId, track.externalId, track.source, track.title, track.artist,
      track.album, track.durationSeconds, track.coverUrl, playlistId, track.source, track.externalId);
    if (result.changes) {
      db.prepare('UPDATE playlists SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(playlistId);
    }
    const saved = db.prepare(`
      SELECT id, external_id, source, title, artist, album, duration_seconds, cover_url, added_at
      FROM playlist_tracks WHERE playlist_id = ? AND source = ? AND external_id = ?
    `).get(playlistId, track.source, track.externalId);
    res.status(result.changes ? 201 : 200).json({ track: saved, alreadyAdded: !result.changes });
  }));

  router.delete('/:playlistId/tracks/:trackId', (req, res) => {
    const playlistId = parseId(req.params.playlistId, 'playlist id');
    const trackId = parseId(req.params.trackId, 'track id');
    playlistForUser(db, req.user.id, playlistId);
    const result = db.prepare('DELETE FROM playlist_tracks WHERE id = ? AND playlist_id = ?').run(trackId, playlistId);
    if (!result.changes) throw new HttpError(404, 'Track not found in this playlist');
    db.prepare('UPDATE playlists SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(playlistId);
    res.json({ success: true });
  });

  router.delete('/:playlistId', (req, res) => {
    const playlistId = parseId(req.params.playlistId, 'playlist id');
    const playlist = playlistForUser(db, req.user.id, playlistId);
    if (playlist.name.trim().toLowerCase() === 'favorites') {
      throw new HttpError(403, 'The Favorites playlist cannot be deleted');
    }
    db.prepare('DELETE FROM playlists WHERE id = ? AND user_id = ?').run(playlistId, req.user.id);
    res.json({ success: true });
  });

  return router;
};
