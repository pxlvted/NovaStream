const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { HttpError } = require('./httpError');

class LruCache {
  constructor(maxItems) {
    this.maxItems = maxItems;
    this.entries = new Map();
  }

  get size() {
    return this.entries.size;
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    entry.lastUsed = Date.now();
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    this.entries.delete(key);
    this.entries.set(key, { value, lastUsed: Date.now() });
    while (this.entries.size > this.maxItems) {
      this.entries.delete(this.entries.keys().next().value);
    }
  }

  delete(key) {
    return this.entries.delete(key);
  }

  evict(count) {
    let evicted = 0;
    while (evicted < count && this.entries.size) {
      this.entries.delete(this.entries.keys().next().value);
      evicted += 1;
    }
    return evicted;
  }

  pruneOlderThan(timestamp) {
    let pruned = 0;
    for (const [key, entry] of this.entries) {
      if (entry.lastUsed < timestamp) {
        this.entries.delete(key);
        pruned += 1;
      }
    }
    return pruned;
  }
}

const IMAGE_TYPES = {
  'image/jpeg': { extension: '.jpg', contentType: 'image/jpeg' },
  'image/png': { extension: '.png', contentType: 'image/png' },
  'image/webp': { extension: '.webp', contentType: 'image/webp' },
  'image/gif': { extension: '.gif', contentType: 'image/gif' },
};

class CacheManager {
  constructor({ config, storageManager, fetchImpl = global.fetch }) {
    this.config = config;
    this.storageManager = storageManager;
    this.fetch = fetchImpl;
    this.metadata = new LruCache(config.cacheMetadataItems);
    this.covers = new LruCache(config.cacheCoverItems);
  }

  getMetadata(key) {
    return this.metadata.get(key);
  }

  setMetadata(key, value) {
    this.metadata.set(key, value);
    this.evictUnderPressure();
    return value;
  }

  evictUnderPressure() {
    if (this.storageManager.isNearCap()) {
      this.metadata.evict(Math.max(1, Math.ceil(this.metadata.size * 0.25)));
      this.covers.evict(Math.max(1, Math.ceil(this.covers.size * 0.25)));
    }
  }

  async fetchCover(url) {
    if (!url) return null;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:') return null;

    const response = await this.fetch(parsed, {
      signal: AbortSignal.timeout(10000),
      headers: { Accept: 'image/*' },
    });
    if (!response.ok) throw new HttpError(502, `Album cover request failed (${response.status})`);

    const contentType = (response.headers.get('content-type') || '').split(';')[0].toLowerCase();
    const image = IMAGE_TYPES[contentType];
    if (!image) throw new HttpError(502, 'Album cover response was not a supported image');

    const declaredSize = Number(response.headers.get('content-length') || 0);
    if (declaredSize > 5 * 1024 * 1024) throw new HttpError(413, 'Album cover is too large');
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > 5 * 1024 * 1024) {
      throw new HttpError(413, 'Album cover is empty or too large');
    }

    const fileName = `${crypto.createHash('sha256').update(url).digest('hex').slice(0, 32)}${image.extension}`;
    return {
      buffer,
      contentType: image.contentType,
      fileName,
      absolutePath: path.join(this.config.coversDir, fileName),
    };
  }

  cacheCover(absolutePath, cover) {
    if (!absolutePath || !cover) return;
    this.covers.set(absolutePath, { buffer: cover.buffer, contentType: cover.contentType });
    this.evictUnderPressure();
  }

  async getCover(coverPath) {
    if (!coverPath) return null;
    const absolutePath = this.storageManager.resolveStoredPath(coverPath, this.config.coversDir);
    const cached = this.covers.get(absolutePath);
    if (cached) return cached;

    try {
      const buffer = await fs.readFile(absolutePath);
      if (buffer.length > 10 * 1024 * 1024) return { buffer, contentType: this.contentTypeFor(absolutePath) };
      const cover = { buffer, contentType: this.contentTypeFor(absolutePath) };
      this.covers.set(absolutePath, cover);
      this.evictUnderPressure();
      return cover;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  contentTypeFor(filePath) {
    const extension = path.extname(filePath).toLowerCase();
    return Object.values(IMAGE_TYPES).find((image) => image.extension === extension)?.contentType || 'application/octet-stream';
  }

  prune(ttlMinutes) {
    const cutoff = Date.now() - ttlMinutes * 60 * 1000;
    return {
      metadata: this.metadata.pruneOlderThan(cutoff),
      covers: this.covers.pruneOlderThan(cutoff),
    };
  }
}

module.exports = { CacheManager, LruCache };
