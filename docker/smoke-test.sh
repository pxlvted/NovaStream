#!/bin/sh
set -eu

docker compose config -q
docker compose up -d --pull never --wait --wait-timeout 90

base=http://127.0.0.1:3000
cookies=$(mktemp)
trap 'rm -f "$cookies"' EXIT
curl -fsS "$base/health"
curl -fsS "$base/" | grep -q '<title>NovaStream</title>'
curl -fsS -c "$cookies" -H 'Content-Type: application/json' \
    -d '{"username":"docker-smoke","password":"smoke-test-password"}' "$base/auth/register"
curl -fsS -b "$cookies" "$base/auth/me" | grep -q '"username":"docker-smoke"'

# Leave a pending job in the volume, as a stopped download worker would.
interrupted_id=$(docker compose exec -T novastream node - <<'NODE'
const { createDatabase } = require('./db/database');
const db = createDatabase({ dbPath: process.env.DB_PATH });
const { id: userId } = db.prepare('SELECT id FROM users WHERE username = ?').get('docker-smoke');
const { lastInsertRowid: songId } = db.prepare(`
  INSERT INTO songs (title, artist, last_accessed) VALUES (?, ?, '2000-01-01 00:00:00')
`)
  .run('Interrupted track', 'Smoke test');
const { lastInsertRowid: downloadId } = db.prepare('INSERT INTO downloads (song_id, user_id) VALUES (?, ?)')
  .run(songId, userId);
console.log(downloadId);
db.close();
NODE
)
docker compose up -d --force-recreate --pull never --wait --wait-timeout 90
curl -fsS -b "$cookies" "$base/auth/me" | grep -q '"username":"docker-smoke"'
curl -fsS -b "$cookies" "$base/download/status/$interrupted_id" | grep -q '"status":"failed"'

# Serve a synthetic WAV locally to exercise yt-dlp and FFmpeg without a media provider.
docker compose exec -T novastream node - <<'NODE'
const assert = require('node:assert/strict');
const { execFileSync, execFile } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');

async function smokeTest() {
  const run = promisify(execFile);
  assert.notEqual(process.getuid(), 0);
  execFileSync(process.env.YT_DLP_PATH, ['--version'], { stdio: 'inherit' });
  const wav = execFileSync(process.env.FFMPEG_PATH, [
    '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-f', 'wav', 'pipe:1',
  ]);
  const server = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length });
    response.end(wav);
  });
  const directory = mkdtempSync(join(tmpdir(), 'novastream-smoke-'));
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await run(process.env.YT_DLP_PATH, [
      '--js-runtimes', process.env.YT_DLP_JS_RUNTIME,
      '--ffmpeg-location', process.env.FFMPEG_PATH,
      '--extract-audio', '--audio-format', 'mp3',
      '--output', join(directory, 'sample.%(ext)s'),
      `http://127.0.0.1:${server.address().port}/sample.wav`,
    ], { timeout: 30000 });
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', join(directory, 'sample.mp3'),
    ]);
    assert.equal(stdout.trim(), 'mp3');
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

smokeTest().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
NODE
