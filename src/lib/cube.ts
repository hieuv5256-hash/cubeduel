// d:\Project\cubeduel\src\lib\cube.ts — WCA 3x3 scramble generator, state simulator, and time formatting / TypeScript

import type { CubeState, FaceKey, Penalty } from "./types";

const FACES: FaceKey[] = ["U", "D", "L", "R", "F", "B"];
const MODIFIERS = ["", "'", "2"] as const;

const OPPOSITE_AXIS: Record<FaceKey, number> = {
  U: 0,
  D: 0,
  L: 1,
  R: 1,
  F: 2,
  B: 2,
};

export const FACE_COLORS: Record<FaceKey, { hex: string; label: string }> = {
  U: { hex: "#f8fafc", label: "White" },
  D: { hex: "#facc15", label: "Yellow" },
  F: { hex: "#22c55e", label: "Green" },
  B: { hex: "#3b82f6", label: "Blue" },
  R: { hex: "#ef4444", label: "Red" },
  L: { hex: "#f97316", label: "Orange" },
};

/**
 * Generates a standard 20-move 3x3 scramble without consecutive same-face
 * moves or redundant opposite-axis sequences (e.g. R L R).
 */
export function generateScramble(length = 20): string {
  const moves: string[] = [];
  let prevFace: FaceKey | null = null;
  let prevPrevFace: FaceKey | null = null;

  for (let i = 0; i < length; i++) {
    const candidates = FACES.filter((face) => {
      if (face === prevFace) return false;
      if (
        prevFace &&
        prevPrevFace &&
        OPPOSITE_AXIS[face] === OPPOSITE_AXIS[prevFace] &&
        face === prevPrevFace
      ) {
        return false;
      }
      return true;
    });

    const face = candidates[Math.floor(Math.random() * candidates.length)];
    const mod = MODIFIERS[Math.floor(Math.random() * MODIFIERS.length)];
    moves.push(`${face}${mod}`);
    prevPrevFace = prevFace;
    prevFace = face;
  }

  return moves.join(" ");
}

export function createSolvedCube(): CubeState {
  return {
    U: Array(9).fill("U") as FaceKey[],
    R: Array(9).fill("R") as FaceKey[],
    F: Array(9).fill("F") as FaceKey[],
    D: Array(9).fill("D") as FaceKey[],
    L: Array(9).fill("L") as FaceKey[],
    B: Array(9).fill("B") as FaceKey[],
  };
}

function rotateFaceCW(face: FaceKey[]): FaceKey[] {
  return [
    face[6], face[3], face[0],
    face[7], face[4], face[1],
    face[8], face[5], face[2],
  ];
}

type StickerRef = [FaceKey, number];

function cycleStrips(
  cube: CubeState,
  a: [StickerRef, StickerRef, StickerRef],
  b: [StickerRef, StickerRef, StickerRef],
  c: [StickerRef, StickerRef, StickerRef],
  d: [StickerRef, StickerRef, StickerRef]
): void {
  const savedA = a.map(([f, idx]) => cube[f][idx]);
  const savedB = b.map(([f, idx]) => cube[f][idx]);
  const savedC = c.map(([f, idx]) => cube[f][idx]);
  const savedD = d.map(([f, idx]) => cube[f][idx]);

  for (let i = 0; i < 3; i++) {
    cube[b[i][0]][b[i][1]] = savedA[i];
    cube[c[i][0]][c[i][1]] = savedB[i];
    cube[d[i][0]][d[i][1]] = savedC[i];
    cube[a[i][0]][a[i][1]] = savedD[i];
  }
}

