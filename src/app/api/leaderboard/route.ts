// d:\Project\cubeduel\src\app\api\leaderboard\route.ts — Top players ELO leaderboard API / Next.js Route Handler

import { NextResponse } from "next/server";
import { prisma } from "@/server/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const players = await prisma.player.findMany({
    orderBy: [{ elo: "desc" }, { wins: "desc" }],
    take: 25,
    select: {
      id: true,
      username: true,
      elo: true,
      wins: true,
      losses: true,
      draws: true,
      bestTimeMs: true,
    },
  });

  return NextResponse.json({ players });
}
