import { api, formatDuration, makeCover, makeElement, showToast } from './utils.js';

export function catalogHref(kind, source, id) {
  return `#/${kind}/${source}/${id}`;
}

function catalogArt(item, kind, className) {
  if (kind === 'artists' && !item.imageUrl) {
    const initials = item.name.split(/\s+/).slice(0, 2).map((word) => [...word][0]).join('');
    const portrait = makeElement('span', className + ' artist-initials', initials);
    portrait.setAttribute('aria-hidden', 'true');
    return portrait;
  }
  const art = makeCover(item.imageUrl, item.name, className, item.artist);
  art.querySelector('img').alt = '';
  return art;
}

export function catalogCards(kind, items) {
  const rail = makeElement('div', 'discovery-grid catalog-cards');
  for (const item of items) {
    const card = makeElement('a', 'content-card catalog-card');
    card.href = catalogHref(kind, item.source, item.id);
    const art = catalogArt(item, kind, `card-art ${kind === 'artists' ? 'artist-portrait' : ''}`);
    card.append(art, makeElement('h3', '', item.name));
    const detail = kind === 'artists' ? item.genre : [item.year, item.artist].filter(Boolean).join(' · ');
    if (detail) card.append(makeElement('p', '', detail));
    rail.append(card);
  }
  return rail;
}

export async function showCatalog({ kind, source, id, signal, onPlay, onMore, onSaved }) {
  const view = document.getElementById('catalog-view');
  const isArtist = kind === 'artists';
  const type = isArtist ? 'Artist' : 'Album';
  const status = makeElement('p', 'muted', `Loading ${type.toLowerCase()}…`);
  status.setAttribute('role', 'status');
  view.replaceChildren(status);

  let item;
  try {
    item = await api(`/search/${kind}/${source}/${id}`, { signal });
  } catch (error) {
    if (signal.aborted) return;
    status.textContent = error.message;
    const retry = makeElement('button', 'button button-secondary', 'Try again');
    retry.addEventListener('click', () => showCatalog({ kind, source, id, signal, onPlay, onMore, onSaved }));
    view.append(retry);
    return;
  }
  if (signal.aborted) return;

  const header = makeElement('header', 'playlist-header catalog-header');
  const art = catalogArt(item, kind, 'catalog-hero-art' + (isArtist ? ' artist-portrait' : ''));
  const heading = makeElement('div', 'playlist-heading');
  const title = makeElement('h1', '', item.name);
  title.tabIndex = -1;
  heading.append(makeElement('p', 'playlist-type', type), title);
  const meta = makeElement('p', 'catalog-meta');
  if (isArtist) {
    meta.textContent = [item.genre, Number.isFinite(item.fans) && `${item.fans.toLocaleString()} fans`].filter(Boolean).join(' · ');
  } else {
    if (item.artistId && item.artist) {
      const link = makeElement('a', 'catalog-artist-link', item.artist);
      link.href = catalogHref('artists', source, item.artistId);
      meta.append(link, ' · ');
    } else if (item.artist) {
      meta.append(item.artist, ' · ');
    }
    const minutes = Math.round(item.tracks.reduce((sum, song) => sum + (song.durationSeconds || 0), 0) / 60);
    meta.append([item.year, `${item.tracks.length} track${item.tracks.length === 1 ? '' : 's'}`, minutes && `${minutes} min`].filter(Boolean).join(' · '));
  }
  if (meta.textContent) heading.append(meta);
  header.append(art, heading);
  const toolbar = makeElement('div', 'playlist-toolbar catalog-toolbar');
  const play = makeElement('button', 'play-button large-play', '▶');
  play.type = 'button';
  play.setAttribute('aria-label', `Play ${item.name}`);
  play.disabled = !item.tracks.length;
  play.addEventListener('click', () => onPlay(item.tracks, 0));
  toolbar.append(play);
  if (!isArtist) {
    const saveLabel = item.incomplete ? 'Save available tracks as playlist' : 'Save as playlist';
    const save = makeElement('button', 'button button-secondary', saveLabel);
    save.type = 'button';
    save.disabled = !item.tracks.length;
    save.addEventListener('click', async () => {
      save.disabled = true;
      save.textContent = 'Saving…';
      try {
        const { playlist } = await api('/playlists/import/album', {
          method: 'POST', body: { source, id, availableTracksOnly: Boolean(item.incomplete) },
        });
        await onSaved();
        if (signal.aborted) return;
        const link = makeElement('a', 'button button-secondary', 'Open saved playlist');
        link.href = `#/playlist/${playlist.id}`;
        save.replaceWith(link);
        showToast(`Saved “${playlist.name}” to Your Library.`, 'success');
      } catch (error) {
        if (signal.aborted) return;
        showToast(error.message);
        save.textContent = saveLabel;
        save.disabled = false;
      }
    });
    toolbar.append(save);
  }
  view.replaceChildren(header, toolbar);
  if (item.incomplete) {
    view.append(makeElement('p', 'muted', `The catalog has ${item.tracks.length} of this album’s ${item.trackCount} tracks available.`));
  }
  view.append(makeElement('h2', 'catalog-section-title', isArtist ? 'Popular tracks' : 'Tracks'));
  if (!item.tracks.length) view.append(makeElement('p', 'muted', 'No tracks available.'));
  for (const [index, track] of item.tracks.entries()) {
    const row = makeElement('div', 'playlist-track-row catalog-track');
    const song = makeElement('button', 'catalog-track-play');
    song.type = 'button';
    song.setAttribute('aria-label', `Play ${track.songName} by ${track.artist}`);
    song.append(makeElement('span', 'track-number', String(index + 1)));
    if (isArtist) song.append(makeCover(track.albumCoverUrl, track.songName, 'playlist-track-art', track.artist));
    const labels = makeElement('span', 'playlist-track-titles');
    labels.append(makeElement('strong', '', track.songName), makeElement('span', '', track.artist));
    song.append(labels);
    song.addEventListener('click', () => onPlay(item.tracks, index));
    const more = makeElement('button', 'track-more-button', '•••');
    more.type = 'button';
    more.setAttribute('aria-label', `More options for ${track.songName}`);
    more.addEventListener('click', () => onMore(track, more));
    row.append(song, makeElement('span', 'track-duration', formatDuration(track.durationSeconds)), more);
    view.append(row);
  }
  if (isArtist) {
    view.append(makeElement('h2', 'catalog-section-title', 'Discography'));
    view.append(item.albums.length ? catalogCards('albums', item.albums) : makeElement('p', 'muted', 'No releases available.'));
  }
  title.focus({ preventScroll: true });
}
