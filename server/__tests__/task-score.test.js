/**
 * @file task-score.test.js
 * @description Tests for task score v1: the star base, the run-health and
 * token-band penalties, how outcome rows map to API objects, and the period
 * summary.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  FORMULA,
  outcomeFromRow,
  ratingFromRow,
  runHealth,
  tokenBand,
  scoreRun,
  summarize,
} = require("../lib/task-score");

const clean = {
  turns: 2,
  errorTurns: 0,
  lastTurnFailed: false,
  turnOpen: false,
  tokens: 120_000,
  tokensApprox: false,
};

describe("task score v1", () => {
  it("gives no score until the person rates the run", () => {
    assert.equal(scoreRun(null, clean), null);
  });

  it("maps 1-5 stars to 0, 25, 50, 75 and 100 for a clean, light run", () => {
    const values = [1, 2, 3, 4, 5].map((stars) => scoreRun({ stars }, clean).value);
    assert.deepEqual(values, [0, 25, 50, 75, 100]);
    assert.equal(scoreRun({ stars: 5 }, clean).formula, FORMULA);
  });

  it("classifies how the run went", () => {
    assert.equal(runHealth(null), "unknown");
    assert.equal(runHealth({ ...clean, turns: 0 }), "unknown");
    assert.equal(runHealth(clean), "clean");
    assert.equal(runHealth({ ...clean, errorTurns: 1 }), "recovered");
    assert.equal(runHealth({ ...clean, errorTurns: 1, lastTurnFailed: true }), "unfinished");
    assert.equal(runHealth({ ...clean, turnOpen: true }), "unfinished");
    assert.equal(runHealth({ ...clean, turns: 0, turnOpen: true }), "unfinished");
  });

  it("puts tokens in bands at 300k and 1M, and unknown when not measured", () => {
    assert.equal(tokenBand(null), "unknown");
    assert.equal(tokenBand({ ...clean, tokens: null }), "unknown");
    assert.equal(tokenBand({ ...clean, tokens: 300_000 }), "low");
    assert.equal(tokenBand({ ...clean, tokens: 300_001 }), "medium");
    assert.equal(tokenBand({ ...clean, tokens: 1_000_000 }), "medium");
    assert.equal(tokenBand({ ...clean, tokens: 1_000_001 }), "high");
  });

  it("takes the run and token penalties off the star base", () => {
    const recoveredMedium = scoreRun({ stars: 5 }, { ...clean, errorTurns: 1, tokens: 500_000 });
    assert.equal(recoveredMedium.value, 80);
    assert.equal(recoveredMedium.run, "recovered");
    assert.equal(recoveredMedium.runPenalty, 10);
    assert.equal(recoveredMedium.tokens, "medium");
    assert.equal(recoveredMedium.tokenPenalty, 10);

    const cutOffHeavy = scoreRun({ stars: 4 }, { ...clean, turnOpen: true, tokens: 2_000_000 });
    assert.equal(cutOffHeavy.base, 75);
    assert.equal(cutOffHeavy.value, 45);

    assert.equal(scoreRun({ stars: 1 }, { ...clean, tokens: 10 }).value, 0);
  });

  it("does not penalise what was not measured", () => {
    const score = scoreRun({ stars: 4 }, null);
    assert.equal(score.run, "unknown");
    assert.equal(score.tokens, "unknown");
    assert.equal(score.value, 75);
  });

  it("maps outcome rows to API objects", () => {
    assert.equal(outcomeFromRow(null), null);
    assert.equal(outcomeFromRow({ run_id: "a", stars: 4, facts_at: null }), null);
    assert.deepEqual(
      outcomeFromRow({
        turn_count: 3,
        error_turns: 1,
        last_turn_failed: 0,
        turn_open: 1,
        tokens_used: 42,
        tokens_approx: 1,
        facts_at: "2026-12-02T00:00:00.000Z",
      }),
      {
        turns: 3,
        errorTurns: 1,
        lastTurnFailed: false,
        turnOpen: true,
        tokens: 42,
        tokensApprox: true,
        health: "unfinished",
      }
    );
    assert.equal(ratingFromRow({ stars: null }), null);
    assert.deepEqual(ratingFromRow({ stars: 3, note: "", rated_at: "t" }), {
      stars: 3,
      note: null,
      ratedAt: "t",
    });
  });

  it("summarises a period's rated and unrated runs", () => {
    const facts = {
      turn_count: 1,
      error_turns: 0,
      last_turn_failed: 0,
      turn_open: 0,
      tokens_used: 1000,
      tokens_approx: 0,
      facts_at: "t",
    };
    const summary = summarize([
      { ...facts, stars: 5 },
      { ...facts, stars: 4 },
      { ...facts, stars: null },
      { stars: null },
    ]);
    assert.equal(summary.formula, FORMULA);
    assert.equal(summary.rated, 2);
    assert.equal(summary.unrated, 2);
    assert.equal(summary.averageScore, 88);
    assert.equal(summary.averageStars, 4.5);
    assert.deepEqual(summary.starCounts, { 1: 0, 2: 0, 3: 0, 4: 1, 5: 1 });

    const empty = summarize([]);
    assert.equal(empty.averageScore, null);
    assert.equal(empty.averageStars, null);
  });
});
