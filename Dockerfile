# Build stage: better-sqlite3 (used by @actual-app/api) is a native module. Prebuilt binaries are
# normally downloaded, but keep a toolchain here so it can compile when none matches the platform.
FROM node:22.24.0-alpine3.25 AS deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22.24.0-alpine3.25

ENV NODE_ENV=production \
    PLAID2ACTUAL_CONFIG_DIR=/config

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
RUN mkdir -p /config

VOLUME /config
# Web UI
EXPOSE 3000
CMD ["node", "/app/src/index.js"]
