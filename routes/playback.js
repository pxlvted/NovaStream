const express = require('express');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { catchAsync, requireAuth, parseId } = require('./helpers');
const { HttpError } = require('../services/httpError');

function serializeSong(song) {
  return {
    id: song.id,
    title: song.title,
    artist: song.artist,
    album: song.album,
    durationSeconds: song.duration_seconds,
    externalId: song.external_id,
    source: song.source,
    albumCoverUrl: song.cover_url || null,
    fileSizeBytes: song.file_size_bytes,
    coverUrl: song.cover_path ? `/covers/${song.id}` : null,
    status: song.status,
    downloadedAt: song.downloaded_at,
    lastAccessed: song.last_accessed,
    downloadId: song.download_id || null,
    progress: song.download_progress || 0,
    error: ['failed', 'unavailable'].includes(song.status) ? song.download_message : null,
  };
}

function getLibrarySong(db, userId, songId) {
  return db.prepare(`
    SELECT s.* FROM songs s JOIN user_songs us ON us.song_id = s.id
    WHERE s.id = ? AND us.user_id = ?
  `).get(songId, userId);
}

module.exports = function createPlaybackRouter({ db, storage, cache }) {
  const router = express.Router();

  router.get('/songs', requireAuth, (req, res) => {
    const songs = db.prepare(`
      SELECT s.*,
        (SELECT d.id FROM downloads d WHERE d.song_id = s.id AND d.user_id = ? ORDER BY d.id DESC LIMIT 1) AS download_id,
        (SELECT d.progress FROM downloads d WHERE d.song_id = s.id AND d.user_id = ? ORDER BY d.id DESC LIMIT 1) AS download_progress,
        (SELECT d.message FROM downloads d WHERE d.song_id = s.id AND d.user_id = ? ORDER BY d.id DESC LIMIT 1) AS download_message
      FROM songs s JOIN user_songs us ON us.song_id = s.id
      WHERE us.user_id = ? ORDER BY us.created_at DESC, s.id DESC
    `).all(req.user.id, req.user.id, req.user.id, req.user.id);
    res.json({ songs: songs.map(serializeSong) });
  });

  router.post('/history/:songId', requireAuth, (req, res) => {
    const songId = parseId(req.params.songId, 'song id');
    const song = getLibrarySong(db, req.user.id, songId);
    if (!song || song.status !== 'completed') {
      throw new HttpError(404, 'Song not found in your playable library');
    }

    db.prepare('INSERT INTO listening_history (user_id, song_id) VALUES (?, ?)').run(req.user.id, songId);
    db.prepare(`
      DELETE FROM listening_history
      WHERE user_id = ? AND id NOT IN (
        SELECT id FROM listening_history
        WHERE user_id = ?
        ORDER BY played_at DESC, id DESC
        LIMIT 500
      )
    `).run(req.user.id, req.user.id);
    res.status(201).json({ success: true });
  });

  router.get('/stream/:fileId', requireAuth, catchAsync(async (req, res) => {
    const songId = parseId(req.params.fileId, 'file id');
    const song = getLibrarySong(db, req.user.id, songId);
    if (!song) throw new HttpError(404, 'Song not found in your library');
    if (song.status !== 'completed' || !song.file_path) {
      throw new HttpError(404, song.status === 'unavailable' ? 'This song is unavailable' : 'Audio is not ready for playback');
    }
    const filePath = storage.resolveStoredPath(song.file_path, storage.config.audioDir);
    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch (error) {
      if (error.code === 'ENOENT') {
        db.prepare("UPDATE songs SET status = 'unavailable' WHERE id = ?").run(songId);
        throw new HttpError(404, 'The audio file is missing from local storage');
      }
      throw error;
    }

    db.prepare('UPDATE songs SET last_accessed = CURRENT_TIMESTAMP WHERE id = ?').run(songId);
    res.set({
      'Content-Type': 'audio/mpeg',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-cache',
      'X-Content-Type-Options': 'nosniff',
    });

    let start = 0;
    let end = stat.size - 1;
    if (req.headers.range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
      if (!match || (!match[1] && !match[2])) {
        res.set('Content-Range', `bytes */${stat.size}`);
        throw new HttpError(416, 'Invalid audio range');
      }
      if (!match[1]) {
        const suffix = Number(match[2]);
        start = Math.max(0, stat.size - suffix);
      } else {
        start = Number(match[1]);
        if (match[2]) end = Math.min(Number(match[2]), stat.size - 1);
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= stat.size) {
        res.set('Content-Range', `bytes */${stat.size}`);
        throw new HttpError(416, 'Requested audio range is not satisfiable');
      }
      res.status(206);
      res.set('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    }
    res.set('Content-Length', end - start + 1);
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }));

  router.get('/covers/:songId', requireAuth, catchAsync(async (req, res) => {
    const songId = parseId(req.params.songId, 'song id');
    const song = getLibrarySong(db, req.user.id, songId);
    if (!song) throw new HttpError(404, 'Cover not found');
    const cover = await cache.getCover(song.cover_path);
    if (!cover) throw new HttpError(404, 'Cover not found');
    res.set({
      'Content-Type': cover.contentType,
      'Content-Length': cover.buffer.length,
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    });
    res.send(cover.buffer);
  }));

  return router;
};
