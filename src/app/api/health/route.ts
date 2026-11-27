// d:\Project\cubeduel\src\app\api\health\route.ts — Healthcheck endpoint for cloud hosts & tunnels
import { NextResponse } from "next/server";
import { prisma } from "@/server/db";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return NextResponse.json({
      ok: true,
      service: "cubeduel",
      uptimeSec: Math.round(process.uptime()),
    });
  } catch {
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
