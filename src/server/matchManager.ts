// d:\Project\cubeduel\src\server\matchManager.ts — Server-authoritative 1v1 room, queue, WCA timer, camera verification & ELO manager

import crypto from "node:crypto";
import type { Server, Socket } from "socket.io";
import { prisma } from "./db";
import { evaluateMatchAnomaly } from "../lib/anticheat";
import {
  applyScramble,
  compareCubeStates,
  createSolvedCube,
  generateScramble,
} from "../lib/cube";
import { calculateElo } from "../lib/elo";
import type {
  CubeState,
  IntegrityReason,
  MatchEvidenceSummary,
  MatchMode,
  Penalty,
  PlayerRoundStatus,
  PlayerSummary,
  PublicParticipantState,
  RoomPhase,
  RoomStatePayload,
} from "../lib/types";

const INSPECTION_LIMIT_MS = 17_000;
const INSPECTION_PENALTY_THRESHOLD_MS = 15_000;
const INSPECTION_WATCHER_MS = 17_060;
const DISCONNECT_GRACE_MS = 12_000;
const ROOM_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

interface StagedEvidence {
  preSolveImg?: string | null;
  atStopImg?: string | null;
  postSolveImg?: string | null;
  clipDataUrl?: string | null;
  motionScore?: number | null;
  warnings?: string[];
}

interface ParticipantState {
  playerId: string;
  clientId: string;
  username: string;
  elo: number;
  socketId: string;
  connected: boolean;
  status: PlayerRoundStatus;
  sessionToken: string | null;
  inspectStartedNs: bigint | null;
  solveStartedNs: bigint | null;
  inspectTimer: NodeJS.Timeout | null;
  disconnectTimer: NodeJS.Timeout | null;
  rawTimeMs: number | null;
  penalty: Penalty | null;
  finalTimeMs: number | null;
  eloBefore: number | null;
  eloAfter: number | null;
  wantsRematch: boolean;
  integrityStatus: string;
  integrityWarnings: string[];
  evidence: StagedEvidence | null;
}

interface RoomState {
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
  finalizing: boolean;
  participants: ParticipantState[];
}

interface QueueEntry {
  socketId: string;
  playerId: string;
  clientId: string;
  username: string;
  elo: number;
  mode: MatchMode;
}

export class MatchManager {
  private io: Server;
  private rooms = new Map<string, RoomState>();
  private socketToRoom = new Map<string, string>();
  private socketToPlayer = new Map<string, PlayerSummary>();
  private queue: QueueEntry[] = [];
  // Cache completed match tokens briefly so delayed MediaRecorder clip uploads authenticate cleanly
  private completedTokens = new Map<string, { matchId: string; playerId: string }>();

  constructor(io: Server) {
    this.io = io;
  }

  private generateRoomCode(): string {
    for (let attempt = 0; attempt < 20; attempt++) {
      let code = "";
      for (let i = 0; i < 6; i++) {
        code += ROOM_CODE_CHARS[Math.floor(Math.random() * ROOM_CODE_CHARS.length)];
      }
      if (!this.rooms.has(code)) return code;
    }
    return crypto.randomBytes(3).toString("hex").toUpperCase();
  }

  async identifyPlayer(
    socket: Socket,
    clientId: string,
    rawUsername: string
  ): Promise<PlayerSummary> {
    const cleanId = clientId.trim().slice(0, 64) || crypto.randomUUID();
    const cleanName =
      rawUsername.trim().replace(/\s+/g, " ").slice(0, 20) || "Cuber";

    const player = await prisma.player.upsert({
      where: { clientId: cleanId },
      update: { username: cleanName },
      create: {
        clientId: cleanId,
        username: cleanName,
      },
    });

    const summary: PlayerSummary = {
      id: player.id,
      clientId: player.clientId,
      username: player.username,
      elo: player.elo,
      wins: player.wins,
      losses: player.losses,
      draws: player.draws,
      bestTimeMs: player.bestTimeMs,
    };

    this.socketToPlayer.set(socket.id, summary);
    socket.emit("player:identified", summary);

    // Reattach disconnected slot if player returns within grace window
    for (const room of this.rooms.values()) {
      const slot = room.participants.find(
        (p) => p.playerId === summary.id && !p.connected
      );
      if (slot) {
        if (slot.disconnectTimer) {
          clearTimeout(slot.disconnectTimer);
          slot.disconnectTimer = null;
        }
        slot.socketId = socket.id;
        slot.connected = true;
        slot.username = summary.username;
        slot.elo = summary.elo;
        this.socketToRoom.set(socket.id, room.roomCode);
        socket.join(room.roomCode);
        if (slot.sessionToken && room.phase === "ACTIVE") {
          socket.emit("match:token", {
            roomCode: room.roomCode,
            roundNumber: room.roundNumber,
            sessionToken: slot.sessionToken,
          });
        }
        this.broadcastRoomState(room);
      }
    }

    return summary;
  }

