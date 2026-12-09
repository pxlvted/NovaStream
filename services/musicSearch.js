const { HttpError } = require('./httpError');

class MusicSearchService {
  constructor({ config, cacheManager, spotifyService, fetchImpl = global.fetch }) {
    this.config = config;
    this.cache = cacheManager;
    this.spotify = spotifyService;
    this.fetch = fetchImpl;
  }

  async requestJson(url) {
    const response = await this.fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'NovaStream/1.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      throw new HttpError(response.status === 429 ? 429 : 502, `Music provider request failed (${response.status})`);
    }
    return response.json();
  }

  async searchDeezer(query, limit) {
    const url = new URL('https://api.deezer.com/search');
    url.searchParams.set('q', query);
    url.searchParams.set('limit', String(limit));
    const payload = await this.requestJson(url);
    if (payload.error) throw new HttpError(502, 'Deezer returned an error');
    return (payload.data || []).map((track) => ({
      songName: track.title,
      artist: track.artist?.name || 'Unknown artist',
      album: track.album?.title || null,
      albumCoverUrl: track.album?.cover_xl || track.album?.cover_big || track.album?.cover || null,
      durationSeconds: Number.isFinite(track.duration) ? track.duration : null,
      externalId: `deezer-${track.id}`,
      source: 'deezer',
    })).filter((track) => track.songName && track.externalId !== 'deezer-undefined');
  }

  async searchItunes(query, limit) {
    const url = new URL('https://itunes.apple.com/search');
    url.searchParams.set('term', query);
    url.searchParams.set('entity', 'song');
    url.searchParams.set('limit', String(limit));
    const payload = await this.requestJson(url);
    return (payload.results || []).map((track) => ({
      songName: track.trackName || track.collectionName,
      artist: track.artistName || 'Unknown artist',
      album: track.collectionName || null,
      albumCoverUrl: track.artworkUrl100?.replace('100x100', '600x600') || null,
      durationSeconds: track.trackTimeMillis ? Math.round(track.trackTimeMillis / 1000) : null,
      externalId: `itunes-${track.trackId || track.collectionId}`,
      source: 'itunes',
    })).filter((track) => track.songName && !track.externalId.endsWith('undefined'));
  }

  async search(query, limit = 20) {
    const normalizedQuery = query.trim().replace(/\s+/g, ' ');
    const cacheKey = `search:${normalizedQuery.toLowerCase()}:${limit}`;
    const cached = this.cache.getMetadata(cacheKey);
    if (cached && Date.now() - cached.cachedAt < this.config.cacheTtlMinutes * 60 * 1000) {
      return cached.results;
    }

    const providers = [];
    if (this.spotify?.enabled) providers.push((q, n) => this.spotify.search(q, n));
    providers.push((q, n) => this.searchDeezer(q, n), (q, n) => this.searchItunes(q, n));

    const errors = [];
    for (const provider of providers) {
      try {
        const results = await provider(normalizedQuery, limit);
        const normalized = results.slice(0, limit).map((result) => ({ ...result }));
        for (const result of normalized) {
          this.cache.setMetadata(`track:${result.source}:${result.externalId}`, result);
        }
        this.cache.setMetadata(cacheKey, { cachedAt: Date.now(), results: normalized });
        return normalized;
      } catch (error) {
        errors.push(error);
      }
    }

    if (errors.some((error) => error.status === 429)) {
      throw new HttpError(429, 'Music providers are temporarily rate limited. Please try again shortly.');
    }
    throw new HttpError(502, 'Music search is temporarily unavailable. Please try again.');
  }

  async enrichWithSpotify(metadata) {
    if (!this.spotify?.enabled) return metadata;
    try {
      const query = `${metadata.songName} ${metadata.artist}`;
      const [track] = await this.spotify.search(query, 1);
      if (!track) return metadata;
      return {
        ...metadata,
        songName: track.songName || metadata.songName,
        artist: track.artist || metadata.artist,
        album: track.album || metadata.album,
        albumCoverUrl: track.albumCoverUrl || metadata.albumCoverUrl,
        durationSeconds: track.durationSeconds || metadata.durationSeconds,
      };
    } catch {
      return metadata;
    }
  }
}

module.exports = { MusicSearchService };
