# ─────────────────────────────────────────────────────────────
# HomeLab Control Plane — backend
# Multi-stage build: full toolchain → slim runtime.
# Requires Node >= 22.5 (node:sqlite for the SQLite fallback driver).
# ─────────────────────────────────────────────────────────────

FROM node:22-alpine AS build
WORKDIR /app

# Install all deps (including dev) to run tsc.
COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund || npm install --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Migration SQL files are not emitted by tsc — copy them alongside dist so
# migrations.js (which reads dist/db/migrations/<driver>) can find them.
RUN mkdir -p dist/db/migrations && cp -r src/db/migrations/. dist/db/migrations/

# ─────────────────────────────────────────────────────────────

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund

COPY --from=build /app/dist ./dist

# Network discovery uses raw sockets (ping) — grant CAP_NET_RAW to node.
# libcap provides setcap on alpine.
RUN apk add --no-cache libcap && setcap cap_net_raw=+ep /usr/local/bin/node

# The host Docker socket is never mounted into this image/container: in
# docker compose the backend reaches Docker only through the filtered
# docker-socket-proxy sidecar (DOCKER_SOCKET_PATH=http://docker-socket-proxy:2375).
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1

USER node
CMD ["node", "dist/index.js"]
