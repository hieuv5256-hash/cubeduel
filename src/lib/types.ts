// d:\Project\cubeduel\src\lib\types.ts — Shared domain & Socket.io protocol types / TypeScript

export type PlayerRoundStatus =
  | "WAITING"
  | "READY"
  | "INSPECTING"
  | "SOLVING"
  | "FINISHED";

export type Penalty = "NONE" | "+2" | "DNF";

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

export interface PublicParticipantState {
  playerId: string;
  username: string;
  elo: number;
  status: PlayerRoundStatus;
  wantsRematch: boolean;
  connected: boolean;
  // Detailed times remain hidden (null) until BOTH players finish the round
  rawTimeMs: number | null;
  penalty: Penalty | null;
  finalTimeMs: number | null;
  eloBefore: number | null;
  eloAfter: number | null;
}

export interface RoomStatePayload {
  roomCode: string;
  phase: RoomPhase;
  roundNumber: number;
  scramble: string | null;
  cubeState: CubeState | null;
  winnerId: string | null;
  isDraw: boolean;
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
}

export interface MatchHistoryItem {
  id: string;
  roomCode: string;
  roundNumber: number;
  scramble: string;
  createdAt: string;
  winnerId: string | null;
  player1: {
    id: string;
    username: string;
    rawMs: number | null;
    penalty: string;
    finalMs: number | null;
    eloBefore: number;
    eloAfter: number;
  };
  player2: {
    id: string;
    username: string;
    rawMs: number | null;
    penalty: string;
    finalMs: number | null;
    eloBefore: number;
    eloAfter: number;
  };
}
