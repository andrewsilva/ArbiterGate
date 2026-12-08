# syntax=docker/dockerfile:1.7
FROM node:22-alpine AS builder
WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json nx.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/core/package.json packages/core/
COPY packages/providers/package.json packages/providers/
COPY packages/persistence/package.json packages/persistence/
COPY packages/sdk/package.json packages/sdk/
COPY integrations/evalloom/package.json integrations/evalloom/
COPY apps/gateway/package.json apps/gateway/
COPY apps/dashboard/package.json apps/dashboard/

RUN pnpm install --frozen-lockfile --filter @arbitergate/gateway...

COPY packages ./packages
COPY integrations ./integrations
COPY apps/gateway ./apps/gateway

RUN pnpm exec nx run gateway:build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4000

COPY --from=builder /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/integrations ./integrations
COPY --from=builder /app/apps/gateway ./apps/gateway

USER node
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4000/health || exit 1

CMD ["node", "apps/gateway/dist/server.js"]
