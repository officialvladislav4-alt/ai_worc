# Self-hosted image. No external services required: data lives in PGLITE_DIR unless DATABASE_URL is set.
FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm i --no-save tsx
COPY . .
ENV ENV=LOCAL PGLITE_DIR=/data PORT=3000
VOLUME ["/data"]
EXPOSE 3000
CMD ["npx", "tsx", "apps/api/src/server.ts"]
