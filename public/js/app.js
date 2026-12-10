import { api, formatDuration, makeCover, makeElement, showToast, state } from './utils.js';
import { initAuth } from './auth.js';
import { initSearch } from './search.js';
import { showCatalog } from './catalog.js';
import { createPlayer } from './player.js';
import { createDownloadManager } from './download.js';

const favoriteTrackIds = new Map();
const player = createPlayer({
  onSongChange: updateFavoriteButton,
  onListen: recordSongPlay,
  onQueueChange: (songs, index) => {
    renderQueue(songs, index);
    if (state.user) savePlaybackState();
  },
  onEnsurePlayable: ensureSongInstalled,
  onPrefetchSong: prefetchNextSong,
});
let search;
let pendingTrack = null;
let menuTrack = null;
let menuPlaylistId = null;
let menuPlaylistTrackId = null;
let recommendations = [];
let lastDiscoveryPicks = [];
let currentPlaylistTracks = [];
let playlistRepeatEnabled = false;
let recommendationArtists = [];
let recommendationsLoading = true;
let recommendationError = null;
let recommendationRequest = 0;
let pageController;
let searchScroll = 0;

const downloads = createDownloadManager({
  onChange: async (job) => {
    await Promise.all([loadSongs(), loadPlaylists(), search?.refresh()]);
    if (state.currentPlaylist) await loadPlaylist(state.currentPlaylist.id);
    if (job?.status === 'completed') await loadRecommendations();
  },
  onProgress: () => {},
});

async function ensureSongInstalled(song, onDownloadProgress) {
  const job = await downloads.ensure(song, onDownloadProgress);
  return {
    ...song,
    id: job.songId || song.id,
    title: job.song?.title || song.title || song.songName,
    artist: job.song?.artist || song.artist,
    album: job.song?.album || song.album,
    durationSeconds: job.song?.durationSeconds || song.durationSeconds,
    coverUrl: job.song?.coverUrl || song.coverUrl || song.albumCoverUrl,
    status: 'completed',
  };
}

async function prefetchNextSong(song) {
  let notified = false;
  await downloads.ensure(song, (job) => {
    if (job.status === 'downloading' && !notified) {
      showToast(`Downloading next track “${song.title}”…`, 'success');
      notified = true;
    }
  });
}

let playbackSaveTimer;
function savePlaybackState() {
  clearTimeout(playbackSaveTimer);
  playbackSaveTimer = setTimeout(() => {
    if (state.user) api('/playback-state', { method: 'PUT', body: player.getPlaybackState() }).catch(() => {});
  }, 1000);
}

