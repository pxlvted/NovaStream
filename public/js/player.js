import { formatDuration, makeCover, showToast } from './utils.js';

export function createPlayer({ onSongChange, onListen, onQueueChange, onEnsurePlayable, onPrefetchSong } = {}) {
  const audio = document.getElementById('audio');
  const playButton = document.getElementById('play-button');
  const previousButton = document.getElementById('previous-track-button');
  const nextButton = document.getElementById('next-track-button');
  const seek = document.getElementById('seek-slider');
  const volume = document.getElementById('volume-slider');
  let currentSong = null;
  let queue = [];
  let queueIndex = -1;
  let repeatQueue = false;
  let seeking = false;
  let playRequest = 0;
  let restorePosition = 0;
  let restoreOnMetadata = false;

  function notifyQueueChange() {
    previousButton.disabled = queueIndex < 0;
    nextButton.disabled = queueIndex < 0 || (queueIndex >= queue.length - 1 && !repeatQueue);
    onQueueChange?.([...queue], queueIndex);
  }

  async function startSong(song) {
    const request = ++playRequest;
    if (song.installFailed) {
      const hasNext = queueIndex < queue.length - 1 || (repeatQueue && queue.length > 1);
      showToast(hasNext
        ? `Download failed for “${song.title}”. Skipping it.`
        : `Download failed for “${song.title}”.`);
      if (hasNext) await skipNext();
      return;
    }
    if (onEnsurePlayable) {
      try {
        song = await onEnsurePlayable(song, (job) => {
          if (request !== playRequest || job.status !== 'downloading') return;
          audio.pause();
          document.getElementById('player-title').textContent = song.title;
          document.getElementById('player-artist').textContent = `Downloading… ${Math.round(job.progress || 0)}%`;
          playButton.disabled = true;
        });
      } catch (error) {
        if (request === playRequest) {
          const failed = ['failed', 'unavailable'].includes(error.downloadStatus);
          if (failed) song.installFailed = true;
          const hasNext = queueIndex < queue.length - 1 || (repeatQueue && queue.length > 1);
          document.getElementById('player-title').textContent = currentSong?.title || 'Nothing playing';
          document.getElementById('player-artist').textContent = currentSong?.artist || 'Choose a song from your library';
          playButton.disabled = !currentSong;
          showToast(failed && hasNext
            ? `Download failed for “${song.title}”. Skipping it.`
            : `Download failed for “${song.title}”: ${error.message}`);
          if (failed && hasNext) await skipNext();
        }
        return;
      }
      if (request !== playRequest) return;
    }
    if (song.status !== 'completed') {
      showToast('This track has not finished downloading.');
      return;
    }
    currentSong = song;
    onSongChange?.(currentSong);
    document.getElementById('player-title').textContent = song.title;
    document.getElementById('player-artist').textContent = song.artist;
    const cover = makeCover(song.coverUrl, song.title, 'player-cover', song.artist);
    cover.id = 'player-cover';
    document.getElementById('player-cover').replaceWith(cover);
    document.getElementById('current-time').textContent = '0:00';
    document.getElementById('duration').textContent = formatDuration(song.durationSeconds);
    seek.value = '0';
    seek.disabled = true;
    playButton.disabled = false;
    audio.src = `/stream/${song.id}`;
    audio.load();
    restoreOnMetadata = restorePosition > 0;
    if (restoreOnMetadata) {
      const position = restorePosition;
      const applyPosition = () => {
        if (!restoreOnMetadata || !Number.isFinite(audio.duration)) return;
        audio.currentTime = Math.min(position, Math.max(0, audio.duration - 0.5));
        restoreOnMetadata = false;
        restorePosition = 0;
        audio.removeEventListener('loadedmetadata', applyPosition);
      };
      audio.addEventListener('loadedmetadata', applyPosition);
    }
    try { await audio.play(); } catch (error) {
      if (error.name !== 'NotAllowedError') showToast(`Playback failed: ${error.message}`);
    }
    if (request !== playRequest) return;
    const nextSong = queue[queueIndex + 1] || (repeatQueue && queue.length > 1 ? queue[0] : null);
    if (nextSong && onPrefetchSong) {
      Promise.resolve(onPrefetchSong(nextSong)).catch((error) => {
        if (['failed', 'unavailable'].includes(error.downloadStatus)) {
          nextSong.installFailed = true;
          showToast(`Download failed for next track “${nextSong.title}”. It will be skipped.`);
        } else {
          showToast(`Could not install next track “${nextSong.title}”: ${error.message}`);
        }
      });
    }
  }

  async function skipNext() {
    if (!queue.length || queueIndex < 0) return;
    if (queueIndex < queue.length - 1) {
      queueIndex += 1;
    } else if (repeatQueue) {
      queueIndex = 0;
    } else {
      return;
    }
    notifyQueueChange();
    await startSong(queue[queueIndex]);
  }

  async function skipPrevious() {
    if (!currentSong || queueIndex < 0) return;
    if (audio.currentTime > 3) {
      audio.currentTime = 0;
      seek.value = '0';
      document.getElementById('current-time').textContent = '0:00';
      return;
    }
    if (queueIndex > 0) {
      queueIndex -= 1;
    } else if (repeatQueue && queue.length > 1) {
      queueIndex = queue.length - 1;
    } else {
      audio.currentTime = 0;
      seek.value = '0';
      document.getElementById('current-time').textContent = '0:00';
      return;
    }
    notifyQueueChange();
    await startSong(queue[queueIndex]);
  }

  const volumeIcon = document.querySelector('.volume-icon');
  function updateVolumeIcon() {
    volumeIcon.dataset.level = audio.muted || audio.volume === 0 ? 'muted' : audio.volume <= 0.5 ? 'low' : 'high';
  }
  audio.addEventListener('volumechange', updateVolumeIcon);
  audio.volume = Number(volume.value);
  updateVolumeIcon();
  audio.addEventListener('play', () => {
    playButton.classList.add('playing');
    playButton.setAttribute('aria-label', 'Pause');
    onListen?.(currentSong);
  });
  audio.addEventListener('pause', () => {
    playButton.classList.remove('playing');
    playButton.setAttribute('aria-label', 'Play');
  });
  audio.addEventListener('loadedmetadata', () => {
    document.getElementById('duration').textContent = formatDuration(audio.duration || currentSong?.durationSeconds);
    seek.disabled = false;
  });
  audio.addEventListener('timeupdate', () => {
    document.getElementById('current-time').textContent = formatDuration(audio.currentTime);
    if (!seeking && Number.isFinite(audio.duration) && audio.duration > 0) {
      seek.value = String(Math.round((audio.currentTime / audio.duration) * 1000));
    }
  });
  audio.addEventListener('error', () => {
    if (!currentSong) return;
    showToast(`Could not play “${currentSong.title}”. The file may be missing or unavailable.`);
    playButton.disabled = true;
  });
  audio.addEventListener('ended', async () => {
    seek.value = '0';
    const nextIndex = queueIndex + 1;
    if (nextIndex < queue.length) {
      queueIndex = nextIndex;
      notifyQueueChange();
      await startSong(queue[queueIndex]);
    } else if (queue.length && repeatQueue) {
      queueIndex = 0;
      notifyQueueChange();
      await startSong(queue[queueIndex]);
    } else {
      queue = [];
      queueIndex = -1;
      notifyQueueChange();
    }
  });

  playButton.addEventListener('click', async () => {
    if (!currentSong) return;
    if (audio.paused) {
      try { await audio.play(); } catch (error) { showToast(`Playback failed: ${error.message}`); }
    } else {
      audio.pause();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.code !== 'Space' || event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target;
    if (target?.isContentEditable || target?.closest?.('input, textarea, select, [contenteditable="true"], dialog[open]')) return;
    event.preventDefault();
    if (currentSong) playButton.click();
  }, true);
  previousButton.addEventListener('click', skipPrevious);
  nextButton.addEventListener('click', skipNext);
  seek.addEventListener('pointerdown', () => { seeking = true; });
  seek.addEventListener('change', () => {
    if (Number.isFinite(audio.duration)) audio.currentTime = (Number(seek.value) / 1000) * audio.duration;
    seeking = false;
  });
  volume.addEventListener('input', () => { audio.volume = Number(volume.value); });

  return {
    getCurrentSong() {
      return currentSong;
    },
    async play(song) {
      queue = [song];
      queueIndex = 0;
      repeatQueue = false;
      notifyQueueChange();
      await startSong(song);
    },
    async playQueue(songs, { startIndex = 0, shuffle = false, repeat = false } = {}) {
      queue = [...songs];
      if (shuffle) {
        for (let index = queue.length - 1; index > 0; index -= 1) {
          const randomIndex = Math.floor(Math.random() * (index + 1));
          [queue[index], queue[randomIndex]] = [queue[randomIndex], queue[index]];
        }
      }
      queueIndex = queue.length ? (shuffle ? 0 : Math.max(0, Math.min(startIndex, queue.length - 1))) : -1;
      repeatQueue = repeat;
      notifyQueueChange();
      if (queueIndex >= 0) await startSong(queue[queueIndex]);
    },
    async playQueueItem(index) {
      if (!Number.isInteger(index) || index < 0 || index >= queue.length) return;
      queueIndex = index;
      notifyQueueChange();
      await startSong(queue[queueIndex]);
    },
    setRepeatQueue(repeat) {
      repeatQueue = repeat;
    },
    async restore(state) {
      if (!state?.queue?.length || state.queueIndex < 0 || state.queueIndex >= state.queue.length) return;
      queue = [...state.queue];
      queueIndex = state.queueIndex;
      restorePosition = Number(state.positionSeconds) || 0;
      repeatQueue = false;
      notifyQueueChange();
      await startSong(queue[queueIndex]);
    },
    getPlaybackState() {
      return { queue: [...queue], queueIndex, positionSeconds: audio.currentTime || 0 };
    },
    reset() {
      playRequest += 1;
      queue = [];
      queueIndex = -1;
      repeatQueue = false;
      notifyQueueChange();
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      currentSong = null;
      onSongChange?.(null);
      playButton.disabled = true;
      seek.disabled = true;
      document.getElementById('player-title').textContent = 'Nothing playing';
      document.getElementById('player-artist').textContent = 'Choose a song from your library';
      const cover = document.getElementById('player-cover');
      cover.replaceChildren(document.createTextNode('♫'));
    },
  };
}
