const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

function createDatabase(config) {
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  const db = new Database(config.dbPath);
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  const songColumns = db.prepare('PRAGMA table_info(songs)').all().map((column) => column.name);
  if (!songColumns.includes('cover_url')) db.exec('ALTER TABLE songs ADD COLUMN cover_url TEXT');
  const playlistColumns = db.prepare('PRAGMA table_info(playlists)').all().map((column) => column.name);
  if (!playlistColumns.includes('description')) {
    db.exec("ALTER TABLE playlists ADD COLUMN description TEXT NOT NULL DEFAULT 'A playlist made for your listening.'");
  }
  if (!playlistColumns.includes('cover_path')) db.exec('ALTER TABLE playlists ADD COLUMN cover_path TEXT');
  return db;
}

function toSqlDate(date = new Date()) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function addLog(db, songId, status, message = null) {
  db.prepare('INSERT INTO download_logs (song_id, status, message) VALUES (?, ?, ?)')
    .run(songId, status, message);
}

module.exports = { createDatabase, toSqlDate, addLog };
