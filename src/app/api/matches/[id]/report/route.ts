// d:\Project\cubeduel\src\app\api\matches\[id]\report\route.ts — Player anti-cheat report endpoint
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/server/db";

export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: matchId } = await context.params;
    const body = (await req.json()) as {
      reporterClientId?: string;
      reason?: string;
      details?: string;
    };

    const clientId = body.reporterClientId?.trim();
    const reason = body.reason?.trim().slice(0, 80);
    const details = body.details?.trim().slice(0, 300) || null;

    if (!clientId || !reason) {
      return NextResponse.json(
        { error: "reporterClientId and reason are required" },
        { status: 400 }
      );
    }

    const [match, reporter] = await Promise.all([
      prisma.match.findUnique({ where: { id: matchId } }),
      prisma.player.findUnique({ where: { clientId } }),
    ]);

    if (!match || !reporter) {
      return NextResponse.json(
        { error: "Match or player not found" },
        { status: 404 }
      );
    }

    if (match.player1Id !== reporter.id && match.player2Id !== reporter.id) {
      return NextResponse.json(
        { error: "Only match participants can report this match" },
        { status: 403 }
      );
    }

    const reportedId =
      match.player1Id === reporter.id ? match.player2Id : match.player1Id;

    const existingReport = await prisma.matchReport.findFirst({
      where: { matchId, reporterId: reporter.id },
    });
    if (existingReport) {
      return NextResponse.json({
        ok: true,
        alreadyReported: true,
        flagged: match.flagged,
        flagReason: match.flagReason,
      });
    }

    const nextFlagReason = match.flagReason
      ? `${match.flagReason}; Reported: ${reason}`
      : `Reported by opponent: ${reason}`;

    await prisma.$transaction([
      prisma.matchReport.create({
        data: {
          matchId,
          reporterId: reporter.id,
          reportedId,
          reason,
          details,
        },
      }),
      prisma.match.update({
        where: { id: matchId },
        data: {
          status: "FLAGGED",
          flagged: true,
          flagReason: nextFlagReason,
        },
      }),
    ]);

    return NextResponse.json({
      ok: true,
      flagged: true,
      flagReason: nextFlagReason,
    });
  } catch (err) {
    console.error("POST /api/matches/[id]/report error:", err);
    return NextResponse.json(
      { error: "Failed to submit report" },
      { status: 500 }
    );
  }
}
