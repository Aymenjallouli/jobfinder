# Jobfinder: one container, Node 22 + the Claude Agent SDK.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4310 \
    DATA_DIR=/app/data

# Install inside Linux: the Agent SDK ships a platform binary per OS, so host
# node_modules must never be copied in (see .dockerignore).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY web ./web
COPY scripts ./scripts
COPY profile.example ./profile.example

RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 4310
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:4310/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--no-warnings=ExperimentalWarning", "src/server.js"]
