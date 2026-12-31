# Backend: API + BitriPay Lite + USSD/SMS channels. Built from the repository root: docker build -f backend/api/Dockerfile .
FROM node:22-alpine AS build
WORKDIR /app
# better-sqlite3 is a native module. Its install step downloads a prebuilt binary and, when that download fails,
# falls back to compiling from source — which needs a toolchain this base image does not carry, so the fallback
# itself fails and takes the whole build with it. That is exactly what happened on 2026-12-01, fourteen minutes
# after a green run, with no change to any native module: the download was simply unavailable for one run. These
# three packages make the fallback work instead of failing. On a normal build nothing uses them. The build stage is
# discarded at the second FROM, so none of this reaches the published image.
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json* ./
COPY shared/core/package.json shared/core/
COPY shared/bitriqr/package.json shared/bitriqr/
COPY shared/charts/package.json shared/charts/
COPY shared/sdk-node/package.json shared/sdk-node/
COPY shared/sdk-js/package.json shared/sdk-js/
COPY backend/api/package.json backend/api/
COPY frontend/web/package.json frontend/web/
COPY frontend/admin/package.json frontend/admin/
# Every workspace, deliberately. Narrowing this to the API's own workspaces looks right and does not work:
# shared/charts compiles src/react.tsx and declares react only as a peer dependency, so the @types/react it needs
# arrives by hoisting from the two consoles. Leave them out and `npm run build:shared` below fails on charts. The
# consoles each declare @types/react themselves, which is why their own images can and do narrow this.
RUN npm install --workspaces --include-workspace-root
COPY shared/core shared/core
COPY shared/bitriqr shared/bitriqr
COPY shared/charts shared/charts
COPY shared/sdk-node shared/sdk-node
COPY shared/sdk-js shared/sdk-js
COPY backend/api backend/api
RUN npm run build:shared && npm run build -w @bitripay/api
# The runtime stage copies node_modules wholesale, so the build toolchain is dropped before it is copied: TypeScript,
# vitest, eslint, prettier, knip and playwright-core are what most dependency advisories land in, and none of them
# runs in production. The compiled better-sqlite3 binary and every runtime dependency survive this pass.
#
# What it cannot drop: react, react-dom and react-router-dom. They are runtime dependencies of the two consoles, and
# because the root manifest declares those workspaces npm never treats them as removable. They are inert here —
# nothing in the API requires them — but they are present, and that is worth knowing rather than claiming a clean
# production tree.
RUN npm install --omit=dev --workspaces --include-workspace-root
# Workspace-local modules (a dependency npm could not hoist) live next to the package; make the directories exist so
# the runtime stage can copy them unconditionally. After the pass above, because it may remove them.
RUN mkdir -p backend/api/node_modules shared/core/node_modules shared/bitriqr/node_modules shared/charts/node_modules

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
# Which commit this image was built from. The container carries no .git, so it cannot work this out for itself:
# scripts/deploy.sh and deploy/auto-deploy.sh pass it in, and /api/health reports it. Without it a deploy that
# silently did not happen looks exactly like one that did.
ARG BUILD_SHA=""
ARG BUILD_TIME=""
ENV BUILD_SHA=$BUILD_SHA
ENV BUILD_TIME=$BUILD_TIME
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/shared/core shared/core
COPY --from=build /app/shared/bitriqr shared/bitriqr
COPY --from=build /app/shared/charts shared/charts
COPY --from=build /app/backend/api/node_modules backend/api/node_modules
COPY --from=build /app/backend/api/dist backend/api/dist
COPY --from=build /app/backend/api/public backend/api/public
COPY --from=build /app/backend/api/package.json backend/api/package.json
RUN mkdir -p /data
EXPOSE 4000
CMD ["node", "backend/api/dist/index.js"]
