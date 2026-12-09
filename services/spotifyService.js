const { HttpError } = require('./httpError');

const MAX_PLAYLIST_TRACKS = 500;
const TRACK_COVER_FETCH_CONCURRENCY = 8;

class SpotifyService {
  constructor({ apiKey, fetchImpl = global.fetch }) {
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
  }

  get enabled() {
    return Boolean(this.apiKey);
  }

  async fetchTrackCover(trackId) {
    const response = await this.fetch(`https://open.spotify.com/embed/track/${trackId}`, {
      headers: { Accept: 'text/html', 'User-Agent': 'NovaStream/1.0' },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      throw new HttpError(response.status === 404 ? 404 : 502, 'Spotify could not load a track from that playlist');
    }

    const html = await response.text();
    if (html.length > 2 * 1024 * 1024) {
      throw new HttpError(502, 'Spotify track page is too large to import');
    }
    const dataTag = html.match(/<script\b(?=[^>]*\bid="__NEXT_DATA__")[^>]*>([\s\S]*?)<\/script>/i);
    if (!dataTag) throw new HttpError(422, 'Spotify did not provide artwork for a playlist track');

    let entity;
    try {
      entity = JSON.parse(dataTag[1]).props?.pageProps?.state?.data?.entity;
    } catch {
      throw new HttpError(502, 'Spotify returned invalid track data');
    }
    if (entity?.type !== 'track') {
      throw new HttpError(422, 'Spotify did not provide artwork for a playlist track');
    }

    const images = entity.visualIdentity?.image;
    if (!Array.isArray(images)) return null;
    return images
      .filter((image) => image && typeof image.url === 'string' && image.url.startsWith('https://'))
      .sort((left, right) => (right.maxWidth || 0) - (left.maxWidth || 0))[0]?.url || null;
  }

  async importPublicPlaylist(playlistUrl) {
    let url;
    try {
      url = new URL(playlistUrl);
    } catch {
      throw new HttpError(400, 'Enter a valid Spotify playlist link');
    }

    const match = url.hostname === 'open.spotify.com'
      && url.pathname.match(/^\/(?:embed\/)?playlist\/([a-zA-Z0-9]{22})\/?$/);
    if (url.protocol !== 'https:' || !match) {
      throw new HttpError(400, 'Enter a public Spotify playlist link from open.spotify.com');
    }

    const response = await this.fetch(`https://open.spotify.com/embed/playlist/${match[1]}`, {
      headers: { Accept: 'text/html', 'User-Agent': 'NovaStream/1.0' },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      throw new HttpError(response.status === 404 ? 404 : 502, 'Spotify could not load that public playlist');
    }

    const html = await response.text();
    if (html.length > 2 * 1024 * 1024) {
      throw new HttpError(502, 'Spotify playlist page is too large to import');
    }
    const dataTag = html.match(/<script\b(?=[^>]*\bid="__NEXT_DATA__")[^>]*>([\s\S]*?)<\/script>/i);
    if (!dataTag) throw new HttpError(422, 'Spotify did not provide playlist data for that link');

    let entity;
    try {
      entity = JSON.parse(dataTag[1]).props?.pageProps?.state?.data?.entity;
    } catch {
      throw new HttpError(502, 'Spotify returned invalid playlist data');
    }
    if (entity?.type !== 'playlist' || !Array.isArray(entity.trackList)) {
      throw new HttpError(422, 'That Spotify playlist is private or unavailable');
    }
    if (entity.trackList.length > MAX_PLAYLIST_TRACKS) {
      throw new HttpError(413, `Spotify playlists can contain at most ${MAX_PLAYLIST_TRACKS} tracks to import`);
    }

    const playlistTracks = entity.trackList.map((track) => {
      const id = typeof track.uri === 'string' ? track.uri.match(/^spotify:track:([a-zA-Z0-9]{22})$/)?.[1] : null;
      const title = typeof track.title === 'string' ? track.title.trim().slice(0, 300) : '';
      const artist = typeof track.subtitle === 'string' ? track.subtitle.replace(/\u0000/g, ', ').trim().slice(0, 300) : '';
      const duration = Number(track.duration);
      if (!id || !title || !artist) return null;
      return {
        id,
        externalId: `spotify-${id}`,
        source: 'spotify',
        title,
        artist,
        album: null,
        durationSeconds: Number.isFinite(duration) && duration > 0 ? Math.round(duration / 1000) : null,
      };
    }).filter(Boolean);

    if (!playlistTracks.length) throw new HttpError(422, 'No importable tracks were found in that playlist');
    const trackIds = [...new Set(playlistTracks.map((track) => track.id))];
    const trackCovers = new Map();
    for (let index = 0; index < trackIds.length; index += TRACK_COVER_FETCH_CONCURRENCY) {
      const batch = trackIds.slice(index, index + TRACK_COVER_FETCH_CONCURRENCY);
      const covers = await Promise.all(batch.map(async (id) => [id, await this.fetchTrackCover(id)]));
      for (const [id, trackCoverUrl] of covers) trackCovers.set(id, trackCoverUrl);
    }
    const tracks = playlistTracks.map(({ id, ...track }) => ({
      ...track,
      coverUrl: trackCovers.get(id) || null,
    }));

    return {
      name: typeof entity.name === 'string' && entity.name.trim()
        ? entity.name.trim().slice(0, 60)
        : 'Imported Spotify playlist',
      tracks,
    };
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
