// d:\Project\cubeduel\src\app\api\evidence\route.ts — Upload & retrieve camera snapshots and short solve clip
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/server/db";
import { getMatchManager } from "@/server/matchManager";

export const dynamic = "force-dynamic";

const MAX_IMG_LEN = 300_000;
const MAX_CLIP_LEN = 2_400_000;

export async function GET(req: NextRequest) {
  const matchId = req.nextUrl.searchParams.get("matchId");
  if (!matchId) {
    return NextResponse.json({ error: "matchId is required" }, { status: 400 });
  }

  const evidences = await prisma.matchEvidence.findMany({
    where: { matchId },
    orderBy: { createdAt: "asc" },
  });

  const payload = evidences.map((e) => ({
    playerId: e.playerId,
    preSolveImg: e.preSolveImg,
    atStopImg: e.atStopImg,
    postSolveImg: e.postSolveImg,
    clipDataUrl: e.clipDataUrl,
    motionScore: e.motionScore,
    warnings: e.warningsJson ? (JSON.parse(e.warningsJson) as string[]) : [],
  }));

  return NextResponse.json({ evidences: payload });
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      roomCode?: string;
      matchId?: string;
      sessionToken?: string;
      preSolveImg?: string | null;
      atStopImg?: string | null;
      postSolveImg?: string | null;
      clipDataUrl?: string | null;
      motionScore?: number | null;
      warnings?: string[];
    };

    if (!body.sessionToken) {
      return NextResponse.json(
        { error: "sessionToken is required" },
        { status: 400 }
      );
    }

    for (const img of [body.preSolveImg, body.atStopImg, body.postSolveImg]) {
      if (img && img.length > MAX_IMG_LEN) {
        return NextResponse.json(
          { error: "Snapshot image exceeds size limit" },
          { status: 413 }
        );
      }
    }

    if (body.clipDataUrl && body.clipDataUrl.length > MAX_CLIP_LEN) {
      return NextResponse.json(
        { error: "Video clip exceeds size limit" },
        { status: 413 }
      );
    }

    const manager = getMatchManager();
    if (!manager) {
      return NextResponse.json(
        { error: "Match manager not initialized" },
        { status: 503 }
      );
    }

    const res = await manager.stageOrSaveEvidence({
      roomCode: body.roomCode,
      matchId: body.matchId,
      sessionToken: body.sessionToken,
      preSolveImg: body.preSolveImg,
      atStopImg: body.atStopImg,
      postSolveImg: body.postSolveImg,
      clipDataUrl: body.clipDataUrl,
      motionScore: body.motionScore,
      warnings: body.warnings,
    });

    if (!res.ok) {
      return NextResponse.json({ error: res.error }, { status: 403 });
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("POST /api/evidence error:", err);
    return NextResponse.json(
      { error: "Invalid evidence payload" },
      { status: 400 }
    );
  }
}
