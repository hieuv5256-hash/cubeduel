# CubeDuel

Real-time 1v1 3x3 Rubik's Cube speedsolving duel platform built with Next.js (App Router), Socket.io, TypeScript, Tailwind CSS, and Prisma.

## Local Development (SQLite)

```powershell
npm.cmd install
npx.cmd prisma db push
npm.cmd run dev
```

Open `http://localhost:3000`.

## Production Build & Tests

```powershell
npm.cmd run test:cube
npx.cmd tsx src/server/e2e.test.ts
npm.cmd run build
npm.cmd run start
```

## Deploy 24/7 on Render (Free Blueprint + PostgreSQL)

`render.yaml` is preconfigured for Render's **free** Web Service + **free** PostgreSQL (`prisma/schema.postgresql.prisma`):

1. Push `d:\Project\cubeduel` to a GitHub repository.
2. In Render Dashboard -> **New** -> **Blueprint** -> connect your GitHub repository.
3. Render automatically provisions `cubeduel` (Node.js + Socket.io) and `cubeduel-db` (PostgreSQL), runs `npm run build:render` (`prisma generate` + `next build`), and starts with `npm run start:render` (`prisma db push` + `tsx server.ts --prod`).
4. Health check runs at `/api/health`.
