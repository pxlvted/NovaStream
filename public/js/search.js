import { api, formatDuration, makeCover, makeElement, showToast } from './utils.js';
import { catalogCards, catalogHref } from './catalog.js';

export function initSearch({ onPlay, onTrackDownload, onMore }) {
  const input = document.getElementById('search-input');
  const form = document.getElementById('search-form');
  const grid = document.getElementById('search-results');
  const status = document.getElementById('search-status');
  const empty = document.getElementById('search-empty');
  const filters = document.getElementById('search-filters');
  let timer = null;
  let controller = null;
  let currentQuery = '';
  let requestNumber = 0;

  let selectedGroup = 'All';

  function render({ results, artists, albums, unavailable }) {
    grid.replaceChildren();
    filters.replaceChildren();
    const groups = [['Artists', artists], ['Albums', albums], ['Songs', results]].filter(([, items]) => items.length);
    filters.hidden = groups.length < 2;
    empty.hidden = Boolean(groups.length);
    const count = results.length + artists.length + albums.length;
    status.textContent = [`${count} result${count === 1 ? '' : 's'}`,
      unavailable.length && `${unavailable.join(' and ')} unavailable`].filter(Boolean).join(' · ');
    if (!groups.length) {
      empty.querySelector('h3').textContent = 'No results found';
      empty.querySelector('p').textContent = 'Try another artist, album, or song title.';
      return;
    }
    const names = ['All', ...groups.map(([name]) => name)];
    if (!names.includes(selectedGroup)) selectedGroup = 'All';
    function select(name) {
      selectedGroup = name;
      for (const section of grid.children) section.hidden = name !== 'All' && section.dataset.group !== name;
      for (const button of filters.children) button.setAttribute('aria-pressed', String(button.textContent === name));
    }
    for (const name of names) {
      const button = makeElement('button', 'search-filter', name);
      button.type = 'button';
      button.addEventListener('click', () => select(name));
      filters.append(button);
    }
    for (const [name, items] of groups) {
      const section = makeElement('section', 'search-group');
      section.dataset.group = name;
      section.append(makeElement('h2', 'catalog-section-title', name),
        name === 'Songs' ? trackCards(items) : catalogCards(name.toLowerCase(), items));
      grid.append(section);
    }
    select(selectedGroup);
  }

  function trackCards(results) {
    const cards = makeElement('div', 'results-grid');
    for (const song of results) {
      const downloaded = Boolean(song.downloaded);
      const downloading = song.status === 'downloading';
      const failed = ['failed', 'unavailable'].includes(song.status);
      const card = makeElement('article', 'song-card');
      card.dataset.externalId = song.externalId;

      const info = makeElement('div', 'song-info');
      const artist = makeElement(song.artistId ? 'a' : 'p', 'song-artist', song.artist);
      if (song.artistId) artist.href = catalogHref('artists', song.source, song.artistId);
      const album = makeElement(song.albumId ? 'a' : 'p', 'song-album', song.album || 'Single');
      if (song.albumId) album.href = catalogHref('albums', song.source, song.albumId);
      info.append(
        makeElement('h3', 'song-title', song.songName), artist, album,
      );
      card.append(info);

      const meta = makeElement('div', 'song-meta');
      meta.append(
        makeElement('span', 'source-badge', song.source),
        makeElement('span', 'song-duration', formatDuration(song.durationSeconds)),
      );
      card.append(meta);

      const actions = makeElement('div', 'song-actions');
      const buttons = makeElement('div', 'song-card-buttons');
      const button = makeElement('button', `button ${downloaded ? 'button-primary' : 'button-secondary'} play-button`);
      button.type = 'button';
      button.disabled = downloading;
      button.textContent = downloading ? 'Downloading…' : failed ? 'Retry' : '▶';
      if (downloading) button.classList.add('downloading');
      if (failed) button.classList.add('download-failed');
      const actionLabel = downloading
        ? `Downloading ${song.songName} by ${song.artist}`
        : failed ? `Retry download for ${song.songName} by ${song.artist}`
          : `Play ${song.songName} by ${song.artist}`;
      button.setAttribute('aria-label', actionLabel);

      const coverButton = makeElement('button', 'song-cover-button');
      coverButton.type = 'button';
      coverButton.disabled = downloading;
      coverButton.setAttribute('aria-label', actionLabel);
      const coverPlay = makeElement('span', 'song-cover-play', '▶');
      coverPlay.setAttribute('aria-hidden', 'true');
      coverButton.append(
        makeCover(song.albumCoverUrl, song.songName, 'song-cover', song.artist),
        coverPlay,
      );
      card.prepend(coverButton);

      const ui = { button, card, coverButton };
      const play = () => onPlay(song, ui).catch(() => {});
      button.addEventListener('click', play);
      coverButton.addEventListener('click', play);
      if (downloading && song.downloadId) onTrackDownload(song.downloadId, ui);
      const more = makeElement('button', 'track-more-button', '•••');
      more.type = 'button';
      more.setAttribute('aria-label', `More options for ${song.songName}`);
      more.addEventListener('click', () => onMore(song, more));
      buttons.append(button, more);
      actions.append(buttons);
      card.append(actions);

      const progress = makeElement('div', 'song-progress download-progress');
      progress.hidden = !downloading;
      progress.setAttribute('aria-label', 'Download progress');
      const fill = makeElement('div', 'song-progress-fill');
      fill.style.width = downloading ? '2%' : '0%';
      progress.append(fill);
      card.append(progress);
      cards.append(card);
    }
    return cards;
  }

  async function executeSearch(query) {
    controller?.abort();
    const thisRequest = ++requestNumber;
    if (query.trim() !== currentQuery) selectedGroup = 'All';
    currentQuery = query.trim();
    if (currentQuery.length < 2) {
      grid.replaceChildren();
      filters.hidden = true;
      status.textContent = '';
      empty.hidden = false;
      empty.querySelector('h3').textContent = 'What are you in the mood for?';
      empty.querySelector('p').textContent = 'Search for an artist, song, or album to start exploring.';
      return;
    }
    controller = new AbortController();
    status.textContent = 'Searching…';
    try {
      const data = await api(`/search?q=${encodeURIComponent(currentQuery)}&limit=20&include=catalog`, { signal: controller.signal });
      if (thisRequest !== requestNumber) return;
      render(data);
    } catch (error) {
      if (error.name === 'AbortError' || thisRequest !== requestNumber) return;
      grid.replaceChildren();
      filters.hidden = true;
      empty.hidden = true;
      status.textContent = 'Search unavailable';
      showToast(error.message);
    }
  }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => executeSearch(input.value), 300);
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    clearTimeout(timer);
    executeSearch(input.value);
  });

  return {
    refresh: () => currentQuery ? executeSearch(currentQuery) : Promise.resolve(),
    focus: () => input.focus(),
    reset: () => {
      clearTimeout(timer);
      input.value = '';
      executeSearch('');
    },
  };
}