setInterval(() => { if (state.user) savePlaybackState(); }, 5000);
window.addEventListener('pagehide', () => {
  if (state.user) {
    const body = JSON.stringify(player.getPlaybackState());
    fetch('/playback-state', { method: 'PUT', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
  }
});

search = initSearch({
  onPlay: (song, ui) => {
    if (song.downloaded && song.songId) {
      return player.play({
        id: song.songId,
        title: song.songName,
        artist: song.artist,
        album: song.album,
        externalId: song.externalId,
        source: song.source,
        durationSeconds: song.durationSeconds,
        albumCoverUrl: song.albumCoverUrl,
        coverUrl: song.coverUrl || song.albumCoverUrl,
        status: 'completed',
      });
    }
    return downloads.start(song, {
      ...ui,
      onComplete: (job) => player.play({
        id: job.songId,
        title: job.song?.title || song.songName,
        artist: job.song?.artist || song.artist,
        album: job.song?.album || song.album,
        externalId: song.externalId,
        source: song.source,
        durationSeconds: job.song?.durationSeconds || song.durationSeconds,
        albumCoverUrl: song.albumCoverUrl,
        coverUrl: job.song?.coverUrl || song.albumCoverUrl,
        status: 'completed',
      }),
    });
  },
  onTrackDownload: (downloadId, ui) => downloads.track(downloadId, ui),
  onMore: (song, button) => showTrackMenu(button, song),
});

function showPage(name) {
  const hash = `#/${name}`;
  if (location.hash === hash) renderLocation();
  else location.hash = hash;
}

function renderLocation() {
  if (!state.user) return;
  pageController?.abort();
  pageController = new AbortController();
  closeTrackMenu();
  const main = document.querySelector('.main-content');
  if (!document.getElementById('search-view').hidden) searchScroll = main.scrollTop;
  const catalog = location.hash.match(/^#\/(artists|albums)\/(deezer|itunes)\/([1-9]\d*)$/);
  const playlist = location.hash.match(/^#\/playlist\/([1-9]\d*)$/);
  const name = catalog ? 'catalog' : playlist ? 'playlist' : location.hash === '#/search' ? 'search' : 'home';
  state.currentPlaylist = null;
  renderSidebarPlaylists();
  const status = document.getElementById('page-status');
  status.hidden = !playlist;
  status.textContent = playlist ? 'Loading playlist…' : '';
  for (const section of document.querySelectorAll('main .page-view')) {
    section.hidden = section.id !== name + '-view' || Boolean(playlist);
  }
  main.scrollTop = name === 'search' ? searchScroll : 0;
  document.querySelectorAll('.nav-button').forEach((button) => {
    button.classList.toggle('active', button.dataset.view === (catalog ? 'search' : name));
  });
  if (name === 'home') loadRecommendations();
  if (playlist) loadPlaylist(Number(playlist[1]));
  if (catalog) showCatalog({
    kind: catalog[1], source: catalog[2], id: catalog[3], signal: pageController.signal,
    onPlay: (tracks, startIndex) => player.playQueue(tracks.map(normalizedTrack), { startIndex }),
    onMore: (song, button) => showTrackMenu(button, song),
    onSaved: loadPlaylists,
  });
}

window.addEventListener('hashchange', renderLocation);

window.addEventListener('pageshow', (event) => {
  if (event.persisted && !document.getElementById('home-view').hidden) loadRecommendations();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !document.getElementById('home-view').hidden) loadRecommendations();
});

function normalizedTrack(track) {
  return {
    songName: track.songName || track.title,
    title: track.title || track.songName,
    artist: track.artist,
    album: track.album || null,
    albumCoverUrl: track.albumCoverUrl || track.coverUrl || null,
    durationSeconds: track.durationSeconds || null,
    externalId: track.externalId,
    source: track.source,
    id: track.songId || track.id || null,
    status: track.songStatus || track.status || null,
    coverUrl: track.coverUrl || track.albumCoverUrl || null,
  };
}

function favoriteTrackKey(track) {
  return track?.source && track?.externalId ? `${track.source}:${track.externalId}` : null;
}

function findFavoritesPlaylist() {
  return state.playlists.find(isFavoritesPlaylist);
}

function isFavoritesPlaylist(playlist) {
  return playlist?.name?.trim().toLowerCase() === 'favorites';
}

function updateFavoriteButton(song = player.getCurrentSong()) {
  const button = document.getElementById('player-favorite-button');
  if (!button) return;
  const key = favoriteTrackKey(song);
  const isFavorite = Boolean(key && favoriteTrackIds.has(key));
  button.disabled = !key;
  button.setAttribute('aria-pressed', String(isFavorite));
  button.setAttribute('aria-label', isFavorite ? 'Remove from Favorites' : 'Add to Favorites');
}

function recordSongPlay(song) {
  if (!song?.id) return;
  api(`/history/${song.id}`, { method: 'POST' })
    .then(() => {
      if (!document.getElementById('home-view').hidden) loadRecommendations();
    })
    .catch((error) => showToast(`Could not save listening history: ${error.message}`));
}

async function syncFavoriteTracks() {
  favoriteTrackIds.clear();
  const favorites = findFavoritesPlaylist();
  if (!favorites) {
    updateFavoriteButton();
    return;
  }
  try {
    const { tracks } = await api(`/playlists/${favorites.id}`);
    for (const track of tracks) {
      const key = favoriteTrackKey(track);
      if (key) favoriteTrackIds.set(key, track.id);
    }
  } catch (error) {
    showToast(`Could not load Favorites: ${error.message}`);
  }
  updateFavoriteButton();
}

async function toggleFavoriteTrack(track) {
  const key = favoriteTrackKey(track);
  if (!key) throw new Error('Cannot favorite this track.');

  let favorites = findFavoritesPlaylist();
  if (!favorites) {
    try {
      const result = await api('/playlists', { method: 'POST', body: { name: 'Favorites' } });
      favorites = result.playlist;
    } catch (error) {
      if (error.status !== 409) throw error;
      await loadPlaylists();
      favorites = findFavoritesPlaylist();
      if (!favorites) throw error;
    }
  }

  const existingTrackId = favoriteTrackIds.get(key);
  if (existingTrackId) {
    await api(`/playlists/${favorites.id}/tracks/${existingTrackId}`, { method: 'DELETE' });
    favoriteTrackIds.delete(key);
    showToast(`Removed “${track.title}” from Favorites.`, 'success');
    return { added: false };
  }
  const result = await api(`/playlists/${favorites.id}/tracks`, {
    method: 'POST',
    body: normalizedTrack(track),
  });
  favoriteTrackIds.set(key, result.track.id);
  showToast(result.alreadyAdded ? `“${track.title}” is already in Favorites.` : `Added “${track.title}” to Favorites.`, 'success');
  return { added: true, alreadyAdded: result.alreadyAdded };
}

async function toggleFavorite() {
  const song = player.getCurrentSong();
  const key = favoriteTrackKey(song);
  if (!key) {
    showToast('Play a track first to save it to Favorites.');
    return;
  }

  const button = document.getElementById('player-favorite-button');
  button.disabled = true;
  try {
    await toggleFavoriteTrack(song);
    await loadPlaylists();
  } catch (error) {
    showToast(error.message);
  } finally {
    updateFavoriteButton(player.getCurrentSong());
    if (state.currentPlaylist) await loadPlaylist(state.currentPlaylist.id);
  }
}

async function togglePlaylistTrackFavorite(track) {
  try {
    await toggleFavoriteTrack(track);
    await loadPlaylists();
  } catch (error) {
    showToast(error.message);
  } finally {
    if (state.currentPlaylist) await loadPlaylist(state.currentPlaylist.id);
  }
}

function closeTrackMenu() {
  const menu = document.getElementById('track-context-menu');
  menu.hidden = true;
  menuTrack = null;
  menuPlaylistId = null;
  menuPlaylistTrackId = null;
}

function showTrackMenu(anchor, track, playlistId, playlistTrackId) {
  const menu = document.getElementById('track-context-menu');
  menuTrack = normalizedTrack(track);
  menuPlaylistId = playlistId || null;
  menuPlaylistTrackId = playlistTrackId || null;
  document.getElementById('track-context-remove').hidden = !menuPlaylistId;
  const rect = anchor.getBoundingClientRect();
  menu.hidden = false;
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(rect.right - width, innerWidth - width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(rect.bottom + 5, innerHeight - height - 8))}px`;
  requestAnimationFrame(() => {
    if (menu.hidden) return;
    const bounds = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(bounds.left, document.documentElement.clientWidth - bounds.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(bounds.top, document.documentElement.clientHeight - bounds.height - 8))}px`;
  });
}

