# syntax=docker/dockerfile:1
# CloudForge worker image (CF-079). Linux amd64 only (the Terraform binary is amd64). Build from the
# repository root, normally through `pnpm images:build`:
#   docker build --platform linux/amd64 --target runtime -f apps/worker/Dockerfile .
#
# The worker bundle (dist/main.js) has no external dependencies, so the runtime needs no node_modules.
# It runs from /app and reads its Terraform module and provider lock from ./infra (see deps.ts).
#
# Stages:
#   terraform  downloads Terraform 1.16.7 and checks it against the pinned SHA256 and HashiCorp's SUMS file
#   base       pinned Node image with pnpm (via corepack)
#   build      installs, generates the Prisma client and bundles dist/main.js
#   runtime    default image: Node, Terraform, non-root `node`

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS terraform
ARG TERRAFORM_VERSION=1.16.7
# SHA256 of terraform_1.16.7_linux_amd64.zip, copied from terraform_1.16.7_SHA256SUMS (TECH_STACK §3.1).
ARG TERRAFORM_SHA256_LINUX_AMD64=5454efcf7fc87f0c2113111b9a5c7182f0ca1c6f0f23a1e110a50770a8fe473b
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /tmp/terraform
RUN set -eu; \
    base="https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}"; \
    archive="terraform_${TERRAFORM_VERSION}_linux_amd64.zip"; \
    curl -fsSL --proto '=https' --tlsv1.2 -o "$archive" "$base/$archive"; \
    curl -fsSL --proto '=https' --tlsv1.2 -o SHA256SUMS "$base/terraform_${TERRAFORM_VERSION}_SHA256SUMS"; \
    grep -F "  $archive" SHA256SUMS > official.sha256; \
    sha256sum -c official.sha256; \
    echo "${TERRAFORM_SHA256_LINUX_AMD64}  $archive" | sha256sum -c -; \
    unzip -o "$archive" terraform -d /usr/local/bin; \
    chmod 0755 /usr/local/bin/terraform; \
    cd /; \
    rm -rf /tmp/terraform

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true
RUN corepack enable
WORKDIR /repo

FROM base AS build
ARG CF_BUILD_COMMIT=dev
ENV CF_BUILD_COMMIT=$CF_BUILD_COMMIT
COPY . .
RUN --mount=type=cache,id=cloudforge-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store
RUN pnpm db:generate
RUN pnpm --filter @cloudforge/worker build \
 && find apps/worker/dist -name '*.map' -delete

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=terraform /usr/local/bin/terraform /usr/local/bin/terraform
COPY --from=build /repo/apps/worker/package.json ./package.json
COPY --from=build /repo/apps/worker/dist/main.js ./dist/main.js
COPY --from=build /repo/infra/modules/local-docker ./infra/modules/local-docker
COPY --from=build /repo/infra/provider-locks/local-docker ./infra/provider-locks/local-docker
RUN mkdir -p .cloudforge/data && chown -R node:node .cloudforge
USER node
CMD ["node", "dist/main.js"]
