export const state = { user: null, songs: [], playlists: [], currentPlaylist: null };

export async function api(path, options = {}) {
  const request = { credentials: 'include', ...options };
  request.headers = { Accept: 'application/json', ...options.headers };
  const isBlobBody = typeof Blob !== 'undefined' && request.body instanceof Blob;
  if (request.body && typeof request.body !== 'string' && !(request.body instanceof FormData) && !isBlobBody) {
    request.headers['Content-Type'] = 'application/json';
    request.body = JSON.stringify(request.body);
  }
  const response = await fetch(path, request);
  const type = response.headers.get('content-type') || '';
  const payload = type.includes('application/json') ? await response.json() : null;
  if (!response.ok) {
    const error = new Error(payload?.error || `Request failed (${response.status})`);
    error.status = response.status;
    error.code = payload?.code || response.status;
    throw error;
  }
  return payload;
}

export function showToast(message, type = 'error') {
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.textContent = message;
  document.getElementById('toast-region').append(toast);
  setTimeout(() => toast.remove(), 5000);
}

export function formatDuration(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}

export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value)) return '0 MB';
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(2)} MB`;
  return `${(value / 1024).toFixed(1)} KB`;
}

export function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&apos;',
  })[character]);
}

function coverHash(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function generatedCover(title, artist) {
  const label = `${title || 'NovaStream'} ${artist || ''}`.trim();
  const hash = coverHash(label.toLowerCase());
  const hue = hash % 360;
  const secondHue = (hue + 72 + ((hash >>> 9) % 120)) % 360;
  const titleWords = String(title || 'NovaStream').trim().split(/\s+/);
  const lines = [];
  let line = '';
  for (const word of titleWords) {
    if (line && `${line} ${word}`.length > 16 && lines.length < 2) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  const titleLines = lines.slice(0, 3).map((text, index) =>
    `<text x="24" y="${218 + index * 21}" fill="white" font-family="Arial,Helvetica,sans-serif" font-size="17" font-weight="700">${escapeXml(text)}</text>`,
  ).join('');
  const artistLabel = escapeXml((artist || 'NovaStream').toUpperCase());
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="hsl(${hue} 78% 48%)"/><stop offset="1" stop-color="hsl(${secondHue} 75% 18%)"/></linearGradient>
      <radialGradient id="glow"><stop stop-color="white" stop-opacity=".55"/><stop offset="1" stop-color="white" stop-opacity="0"/></radialGradient>
    </defs>
    <rect width="300" height="300" fill="url(#bg)"/>
    <circle cx="${76 + (hash % 110)}" cy="${78 + ((hash >>> 8) % 80)}" r="${66 + ((hash >>> 16) % 55)}" fill="url(#glow)"/>
    <path d="M0 178 Q75 ${92 + (hash % 70)} 150 178 T300 145 V300 H0Z" fill="white" opacity=".12"/>
    <circle cx="244" cy="67" r="31" fill="none" stroke="white" stroke-opacity=".32" stroke-width="2"/>
    <text x="24" y="34" fill="white" fill-opacity=".85" font-family="Arial,Helvetica,sans-serif" font-size="10" font-weight="700" letter-spacing="2">${artistLabel}</text>
    ${titleLines}
    <path d="M24 270h42" stroke="white" stroke-opacity=".7" stroke-width="3" stroke-linecap="round"/>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function makeCover(url, title, className = 'song-cover', artist = '') {
  const frame = makeElement('div', `${className} album-cover-frame`);
  const image = makeElement('img', 'album-cover-image');
  const safeTitle = title || 'NovaStream';
  const fallbackCover = generatedCover(safeTitle, artist);
  let usingGeneratedCover = !url;
  let proxyUrl = /^https?:\/\//i.test(url) ? `/search/artwork?url=${encodeURIComponent(url)}` : null;
  image.alt = `${safeTitle} album cover`;
  image.loading = 'lazy';
  image.referrerPolicy = 'no-referrer';
  image.addEventListener('error', () => {
    if (usingGeneratedCover) return;
    if (proxyUrl) {
      const source = proxyUrl;
      proxyUrl = null;
      image.src = source;
      return;
    }
    usingGeneratedCover = true;
    image.src = fallbackCover;
  });
  image.src = url || fallbackCover;
  frame.append(image);
  return frame;
}