async function openPlaylistPicker(track) {
  pendingTrack = normalizedTrack(track);
  closeTrackMenu();
  await loadPlaylists();
  renderPlaylistPicker();
  document.getElementById('add-to-playlist-dialog').showModal();
}

function renderPlaylistPicker() {
  const container = document.getElementById('playlist-picker-list');
  container.replaceChildren();
  if (!state.playlists.length) {
    container.append(makeElement('p', 'playlist-picker-empty', 'Create a playlist before adding tracks.'));
    return;
  }
  for (const playlist of state.playlists) {
    const option = makeElement('button', 'playlist-picker-option');
    option.type = 'button';
    const art = makeCover(playlist.coverUrl, playlist.name, 'playlist-picker-art');
    const copy = makeElement('span', 'playlist-picker-copy');
    copy.append(makeElement('strong', '', playlist.name));
    copy.append(makeElement('span', '', `${playlist.trackCount} song${playlist.trackCount === 1 ? '' : 's'}`));
    option.append(art, copy, makeElement('span', 'playlist-picker-arrow', '›'));
    option.addEventListener('click', () => addTrackToPlaylist(playlist.id, pendingTrack));
    container.append(option);
  }
}

async function addTrackToPlaylist(playlistId, track) {
  if (!track) return;
  try {
    const response = await api(`/playlists/${playlistId}/tracks`, {
      method: 'POST',
      body: track,
    });
    document.getElementById('add-to-playlist-dialog').close();
    showToast(response.alreadyAdded ? 'That track is already in this playlist.' : `Added “${track.title}” to your playlist.`, 'success');
    await loadPlaylists();
    if (state.currentPlaylist?.id === playlistId) await loadPlaylist(playlistId);
  } catch (error) {
    showToast(error.message);
  }
}

async function loadPlaylists() {
  if (!state.user) return;
  try {
    const { playlists } = await api('/playlists');
    state.playlists = playlists;
    renderSidebarPlaylists();
    renderRecentTracks();
    await syncFavoriteTracks();
  } catch (error) {
    showToast(`Could not load playlists: ${error.message}`);
  }
}

function renderSidebarPlaylists() {
  const container = document.getElementById('sidebar-library');
  container.replaceChildren();
  if (!state.playlists.length) {
    container.append(makeElement('p', 'sidebar-playlist-empty', 'Your playlists will appear here.'));
    return;
  }
  for (const playlist of state.playlists) {
    const item = makeElement('button', 'sidebar-library-item');
    item.type = 'button';
    item.classList.toggle('selected', state.currentPlaylist?.id === playlist.id);
    item.setAttribute('aria-current', state.currentPlaylist?.id === playlist.id ? 'page' : 'false');
    item.append(makeCover(playlist.coverUrl, playlist.name, 'sidebar-library-art'));
    const copy = makeElement('span', 'sidebar-library-copy');
    copy.append(
      makeElement('strong', '', playlist.name),
      makeElement('span', '', `Playlist · ${playlist.trackCount} song${playlist.trackCount === 1 ? '' : 's'}`),
    );
    item.append(copy);
    item.addEventListener('click', () => showPage(`playlist/${playlist.id}`));
    container.append(item);
  }
}

