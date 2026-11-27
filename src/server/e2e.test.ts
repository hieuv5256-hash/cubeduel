// d:\Project\cubeduel\src\server\e2e.test.ts — End-to-end Socket.io + Casual/Ranked Camera Verification + Evidence + Report + ELO test

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { io, type Socket } from "socket.io-client";
import { createSolvedCube } from "../lib/cube";
import { prisma } from "./db";
import type {
  PrivateRoundTokenPayload,
  RoomStatePayload,
  SolveFinishedAck,
  SolveStartedAck,
} from "../lib/types";

const PORT = 3456;
const BASE_URL = `http://127.0.0.1:${PORT}`;

function waitForEvent<T>(socket: Socket, event: string, timeoutMs = 8000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timeout waiting for event "${event}"`));
    }, timeoutMs);
    const handler = (data: T) => {
      clearTimeout(timer);
      resolve(data);
    };
    socket.once(event, handler);
  });
}

async function waitForServerReady(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(BASE_URL);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("Server failed to start within timeout");
}

async function run(): Promise<void> {
  const tsxCli = path.resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
  const serverProc = spawn(process.execPath, [tsxCli, "server.ts", "--prod"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(PORT), NODE_ENV: "production" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  serverProc.stdout.on("data", (d) => (stdout += d.toString()));
  serverProc.stderr.on("data", (d) => (stderr += d.toString()));

  const testClientIdA = `e2e-alpha-${Date.now()}`;
  const testClientIdB = `e2e-beta-${Date.now()}`;

  let sockA: Socket | null = null;
  let sockB: Socket | null = null;

  try {
    await waitForServerReady();

    // 1. Verify SSR page renders cleanly
    const homeRes = await fetch(BASE_URL);
    assert.equal(homeRes.status, 200);
    const html = await homeRes.text();
    assert.ok(html.includes("CubeDuel"), "SSR HTML should contain CubeDuel");

    // 2. Connect two Socket.io clients
    sockA = io(BASE_URL, { transports: ["websocket"] });
    sockB = io(BASE_URL, { transports: ["websocket"] });

    await Promise.all([
      waitForEvent(sockA, "connect"),
      waitForEvent(sockB, "connect"),
    ]);

    const pAIdentified = waitForEvent<{ id: string; elo: number }>(sockA, "player:identified");
    sockA.emit("player:identify", { clientId: testClientIdA, username: "E2E_Alpha" });
    const playerA = await pAIdentified;

    const pBIdentified = waitForEvent<{ id: string; elo: number }>(sockB, "player:identified");
    sockB.emit("player:identify", { clientId: testClientIdB, username: "E2E_Beta" });
    const playerB = await pBIdentified;

    assert.equal(playerA.elo, 1200);
    assert.equal(playerB.elo, 1200);

    // 3. Casual Room Create + Join
    const createdRoomPromise = waitForEvent<RoomStatePayload>(sockA, "room:state");
    sockA.emit("room:create");
    const createdRoom = await createdRoomPromise;
    assert.equal(createdRoom.phase, "WAITING_OPPONENT");
    assert.equal(createdRoom.mode, "CASUAL");
    assert.equal(createdRoom.roomCode.length, 6);

    const tokenAPromise = waitForEvent<PrivateRoundTokenPayload>(sockA, "match:token");
    const tokenBPromise = waitForEvent<PrivateRoundTokenPayload>(sockB, "match:token");
    const activeStatePromise = waitForEvent<RoomStatePayload>(sockB, "room:state");

    sockB.emit("room:join", { roomCode: createdRoom.roomCode });
    const [tokenA, tokenB, activeState] = await Promise.all([
      tokenAPromise,
      tokenBPromise,
      activeStatePromise,
    ]);

    assert.equal(activeState.phase, "ACTIVE");
    assert.ok(activeState.scramble && activeState.scramble.split(" ").length === 20);
    assert.ok(activeState.cubeState);
    assert.notEqual(tokenA.sessionToken, tokenB.sessionToken);

    // 4. Reject invalid session_token
    const errPromise = waitForEvent<{ message: string }>(sockA, "error:message");
    sockA.emit("match:inspect", {
      roomCode: createdRoom.roomCode,
      sessionToken: "bogus-token",
    });
    const errPayload = await errPromise;
    assert.ok(errPayload.message.includes("Invalid session_token"));

    // 5. Player A inspects -> starts -> solves while Player B is still inspecting
    sockA.emit("match:inspect", {
      roomCode: createdRoom.roomCode,
      sessionToken: tokenA.sessionToken,
    });
    sockB.emit("match:inspect", {
      roomCode: createdRoom.roomCode,
      sessionToken: tokenB.sessionToken,
    });

    await new Promise((r) => setTimeout(r, 80));

    const startedAPromise = waitForEvent<SolveStartedAck>(sockA, "match:solve_started");
    sockA.emit("match:start", {
      roomCode: createdRoom.roomCode,
      sessionToken: tokenA.sessionToken,
    });
    const startedA = await startedAPromise;
    assert.equal(startedA.penalty, "NONE");

    await new Promise((r) => setTimeout(r, 120));

    const ackAPromise = waitForEvent<SolveFinishedAck>(sockA, "match:finished_ack");
    const hiddenCheckPromise = new Promise<RoomStatePayload>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Missing room:state on A finish")), 4000);
      const listener = (state: RoomStatePayload) => {
        const pA = state.participants.find((p) => p.playerId === playerA.id);
        if (pA?.status === "FINISHED" && state.phase === "ACTIVE") {
          clearTimeout(timer);
          sockB?.off("room:state", listener);
          resolve(state);
        }
      };
      sockB?.on("room:state", listener);
    });

    sockA.emit("match:stop", {
      roomCode: createdRoom.roomCode,
      sessionToken: tokenA.sessionToken,
      clientSolveMs: 120,
    });

    const [ackA, stateWhileBActive] = await Promise.all([
      ackAPromise,
      hiddenCheckPromise,
    ]);
    assert.ok(ackA.finalTimeMs !== null && ackA.finalTimeMs >= 100);
    const hiddenA = stateWhileBActive.participants.find((p) => p.playerId === playerA.id);
    assert.equal(hiddenA?.status, "FINISHED");
    assert.equal(hiddenA?.finalTimeMs, null, "Opponent exact time MUST be hidden until both finish");

    // 6. Player B starts and finishes slower (260ms)
    const startedBPromise = waitForEvent<SolveStartedAck>(sockB, "match:solve_started");
    sockB.emit("match:start", {
      roomCode: createdRoom.roomCode,
      sessionToken: tokenB.sessionToken,
    });
    await startedBPromise;

    await new Promise((r) => setTimeout(r, 260));

    const completedPromise = new Promise<RoomStatePayload>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Missing COMPLETED room:state")), 5000);
      const listener = (state: RoomStatePayload) => {
        if (state.phase === "COMPLETED") {
          clearTimeout(timer);
          sockA?.off("room:state", listener);
          resolve(state);
        }
      };
      sockA?.on("room:state", listener);
    });

    sockB.emit("match:stop", {
      roomCode: createdRoom.roomCode,
      sessionToken: tokenB.sessionToken,
      clientSolveMs: 260,
    });

    const completed = await completedPromise;
    assert.equal(completed.winnerId, playerA.id);
    const finalA = completed.participants.find((p) => p.playerId === playerA.id)!;
    const finalB = completed.participants.find((p) => p.playerId === playerB.id)!;
    assert.equal(finalA.eloBefore, 1200);
    assert.equal(finalA.eloAfter, 1216);
    assert.equal(finalB.eloBefore, 1200);
    assert.equal(finalB.eloAfter, 1184);

    // 7. Ranked Camera Verification Flow: Scramble Verify, Tab Hidden DNF, Solved Verify, Evidence & Report
    sockA.emit("room:leave");
    sockB.emit("room:leave");
    await new Promise((r) => setTimeout(r, 150));

    const rankedCreatedPromise = waitForEvent<RoomStatePayload>(sockA, "room:state");
    sockA.emit("room:create", { mode: "RANKED" });
    const rankedRoom = await rankedCreatedPromise;
    assert.equal(rankedRoom.mode, "RANKED");

    const rTokAP = waitForEvent<PrivateRoundTokenPayload>(sockA, "match:token");
    const rTokBP = waitForEvent<PrivateRoundTokenPayload>(sockB, "match:token");
    const rActiveP = waitForEvent<RoomStatePayload>(sockB, "room:state");
    sockB.emit("room:join", { roomCode: rankedRoom.roomCode });
    const [rTokA, rTokB, rActive] = await Promise.all([rTokAP, rTokBP, rActiveP]);

    assert.equal(rActive.mode, "RANKED");
    assert.equal(rActive.participants[0].status, "VERIFYING_SCRAMBLE");
    assert.equal(rActive.participants[1].status, "VERIFYING_SCRAMBLE");

    // Inspect blocked before scramble verification
    const blockedInspectP = waitForEvent<{ message: string }>(sockA, "error:message");
    sockA.emit("match:inspect", {
      roomCode: rankedRoom.roomCode,
      sessionToken: rTokA.sessionToken,
    });
    const blockedInspect = await blockedInspectP;
    assert.ok(blockedInspect.message.includes("VERIFYING_SCRAMBLE"));

    // Wrong scramble rejected
    const rejectScrambleP = waitForEvent<{ valid: boolean }>(sockA, "match:scramble_rejected");
    sockA.emit("match:verify_scramble", {
      roomCode: rankedRoom.roomCode,
      sessionToken: rTokA.sessionToken,
      scannedCube: createSolvedCube(),
    });
    const rejectScramble = await rejectScrambleP;
    assert.equal(rejectScramble.valid, false);

    // Valid scramble accepted for A and B
    const verAP = waitForEvent<{ valid: boolean }>(sockA, "match:scramble_verified");
    const verBP = waitForEvent<{ valid: boolean }>(sockB, "match:scramble_verified");
    sockA.emit("match:verify_scramble", {
      roomCode: rankedRoom.roomCode,
      sessionToken: rTokA.sessionToken,
      scannedCube: rActive.cubeState!,
    });
    sockB.emit("match:verify_scramble", {
      roomCode: rankedRoom.roomCode,
      sessionToken: rTokB.sessionToken,
      scannedCube: rActive.cubeState!,
    });
    await Promise.all([verAP, verBP]);

    // Both inspect and start solving
    sockA.emit("match:inspect", { roomCode: rankedRoom.roomCode, sessionToken: rTokA.sessionToken });
    sockB.emit("match:inspect", { roomCode: rankedRoom.roomCode, sessionToken: rTokB.sessionToken });
    await new Promise((r) => setTimeout(r, 60));

    const rStartAP = waitForEvent<SolveStartedAck>(sockA, "match:solve_started");
    const rStartBP = waitForEvent<SolveStartedAck>(sockB, "match:solve_started");
    sockA.emit("match:start", { roomCode: rankedRoom.roomCode, sessionToken: rTokA.sessionToken });
    sockB.emit("match:start", { roomCode: rankedRoom.roomCode, sessionToken: rTokB.sessionToken });
    await Promise.all([rStartAP, rStartBP]);

    // Player A switches tab -> automatic DNF
    const dnfAckAP = waitForEvent<SolveFinishedAck>(sockA, "match:finished_ack");
    sockA.emit("match:integrity_violation", {
      roomCode: rankedRoom.roomCode,
      sessionToken: rTokA.sessionToken,
      reason: "TAB_HIDDEN",
    });
    const dnfAckA = await dnfAckAP;
    assert.equal(dnfAckA.penalty, "DNF");
    assert.equal(dnfAckA.finalTimeMs, null);

    // Player B stops solve -> enters VERIFYING_SOLVED
    await new Promise((r) => setTimeout(r, 120));
    const stopAckBP = waitForEvent<SolveFinishedAck>(sockB, "match:finished_ack");
    sockB.emit("match:stop", {
      roomCode: rankedRoom.roomCode,
      sessionToken: rTokB.sessionToken,
      clientSolveMs: 120,
    });
    const stopAckB = await stopAckBP;
    assert.equal(stopAckB.pendingSolvedVerification, true);

    // Stage evidence via POST /api/evidence
    const evRes = await fetch(`${BASE_URL}/api/evidence`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        roomCode: rankedRoom.roomCode,
        sessionToken: rTokB.sessionToken,
        preSolveImg: "data:image/jpeg;base64,PRE",
        atStopImg: "data:image/jpeg;base64,STOP",
        postSolveImg: "data:image/jpeg;base64,POST",
        motionScore: 0.14,
        warnings: [],
      }),
    });
    assert.equal(evRes.status, 200);

    // Player B sends solved cube -> completes match
    const rankedCompletedP = new Promise<RoomStatePayload>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Missing Ranked COMPLETED")), 5000);
      const listener = (state: RoomStatePayload) => {
        if (state.roomCode === rankedRoom.roomCode && state.phase === "COMPLETED") {
          clearTimeout(timer);
          sockB?.off("room:state", listener);
          resolve(state);
        }
      };
      sockB?.on("room:state", listener);
    });
    sockB.emit("match:verify_solved", {
      roomCode: rankedRoom.roomCode,
      sessionToken: rTokB.sessionToken,
      scannedCube: createSolvedCube(),
    });
    const rankedCompleted = await rankedCompletedP;
    assert.equal(rankedCompleted.winnerId, playerB.id);
    assert.ok(rankedCompleted.matchId);
    assert.equal(rankedCompleted.flagged, true, "TAB_HIDDEN integrity warning should auto-flag match");

    // Verify GET /api/evidence returns saved evidence
    const getEvRes = await fetch(`${BASE_URL}/api/evidence?matchId=${rankedCompleted.matchId}`);
    assert.equal(getEvRes.status, 200);
    const evData = await getEvRes.json();
    assert.equal(evData.evidences.length, 1);
    assert.equal(evData.evidences[0].atStopImg, "data:image/jpeg;base64,STOP");

    // Verify Player A can submit a Report on the match
    const repRes = await fetch(`${BASE_URL}/api/matches/${rankedCompleted.matchId}/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reporterClientId: testClientIdA,
        reason: "Cube swapped or solved off-camera",
        details: "E2E report test",
      }),
    });
    assert.equal(repRes.status, 200);
    const repJson = await repRes.json();
    assert.equal(repJson.flagged, true);

    // 8. Verify matchmaking queue still works
    sockA.emit("room:leave");
    sockB.emit("room:leave");
    await new Promise((r) => setTimeout(r, 150));

    const qStatusPromise = waitForEvent<{ queued: boolean }>(sockA, "queue:status");
    sockA.emit("queue:join", { mode: "CASUAL" });
    const qStatus = await qStatusPromise;
    assert.equal(qStatus.queued, true);

    const matchedRoomPromise = waitForEvent<RoomStatePayload>(sockB, "room:state");
    sockB.emit("queue:join", { mode: "CASUAL" });
    const matchedRoom = await matchedRoomPromise;
    assert.equal(matchedRoom.phase, "ACTIVE");
    assert.equal(matchedRoom.participants.length, 2);

    console.log("e2e.test.ts: all Casual + Ranked Camera Verification, Evidence, Report & ELO tests passed!");
  } finally {
    sockA?.disconnect();
    sockB?.disconnect();
    if (process.platform === "win32" && serverProc.pid) {
      spawn("taskkill", ["/PID", String(serverProc.pid), "/T", "/F"], {
        stdio: "ignore",
      });
    } else {
      serverProc.kill("SIGTERM");
    }

    const players = await prisma.player.findMany({
      where: { clientId: { in: [testClientIdA, testClientIdB] } },
      select: { id: true },
    });
    const ids = players.map((p) => p.id);
    if (ids.length > 0) {
      await prisma.match.deleteMany({
        where: { OR: [{ player1Id: { in: ids } }, { player2Id: { in: ids } }] },
      });
      await prisma.player.deleteMany({ where: { id: { in: ids } } });
    }
    await prisma.$disconnect();

    if (stderr.trim()) {
      console.error("Server stderr:", stderr);
    }
    void stdout;
  }
}

run().catch((err) => {
  console.error("E2E test failed:", err);
  process.exit(1);
});
