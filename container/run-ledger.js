// Box-owned lifecycle ledger for work that must outlive a phone connection.
//
// The ledger stores small, redacted observations -- never prompts or full agent
// output. Each state change is appended synchronously before the caller can
// launch or advance work, so an accepted run always has a durable identity.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { canonical, signPayload, publicKeyOf, verifyPayload } = require("./audit-chain.js");

const RUN_KINDS = new Set([
  "chat",
  "team_chat",
  "brain",
  "loop",
  "multi_loop",
  "board_task",
  "git_ladder",
  "board_runner",
  "wake_check",
  "mail_cycle",
  "system",
]);
const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "waiting", "gated"]);
const TERMINAL_RUN_STATUSES = new Set(require("./run-statuses.js").TERMINAL_RUN_STATUSES);
const RUN_STATUSES = new Set([...ACTIVE_RUN_STATUSES, ...TERMINAL_RUN_STATUSES]);
const API_STATUSES = new Set(["success", "warning", "error"]);
const TRANSITIONS = {
  queued: new Set(["running", "waiting", "gated", "failed", "cancelled", "interrupted", "skipped"]),
  running: new Set(["running", "waiting", "gated", "completed", "failed", "cancelled", "interrupted"]),
  waiting: new Set(["running", "waiting", "gated", "completed", "failed", "cancelled", "interrupted"]),
  gated: new Set(["queued", "running", "waiting", "gated", "failed", "cancelled", "interrupted", "skipped"]),
};
const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MINIMUM_TERMINAL_RUNS = 1000;
const MAX_SUMMARY = 500;
const MAX_ACTIONS = 20;
const MAX_ARTIFACTS = 20;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function same(valueA, valueB) {
  return JSON.stringify(valueA) === JSON.stringify(valueB);
}

function cleanId(value) {
  const id = String(value || "").trim();
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id)) throw new Error("Run id must use 1-128 letters, numbers, dots, colons, underscores, or dashes");
  return id;
}

function cleanKind(value) {
  const kind = String(value || "").trim().toLowerCase();
  if (!RUN_KINDS.has(kind)) throw new Error(`Unknown run kind: ${kind || "(empty)"}`);
  return kind;
}

function cleanStatus(value) {
  const status = String(value || "").trim().toLowerCase();
  if (!RUN_STATUSES.has(status)) throw new Error(`Unknown run status: ${status || "(empty)"}`);
  return status;
}

function cleanEngines(values) {
  if (values == null) return [];
  if (!Array.isArray(values)) throw new Error("Run engines must be an array");
  return [...new Set(values.map((value) => String(value || "").trim().toLowerCase()).filter(Boolean))].sort();
}

function cleanResidencyOwnership(input = {}) {
  const inhabitantSupplied = input.inhabitantId !== undefined && input.inhabitantId !== null && input.inhabitantId !== "";
  const residencySupplied = input.residencyId !== undefined && input.residencyId !== null && input.residencyId !== "";
  if (inhabitantSupplied !== residencySupplied) {
    throw new Error("Run residency ownership requires both inhabitantId and residencyId");
  }
  if (!inhabitantSupplied) return { inhabitantId: null, residencyId: null };
  return { inhabitantId: cleanId(input.inhabitantId), residencyId: cleanId(input.residencyId) };
}

function clippedRedacted(value, redact, max = MAX_SUMMARY) {
  if (value == null) return "";
  return String(redact(String(value))).slice(0, max);
}

function cleanActions(values, redact) {
  if (values == null) return [];
  if (!Array.isArray(values)) throw new Error("Run next_actions must be an array");
  return values.slice(0, MAX_ACTIONS).map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Each run next action must be an object");
    const id = String(value.id || "").trim();
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id)) throw new Error("Each run next action needs a stable id");
    const label = clippedRedacted(value.label, redact, 120).trim();
    if (!label) throw new Error("Each run next action needs a label");
    return { id, label };
  });
}