function makeCoverPlayIcon() {
  const icon = makeElement('span', 'song-cover-play', '▶');
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

function makePlayableCover(song, artClass, onPlay, { disabled = false, buttonClass = '' } = {}) {
  const title = song.songName || song.title;
  const button = makeElement('button', `song-cover-button ${buttonClass}`.trim());
  button.type = 'button';
  button.disabled = disabled;
  button.setAttribute('aria-label', `Play ${title} by ${song.artist}`);
  button.append(
    makeCover(song.coverUrl || song.albumCoverUrl, title, artClass, song.artist),
    makeCoverPlayIcon(),
  );
  button.addEventListener('click', () => onPlay(button));
  return button;
}

function renderRecentTracks() {
  const grid = document.getElementById('recent-grid');
  const recent = state.songs.filter((song) => song.status === 'completed').slice(0, 8);
  grid.replaceChildren();
  if (!recent.length) {
    const item = makeElement('button', 'recent-card');
    item.type = 'button';
    item.append(makeElement('span', 'recent-art', '⌕'), makeElement('strong', '', 'Find new music'), makeElement('span', 'recent-play', '▶'));
    item.addEventListener('click', () => showPage('search'));
    grid.append(item);
    return;
  }
  for (const song of recent) {
    const item = makeElement('button', 'recent-card');
    item.type = 'button';
    const artwork = makeCover(song.coverUrl || song.albumCoverUrl, song.title, 'recent-art', song.artist);
    artwork.append(makeCoverPlayIcon());
    item.append(artwork);
    item.append(makeElement('strong', '', song.title), makeElement('span', 'recent-play', '▶'));
    item.addEventListener('click', () => player.play(song));
    grid.append(item);
  }
}

function renderDiscovery() {
  const grid = document.getElementById('discovery-grid');
  const caption = document.getElementById('discovery-caption');
  grid.replaceChildren();
  if (recommendationsLoading) {
    caption.textContent = 'Finding music based on your playlists and listening…';
    grid.append(makeElement('p', 'discovery-empty', 'Loading personalized picks…'));
    return;
  }
  if (!recommendations.length) {
    caption.textContent = recommendationError ? 'Recommendations could not be loaded.' : '';
    const message = recommendationError
      ? 'Try refreshing your home page in a moment.'
      : recommendationArtists.length
        ? 'No new matches yet. Add more songs to your playlists or listen to more music for fresh recommendations.'
        : 'Play some music or add tracks to a playlist to get personalized recommendations.';
    const card = makeElement('p', 'discovery-empty', message);
    grid.append(card);
    return;
  }
  caption.textContent = `Picked from ${recommendationArtists.slice(0, 3).join(', ')}`;
  for (const song of recommendations) {
    const card = makeElement('article', 'content-card recommendation-card');
    const artwork = makePlayableCover(song, 'card-art', async (button) => {
      button.disabled = true;
      try {
        await player.play(normalizedTrack(song));
      } finally {
        button.disabled = false;
      }
    }, {
      disabled: song.status === 'downloading',
      buttonClass: 'recommendation-cover-button',
    });
    card.append(artwork);
    const info = makeElement('div', 'recommendation-copy');
    info.append(
      makeElement('h3', '', song.songName),
      makeElement('p', '', song.artist),
      makeElement('p', '', song.album || 'Single'),
    );
    const more = makeElement('button', 'track-more-button', '•••');
    more.type = 'button';
    more.setAttribute('aria-label', `More options for ${song.songName}`);
    more.addEventListener('click', () => showTrackMenu(more, song));
    card.append(info, more);
    grid.append(card);
  }
}

async function loadRecommendations() {
  if (!state.user) return;
  const request = ++recommendationRequest;
  recommendationsLoading = true;
  recommendationError = null;
  renderDiscovery();
  try {
    const response = await api('/search/recommendations');
    if (request !== recommendationRequest) return;
    recommendations = response.results;
    const historyKey = `discover-last-visit:${state.user.id}`;
    try {
      const stored = JSON.parse(localStorage.getItem(historyKey));
      if (Array.isArray(stored)) lastDiscoveryPicks = stored;
    } catch { /* Use session history when storage is unavailable. */ }
    const previousIds = new Set(lastDiscoveryPicks.map((track) => track.externalId));
    recommendations.sort((a, b) => Number(previousIds.has(a.externalId)) - Number(previousIds.has(b.externalId)));
    const first = lastDiscoveryPicks[0];
    if (first && recommendations.length > 1) {
      let next = recommendations.findIndex((track) => track.externalId !== first.externalId && track.albumCoverUrl !== first.albumCoverUrl);
      if (next < 0) next = recommendations.findIndex((track) => track.externalId !== first.externalId);
      if (next > 0) recommendations.unshift(...recommendations.splice(next, 1));
    }
    lastDiscoveryPicks = recommendations.map(({ externalId, albumCoverUrl }) => ({ externalId, albumCoverUrl }));
    try {
      localStorage.setItem(historyKey, JSON.stringify(lastDiscoveryPicks));
    } catch { /* Session history still supports returning to Home. */ }
    recommendationArtists = response.basedOn;
  } catch (error) {
    if (request !== recommendationRequest) return;
    recommendations = [];
    recommendationArtists = [];
    recommendationError = error;
    showToast(`Could not load recommendations: ${error.message}`);
  } finally {
    if (request === recommendationRequest) {
      recommendationsLoading = false;
      renderDiscovery();
    }
  }
}

async function loadSongs() {
  if (!state.user) return;
  try {
    const { songs } = await api('/songs');
    state.songs = songs;
    renderRecentTracks();
    renderDiscovery();
  } catch (error) {
    showToast(`Could not load your tracks: ${error.message}`);
  }
}

function toPlaylistSong(track) {
  return {
    id: track.songId,
    title: track.title,
    artist: track.artist,
    album: track.album,
    externalId: track.externalId,
    source: track.source,
    coverUrl: track.coverUrl,
    durationSeconds: track.durationSeconds,
    status: 'completed',
  };
}

function renderQueue(songs, currentIndex) {
  const list = document.getElementById('queue-list');
  const count = document.getElementById('queue-count');
  const empty = document.getElementById('queue-empty');
  list.replaceChildren();
  count.textContent = `${songs.length} track${songs.length === 1 ? '' : 's'}`;
  empty.hidden = songs.length > 0;
  for (const [index, song] of songs.entries()) {
    const item = makeElement('li', 'queue-track-item');
    const button = makeElement('button', 'queue-track-button');
    button.type = 'button';
    button.classList.toggle('is-current', index === currentIndex);
    button.append(makeCover(song.coverUrl, song.title, 'queue-track-art', song.artist));
    const details = makeElement('span', 'queue-track-copy');
    details.append(
      makeElement('strong', '', song.title),
      makeElement('span', '', song.artist),
    );
    button.append(details);
    button.append(makeElement(
      'span',
      'queue-track-status',
      index === currentIndex ? 'Playing' : index > currentIndex ? 'Up next' : 'Played',
    ));
    button.addEventListener('click', () => player.playQueueItem(index));
    item.append(button);
    list.append(item);
  }
}

function buildPlaylistTrack(track, index, playlistId) {
  const row = makeElement('article', 'playlist-track-row');
  row.classList.toggle('playlist-track-failed', ['failed', 'unavailable'].includes(track.songStatus));
  row.dataset.trackId = String(track.id);
  const number = makeElement('span', 'track-number', String(index + 1));
  const info = makeElement('div', 'playlist-track-info');
  const playTrack = () => player.playQueue(
    currentPlaylistTracks.map(toPlaylistSong),
    { startIndex: index, repeat: playlistRepeatEnabled },
  );
  const artwork = makePlayableCover(track, 'playlist-track-art', playTrack, {
    disabled: track.songStatus === 'downloading',
    buttonClass: 'playlist-track-cover-button',
  });
  info.append(artwork);
  const titles = makeElement('span', 'playlist-track-titles');
  titles.append(makeElement('strong', '', track.title), makeElement('span', '', track.artist));
  info.append(titles);
  const album = makeElement('span', 'track-album', track.album || '—');
  const added = makeElement('span', 'track-added', track.addedAt ? new Date(`${track.addedAt.replace(' ', 'T')}Z`).toLocaleDateString() : '—');
  const duration = makeElement('span', 'track-duration', formatDuration(track.durationSeconds));
  const controls = makeElement('div', 'track-row-controls');

  if (track.songStatus === 'downloading') {
    controls.append(makeElement('span', 'playlist-track-status', 'Downloading'));
    if (track.downloadId) downloads.track(track.downloadId);
  } else if (track.songStatus !== 'completed') {
    const download = makeElement('button', 'playlist-download-button', '↓');
    download.type = 'button';
    download.setAttribute('aria-label', `Download ${track.title}`);
    download.title = 'Download track';
    download.addEventListener('click', () => {
      downloads.start({
        ...track,
        songName: track.title,
        albumCoverUrl: track.coverUrl,
      }, { button: download }).catch(() => {});
    });
    controls.append(download);
  }

  const key = favoriteTrackKey(track);
  const isFavorite = Boolean(key && favoriteTrackIds.has(key));
  const favorite = makeElement('button', 'playlist-track-favorite-button');
  favorite.type = 'button';
  favorite.textContent = isFavorite ? '♥' : '♡';
  favorite.setAttribute('aria-label', isFavorite ? 'Remove from Favorites' : 'Add to Favorites');
  favorite.setAttribute('aria-pressed', String(isFavorite));
  favorite.classList.toggle('is-favorite', isFavorite);
  favorite.addEventListener('click', () => {
    togglePlaylistTrackFavorite(track);
  });
  controls.append(favorite);

  const more = makeElement('button', 'track-more-button', '•••');
  more.type = 'button';
  more.setAttribute('aria-label', `More options for ${track.title}`);
  more.addEventListener('click', (event) => {
    event.stopPropagation();
    showTrackMenu(event.currentTarget, track, playlistId, track.id);
  });
  controls.append(more);

  row.append(number, info, album, added, duration, controls);
  return row;
}

async function loadPlaylist(playlistId) {
  if (location.hash !== `#/playlist/${playlistId}` || !state.user) return;
  const { signal } = pageController;
  try {
    const { playlist, tracks } = await api(`/playlists/${playlistId}`, { signal });
    if (signal.aborted) return;
    state.currentPlaylist = playlist;
    currentPlaylistTracks = tracks;
    const favoritesPlaylist = isFavoritesPlaylist(playlist);
    const title = document.getElementById('playlist-title');
    title.textContent = playlist.name;
    title.tabIndex = favoritesPlaylist ? -1 : 0;
    title.title = favoritesPlaylist ? 'The Favorites playlist name cannot be changed' : 'Double-click to edit playlist name';
    title.classList.toggle('playlist-fixed-metadata', favoritesPlaylist);
    title.setAttribute('aria-label', favoritesPlaylist ? 'Favorites playlist name' : 'Playlist name. Double-click to edit.');
    const description = document.getElementById('playlist-description');
    description.textContent = playlist.description || '';
    description.tabIndex = favoritesPlaylist ? -1 : 0;
    description.title = favoritesPlaylist ? 'The Favorites playlist description cannot be changed' : 'Double-click to edit playlist description';
    description.classList.toggle('playlist-fixed-metadata', favoritesPlaylist);
    document.getElementById('playlist-owner').textContent = state.user.username;
    document.getElementById('playlist-track-count').textContent = `${tracks.length} song${tracks.length === 1 ? '' : 's'}`;

    const cover = document.getElementById('playlist-cover');
    const firstCover = tracks.find((track) => track.coverUrl)?.coverUrl;
    const artwork = makeCover(
      playlist.coverUrl || firstCover,
      playlist.name,
      'playlist-cover',
      tracks[0]?.artist || '',
    );
    if (favoritesPlaylist) {
      artwork.id = 'playlist-cover';
      cover.replaceWith(artwork);
    } else {
      const coverButton = makeElement('button', 'playlist-cover-upload');
      coverButton.type = 'button';
      coverButton.id = 'playlist-cover';
      coverButton.setAttribute('aria-label', 'Upload a custom playlist image');
      coverButton.title = 'Click to upload a custom playlist image (JPEG, PNG, or WebP; up to 5 MB)';
      coverButton.append(artwork);
      coverButton.addEventListener('click', () => {
        const input = document.getElementById('playlist-cover-input');
        input.value = '';
        input.dataset.playlistId = String(playlist.id);
        input.click();
      });
      cover.replaceWith(coverButton);
    }

    const list = document.getElementById('playlist-tracks');
    list.replaceChildren(...tracks.map((track, index) => buildPlaylistTrack(track, index, playlist.id)));
    document.getElementById('playlist-empty').hidden = tracks.length > 0;
    document.querySelector('.track-list-heading').hidden = tracks.length === 0;
    const hasPlayableTracks = tracks.length > 0;
    document.getElementById('playlist-play-button').disabled = !hasPlayableTracks;
    document.getElementById('playlist-shuffle-button').disabled = !hasPlayableTracks;
    document.getElementById('playlist-repeat-button').disabled = !hasPlayableTracks;
    document.getElementById('playlist-delete-button').hidden = favoritesPlaylist;
    document.getElementById('page-status').hidden = true;
    document.getElementById('playlist-view').hidden = false;
    renderSidebarPlaylists();
  } catch (error) {
    if (signal.aborted) return;
    document.getElementById('page-status').textContent = error.message;
    showToast(`Could not open playlist: ${error.message}`);
  }
}

function beginPlaylistEdit(field) {
  const playlist = state.currentPlaylist;
  if (!playlist || isFavoritesPlaylist(playlist)) return;

  const elementId = field === 'name' ? 'playlist-title' : 'playlist-description';
  const original = document.getElementById(elementId);
  if (original.querySelector('input, textarea')) return;

  const currentValue = field === 'name' ? playlist.name : playlist.description || '';
  const editor = document.createElement(field === 'name' ? 'input' : 'textarea');
  editor.className = `playlist-inline-editor ${field === 'name' ? 'playlist-title-editor' : 'playlist-description-editor'}`;
  editor.value = currentValue;
  editor.maxLength = field === 'name' ? 60 : 300;
  editor.setAttribute('aria-label', field === 'name' ? 'Playlist name' : 'Playlist description');
  if (field === 'description') {
    editor.placeholder = 'Add a description';
    editor.rows = 2;
  }
  original.replaceWith(editor);
  editor.focus();
  editor.select();

  let finished = false;
  const cancel = () => {
    if (finished) return;
    finished = true;
    editor.replaceWith(original);
    original.focus();
  };
  const save = async () => {
    if (finished) return;
    const value = editor.value.trim();
    if (field === 'name' && !value) {
      showToast('Playlist name cannot be empty.');
      cancel();
      return;
    }
    if (value === currentValue) {
      cancel();
      return;
    }

    finished = true;
    editor.disabled = true;
    try {
      await api(`/playlists/${playlist.id}`, {
        method: 'PATCH',
        body: { [field]: value },
      });
      editor.replaceWith(original);
      await Promise.all([loadPlaylist(playlist.id), loadPlaylists()]);
      showToast(field === 'name' ? 'Playlist name updated.' : 'Playlist description updated.', 'success');
    } catch (error) {
      editor.replaceWith(original);
      showToast(error.message);
    }
  };

  editor.addEventListener('blur', save);
  editor.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      cancel();
    } else if (event.key === 'Enter' && (field === 'name' || event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      editor.blur();
    }
  });
}

