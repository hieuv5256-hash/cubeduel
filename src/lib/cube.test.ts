// d:\Project\cubeduel\src\lib\cube.test.ts — Group-theory verification of 3x3 scramble & cube simulator / tsx

import assert from "node:assert/strict";
import { applyScramble, createSolvedCube, generateScramble } from "./cube";

const solved = JSON.stringify(createSolvedCube());

// 1. Order-6 sexy move & sledgehammer identities
assert.equal(JSON.stringify(applyScramble("R U R' U'".repeat(6).replace(/R'U'/g, "R' U'").trim().replace(/(U')(R)/g, "$1 $2"))), solved);
assert.equal(JSON.stringify(applyScramble(Array(6).fill("R U R' U'").join(" "))), solved);
assert.equal(JSON.stringify(applyScramble(Array(6).fill("F R U R' U' F'").join(" "))), solved);

// 2. Order-105 orthogonal face cycles verify all 6 faces & corners/edges simultaneously
assert.equal(JSON.stringify(applyScramble(Array(105).fill("R U").join(" "))), solved);
assert.equal(JSON.stringify(applyScramble(Array(105).fill("F L").join(" "))), solved);
assert.equal(JSON.stringify(applyScramble(Array(105).fill("B D").join(" "))), solved);

// 3. Superflip / inverse check: any 20-move scramble followed by its inverse returns solved
const scramble = generateScramble(20);
const moves = scramble.split(" ");
assert.equal(moves.length, 20);
const inverse = [...moves]
  .reverse()
  .map((m) => (m.endsWith("2") ? m : m.endsWith("'") ? m[0] : `${m}'`))
  .join(" ");
assert.equal(JSON.stringify(applyScramble(`${scramble} ${inverse}`)), solved);

console.log("cube.test.ts: all 3x3 cube rotation & scramble invariants passed.");
