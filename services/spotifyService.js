const { HttpError } = require('./httpError');

class SpotifyService {
  constructor({ apiKey, fetchImpl = global.fetch }) {
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
  }

  get enabled() {
    return Boolean(this.apiKey);
  }

  async search(query, limit = 20) {
    if (!this.enabled) return [];
    const url = new URL('https://api.spotify.com/v1/search');
    url.searchParams.set('q', query);
    url.searchParams.set('type', 'track');
    url.searchParams.set('limit', String(limit));

    const response = await this.fetch(url, {
      headers: { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      const error = new HttpError(response.status === 429 ? 429 : 502, `Spotify search failed (${response.status})`);
      error.retryAfter = response.headers.get('retry-after');
      throw error;
    }

    const payload = await response.json();
    return (payload.tracks?.items || []).map((track) => ({
      songName: track.name,
      artist: (track.artists || []).map((artist) => artist.name).join(', ') || 'Unknown artist',
      album: track.album?.name || null,
      albumCoverUrl: track.album?.images?.[0]?.url || null,
      durationSeconds: track.duration_ms ? Math.round(track.duration_ms / 1000) : null,
      externalId: `spotify-${track.id}`,
      source: 'spotify',
    })).filter((track) => track.songName && !['spotify-null', 'spotify-undefined'].includes(track.externalId));
  }
}

module.exports = { SpotifyService };