async function removePlaylistTrack(playlistId, trackId, title) {
  try {
    await api(`/playlists/${playlistId}/tracks/${trackId}`, { method: 'DELETE' });
    showToast(`Removed “${title}” from the playlist.`, 'success');
    await Promise.all([loadPlaylist(playlistId), loadPlaylists()]);
  } catch (error) {
    showToast(error.message);
  }
}

async function createPlaylist(name) {
  const { playlist } = await api('/playlists', { method: 'POST', body: { name } });
  await loadPlaylists();
  document.getElementById('create-playlist-dialog').close();
  if (pendingTrack) {
    await addTrackToPlaylist(playlist.id, pendingTrack);
    pendingTrack = null;
  } else {
    showPage(`playlist/${playlist.id}`);
  }
}

async function onAuthenticated(user) {
  state.user = user;
  document.getElementById('auth-view').hidden = true;
  document.getElementById('app-view').hidden = false;
  document.getElementById('username-display').textContent = user.username;
  const hour = new Date().getHours();
  document.getElementById('day-greeting').textContent = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  renderLocation();
  await Promise.all([loadSongs(), loadPlaylists()]);
  try {
    const { state: saved } = await api('/playback-state');
    await player.restore(saved);
  } catch (error) {
    showToast(`Could not restore playback: ${error.message}`);
  }
}

