const fs = require('node:fs/promises');
const path = require('node:path');
const { toSqlDate } = require('../db/database');
const { HttpError } = require('./httpError');

class StorageManager {
  constructor(config, db) {
    this.config = config;
    this.db = db;
    this.reservations = new Map();
    this.lastUsage = null;
    this.reservationQueue = Promise.resolve();
  }

  async initialize() {
    await Promise.all([
      fs.mkdir(this.config.audioDir, { recursive: true }),
      fs.mkdir(this.config.coversDir, { recursive: true }),
      fs.mkdir(this.config.tempDir, { recursive: true }),
    ]);
  }

  resolveStoredPath(storedPath, expectedDirectory) {
    const absolutePath = path.isAbsolute(storedPath)
      ? path.resolve(storedPath)
      : path.resolve(this.config.rootDir, storedPath);
    const directory = path.resolve(expectedDirectory);
    if (absolutePath !== directory && !absolutePath.startsWith(`${directory}${path.sep}`)) {
      throw new HttpError(400, 'Invalid stored file path');
    }
    return absolutePath;
  }

  async directoryUsage(directory) {
    let bytes = 0;
    let fileCount = 0;
    const directories = [directory];

    while (directories.length) {
      const currentDirectory = directories.pop();
      let entries = [];
      try {
        entries = await fs.readdir(currentDirectory, { withFileTypes: true });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        continue;
      }

      for (const entry of entries) {
        if (entry.name === '.gitkeep') continue;
        const entryPath = path.join(currentDirectory, entry.name);
        if (entry.isDirectory()) {
          directories.push(entryPath);
        } else if (entry.isFile()) {
          const stat = await fs.stat(entryPath);
          bytes += stat.size;
          fileCount += 1;
        }
      }
    }
    return { bytes, fileCount };
  }

  async getUsage() {
    const [audio, covers] = await Promise.all([
      this.directoryUsage(this.config.audioDir),
      this.directoryUsage(this.config.coversDir),
    ]);
    const reservedBytes = [...this.reservations.values()].reduce((sum, size) => sum + size, 0);
    const usedBytes = audio.bytes + covers.bytes;
    this.lastUsage = usedBytes;
    return {
      usedBytes,
      audioBytes: audio.bytes,
      coverBytes: covers.bytes,
      fileCount: audio.fileCount + covers.fileCount,
      reservedBytes,
      maxBytes: this.config.maxStorageBytes,
      availableBytes: Math.max(0, this.config.maxStorageBytes - usedBytes - reservedBytes),
      percentUsed: Math.min(100, (usedBytes / this.config.maxStorageBytes) * 100),
    };
  }

  isNearCap() {
    return this.lastUsage !== null
      && this.lastUsage / this.config.maxStorageBytes >= this.config.storageCleanupThresholdPercent / 100;
  }

