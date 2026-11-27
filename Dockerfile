# d:\Project\cubeduel\Dockerfile — Production container image for CubeDuel (Next.js + Socket.io + Prisma)
FROM node:22-slim AS base

RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci

COPY prisma ./prisma
RUN npx prisma generate

COPY . .
RUN npm run build

RUN mkdir -p /data
ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV DATABASE_URL=file:/data/cubeduel.db

EXPOSE 3000

CMD ["sh", "-c", "npx prisma db push && npm run start"]