function onLogout() {
  pageController?.abort();
  if (state.user) history.replaceState(null, '', location.pathname + location.search);
  searchScroll = 0;
  lastDiscoveryPicks = [];
  downloads.reset();
  player.reset();
  search.reset();
  closeTrackMenu();
  state.user = null;
  state.songs = [];
  state.playlists = [];
  state.currentPlaylist = null;
  favoriteTrackIds.clear();
  document.getElementById('app-view').hidden = true;
  document.getElementById('auth-view').hidden = false;
  document.getElementById('sidebar-library').replaceChildren();
  document.getElementById('playlist-tracks').replaceChildren();
}

const auth = initAuth({ onAuthenticated, onAnonymous: onLogout, onLogout });

document.querySelectorAll('.nav-button').forEach((button) => {
  button.addEventListener('click', () => {
    showPage(button.dataset.view);
  });
});
document.querySelectorAll('[data-view="search"]:not(.nav-button)').forEach((button) => {
  button.addEventListener('click', () => showPage('search'));
});
document.getElementById('history-back').addEventListener('click', () => history.back());
document.getElementById('history-forward').addEventListener('click', () => history.forward());

document.getElementById('create-playlist-button').addEventListener('click', () => {
  pendingTrack = null;
  document.getElementById('playlist-name').value = '';
  document.getElementById('playlist-create-error').hidden = true;
  document.getElementById('create-playlist-dialog').showModal();
});
document.getElementById('create-playlist-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const error = document.getElementById('playlist-create-error');
  const button = form.querySelector('[type="submit"]');
  button.disabled = true;
  try {
    await createPlaylist(form.elements.namedItem('name').value);
    form.reset();
    error.hidden = true;
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
});

