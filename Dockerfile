# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:22-bookworm-slim AS server
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
# better-sqlite3 ships prebuilt binaries: skip the node-gyp fallback (no compiler needed).
RUN npm ci --ignore-scripts
COPY server/ ./
RUN npm run build && npm test && npm prune --omit=dev

FROM node:22-bookworm-slim
ARG VERSION=dev
ARG GIT_SHA=
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/config \
    WEB_DIR=/app/web \
    TZ=Europe/Paris \
    APP_VERSION=${VERSION}${GIT_SHA:+-${GIT_SHA}}
LABEL org.opencontainers.image.title="Media Cleaner" \
      org.opencontainers.image.description="Suivi des visionnages Plex/Jellyfin et nettoyage des médias non regardés, avec validation manuelle" \
      org.opencontainers.image.source="https://github.com/ankister/media-cleaner" \
      org.opencontainers.image.version=${VERSION}
WORKDIR /app
COPY --from=server /app/server/package.json ./
COPY --from=server /app/server/node_modules ./node_modules
COPY --from=server /app/server/dist ./dist
COPY --from=web /app/web/dist ./web
VOLUME /config
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
