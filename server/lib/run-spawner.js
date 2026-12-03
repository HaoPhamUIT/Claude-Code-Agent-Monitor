/**
 * @file run-spawner.js
 * @description Spawns and supervises Claude Code subprocesses for the
 * dashboard's Run Agent page. Two modes:
 *   - "headless"     — single-shot. Stdin is closed after spawn; the prompt
 *                      lives in argv via `-p`. Process exits when the model
 *                      finishes the turn.
 *   - "conversation" — multi-turn. Stdin stays open; follow-up turns are
 *                      delivered via JSON envelopes through stdin and the
 *                      caller can pipe more messages until they kill or the
 *                      child exits naturally.
 *
 * Conversation mode also supports resuming an existing session via
 * `--resume <session-id>`, so the user can continue any prior Claude Code
 * conversation from inside the dashboard.
 *
 * Output is always `--output-format stream-json --verbose` so the parser can
 * deliver structured envelopes (system/init, assistant text+tool_use, user
 * tool_result, result/success, etc). Each envelope is broadcast over the
 * dashboard's existing WebSocket as a `run_stream` message; status changes
 * (spawning → running → completed/error/killed) broadcast as `run_status`.
 *
 * Every spawn passes `--add-dir <data dir>/attachments` so the agent can read
 * files attached to a task in the command centre (see run-attachments.js).
 *
 * Concurrency is capped (RUN_MAX_CONCURRENT, default 10) — over the cap we
 * throw ECONCURRENCY with the running set so the route can return 429.
 *
 * Each handle also keeps a short summary of where its conversation stands:
 * `turnState` ("working" while a turn runs, "waiting" once a `result`
 * envelope ends it and the child idles on stdin), the last tool it called
 * (`lastActivity`) and its latest TodoWrite tally (`progress`). The command
 * centre's agent inbox reads these without replaying every stream.
 *
 * For the task score, every `result` envelope and every follow-up also records
 * the run's outcome facts (turns, turns that ended in an error, whether a turn
 * is still open, and tokens used without cache reads) through dashboard-runs.
 * A conversation that waits for the user can be finished gracefully: stdin is
 * closed, Claude exits 0 and the run ends `completed` instead of `killed`.
 *
 * Each handle keeps a bounded in-memory envelope log (cap 500) so a client
 * that attaches late can replay what it missed. Completed handles are reaped
 * after 5 min — but the underlying transcripts persist via the normal hook
 * ingestion pipeline (every spawned `claude` fires hooks like any other
 * session, so the run shows up in /sessions automatically).
 *
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

// cross-spawn (not node:child_process): on Windows the npm-installed `claude`
// is a `.cmd` shim that plain spawn can't launch, and the naive fix (`shell:
// true`) would run argv — including the user-controlled prompt/model — through
// cmd.exe, opening a command-injection hole. cross-spawn resolves the shim and
// escapes arguments safely without a shell. On macOS/Linux it is a plain spawn.
const spawn = require("cross-spawn");
const { randomUUID } = require("node:crypto");
const { broadcast } = require("../websocket");
const { createLineParser } = require("./stream-json-parser");
const { ensureAttachmentsRoot } = require("./run-attachments");
const modelGuard = require("./model-guard");

// Persistence is best-effort and optional — load lazily so unit tests that
// don't bring up the full db can still exercise the spawner.
let dashboardRuns = null;
try {
  dashboardRuns = require("./dashboard-runs");
} catch {
  /* db-less environment, skip persistence */
}
function recordRun(handle) {
  if (dashboardRuns) dashboardRuns.recordRun(handle);
}
function patchRun(args) {
  if (dashboardRuns) dashboardRuns.patchRun(args);
}
function recordOutcome(handle) {
  if (!dashboardRuns) return;
  dashboardRuns.recordOutcome({
    id: handle.id,
    turnCount: handle.turnCount,
    errorTurns: handle.errorTurns,
    lastTurnFailed: handle.lastTurnFailed,
    turnOpen: handle.turnOpen,
    tokensUsed: handle.tokensUsed,
    tokensApprox: handle.tokensApprox,
  });
}