document.getElementById('import-spotify-open').addEventListener('click', () => {
  pendingTrack = null;
  document.getElementById('create-playlist-dialog').close();
  document.getElementById('spotify-playlist-url').value = '';
  document.getElementById('spotify-import-error').hidden = true;
  document.getElementById('import-spotify-dialog').showModal();
});
document.getElementById('import-spotify-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('[type="submit"]');
  const error = document.getElementById('spotify-import-error');
  button.disabled = true;
  error.hidden = true;
  try {
    const { playlist } = await api('/playlists/import/spotify', {
      method: 'POST',
      body: { url: form.elements.namedItem('url').value.trim() },
    });
    document.getElementById('import-spotify-dialog').close();
    await loadPlaylists();
    showPage(`playlist/${playlist.id}`);
    showToast(`Imported “${playlist.name}” with ${playlist.trackCount} tracks.`, 'success');
    form.reset();
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
});

document.querySelectorAll('[data-close-dialog]').forEach((button) => {
  button.addEventListener('click', () => button.closest('dialog').close());
});
document.getElementById('picker-create-playlist').addEventListener('click', () => {
  document.getElementById('add-to-playlist-dialog').close();
  document.getElementById('playlist-create-error').hidden = true;
  document.getElementById('create-playlist-dialog').showModal();
});

