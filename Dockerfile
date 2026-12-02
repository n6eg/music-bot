FROM node:22-bookworm-slim

# System dependencies for Discord voice & YouTube playback:
#   - ffmpeg: genuine Debian FFmpeg with full OpenSSL/GnuTLS + system DNS (avoids static SIGSEGV)
#   - python3: executes yt-dlp zipapp binary
#   - ca-certificates: verified HTTPS roots for YouTube & SoundCloud
#   - curl, unzip: installs Deno JS runtime for yt-dlp EJS challenges
#   - build-essential, libopus-dev: builds native @discordjs/opus cleanly
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    ca-certificates \
    curl \
    unzip \
    build-essential \
    libopus-dev \
  && rm -rf /var/lib/apt/lists/*

# Install Deno JS runtime so yt-dlp solves YouTube signature/n challenges automatically
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh \
  || echo "[docker] Deno install skipped; Node JS runtime fallback will be used"

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .
RUN node yt-dlp-patch.js || true
RUN node scripts/patch-ytdlp.js || true

ENV NODE_ENV=production
ENV FFMPEG_BIN=/usr/bin/ffmpeg

CMD ["node", "index.js"]
