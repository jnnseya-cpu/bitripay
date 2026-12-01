# Frontend (admin): static build served by nginx. Built from the repository root: docker build -f frontend/admin/Dockerfile .
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
COPY shared/core/package.json shared/core/
COPY shared/bitriqr/package.json shared/bitriqr/
COPY shared/charts/package.json shared/charts/
COPY shared/sdk-node/package.json shared/sdk-node/
COPY shared/sdk-js/package.json shared/sdk-js/
COPY backend/api/package.json backend/api/
COPY frontend/web/package.json frontend/web/
COPY frontend/admin/package.json frontend/admin/
# Only the workspaces this image builds, because installing a workspace means installing its dependencies. The API
# workspace depends on better-sqlite3, a native module whose install step downloads a prebuilt binary and, when that
# download is unavailable, compiles from source with a toolchain this image does not carry — and the console has no
# use for a database driver. Installing it anyway made an unrelated network failure break the console build, which
# is how CI broke on 2026-12-01: fourteen minutes after a green run, with no change to any native module, so the
# download was simply unavailable for one run. Every manifest is still copied above so the workspace graph and the
# lockfile agree.
RUN npm install --include-workspace-root \
      --workspace @bitripay/shared --workspace @bitripay/bitriqr --workspace @bitripay/charts \
      --workspace @bitripay/sdk --workspace @bitripay/checkout-js --workspace @bitripay/admin
COPY shared/core shared/core
COPY shared/bitriqr shared/bitriqr
COPY shared/charts shared/charts
COPY shared/sdk-node shared/sdk-node
COPY shared/sdk-js shared/sdk-js
COPY frontend/admin frontend/admin
RUN npm run build:shared && npm run build -w @bitripay/admin

FROM nginx:alpine
COPY frontend/admin/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/frontend/admin/dist /usr/share/nginx/html
EXPOSE 80
