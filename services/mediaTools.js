const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const YT_DLP_RELEASE_ASSETS = {
  win32: { x64: 'yt-dlp.exe', arm64: 'yt-dlp_arm64.exe' },
  linux: { x64: 'yt-dlp_linux', arm64: 'yt-dlp_linux_aarch64' },
  darwin: { x64: 'yt-dlp_macos', arm64: 'yt-dlp_macos' },
};

function getYtDlpReleaseUrl(platform = process.platform, arch = process.arch) {
  const asset = YT_DLP_RELEASE_ASSETS[platform]?.[arch];
  if (!asset) throw new Error(`Automatic yt-dlp installation is not supported on ${platform}/${arch}`);
  return `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;
}

async function downloadYtDlp(destination, fetchImpl = global.fetch, platform = process.platform, arch = process.arch) {
  const releaseUrl = getYtDlpReleaseUrl(platform, arch);

  await fs.mkdir(path.dirname(destination), { recursive: true });
  const temporaryPath = `${destination}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    const response = await fetchImpl(releaseUrl);
    if (!response.ok) {
      throw new Error(`yt-dlp download failed with HTTP ${response.status}`);
    }

    const binary = Buffer.from(await response.arrayBuffer());
    if (binary.length === 0) throw new Error('yt-dlp download returned an empty file');
    await fs.writeFile(temporaryPath, binary, { mode: 0o755 });
    await fs.rename(temporaryPath, destination);
  } finally {
    await fs.rm(temporaryPath, { force: true });
  }
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

async function ensureMediaTools(config, { fetchImpl = global.fetch } = {}) {
  const bundledYtDlpPath = config.bundledYtDlpPath || config.ytDlpPath;
  const bundledFfmpegPath = config.bundledFfmpegPath || config.ffmpegPath;
  let ytDlpPath = config.ytDlpPath;
  let ytDlpPathOverride = config.ytDlpPathOverride;
  let ffmpegPath = config.ffmpegPath;
  let ffmpegPathOverride = config.ffmpegPathOverride;

  if (ytDlpPathOverride && !(await fileExists(ytDlpPath))) {
    console.warn(`Configured yt-dlp binary was not found; installing it automatically.`);
    ytDlpPath = bundledYtDlpPath;
    ytDlpPathOverride = false;
  }
  if (ffmpegPathOverride && !(await fileExists(ffmpegPath))) {
    console.warn('Configured FFmpeg binary was not found; using the bundled binary instead.');
    ffmpegPath = bundledFfmpegPath;
    ffmpegPathOverride = false;
  }

  if (!ffmpegPath) {
    throw new Error('ffmpeg-static does not provide a binary for this platform');
  }
  if (!ffmpegPathOverride && !(await fileExists(ffmpegPath))) {
    throw new Error(`The bundled FFmpeg binary is unavailable at ${ffmpegPath}`);
  }

  if (!(await fileExists(ytDlpPath))) {
    console.log('Installing yt-dlp…');
    await downloadYtDlp(ytDlpPath, fetchImpl);
  }

  return { ...config, ytDlpPath, ytDlpPathOverride, ffmpegPath, ffmpegPathOverride };
}

module.exports = { ensureMediaTools, downloadYtDlp, getYtDlpReleaseUrl };