  private getIdentifiedPlayer(socket: Socket): PlayerSummary | null {
    return this.socketToPlayer.get(socket.id) ?? null;
  }

  private clearParticipantTimers(p: ParticipantState): void {
    if (p.inspectTimer) {
      clearTimeout(p.inspectTimer);
      p.inspectTimer = null;
    }
    if (p.disconnectTimer) {
      clearTimeout(p.disconnectTimer);
      p.disconnectTimer = null;
    }
  }

  private createParticipant(
    player: PlayerSummary,
    socketId: string
  ): ParticipantState {
    return {
      playerId: player.id,
      clientId: player.clientId,
      username: player.username,
      elo: player.elo,
      socketId,
      connected: true,
      status: "WAITING",
      sessionToken: null,
      inspectStartedNs: null,
      solveStartedNs: null,
      inspectTimer: null,
      disconnectTimer: null,
      rawTimeMs: null,
      penalty: null,
      finalTimeMs: null,
      eloBefore: null,
      eloAfter: null,
      wantsRematch: false,
      integrityStatus: "OK",
      integrityWarnings: [],
      evidence: null,
    };
  }

  private buildPublicRoomState(room: RoomState): RoomStatePayload {
    const revealDetails = room.phase === "COMPLETED";
    const participants: PublicParticipantState[] = room.participants.map((p) => ({
      playerId: p.playerId,
      username: p.username,
      elo: p.elo,
      status: p.status,
      wantsRematch: p.wantsRematch,
      connected: p.connected,
      integrityStatus: p.integrityStatus,
      rawTimeMs: revealDetails ? p.rawTimeMs : null,
      penalty: revealDetails ? p.penalty : null,
      finalTimeMs: revealDetails ? p.finalTimeMs : null,
      eloBefore: revealDetails ? p.eloBefore : null,
      eloAfter: revealDetails ? p.eloAfter : null,
    }));

    return {
      roomCode: room.roomCode,
      mode: room.mode,
      phase: room.phase,
      roundNumber: room.roundNumber,
      matchId: room.matchId,
      scramble: room.scramble,
      cubeState: room.cubeState,
      winnerId: room.winnerId,
      isDraw: room.isDraw,
      flagged: room.flagged,
      flagReason: room.flagReason,
      participants,
    };
  }

  private broadcastRoomState(room: RoomState): void {
    this.io.to(room.roomCode).emit("room:state", this.buildPublicRoomState(room));
  }

  async createRoom(socket: Socket, mode: MatchMode = "CASUAL"): Promise<void> {
    const player = this.getIdentifiedPlayer(socket);
    if (!player) {
      socket.emit("error:message", { message: "Player not identified yet." });
      return;
    }

    this.leaveQueue(socket);
    await this.leaveCurrentRoom(socket, false);

    const safeMode: MatchMode = mode === "RANKED" ? "RANKED" : "CASUAL";
    const roomCode = this.generateRoomCode();
    const room: RoomState = {
      roomCode,
      mode: safeMode,
      phase: "WAITING_OPPONENT",
      roundNumber: 0,
      matchId: null,
      scramble: null,
      cubeState: null,
      winnerId: null,
      isDraw: false,
      flagged: false,
      flagReason: null,
      finalizing: false,
      participants: [this.createParticipant(player, socket.id)],
    };

    this.rooms.set(roomCode, room);
    this.socketToRoom.set(socket.id, roomCode);
    socket.join(roomCode);
    this.broadcastRoomState(room);
  }

  async joinRoom(socket: Socket, rawCode: string): Promise<void> {
    const player = this.getIdentifiedPlayer(socket);
    if (!player) {
      socket.emit("error:message", { message: "Player not identified yet." });
      return;
    }

    const code = rawCode.trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room) {
      socket.emit("error:message", { message: `Room "${code}" not found.` });
      return;
    }

    const existing = room.participants.find((p) => p.playerId === player.id);
    if (existing) {
      if (existing.disconnectTimer) {
        clearTimeout(existing.disconnectTimer);
        existing.disconnectTimer = null;
      }
      existing.socketId = socket.id;
      existing.connected = true;
      this.socketToRoom.set(socket.id, room.roomCode);
      socket.join(room.roomCode);
      this.broadcastRoomState(room);
      if (existing.sessionToken && room.phase === "ACTIVE") {
        socket.emit("match:token", {
          roomCode: room.roomCode,
          roundNumber: room.roundNumber,
          sessionToken: existing.sessionToken,
        });
      }
      return;
    }

    if (room.participants.length >= 2) {
      socket.emit("error:message", { message: `Room "${code}" is already full.` });
      return;
    }

    this.leaveQueue(socket);
    await this.leaveCurrentRoom(socket, false);

    room.participants.push(this.createParticipant(player, socket.id));
    this.socketToRoom.set(socket.id, code);
    socket.join(code);

