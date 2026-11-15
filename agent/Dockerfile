# ─────────────────────────────────────────────────────────────
# HomeLab Control Plane — agent image (optional; usually run on
# each managed host directly via `node dist/index.js`).
# ─────────────────────────────────────────────────────────────

FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund || npm install --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ─────────────────────────────────────────────────────────────

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund

COPY --from=build /app/dist ./dist

USER node
CMD ["node", "dist/index.js"]
