// d:\Project\cubeduel\src\server\matchManager.ts — Server-authoritative 1v1 room, queue, WCA timer, and ELO manager

import crypto from "node:crypto";
import type { Server, Socket } from "socket.io";
import { prisma } from "./db";
import { applyScramble, generateScramble } from "../lib/cube";
import { calculateElo } from "../lib/elo";
import type {
  CubeState,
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
}

interface RoomState {
  roomCode: string;
  phase: RoomPhase;
  roundNumber: number;
  scramble: string | null;
  cubeState: CubeState | null;
  winnerId: string | null;
  isDraw: boolean;
  finalizing: boolean;
  participants: ParticipantState[];
}

interface QueueEntry {
  socketId: string;
  playerId: string;
  clientId: string;
  username: string;
  elo: number;
}

export class MatchManager {
  private io: Server;
  private rooms = new Map<string, RoomState>();
  private socketToRoom = new Map<string, string>();
  private socketToPlayer = new Map<string, PlayerSummary>();
  private queue: QueueEntry[] = [];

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

    // Check if this player had a disconnected active slot in any room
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
      // Keep exact times hidden until both players finish
      rawTimeMs: revealDetails ? p.rawTimeMs : null,
      penalty: revealDetails ? p.penalty : null,
      finalTimeMs: revealDetails ? p.finalTimeMs : null,
      eloBefore: revealDetails ? p.eloBefore : null,
      eloAfter: revealDetails ? p.eloAfter : null,
    }));

    return {
      roomCode: room.roomCode,
      phase: room.phase,
      roundNumber: room.roundNumber,
      scramble: room.scramble,
      cubeState: room.cubeState,
      winnerId: room.winnerId,
      isDraw: room.isDraw,
      participants,
    };
  }

  private broadcastRoomState(room: RoomState): void {
    this.io.to(room.roomCode).emit("room:state", this.buildPublicRoomState(room));
  }

  async createRoom(socket: Socket): Promise<void> {
    const player = this.getIdentifiedPlayer(socket);
    if (!player) {
      socket.emit("error:message", { message: "Player not identified yet." });
      return;
    }

    this.leaveQueue(socket);
    await this.leaveCurrentRoom(socket, false);

    const roomCode = this.generateRoomCode();
    const room: RoomState = {
      roomCode,
      phase: "WAITING_OPPONENT",
      roundNumber: 0,
      scramble: null,
      cubeState: null,
      winnerId: null,
      isDraw: false,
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

  async joinQueue(socket: Socket): Promise<void> {
    const player = this.getIdentifiedPlayer(socket);
    if (!player) {
      socket.emit("error:message", { message: "Player not identified yet." });
      return;
    }

    await this.leaveCurrentRoom(socket, false);

    // Prune stale queue entries or same player
    this.queue = this.queue.filter(
      (q) =>
        q.socketId !== socket.id &&
        q.playerId !== player.id &&
        this.io.sockets.sockets.has(q.socketId)
    );

    const opponentEntry = this.queue.shift();
    if (!opponentEntry) {
      this.queue.push({
        socketId: socket.id,
        playerId: player.id,
        clientId: player.clientId,
        username: player.username,
        elo: player.elo,
      });
      socket.emit("queue:status", { queued: true, queueSize: this.queue.length });
      return;
    }

    const opponentSocket = this.io.sockets.sockets.get(opponentEntry.socketId);
    if (!opponentSocket) {
      this.queue.push({
        socketId: socket.id,
        playerId: player.id,
        clientId: player.clientId,
        username: player.username,
        elo: player.elo,
      });
      socket.emit("queue:status", { queued: true, queueSize: this.queue.length });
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
      phase: "ACTIVE",
      roundNumber: 0,
      scramble: null,
      cubeState: null,
      winnerId: null,
      isDraw: false,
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

    opponentSocket.emit("queue:status", { queued: false, queueSize: 0 });
    socket.emit("queue:status", { queued: false, queueSize: 0 });

    this.startRound(room);
  }

  leaveQueue(socket: Socket): void {
    const before = this.queue.length;
    this.queue = this.queue.filter((q) => q.socketId !== socket.id);
    if (this.queue.length !== before) {
      socket.emit("queue:status", { queued: false, queueSize: this.queue.length });
    }
  }

  private startRound(room: RoomState): void {
    room.roundNumber += 1;
    room.phase = "ACTIVE";
    room.winnerId = null;
    room.isDraw = false;
    room.finalizing = false;
    room.scramble = generateScramble(20);
    room.cubeState = applyScramble(room.scramble);

    for (const p of room.participants) {
      this.clearParticipantTimers(p);
      p.status = "READY";
      p.sessionToken = crypto.randomBytes(24).toString("hex");
      p.inspectStartedNs = null;
      p.solveStartedNs = null;
      p.rawTimeMs = null;
      p.penalty = null;
      p.finalTimeMs = null;
      p.eloBefore = null;
      p.eloAfter = null;
      p.wantsRematch = false;
    }

    this.broadcastRoomState(room);

    // Send each player's private cryptographic session_token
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
    expectedStatus: PlayerRoundStatus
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

    if (participant.status !== expectedStatus) {
      socket.emit("error:message", {
        message: `Invalid state transition from ${participant.status}.`,
      });
      return null;
    }

    return { room, participant };
  }

  handleInspect(
    socket: Socket,
    payload: { roomCode: string; sessionToken: string }
  ): void {
    const ctx = this.validateAction(
      socket,
      payload.roomCode,
      payload.sessionToken,
      "READY"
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
      "INSPECTING"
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
      "SOLVING"
    );
    if (!ctx) return;

    const { room, participant } = ctx;
    const nowNs = process.hrtime.bigint();
    const serverSolveMs = participant.solveStartedNs
      ? Number(nowNs - participant.solveStartedNs) / 1_000_000
      : 0;

    // Server-authoritative time bounding: accept client monotonic performance.now()
    // delta when within realistic RTT tolerance; otherwise enforce server monotonic clock.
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
    participant.status = "FINISHED";

    this.io.to(participant.socketId).emit("match:finished_ack", {
      roomCode: room.roomCode,
      roundNumber: room.roundNumber,
      rawTimeMs: verifiedRawMs,
      penalty,
      finalTimeMs,
    });

    this.broadcastRoomState(room);
    void this.checkRoundComplete(room);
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
      const [dbP1, dbP2] = await Promise.all([
        prisma.player.findUniqueOrThrow({ where: { id: p1.playerId } }),
        prisma.player.findUniqueOrThrow({ where: { id: p2.playerId } }),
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

      await prisma.$transaction([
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
            scramble: room.scramble ?? "",
            player1Id: dbP1.id,
            player2Id: dbP2.id,
            player1RawMs: p1.rawTimeMs,
            player1Penalty: p1.penalty ?? "NONE",
            player1FinalMs: p1.finalTimeMs,
            player2RawMs: p2.rawTimeMs,
            player2Penalty: p2.penalty ?? "NONE",
            player2FinalMs: p2.finalTimeMs,
            winnerId,
            player1EloBefore: dbP1.elo,
            player1EloAfter: eloOutcome.player1New,
            player2EloBefore: dbP2.elo,
            player2EloAfter: eloOutcome.player2New,
            status: "COMPLETED",
          },
        }),
      ]);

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

    // If round is actively in progress and leaving player hadn't finished, auto-DNF them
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
        room.scramble = null;
        room.cubeState = null;
        room.winnerId = null;
        room.isDraw = false;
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
