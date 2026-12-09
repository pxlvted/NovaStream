import { api, showToast } from './utils.js';

export function createDownloadManager({ onChange, onProgress }) {
  const active = new Map();

  function syncCoverButton(ui) {
    if (!ui?.coverButton) return;
    ui.coverButton.disabled = ui.button.disabled;
    const label = ui.button.getAttribute('aria-label');
    if (label) ui.coverButton.setAttribute('aria-label', label);
  }

  function updateUi(job, ui) {
    if (!ui?.button) return;
    const { button, card } = ui;
    const fill = card?.querySelector('.song-progress-fill');
    if (fill) fill.style.width = `${Math.max(2, job.progress || 0)}%`;
    button.classList.toggle('downloading', job.status === 'downloading');
    button.classList.toggle('download-failed', ['failed', 'unavailable'].includes(job.status));
    if (job.status === 'downloading') {
      button.disabled = true;
      button.textContent = `Downloading… ${Math.round(job.progress || 0)}%`;
      if (ui.onComplete) button.setAttribute('aria-label', `Downloading ${job.song?.title || 'song'}`);
      card?.querySelector('.download-progress')?.removeAttribute('hidden');
    } else if (job.status === 'completed') {
      button.classList.remove('downloading');
      if (ui.onComplete) {
        button.classList.remove('button-secondary');
        button.classList.add('button-primary');
      }
      button.disabled = true;
      button.textContent = ui.onComplete ? '▶' : 'Downloaded ✓';
      if (ui.onComplete) button.setAttribute('aria-label', `Play ${job.song?.title || 'song'}`);
    } else {
      button.disabled = false;
      button.classList.remove('downloading');
      button.textContent = ui.onComplete ? 'Retry' : 'Retry download';
      if (ui.onComplete) button.setAttribute('aria-label', `Retry download for ${job.song?.title || 'song'}`);
    }
    syncCoverButton(ui);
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
        else showToast(entry.ui?.onComplete
          ? 'Download failed, the song is not available at the moment'
          : job.message || 'This song could not be downloaded.');
        await onChange?.(job);
        if (job.status === 'completed') await entry.ui?.onComplete?.(job);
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
    async ensure(song, onDownloadProgress) {
      const job = await api('/download', {
        method: 'POST',
        body: {
          songName: song.songName || song.title,
          artist: song.artist,
          album: song.album,
          albumCoverUrl: song.albumCoverUrl || (song.coverUrl?.startsWith('https://') ? song.coverUrl : null),
          durationSeconds: song.durationSeconds,
          externalId: song.externalId,
          source: song.source,
        },
      });
      if (job.status === 'completed') return job;

      let completed = job;
      onDownloadProgress?.(completed);
      while (completed.status === 'downloading') {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        completed = await api(`/download/status/${job.downloadId}`);
        onDownloadProgress?.(completed);
      }
      if (completed.status !== 'completed') {
        await onChange?.(completed);
        const error = new Error(completed.message || 'This song could not be installed.');
        error.downloadStatus = completed.status;
        throw error;
      }
      await onChange?.(completed);
      return completed;
    },
    async start(song, ui = null) {
      if (ui?.button) {
        ui.button.disabled = true;
        ui.button.classList.remove('download-failed');
        ui.button.textContent = ui.onComplete ? 'Downloading…' : 'Starting…';
        if (ui.onComplete) ui.button.setAttribute('aria-label', `Downloading ${song.songName || song.title}`);
        syncCoverButton(ui);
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
          await ui?.onComplete?.(job);
        } else {
          updateUi(job, ui);
          track(job.downloadId, ui);
        }
        return job;
      } catch (error) {
        if (ui?.button) {
          ui.button.disabled = false;
          ui.button.classList.remove('downloading');
          ui.button.classList.toggle('download-failed', Boolean(ui.onComplete));
          ui.button.textContent = ui.onComplete ? 'Retry' : 'Retry download';
          if (ui.onComplete) {
            ui.button.setAttribute('aria-label', `Retry download for ${song.songName || song.title}`);
          }
          syncCoverButton(ui);
        }
        showToast(ui?.onComplete ? 'Download failed, the song is not available at the moment' : error.message);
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
