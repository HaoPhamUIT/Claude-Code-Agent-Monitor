/**
 * @file dashboard-runs.js
 * @description Persistence layer for Claude Code and Codex runs spawned via
 * the dashboard's /api/run endpoint. The in-memory handle maps reap handles
 * 5 min after exit, which is fine for live re-attach but loses historical
 * data. This module mirrors every spawn / status transition into a sqlite row
 * so the Run Agent page can show a full history and resume either provider.
 * It also keeps each run's outcome in `dashboard_run_outcomes`: the facts the
 * spawner records at every turn (turns, error turns, a turn left open, tokens)
 * and the star rating and note the person gives once the run has ended.
 *
 * Spawner-facing db operations are wrapped in try/catch so a failure here can
 * never take down a live run — persistence is a side benefit, not a blocker.
 * Saving a rating is the exception: it throws so the route can report it.
 *
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { db } = require("../db");

const PROMPT_PREVIEW_LIMIT = 500;

const insertStmt = db.prepare(`
  INSERT OR REPLACE INTO dashboard_runs (
    id, session_id, provider, mode, cwd, model, permission_mode, sandbox, effort,
    resume_session_id, prompt_preview, status, exit_code, started_at, ended_at
  ) VALUES (
    @id, @session_id, @provider, @mode, @cwd, @model, @permission_mode, @sandbox, @effort,
    @resume_session_id, @prompt_preview, @status, @exit_code, @started_at, @ended_at
  )
`);

const updateStmt = db.prepare(`
  UPDATE dashboard_runs
  SET session_id = COALESCE(@session_id, session_id),
      status = COALESCE(@status, status),
      exit_code = COALESCE(@exit_code, exit_code),
      ended_at = COALESCE(@ended_at, ended_at)
  WHERE id = @id
`);

const listStmt = db.prepare(`
  SELECT id, session_id, provider, mode, cwd, model, permission_mode, sandbox, effort,
         resume_session_id, prompt_preview, status, exit_code,
         started_at, ended_at
  FROM dashboard_runs
  ORDER BY started_at DESC
  LIMIT @limit
`);

const getStmt = db.prepare(`
  SELECT id, session_id, provider, mode, cwd, model, permission_mode, sandbox, effort,
         resume_session_id, prompt_preview, status, exit_code,
         started_at, ended_at
  FROM dashboard_runs WHERE id = @id
`);

/**
 * Insert a new run record at spawn time. Idempotent on `id`.
 */
function recordRun(handle) {
  try {
    const startedAt = new Date(handle.startedAt || Date.now()).toISOString();
    const endedAt = handle.endedAt ? new Date(handle.endedAt).toISOString() : null;
    const prompt = typeof handle.prompt === "string" ? handle.prompt : "";
    insertStmt.run({
      id: handle.id,
      session_id: handle.sessionId || null,
      provider: handle.provider || "claude",
      mode: handle.mode,
      cwd: handle.cwd || "",
      model: handle.model || null,
      permission_mode: handle.permissionMode || null,
      sandbox: handle.sandbox || null,
      effort: handle.effort || null,
      resume_session_id: handle.resumeSessionId || null,
      prompt_preview: prompt.slice(0, PROMPT_PREVIEW_LIMIT) || null,
      status: handle.status || "spawning",
      exit_code: typeof handle.exitCode === "number" ? handle.exitCode : null,
      started_at: startedAt,
      ended_at: endedAt,
    });
  } catch {
    /* persistence is best-effort */
  }
}

/**
 * Patch an existing run record. Pass null/undefined for fields you don't
 * want to overwrite — COALESCE in SQL leaves the existing value untouched.
 */
function patchRun({ id, sessionId, status, exitCode, endedAt }) {
  try {
    updateStmt.run({
      id,
      session_id: sessionId ?? null,
      status: status ?? null,
      exit_code: typeof exitCode === "number" ? exitCode : null,
      ended_at: endedAt ? new Date(endedAt).toISOString() : null,
    });
  } catch {
    /* ignore */
  }
}