// Effectively uncapped — claude's terminal TUI doesn't gate concurrent
// sessions, so we don't either. The number is high enough that a buggy
// client still can't fork-bomb the host before someone notices, but low
// enough that no human will ever hit it organically. Users who want a
// real cap can set RUN_MAX_CONCURRENT.
const MAX_CONCURRENT_DEFAULT = 10000;
const REAP_AFTER_MS = 5 * 60 * 1000; // keep handle for 5 min after exit
const STDOUT_TAIL_BYTES = 4 * 1024;
const STDERR_TAIL_BYTES = 4 * 1024;
// Cap stored envelopes per handle so a long-running conversation doesn't
// balloon memory. Late-attaching clients get this much history; the full
// transcript is always available via the existing /sessions/<id> view.
const MAX_ENVELOPES_PER_HANDLE = 500;
const FINISH_GRACE_MS = 15 * 1000;

const handles = new Map();
const reapers = new Map();

function getMaxConcurrent() {
  const raw = process.env.RUN_MAX_CONCURRENT;
  if (!raw) return MAX_CONCURRENT_DEFAULT;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : MAX_CONCURRENT_DEFAULT;
}

function liveCount() {
  let n = 0;
  for (const h of handles.values()) {
    if (h.status === "spawning" || h.status === "running") n++;
  }
  return n;
}

function tail(s, n) {
  if (typeof s !== "string") return "";
  if (s.length <= n) return s;
  return s.slice(s.length - n);
}

/** Longest `lastActivity` line kept on a handle. */
const ACTIVITY_MAX_CHARS = 160;
/** Tool input fields that best say what a call is about, most telling first. */
const ACTIVITY_FIELDS = [
  "file_path",
  "notebook_path",
  "path",
  "command",
  "pattern",
  "url",
  "query",
  "skill",
  "description",
];

/**
 * One line naming a tool call and what it touches, e.g. `Edit src/app.ts`.
 * @param {string} name - Tool name from the `tool_use` block.
 * @param {unknown} input - The block's input object.
 * @returns {string}
 */
function describeToolUse(name, input) {
  let detail = "";
  if (input && typeof input === "object") {
    for (const key of ACTIVITY_FIELDS) {
      const value = input[key];
      if (typeof value === "string" && value.trim()) {
        detail = value.trim().split("\n")[0];
        break;
      }
    }
  }
  const line = detail ? `${name} ${detail}` : name;
  return line.length > ACTIVITY_MAX_CHARS ? `${line.slice(0, ACTIVITY_MAX_CHARS - 1)}…` : line;
}

/**
 * Completed and total items of a TodoWrite call, or null when it lists none.
 * @param {unknown} input - The TodoWrite input object.
 * @returns {{ done: number, total: number } | null}
 */
function todoProgress(input) {
  const todos = input && typeof input === "object" && Array.isArray(input.todos) ? input.todos : [];
  if (todos.length === 0) return null;
  const done = todos.filter((t) => t && typeof t === "object" && t.status === "completed").length;
  return { done, total: todos.length };
}

/**
 * Update a handle's conversation summary from one stream-json envelope: a
 * `result` ends the turn, and each `tool_use` becomes the latest activity
 * (a TodoWrite also refreshes the progress tally).
 * @param {object} handle - The run handle to update in place.
 * @param {unknown} envelope - One parsed stream-json envelope.
 */
function tokenSum(input, output, cacheWrite) {
  const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return n(input) + n(output) + n(cacheWrite);
}

function processTokens(modelUsage) {
  if (!modelUsage || typeof modelUsage !== "object") return null;
  let total = null;
  for (const usage of Object.values(modelUsage)) {
    if (!usage || typeof usage !== "object") continue;
    total =
      (total ?? 0) +
      tokenSum(usage.inputTokens, usage.outputTokens, usage.cacheCreationInputTokens);
  }
  return total;
}

