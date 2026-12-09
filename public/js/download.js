import { api, showToast } from './utils.js';

export function createDownloadManager({ onChange, onProgress }) {
  const active = new Map();

  function updateUi(job, ui) {
    if (!ui?.button) return;
    const { button, card } = ui;
    const fill = card?.querySelector('.song-progress-fill');
    if (fill) fill.style.width = `${Math.max(2, job.progress || 0)}%`;
    button.classList.toggle('downloading', job.status === 'downloading');
    if (job.status === 'downloading') {
      button.disabled = true;
      button.textContent = `Downloading… ${Math.round(job.progress || 0)}%`;
      card?.querySelector('.download-progress')?.removeAttribute('hidden');
    } else if (job.status === 'completed') {
      button.classList.remove('downloading');
      button.classList.add('downloaded');
      button.disabled = true;
      button.textContent = 'Downloaded ✓';
    } else {
      button.disabled = false;
      button.classList.remove('downloading');
      button.textContent = 'Retry download';
    }
  }

  async function poll(downloadId) {
    const entry = active.get(downloadId);
    if (!entry) return;
    try {
      const job = await api(`/download/status/${downloadId}`);
      if (!active.has(downloadId)) return;
      updateUi(job, entry.ui);
      onProgress?.(job);
      if (job.status === 'downloading') {
        entry.timer = setTimeout(() => poll(downloadId), 1000);
      } else {
        active.delete(downloadId);
        if (job.status === 'completed') showToast(`“${job.song.title}” is ready to play.`, 'success');
        else showToast(job.message || 'This song could not be downloaded.');
        await onChange?.(job);
      }
    } catch (error) {
      if (!active.has(downloadId)) return;
      if (error.status === 401 || error.status === 404) {
        active.delete(downloadId);
        return;
      }
      entry.timer = setTimeout(() => poll(downloadId), 2500);
    }
  }

  function track(downloadId, ui = null) {
    if (!downloadId || active.has(downloadId)) return;
    active.set(downloadId, { ui, timer: null });
    poll(downloadId);
  }

  return {
    async start(song, ui = null) {
      if (ui?.button) {
        ui.button.disabled = true;
        ui.button.textContent = 'Starting…';
      }
      try {
        const job = await api('/download', {
          method: 'POST',
          body: {
            songName: song.songName || song.title,
            artist: song.artist,
            album: song.album,
            albumCoverUrl: song.albumCoverUrl,
            durationSeconds: song.durationSeconds,
            externalId: song.externalId,
            source: song.source,
          },
        });
        if (job.status === 'completed') {
          updateUi(job, ui);
          showToast(`“${song.songName || song.title}” is already in your library.`, 'success');
          await onChange?.(job);
        } else {
          updateUi(job, ui);
          track(job.downloadId, ui);
        }
        return job;
      } catch (error) {
        if (ui?.button) {
          ui.button.disabled = false;
          ui.button.textContent = 'Retry download';
        }
        showToast(error.message);
        throw error;
      }
    },
    track,
    reset() {
      for (const entry of active.values()) clearTimeout(entry.timer);
      active.clear();
    },
  };
}
