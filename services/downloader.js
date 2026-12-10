const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { addLog, toSqlDate } = require('../db/database');
const { HttpError } = require('./httpError');

function sanitizeFilename(value, fallback = 'song') {
  return String(value ?? '').normalize('NFKD').replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').slice(0, 80) || fallback;
}

class Downloader {
  constructor({ config, db, storageManager, cacheManager, musicSearch, runner = null }) {
    this.config = config;
    this.db = db;
    this.storage = storageManager;
    this.cache = cacheManager;
    this.musicSearch = musicSearch;
    this.runner = runner || this.runYtDlp.bind(this);
  }

  updateProgress(songId, progress, message = null) {
    this.db.prepare(`
      UPDATE downloads SET progress = ?, message = COALESCE(?, message), updated_at = CURRENT_TIMESTAMP
      WHERE song_id = ? AND status = 'downloading'
    `).run(Math.max(0, Math.min(95, progress)), message, songId);
  }

  async runYtDlp({ query, outputPath, onProgress }) {
    const outputTemplate = `${outputPath.slice(0, -path.extname(outputPath).length)}.%(ext)s`;
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--newline',
      '--socket-timeout', '30',
      '--retries', '2',
      '--format', 'bestaudio/best',
      '--extract-audio',
      '--audio-format', 'mp3',
      '--audio-quality', '0',
      '--output', outputTemplate,
    ];
    if (this.config.ffmpegPath) args.push('--ffmpeg-location', this.config.ffmpegPath);
    if (this.config.ytDlpJsRuntime) args.push('--js-runtimes', this.config.ytDlpJsRuntime);
    args.push(`ytsearch1:${query}`);

    await new Promise((resolve, reject) => {
      const child = spawn(this.config.ytDlpPath, args, { windowsHide: true });
      let outputTail = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        child.kill();
        const error = new HttpError(504, 'Audio download timed out');
        error.reason = 'DOWNLOAD_TIMEOUT';
        finish(error);
      }, this.config.downloadTimeoutMs);

      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error); else resolve();
      };

      const consumeOutput = (chunk) => {
        const text = chunk.toString();
        outputTail = `${outputTail}${text}`.slice(-5000);
        const matches = [...text.matchAll(/\[download\]\s+(\d+(?:\.\d+)?)%/g)];
        if (matches.length) onProgress(Number(matches.at(-1)[1]));
      };
      child.stdout.on('data', consumeOutput);
      child.stderr.on('data', consumeOutput);
      child.on('error', (error) => {
        if (error.code === 'ENOENT') {
          const toolError = new HttpError(503, 'yt-dlp is not installed or is not on PATH. Install yt-dlp and ffmpeg to enable downloads.');
          toolError.reason = 'DOWNLOAD_TOOL_MISSING';
          finish(toolError);
        } else {
          finish(error);
        }
      });
      child.on('close', (code) => {
        if (code === 0) return finish();
        const unavailable = /unavailable|private video|not found|no video formats|copyright|sign in/i.test(outputTail);
        const error = new HttpError(
          unavailable ? 422 : 502,
          unavailable ? 'No accessible audio source was found for this song' : 'yt-dlp could not download this song',
        );
        error.reason = unavailable ? 'MEDIA_UNAVAILABLE' : 'DOWNLOAD_FAILED';
        finish(error);
      });
    });
  }

  async run(songId) {
    const song = this.db.prepare('SELECT * FROM songs WHERE id = ?').get(songId);
    if (!song || song.status !== 'downloading') return;
    const tempPath = path.join(this.config.tempDir, `${songId}-${crypto.randomUUID()}.mp3`);

    try {
      await this.storage.assertCapacity(1);
      const original = {
        songName: song.title,
        artist: song.artist,
        album: song.album,
        durationSeconds: song.duration_seconds,
        albumCoverUrl: song.cover_url || null,
      };
      const enriched = await this.musicSearch.enrichWithSpotify(original);
      this.db.prepare('UPDATE songs SET title = ?, artist = ?, album = ?, duration_seconds = ? WHERE id = ?')
        .run(enriched.songName, enriched.artist, enriched.album, enriched.durationSeconds, songId);

      const query = `${enriched.songName} ${enriched.artist} audio`;
      const audioPromise = this.runner({
        query,
        outputPath: tempPath,
        song: enriched,
        onProgress: (progress) => this.updateProgress(songId, progress),
      });
      const coverPromise = enriched.albumCoverUrl
        ? this.cache.fetchCover(enriched.albumCoverUrl)
        : Promise.resolve(null);
      const [audioResult, coverResult] = await Promise.allSettled([audioPromise, coverPromise]);
      if (audioResult.status === 'rejected') throw audioResult.reason;
      const cover = coverResult.status === 'fulfilled' ? coverResult.value : null;
      if (coverResult.status === 'rejected') {
        addLog(this.db, songId, 'cover_failed', coverResult.reason.message);
      }

      this.updateProgress(songId, 95, 'Saving to library…');
      const artistDirectory = sanitizeFilename(enriched.artist, 'artist');
      const albumDirectory = sanitizeFilename(enriched.album, 'album');
      const songFilename = sanitizeFilename(enriched.songName);
      let audioDestination = path.join(this.config.audioDir, artistDirectory, albumDirectory, `${songFilename}.mp3`);
      try {
        await fs.access(audioDestination);
        audioDestination = path.join(
          this.config.audioDir,
          artistDirectory,
          albumDirectory,
          `${songFilename}-${songId}.mp3`,
        );
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      const committed = await this.storage.commitDownload({ audioTempPath: tempPath, audioDestination, cover });
      const now = toSqlDate();
      const filePath = audioDestination;
      const coverPath = committed.cover?.absolutePath || null;

      this.db.transaction(() => {
        this.db.prepare(`
          UPDATE songs SET title = ?, artist = ?, album = ?, duration_seconds = ?, file_path = ?,
            file_size_bytes = ?, cover_path = ?, status = 'completed', downloaded_at = ?, last_accessed = ?
          WHERE id = ?
        `).run(enriched.songName, enriched.artist, enriched.album, enriched.durationSeconds,
          filePath, committed.fileSize, coverPath, now, now, songId);
        this.db.prepare(`
          UPDATE downloads SET status = 'completed', progress = 100, message = 'Ready to play',
            error_code = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE song_id = ? AND status = 'downloading'
        `).run(songId);
        addLog(this.db, songId, 'completed', 'Audio saved to local storage');
      })();
      this.cache.cacheCover(coverPath, cover);
    } catch (error) {
      const status = error.reason === 'MEDIA_UNAVAILABLE' ? 'unavailable' : 'failed';
      const message = error.message || 'Download failed unexpectedly';
      this.db.transaction(() => {
        this.db.prepare('UPDATE songs SET status = ?, file_path = NULL, file_size_bytes = 0 WHERE id = ?')
          .run(status, songId);
        this.db.prepare(`
          UPDATE downloads SET status = ?, message = ?, error_code = ?, updated_at = CURRENT_TIMESTAMP
          WHERE song_id = ? AND status = 'downloading'
        `).run(status, message, Number.isInteger(error.status) ? error.status : 500, songId);
        addLog(this.db, songId, status, message);
      })();
      if (!error.status || error.status >= 500 && error.status !== 507 && error.reason !== 'DOWNLOAD_TOOL_MISSING') {
        console.error(`Download ${songId} failed:`, error);
      }
    } finally {
      await fs.rm(tempPath, { force: true }).catch(() => {});
    }
  }
}

module.exports = { Downloader, sanitizeFilename };