function turnTokens(usage) {
  if (!usage || typeof usage !== "object") return null;
  return tokenSum(usage.input_tokens, usage.output_tokens, usage.cache_creation_input_tokens);
}

function countTokens(handle, envelope) {
  const cumulative = processTokens(envelope.modelUsage);
  const turn = turnTokens(envelope.usage);
  if (cumulative !== null) {
    if (handle.tokenBaseline === null) {
      handle.tokenBaseline = handle.resumeSessionId ? Math.max(0, cumulative - (turn ?? 0)) : 0;
    }
    handle.tokensUsed = Math.max(0, cumulative - handle.tokenBaseline);
    handle.tokensApprox = Boolean(handle.resumeSessionId);
  } else if (turn !== null) {
    handle.tokensUsed = (handle.tokensUsed ?? 0) + turn;
    handle.tokensApprox = true;
  }
}

function trackTurn(handle, envelope) {
  if (!envelope || typeof envelope !== "object") return;
  if (envelope.type === "result") {
    handle.turnState = "waiting";
    handle.turnOpen = false;
    handle.turnCount += 1;
    handle.lastTurnFailed = envelope.is_error === true;
    if (handle.lastTurnFailed) handle.errorTurns += 1;
    countTokens(handle, envelope);
    recordOutcome(handle);
    return;
  }
  if (envelope.type !== "assistant") return;
  const content = envelope.message && envelope.message.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!block || block.type !== "tool_use" || typeof block.name !== "string") continue;
    handle.lastActivity = describeToolUse(block.name, block.input);
    if (block.name === "TodoWrite") {
      const progress = todoProgress(block.input);
      if (progress) handle.progress = progress;
    }
  }
}

/**
 * Build argv for the `claude` invocation. The two modes have different argv
 * shapes because of how Claude Code resolves the first user message:
 *
 *   - HEADLESS: `-p "<prompt>"` carries the prompt; stdin is closed; Claude
 *     processes one turn and exits.
 *   - CONVERSATION: `--input-format stream-json` puts Claude in multi-turn
 *     mode where ALL user turns (including the first) come via stdin. When
 *     stream-json input is enabled, `-p` is silently ignored — so we OMIT
 *     it and send the initial prompt over stdin in `spawnRun` immediately
 *     after the spawn handshake.
 */
const EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

function buildArgv({ prompt, mode, model, permissionMode, resumeSessionId, effort, addDirs }) {
  const argv = [];
  argv.push("--output-format", "stream-json");
  argv.push("--verbose");
  // Real character-by-character streaming. Without this flag Claude only
  // emits the *final* assistant envelope, which makes the UI feel like the
  // response arrives all at once. With it, we also receive `stream_event`
  // envelopes (Anthropic Messages API streaming events) so the UI can
  // render text + thinking deltas as they arrive.
  argv.push("--include-partial-messages");
  argv.push("--permission-mode", permissionMode || "acceptEdits");
  if (mode === "headless") {
    argv.push("-p", prompt);
  } else {
    argv.push("--input-format", "stream-json");
  }
  if (model) {
    argv.push("--model", model);
  }
  if (effort && EFFORT_LEVELS.has(effort)) {
    // Drives thinking depth: higher = more reasoning tokens before the
    // assistant turn. Empty / unset means "inherit from the model's default".
    argv.push("--effort", effort);
  }
  if (resumeSessionId) {
    argv.push("--resume", resumeSessionId);
  }
  for (const dir of addDirs || []) {
    argv.push("--add-dir", dir);
  }
  return argv;
}

function attachmentDirs() {
  try {
    return [ensureAttachmentsRoot()];
  } catch {
    return [];
  }
}

/**
 * Frame a stream-json user envelope. Used both for the initial conversation-
 * mode prompt and for follow-up turns via sendInput.
 */
function userEnvelope(text, id) {
  const e = {
    type: "user",
    message: { role: "user", content: text },
  };
  if (id) e.id = id;
  return JSON.stringify(e) + "\n";
}

