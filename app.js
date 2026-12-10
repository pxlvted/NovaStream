const path = require('node:path');
const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const cors = require('cors');
const { rateLimit } = require('express-rate-limit');
const { loadEnv } = require('./config/env');
const { createDatabase } = require('./db/database');
const { SqliteSessionStore } = require('./services/sqliteSessionStore');
const { StorageManager } = require('./services/storageManager');
const { CacheManager } = require('./services/cacheManager');
const { SpotifyService } = require('./services/spotifyService');
const { MusicSearchService } = require('./services/musicSearch');
const { Downloader } = require('./services/downloader');
const { ensureMediaTools } = require('./services/mediaTools');
const createAuthRouter = require('./routes/auth');
const createSearchRouter = require('./routes/search');
const createDownloadRouter = require('./routes/download');
const createPlaybackRouter = require('./routes/playback');
const createStorageRouter = require('./routes/storage');
const createPlaylistsRouter = require('./routes/playlists');

const noopLimiter = (req, res, next) => next();

async function createApplication(options = {}) {
  let config = options.config || loadEnv();
  if (!options.downloadRunner) config = await ensureMediaTools(config);
  const db = options.db || createDatabase(config);
  const storage = new StorageManager(config, db);
  await storage.initialize();
  const cache = new CacheManager({ config, storageManager: storage, fetchImpl: options.fetchImpl || global.fetch });
  const spotifyService = new SpotifyService({ apiKey: config.spotifyApiKey, fetchImpl: options.fetchImpl || global.fetch });
  const musicSearch = new MusicSearchService({ config, cacheManager: cache, spotifyService, fetchImpl: options.fetchImpl || global.fetch });
  const downloader = new Downloader({
    config, db, storageManager: storage, cacheManager: cache, musicSearch,
    runner: options.downloadRunner || null,
  });
  await downloader.recoverInterruptedDownloads();
  const sessionStore = new SqliteSessionStore(db);

  const app = express();
  app.disable('x-powered-by');
  app.locals.db = db;
  if (config.trustProxy) app.set('trust proxy', 1);
  app.use(helmet({
    crossOriginResourcePolicy: { policy: 'same-origin' },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        mediaSrc: ["'self'"],
        connectSrc: ["'self'"],
        upgradeInsecureRequests: config.sessionCookieSecure ? [] : null,
      },
    },
  }));
  if (config.corsOrigin) {
    app.use(cors({ origin: config.corsOrigin.split(',').map((origin) => origin.trim()), credentials: true }));
  }
  app.use(express.json({ limit: '24kb' }));
  app.use(express.static(path.join(config.rootDir, 'public'), { index: false }));
  app.use(session({
    name: 'novastream.sid',
    store: sessionStore,
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.sessionCookieSecure,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  }));

  const limitsEnabled = options.rateLimits !== false;
  const loginLimiter = limitsEnabled ? rateLimit({
    windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Too many login attempts. Please try again later.', code: 429 },
  }) : noopLimiter;
  const searchLimiter = limitsEnabled ? rateLimit({
    windowMs: 60 * 1000, limit: 60, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Too many searches. Please slow down.', code: 429 },
  }) : noopLimiter;

  app.get('/health', (req, res) => res.json({ status: 'ok' }));
  app.use('/auth', createAuthRouter({ db, loginLimiter }));
  app.use('/search', createSearchRouter({ db, musicSearch, cache, searchLimiter }));
  app.use('/download', createDownloadRouter({ db, storage, downloader }));
  app.use('/playlists', createPlaylistsRouter({ db, storage, spotifyService, catalog: musicSearch.catalog, searchLimiter }));
  app.use('/', createPlaybackRouter({ db, storage, cache }));
  app.use('/storage', createStorageRouter({ config, storage, cache, sessionStore }));

  app.use((req, res, next) => {
    if (/^\/(auth|search|download|playlists|songs|history|playback-state|stream|covers|storage)(\/|$)/.test(req.path)) {
      return res.status(404).json({ error: 'Endpoint not found', code: 404 });
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && req.accepts('html')) {
      return res.sendFile(path.join(config.rootDir, 'public', 'index.html'));
    }
    return next();
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const isJsonSyntaxError = error instanceof SyntaxError && error.status === 400 && 'body' in error;
    const status = isJsonSyntaxError ? 400 : error.status || 500;
    const message = isJsonSyntaxError ? 'Invalid JSON request body'
      : status === 500 ? 'An unexpected server error occurred' : error.message;
    if (status >= 500 && !error.status) console.error(error.stack || error);
    res.status(status).json({ error: message, code: status });
  });

  let cleanupTimer = null;
  const cleanup = async () => {
    await storage.cleanup();
    cache.prune(config.cacheTtlMinutes);
    sessionStore.prune();
  };
  if (options.scheduleCleanup !== false) {
    cleanup().catch((error) => console.error('Startup cache cleanup failed:', error));
    cleanupTimer = setInterval(() => cleanup().catch((error) => console.error('Scheduled cache cleanup failed:', error)), 60 * 60 * 1000);
    cleanupTimer.unref();
  }

  return {
    app,
    config,
    db,
    services: { storage, cache, musicSearch, downloader, sessionStore, cleanup },
    close: async () => {
      if (cleanupTimer) clearInterval(cleanupTimer);
      if (db.open) db.close();
    },
  };
}

module.exports = { createApplication };