function applyQuarterTurn(cube: CubeState, face: FaceKey): void {
  cube[face] = rotateFaceCW(cube[face]);

  switch (face) {
    case "U":
      cycleStrips(
        cube,
        [["F", 0], ["F", 1], ["F", 2]],
        [["L", 0], ["L", 1], ["L", 2]],
        [["B", 0], ["B", 1], ["B", 2]],
        [["R", 0], ["R", 1], ["R", 2]]
      );
      break;
    case "D":
      cycleStrips(
        cube,
        [["F", 6], ["F", 7], ["F", 8]],
        [["R", 6], ["R", 7], ["R", 8]],
        [["B", 6], ["B", 7], ["B", 8]],
        [["L", 6], ["L", 7], ["L", 8]]
      );
      break;
    case "F":
      cycleStrips(
        cube,
        [["U", 6], ["U", 7], ["U", 8]],
        [["R", 0], ["R", 3], ["R", 6]],
        [["D", 2], ["D", 1], ["D", 0]],
        [["L", 8], ["L", 5], ["L", 2]]
      );
      break;
    case "B":
      cycleStrips(
        cube,
        [["U", 2], ["U", 1], ["U", 0]],
        [["L", 0], ["L", 3], ["L", 6]],
        [["D", 6], ["D", 7], ["D", 8]],
        [["R", 8], ["R", 5], ["R", 2]]
      );
      break;
    case "R":
      cycleStrips(
        cube,
        [["U", 8], ["U", 5], ["U", 2]],
        [["B", 0], ["B", 3], ["B", 6]],
        [["D", 8], ["D", 5], ["D", 2]],
        [["F", 8], ["F", 5], ["F", 2]]
      );
      break;
    case "L":
      cycleStrips(
        cube,
        [["U", 0], ["U", 3], ["U", 6]],
        [["F", 0], ["F", 3], ["F", 6]],
        [["D", 0], ["D", 3], ["D", 6]],
        [["B", 8], ["B", 5], ["B", 2]]
      );
      break;
  }
}

/**
 * Applies a space-separated WCA scramble string to a solved 3x3 cube
 * (White on U, Green on F) and returns the resulting 54-sticker state.
 */
export function applyScramble(scramble: string): CubeState {
  const cube = createSolvedCube();
  const tokens = scramble.trim().split(/\s+/).filter(Boolean);

  for (const token of tokens) {
    const face = token[0] as FaceKey;
    if (!FACES.includes(face)) continue;
    const mod = token.slice(1);
    const turns = mod === "2" ? 2 : mod === "'" ? 3 : 1;
    for (let t = 0; t < turns; t++) {
      applyQuarterTurn(cube, face);
    }
  }

  return cube;
}

export const FACE_ORDER: FaceKey[] = ["U", "R", "F", "D", "L", "B"];

/**
 * Compares a scanned 54-sticker cube state against an expected CubeState.
 * Returns mismatched faces so the UI can highlight which face needs rescanning.
 */
export function compareCubeStates(
  scanned: CubeState | null | undefined,
  expected: CubeState
): { matches: boolean; mismatchedFaces: FaceKey[]; mismatchedStickers: number } {
  if (!scanned) {
    return {
      matches: false,
      mismatchedFaces: [...FACE_ORDER],
      mismatchedStickers: 54,
    };
  }

  const mismatchedFaces: FaceKey[] = [];
  let mismatchedStickers = 0;

  for (const face of FACE_ORDER) {
    const a = scanned[face];
    const b = expected[face];
    if (!Array.isArray(a) || a.length !== 9) {
      mismatchedFaces.push(face);
      mismatchedStickers += 9;
      continue;
    }
    let faceDiff = 0;
    for (let i = 0; i < 9; i++) {
      if (a[i] !== b[i]) faceDiff++;
    }
    if (faceDiff > 0) {
      mismatchedFaces.push(face);
      mismatchedStickers += faceDiff;
    }
  }

  return {
    matches: mismatchedFaces.length === 0,
    mismatchedFaces,
    mismatchedStickers,
  };
}

export function formatSolveTime(
  ms: number | null | undefined,
  penalty: Penalty | string | null = "NONE"
): string {
  if (penalty === "DNF" || ms === null || ms === undefined) {
    return "DNF";
  }
  const safeMs = Math.max(0, Math.round(ms));
  const totalSeconds = safeMs / 1000;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = (totalSeconds % 60).toFixed(2);
  const formatted =
    minutes > 0 ? `${minutes}:${seconds.padStart(5, "0")}` : seconds;
  return penalty === "+2" ? `${formatted}+` : formatted;
}
