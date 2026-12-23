"use strict";

const crypto = require("node:crypto");

const VERSION = 1;
const ENTRY_RE = /^re_[0-9a-f]{32}$/;
const TOKEN_RE = /^cp_[0-9a-f]{32}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const MAX_ENTRIES = 10_000;

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
}

function digest(value) {
  return `sha256:${crypto.createHash("sha256").update(canonical(value)).digest("hex")}`;
}

function exact(value, keys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw failure("INVALID_REQUEST", `${label} must be an object`);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw failure("INVALID_REQUEST", `${label} schema is invalid`);
  }
  return value;
}

function failure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validDigest(value, label) {
  if (typeof value !== "string" || !DIGEST_RE.test(value)) throw failure("INVALID_REQUEST", `${label} is invalid`);
  return value;
}

function validToken(value) {
  if (typeof value !== "string" || !TOKEN_RE.test(value)) throw failure("INVALID_REQUEST", "checkpoint token is invalid");
  return value;
}

function validateEntry(value, label = "checkpoint entry") {
  exact(value, ["entryId", "eventCount", "tailDigest"], label);
  if (typeof value.entryId !== "string" || !ENTRY_RE.test(value.entryId)) throw failure("INVALID_REQUEST", `${label}.entryId is invalid`);
  if (!Number.isSafeInteger(value.eventCount) || value.eventCount < 1) throw failure("INVALID_REQUEST", `${label}.eventCount is invalid`);
  validDigest(value.tailDigest, `${label}.tailDigest`);
  return Object.freeze({ entryId: value.entryId, eventCount: value.eventCount, tailDigest: value.tailDigest });
}

function validateSnapshot(value, label = "checkpoint snapshot") {
  exact(value, ["entries"], label);
  if (!Array.isArray(value.entries) || value.entries.length > MAX_ENTRIES) throw failure("INVALID_REQUEST", `${label}.entries exceeds the limit`);
  const entries = value.entries.map((entry, index) => validateEntry(entry, `${label}.entries[${index}]`));
  for (let index = 1; index < entries.length; index++) {
    if (entries[index - 1].entryId >= entries[index].entryId) throw failure("INVALID_REQUEST", `${label}.entries must be uniquely sorted`);
  }
  return Object.freeze({ entries: Object.freeze(entries) });
}

function emptyState() {
  const finalized = Object.freeze({ entries: Object.freeze([]) });
  return Object.freeze({ version: VERSION, finalized, finalizedDigest: digest(finalized), pending: null });
}

function validatePending(value) {
  if (value === null) return null;
  exact(value, ["token", "previousDigest", "nextDigest", "delta"], "checkpoint pending");
  validToken(value.token);
  validDigest(value.previousDigest, "checkpoint pending.previousDigest");
  validDigest(value.nextDigest, "checkpoint pending.nextDigest");
  return Object.freeze({
    token: value.token,
    previousDigest: value.previousDigest,
    nextDigest: value.nextDigest,
    delta: validateDelta(value.delta),
  });
}

function validateState(value) {
  exact(value, ["version", "finalized", "finalizedDigest", "pending"], "checkpoint state");
  if (value.version !== VERSION) throw failure("STORE_UNAVAILABLE", "checkpoint state version is invalid");
  const finalized = validateSnapshot(value.finalized);
  const finalizedDigest = validDigest(value.finalizedDigest, "checkpoint finalizedDigest");
  if (digest(finalized) !== finalizedDigest) throw failure("STORE_UNAVAILABLE", "checkpoint finalized digest is invalid");
  const pending = validatePending(value.pending);
  if (pending && pending.previousDigest !== finalizedDigest) throw failure("STORE_UNAVAILABLE", "checkpoint pending predecessor is invalid");
  if (pending && digest(applyDelta(finalized, pending.delta)) !== pending.nextDigest) throw failure("STORE_UNAVAILABLE", "checkpoint pending successor is invalid");
  return Object.freeze({ version: VERSION, finalized, finalizedDigest, pending });
}

function validateDelta(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw failure("INVALID_REQUEST", "checkpoint delta must be an object");
  if (value.kind === "add") {
    exact(value, ["kind", "entry"], "checkpoint add delta");
    return Object.freeze({ kind: "add", entry: validateEntry(value.entry) });
  }
  if (value.kind === "advance") {
    exact(value, ["kind", "entryId", "previousEventCount", "previousTailDigest", "nextEventCount", "nextTailDigest"], "checkpoint advance delta");
    if (typeof value.entryId !== "string" || !ENTRY_RE.test(value.entryId)) throw failure("INVALID_REQUEST", "checkpoint advance entryId is invalid");
    if (!Number.isSafeInteger(value.previousEventCount) || value.previousEventCount < 1 || value.nextEventCount !== value.previousEventCount + 1) {
      throw failure("INVALID_REQUEST", "checkpoint advance event counts are invalid");
    }
    validDigest(value.previousTailDigest, "checkpoint advance previousTailDigest");
    validDigest(value.nextTailDigest, "checkpoint advance nextTailDigest");
    if (value.previousTailDigest === value.nextTailDigest) throw failure("INVALID_REQUEST", "checkpoint advance tail must change");
    return Object.freeze({ ...value });
  }
  throw failure("INVALID_REQUEST", "checkpoint delta kind is invalid");
}

