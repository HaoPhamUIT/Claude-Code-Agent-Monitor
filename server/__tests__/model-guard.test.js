/**
 * @file model-guard.test.js
 * @description Tests for the gateway model guard: probing configured models,
 * the verified picker catalog, spawn-time substitution of refused models, and
 * the run-spawner switching a live conversation to a working model when the
 * gateway refuses the current one.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "model-guard-test-"));
process.env.DASHBOARD_DB_PATH = path.join(TMP, "dashboard.db");

const guard = require("../lib/model-guard");
const runs = require("../lib/run-spawner");

const ENV_KEYS = [
  "CCAM_MODEL_GUARD",
  "CCAM_FALLBACK_MODEL",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
];

const PRICE_ERROR = (m) =>
  `{"error":{"type":"new_api_error","message":"Model ${m} price not configured. Go to System Settings"}}`;

function gateway(refused, calls) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, model: body.model, auth: init.headers.authorization });
    if (refused.has(body.model)) {
      return { ok: false, status: 400, text: async () => PRICE_ERROR(body.model) };
    }
    return { ok: true, status: 200, text: async () => "{}" };
  };
}

function setGatewayEnv() {
  process.env.CCAM_MODEL_GUARD = "1";
  process.env.CCAM_FALLBACK_MODEL = "anthropic/claude-haiku-5.5";
  process.env.ANTHROPIC_BASE_URL = "https://gateway.example";
  process.env.ANTHROPIC_AUTH_TOKEN = "sk-test";
  process.env.ANTHROPIC_MODEL = "anthropic/claude-sonnet-5.5";
  process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = "anthropic/claude-opus-5.5";
  process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = "anthropic/claude-sonnet-5.5";
  process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = "anthropic/claude-haiku-5.5";
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.killed = false;
  child.kill = function () {
    this.killed = true;
  };
  return child;
}

const tick = () => new Promise((r) => setImmediate(r));

describe("model-guard", () => {
  let saved;
  let calls;
  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    guard.__reset();
    runs.__reset();
    calls = [];
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    guard.__reset();
    runs.__reset();
  });

  it("stays off unless CCAM_MODEL_GUARD is set", async () => {
    guard.__setFetch(gateway(new Set(), calls));
    const prep = await guard.prepareSpawn("sonnet");
    assert.equal(prep.model, "sonnet");
    assert.equal(prep.env, null);
    assert.equal(calls.length, 0);
  });

  it("recognises gateway model-unavailable errors only", () => {
    assert.ok(guard.isUnavailableError(400, PRICE_ERROR("x")));
    assert.ok(guard.isUnavailableError(null, "API Error: 400 Model x price not configured."));
    assert.ok(guard.isUnavailableError(403, "This token has no access to model claude-opus-4-8"));
    assert.ok(
      guard.isUnavailableError(503, "No available channel for model x under group default")
    );
    assert.ok(!guard.isUnavailableError(429, "rate limited"));
    assert.ok(!guard.isUnavailableError(401, "invalid token"));
    assert.ok(!guard.isUnavailableError(500, "price not configured"));
  });

  it("offers only models the gateway serves, with the default rerouted", async () => {
    setGatewayEnv();
    const refused = new Set(["anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5"]);
    guard.__setFetch(gateway(refused, calls));
    const items = await guard.catalog();
    assert.deepEqual(
      items.map((i) => i.id),
      [""]
    );
    assert.match(items[0].hint, /claude-haiku-5\.5/);
    assert.ok(calls.every((c) => c.auth === "Bearer sk-test"));
    assert.ok(calls.every((c) => c.url === "https://gateway.example/v1/messages"));
  });

  it("lists every distinct working tier once", async () => {
    setGatewayEnv();
    guard.__setFetch(gateway(new Set(), calls));
    const items = await guard.catalog();
    assert.deepEqual(
      items.map((i) => i.id),
      ["", "opus", "haiku"]
    );
  });

  it("substitutes a refused model at spawn and rewrites refused tier env vars", async () => {
    setGatewayEnv();
    guard.__setFetch(gateway(new Set(["anthropic/claude-sonnet-5.5"]), calls));
    const prep = await guard.prepareSpawn("");
    assert.equal(prep.model, "anthropic/claude-haiku-5.5");
    assert.deepEqual(prep.substituted, {
      from: "anthropic/claude-sonnet-5.5",
      to: "anthropic/claude-haiku-5.5",
    });
    assert.equal(prep.env.ANTHROPIC_MODEL, "anthropic/claude-haiku-5.5");
    assert.equal(prep.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "anthropic/claude-haiku-5.5");
    assert.equal(prep.env.ANTHROPIC_DEFAULT_OPUS_MODEL, undefined);
    const opus = await guard.prepareSpawn("opus");
    assert.equal(opus.model, "opus");
    assert.equal(opus.substituted, null);
  });

  it("routes a tier with no configured model to the default", async () => {
    setGatewayEnv();
    guard.__setFetch(gateway(new Set(), calls));
    const prep = await guard.prepareSpawn("fable");
    assert.equal(prep.model, "anthropic/claude-sonnet-5.5");
    assert.deepEqual(prep.substituted, { from: "fable", to: "anthropic/claude-sonnet-5.5" });
  });

  it("probes each model once while the verdict is fresh", async () => {
    setGatewayEnv();
    guard.__setFetch(gateway(new Set(), calls));
    await Promise.all([guard.catalog(), guard.prepareSpawn("")]);
    await guard.catalog();
    const perModel = new Map();
    for (const c of calls) perModel.set(c.model, (perModel.get(c.model) || 0) + 1);
    assert.ok([...perModel.values()].every((n) => n === 1));
  });

  it("treats transient gateway failures as usable", async () => {
    setGatewayEnv();
    guard.__setFetch(async () => ({ ok: false, status: 502, text: async () => "bad gateway" }));
    const prep = await guard.prepareSpawn("");
    assert.equal(prep.model, null);
    assert.equal(prep.substituted, null);
    assert.deepEqual(prep.env, {});
  });

  it("switches a live conversation to a working model and resends the prompt", async () => {
    setGatewayEnv();
    guard.__setFetch(gateway(new Set(["anthropic/claude-sonnet-5.5"]), calls));
    const child = makeFakeChild();
    const written = [];
    child.stdin.on("data", (d) => written.push(...d.toString().split("\n").filter(Boolean)));
    const handle = runs.__injectChildForTest({ child, mode: "conversation", prompt: "review it" });
    handle.effectiveModel = "anthropic/claude-sonnet-5.5";
    child.stdout.write(`{"type":"system","subtype":"init","session_id":"s1"}\n`);
    child.stdout.write(
      JSON.stringify({
        type: "assistant",
        is_api_error_message: true,
        api_error_status: 400,
        message: {
          model: "<synthetic>",
          content: [
            {
              type: "text",
              text: "API Error: 400 Model anthropic/claude-sonnet-5.5 price not configured. Go to System Settings",
            },
          ],
        },
      }) + "\n"
    );
    child.stdout.write(`{"type":"result","subtype":"success","is_error":true}\n`);
    for (let i = 0; i < 20 && written.length < 2; i++) await tick();
    const sent = written.map((l) => JSON.parse(l));
    assert.equal(sent[0].type, "control_request");
    assert.deepEqual(sent[0].request, {
      subtype: "set_model",
      model: "anthropic/claude-haiku-5.5",
    });
    assert.equal(sent[1].type, "user");
    assert.equal(sent[1].message.content, "review it");

    child.stdout.write(
      JSON.stringify({
        type: "user",
        isReplay: true,
        local_command_run: { command: "model", args: "anthropic/claude-haiku-5.5" },
        message: {
          role: "user",
          content: "<local-command-stdout>Set model</local-command-stdout>",
        },
      }) + "\n"
    );
    child.stdout.write(
      JSON.stringify({
        type: "user",
        isReplay: true,
        message: {
          role: "user",
          content:
            "<local-command-stdout>Set model to anthropic/claude-haiku-5.5</local-command-stdout>",
        },
      }) + "\n"
    );
    child.stdout.write(`{"type":"system","subtype":"init","model":"anthropic/claude-haiku-5.5"}\n`);
    child.stdout.write(
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: sent[0].request_id },
      }) + "\n"
    );
    child.stdout.write(
      `{"type":"assistant","message":{"model":"claude-haiku-5-5","content":[{"type":"text","text":"done"}]}}\n`
    );
    child.stdout.write(`{"type":"result","subtype":"success","is_error":false}\n`);
    await tick();

    const run = runs.getRun(handle.id, { includeEnvelopes: true });
    assert.deepEqual(
      run.envelopes.map((e) => e.type),
      ["system", "system", "assistant", "result"]
    );
    assert.equal(run.envelopes[2].message.content[0].text, "done");
    assert.deepEqual(run.modelSubstitution, {
      from: "anthropic/claude-sonnet-5.5",
      to: "anthropic/claude-haiku-5.5",
    });
    assert.equal(run.turnState, "waiting");
    assert.ok(guard.isKnownBad("anthropic/claude-sonnet-5.5"));
  });

  it("shows the error when no working model is left", async () => {
    setGatewayEnv();
    const all = new Set([
      "anthropic/claude-sonnet-5.5",
      "anthropic/claude-opus-5.5",
      "anthropic/claude-haiku-5.5",
    ]);
    guard.__setFetch(gateway(all, calls));
    const child = makeFakeChild();
    const handle = runs.__injectChildForTest({ child, mode: "conversation", prompt: "hi" });
    child.stdout.write(
      JSON.stringify({
        type: "assistant",
        is_api_error_message: true,
        message: {
          model: "<synthetic>",
          content: [
            {
              type: "text",
              text: "API Error: 400 Model anthropic/claude-sonnet-5.5 price not configured.",
            },
          ],
        },
      }) + "\n"
    );
    child.stdout.write(`{"type":"result","subtype":"success","is_error":true}\n`);
    for (let i = 0; i < 20; i++) await tick();
    const run = runs.getRun(handle.id, { includeEnvelopes: true });
    assert.deepEqual(
      run.envelopes.map((e) => e.type),
      ["assistant", "result"]
    );
    assert.equal(run.turnState, "waiting");
  });

  it("retries at most once per turn", async () => {
    setGatewayEnv();
    guard.__setFetch(gateway(new Set(["anthropic/claude-sonnet-5.5"]), calls));
    const child = makeFakeChild();
    const handle = runs.__injectChildForTest({ child, mode: "conversation", prompt: "hi" });
    const errorLine =
      JSON.stringify({
        type: "assistant",
        is_api_error_message: true,
        message: {
          model: "<synthetic>",
          content: [
            {
              type: "text",
              text: "API Error: 400 Model anthropic/claude-sonnet-5.5 price not configured.",
            },
          ],
        },
      }) + "\n";
    child.stdout.write(errorLine);
    child.stdout.write(`{"type":"result","is_error":true}\n`);
    for (let i = 0; i < 20; i++) await tick();
    child.stdout.write(errorLine);
    child.stdout.write(`{"type":"result","is_error":true}\n`);
    await tick();
    const run = runs.getRun(handle.id, { includeEnvelopes: true });
    assert.deepEqual(
      run.envelopes.map((e) => e.type),
      ["assistant", "result"]
    );
  });
  function sonnetError(extra = {}) {
    return (
      JSON.stringify({
        type: "assistant",
        is_api_error_message: true,
        ...extra,
        message: {
          model: "<synthetic>",
          content: [
            {
              type: "text",
              text: "API Error: 400 Model anthropic/claude-sonnet-5.5 price not configured.",
            },
          ],
        },
      }) + "\n"
    );
  }

  it("does not rerun a turn that already produced output", async () => {
    setGatewayEnv();
    guard.__setFetch(gateway(new Set(["anthropic/claude-sonnet-5.5"]), calls));
    const child = makeFakeChild();
    const written = [];
    child.stdin.on("data", (d) => written.push(d.toString()));
    const handle = runs.__injectChildForTest({ child, mode: "conversation", prompt: "fix it" });
    child.stdout.write(
      `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"rm -rf build"}}]}}\n`
    );
    child.stdout.write(
      `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}\n`
    );
    child.stdout.write(sonnetError());
    child.stdout.write(`{"type":"result","is_error":true}\n`);
    for (let i = 0; i < 20; i++) await tick();
    const run = runs.getRun(handle.id, { includeEnvelopes: true });
    assert.deepEqual(
      run.envelopes.map((e) => e.type),
      ["assistant", "user", "assistant", "result"]
    );
    assert.equal(written.length, 0);
  });

  it("leaves a subagent's gateway error to the subagent", async () => {
    setGatewayEnv();
    guard.__setFetch(gateway(new Set(["anthropic/claude-sonnet-5.5"]), calls));
    const child = makeFakeChild();
    const handle = runs.__injectChildForTest({ child, mode: "conversation", prompt: "hi" });
    child.stdout.write(sonnetError({ parent_tool_use_id: "toolu_1" }));
    await tick();
    const run = runs.getRun(handle.id, { includeEnvelopes: true });
    assert.equal(run.envelopes.length, 1);
    assert.equal(run.envelopes[0].parent_tool_use_id, "toolu_1");
  });

  it("shows a held error when the process exits before the turn ends", async () => {
    setGatewayEnv();
    guard.__setFetch(gateway(new Set(["anthropic/claude-sonnet-5.5"]), calls));
    const child = makeFakeChild();
    const handle = runs.__injectChildForTest({ child, mode: "conversation", prompt: "hi" });
    child.stdout.write(sonnetError());
    await tick();
    assert.equal(runs.getRun(handle.id, { includeEnvelopes: true }).envelopes.length, 0);
    child.emit("exit", 1, null);
    const run = runs.getRun(handle.id, { includeEnvelopes: true });
    assert.deepEqual(
      run.envelopes.map((e) => e.type),
      ["assistant"]
    );
    assert.equal(run.status, "error");
  });
});