function listRuns({ limit = 50 } = {}) {
  try {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)));
    return listStmt.all({ limit: safeLimit });
  } catch {
    return [];
  }
}

function getRun(id) {
  try {
    return getStmt.get({ id }) || null;
  } catch {
    return null;
  }
}

const reconcileStmt = db.prepare(`
  UPDATE dashboard_runs
  SET status = 'abandoned',
      ended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE status IN ('running', 'spawning')
`);

/**
 * On server boot, any rows still flagged `running` or `spawning` are
 * orphans — the spawner only persists those statuses for handles it knows
 * about, and the in-memory map was just wiped by the restart. Mark them as
 * `abandoned` so the UI doesn't display them as live and the user can
 * resume them like any other completed past run.
 *
 * Returns the number of rows updated.
 */
function reconcileOrphans() {
  try {
    const info = reconcileStmt.run();
    return info.changes || 0;
  } catch {
    return 0;
  }
}

const outcomeFactsStmt = db.prepare(`
  INSERT INTO dashboard_run_outcomes (
    run_id, turn_count, error_turns, last_turn_failed, turn_open, tokens_used, tokens_approx, facts_at
  ) VALUES (
    @run_id, @turn_count, @error_turns, @last_turn_failed, @turn_open, @tokens_used, @tokens_approx,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  )
  ON CONFLICT(run_id) DO UPDATE SET
    turn_count = excluded.turn_count,
    error_turns = excluded.error_turns,
    last_turn_failed = excluded.last_turn_failed,
    turn_open = excluded.turn_open,
    tokens_used = excluded.tokens_used,
    tokens_approx = excluded.tokens_approx,
    facts_at = excluded.facts_at
`);

const rateStmt = db.prepare(`
  INSERT INTO dashboard_run_outcomes (run_id, stars, note, rated_at)
  VALUES (@run_id, @stars, @note, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ON CONFLICT(run_id) DO UPDATE SET
    stars = excluded.stars,
    note = excluded.note,
    rated_at = excluded.rated_at
`);

const outcomesStmt = db.prepare(`
  SELECT * FROM dashboard_run_outcomes
  WHERE run_id IN (SELECT value FROM json_each(@ids))
`);

const endedSinceStmt = db.prepare(`
  SELECT r.id, r.status, o.turn_count, o.error_turns, o.last_turn_failed, o.turn_open,
         o.tokens_used, o.tokens_approx, o.facts_at, o.stars, o.note, o.rated_at
  FROM dashboard_runs r
  LEFT JOIN dashboard_run_outcomes o ON o.run_id = r.id
  WHERE r.started_at >= @since AND r.status NOT IN ('spawning', 'running')
`);

function recordOutcome({
  id,
  turnCount,
  errorTurns,
  lastTurnFailed,
  turnOpen,
  tokensUsed,
  tokensApprox,
}) {
  try {
    outcomeFactsStmt.run({
      run_id: id,
      turn_count: turnCount || 0,
      error_turns: errorTurns || 0,
      last_turn_failed: lastTurnFailed ? 1 : 0,
      turn_open: turnOpen ? 1 : 0,
      tokens_used: typeof tokensUsed === "number" ? Math.round(tokensUsed) : null,
      tokens_approx: tokensApprox ? 1 : 0,
    });
  } catch {
    /* persistence is best-effort */
  }
}

function rateRun(id, { stars, note }) {
  rateStmt.run({ run_id: id, stars, note: note || null });
}

function outcomesFor(ids) {
  const byId = new Map();
  if (!Array.isArray(ids) || ids.length === 0) return byId;
  try {
    for (const row of outcomesStmt.all({ ids: JSON.stringify(ids) })) byId.set(row.run_id, row);
  } catch {
    /* no outcomes: runs show as unrated */
  }
  return byId;
}

function endedRunsSince(sinceIso) {
  try {
    return endedSinceStmt.all({ since: sinceIso });
  } catch {
    return [];
  }
}

module.exports = {
  recordRun,
  patchRun,
  listRuns,
  getRun,
  reconcileOrphans,
  recordOutcome,
  rateRun,
  outcomesFor,
  endedRunsSince,
};
