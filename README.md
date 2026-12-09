# NovaStream

Self-hosted, Spotify-inspired music streaming with local audio downloads, global LRU caching, and storage/TTL management.

## Prerequisites

- Node.js ≥ 20
- yt-dlp and FFmpeg are provisioned automatically. yt-dlp is downloaded from its official GitHub release on first start, and FFmpeg is installed with the `ffmpeg-static` npm dependency. Set `YT_DLP_PATH` or `FFMPEG_PATH` in `.env` only to use custom binaries.
- Optional: a Spotify Web API bearer token in `SPOTIFY_API_KEY` for preferred metadata.

## Setup

```bash
npm install
cp .env.example .env   # edit required values as needed
npm start
```

The first start downloads yt-dlp into `storage/tools/`; keep an internet connection available for that initial download. `npm install` installs the platform-specific FFmpeg binary.

The server listens on all IPv4 interfaces. On the host, open `http://localhost:3000` (or the configured `PORT`). To connect from another computer on the same LAN, open the `LAN access` address printed at startup, such as `http://192.168.1.25:3000`.

If the other computer cannot connect, allow inbound TCP traffic for the configured port in Windows Defender Firewall on the **Private** network profile. Keep both computers on the same LAN, and do not forward this port on your router for public internet access.

For `NODE_ENV=production`, serve the app through HTTPS (for example, behind a TLS-terminating reverse proxy). Production security headers upgrade insecure resource requests to HTTPS.

## Features

- Username/password registration and login with bcrypt hashing and server-side sessions (SQLite-backed).
- Search songs, artists, and albums. Artist profiles show popular tracks and releases. Open an album to play its tracks in order or save an editable copy to Your Library. Catalog browsing uses Deezer with an iTunes fallback. Song search also supports the optional Spotify token.
- Download jobs with progress polling; audio saved to `storage/audio/artist/album/songname.mp3`, covers to `storage/covers/`.
- The `storage/audio/`, `storage/covers/`, and `storage/tmp/` directories are created automatically on startup.
- Storage cap enforcement (`MAX_STORAGE_MB`) across audio + covers; 507 returned when exceeded. When usage reaches `STORAGE_CLEANUP_THRESHOLD_PERCENT` (default `90`), expired songs and covers are removed until usage falls below the threshold or no more TTL-expired media can be reclaimed.
- In-memory LRU caches for metadata and covers; near-cap eviction.
- TTL cleanup of stale songs, covers, and sessions (`CACHE_TTL_MINUTES`, hourly and via `POST /storage/cleanup`). Playback refreshes a song's retention age.
- HTML5 audio player with range streaming, seek, volume, and mobile-responsive custom CSS.
- Personalized home recommendations based on playlist artists and recently played songs, with a bounded per-user listening history.
- Private user playlists with sidebar navigation, track add/remove actions, playlist deletion, double-click inline editing for regular playlist names and descriptions, and custom image uploads. Favorites keeps its fixed name, description, and `/images/favorites.jpg` artwork.
- Import public Spotify playlists from the library’s `+` menu using Spotify’s public embed page; no Spotify API token or Spotify account connection is required.
- The player’s heart button toggles the current track in a per-user Favorites playlist.
- Generated, metadata-based square cover art when a track or playlist has no usable artwork.
- Helmet security headers, optional CORS, rate-limited login/search, consistent JSON errors.

## API

| Method | Endpoint | Auth |
|--------|----------|------|
| POST | `/auth/register` | No |
| POST | `/auth/login` | No |
| POST | `/auth/logout` | Yes |
| GET | `/auth/me` | Yes |
| GET | `/search?q=...` | Yes |
| GET | `/search?q=...&include=catalog` | Yes |
| GET | `/search/artists/:source/:id` | Yes |
| GET | `/search/albums/:source/:id` | Yes |
| POST | `/download` | Yes |
| GET | `/download/status/:id` | Yes |
| GET | `/songs` | Yes |
| POST | `/history/:songId` | Yes |
| GET | `/search/recommendations` | Yes |
| GET | `/playlists` | Yes |
| POST | `/playlists` | Yes |
| POST | `/playlists/import/spotify` | Yes |
| POST | `/playlists/import/album` with `{ "source": "deezer", "id": 302127 }` | Yes |
| PATCH | `/playlists/:playlistId` | Yes |
| PUT | `/playlists/:playlistId/cover` | Yes |
| GET | `/playlists/:playlistId` | Yes |
| GET | `/playlists/:playlistId/cover` | Yes |
| POST | `/playlists/:playlistId/tracks` | Yes |
| DELETE | `/playlists/:playlistId/tracks/:trackId` | Yes |
| DELETE | `/playlists/:playlistId` | Yes |
| GET | `/stream/:fileId` | Yes |
| GET | `/covers/:songId` | Yes |
| GET | `/storage/stats` | Yes |
| POST | `/storage/cleanup` | Yes |
| GET | `/health` | No |

## Tests

```bash
npm test
```

Tests use mocked providers and an injectable download runner; no external network or media tools are required for the suite.