    this.startRound(room);
  }

  async joinQueue(socket: Socket, mode: MatchMode = "CASUAL"): Promise<void> {
    const player = this.getIdentifiedPlayer(socket);
    if (!player) {
      socket.emit("error:message", { message: "Player not identified yet." });
      return;
    }

    const safeMode: MatchMode = mode === "RANKED" ? "RANKED" : "CASUAL";
    await this.leaveCurrentRoom(socket, false);

    this.queue = this.queue.filter(
      (q) =>
        q.socketId !== socket.id &&
        q.playerId !== player.id &&
        this.io.sockets.sockets.has(q.socketId)
    );

    const matchIdx = this.queue.findIndex((q) => q.mode === safeMode);
    if (matchIdx === -1) {
      this.queue.push({
        socketId: socket.id,
        playerId: player.id,
        clientId: player.clientId,
        username: player.username,
        elo: player.elo,
        mode: safeMode,
      });
      socket.emit("queue:status", { queued: true, mode: safeMode });
      return;
    }

    const [opponentEntry] = this.queue.splice(matchIdx, 1);
    const opponentSocket = this.io.sockets.sockets.get(opponentEntry.socketId);
    if (!opponentSocket) {
      this.queue.push({
        socketId: socket.id,
        playerId: player.id,
        clientId: player.clientId,
        username: player.username,
        elo: player.elo,
        mode: safeMode,
      });
      socket.emit("queue:status", { queued: true, mode: safeMode });
      return;
    }

    const opponentSummary =
      this.socketToPlayer.get(opponentEntry.socketId) ?? {
        id: opponentEntry.playerId,
        clientId: opponentEntry.clientId,
        username: opponentEntry.username,
        elo: opponentEntry.elo,
        wins: 0,
        losses: 0,
        draws: 0,
        bestTimeMs: null,
      };

    const roomCode = this.generateRoomCode();
    const room: RoomState = {
      roomCode,
      mode: safeMode,
      phase: "ACTIVE",
      roundNumber: 0,
      matchId: null,
      scramble: null,
      cubeState: null,
      winnerId: null,
      isDraw: false,
      flagged: false,
      flagReason: null,
      finalizing: false,
      participants: [
        this.createParticipant(opponentSummary, opponentSocket.id),
        this.createParticipant(player, socket.id),
      ],
    };

    this.rooms.set(roomCode, room);
    this.socketToRoom.set(opponentSocket.id, roomCode);
    this.socketToRoom.set(socket.id, roomCode);
    opponentSocket.join(roomCode);
    socket.join(roomCode);

    opponentSocket.emit("queue:status", { queued: false, mode: safeMode });
    socket.emit("queue:status", { queued: false, mode: safeMode });

    this.startRound(room);
  }

  leaveQueue(socket: Socket): void {
    const before = this.queue.length;
    this.queue = this.queue.filter((q) => q.socketId !== socket.id);
    if (this.queue.length !== before) {
      socket.emit("queue:status", { queued: false });
    }
  }

  private startRound(room: RoomState): void {
    room.roundNumber += 1;
    room.phase = "ACTIVE";
    room.matchId = null;
    room.winnerId = null;
    room.isDraw = false;
    room.flagged = false;
    room.flagReason = null;
    room.finalizing = false;
    room.scramble = generateScramble(20);
    room.cubeState = applyScramble(room.scramble);

    const initialStatus: PlayerRoundStatus =
      room.mode === "RANKED" ? "VERIFYING_SCRAMBLE" : "READY";

    for (const p of room.participants) {
      this.clearParticipantTimers(p);
      p.status = initialStatus;
      p.sessionToken = crypto.randomBytes(24).toString("hex");
      p.inspectStartedNs = null;
      p.solveStartedNs = null;
      p.rawTimeMs = null;
      p.penalty = null;
      p.finalTimeMs = null;
      p.eloBefore = null;
      p.eloAfter = null;
      p.wantsRematch = false;
      p.integrityStatus = "OK";
      p.integrityWarnings = [];
      p.evidence = null;
    }

    this.broadcastRoomState(room);

    for (const p of room.participants) {
      this.io.to(p.socketId).emit("match:token", {
        roomCode: room.roomCode,
        roundNumber: room.roundNumber,
        sessionToken: p.sessionToken,
      });
    }
  }

  private validateAction(
    socket: Socket,
    roomCode: string,
    sessionToken: string,
    allowedStatuses: PlayerRoundStatus[]
  ): { room: RoomState; participant: ParticipantState } | null {
    const code = roomCode.trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room || room.phase !== "ACTIVE") {
      socket.emit("error:message", { message: "Match is not active." });
      return null;
    }

    const participant = room.participants.find((p) => p.socketId === socket.id);
    if (!participant) {
      socket.emit("error:message", { message: "You are not a participant in this room." });
      return null;
    }

    if (!sessionToken || participant.sessionToken !== sessionToken) {
      socket.emit("error:message", { message: "Invalid session_token." });
      return null;
    }

    if (!allowedStatuses.includes(participant.status)) {
      socket.emit("error:message", {
        message: `Invalid state transition from ${participant.status}.`,
      });
      return null;
    }

    return { room, participant };
  }

  handleVerifyScramble(
    socket: Socket,
    payload: { roomCode: string; sessionToken: string; scannedCube: CubeState }
  ): void {
    const ctx = this.validateAction(
      socket,
      payload.roomCode,
      payload.sessionToken,
      ["VERIFYING_SCRAMBLE"]
    );
    if (!ctx) return;

    const { room, participant } = ctx;
    if (!room.cubeState) return;

    const result = compareCubeStates(payload.scannedCube, room.cubeState);
    if (!result.matches) {
      socket.emit("match:scramble_rejected", {
        valid: false,
        mismatchedFaces: result.mismatchedFaces,
        message: `Scramble mismatch on face(s): ${result.mismatchedFaces.join(", ")} (${result.mismatchedStickers} sticker(s) differ).`,
      });
      return;
    }

    participant.status = "READY";
    socket.emit("match:scramble_verified", { valid: true, mismatchedFaces: [] });
    this.broadcastRoomState(room);
  }

  handleVerifySolved(
    socket: Socket,
    payload: {
      roomCode: string;
      sessionToken: string;
      scannedCube?: CubeState;
      abortAsDnf?: boolean;
    }
  ): void {
    const ctx = this.validateAction(
      socket,
      payload.roomCode,
      payload.sessionToken,
      ["VERIFYING_SOLVED"]
    );
    if (!ctx) return;

    const { room, participant } = ctx;

    if (payload.abortAsDnf) {
      participant.penalty = "DNF";
      participant.rawTimeMs = null;
      participant.finalTimeMs = null;
      participant.integrityStatus = "UNSOLVED_DNF";
      participant.status = "FINISHED";

      this.io.to(participant.socketId).emit("match:finished_ack", {
        roomCode: room.roomCode,
        roundNumber: room.roundNumber,
        rawTimeMs: null,
        penalty: "DNF",
        finalTimeMs: null,
      });

      this.broadcastRoomState(room);
      void this.checkRoundComplete(room);
      return;
    }

    const result = compareCubeStates(payload.scannedCube, createSolvedCube());
    if (!result.matches) {
      socket.emit("match:solved_rejected", {
        valid: false,
        mismatchedFaces: result.mismatchedFaces,
        message: `Cube is not solved on face(s): ${result.mismatchedFaces.join(", ")}. Rescan or claim DNF.`,
      });
      return;
    }

    participant.status = "FINISHED";
    this.io.to(participant.socketId).emit("match:finished_ack", {
      roomCode: room.roomCode,
      roundNumber: room.roundNumber,
      rawTimeMs: participant.rawTimeMs,
      penalty: participant.penalty ?? "NONE",
      finalTimeMs: participant.finalTimeMs,
      pendingSolvedVerification: false,
    });

    this.broadcastRoomState(room);
    void this.checkRoundComplete(room);
  }

  handleIntegrityViolation(
    socket: Socket,
    payload: { roomCode: string; sessionToken: string; reason: IntegrityReason }
  ): void {
    const ctx = this.validateAction(
      socket,
      payload.roomCode,
      payload.sessionToken,
      ["VERIFYING_SCRAMBLE", "READY", "INSPECTING", "SOLVING", "VERIFYING_SOLVED"]
    );
    if (!ctx) return;

    const { room, participant } = ctx;
    if (room.mode !== "RANKED") return;

    const reason = payload.reason;
    if (!participant.integrityWarnings.includes(reason)) {
      participant.integrityWarnings.push(reason);
    }

    if (reason === "STATIC_FRAME_WARNING") {
      if (participant.integrityStatus === "OK") {
        participant.integrityStatus = "WARNING";
      }
      this.broadcastRoomState(room);
      return;
    }

    // Hard DNF enforcement on camera stream loss or tab/window departure during active phase
    if (
      participant.status === "INSPECTING" ||
      participant.status === "SOLVING" ||
      participant.status === "VERIFYING_SOLVED"
    ) {
      if (participant.inspectTimer) {
        clearTimeout(participant.inspectTimer);
        participant.inspectTimer = null;
      }

      participant.integrityStatus = reason;
      participant.penalty = "DNF";
      participant.rawTimeMs = null;
      participant.finalTimeMs = null;
      participant.status = "FINISHED";

      this.io.to(participant.socketId).emit("match:finished_ack", {
        roomCode: room.roomCode,
        roundNumber: room.roundNumber,
        rawTimeMs: null,
        penalty: "DNF",
        finalTimeMs: null,
      });

      this.broadcastRoomState(room);
      void this.checkRoundComplete(room);
    }
  }

  handleInspect(
    socket: Socket,
    payload: { roomCode: string; sessionToken: string }
  ): void {
    const ctx = this.validateAction(
      socket,
      payload.roomCode,
      payload.sessionToken,
      ["READY"]
    );
    if (!ctx) return;

    const { room, participant } = ctx;
    participant.status = "INSPECTING";
    participant.inspectStartedNs = process.hrtime.bigint();

    participant.inspectTimer = setTimeout(() => {
      if (participant.status !== "INSPECTING" || room.phase !== "ACTIVE") return;
      participant.inspectTimer = null;
      participant.penalty = "DNF";
      participant.rawTimeMs = null;
      participant.finalTimeMs = null;
      participant.status = "FINISHED";

      this.io.to(participant.socketId).emit("match:finished_ack", {
        roomCode: room.roomCode,
        roundNumber: room.roundNumber,
        rawTimeMs: null,
        penalty: "DNF",
        finalTimeMs: null,
      });

      this.broadcastRoomState(room);
      void this.checkRoundComplete(room);
    }, INSPECTION_WATCHER_MS);

    this.broadcastRoomState(room);
  }

  handleStart(
    socket: Socket,
    payload: { roomCode: string; sessionToken: string }
  ): void {
    const ctx = this.validateAction(
      socket,
      payload.roomCode,
      payload.sessionToken,
      ["INSPECTING"]
    );
    if (!ctx) return;

    const { room, participant } = ctx;
    if (participant.inspectTimer) {
      clearTimeout(participant.inspectTimer);
      participant.inspectTimer = null;
    }

    const nowNs = process.hrtime.bigint();
    const inspectElapsedMs = participant.inspectStartedNs
      ? Number(nowNs - participant.inspectStartedNs) / 1_000_000
      : 0;

    if (inspectElapsedMs > INSPECTION_LIMIT_MS) {
      participant.penalty = "DNF";
      participant.rawTimeMs = null;
      participant.finalTimeMs = null;
      participant.status = "FINISHED";

      this.io.to(participant.socketId).emit("match:finished_ack", {
        roomCode: room.roomCode,
        roundNumber: room.roundNumber,
        rawTimeMs: null,
        penalty: "DNF",
        finalTimeMs: null,
      });

      this.broadcastRoomState(room);
      void this.checkRoundComplete(room);
      return;
    }

    const penalty: Penalty =
      inspectElapsedMs > INSPECTION_PENALTY_THRESHOLD_MS ? "+2" : "NONE";

    participant.penalty = penalty;
    participant.solveStartedNs = nowNs;
    participant.status = "SOLVING";

    this.io.to(participant.socketId).emit("match:solve_started", {
      roomCode: room.roomCode,
      roundNumber: room.roundNumber,
      penalty,
      inspectElapsedMs: Math.round(inspectElapsedMs),
      serverTimestamp: Date.now(),
    });

    this.broadcastRoomState(room);
  }

  handleStop(
    socket: Socket,
    payload: { roomCode: string; sessionToken: string; clientSolveMs?: number }
  ): void {
    const ctx = this.validateAction(
      socket,
      payload.roomCode,
      payload.sessionToken,
      ["SOLVING"]
    );
    if (!ctx) return;

    const { room, participant } = ctx;
    const nowNs = process.hrtime.bigint();
    const serverSolveMs = participant.solveStartedNs
      ? Number(nowNs - participant.solveStartedNs) / 1_000_000
      : 0;

    const clientMs = payload.clientSolveMs;
    let verifiedRawMs = Math.max(50, Math.round(serverSolveMs));
    if (
      typeof clientMs === "number" &&
      Number.isFinite(clientMs) &&
      clientMs >= 50 &&
      clientMs <= serverSolveMs + 250 &&
      serverSolveMs - clientMs <= 2000
    ) {
      verifiedRawMs = Math.round(clientMs);
    }

    const penalty: Penalty = participant.penalty ?? "NONE";
    const finalTimeMs =
      penalty === "DNF"
        ? null
        : verifiedRawMs + (penalty === "+2" ? 2000 : 0);

    participant.rawTimeMs = verifiedRawMs;
    participant.penalty = penalty;
    participant.finalTimeMs = finalTimeMs;

    if (room.mode === "RANKED" && penalty !== "DNF") {
      participant.status = "VERIFYING_SOLVED";
      this.io.to(participant.socketId).emit("match:finished_ack", {
        roomCode: room.roomCode,
        roundNumber: room.roundNumber,
        rawTimeMs: verifiedRawMs,
        penalty,
        finalTimeMs,
        pendingSolvedVerification: true,
      });
      this.broadcastRoomState(room);
      return;
    }

    participant.status = "FINISHED";
    this.io.to(participant.socketId).emit("match:finished_ack", {
      roomCode: room.roomCode,
      roundNumber: room.roundNumber,
      rawTimeMs: verifiedRawMs,
      penalty,
      finalTimeMs,
      pendingSolvedVerification: false,
    });

    this.broadcastRoomState(room);
    void this.checkRoundComplete(room);
  }

  async stageOrSaveEvidence(input: {
    roomCode?: string;
    matchId?: string;
    sessionToken: string;
    preSolveImg?: string | null;
    atStopImg?: string | null;
    postSolveImg?: string | null;
    clipDataUrl?: string | null;
    motionScore?: number | null;
    warnings?: string[];
  }): Promise<{ ok: boolean; error?: string }> {
    const token = input.sessionToken?.trim();
    if (!token) return { ok: false, error: "Missing sessionToken" };

    // 1. Check active room first
    if (input.roomCode) {
      const room = this.rooms.get(input.roomCode.trim().toUpperCase());
      if (room) {
        const participant = room.participants.find((p) => p.sessionToken === token);
        if (participant) {
          if (room.matchId) {
            await this.upsertEvidenceRecord(room.matchId, participant.playerId, input);
            return { ok: true };
          }
          participant.evidence = {
            preSolveImg: input.preSolveImg ?? participant.evidence?.preSolveImg ?? null,
            atStopImg: input.atStopImg ?? participant.evidence?.atStopImg ?? null,
            postSolveImg: input.postSolveImg ?? participant.evidence?.postSolveImg ?? null,
            clipDataUrl: input.clipDataUrl ?? participant.evidence?.clipDataUrl ?? null,
            motionScore:
              typeof input.motionScore === "number"
                ? input.motionScore
                : participant.evidence?.motionScore ?? null,
            warnings: input.warnings ?? participant.evidence?.warnings ?? [],
          };
          return { ok: true };
        }
      }
    }

    // 2. Fallback to recently completed match cache (e.g., clip uploaded right after round finished)
    const cached = this.completedTokens.get(token);
    if (cached) {
      await this.upsertEvidenceRecord(cached.matchId, cached.playerId, input);
      return { ok: true };
    }

    return { ok: false, error: "Invalid or expired match evidence session" };
  }

  private async upsertEvidenceRecord(
    matchId: string,
    playerId: string,
    input: StagedEvidence
  ): Promise<void> {
    const existing = await prisma.matchEvidence.findUnique({
      where: { matchId_playerId: { matchId, playerId } },
    });

    await prisma.matchEvidence.upsert({
      where: { matchId_playerId: { matchId, playerId } },
      update: {
        preSolveImg: input.preSolveImg ?? existing?.preSolveImg ?? null,
        atStopImg: input.atStopImg ?? existing?.atStopImg ?? null,
        postSolveImg: input.postSolveImg ?? existing?.postSolveImg ?? null,
        clipDataUrl: input.clipDataUrl ?? existing?.clipDataUrl ?? null,
        motionScore:
          typeof input.motionScore === "number"
            ? input.motionScore
            : existing?.motionScore ?? null,
        warningsJson: input.warnings
          ? JSON.stringify(input.warnings)
          : existing?.warningsJson ?? null,
      },
      create: {
        matchId,
        playerId,
        preSolveImg: input.preSolveImg ?? null,
        atStopImg: input.atStopImg ?? null,
        postSolveImg: input.postSolveImg ?? null,
        clipDataUrl: input.clipDataUrl ?? null,
        motionScore: typeof input.motionScore === "number" ? input.motionScore : null,
        warningsJson: input.warnings ? JSON.stringify(input.warnings) : null,
      },
    });
  }

  private async getRecentPlayerTimes(playerId: string): Promise<number[]> {
    const recent = await prisma.match.findMany({
      where: {
        OR: [{ player1Id: playerId }, { player2Id: playerId }],
      },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: {
        player1Id: true,
        player1RawMs: true,
        player1Penalty: true,
        player2RawMs: true,
        player2Penalty: true,
      },
    });

    const times: number[] = [];
    for (const m of recent) {
      const isP1 = m.player1Id === playerId;
      const raw = isP1 ? m.player1RawMs : m.player2RawMs;
      const pen = isP1 ? m.player1Penalty : m.player2Penalty;
      if (raw !== null && pen !== "DNF") {
        times.push(raw);
      }
    }
    return times;
  }

  private async checkRoundComplete(room: RoomState): Promise<void> {
    if (room.finalizing || room.phase !== "ACTIVE") return;
    if (room.participants.length < 2) return;
    if (!room.participants.every((p) => p.status === "FINISHED")) return;

    room.finalizing = true;
    const [p1, p2] = room.participants;

    let score1: 1 | 0.5 | 0 = 0.5;
    let winnerId: string | null = null;
    let isDraw = false;

    if (p1.finalTimeMs === null && p2.finalTimeMs === null) {
      score1 = 0.5;
      isDraw = true;
    } else if (p1.finalTimeMs === null) {
      score1 = 0;
      winnerId = p2.playerId;
    } else if (p2.finalTimeMs === null) {
      score1 = 1;
      winnerId = p1.playerId;
    } else if (p1.finalTimeMs < p2.finalTimeMs) {
      score1 = 1;
      winnerId = p1.playerId;
    } else if (p2.finalTimeMs < p1.finalTimeMs) {
      score1 = 0;
      winnerId = p2.playerId;
    } else {
      score1 = 0.5;
      isDraw = true;
    }

    try {
      const [dbP1, dbP2, p1History, p2History] = await Promise.all([
        prisma.player.findUniqueOrThrow({ where: { id: p1.playerId } }),
        prisma.player.findUniqueOrThrow({ where: { id: p2.playerId } }),
        this.getRecentPlayerTimes(p1.playerId),
        this.getRecentPlayerTimes(p2.playerId),
      ]);

      const anomaly = evaluateMatchAnomaly([
        {
          playerId: p1.playerId,
          username: dbP1.username,
          elo: dbP1.elo,
          rawTimeMs: p1.rawTimeMs,
          penalty: p1.penalty,
          recentValidTimesMs: p1History,
          integrityWarnings: p1.integrityWarnings,
          integrityStatus: p1.integrityStatus,
        },
        {
          playerId: p2.playerId,
          username: dbP2.username,
          elo: dbP2.elo,
          rawTimeMs: p2.rawTimeMs,
          penalty: p2.penalty,
          recentValidTimesMs: p2History,
          integrityWarnings: p2.integrityWarnings,
          integrityStatus: p2.integrityStatus,
        },
      ]);

      const eloOutcome = calculateElo(dbP1.elo, dbP2.elo, score1);

      const p1Best =
        p1.finalTimeMs !== null &&
        (dbP1.bestTimeMs === null || p1.finalTimeMs < dbP1.bestTimeMs)
          ? p1.finalTimeMs
          : dbP1.bestTimeMs;
      const p2Best =
        p2.finalTimeMs !== null &&
        (dbP2.bestTimeMs === null || p2.finalTimeMs < dbP2.bestTimeMs)
          ? p2.finalTimeMs
          : dbP2.bestTimeMs;

      const flagReason = anomaly.flagged ? anomaly.reasons.join("; ") : null;

      const [, , createdMatch] = await prisma.$transaction([
        prisma.player.update({
          where: { id: dbP1.id },
          data: {
            elo: eloOutcome.player1New,
            wins: dbP1.wins + (score1 === 1 ? 1 : 0),
            losses: dbP1.losses + (score1 === 0 ? 1 : 0),
            draws: dbP1.draws + (score1 === 0.5 ? 1 : 0),
            bestTimeMs: p1Best,
          },
        }),
        prisma.player.update({
          where: { id: dbP2.id },
          data: {
            elo: eloOutcome.player2New,
            wins: dbP2.wins + (score1 === 0 ? 1 : 0),
            losses: dbP2.losses + (score1 === 1 ? 1 : 0),
            draws: dbP2.draws + (score1 === 0.5 ? 1 : 0),
            bestTimeMs: p2Best,
          },
        }),
        prisma.match.create({
          data: {
            roomCode: room.roomCode,
            roundNumber: room.roundNumber,
            mode: room.mode,
            scramble: room.scramble ?? "",
            player1Id: dbP1.id,
            player2Id: dbP2.id,
            player1RawMs: p1.rawTimeMs,
            player1Penalty: p1.penalty ?? "NONE",
            player1FinalMs: p1.finalTimeMs,
            player1Integrity: p1.integrityStatus,
            player2RawMs: p2.rawTimeMs,
            player2Penalty: p2.penalty ?? "NONE",
            player2FinalMs: p2.finalTimeMs,
            player2Integrity: p2.integrityStatus,
            winnerId,
            player1EloBefore: dbP1.elo,
            player1EloAfter: eloOutcome.player1New,
            player2EloBefore: dbP2.elo,
            player2EloAfter: eloOutcome.player2New,
            status: anomaly.flagged ? "FLAGGED" : "COMPLETED",
            flagged: anomaly.flagged,
            flagReason,
          },
        }),
      ]);

      room.matchId = createdMatch.id;
      room.flagged = anomaly.flagged;
      room.flagReason = flagReason;

      for (const p of [p1, p2]) {
        if (p.sessionToken) {
          const tok = p.sessionToken;
          this.completedTokens.set(tok, {
            matchId: createdMatch.id,
            playerId: p.playerId,
          });
          setTimeout(() => this.completedTokens.delete(tok), 10 * 60 * 1000);
        }
        if (p.evidence) {
          await this.upsertEvidenceRecord(createdMatch.id, p.playerId, p.evidence);
        }
      }

      p1.eloBefore = dbP1.elo;
      p1.eloAfter = eloOutcome.player1New;
      p1.elo = eloOutcome.player1New;

      p2.eloBefore = dbP2.elo;
      p2.eloAfter = eloOutcome.player2New;
      p2.elo = eloOutcome.player2New;

      const p1Cached = this.socketToPlayer.get(p1.socketId);
      if (p1Cached) {
        p1Cached.elo = eloOutcome.player1New;
        p1Cached.wins = dbP1.wins + (score1 === 1 ? 1 : 0);
        p1Cached.losses = dbP1.losses + (score1 === 0 ? 1 : 0);
        p1Cached.draws = dbP1.draws + (score1 === 0.5 ? 1 : 0);
        p1Cached.bestTimeMs = p1Best;
        this.io.to(p1.socketId).emit("player:identified", p1Cached);
      }

      const p2Cached = this.socketToPlayer.get(p2.socketId);
      if (p2Cached) {
        p2Cached.elo = eloOutcome.player2New;
        p2Cached.wins = dbP2.wins + (score1 === 0 ? 1 : 0);
        p2Cached.losses = dbP2.losses + (score1 === 1 ? 1 : 0);
        p2Cached.draws = dbP2.draws + (score1 === 0.5 ? 1 : 0);
        p2Cached.bestTimeMs = p2Best;
        this.io.to(p2.socketId).emit("player:identified", p2Cached);
      }
    } catch (err) {
      console.error("Failed to persist match result:", err);
    }

    room.phase = "COMPLETED";
    room.winnerId = winnerId;
    room.isDraw = isDraw;
    room.finalizing = false;

    this.broadcastRoomState(room);
  }

  requestRematch(socket: Socket, roomCode: string): void {
    const code = roomCode.trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room || room.phase !== "COMPLETED") return;

    const participant = room.participants.find((p) => p.socketId === socket.id);
    if (!participant) return;

    participant.wantsRematch = true;
    this.broadcastRoomState(room);

    if (
      room.participants.length === 2 &&
      room.participants.every((p) => p.wantsRematch && p.connected)
    ) {
      this.startRound(room);
    }
  }

  async leaveCurrentRoom(socket: Socket, notifyLeft = true): Promise<void> {
    const code = this.socketToRoom.get(socket.id);
    if (!code) return;

    this.socketToRoom.delete(socket.id);
    socket.leave(code);

    const room = this.rooms.get(code);
    if (!room) return;

    const idx = room.participants.findIndex((p) => p.socketId === socket.id);
    if (idx === -1) return;

    const leaving = room.participants[idx];
    this.clearParticipantTimers(leaving);

    if (room.phase === "ACTIVE" && leaving.status !== "FINISHED") {
      leaving.connected = false;
      leaving.penalty = "DNF";
      leaving.rawTimeMs = null;
      leaving.finalTimeMs = null;
      leaving.status = "FINISHED";
      await this.checkRoundComplete(room);
    } else {
      room.participants.splice(idx, 1);
      if (room.participants.length === 0) {
        this.rooms.delete(code);
      } else {
        room.phase = "WAITING_OPPONENT";
        room.matchId = null;
        room.scramble = null;
        room.cubeState = null;
        room.winnerId = null;
        room.isDraw = false;
        room.flagged = false;
        room.flagReason = null;
        for (const p of room.participants) {
          this.clearParticipantTimers(p);
          p.status = "WAITING";
          p.wantsRematch = false;
        }
        this.broadcastRoomState(room);
      }
    }

    if (notifyLeft) {
      socket.emit("room:left");
    }
  }

  handleDisconnect(socket: Socket): void {
    this.leaveQueue(socket);

    const code = this.socketToRoom.get(socket.id);
    if (!code) {
      this.socketToPlayer.delete(socket.id);
      return;
    }

    const room = this.rooms.get(code);
    if (!room) {
      this.socketToRoom.delete(socket.id);
      this.socketToPlayer.delete(socket.id);
      return;
    }

    const participant = room.participants.find((p) => p.socketId === socket.id);
    if (!participant) {
      this.socketToRoom.delete(socket.id);
      this.socketToPlayer.delete(socket.id);
      return;
    }

    participant.connected = false;
    this.broadcastRoomState(room);

    participant.disconnectTimer = setTimeout(() => {
      this.socketToRoom.delete(socket.id);
      this.socketToPlayer.delete(socket.id);

      const currentRoom = this.rooms.get(code);
      if (!currentRoom) return;

      if (currentRoom.phase === "ACTIVE" && participant.status !== "FINISHED") {
        participant.penalty = "DNF";
        participant.rawTimeMs = null;
        participant.finalTimeMs = null;
        participant.status = "FINISHED";
        this.broadcastRoomState(currentRoom);
        void this.checkRoundComplete(currentRoom);
        return;
      }

      const i = currentRoom.participants.findIndex(
        (p) => p.playerId === participant.playerId
      );
      if (i !== -1 && !currentRoom.participants[i].connected) {
        this.clearParticipantTimers(currentRoom.participants[i]);
        currentRoom.participants.splice(i, 1);
      }

      if (currentRoom.participants.length === 0) {
        this.rooms.delete(code);
      } else if (currentRoom.phase !== "COMPLETED") {
        currentRoom.phase = "WAITING_OPPONENT";
        currentRoom.matchId = null;
        currentRoom.scramble = null;
        currentRoom.cubeState = null;
        for (const p of currentRoom.participants) {
          this.clearParticipantTimers(p);
          p.status = "WAITING";
        }
        this.broadcastRoomState(currentRoom);
      }
    }, DISCONNECT_GRACE_MS);
  }
}

export function getMatchManager(): MatchManager | undefined {
  return (globalThis as unknown as { __cubeDuelManager?: MatchManager })
    .__cubeDuelManager;
}

export function setMatchManager(manager: MatchManager): void {
  (globalThis as unknown as { __cubeDuelManager?: MatchManager })
    .__cubeDuelManager = manager;
}
