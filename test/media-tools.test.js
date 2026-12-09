const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ensureMediaTools, getYtDlpReleaseUrl } = require('../services/mediaTools');
const { loadEnv } = require('../config/env');

test('automatically installs yt-dlp when its default binary is missing', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'novastream-tools-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));
  const ytDlpPath = path.join(tempDir, 'storage', 'tools', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
  const ffmpegPath = path.join(tempDir, 'ffmpeg');
  await fs.writeFile(ffmpegPath, 'ffmpeg');
  let requestedUrl;

  const config = {
    ytDlpPath,
    ytDlpPathOverride: false,
    ffmpegPath,
    ffmpegPathOverride: false,
  };
  await ensureMediaTools(config, {
    fetchImpl: async (url) => {
      requestedUrl = url;
      return new Response(Buffer.from('yt-dlp-binary'));
    },
  });

  assert.equal(requestedUrl, getYtDlpReleaseUrl());
  assert.equal(await fs.readFile(ytDlpPath, 'utf8'), 'yt-dlp-binary');
});

test('selects the matching official yt-dlp binary for Windows ARM64', () => {
  assert.equal(
    getYtDlpReleaseUrl('win32', 'arm64'),
    'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_arm64.exe',
  );
});

test('installs yt-dlp and uses bundled FFmpeg when configured paths are stale', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'novastream-stale-tools-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));
  const config = loadEnv({
    rootDir: tempDir,
    PORT: 0,
    SESSION_SECRET: 'test-only-session-secret-with-at-least-32-characters',
    DB_PATH: path.join(tempDir, 'test.sqlite'),
    STORAGE_DIR: path.join(tempDir, 'storage'),
    MAX_STORAGE_MB: 20,
    CACHE_TTL_MINUTES: 60,
    YT_DLP_PATH: path.join(tempDir, 'missing-yt-dlp.exe'),
    FFMPEG_PATH: path.join(tempDir, 'missing-ffmpeg.exe'),
  });

  const resolvedConfig = await ensureMediaTools(config, {
    fetchImpl: async () => new Response(Buffer.from('yt-dlp-binary')),
  });

  assert.equal(resolvedConfig.ytDlpPath, config.bundledYtDlpPath);
  assert.equal(resolvedConfig.ffmpegPath, config.bundledFfmpegPath);
  assert.equal(await fs.readFile(resolvedConfig.ytDlpPath, 'utf8'), 'yt-dlp-binary');
});
