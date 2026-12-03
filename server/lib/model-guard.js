/**
 * @file model-guard.js
 * @description Keeps dashboard-started Claude Code runs on models the configured
 * gateway actually serves. Opt-in with CCAM_MODEL_GUARD=1. It probes each model
 * named by ANTHROPIC_MODEL, the ANTHROPIC_DEFAULT_*_MODEL tiers and
 * CCAM_FALLBACK_MODEL with a one-token request through ANTHROPIC_BASE_URL using
 * the run's own credentials, caches the verdicts, offers only working models to
 * the run pickers, rewrites the child environment and --model so a run never
 * starts on a model the gateway refuses, and recognises gateway "model
 * unavailable" errors so a live run can switch models and retry.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const TIER_ENV = {
  opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  fable: "ANTHROPIC_DEFAULT_FABLE_MODEL",
};
const TIER_LABEL = { opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", fable: "Fable" };
const TIER_ORDER = ["opus", "fable", "sonnet", "haiku"];
const MODEL_ENV_VARS = [
  "ANTHROPIC_MODEL",
  ...Object.values(TIER_ENV),
  "ANTHROPIC_SMALL_FAST_MODEL",
];

const OK_TTL_MS = 30 * 60 * 1000;
const BAD_TTL_MS = 5 * 60 * 1000;
const UNKNOWN_TTL_MS = 60 * 1000;
const PROBE_TIMEOUT_MS = 20 * 1000;

const UNAVAILABLE_RE =
  /price not configured|has no access to model|no available channel|model_not_found|issue with the selected model|model[^\n]{0,80}(?:does not exist|not found|not supported|is not available)|invalid model/i;
const UNAVAILABLE_STATUSES = new Set([400, 403, 404, 503]);

const verdicts = new Map();
const inflight = new Map();
let fetchImpl = (...args) => fetch(...args);

function enabled(env = process.env) {
  return env.CCAM_MODEL_GUARD === "1" || env.CCAM_MODEL_GUARD === "true";
}

function clean(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function mainModel(env = process.env) {
  return clean(env.ANTHROPIC_MODEL) || clean(env.ANTHROPIC_DEFAULT_SONNET_MODEL);
}

function tierModel(tier, env = process.env) {
  return TIER_ENV[tier] ? clean(env[TIER_ENV[tier]]) : null;
}

function configuredFallback(env = process.env) {
  return clean(env.CCAM_FALLBACK_MODEL) || tierModel("haiku", env);
}

function resolve(choice, env = process.env) {
  const value = clean(choice);
  if (!value) return mainModel(env);
  const tier = value.toLowerCase();
  if (TIER_ENV[tier]) return tierModel(tier, env);
  return value;
}

function configuredModels(env = process.env) {
  const ids = [mainModel(env), configuredFallback(env)];
  for (const tier of TIER_ORDER) ids.push(tierModel(tier, env));
  ids.push(clean(env.ANTHROPIC_SMALL_FAST_MODEL));
  return [...new Set(ids.filter(Boolean))];
}

function isUnavailableError(status, text) {
  if (typeof text !== "string" || !text) return false;
  if (status != null && !UNAVAILABLE_STATUSES.has(Number(status))) return false;
  return UNAVAILABLE_RE.test(text);
}

function verdictOf(model) {
  const v = verdicts.get(model);
  if (!v) return null;
  const ttl = v.ok === true ? OK_TTL_MS : v.ok === false ? BAD_TTL_MS : UNKNOWN_TTL_MS;
  return Date.now() - v.checkedAt < ttl ? v : null;
}

function isKnownBad(model) {
  const v = verdictOf(model);
  return Boolean(v && v.ok === false);
}

function markUnavailable(model, reason) {
  if (!model) return;
  verdicts.set(model, {
    ok: false,
    reason: String(reason || "").slice(0, 300),
    checkedAt: Date.now(),
  });
}

async function probeOnce(model, env) {
  const base = clean(env.ANTHROPIC_BASE_URL) || "https://api.anthropic.com";
  const headers = { "content-type": "application/json", "anthropic-version": "2023-06-01" };
  if (clean(env.ANTHROPIC_AUTH_TOKEN))
    headers.authorization = `Bearer ${env.ANTHROPIC_AUTH_TOKEN.trim()}`;
  else if (clean(env.ANTHROPIC_API_KEY)) headers["x-api-key"] = env.ANTHROPIC_API_KEY.trim();
  else return { ok: null, reason: "no gateway credentials" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${base.replace(/\/+$/, "")}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
      signal: controller.signal,
    });
    if (res.ok) return { ok: true, reason: null };
    const text = await res.text().catch(() => "");
    if (isUnavailableError(res.status, text)) return { ok: false, reason: text.slice(0, 300) };
    return { ok: null, reason: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: null, reason: err && err.message ? err.message : "probe failed" };
  } finally {
    clearTimeout(timer);
  }
}

async function check(model, env = process.env) {
  if (!model) return null;
  const cached = verdictOf(model);
  if (cached) return cached;
  if (inflight.has(model)) return inflight.get(model);
  const pending = probeOnce(model, env)
    .then((r) => {
      const v = { ...r, checkedAt: Date.now() };
      verdicts.set(model, v);
      return v;
    })
    .finally(() => inflight.delete(model));
  inflight.set(model, pending);
  return pending;
}

async function checkAll(models, env = process.env) {
  await Promise.all([...new Set(models.filter(Boolean))].map((m) => check(m, env)));
}

async function pickFallback(exclude, env = process.env) {
  const candidates = [configuredFallback(env), tierModel("haiku", env), mainModel(env)];
  for (const tier of TIER_ORDER) candidates.push(tierModel(tier, env));
  for (const model of [...new Set(candidates.filter(Boolean))]) {
    if (model === exclude) continue;
    const v = await check(model, env);
    if (!v || v.ok !== false) return model;
  }
  return null;
}

async function prepareSpawn(requestedModel, env = process.env) {
  const requested = clean(requestedModel);
  if (!enabled(env))
    return { model: requested, env: null, substituted: null, effectiveModel: requested };
  const resolved = resolve(requested, env);
  await checkAll([...configuredModels(env), resolved], env);
  const fallback = await pickFallback(null, env);
  const childEnv = {};
  if (fallback) {
    for (const name of MODEL_ENV_VARS) {
      const value = clean(env[name]);
      if (value && isKnownBad(value)) childEnv[name] = fallback;
    }
  }
  let model = requested;
  let substituted = null;
  if (requested && !resolved) {
    const alternative = isKnownBad(mainModel(env)) ? fallback : mainModel(env);
    if (alternative) {
      model = alternative;
      substituted = { from: requested, to: alternative };
    }
  } else if (resolved && isKnownBad(resolved)) {
    const alternative = await pickFallback(resolved, env);
    if (alternative) {
      model = alternative;
      substituted = { from: resolved, to: alternative };
    }
  }
  const effectiveModel = substituted ? substituted.to : resolved;
  return { model, env: childEnv, substituted, effectiveModel };
}

async function catalog(env = process.env) {
  const main = mainModel(env);
  await checkAll(configuredModels(env), env);
  const mainBad = main ? isKnownBad(main) : false;
  const fallback = mainBad ? await pickFallback(main, env) : null;
  const defaultModel = mainBad ? fallback : main;
  const items = [
    {
      id: "",
      label: "Default (recommended)",
      hint: defaultModel
        ? `Uses ${defaultModel}`
        : "Use the default model configured in Claude Code",
      isDefault: true,
    },
  ];
  const seen = new Set([defaultModel]);
  for (const tier of TIER_ORDER) {
    const model = tierModel(tier, env);
    if (!model || seen.has(model) || isKnownBad(model)) continue;
    seen.add(model);
    items.push({ id: tier, label: TIER_LABEL[tier], hint: model });
  }
  return items;
}

function __reset() {
  verdicts.clear();
  inflight.clear();
  fetchImpl = (...args) => fetch(...args);
}

function __setFetch(fn) {
  fetchImpl = fn;
}

module.exports = {
  enabled,
  resolve,
  configuredModels,
  isUnavailableError,
  isKnownBad,
  markUnavailable,
  check,
  pickFallback,
  prepareSpawn,
  catalog,
  __reset,
  __setFetch,
};
