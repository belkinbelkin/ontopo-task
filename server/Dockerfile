# Build from the repository root:  docker build -f server/Dockerfile .
FROM node:20-alpine AS build
WORKDIR /app

# Workspace manifests first, so a source-only change reuses the install layer.
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci --workspace server --include-workspace-root

COPY server server
RUN npm run build --workspace server

FROM node:20-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY server/package.json server/package.json
RUN npm ci --omit=dev --workspace server --include-workspace-root && npm cache clean --force

COPY --from=build /app/server/dist server/dist
# The migration runner reads .sql files at runtime, so they ship with the image.
COPY server/src/db/migrations server/dist/db/migrations

# Never run the API as root.
USER node
EXPOSE 4000
CMD ["node", "server/dist/index.js"]
