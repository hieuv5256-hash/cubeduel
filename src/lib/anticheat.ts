// d:\Project\cubeduel\src\lib\anticheat.ts — Virtual camera detection & server-side anomaly flagging

const VIRTUAL_CAMERA_PATTERNS = [
  /\bobs\b/i,
  /obs[-\s]*virtual/i,
  /obs[-\s]*camera/i,
  /manycam/i,
  /virtual\s*cam/i,
  /virtual\s*camera/i,
  /snap\s*camera/i,
  /camtwist/i,
  /xsplit/i,
  /streamlabs/i,
  /vdo\.ninja/i,
  /splitcam/i,
  /youcam/i,
  /droidcam/i,
  /iriun/i,
  /epoccam/i,
  /e2esoft\s*vcam/i,
  /ndi\s*webcam/i,
  /nvidia\s*broadcast/i,
];

export function isVirtualCameraLabel(label: string | null | undefined): boolean {
  if (!label) return false;
  return VIRTUAL_CAMERA_PATTERNS.some((rx) => rx.test(label));
}

export interface PlayerAnomalyInput {
  playerId: string;
  username: string;
  elo: number;
  rawTimeMs: number | null;
  penalty: string | null;
  recentValidTimesMs: number[];
  integrityWarnings: string[];
  integrityStatus: string;
}

export interface AnomalyVerdict {
  flagged: boolean;
  reasons: string[];
}

/**
 * Evaluates whether a finished match should be automatically marked FLAGGED
 * based on camera integrity warnings or anomalously fast times relative to ELO/history.
 */
export function evaluateMatchAnomaly(players: PlayerAnomalyInput[]): AnomalyVerdict {
  const reasons: string[] = [];

  for (const p of players) {
    if (p.integrityWarnings.length > 0) {
      reasons.push(
        `${p.username}: camera integrity warning (${p.integrityWarnings[0]})`
      );
    }

    if (p.penalty === "DNF" || p.rawTimeMs === null) continue;

    // Flag sub-5s world-record pace from low/baseline ELO without established sub-8 history
    const hasSub8History = p.recentValidTimesMs.some((t) => t < 8000);
    if (p.rawTimeMs < 5000 && p.elo < 1450 && !hasSub8History) {
      reasons.push(
        `${p.username}: anomalous sub-5s time (${(p.rawTimeMs / 1000).toFixed(2)}s) at ${p.elo} ELO`
      );
      continue;
    }

    // Flag sudden >2.3x speedup vs player's own historical average (>=3 prior solves)
    if (p.recentValidTimesMs.length >= 3) {
      const avg =
        p.recentValidTimesMs.reduce((sum, t) => sum + t, 0) /
        p.recentValidTimesMs.length;
      if (avg >= 9000 && p.rawTimeMs < avg * 0.43) {
        reasons.push(
          `${p.username}: ${(p.rawTimeMs / 1000).toFixed(2)}s vs ${(avg / 1000).toFixed(2)}s avg`
        );
      }
    }
  }

  return {
    flagged: reasons.length > 0,
    reasons,
  };
}
