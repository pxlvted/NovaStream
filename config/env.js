const path = require('node:path');
const dotenv = require('dotenv');

function positiveNumber(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error(`${name} must be a positive number`);
  }
  return number;
}

function positiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return number;
}

function booleanSetting(value, name) {
  if (value === 'true' || value === true) return true;
  if (value === 'false' || value === false) return false;
  throw new Error(`${name} must be true or false`);
}

function loadEnv(overrides = {}) {
  const rootDir = overrides.rootDir || process.cwd();
  dotenv.config({ path: path.join(rootDir, '.env'), quiet: true });

  const read = (name, fallback) => {
    const value = overrides[name] ?? process.env[name] ?? fallback;
    return typeof value === 'string' ? value.trim() : value;
  };

  const required = ['PORT', 'SESSION_SECRET', 'DB_PATH', 'MAX_STORAGE_MB', 'CACHE_TTL_MINUTES'];
  const missing = required.filter((name) => read(name) === undefined || read(name) === '');
  if (missing.length) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  const sessionSecret = String(read('SESSION_SECRET'));
  if (sessionSecret.length < 32) {
    throw new Error('SESSION_SECRET must contain at least 32 characters');
  }

  const port = Number(read('PORT'));
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('PORT must be an integer between 0 and 65535');
  }

  const maxStorageMb = positiveNumber(read('MAX_STORAGE_MB'), 'MAX_STORAGE_MB');
  const storageCleanupThresholdPercent = positiveNumber(
    read('STORAGE_CLEANUP_THRESHOLD_PERCENT', 90),
    'STORAGE_CLEANUP_THRESHOLD_PERCENT',
  );
  if (storageCleanupThresholdPercent > 100) {
    throw new Error('STORAGE_CLEANUP_THRESHOLD_PERCENT must be at most 100');
  }
  const storageDir = path.resolve(rootDir, read('STORAGE_DIR', './storage'));
  const nodeEnv = read('NODE_ENV', 'development');
  const ytDlpPathOverride = read('YT_DLP_PATH');
  const ffmpegPathOverride = read('FFMPEG_PATH');
  const bundledYtDlpPath = path.join(storageDir, 'tools', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
  const bundledFfmpegPath = require('ffmpeg-static');

  return Object.freeze({
    rootDir,
    port,
    sessionSecret,
    dbPath: path.resolve(rootDir, read('DB_PATH')),
    storageDir,
    audioDir: path.join(storageDir, 'audio'),
    coversDir: path.join(storageDir, 'covers'),
    tempDir: path.join(storageDir, 'tmp'),
    maxStorageMb,
    maxStorageBytes: Math.floor(maxStorageMb * 1024 * 1024),
    storageCleanupThresholdPercent,
    cacheTtlMinutes: positiveNumber(read('CACHE_TTL_MINUTES'), 'CACHE_TTL_MINUTES'),
    cacheMetadataItems: positiveInteger(read('CACHE_METADATA_ITEMS', 500), 'CACHE_METADATA_ITEMS'),
    cacheCoverItems: positiveInteger(read('CACHE_COVER_ITEMS', 100), 'CACHE_COVER_ITEMS'),
    spotifyApiKey: read('SPOTIFY_API_KEY') || null,
    ytDlpPath: ytDlpPathOverride || bundledYtDlpPath,
    ytDlpPathOverride: Boolean(ytDlpPathOverride),
    bundledYtDlpPath,
    ffmpegPath: ffmpegPathOverride || bundledFfmpegPath,
    ffmpegPathOverride: Boolean(ffmpegPathOverride),
    bundledFfmpegPath,
    ytDlpJsRuntime: read('YT_DLP_JS_RUNTIME') || null,
    downloadTimeoutMs: positiveInteger(read('DOWNLOAD_TIMEOUT_MS', 300000), 'DOWNLOAD_TIMEOUT_MS'),
    nodeEnv,
    trustProxy: booleanSetting(read('TRUST_PROXY', nodeEnv === 'production'), 'TRUST_PROXY'),
    sessionCookieSecure: booleanSetting(read('SESSION_COOKIE_SECURE', nodeEnv === 'production'), 'SESSION_COOKIE_SECURE'),
    corsOrigin: read('CORS_ORIGIN') || null,
  });
}

module.exports = { loadEnv };
