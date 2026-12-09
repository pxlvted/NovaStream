const { HttpError } = require('./httpError');

const validId = (id) => /^[1-9]\d{0,15}$/.test(String(id));
const artwork = (item) => item.artworkUrl100?.replace('100x100', '600x600') || null;
const deezerCover = (item) => item?.cover_xl || item?.cover_big || item?.cover || null;

function deezerTrack(track, album = track.album) {
  return {
    songName: track.title,
    ...(validId(track.artist?.id) && { artistId: track.artist.id }),
    ...(validId(album?.id) && { albumId: album.id }),
    artist: track.artist?.name || album?.artist?.name || 'Unknown artist',
    album: album?.title || null,
    albumCoverUrl: deezerCover(album),
    durationSeconds: Number.isFinite(track.duration) ? track.duration : null,
    externalId: `deezer-${track.id}`,
    source: 'deezer',
  };
}

function itunesTrack(track) {
  return {
    songName: track.trackName || track.collectionName,
    ...(validId(track.artistId) && { artistId: track.artistId }),
    ...(validId(track.collectionId) && { albumId: track.collectionId }),
    artist: track.artistName || 'Unknown artist',
    album: track.collectionName || null,
    albumCoverUrl: artwork(track),
    durationSeconds: track.trackTimeMillis ? Math.round(track.trackTimeMillis / 1000) : null,
    externalId: `itunes-${track.trackId || track.collectionId}`,
    source: 'itunes',
  };
}

function artistInfo(source, item) {
  if (source === 'deezer') {
    return {
      source, id: item.id, name: item.name, fans: item.nb_fan,
      imageUrl: item.picture_xl || item.picture_big || item.picture,
    };
  }
  return { source, id: item.artistId, name: item.artistName, genre: item.primaryGenreName };
}

function albumInfo(source, item, artist = item.artist) {
  if (source === 'deezer') {
    return {
      source, id: item.id, name: item.title, imageUrl: deezerCover(item),
      artist: artist?.name, artistId: artist?.id, year: item.release_date?.slice(0, 4),
    };
  }
  return {
    source, id: item.collectionId, name: item.collectionName, imageUrl: artwork(item),
    artist: item.artistName, artistId: item.artistId, year: item.releaseDate?.slice(0, 4),
  };
}

function validEntity(item) {
  return item.name && validId(item.id);
}

class CatalogService {
  constructor({ requestJson, cache, ttlMinutes }) {
    this.requestJson = requestJson;
    this.cache = cache;
    this.ttl = ttlMinutes * 60 * 1000;
  }

  async cached(key, load) {
    const cached = this.cache.getMetadata(key);
    if (cached && Date.now() - cached.time < this.ttl) return cached.value;
    const value = await load();
    this.cache.setMetadata(key, { time: Date.now(), value });
    return value;
  }

  async request(source, path, params = {}) {
    const host = source === 'deezer' ? 'https://api.deezer.com' : 'https://itunes.apple.com';
    const url = new URL(path, host);
    url.search = new URLSearchParams(params).toString();
    const data = await this.requestJson(url);
    if (data.error?.code === 800) throw new HttpError(404, 'This release or artist is unavailable');
    if (data.error) throw new HttpError(502, 'The music catalog is temporarily unavailable');
    return data;
  }

  search(kind, query, limit) {
    const isArtist = kind === 'artist';
    const normalize = isArtist ? artistInfo : albumInfo;
    return this.cached(`catalog:search:${kind}:${query.toLowerCase()}:${limit}`, async () => {
      try {
        const { data } = await this.request('deezer', `/search/${kind}`, { q: query, limit });
        return data.map((item) => normalize('deezer', item)).filter(validEntity);
      } catch {
        const { results } = await this.request('itunes', '/search', {
          term: query, media: 'music', entity: isArtist ? 'musicArtist' : 'album', limit,
        });
        return results.map((item) => normalize('itunes', item)).filter(validEntity);
      }
    });
  }

  detail(kind, source, id) {
    if (!['deezer', 'itunes'].includes(source) || !validId(id)) {
      throw new HttpError(400, 'Invalid catalog reference');
    }
    return this.cached(`catalog:detail:${kind}:${source}:${id}`, () => {
      if (kind === 'artist') return this.artist(source, id);
      return this.album(source, id);
    });
  }

  async artist(source, id) {
    if (source === 'deezer') {
      const path = `/artist/${id}`;
      const [artist, popular, releases] = await Promise.all([
        this.request(source, path), this.request(source, path + '/top', { limit: 10 }),
        this.request(source, path + '/albums', { limit: 100 }),
      ]);
      return {
        ...artistInfo(source, artist),
        tracks: popular.data.filter((track) => track.title && validId(track.id)).map((track) => deezerTrack(track)),
        albums: releases.data.map((album) => albumInfo(source, album, album.artist || artist)).filter(validEntity),
      };
    }
    const [releases, popular] = await Promise.all([
      this.request(source, '/lookup', { id, entity: 'album', limit: 100 }),
      this.request(source, '/lookup', { id, entity: 'song', limit: 10 }),
    ]);
    const artist = releases.results.find((item) => item.wrapperType === 'artist' && String(item.artistId) === id);
    if (!artist) throw new HttpError(404, 'Artist not found');
    return {
      ...artistInfo(source, artist),
      tracks: popular.results.filter((track) => track.kind === 'song' && String(track.artistId) === id).map(itunesTrack),
      albums: releases.results.filter((album) => album.wrapperType === 'collection')
        .map((album) => albumInfo(source, album)).filter(validEntity),
    };
  }

  async album(source, id) {
    if (source === 'deezer') {
      const path = `/album/${id}`;
      const album = await this.request(source, path);
      if (String(album.id) !== id) throw new HttpError(404, 'Album not found');
      let page = album.tracks;
      const tracks = [...(page?.data || [])];
      const nextPages = new Set();
      while (page?.next || tracks.length < album.nb_tracks) {
        if (page?.next && nextPages.has(page.next)) throw new HttpError(502, 'The provider repeated an album page');
        if (page?.next) nextPages.add(page.next);
        page = await this.request(source, path + '/tracks', { index: tracks.length, limit: 100 });
        if (!page.data?.length) {
          throw new HttpError(502, 'The provider could not load the complete album');
        }
        tracks.push(...page.data);
      }
      if (tracks.some((track) => !track.title || !validId(track.id))) {
        throw new HttpError(502, 'The provider returned an incomplete track listing');
      }
      return { ...albumInfo(source, album), tracks: tracks.map((track) => deezerTrack(track, album)) };
    }
    const { results } = await this.request(source, '/lookup', { id, entity: 'song', limit: 200 });
    const album = results.find((item) => item.wrapperType === 'collection' && String(item.collectionId) === id);
    if (!album) throw new HttpError(404, 'Album not found');
    const tracks = results.filter((item) => item.kind === 'song' && String(item.collectionId) === id)
      .sort((a, b) => (a.discNumber || 1) - (b.discNumber || 1) || a.trackNumber - b.trackNumber);
    return {
      ...albumInfo(source, album), trackCount: album.trackCount,
      incomplete: tracks.length < album.trackCount, tracks: tracks.map(itunesTrack),
    };
  }
}

module.exports = { CatalogService, deezerTrack, itunesTrack };
