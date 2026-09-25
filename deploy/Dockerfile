FROM node:22-bookworm-slim

ARG AERA_BUILD_SHA=""
ENV AERA_BUILD_SHA=$AERA_BUILD_SHA
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps/api ./apps/api
COPY apps/worker ./apps/worker

RUN pnpm install --frozen-lockfile --filter @aera/api... --filter @aera/worker...

ENV NODE_ENV=production
USER node
