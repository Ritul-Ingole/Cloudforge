# syntax=docker/dockerfile:1
# CloudForge API image (CF-079). Linux amd64 only. Build from the repository root, normally through
# `pnpm images:build`:  docker build --platform linux/amd64 --target runtime -f apps/api/Dockerfile .
#
# Stages:
#   base     pinned Node image with pnpm (via corepack, version from package.json "packageManager")
#   build    installs, generates the Prisma client, bundles dist/main.js, prunes a production tree
#   runtime  default image: Node only, non-root `node`, no Prisma CLI
#   migrate  one-shot migration job (`prisma migrate deploy`); the only image with the Prisma CLI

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
RUN pnpm --filter @cloudforge/api build \
 && find apps/api/dist -name '*.map' -delete
# The bundles already contain every @cloudforge/* package. Remove them from the build copies of the package.json
# files that `pnpm deploy` reads, so their dependencies (Prisma client, TypeScript, ...) stay out of the runtime trees.
# Prisma stays a devDependency of @cloudforge/db.
RUN <<'EOF'
set -eu
for file in apps/api/package.json packages/db/package.json; do
  node -e '
const fs = require("node:fs");
const file = process.argv[1];
const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
for (const field of ["dependencies", "devDependencies"]) {
  for (const name of Object.keys(pkg[field] ?? {})) {
    if (name.startsWith("@cloudforge/")) delete pkg[field][name];
  }
}
fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
' "$file"
done
EOF
RUN pnpm --filter @cloudforge/api deploy --prod --legacy /out
RUN <<'EOF'
set -eu
# The migrate tree must hold only the db package's devDependencies (the Prisma CLI). Legacy `deploy --dev` also
# installs the root workspace's devDependencies (test tools, the @cloudforge/* packages), so drop them from the
# build copy of the root package.json. Nothing in the migrate image uses them.
node -e '
const fs = require("node:fs");
const file = "package.json";
const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
delete pkg.devDependencies;
fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
'
EOF
RUN pnpm --filter @cloudforge/db deploy --dev --legacy /migrate \
 && rm -rf /migrate/src /migrate/test /migrate/tsconfig.json

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS migrate
ENV NODE_ENV=production
WORKDIR /migrate
COPY --from=build --chown=node:node /migrate ./
USER node
CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /repo/apps/api/dist/main.js ./dist/main.js
RUN mkdir -p .cloudforge/data && chown -R node:node .cloudforge
USER node
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4000/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/main.js"]
