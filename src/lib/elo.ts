// d:\Project\cubeduel\src\lib\elo.ts — ELO rating computation / TypeScript

export interface EloOutcome {
  player1New: number;
  player2New: number;
  player1Delta: number;
  player2Delta: number;
}

/**
 * Standard ELO update for 1v1 matches (K = 32).
 * score1: 1 for player1 win, 0.5 for draw, 0 for player1 loss.
 */
export function calculateElo(
  rating1: number,
  rating2: number,
  score1: 1 | 0.5 | 0,
  kFactor = 32
): EloOutcome {
  const expected1 = 1 / (1 + Math.pow(10, (rating2 - rating1) / 400));
  const expected2 = 1 - expected1;
  const score2 = 1 - score1;

  const delta1 = Math.round(kFactor * (score1 - expected1));
  const delta2 = Math.round(kFactor * (score2 - expected2));

  return {
    player1New: Math.max(100, rating1 + delta1),
    player2New: Math.max(100, rating2 + delta2),
    player1Delta: delta1,
    player2Delta: delta2,
  };
}
