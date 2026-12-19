# >=22 is required, not just "the current LTS" — yt-dlp's JS-challenge engine
# hard-requires Node >=22.0.0 to consider a `--js-runtimes node` runtime
# "supported" (confirmed via yt-dlp's EJS docs). On node:20, yt-dlp silently
# rejects it and excludes the `web` client (the one bgutil-ytdlp-pot-provider's
# PO token actually applies to) from its default client list, falling back to
# `android_vr` instead — which needs no PO token but has been increasingly
# hitting YouTube's own "Sign in to confirm you're not a bot"/LOGIN_REQUIRED
# on ordinary (non-viral) videos. That silent fallback made check.sh/autoheal's
# canary (a viral video immune to this) look healthy while real downloads on
# a flagged IP kept failing.
FROM node:22-alpine

# Same version as the bgutil-provider image in docker-compose.yml.
ARG BGUTIL_VERSION=2.0.2
# yt-dlp-ejs provides the JS challenge-solver scripts (the "n challenge") that
# run inside the node runtime above — without them yt-dlp warns "n challenge
# solving failed", resolves fewer formats and risks throttled downloads.
# Unpinned on purpose: like yt-dlp itself, the scripts must track YouTube, and
# there is no sidecar to version-match (unlike the bgutil plugin below).
RUN apk add --no-cache ffmpeg python3 py3-pip && \
    pip3 install --break-system-packages --upgrade yt-dlp yt-dlp-ejs "bgutil-ytdlp-pot-provider==${BGUTIL_VERSION}"

WORKDIR /app

# better-sqlite3 has no prebuilt binary for Node 22 on this musl/arch combo,
# so npm install falls back to compiling its native addon from source — which
# needs a real toolchain (make/g++/etc., not just python3). build-base is
# alpine's bundle for that. Removed after the build so it doesn't bloat the
# final image or runtime attack surface.
RUN apk add --no-cache --virtual .build-deps build-base

COPY package*.json ./
RUN npm install --omit=dev

RUN apk del .build-deps

COPY src ./src

EXPOSE 3001

CMD ["node", "src/index.js"]