/**
 * Strip dashboard-internal env vars from the child so the spawned `claude`
 * doesn't accidentally pick up our hook-handler context (and to keep the
 * child's auth entirely from the user's existing OAuth in $HOME).
 */
function cleanSpawnEnv(overrides) {
  const env = { ...process.env, ...(overrides || {}) };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST;
  return env;
}

function envelopeText(envelope) {
  const content = envelope && envelope.message && envelope.message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function gatewayModelError(envelope) {
  if (!envelope || envelope.type !== "assistant") return null;
  if (envelope.parent_tool_use_id) return null;
  const flagged =
    envelope.is_api_error_message === true ||
    envelope.isApiErrorMessage === true ||
    (envelope.message && envelope.message.model === "<synthetic>");
  if (!flagged) return null;
  const text = envelopeText(envelope);
  const status = envelope.api_error_status != null ? envelope.api_error_status : null;
  if (!modelGuard.isUnavailableError(status, text)) return null;
  const named =
    /Model (\S+) price not configured/i.exec(text) ||
    /access to model (\S+?)[\s(]/i.exec(text) ||
    /channel for model (\S+)/i.exec(text) ||
    /selected model \(([^)]+)\)/i.exec(text);
  return { text, model: named ? named[1] : null };
}

function isModelSwitchEcho(envelope) {
  if (envelope.local_command_run && envelope.local_command_run.command === "model") return true;
  return (
    envelope.isReplay === true &&
    /^<local-command-stdout>Set model to /.test(envelopeText(envelope))
  );
}

function canRetryOnAnotherModel(handle) {
  return (
    modelGuard.enabled() &&
    handle.mode === "conversation" &&
    !handle.fallbackUsedThisTurn &&
    !handle.turnHasOutput &&
    typeof handle.lastUserText === "string" &&
    handle.lastUserText.trim() &&
    handle.child &&
    handle.child.stdin &&
    handle.child.stdin.writable
  );
}

async function retryOnAnotherModel(handle, failure, held, deliver) {
  const failed = failure.model || handle.effectiveModel;
  modelGuard.markUnavailable(failed, failure.text);
  let next = null;
  try {
    next = await modelGuard.pickFallback(failed);
  } catch {
    next = null;
  }
  const stdin = handle.child && handle.child.stdin;
  if (!next || !stdin || !stdin.writable || handle.status === "killed") {
    handle.fallback = null;
    for (const envelope of held) deliver(envelope);
    return;
  }
  const requestId = `ccam-model-${randomUUID()}`;
  handle.fallback = { stage: "switching", requestId };
  handle.fallbackUsedThisTurn = true;
  handle.modelSubstitution = { from: failed, to: next };
  handle.effectiveModel = next;
  try {
    stdin.write(
      JSON.stringify({
        type: "control_request",
        request_id: requestId,
        request: { subtype: "set_model", model: next },
      }) + "\n"
    );
    stdin.write(userEnvelope(handle.lastUserText));
  } catch (err) {
    handle.fallback = null;
    handle.stderrBuffer += `[model-fallback-error] ${err.message}\n`;
    for (const envelope of held) deliver(envelope);
    return;
  }
}

function noteTurnOutput(handle, envelope) {
  if (!envelope) return;
  if (envelope.type === "assistant" && !gatewayModelError(envelope)) {
    handle.turnHasOutput = true;
  } else if (
    envelope.type === "user" &&
    Array.isArray(envelope.message && envelope.message.content)
  ) {
    if (envelope.message.content.some((b) => b && b.type === "tool_result"))
      handle.turnHasOutput = true;
  }
}

function releaseHeld(handle, deliver) {
  const fb = handle.fallback;
  if (!fb || fb.stage !== "held") return;
  handle.fallback = null;
  for (const envelope of fb.held) deliver(envelope);
}

function interceptModelFailure(handle, envelope, deliver) {
  const fb = handle.fallback;
  if (fb && fb.stage === "held") {
    fb.held.push(envelope);
    if (envelope && envelope.type === "result") {
      handle.fallback = { stage: "resolving" };
      retryOnAnotherModel(handle, fb.failure, fb.held, deliver);
    }
    return true;
  }
  if (fb && fb.stage === "switching") {
    if (envelope && envelope.type === "control_response") {
      const response = envelope.response || {};
      if (response.request_id === fb.requestId) return true;
    }
    if (envelope && envelope.type === "user" && isModelSwitchEcho(envelope)) {
      return true;
    }
    if (envelope && (envelope.type === "assistant" || envelope.type === "result")) {
      handle.fallback = null;
    }
  }
  const failure = gatewayModelError(envelope);
  if (failure && canRetryOnAnotherModel(handle)) {
    handle.fallback = { stage: "held", failure, held: [envelope] };
    return true;
  }
  return false;
}

function attachStreamHandlers(handle) {
  const deliver = (envelope) => {
    noteTurnOutput(handle, envelope);
    // First parsed envelope means the child is producing output → "running".
    if (handle.status === "spawning") {
      handle.status = "running";
      broadcast("run_status", { id: handle.id, status: "running", at: Date.now() });
      patchRun({ id: handle.id, status: "running" });
    }
    // Capture session_id off the system/init envelope — once we have it the
    // dashboard can deep-link to /sessions/<id> on completion.
    if (
      envelope &&
      envelope.type === "system" &&
      envelope.subtype === "init" &&
      typeof envelope.session_id === "string"
    ) {
      const wasNull = !handle.sessionId;
      handle.sessionId = envelope.session_id;
      if (wasNull) patchRun({ id: handle.id, sessionId: envelope.session_id });
    }
    trackTurn(handle, envelope);
    handle.envelopeCount += 1;
    handle.envelopes.push(envelope);
    // Keep only the most recent N — older entries are still in the disk
    // transcript at ~/.claude/projects/<encoded-cwd>/<session-id>.jsonl,
    // visible via the regular /sessions/<id> dashboard view.
    if (handle.envelopes.length > MAX_ENVELOPES_PER_HANDLE) {
      handle.envelopes.splice(0, handle.envelopes.length - MAX_ENVELOPES_PER_HANDLE);
    }
    broadcast("run_stream", { id: handle.id, envelope });
  };
  const parser = createLineParser(
    (envelope) => {
      if (handle.status === "spawning") {
        handle.status = "running";
        broadcast("run_status", { id: handle.id, status: "running", at: Date.now() });
        patchRun({ id: handle.id, status: "running" });
      }
      if (interceptModelFailure(handle, envelope, deliver)) return;
      deliver(envelope);
    },
    (err, raw) => {
      handle.stderrBuffer += `[parse-error] ${err.message}: ${raw}\n`;
    }
  );

  handle.child.stdout.on("data", (chunk) => {
    const s = chunk.toString("utf8");
    handle.stdoutBuffer = tail(handle.stdoutBuffer + s, STDOUT_TAIL_BYTES);
    parser.push(s);
  });
  handle.child.stderr.on("data", (chunk) => {
    handle.stderrBuffer = tail(handle.stderrBuffer + chunk.toString("utf8"), STDERR_TAIL_BYTES);
  });
  handle.child.on("error", (err) => {
    handle.status = "error";
    handle.error = err.message;
    handle.endedAt = Date.now();
    broadcast("run_status", {
      id: handle.id,
      status: "error",
      error: err.message,
      at: handle.endedAt,
    });
    patchRun({ id: handle.id, status: "error", endedAt: handle.endedAt });
    scheduleReap(handle.id);
  });
  handle.child.on("exit", (code, signal) => {
    parser.flush();
    releaseHeld(handle, deliver);
    if (handle.status === "killed") {
      // already broadcast — patchRun already happened in stop()
    } else {
      handle.status = code === 0 || handle.finishing ? "completed" : "error";
      handle.exitCode = code;
      handle.signal = signal;
      handle.endedAt = Date.now();
      broadcast("run_status", {
        id: handle.id,
        status: handle.status,
        exitCode: code,
        sessionId: handle.sessionId || null,
        at: handle.endedAt,
      });
      patchRun({
        id: handle.id,
        status: handle.status,
        exitCode: code,
        sessionId: handle.sessionId || null,
        endedAt: handle.endedAt,
      });
    }
    scheduleReap(handle.id);
  });
}

function scheduleReap(id) {
  const existing = reapers.get(id);
  if (existing) clearTimeout(existing);
  const t = setTimeout(() => {
    handles.delete(id);
    reapers.delete(id);
  }, REAP_AFTER_MS);
  // Don't keep the process alive just for the reap timer.
  if (typeof t.unref === "function") t.unref();
  reapers.set(id, t);
}

/**
 * @param {object} args
 * @param {string} args.prompt
 * @param {"headless"|"conversation"} args.mode
 * @param {string} [args.cwd]
 * @param {string} [args.model]
 * @param {string} [args.permissionMode]
 * @returns handle
 */
function spawnRun(args) {
  const {
    prompt,
    mode,
    cwd,
    model,
    permissionMode,
    resumeSessionId,
    effort,
    envOverrides,
    effectiveModel,
    modelSubstitution,
  } = args || {};
  if (typeof prompt !== "string") {
    throw makeErr("EBADPROMPT", "prompt is required");
  }
  // Empty prompt is allowed only when resuming a conversation — claude
  // idles on the resumed transcript until the user types a follow-up.
  if (!prompt.trim() && !(mode === "conversation" && resumeSessionId)) {
    throw makeErr("EBADPROMPT", "prompt is required");
  }
  if (mode !== "headless" && mode !== "conversation") {
    throw makeErr("EBADMODE", `mode must be "headless" or "conversation"`);
  }
  if (effort != null && effort !== "" && !EFFORT_LEVELS.has(effort)) {
    throw makeErr("EBADEFFORT", `effort must be one of: ${Array.from(EFFORT_LEVELS).join(", ")}`);
  }
  if (resumeSessionId != null) {
    if (typeof resumeSessionId !== "string" || !/^[A-Za-z0-9-]{8,}$/.test(resumeSessionId)) {
      throw makeErr("EBADSESSION", "resumeSessionId is not a valid session id");
    }
    // Resume only makes sense in conversation mode (you want to keep talking).
    // Headless `claude --resume` does run, but the UX of "send one prompt and
    // exit" on a resumed session is confusing — disallow.
    if (mode !== "conversation") {
      throw makeErr("EBADMODE", "resumeSessionId requires conversation mode");
    }
  }
  const max = getMaxConcurrent();
  if (liveCount() >= max) {
    const err = makeErr("ECONCURRENCY", `concurrency limit ${max} reached`);
    err.running = Array.from(handles.values())
      .filter((h) => h.status === "running" || h.status === "spawning")
      .map((h) => ({ id: h.id, pid: h.pid, startedAt: h.startedAt, mode: h.mode }));
    throw err;
  }

  const id = randomUUID();
  const opening = mode === "headless" || Boolean(prompt && prompt.trim());
  const argv = buildArgv({
    prompt,
    mode,
    model,
    permissionMode,
    resumeSessionId,
    effort,
    addDirs: attachmentDirs(),
  });
  // cross-spawn handles the Windows `.cmd` shim safely (see the require above);
  // deliberately no `shell` option, so argv is never parsed by cmd.exe.
  const child = spawn("claude", argv, {
    env: cleanSpawnEnv(envOverrides),
    cwd: cwd || process.cwd(),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const handle = {
    id,
    provider: "claude",
    pid: child.pid || null,
    mode,
    cwd: cwd || process.cwd(),
    model: model || null,
    effectiveModel: effectiveModel || model || null,
    modelSubstitution: modelSubstitution || null,
    lastUserText: prompt,
    fallbackUsedThisTurn: false,
    turnHasOutput: false,
    fallback: null,
    permissionMode: permissionMode || "acceptEdits",
    effort: effort || null,
    prompt,
    argv,
    resumeSessionId: resumeSessionId || null,
    status: "spawning",
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    signal: null,
    error: null,
    sessionId: resumeSessionId || null, // optimistic; will be confirmed by system/init envelope
    // A resumed conversation with no prompt idles until the user types.
    turnState: opening ? "working" : "waiting",
    turnOpen: opening,
    turnCount: 0,
    errorTurns: 0,
    lastTurnFailed: false,
    tokenBaseline: null,
    tokensUsed: null,
    tokensApprox: false,
    finishing: false,
    lastActivity: null,
    progress: null,
    envelopeCount: 0,
    envelopes: [],
    stdoutBuffer: "",
    stderrBuffer: "",
    child,
  };
  handles.set(id, handle);
  recordRun(handle);
  if (opening) recordOutcome(handle);

  attachStreamHandlers(handle);

  if (mode === "headless") {
    // Headless: prompt is in argv; close stdin so Claude knows nothing more
    // is coming and exits after the one turn.
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
  } else if (prompt && prompt.trim()) {
    // Conversation: deliver the initial prompt over stdin so Claude in
    // stream-json input mode actually starts processing it. Stdin stays
    // open for follow-up turns.
    try {
      child.stdin.write(userEnvelope(prompt));
    } catch (err) {
      handle.stderrBuffer += `[stdin-write-error] ${err.message}\n`;
    }
  }
  // Conversation with empty prompt (resume scenarios) — leave stdin open;
  // claude will idle on the resumed conversation until the user types a
  // follow-up via POST /:id/message.

  broadcast("run_status", { id, status: "spawning", at: handle.startedAt });
  return handle;
}

/**
 * Send a follow-up user turn into a running conversation. Throws if the
 * handle is not running, not in conversation mode, or stdin is closed.
 */
function sendInput(id, text) {
  const handle = handles.get(id);
  if (!handle) throw makeErr("ENOTFOUND", "run not found");
  if (handle.mode !== "conversation") {
    throw makeErr("EWRONGMODE", "only conversation mode accepts follow-up input");
  }
  if (handle.status !== "running" && handle.status !== "spawning") {
    throw makeErr("ENOTRUNNING", `run is ${handle.status}`);
  }
  if (typeof text !== "string" || !text) {
    throw makeErr("EBADINPUT", "text is required");
  }
  if (!handle.child || !handle.child.stdin || !handle.child.stdin.writable) {
    throw makeErr("ESTDINCLOSED", "stdin is not writable");
  }
  const messageId = randomUUID();
  handle.child.stdin.write(userEnvelope(text, messageId));
  handle.lastUserText = text;
  handle.fallbackUsedThisTurn = false;
  handle.turnHasOutput = false;
  handle.turnState = "working";
  handle.turnOpen = true;
  recordOutcome(handle);
  broadcast("run_input_ack", { id, messageId, at: Date.now() });
  return { messageId };
}

function finishRun(id) {
  const handle = handles.get(id);
  if (!handle) throw makeErr("ENOTFOUND", "run not found");
  if (handle.mode !== "conversation") {
    throw makeErr("EWRONGMODE", "only conversation runs can be finished");
  }
  if (handle.status !== "running" && handle.status !== "spawning") {
    throw makeErr("ENOTRUNNING", `run is ${handle.status}`);
  }
  if (handle.finishing) return publicHandle(handle);
  if (handle.turnState !== "waiting") {
    throw makeErr("EWORKING", "the agent is still working; stop it instead");
  }
  handle.finishing = true;
  try {
    handle.child.stdin.end();
  } catch {}
  const timer = setTimeout(() => {
    const h = handles.get(id);
    if (h && (h.status === "running" || h.status === "spawning") && h.child && !h.child.killed) {
      try {
        h.child.kill("SIGTERM");
      } catch {}
    }
  }, FINISH_GRACE_MS);
  if (typeof timer.unref === "function") timer.unref();
  return publicHandle(handle);
}

function killRun(id) {
  const handle = handles.get(id);
  if (!handle) return false;
  if (handle.status === "completed" || handle.status === "error" || handle.status === "killed") {
    return true;
  }
  if (handle.child && !handle.child.killed) {
    try {
      handle.child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
    setTimeout(() => {
      const h = handles.get(id);
      if (h && h.child && !h.child.killed) {
        try {
          h.child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
    }, 5000).unref?.();
  }
  handle.status = "killed";
  handle.endedAt = Date.now();
  broadcast("run_status", { id, status: "killed", at: handle.endedAt });
  patchRun({ id, status: "killed", endedAt: handle.endedAt });
  scheduleReap(id);
  return true;
}

function publicHandle(handle, opts = {}) {
  if (!handle) return null;
  const out = {
    id: handle.id,
    provider: handle.provider || "claude",
    pid: handle.pid,
    mode: handle.mode,
    cwd: handle.cwd,
    model: handle.model,
    modelSubstitution: handle.modelSubstitution || null,
    permissionMode: handle.permissionMode,
    effort: handle.effort || null,
    prompt: handle.prompt,
    argv: handle.argv,
    resumeSessionId: handle.resumeSessionId || null,
    status: handle.status,
    startedAt: handle.startedAt,
    endedAt: handle.endedAt,
    exitCode: handle.exitCode,
    signal: handle.signal,
    error: handle.error,
    sessionId: handle.sessionId,
    turnState: handle.turnState || null,
    finishing: Boolean(handle.finishing),
    lastActivity: handle.lastActivity || null,
    progress: handle.progress || null,
    envelopeCount: handle.envelopeCount,
    stdoutTail: handle.stdoutBuffer,
    stderrTail: handle.stderrBuffer,
  };
  if (opts.includeEnvelopes) {
    out.envelopes = handle.envelopes.slice();
  }
  return out;
}

function getRun(id, opts = {}) {
  return publicHandle(handles.get(id), opts);
}

function listRuns() {
  return Array.from(handles.values())
    .sort((a, b) => b.startedAt - a.startedAt)
    .map(publicHandle);
}

function makeErr(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// Test seam: inject a fake child (e.g. PassThrough streams) without invoking
// the real `claude` binary. Returns the handle.
function __injectChildForTest({ child, mode = "conversation", prompt = "test" }) {
  const id = randomUUID();
  const handle = {
    id,
    provider: "claude",
    pid: 0,
    mode,
    cwd: process.cwd(),
    model: null,
    effectiveModel: null,
    modelSubstitution: null,
    lastUserText: prompt,
    fallbackUsedThisTurn: false,
    turnHasOutput: false,
    fallback: null,
    permissionMode: "acceptEdits",
    effort: null,
    prompt,
    argv: ["-p", prompt],
    resumeSessionId: null,
    status: "spawning",
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    signal: null,
    error: null,
    sessionId: null,
    turnState: "working",
    turnOpen: true,
    turnCount: 0,
    errorTurns: 0,
    lastTurnFailed: false,
    tokenBaseline: null,
    tokensUsed: null,
    tokensApprox: false,
    finishing: false,
    lastActivity: null,
    progress: null,
    envelopeCount: 0,
    envelopes: [],
    stdoutBuffer: "",
    stderrBuffer: "",
    child,
  };
  handles.set(id, handle);
  attachStreamHandlers(handle);
  return handle;
}

function __reset() {
  for (const t of reapers.values()) clearTimeout(t);
  reapers.clear();
  handles.clear();
}

module.exports = {
  spawnRun,
  sendInput,
  finishRun,
  killRun,
  getRun,
  listRuns,
  liveCount,
  getMaxConcurrent,
  buildArgv,
  __injectChildForTest,
  __reset,
};
