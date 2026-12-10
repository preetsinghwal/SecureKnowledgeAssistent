# syntax=docker/dockerfile:1

# ---- build: compile TypeScript
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build

# ---- runtime
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    SKA_MODELS_DIR=/opt/models \
    SKA_DOCS_DIR=/app/data/docs \
    SKA_SKIP_DOTENV=1
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist

# Bake the model weights into the image so the container starts offline.
RUN mkdir -p /opt/models && node dist/cli.js download-models && chown -R node:node /opt/models

COPY data ./data
COPY public ./public
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

USER node
ENV SKA_ALLOW_MODEL_DOWNLOAD=false
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=3s --start-period=60s --retries=6 \
    CMD node -e "fetch('http://127.0.0.1:8000/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/entrypoint.sh"]
CMD ["serve"]
