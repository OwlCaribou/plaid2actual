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
COPY package.json LICENSE NOTICE ./
COPY src ./src
COPY public ./public
RUN mkdir -p /config

VOLUME /config
# Web UI
EXPOSE 3000
# Healthy once the web server answers (the session check needs no login)
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/session').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "/app/src/index.js"]
