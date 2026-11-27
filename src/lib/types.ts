// d:\Project\cubeduel\src\lib\types.ts — Shared domain & Socket.io protocol types / TypeScript

export type MatchMode = "CASUAL" | "RANKED";

export type PlayerRoundStatus =
  | "WAITING"
  | "VERIFYING_SCRAMBLE"
  | "READY"
  | "INSPECTING"
  | "SOLVING"
  | "VERIFYING_SOLVED"
  | "FINISHED";

export type Penalty = "NONE" | "+2" | "DNF";

export type IntegrityReason =
  | "CAMERA_LOST"
  | "TAB_HIDDEN"
  | "WINDOW_BLUR"
  | "STATIC_FRAME_WARNING"
  | "UNSOLVED_DNF";

export type RoomPhase =
  | "WAITING_OPPONENT"
  | "ACTIVE"
  | "COMPLETED";

export type FaceKey = "U" | "R" | "F" | "D" | "L" | "B";

export type CubeState = Record<FaceKey, FaceKey[]>;

export interface PlayerSummary {
  id: string;
  clientId: string;
  username: string;
  elo: number;
  wins: number;
  losses: number;
  draws: number;
  bestTimeMs: number | null;
}

export interface MatchEvidenceSummary {
  playerId: string;
  preSolveImg: string | null;
  atStopImg: string | null;
  postSolveImg: string | null;
  clipDataUrl: string | null;
  motionScore: number | null;
  warnings: string[];
}

export interface PublicParticipantState {
  playerId: string;
  username: string;
  elo: number;
  status: PlayerRoundStatus;
  wantsRematch: boolean;
  connected: boolean;
  integrityStatus: string;
  // Detailed times remain hidden (null) until BOTH players finish the round
  rawTimeMs: number | null;
  penalty: Penalty | null;
  finalTimeMs: number | null;
  eloBefore: number | null;
  eloAfter: number | null;
}

export interface RoomStatePayload {
  roomCode: string;
  mode: MatchMode;
  phase: RoomPhase;
  roundNumber: number;
  matchId: string | null;
  scramble: string | null;
  cubeState: CubeState | null;
  winnerId: string | null;
  isDraw: boolean;
  flagged: boolean;
  flagReason: string | null;
  participants: PublicParticipantState[];
}

export interface PrivateRoundTokenPayload {
  roomCode: string;
  roundNumber: number;
  sessionToken: string;
}

export interface SolveStartedAck {
  roomCode: string;
  roundNumber: number;
  penalty: Penalty;
  inspectElapsedMs: number;
  serverTimestamp: number;
}

export interface SolveFinishedAck {
  roomCode: string;
  roundNumber: number;
  rawTimeMs: number | null;
  penalty: Penalty;
  finalTimeMs: number | null;
  pendingSolvedVerification?: boolean;
}

export interface VerifyCubeResult {
  valid: boolean;
  mismatchedFaces: FaceKey[];
  message?: string;
}

export interface MatchHistoryItem {
  id: string;
  roomCode: string;
  roundNumber: number;
  mode: string;
  scramble: string;
  status: string;
  flagged: boolean;
  flagReason: string | null;
  createdAt: string;
  winnerId: string | null;
  hasEvidence: boolean;
  player1: {
    id: string;
    username: string;
    rawMs: number | null;
    penalty: string;
    finalMs: number | null;
    integrity: string;
    eloBefore: number;
    eloAfter: number;
  };
  player2: {
    id: string;
    username: string;
    rawMs: number | null;
    penalty: string;
    finalMs: number | null;
    integrity: string;
    eloBefore: number;
    eloAfter: number;
  };
}
