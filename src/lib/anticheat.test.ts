// d:\Project\cubeduel\src\lib\anticheat.test.ts — Unit tests for virtual cam block, anomaly flagging & cube state compare
import assert from "node:assert/strict";
import { evaluateMatchAnomaly, isVirtualCameraLabel } from "./anticheat";
import { applyScramble, compareCubeStates, createSolvedCube } from "./cube";
import { rgbToLab, labDistance } from "./cameraVision";

// 1. Virtual camera label detection
assert.equal(isVirtualCameraLabel("OBS Virtual Camera"), true);
assert.equal(isVirtualCameraLabel("ManyCam Virtual Webcam"), true);
assert.equal(isVirtualCameraLabel("Logitech StreamCam"), false);
assert.equal(isVirtualCameraLabel("Integrated Webcam (04f2:b725)"), false);
assert.equal(isVirtualCameraLabel("Back Camera"), false);

// 2. Anomaly flagging vs ELO and history
const clean = evaluateMatchAnomaly([
  {
    playerId: "p1",
    username: "Alice",
    elo: 1200,
    rawTimeMs: 18500,
    penalty: "NONE",
    recentValidTimesMs: [19000, 18200, 20100],
    integrityWarnings: [],
    integrityStatus: "OK",
  },
]);
assert.equal(clean.flagged, false);

const anomalousSpeed = evaluateMatchAnomaly([
  {
    playerId: "p1",
    username: "Bob",
    elo: 1200,
    rawTimeMs: 4200,
    penalty: "NONE",
    recentValidTimesMs: [21000, 22500, 20000],
    integrityWarnings: [],
    integrityStatus: "OK",
  },
]);
assert.equal(anomalousSpeed.flagged, true);
assert.ok(anomalousSpeed.reasons.length >= 1);

const integrityFlag = evaluateMatchAnomaly([
  {
    playerId: "p2",
    username: "Charlie",
    elo: 1500,
    rawTimeMs: 11200,
    penalty: "NONE",
    recentValidTimesMs: [11000, 11500, 10900],
    integrityWarnings: ["STATIC_FRAME_WARNING"],
    integrityStatus: "WARNING",
  },
]);
assert.equal(integrityFlag.flagged, true);

// 3. Cube state comparison
const solved = createSolvedCube();
const scrambled = applyScramble("R U R' U'");
assert.equal(compareCubeStates(solved, solved).matches, true);
const diff = compareCubeStates(scrambled, solved);
assert.equal(diff.matches, false);
assert.ok(diff.mismatchedFaces.includes("U"));
assert.ok(diff.mismatchedFaces.includes("R"));

// 4. CIELAB color distance separates red and orange better than white vs yellow
const whiteLab = rgbToLab(245, 245, 245);
const yellowLab = rgbToLab(245, 215, 25);
const redLab = rgbToLab(215, 35, 35);
const orangeLab = rgbToLab(245, 115, 25);
assert.ok(labDistance(whiteLab, yellowLab) > 30);
assert.ok(labDistance(redLab, orangeLab) > 20);

console.log("anticheat.test.ts: all camera, anomaly, CIELAB, and cube compare tests passed.");
