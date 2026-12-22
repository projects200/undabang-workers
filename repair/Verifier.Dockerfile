FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS node
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --chown=1000:1000 package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY --chown=1000:1000 src/ ./src/
COPY --chown=1000:1000 tests/ ./tests/
COPY --chown=1000:1000 migrations/ ./migrations/
COPY --chown=1000:1000 index.js.map repair/frames.mjs ./
USER 1000:1000