function applyDelta(snapshot, rawDelta) {
  const delta = validateDelta(rawDelta);
  const entries = snapshot.entries.map((entry) => ({ ...entry }));
  if (delta.kind === "add") {
    if (entries.length >= MAX_ENTRIES || entries.some((entry) => entry.entryId === delta.entry.entryId)) {
      throw failure("INVALID_TRANSITION", "checkpoint entry addition is not monotonic");
    }
    entries.push({ ...delta.entry });
  } else {
    const index = entries.findIndex((entry) => entry.entryId === delta.entryId);
    if (index < 0 || entries[index].eventCount !== delta.previousEventCount || entries[index].tailDigest !== delta.previousTailDigest) {
      throw failure("INVALID_TRANSITION", "checkpoint entry predecessor does not match");
    }
    entries[index] = { entryId: delta.entryId, eventCount: delta.nextEventCount, tailDigest: delta.nextTailDigest };
  }
  entries.sort((a, b) => Buffer.from(a.entryId).compare(Buffer.from(b.entryId)));
  return validateSnapshot({ entries });
}

function createResidencyCheckpointStore({ adapter } = {}) {
  if (!adapter || typeof adapter.read !== "function" || typeof adapter.write !== "function") {
    throw new Error("residency checkpoint store requires adapter { read, write }");
  }

  function read() {
    const raw = adapter.read();
    if (raw === null) return emptyState();
    let value;
    try { value = JSON.parse(String(raw)); }
    catch { throw failure("STORE_UNAVAILABLE", "checkpoint state is not valid JSON"); }
    return validateState(value);
  }

  function write(state) {
    const checked = validateState(state);
    adapter.write(Buffer.from(canonical(checked), "utf8"));
    return checked;
  }

  function result(operation, state, action, pending = state.pending) {
    return Object.freeze({ operation, action, finalizedDigest: state.finalizedDigest, pending: pending && {
      token: pending.token, previousDigest: pending.previousDigest, nextDigest: pending.nextDigest,
    } });
  }

  function handle(params) {
    exact(params, params.operation === "prepare"
      ? ["operation", "token", "previousDigest", "nextDigest", "delta"]
      : params.operation === "verify"
        ? ["operation", "observedDigest"]
        : params.operation === "reconcile"
          ? ["operation", "token", "observedDigest"]
          : ["operation", "token", "expectedDigest"], "checkpoint request");
    const state = read();
    switch (params.operation) {
      case "verify":
        validDigest(params.observedDigest, "observedDigest");
        if (state.pending !== null) {
          if (params.observedDigest === state.pending.previousDigest) return result("verify", state, "observed_previous");
          if (params.observedDigest === state.pending.nextDigest) return result("verify", state, "observed_next");
          throw failure("INVALID_TRANSITION", "checkpoint pending state does not match durable SQLite");
        }
        if (state.finalizedDigest !== params.observedDigest) throw failure("INVALID_TRANSITION", "checkpoint verification failed");
        return result("verify", state, "verified");
      case "prepare": { // caller-generated token makes a lost reply exactly retryable
        validToken(params.token);
        validDigest(params.previousDigest, "previousDigest");
        validDigest(params.nextDigest, "nextDigest");
        const delta = validateDelta(params.delta);
        if (state.pending) {
          if (state.pending.token === params.token && state.pending.previousDigest === params.previousDigest &&
              state.pending.nextDigest === params.nextDigest && canonical(state.pending.delta) === canonical(delta)) {
            return result("prepare", state, "prepared");
          }
          throw failure("INVALID_TRANSITION", "another checkpoint transition is pending");
        }
        if (state.finalizedDigest !== params.previousDigest) throw failure("INVALID_TRANSITION", "checkpoint predecessor digest is stale");
        const next = applyDelta(state.finalized, delta);
        if (digest(next) !== params.nextDigest) throw failure("INVALID_REQUEST", "checkpoint successor digest is invalid");
        const pending = Object.freeze({ token: params.token, previousDigest: params.previousDigest, nextDigest: params.nextDigest, delta });
        return result("prepare", write({ ...state, pending }), "prepared");
      }
      case "finalize": {
        validToken(params.token); validDigest(params.expectedDigest, "expectedDigest");
        if (!state.pending || state.pending.token !== params.token || state.pending.nextDigest !== params.expectedDigest) throw failure("INVALID_TRANSITION", "checkpoint finalize token or digest does not match");
        const finalized = applyDelta(state.finalized, state.pending.delta);
        return result("finalize", write({ version: VERSION, finalized, finalizedDigest: params.expectedDigest, pending: null }), "finalized");
      }
      case "cancel":
        validToken(params.token); validDigest(params.expectedDigest, "expectedDigest");
        if (!state.pending || state.pending.token !== params.token || state.pending.previousDigest !== params.expectedDigest) throw failure("INVALID_TRANSITION", "checkpoint cancel token or digest does not match");
        return result("cancel", write({ ...state, pending: null }), "cancelled");
      case "reconcile":
        validToken(params.token); validDigest(params.observedDigest, "observedDigest");
        if (!state.pending || state.pending.token !== params.token) throw failure("INVALID_TRANSITION", "checkpoint reconcile token does not match");
        if (params.observedDigest === state.pending.previousDigest) {
          return result("reconcile", write({ ...state, pending: null }), "reconciled_previous", state.pending);
        }
        if (params.observedDigest === state.pending.nextDigest) {
          const finalized = applyDelta(state.finalized, state.pending.delta);
          return result("reconcile", write({ version: VERSION, finalized, finalizedDigest: state.pending.nextDigest, pending: null }), "reconciled_next", state.pending);
        }
        throw failure("INVALID_TRANSITION", "checkpoint observed digest is ambiguous");
      default:
        throw failure("INVALID_REQUEST", "checkpoint operation is invalid");
    }
  }

  // Validate persisted state before the authority declares readiness.
  read();
  return Object.freeze({ handle, read, constants: Object.freeze({ MAX_ENTRIES }) });
}

module.exports = { createResidencyCheckpointStore, canonical, digest, validateState, applyDelta };
