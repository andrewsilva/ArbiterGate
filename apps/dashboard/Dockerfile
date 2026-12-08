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

RUN pnpm install --frozen-lockfile --filter @arbitergate/dashboard...

COPY packages/contracts ./packages/contracts
COPY packages/sdk ./packages/sdk
COPY apps/dashboard ./apps/dashboard

RUN pnpm exec nx run dashboard:build

FROM nginx:1.28-alpine AS runtime
COPY apps/dashboard/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/apps/dashboard/dist/browser /usr/share/nginx/html

EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