function cleanArtifacts(values, redact) {
  if (values == null) return [];
  if (!Array.isArray(values)) throw new Error("Run artifacts must be an array");
  return values.slice(0, MAX_ARTIFACTS).map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Each run artifact must be an object");
    const type = String(value.type || "").trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(type)) throw new Error("Each run artifact needs a stable type");
    const artifact = { type };
    if (value.id != null) artifact.id = clippedRedacted(value.id, redact, 300);
    if (value.label != null) artifact.label = clippedRedacted(value.label, redact, 300);
    if (value.ref != null) artifact.ref = clippedRedacted(value.ref, redact, 1000);
    return artifact;
  });
}

function runResponse({ status = "success", summary = "", next_actions = [], artifacts = [], run } = {}) {
  if (!API_STATUSES.has(status)) throw new Error(`Unknown API response status: ${status}`);
  const response = { status, summary: String(summary), next_actions: clone(next_actions), artifacts: clone(artifacts) };
  if (run !== undefined) response.run = clone(run);
  return response;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

// Over the record as it reads back from disk, so the same run hashes the same
// before and after a restart.
function recordDigest(run) {
  return sha256(canonical(JSON.parse(JSON.stringify(run))));
}

function sealIntent(run) {
  return { kind: "resident-terminal-seal-v1", recordDigest: recordDigest(run) };
}

function createRunLedger({
  dir,
  residencyStore,
  terminalSigningKey,
  now = Date.now,
  redact = (value) => value,
  retentionMs = DEFAULT_RETENTION_MS,
  minimumTerminalRuns = DEFAULT_MINIMUM_TERMINAL_RUNS,
} = {}) {
  if (!dir) throw new Error("Run ledger dir is required");
  if (typeof now !== "function") throw new Error("Run ledger now must be a function");
  if (typeof redact !== "function") throw new Error("Run ledger redact must be a function");
  if (!Number.isFinite(retentionMs) || retentionMs < 0) throw new Error("Run ledger retentionMs must be a non-negative number");
  if (!Number.isInteger(minimumTerminalRuns) || minimumTerminalRuns < 0) throw new Error("Run ledger minimumTerminalRuns must be a non-negative integer");

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "runs.jsonl");
  let events = [];
  let runs = new Map();
  let nextSeq = 1;
  let needsLeadingNewline = false;
  // Finished records this process wrote itself whose seal did not land. Only
  // these may be sealed again: a record read back from disk never is.
  const unsealed = new Set();

  // Terminal seals. A finished resident run's whole record is fingerprinted into
  // the residency store's protected history, whose event chain and external
  // signed head make a later rewrite visible.
  const canSeal = typeof residencyStore?.sealRun === "function";

  function sealTerminal(run) {
    if (!run.residencyId || !canSeal) return;
    unsealed.add(run.id);
    try {
      residencyStore.sealRun(run.residencyId, run.id, recordDigest(run));
    } catch (error) {
      throw Object.assign(new Error(`RUN_SEAL_FAILED: ${run.id}: ${error.message}`), { code: "RUN_SEAL_FAILED" });
    }
    unsealed.delete(run.id);
  }

  function nowValue() {
    const value = now();
    const ms = value instanceof Date ? value.getTime() : Number(value);
    if (!Number.isFinite(ms)) throw new Error("Run ledger clock returned an invalid time");
    return ms;
  }

  function load() {
    const admissions = new Map();
    let raw = "";
    try { raw = fs.readFileSync(file, "utf8"); }
    catch (error) {
      if (error && error.code === "ENOENT") return;
      throw error;
    }
    needsLeadingNewline = raw.length > 0 && !raw.endsWith("\n");
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (!event || !Number.isSafeInteger(event.seq) || event.seq < 1 || !event.run || typeof event.run.id !== "string") continue;
      const run = {
        ...event.run,
        inhabitantId: event.run.inhabitantId || null,
        residencyId: event.run.residencyId || null,
      };
      // The file append may survive a rolled-back database transaction.
      // Keep that line on disk, but never dispatch it or revive it on retry.
      if (run.residencyId && event.type === "accepted" && (event.admissionAttempt || residencyStore)) {
        if (!residencyStore) throw new Error("RESIDENCY_STORE_REQUIRED");
        if (!admissions.has(run.residencyId)) {
          admissions.set(run.residencyId, residencyStore.admittedRuns(run.residencyId));
        }
        const admitted = admissions.get(run.residencyId);
        if (!admitted.has(run.id) || admitted.get(run.id) !== event.admissionAttempt) {
          nextSeq = Math.max(nextSeq, event.seq + 1);
          continue;
        }
      }
      if (run.residencyId && event.type !== "accepted") {
        const prior = runs.get(run.id);
        if (prior?.residencyId !== run.residencyId || prior.inhabitantId !== run.inhabitantId) {
          throw new Error("RESIDENT_ADMISSION_MISSING");
        }
      }
      event.run = run;
      events.push(event);
      runs.set(run.id, run);
      nextSeq = Math.max(nextSeq, event.seq + 1);
    }
    events.sort((a, b) => a.seq - b.seq);
  }

  function writeEvent(type, run, admissionAttempt) {
    const event = {
      version: 1,
      seq: nextSeq,
      runId: run.id,
      type,
      at: run.updatedAt,
      status: run.status,
      kind: run.kind,
      engine: run.engines.length === 1 ? run.engines[0] : null,
      engines: run.engines,
      summary: run.summary,
      next_actions: run.next_actions,
      artifacts: run.artifacts,
      run,
    };
    if (admissionAttempt) event.admissionAttempt = admissionAttempt;
    if (terminalSigningKey && run.residencyId && TERMINAL_RUN_STATUSES.has(run.status)) {
      event.sealSignature = signPayload(terminalSigningKey, sealIntent(run)).signature;
    }
    const prefix = needsLeadingNewline ? "\n" : "";
    try {
      fs.appendFileSync(file, prefix + JSON.stringify(event) + "\n", { mode: 0o600 });
    } catch (error) {
      throw new Error(`Could not persist run ${run.id}: ${error.message}`);
    }
    needsLeadingNewline = false;
    nextSeq++;

    return event;
  }

  function appendEvent(type, run) {
    const event = writeEvent(type, run);
    publish(event);
    return event;
  }

  function publish(event) {
    events.push(event);
    runs.set(event.runId, event.run);
  }

  function create(input = {}) {
    const id = cleanId(input.id || crypto.randomUUID());
    const kind = cleanKind(input.kind);
    const engines = cleanEngines(input.engines);
    const ownership = cleanResidencyOwnership(input);
    const existing = runs.get(id);
    if (existing) {
      if (existing.kind !== kind) throw new Error(`Run ${id} already belongs to kind ${existing.kind}`);
      if (!same(existing.engines, engines)) throw new Error(`Run ${id} already belongs to engines ${existing.engines.join(",") || "(none)"}`);
      if (existing.residencyId !== ownership.residencyId || existing.inhabitantId !== ownership.inhabitantId) {
        throw new Error(`Run ${id} already belongs to residency ${existing.residencyId || "(none)"}`);
      }
      return clone(existing);
    }
    const at = nowValue();
    const run = {
      id,
      kind,
      status: "queued",
      engines,
      inhabitantId: ownership.inhabitantId,
      residencyId: ownership.residencyId,
      summary: clippedRedacted(input.summary, redact),
      createdAt: at,
      startedAt: null,
      updatedAt: at,
      finishedAt: null,
      next_actions: cleanActions(input.next_actions, redact),
      artifacts: cleanArtifacts(input.artifacts, redact),
    };
    if (run.residencyId) {
      if (!residencyStore) throw new Error("RESIDENCY_STORE_REQUIRED");
      let accepted;
      residencyStore.admitRun(run.residencyId, run.inhabitantId, id, (attempt) => {
        accepted = writeEvent("accepted", run, attempt);
      });
      publish(accepted);
    } else {
      appendEvent("accepted", run);
    }
    return clone(run);
  }

  function transition(idValue, change = {}) {
    const id = cleanId(idValue);
    const current = runs.get(id);
    if (!current) throw new Error(`Unknown run: ${id}`);
    if ((Object.hasOwn(change, "inhabitantId") && change.inhabitantId !== current.inhabitantId) ||
        (Object.hasOwn(change, "residencyId") && change.residencyId !== current.residencyId)) {
      throw new Error(`Run ${id} residency ownership is immutable`);
    }
    const status = cleanStatus(change.status);
    if (TERMINAL_RUN_STATUSES.has(current.status)) {
      if (status === current.status) {
        if (unsealed.has(id)) sealTerminal(current);
        return clone(current);
      }
      throw new Error(`Cannot transition terminal run ${id}; it already ended as ${current.status}`);
    }
    const allowed = TRANSITIONS[current.status];
    if (!allowed || !allowed.has(status)) throw new Error(`Cannot transition run ${id} from ${current.status} to ${status}`);

    const at = nowValue();
    const run = {
      ...current,
      status,
      engines: Object.hasOwn(change, "engines") ? cleanEngines(change.engines) : current.engines,
      summary: Object.hasOwn(change, "summary") ? clippedRedacted(change.summary, redact) : current.summary,
      updatedAt: at,
      next_actions: Object.hasOwn(change, "next_actions") ? cleanActions(change.next_actions, redact) : current.next_actions,
      artifacts: Object.hasOwn(change, "artifacts") ? cleanArtifacts(change.artifacts, redact) : current.artifacts,
    };
    if (status === "running" && run.startedAt === null) run.startedAt = at;
    if (TERMINAL_RUN_STATUSES.has(status)) run.finishedAt = at;
    const eventType = status === "running"
      ? (current.startedAt === null ? "started" : "progress")
      : status;
    appendEvent(eventType, run);
    if (TERMINAL_RUN_STATUSES.has(status)) sealTerminal(run);
    return clone(run);
  }

  function start(id, change = {}) {
    return transition(id, { ...change, status: "running" });
  }

  function finish(id, status, change = {}) {
    const clean = cleanStatus(status);
    if (!TERMINAL_RUN_STATUSES.has(clean)) throw new Error(`Run finish requires a terminal status, got ${clean}`);
    return transition(id, { ...change, status: clean });
  }

  function get(idValue) {
    let id;
    try { id = cleanId(idValue); } catch { return null; }
    const run = runs.get(id);
    return run ? clone(run) : null;
  }

  function list({ limit = 100, statuses, kinds } = {}) {
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 100));
    const statusSet = statuses ? new Set(statuses.map(cleanStatus)) : null;
    const kindSet = kinds ? new Set(kinds.map(cleanKind)) : null;
    return [...runs.values()]
      .filter((run) => (!statusSet || statusSet.has(run.status)) && (!kindSet || kindSet.has(run.kind)))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id))
      .slice(0, safeLimit)
      .map(clone);
  }

  // Exit inventory must not inherit list()'s 1,000-row UI cap. This snapshot
  // is complete for every run the retained ledger still holds, scoped to one
  // residency and sorted deterministically. It also says plainly that normal
  // retention may have removed older terminal history; callers must not call
  // this a lifetime-complete record without separate retention evidence.
  function frozenSnapshotForResidency(residencyIdValue) {
    if (!residencyStore) throw new Error("RESIDENCY_STORE_REQUIRED");
    const residencyId = cleanId(residencyIdValue);
    const expected = residencyStore.frozenRunIds(residencyId);
    const snapshot = retainedSnapshotForResidency(residencyId);
    const ids = new Set(snapshot.runs.map(run => run.id));
    if (expected.length !== ids.size || new Set(expected).size !== ids.size || expected.some(id => !ids.has(id))) {
      const differ = [...expected.filter(id => !ids.has(id)), ...[...ids].filter(id => !expected.includes(id))];
      throw new Error("RETENTION_UNPROVEN" + (differ.length ? ": " + differ.slice(0, 5).join(", ") : ""));
    }
    // Recover a missed second write only from a signed terminal append.
    // Older unsigned rows remain unverified. Never replace an existing seal.
    const terminalSeals = { verified: 0, unsealedRunIds: [] };
    const seals = canSeal ? residencyStore.runHistory(residencyId).seals : new Map();
    for (const run of snapshot.runs) {
      let seal = seals.get(run.id);
      if (!seal && canSeal && terminalSigningKey && TERMINAL_RUN_STATUSES.has(run.status)) {
        const signature = eventsForRun(run.id).at(-1)?.sealSignature;
        if (signature && verifyPayload(publicKeyOf(terminalSigningKey), sealIntent(run), signature)) {
          sealTerminal(run);
          seal = residencyStore.runHistory(residencyId).seals.get(run.id);
        }
      }
      if (!seal) terminalSeals.unsealedRunIds.push(run.id);
      else if (seal !== recordDigest(run)) throw new Error(`RUN_RECORD_ALTERED: ${run.id}`);
      else terminalSeals.verified++;
    }
    if (snapshot.runs.some(run => !TERMINAL_RUN_STATUSES.has(run.status))) throw new Error("ACTIVE_RUNS");
    snapshot.coverage.terminalSeals = terminalSeals;
    snapshot.coverage.historicalCoverage = "all-admitted-runs";
    snapshot.coverage.pruningMayHaveRemovedHistory = false;
    return snapshot;
  }

  function retainedSnapshotForResidency(residencyIdValue) {
    const residencyId = cleanId(residencyIdValue);
    const residentRuns = [...runs.values()]
      .filter((run) => run.residencyId === residencyId)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map(clone);
    return {
      version: 1,
      residencyId,
      capturedAt: nowValue(),
      count: residentRuns.length,
      runs: residentRuns,
      digest: crypto.createHash("sha256").update(JSON.stringify(residentRuns), "utf8").digest("hex"),
      coverage: {
        completeForRetainedLedger: true,
        historicalCoverage: "retained-only",
        pruningMayHaveRemovedHistory: true,
        retentionMs,
        minimumTerminalRuns,
      },
    };
  }

  function eventsSince(cursorValue = 0, limitValue = 100) {
    const cursor = Math.max(0, Number.isSafeInteger(Number(cursorValue)) ? Number(cursorValue) : 0);
    const limit = Math.max(1, Math.min(1000, Number(limitValue) || 100));
    const earliestSeq = events.length ? events[0].seq : nextSeq;
    const available = events.filter((event) => event.seq > cursor);
    const selected = available.slice(0, limit);
    return {
      events: selected.map(clone),
      nextCursor: selected.length ? selected[selected.length - 1].seq : cursor,
      hasMore: available.length > selected.length,
      truncated: cursor > 0 && cursor < earliestSeq - 1,
    };
  }

  function recentEvents(limitValue = 30) {
    const limit = Math.max(1, Math.min(1000, Number(limitValue) || 30));
    const selected = events.slice(-limit);
    return {
      events: selected.map(clone),
      nextCursor: events.length ? events[events.length - 1].seq : 0,
      hasMore: events.length > selected.length,
      truncated: false,
    };
  }

  function eventsForRun(idValue) {
    let id;
    try { id = cleanId(idValue); } catch { return []; }
    if (!runs.has(id)) return [];
    return events.filter((event) => event.runId === id).map(clone);
  }

  function activeByEngine() {
    const active = {};
    for (const run of runs.values()) {
      if (!ACTIVE_RUN_STATUSES.has(run.status)) continue;
      for (const engine of run.engines) {
        if (!active[engine]) active[engine] = [];
        active[engine].push(clone(run));
      }
    }
    for (const values of Object.values(active)) {
      values.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
    }
    return active;
  }

  function interruptActive({ reason = "Gateway restarted before completion", statuses } = {}) {
    const selected = statuses == null ? ACTIVE_RUN_STATUSES : new Set(statuses.map(cleanStatus));
    const activeIds = [...runs.values()].filter((run) => ACTIVE_RUN_STATUSES.has(run.status) && selected.has(run.status)).map((run) => run.id);
    return activeIds.map((id) => {
      try { return finish(id, "interrupted", { summary: reason }); }
      catch (error) {
        // The record is written. One refused seal must not disable the ledger at boot.
        if (error.code !== "RUN_SEAL_FAILED") throw error;
        console.error(`[run-ledger] ${error.message}`);
        return get(id);
      }
    });
  }

  function atomicRewrite(lines) {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, lines, { mode: 0o600 });
    try {
      fs.renameSync(tmp, file);
    } catch (error) {
      if (!error || !["EEXIST", "EPERM"].includes(error.code)) {
        try { fs.unlinkSync(tmp); } catch {}
        throw error;
      }
      fs.unlinkSync(file);
      fs.renameSync(tmp, file);
    }
  }

  // Compaction rewrites the WHOLE file. Rewriting it from this instance's in-memory
  // Map silently clobbers any record another writer appended to disk since we
  // loaded -- e.g. a second lane persisting a terminal run of its own. That is the
  // lost-update this fixes: the rewrite is DISK-driven, not memory-driven. Re-read
  // the current file and drop ONLY the runIds actually being pruned; every other
  // line survives, including ones this instance never saw. Normal terminal writes
  // already go through append (appendEvent -> O_APPEND appendFileSync), which is
  // concurrency-safe on its own; this closes the one whole-file rewrite path.
  // (The residual read->rename window is closed by the single gate writer; a true
  // multi-process box would add an OS lock here.)
  function rewriteDroppingRuns(removeIds) {
    let raw = "";
    try { raw = fs.readFileSync(file, "utf8"); }
    catch (error) {
      if (error && error.code === "ENOENT") { atomicRewrite(""); return; }
      throw error;
    }
    const kept = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; } // drop only corruption
      const rid = event && (event.runId || (event.run && event.run.id));
      if (rid && removeIds.has(rid)) continue; // the ONLY records we intend to remove
      kept.push(JSON.stringify(event));
    }
    atomicRewrite(kept.join("\n") + (kept.length ? "\n" : ""));
  }

  function prune() {
    const ms = nowValue();
    const cutoff = ms - retentionMs;
    const originalRunCount = runs.size;
    const terminal = [...runs.values()]
      .filter((run) => TERMINAL_RUN_STATUSES.has(run.status))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
    const keep = new Set([...runs.values()].filter((run) => ACTIVE_RUN_STATUSES.has(run.status)).map((run) => run.id));
    const ended = new Map();
    terminal.forEach((run, index) => {
      if (run.residencyId) {
        if (!ended.has(run.residencyId)) {
          const state = residencyStore?.residency(run.residencyId)?.admissionState;
          ended.set(run.residencyId, state === "ended");
        }
        if (!ended.get(run.residencyId)) keep.add(run.id);
      }
      if (index < minimumTerminalRuns || Number(run.finishedAt || run.updatedAt) >= cutoff) keep.add(run.id);
    });
    const removedRuns = originalRunCount - keep.size;
    if (removedRuns === 0) return { removedRuns: 0, retainedRuns: runs.size };

    // The compaction itself remains visible. Persist this before rewriting: if
    // the atomic rewrite fails, no old evidence disappeared; if it succeeds,
    // the retained history still explains exactly what was removed.
    const pruneId = `prune:${ms}:${crypto.randomBytes(4).toString("hex")}`;
    create({
      id: pruneId,
      kind: "system",
      engines: [],
      summary: `Retention compacted ${removedRuns} terminal run${removedRuns === 1 ? "" : "s"}.`,
      artifacts: [{ type: "retention", id: pruneId }],
    });
    start(pruneId);
    finish(pruneId, "completed");
    keep.add(pruneId);
    // Only these runIds are being dropped; the disk-driven rewrite preserves
    // everything else, including records another writer appended concurrently.
    const removeIds = new Set([...runs.keys()].filter((id) => !keep.has(id)));
    events = events.filter((event) => keep.has(event.runId));
    runs = new Map([...runs.entries()].filter(([id]) => keep.has(id)));
    rewriteDroppingRuns(removeIds);
    needsLeadingNewline = false;
    return { removedRuns, retainedRuns: runs.size };
  }

  load();
  return { create, transition, start, finish, get, list, retainedSnapshotForResidency, frozenSnapshotForResidency, eventsSince, recentEvents, eventsForRun, activeByEngine, interruptActive, prune, file };
}

module.exports = {
  RUN_KINDS,
  RUN_STATUSES,
  ACTIVE_RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  createRunLedger,
  runResponse,
};
