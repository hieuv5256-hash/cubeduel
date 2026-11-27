// d:\Project\cubeduel\src\app\api\matches\route.ts — Recent 1v1 match history API / Next.js Route Handler

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/server/db";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const playerId = req.nextUrl.searchParams.get("playerId");

  const matches = await prisma.match.findMany({
    where: playerId
      ? {
          OR: [{ player1Id: playerId }, { player2Id: playerId }],
        }
      : undefined,
    orderBy: { createdAt: "desc" },
    take: 20,
    include: {
      player1: { select: { id: true, username: true } },
      player2: { select: { id: true, username: true } },
      _count: { select: { evidences: true } },
    },
  });

  const payload = matches.map((m) => ({
    id: m.id,
    roomCode: m.roomCode,
    roundNumber: m.roundNumber,
    mode: m.mode,
    scramble: m.scramble,
    status: m.status,
    flagged: m.flagged,
    flagReason: m.flagReason,
    createdAt: m.createdAt.toISOString(),
    winnerId: m.winnerId,
    hasEvidence: m._count.evidences > 0,
    player1: {
      id: m.player1.id,
      username: m.player1.username,
      rawMs: m.player1RawMs,
      penalty: m.player1Penalty,
      finalMs: m.player1FinalMs,
      integrity: m.player1Integrity,
      eloBefore: m.player1EloBefore,
      eloAfter: m.player1EloAfter,
    },
    player2: {
      id: m.player2.id,
      username: m.player2.username,
      rawMs: m.player2RawMs,
      penalty: m.player2Penalty,
      finalMs: m.player2FinalMs,
      integrity: m.player2Integrity,
      eloBefore: m.player2EloBefore,
      eloAfter: m.player2EloAfter,
    },
  }));

  return NextResponse.json({ matches: payload });
}
