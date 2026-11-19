FROM node:22.23.4-bookworm-slim@sha256:aaa4b5baf1ecff3b283486bb1f90405cdda225a3e6f79660d2c559fa510a7292

ARG AERA_BUILD_SHA=""
ENV AERA_BUILD_SHA=$AERA_BUILD_SHA
ENV PNPM_HOME=/pnpm
ENV COREPACK_HOME=/opt/corepack
ENV PATH=$PNPM_HOME:$PATH
RUN mkdir -p "$COREPACK_HOME" \
    && corepack enable \
    && corepack prepare pnpm@10.33.3 --activate

WORKDIR /app
# Deployment checkout may use owner-only umask (0600). Docker COPY preserves
# mode bits, so root-owned sources would be unreadable after USER node.
# Explicit ownership keeps private checkout permissions while allowing the
# unprivileged runtime/migration process to read its application code.
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY --chown=node:node packages ./packages
COPY --chown=node:node apps/api ./apps/api
COPY --chown=node:node apps/worker ./apps/worker
# Public Russian Trusted root CA, verified against the official government certificate.
# Both API and worker enable this additive Node.js trust anchor for T-Business and MAX reads.
COPY --chown=node:node infra/certs/russian_trusted_root_ca.pem /opt/aera/certs/russian_trusted_root_ca.pem

RUN pnpm install --prod --frozen-lockfile --filter @aera/api... --filter @aera/worker...

ENV NODE_ENV=production
USER node
