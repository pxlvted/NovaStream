const express = require('express');
const fs = require('node:fs/promises');
const { catchAsync, requireAuth, parseId } = require('./helpers');
const { HttpError } = require('../services/httpError');
const { toSqlDate } = require('../db/database');

const SOURCES = new Set(['deezer', 'itunes', 'spotify', 'youtube', 'musicbrainz']);

function validateSong(body) {
  const text = (value, max = 300) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
  const songName = text(body?.songName || body?.title);
  const artist = text(body?.artist);
  const externalId = text(body?.externalId);
  const source = text(body?.source, 30);
  if (!songName || !artist || !externalId || !SOURCES.has(source)) {
    throw new HttpError(400, 'Valid songName, artist, externalId, and source are required');
  }
  const albumCoverUrl = text(body?.albumCoverUrl, 2000);
  if (albumCoverUrl) {
    try {
      if (new URL(albumCoverUrl).protocol !== 'https:') throw new Error();
    } catch {
      throw new HttpError(400, 'albumCoverUrl must be a valid HTTPS URL');
    }
  }
  const duration = Number(body?.durationSeconds);
  return {
    songName,
    artist,
    album: text(body?.album, 500),
    albumCoverUrl,
    externalId,
    source,
    durationSeconds: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : null,
  };
}

module.exports = function createDownloadRouter({ db, storage, downloader }) {
  const router = express.Router();
  router.use(requireAuth);

  router.post('/', catchAsync(async (req, res) => {
    const input = validateSong(req.body);
    let song = db.prepare('SELECT * FROM songs WHERE source = ? AND external_id = ?').get(input.source, input.externalId);

    if (song?.status === 'completed' && song.file_path) {
      try {
        await fs.access(storage.resolveStoredPath(song.file_path, storage.config.audioDir));
        db.prepare('INSERT OR IGNORE INTO user_songs (user_id, song_id) VALUES (?, ?)').run(req.user.id, song.id);
        db.prepare('UPDATE songs SET last_accessed = CURRENT_TIMESTAMP WHERE id = ?').run(song.id);
        return res.json({ downloadId: null, songId: song.id, status: 'completed', progress: 100, duplicate: true });
      } catch {
        db.prepare("UPDATE songs SET status = 'failed', file_path = NULL, file_size_bytes = 0 WHERE id = ?").run(song.id);
        song = { ...song, status: 'failed' };
      }
    }

    if (song?.status === 'downloading') {
      const active = db.prepare("SELECT id FROM downloads WHERE song_id = ? AND status = 'downloading' ORDER BY id DESC LIMIT 1").get(song.id);
      if (active) {
        db.prepare('INSERT OR IGNORE INTO user_songs (user_id, song_id) VALUES (?, ?)').run(req.user.id, song.id);
        return res.status(202).json({ downloadId: active.id, songId: song.id, status: 'downloading', progress: 0, duplicate: true });
      }
    }

    await storage.assertCapacity(1);

    let songId;
    let downloadId;
    const now = toSqlDate();
    db.transaction(() => {
      if (song) {
        songId = song.id;
        db.prepare(`
          UPDATE songs SET title = ?, artist = ?, album = ?, duration_seconds = ?, cover_url = ?,
            status = 'downloading', file_path = NULL, file_size_bytes = 0, cover_path = NULL, last_accessed = ?
          WHERE id = ?
        `).run(input.songName, input.artist, input.album, input.durationSeconds, input.albumCoverUrl, now, songId);
      } else {
        const result = db.prepare(`
          INSERT INTO songs (external_id, source, title, artist, album, duration_seconds, cover_url,
            status, downloaded_by, last_accessed)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'downloading', ?, ?)
        `).run(input.externalId, input.source, input.songName, input.artist, input.album,
          input.durationSeconds, input.albumCoverUrl, req.user.id, now);
        songId = Number(result.lastInsertRowid);
      }
      db.prepare('INSERT OR IGNORE INTO user_songs (user_id, song_id) VALUES (?, ?)').run(req.user.id, songId);
      const job = db.prepare("INSERT INTO downloads (song_id, user_id, status, message) VALUES (?, ?, 'downloading', 'Preparing download…')")
        .run(songId, req.user.id);
      downloadId = Number(job.lastInsertRowid);
    })();

    setImmediate(() => downloader.run(songId).catch((error) => {
      console.error(`Unexpected download worker error for song ${songId}:`, error);
      db.prepare("UPDATE downloads SET status = 'failed', message = ?, error_code = 500 WHERE song_id = ? AND status = 'downloading'")
        .run('Download worker failed unexpectedly', songId);
    }));
    res.status(202).json({ downloadId, songId, status: 'downloading', progress: 0, duplicate: false });
  }));

  router.get('/status/:id', catchAsync(async (req, res) => {
    const downloadId = parseId(req.params.id, 'download id');
    const job = db.prepare(`
      SELECT d.*, s.title, s.artist, s.album, s.duration_seconds, s.cover_path
      FROM downloads d JOIN songs s ON s.id = d.song_id WHERE d.id = ?
    `).get(downloadId);
    if (!job) throw new HttpError(404, 'Download job not found');
    const inLibrary = db.prepare('SELECT 1 FROM user_songs WHERE user_id = ? AND song_id = ?').get(req.user.id, job.song_id);
    if (job.user_id !== req.user.id && !inLibrary) throw new HttpError(403, 'You cannot access this download');
    res.json({
      downloadId: job.id,
      songId: job.song_id,
      status: job.status,
      progress: job.progress,
      message: job.message,
      errorCode: job.error_code,
      song: {
        id: job.song_id,
        title: job.title,
        artist: job.artist,
        album: job.album,
        durationSeconds: job.duration_seconds,
        coverUrl: job.cover_path ? `/covers/${job.song_id}` : null,
      },
    });
  }));

  return router;
};