document.getElementById('track-context-add').addEventListener('click', () => {
  if (menuTrack) openPlaylistPicker(menuTrack);
});
document.getElementById('track-context-remove').addEventListener('click', () => {
  if (menuTrack && menuPlaylistId && menuPlaylistTrackId) {
    const playlistId = menuPlaylistId;
    const trackId = menuPlaylistTrackId;
    const title = menuTrack.title;
    closeTrackMenu();
    removePlaylistTrack(playlistId, trackId, title);
  }
});
document.addEventListener('click', (event) => {
  const menu = document.getElementById('track-context-menu');
  if (!menu.hidden && !menu.contains(event.target) && !event.target.closest('.track-more-button, #player-more-button')) {
    closeTrackMenu();
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeTrackMenu();
});
document.getElementById('player-more-button').addEventListener('click', (event) => {
  const track = player.getCurrentSong();
  if (!track) {
    showToast('Play a track first to add it to a playlist.');
    return;
  }
  const menu = document.getElementById('track-context-menu');
  if (!menu.hidden && menuTrack?.externalId === track.externalId) closeTrackMenu();
  else showTrackMenu(event.currentTarget, track);
});
document.getElementById('player-favorite-button').addEventListener('click', toggleFavorite);
const queueSidebar = document.getElementById('queue-sidebar');
const queueButton = document.getElementById('queue-button');
function setQueueOpen(open) {
  queueSidebar.hidden = !open;
  queueButton.setAttribute('aria-expanded', String(open));
  queueButton.setAttribute('aria-label', open ? 'Close queue' : 'Open queue');
}
queueButton.addEventListener('click', () => setQueueOpen(queueSidebar.hidden));
document.getElementById('queue-close-button').addEventListener('click', () => setQueueOpen(false));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !queueSidebar.hidden) setQueueOpen(false);
});

document.getElementById('playlist-search-button').addEventListener('click', () => showPage('search'));
document.getElementById('playlist-title').addEventListener('dblclick', () => beginPlaylistEdit('name'));
document.getElementById('playlist-description').addEventListener('dblclick', () => beginPlaylistEdit('description'));
document.getElementById('playlist-title').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === 'F2') beginPlaylistEdit('name');
});
document.getElementById('playlist-description').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === 'F2') beginPlaylistEdit('description');
});
document.getElementById('playlist-cover-input').addEventListener('change', async (event) => {
  const input = event.currentTarget;
  const file = input.files?.[0];
  const playlistId = Number(input.dataset.playlistId);
  if (!file || !playlistId) return;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    showToast('Choose a JPEG, PNG, or WebP image.');
    input.value = '';
    return;
  }
  if (file.size > 5 * 1024 * 1024) {
    showToast('Playlist images must be 5 MB or smaller.');
    input.value = '';
    return;
  }
  try {
    const { playlist } = await api(`/playlists/${playlistId}/cover`, {
      method: 'PUT',
      headers: { 'Content-Type': file.type },
      body: file,
    });
    if (state.currentPlaylist?.id === playlistId) {
      state.currentPlaylist = { ...state.currentPlaylist, ...playlist };
      await loadPlaylist(playlistId);
    }
    await loadPlaylists();
    showToast('Playlist image updated.', 'success');
  } catch (error) {
    showToast(error.message);
  } finally {
    input.value = '';
  }
});
document.getElementById('playlist-delete-button').addEventListener('click', async () => {
  if (!state.currentPlaylist) return;
  if (!window.confirm(`Delete “${state.currentPlaylist.name}”? This will not delete downloaded songs.`)) return;
  try {
    await api(`/playlists/${state.currentPlaylist.id}`, { method: 'DELETE' });
    state.currentPlaylist = null;
    await loadPlaylists();
    showPage('home');
    showToast('Playlist deleted.', 'success');
  } catch (error) {
    showToast(error.message);
  }
});
document.getElementById('playlist-play-button').addEventListener('click', () => {
  const songs = currentPlaylistTracks.map(toPlaylistSong);
  player.playQueue(songs, { repeat: playlistRepeatEnabled });
});
document.getElementById('playlist-shuffle-button').addEventListener('click', () => {
  const songs = currentPlaylistTracks.map(toPlaylistSong);
  player.playQueue(songs, { shuffle: true, repeat: playlistRepeatEnabled });
});
document.getElementById('playlist-repeat-button').addEventListener('click', (event) => {
  playlistRepeatEnabled = !playlistRepeatEnabled;
  player.setRepeatQueue(playlistRepeatEnabled);
  event.currentTarget.setAttribute('aria-pressed', String(playlistRepeatEnabled));
});

auth.checkSession();
