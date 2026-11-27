// d:\Project\cubeduel\src\components\CubeNet.tsx — 2D unfolded 3x3 cube net visualizer / React
"use client";

import React from "react";
import { FACE_COLORS } from "@/lib/cube";
import type { CubeState, FaceKey } from "@/lib/types";

interface CubeNetProps {
  cubeState: CubeState;
  compact?: boolean;
}

function FaceGrid({
  stickers,
  sizeClass,
}: {
  stickers: FaceKey[];
  sizeClass: string;
}) {
  return (
    <div className="grid grid-cols-3 gap-[2px] rounded bg-zinc-950 p-[2px] ring-1 ring-zinc-800">
      {stickers.map((faceKey, idx) => (
        <span
          key={idx}
          className={`${sizeClass} block rounded-[2px]`}
          style={{ backgroundColor: FACE_COLORS[faceKey].hex }}
          aria-label={FACE_COLORS[faceKey].label}
        />
      ))}
    </div>
  );
}

export function CubeNet({ cubeState, compact = false }: CubeNetProps) {
  const tileSize = compact ? "h-3 w-3 sm:h-3.5 sm:w-3.5" : "h-3.5 w-3.5 sm:h-4 sm:w-4";

  return (
    <div className="inline-flex flex-col items-center gap-1.5 select-none">
      <div className="grid grid-cols-4 gap-1">
        {/* Row 1: U above F */}
        <div />
        <FaceGrid stickers={cubeState.U} sizeClass={tileSize} />
        <div />
        <div />

        {/* Row 2: L F R B */}
        <FaceGrid stickers={cubeState.L} sizeClass={tileSize} />
        <FaceGrid stickers={cubeState.F} sizeClass={tileSize} />
        <FaceGrid stickers={cubeState.R} sizeClass={tileSize} />
        <FaceGrid stickers={cubeState.B} sizeClass={tileSize} />

        {/* Row 3: D below F */}
        <div />
        <FaceGrid stickers={cubeState.D} sizeClass={tileSize} />
        <div />
        <div />
      </div>
      <span className="text-[11px] text-zinc-500">
        WCA: White Top · Green Front
      </span>
    </div>
  );
}
