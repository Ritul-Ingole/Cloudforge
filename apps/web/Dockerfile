# syntax=docker/dockerfile:1
# CloudForge web image (CF-079). Linux amd64 only. Build from the repository root, normally through
# `pnpm images:build`:  docker build --platform linux/amd64 --target runtime -f apps/web/Dockerfile .
#
# NEXT_PUBLIC_API_URL is inlined into the browser bundle at build time, so it is a build argument.
# The runtime image has no environment file and needs no runtime settings.
#
# Stages:
#   base     pinned Node image with pnpm (via corepack)
#   build    installs and runs `next build` (output: 'standalone'), then adds the static files to the standalone tree
#   runtime  default image: Node only, non-root `node`, serves apps/web/server.js on port 3000

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true
RUN corepack enable
WORKDIR /repo

FROM base AS build
ARG NEXT_PUBLIC_API_URL=http://localhost:4000
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL \
    NEXT_TELEMETRY_DISABLED=1
COPY . .
RUN --mount=type=cache,id=cloudforge-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store
RUN pnpm --filter @cloudforge/web build
RUN set -eu; \
    standalone=apps/web/.next/standalone/apps/web; \
    cp -r apps/web/.next/static "$standalone/.next/static"; \
    if [ -d apps/web/public ]; then cp -r apps/web/public "$standalone/public"; fi

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS runtime
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000
WORKDIR /app
COPY --from=build /repo/apps/web/.next/standalone ./
RUN mkdir -p apps/web/.next/cache && chown -R node:node apps/web/.next/cache
WORKDIR /app/apps/web
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/', { redirect: 'manual' }).then((r) => process.exit(r.status < 500 ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server.js"]
