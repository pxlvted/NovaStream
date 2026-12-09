const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

function createDatabase(config) {
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  const db = new Database(config.dbPath);
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  db.transaction(() => {
    // Older playlists enforced unique recordings. Album editions can repeat a recording.
    const migrateTracks = db.pragma('index_list(playlist_tracks)').some((index) => index.origin === 'u');
    if (migrateTracks) db.exec(`
      ALTER TABLE playlist_tracks RENAME TO playlist_tracks_before_album_copies;
      DROP INDEX IF EXISTS idx_playlist_tracks_playlist;
    `);
    db.exec(schema);
    if (migrateTracks) {
      const columns = 'id, playlist_id, external_id, source, title, artist, album, duration_seconds, cover_url, added_at';
      db.exec(`
        INSERT INTO playlist_tracks (${columns}) SELECT ${columns} FROM playlist_tracks_before_album_copies;
        UPDATE sqlite_sequence SET seq = max(seq, COALESCE(
          (SELECT seq FROM sqlite_sequence WHERE name = 'playlist_tracks_before_album_copies'), 0
        )) WHERE name = 'playlist_tracks';
        DROP TABLE playlist_tracks_before_album_copies;
      `);
    }
  }).immediate();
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
