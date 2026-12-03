# Frontend build. The docker context is the repo root (see docker-compose.yml): the prebuild
# script (apps/web/scripts/build-docs.mjs) copies DOCUMENTATION/ into public/docs.
# Node 26: the runtime pinned for 3.0 (Vite 8 requires 20.19+).
FROM node:26-alpine@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f AS build

WORKDIR /app

# pnpm, at the version of `packageManager` in the root package.json (scripts/infra-config.test.mjs
# checks that they match). The nginx stage below never sees it.
ARG PNPM_VERSION=11.29.0
RUN npm install -g pnpm@${PNPM_VERSION} && npm cache clean --force

# Dependencies (cached layer), from the one workspace lockfile at the repository root.
# `--frozen-lockfile`: the install follows the lockfile exactly; `--filter @review/web`: this
# package alone. apps/server/package.json only lets pnpm match every workspace project to the lockfile.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json ./apps/server/
COPY apps/web/package.json ./apps/web/
RUN pnpm install --frozen-lockfile --filter @review/web

# Frontend sources + product documentation (served in-app on /docs)
COPY apps/web/ ./apps/web/
COPY DOCUMENTATION/ ./DOCUMENTATION/

RUN pnpm --filter @review/web run build

# Stage 2: Serve the application with Nginx
# Pinned version, aligned with the TLS proxy in docker-compose.prod.yml: plain `alpine`
# follows the mainline branch, and a new nginx major can change the `location`/`add_header`
# behaviour that apps/web/nginx.conf relies on.
FROM nginx:1.27.5-alpine@sha256:65645c7bb6a0661892a8b03b89d0743208a18dd2f3f17a54ef4b76fb8e2f2a10

# Same build-args as the backend image: `release.yml` passes them to all three images, and an
# undeclared build-arg is silently ignored. Here they only label the image, so that a running
# container can tell which version it comes from.
ARG APP_VERSION=
ARG GIT_SHA=
ARG BUILD_DATE=

LABEL org.opencontainers.image.title="ReView (frontend)" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later" \
      org.opencontainers.image.source="https://github.com/YvigUnderscore/ReView" \
      org.opencontainers.image.version="$APP_VERSION" \
      org.opencontainers.image.revision="$GIT_SHA" \
      org.opencontainers.image.created="$BUILD_DATE"

COPY --from=build /app/apps/web/dist /usr/share/nginx/html
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf

# The bundle served here aggregates minified MIT/BSD/ISC dependencies: their notices must
# accompany redistribution, and AGPL §13 requires the corresponding source to be offered to
# anyone using the instance. Both files are therefore served with the application.
COPY LICENSE THIRD-PARTY-NOTICES.md /usr/share/nginx/html/

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