  async reserve(bytes) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('Invalid storage reservation');
    const reservation = this.reservationQueue.then(() => this.reserveAvailable(bytes));
    this.reservationQueue = reservation.catch(() => {});
    return reservation;
  }

  async reserveAvailable(bytes) {
    let usage = await this.getUsage();
    const cleanupThresholdBytes = this.config.maxStorageBytes * this.config.storageCleanupThresholdPercent / 100;
    const projectedUsageBytes = usage.usedBytes + usage.reservedBytes + bytes;
    if (projectedUsageBytes >= cleanupThresholdBytes) {
      await this.cleanup({ projectedUsageBytes });
      usage = await this.getUsage();
    }
    if (usage.usedBytes + usage.reservedBytes + bytes > this.config.maxStorageBytes) {
      throw new HttpError(507, `Storage limit of ${this.config.maxStorageMb} MB would be exceeded`);
    }
    const token = Symbol('storage-reservation');
    this.reservations.set(token, bytes);
    return token;
  }

  release(token) {
    if (token) this.reservations.delete(token);
  }

  async assertCapacity(bytes = 0) {
    const token = await this.reserve(bytes);
    this.release(token);
  }

  async commitDownload({ audioTempPath, audioDestination, cover }) {
    this.resolveStoredPath(audioTempPath, this.config.tempDir);
    this.resolveStoredPath(audioDestination, this.config.audioDir);
    if (cover) this.resolveStoredPath(cover.absolutePath, this.config.coversDir);

    const audioStat = await fs.stat(audioTempPath);
    if (!audioStat.isFile() || audioStat.size === 0) {
      throw new HttpError(502, 'The downloaded audio file is empty');
    }

    let coverExists = false;
    if (cover) {
      try {
        coverExists = (await fs.stat(cover.absolutePath)).isFile();
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }

    const reservation = await this.reserve(audioStat.size + (coverExists ? 0 : cover?.buffer.length || 0));
    let audioCreated = false;
    try {
      try {
        await fs.access(audioDestination);
        throw new HttpError(409, 'This song has already been downloaded');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }

      await fs.mkdir(path.dirname(audioDestination), { recursive: true });
      await fs.rename(audioTempPath, audioDestination);
      audioCreated = true;
      if (cover && !coverExists) {
        try {
          await fs.writeFile(cover.absolutePath, cover.buffer, { flag: 'wx' });
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
      return { fileSize: audioStat.size, cover };
    } catch (error) {
      if (audioCreated) await fs.rm(audioDestination, { force: true }).catch(() => {});
      throw error;
    } finally {
      this.release(reservation);
    }
  }

  async removeStoredFile(storedPath, directory) {
    if (!storedPath) return 0;
    const absolutePath = this.resolveStoredPath(storedPath, directory);
    try {
      const stat = await fs.stat(absolutePath);
      await fs.rm(absolutePath, { force: true });
      return stat.size;
    } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
  }

  async cleanup({ projectedUsageBytes } = {}) {
    const cutoff = toSqlDate(new Date(Date.now() - this.config.cacheTtlMinutes * 60 * 1000));
    const initialUsage = await this.getUsage();
    const cleanupThresholdBytes = this.config.maxStorageBytes * this.config.storageCleanupThresholdPercent / 100;
    const pressureUsageBytes = projectedUsageBytes ?? initialUsage.usedBytes + initialUsage.reservedBytes;
    const underPressure = pressureUsageBytes >= cleanupThresholdBytes;
    const songs = this.db.prepare(`
      SELECT *, COALESCE(last_accessed, downloaded_at, created_at) AS last_used
      FROM songs
      WHERE status != 'downloading'
      ORDER BY last_used, id
    `).all();

    let deletedSongs = 0;
    let deletedCovers = 0;
    let bytesFreed = 0;

    for (const song of songs) {
      const expired = song.last_used && song.last_used < cutoff;
      const needsSpace = underPressure && pressureUsageBytes - bytesFreed >= cleanupThresholdBytes;
      if (!expired && !needsSpace) break;

      bytesFreed += await this.removeStoredFile(song.file_path, this.config.audioDir);
      this.db.prepare('DELETE FROM songs WHERE id = ?').run(song.id);
      deletedSongs += 1;

      if (song.cover_path) {
        const stillReferenced = this.db.prepare('SELECT 1 FROM songs WHERE cover_path = ? LIMIT 1').get(song.cover_path);
        if (!stillReferenced) {
          bytesFreed += await this.removeStoredFile(song.cover_path, this.config.coversDir);
          deletedCovers += 1;
        }
      }
    }

    const referencedCovers = new Set([
      ...this.db.prepare('SELECT cover_path FROM songs WHERE cover_path IS NOT NULL').all(),
      ...this.db.prepare('SELECT cover_path FROM playlists WHERE cover_path IS NOT NULL').all(),
    ].map((row) => this.resolveStoredPath(row.cover_path, this.config.coversDir)));
    const entries = await fs.readdir(this.config.coversDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || entry.name === '.gitkeep') continue;
      const absolutePath = path.join(this.config.coversDir, entry.name);
      if (referencedCovers.has(absolutePath)) continue;
      const stat = await fs.stat(absolutePath);
      if (stat.mtimeMs < Date.now() - this.config.cacheTtlMinutes * 60 * 1000) {
        if (underPressure && pressureUsageBytes - bytesFreed < cleanupThresholdBytes) break;
        await fs.rm(absolutePath);
        bytesFreed += stat.size;
        deletedCovers += 1;
      }
    }

    await this.getUsage();
    return { deletedSongs, deletedCovers, bytesFreed };
  }
}

module.exports = { StorageManager };
