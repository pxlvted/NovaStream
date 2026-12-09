import { api, formatDuration, makeCover, makeElement, showToast } from './utils.js';

export function initSearch({ onPlay, onTrackDownload, onMore }) {
  const input = document.getElementById('search-input');
  const form = document.getElementById('search-form');
  const grid = document.getElementById('search-results');
  const status = document.getElementById('search-status');
  const empty = document.getElementById('search-empty');
  let timer = null;
  let controller = null;
  let currentQuery = '';
  let requestNumber = 0;

  function render(results) {
    grid.replaceChildren();
    empty.hidden = results.length > 0;
    if (!results.length) {
      empty.querySelector('h3').textContent = 'No tracks found';
      empty.querySelector('p').textContent = 'Try another artist, title, or a more general search.';
      return;
    }

    for (const song of results) {
      const downloaded = Boolean(song.downloaded);
      const downloading = song.status === 'downloading';
      const failed = ['failed', 'unavailable'].includes(song.status);
      const card = makeElement('article', 'song-card');
      card.dataset.externalId = song.externalId;

      const info = makeElement('div', 'song-info');
      info.append(
        makeElement('h3', 'song-title', song.songName),
        makeElement('p', 'song-artist', song.artist),
        makeElement('p', 'song-album', song.album || 'Single'),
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
      grid.append(card);
    }
  }

  async function executeSearch(query) {
    currentQuery = query.trim();
    if (currentQuery.length < 2) {
      grid.replaceChildren();
      status.textContent = '';
      empty.hidden = false;
      empty.querySelector('h3').textContent = 'What are you in the mood for?';
      empty.querySelector('p').textContent = 'Search for an artist, song, or album to start exploring.';
      return;
    }
    controller?.abort();
    controller = new AbortController();
    const thisRequest = ++requestNumber;
    status.textContent = 'Searching…';
    try {
      const data = await api(`/search?q=${encodeURIComponent(currentQuery)}&limit=20`, { signal: controller.signal });
      if (thisRequest !== requestNumber) return;
      render(data.results);
      status.textContent = `${data.results.length} track${data.results.length === 1 ? '' : 's'}`;
    } catch (error) {
      if (error.name === 'AbortError' || thisRequest !== requestNumber) return;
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
      controller?.abort();
      currentQuery = '';
      input.value = '';
      grid.replaceChildren();
      status.textContent = '';
      empty.hidden = false;
    },
  };
}
