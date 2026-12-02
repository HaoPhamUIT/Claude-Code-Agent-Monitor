/**
 * @file task-score.js
 * @description Task score v1 for a finished dashboard run. The person's star
 * rating sets the base (1★ = 0 … 5★ = 100); the run's own record takes off up
 * to 20% when turns ended in an error or were cut off, and up to 20% for heavy
 * token use. Also maps `dashboard_run_outcomes` rows to API objects and totals
 * the scores of a period. Pure functions, no database access.
 *
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const FORMULA = "v1";
const TOKEN_LIMITS = { low: 300_000, medium: 1_000_000 };
const RUN_PENALTY = { clean: 0, recovered: 10, unfinished: 20, unknown: 0 };
const TOKEN_PENALTY = { low: 0, medium: 10, high: 20, unknown: 0 };
const STAR_BASE = 25;

function outcomeFromRow(row) {
  if (!row || !row.facts_at) return null;
  const outcome = {
    turns: row.turn_count,
    errorTurns: row.error_turns,
    lastTurnFailed: row.last_turn_failed === 1,
    turnOpen: row.turn_open === 1,
    tokens: typeof row.tokens_used === "number" ? row.tokens_used : null,
    tokensApprox: row.tokens_approx === 1,
  };
  return { ...outcome, health: runHealth(outcome) };
}

function ratingFromRow(row) {
  if (!row || typeof row.stars !== "number") return null;
  return { stars: row.stars, note: row.note || null, ratedAt: row.rated_at || null };
}

function runHealth(outcome) {
  if (!outcome) return "unknown";
  if (outcome.turnOpen || outcome.lastTurnFailed) return "unfinished";
  if (outcome.turns === 0) return "unknown";
  if (outcome.errorTurns > 0) return "recovered";
  return "clean";
}

function tokenBand(outcome) {
  const tokens = outcome ? outcome.tokens : null;
  if (typeof tokens !== "number") return "unknown";
  if (tokens <= TOKEN_LIMITS.low) return "low";
  if (tokens <= TOKEN_LIMITS.medium) return "medium";
  return "high";
}

function scoreRun(rating, outcome) {
  if (!rating) return null;
  const base = (rating.stars - 1) * STAR_BASE;
  const run = runHealth(outcome);
  const tokens = tokenBand(outcome);
  const runPenalty = RUN_PENALTY[run];
  const tokenPenalty = TOKEN_PENALTY[tokens];
  return {
    formula: FORMULA,
    value: Math.round((base * (100 - runPenalty - tokenPenalty)) / 100),
    base,
    run,
    runPenalty,
    tokens,
    tokenPenalty,
  };
}

function summarize(rows) {
  const starCounts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let rated = 0;
  let unrated = 0;
  let scoreSum = 0;
  let starSum = 0;
  for (const row of rows) {
    const rating = ratingFromRow(row);
    if (!rating) {
      unrated += 1;
      continue;
    }
    rated += 1;
    starSum += rating.stars;
    starCounts[rating.stars] += 1;
    scoreSum += scoreRun(rating, outcomeFromRow(row)).value;
  }
  return {
    formula: FORMULA,
    rated,
    unrated,
    averageScore: rated ? Math.round(scoreSum / rated) : null,
    averageStars: rated ? Math.round((starSum / rated) * 10) / 10 : null,
    starCounts,
  };
}

module.exports = {
  FORMULA,
  TOKEN_LIMITS,
  outcomeFromRow,
  ratingFromRow,
  runHealth,
  tokenBand,
  scoreRun,
  summarize,
};
