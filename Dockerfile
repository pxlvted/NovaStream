FROM mwader/static-ffmpeg:9.1-1@sha256:52d9dd0ea1d6521e6205634f27bb187860b1c5a4bb8f7f1279aded27184ae138 AS ffmpeg

# Official yt-dlp executables include the EJS scripts for YouTube downloads.
FROM scratch AS yt-dlp-amd64
ADD --checksum=sha256:babeaad74de6d6457ea026b3934fff8de57e0d65a353d93895957af07c427046 \
    https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp_linux /yt-dlp

FROM scratch AS yt-dlp-arm64
ADD --checksum=sha256:08f4e51c5b8ed97db1a9ee4b0a30d4865472223f8ebb8684dc343f726e2cac31 \
    https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp_linux_aarch64 /yt-dlp

FROM yt-dlp-${TARGETARCH} AS yt-dlp

FROM node:24-bookworm-slim AS base

COPY --from=ffmpeg /ffmpeg /ffprobe /usr/local/bin/
COPY --from=ffmpeg /etc/ssl/cert.pem /etc/ssl/cert.pem
ENV FFMPEG_BIN=/usr/local/bin/ffmpeg
WORKDIR /app

FROM base AS build

COPY package.json package-lock.json ./
# better-sqlite3 has prebuilds for both targets. Install a compiler if npm needs a source build.
RUN npm ci --omit=dev || ( \
    apt-get -o Acquire::Retries=3 update \
    && apt-get -o Acquire::Retries=3 install -y --no-install-recommends g++ make python3 \
    && npm_config_nodedir=/usr/local npm ci --omit=dev \
    )

FROM base AS runtime

ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/data/novastream.sqlite \
    STORAGE_DIR=/data/storage \
    MAX_STORAGE_MB=25000 \
    CACHE_TTL_MINUTES=1440 \
    SESSION_COOKIE_SECURE=false \
    TRUST_PROXY=false \
    FFMPEG_PATH=/usr/local/bin/ffmpeg \
    YT_DLP_PATH=/usr/local/bin/yt-dlp \
    YT_DLP_JS_RUNTIME=node

COPY --from=build /app/node_modules ./node_modules
COPY --chmod=755 --from=yt-dlp /yt-dlp /usr/local/bin/yt-dlp
COPY app.js server.js package.json LICENSE ./
COPY config ./config
COPY db ./db
COPY public ./public
COPY routes ./routes
COPY services ./services
COPY --chmod=755 docker/entrypoint.sh /usr/local/bin/novastream-entrypoint

RUN install -d -o node -g node -m 0750 /data /data/storage
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e 'fetch(`http://127.0.0.1:${process.env.PORT}/health`).then(response => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1));'

ENTRYPOINT ["novastream-entrypoint"]
CMD ["node", "server.js"]
