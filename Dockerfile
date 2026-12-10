# Build stage: better-sqlite3 (used by @actual-app/api) is a native module. Prebuilt binaries are
# normally downloaded, but keep a toolchain here so it can compile when none matches the platform.
FROM node:22.24.0-alpine3.25 AS deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22.24.0-alpine3.25

ENV NODE_ENV=production \
    PLAID2ACTUAL_DOCKER=true \
    APP_BIND_ADDRESS=0.0.0.0

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json index.js cli.js config.js actual.js plaid.js docker-entrypoint.sh ./
COPY public ./public
RUN chmod +x docker-entrypoint.sh && mkdir -p /config

VOLUME /config
# Plaid Link page, only served while running `setup` or `relink`
EXPOSE 3000
ENTRYPOINT ["/app/docker-entrypoint.sh"]
