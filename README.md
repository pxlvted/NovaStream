# NovaStream

Self-hosted music streaming made easy.

## Install with Docker Compose

Use [docker-compose.yml](docker-compose.yml) on any Docker host. Save the file to a folder and run this command from there.

```bash
docker compose up -d
```

## Run with Node.js

Requires Node.js 20 or later.

```bash
npm install
cp .env.example .env
npm start
```

The server listens on all IPv4 interfaces. On the host, open `http://localhost:3000`. To connect from another computer on the same LAN, open the `LAN access` address printed at startup, such as `http://192.168.1.25:3000`.

If the other computer cannot connect, allow inbound TCP traffic for the configured port in Windows Defender Firewall on the **Private** network profile.

## Storage cleanup

Songs are ordered by their most recent playback, play-history entry, or download request. When storage reaches `STORAGE_CLEANUP_THRESHOLD_PERCENT` of `MAX_STORAGE_MB` (90% by default), the least recently used songs are deleted until storage is back below that threshold, even if their cache TTL has not elapsed. Songs unused for longer than `CACHE_TTL_MINUTES` are also deleted during scheduled cleanup. Active downloads are never deleted by cleanup.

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
