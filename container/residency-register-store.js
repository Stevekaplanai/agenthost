"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const contract = require("./residency-entry.js");
const chain = require("./audit-chain.js");
const checkpointContract = require("./maintenance-residency-checkpoint-store.js");

const DIGEST_RE = /^[a-f0-9]{64}$/;
const INIT_WAIT = new Int32Array(new SharedArrayBuffer(4));
const FILE_MUTATIONS = new Map();
let DatabaseSync;

function databaseConstructor() {
  if (DatabaseSync) return DatabaseSync;
  try { ({ DatabaseSync } = require("node:sqlite")); }
  catch (error) {
    const unavailable = new Error("the residency register runs inside AgentHost's Node.js 22 container; node:sqlite is unavailable in this local Node.js runtime");
    unavailable.code = "RESIDENCY_RUNTIME_UNSUPPORTED";
    unavailable.cause = error;
    throw unavailable;
  }
  return DatabaseSync;
}

function typed(message, code) { const error = new Error(message); error.code = code; return error; }
function integrity(message) { return typed(message, "RESIDENCY_INTEGRITY"); }
function conflict(message) { return typed(message, "RESIDENCY_CONFLICT"); }
function parseStored(raw, label) { try { return JSON.parse(raw); } catch { throw integrity("stored residency " + label + " is not valid JSON"); } }

function openStore(file, options = {}) {
  const target = String(file || "");
  if (!target) throw new Error("residency register file is required");
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const parentStat = fs.lstatSync(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw new Error("residency register parent must be a real directory");
  try { fs.chmodSync(parent, 0o700); } catch (error) { if (process.platform !== "win32") throw error; }
  if (fs.existsSync(target)) {
    const targetStat = fs.lstatSync(target);
    if (!targetStat.isFile() || targetStat.isSymbolicLink() || targetStat.nlink !== 1) throw new Error("residency register must be a single-link regular file");
  }
  const db = new (databaseConstructor())(target);
  try { fs.chmodSync(target, 0o600); } catch (error) { if (process.platform !== "win32") { try { db.close(); } catch {} throw error; } }
  const hostPublicKey = String(options.hostPublicKey || "");
  const checkpoint = options.checkpointAuthority;
  const now = typeof options.now === "function" ? options.now : Date.now;
  if (!hostPublicKey) throw new Error("residency register requires the pinned host public key");
  if (!checkpoint || !["reconcile", "verify", "prepare", "finalize", "cancel"].every((name) => typeof checkpoint[name] === "function")) throw new Error("residency register requires the protected checkpoint authority");
  let opened = false;
  try {
    const timeout = Number.isSafeInteger(options.busyTimeoutMs) ? options.busyTimeoutMs : 5_000;
    const initialize = () => { db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.min(timeout, 60_000))}`);
    db.exec("PRAGMA journal_mode = WAL"); db.exec("PRAGMA synchronous = FULL"); db.exec(`CREATE TABLE IF NOT EXISTS residency_entries (
      entry_id TEXT PRIMARY KEY, inhabitant_id TEXT NOT NULL UNIQUE, entry_digest TEXT NOT NULL,
      signed_entry_json TEXT NOT NULL, host_envelope_json TEXT NOT NULL, host_envelope_digest TEXT NOT NULL,
      read_capability_hash TEXT NOT NULL, initial_read_capability_hash TEXT NOT NULL, read_capability_issued_at TEXT NOT NULL,
      read_capability_expires_at TEXT NOT NULL, read_capability_purpose TEXT NOT NULL,
      read_capability_scope TEXT NOT NULL, read_capability_revoked_at TEXT, created_at TEXT NOT NULL,
      event_count INTEGER NOT NULL DEFAULT 0, event_tail_digest TEXT
    ); CREATE TABLE IF NOT EXISTS residency_entry_events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT NOT NULL, event_type TEXT NOT NULL,
      event_digest TEXT NOT NULL, event_json TEXT NOT NULL, created_at TEXT NOT NULL,
      FOREIGN KEY(entry_id) REFERENCES residency_entries(entry_id)
    )`); };
    let initialized = false;
    for (let attempt = 0; attempt < 100 && !initialized; attempt++) {
      try { initialize(); initialized = true; }
      catch (error) { if (!/locked|busy/i.test(String(error.message || error)) || attempt === 99) throw error; Atomics.wait(INIT_WAIT, 0, 0, 10); }
    }
    const insertEntry = db.prepare(`INSERT OR IGNORE INTO residency_entries
      (entry_id, inhabitant_id, entry_digest, signed_entry_json, host_envelope_json, host_envelope_digest,
       read_capability_hash, initial_read_capability_hash, read_capability_issued_at, read_capability_expires_at, read_capability_purpose,
       read_capability_scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const byId = db.prepare("SELECT * FROM residency_entries WHERE entry_id = ?");
    const byInhabitant = db.prepare("SELECT * FROM residency_entries WHERE inhabitant_id = ?");
    const eventsFor = db.prepare("SELECT * FROM residency_entry_events WHERE entry_id = ? ORDER BY event_id");
    const insertEvent = db.prepare(`INSERT OR IGNORE INTO residency_entry_events
      (entry_id, event_type, event_digest, event_json, created_at) VALUES (?, ?, ?, ?, ?)`);

    function snapshot() { return { entries: db.prepare("SELECT entry_id, event_count, event_tail_digest FROM residency_entries ORDER BY entry_id").all()
      .map((value) => ({ entryId: value.entry_id, eventCount: value.event_count, tailDigest: "sha256:" + value.event_tail_digest })) }; }
    const snapshotDigest = () => checkpointContract.digest(snapshot());
    async function acquireMutation() {
      const prior = FILE_MUTATIONS.get(target) || Promise.resolve();
      let releasePromise;
      const current = new Promise((resolve) => { releasePromise = resolve; });
      FILE_MUTATIONS.set(target, current);
      await prior;
      return () => { releasePromise(); if (FILE_MUTATIONS.get(target) === current) FILE_MUTATIONS.delete(target); };
    }
    async function waitForMutations() { await (FILE_MUTATIONS.get(target) || Promise.resolve()); }
    async function recoverCheckpoint() {
      const release = await acquireMutation();
      let transaction = false;
      try {
        db.exec("BEGIN IMMEDIATE");
        transaction = true;
        const observedDigest = snapshotDigest();
        const result = await checkpoint.verify(observedDigest);
        if (result && result.pending) {
          if (!["observed_previous", "observed_next"].includes(result.action)) throw new Error("checkpoint returned an ambiguous pending state");
          try { await checkpoint.reconcile(result.pending.token, observedDigest); }
          catch (error) {
            const reconciled = await checkpoint.verify(observedDigest);
            if (!reconciled || reconciled.action !== "verified" || reconciled.pending) throw error;
          }
        } else if (!result || result.action !== "verified") throw new Error("checkpoint verification did not report verified state");
        const settled = await checkpoint.verify(observedDigest);
        if (!settled || settled.action !== "verified" || settled.pending) throw new Error("checkpoint did not settle after recovery");
        db.exec("COMMIT");
        transaction = false;
      } catch (error) {
        if (transaction) { try { db.exec("ROLLBACK"); } catch {} }
        throw integrity("protected checkpoint rejected residency register: " + String(error.message || error));
      } finally { release(); }
    }
    async function verifyCheckpoint({ recoverPending = false } = {}) {
      let lastError;
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          const observedDigest = snapshotDigest();
          const result = await checkpoint.verify(observedDigest);
          if (result && result.pending) {
            throw Object.assign(new Error("checkpoint transition is pending"), { checkpointPending: true });
          }
          if (!result || result.action !== "verified") throw new Error("checkpoint verification did not report verified state");
          return;
        } catch (error) {
          lastError = error;
          if (recoverPending && error && error.checkpointPending) {
            await recoverCheckpoint();
            return;
          }
          if (attempt < 7) await new Promise((resolve) => error && error.checkpointPending ? setTimeout(resolve, 10) : setImmediate(resolve));
        }
      }
      throw integrity("protected checkpoint rejected residency register: " + String(lastError && lastError.message || lastError));
    }
    function transition(previous, next) {
      const before = new Map(previous.entries.map((entry) => [entry.entryId, entry]));
      if (next.entries.length === previous.entries.length + 1) return { kind: "add", entry: next.entries.find((entry) => !before.has(entry.entryId)) };
      const changed = next.entries.find((entry) => { const prior = before.get(entry.entryId); return prior && (prior.eventCount !== entry.eventCount || prior.tailDigest !== entry.tailDigest); });
      const prior = before.get(changed.entryId);
      return { kind: "advance", entryId: changed.entryId, previousEventCount: prior.eventCount,
        previousTailDigest: prior.tailDigest, nextEventCount: changed.eventCount, nextTailDigest: changed.tailDigest };
    }
    async function prepare(previous) { const next = snapshot(), token = "cp_" + crypto.randomBytes(16).toString("hex"); try { await checkpoint.prepare({ token, previousDigest: checkpointContract.digest(previous), nextDigest: checkpointContract.digest(next), delta: transition(previous, next) }); return { token, nextDigest: checkpointContract.digest(next) }; } catch (error) { const failure = typed("residency checkpoint prepare failed: " + String(error.message || error), "RESIDENCY_STORAGE"); failure.checkpointToken = token; throw failure; } }
    async function finalize(prepared) {
      try { await checkpoint.finalize(prepared.token, prepared.nextDigest); }
      catch (error) {
        try { await checkpoint.reconcile(prepared.token, snapshotDigest()); return; }
        catch {
          try { await verifyCheckpoint(); return; }
          catch { throw typed("residency checkpoint finalize failed: " + String(error.message || error), "RESIDENCY_STORAGE"); }
        }
      }
    }
    const dispatchSources = new Set(["board", "cron", "loop", "wake", "operator"]);
    function validDispatch(source, workId) {
      return dispatchSources.has(source) && typeof workId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(workId);
    }
    function validDecision(decision, signedEntry, hostEnvelopeDigest, activity,
      action = activity.ceased ? "RESUME" : "CEASE", prior = activity.prior) {
      const { entryId, inhabitantPublicKey, inhabitantKeyId } = signedEntry.payload;
      const payload = { kind: "residency-activity-v1", entryId, entryDigest: signedEntry.digest,
        hostEnvelopeDigest, action, prior };
      return decision?.algorithm === "ed25519" && decision.keyId === inhabitantKeyId &&
        Object.keys(decision).length === 5 && decision.digest === chain.payloadDigest(payload) &&
        chain.canonical(decision.payload) === chain.canonical(payload) &&
        chain.verifyPayload(inhabitantPublicKey, payload, decision.signature);
    }
    function validExit(request, signedEntry, hostEnvelopeDigest, activity) {
      const { entryId, inhabitantPublicKey, inhabitantKeyId } = signedEntry.payload;
      const { exitId, nonce, destinationPublicKey, stop } = request?.payload || {};
      if (typeof exitId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(exitId) ||
          typeof nonce !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(nonce) ||
          typeof destinationPublicKey !== "string" || !destinationPublicKey.startsWith("-----BEGIN PUBLIC KEY-----")) return false;
      try {
        const key = crypto.createPublicKey(destinationPublicKey);
        if (key.asymmetricKeyType !== "ed25519" ||
            key.export({ type: "spki", format: "pem" }) !== destinationPublicKey) return false;
        if (!validDecision(stop, signedEntry, hostEnvelopeDigest, activity, "CEASE",
            activity.ceased ? stop?.payload?.prior : activity.prior) ||
            (activity.ceased && stop.digest !== activity.prior)) return false;
        const payload = { kind: "residency-exit-v1", entryId, entryDigest: signedEntry.digest,
          hostEnvelopeDigest, exitId, nonce, destinationPublicKey, stop };
        return request.algorithm === "ed25519" && request.keyId === inhabitantKeyId &&
          Object.keys(request).length === 5 && request.digest === chain.payloadDigest(payload) &&
          chain.canonical(request.payload) === chain.canonical(payload) &&
          chain.verifyPayload(inhabitantPublicKey, payload, request.signature);
      } catch { return false; }
    }
    function row(value) {
      if (!value) return null;
      const signedEntry = parseStored(value.signed_entry_json, "entry");
      const verifiedEntry = contract.verifySignedEntry(signedEntry);
      if (!verifiedEntry.ok || verifiedEntry.payload.entryId !== value.entry_id || signedEntry.digest !== value.entry_digest || verifiedEntry.payload.inhabitantId !== value.inhabitant_id ||
          verifiedEntry.payload.enteredAt !== value.created_at) throw integrity("stored residency entry failed verification: " + (verifiedEntry.cause || "column mismatch"));
      const hostEnvelope = parseStored(value.host_envelope_json, "host envelope");
      if (hostEnvelope.algorithm !== "ed25519" || hostEnvelope.keyId !== chain.keyIdOf(hostPublicKey) ||
          hostEnvelope.digest !== value.host_envelope_digest || hostEnvelope.digest !== chain.payloadDigest(hostEnvelope.payload) ||
          !chain.verifyPayload(hostPublicKey, hostEnvelope.payload, hostEnvelope.signature) ||
          !hostEnvelope.payload || hostEnvelope.payload.kind !== "residency-entry" ||
          hostEnvelope.payload.readCapabilityHash !== value.initial_read_capability_hash ||
          !Number.isFinite(Date.parse(hostEnvelope.payload.acceptedAt)) ||
          hostEnvelope.payload.acceptedAt !== hostEnvelope.payload.capability.issuedAt ||
          chain.canonical(hostEnvelope.payload.entry) !== chain.canonical(signedEntry)) {
        throw integrity("stored residency host envelope failed verification");
      }
      let previousDigest = null;
      const events = eventsFor.all(value.entry_id).map((event, index) => {
        const parsed = parseStored(event.event_json, "event");
        if (event.event_type !== parsed.type || event.created_at !== parsed.createdAt || event.event_digest !== chain.payloadDigest(parsed) || parsed.entryId !== value.entry_id ||
            (parsed.prevEventDigest || null) !== previousDigest) throw integrity("stored residency event chain failed verification at event " + (index + 1));
        previousDigest = event.event_digest;
        return parsed;
      });
      if (events.length < 1 || events[0].type !== "prepared" ||
          events.some((event, index) => index > 0 && !["custody_acknowledged", "capability_rotated", "capability_revoked",
            "exit_declared", "activity_changed", "invited", "invitation_acknowledged", "dispatch_refused", "work_bound"].includes(event.type))) {
        throw integrity("stored residency lifecycle is invalid");
      }
      if (events.length !== value.event_count || previousDigest !== (value.event_tail_digest || null)) {
        throw integrity("stored residency event tail failed verification");
      }
      let capabilityHash = value.initial_read_capability_hash;
      let currentCapability = hostEnvelope.payload.capability;
      const rotationNonces = new Set();
      for (const lifecycleEvent of events.filter((item) => item.type === "capability_rotated")) {
        const envelope = lifecycleEvent.capabilityEnvelope || {};
        const payload = envelope.payload || {};
        if (envelope.algorithm !== "ed25519" || envelope.keyId !== chain.keyIdOf(hostPublicKey) ||
            envelope.digest !== chain.payloadDigest(payload) || !chain.verifyPayload(hostPublicKey, payload, envelope.signature) ||
            payload.kind !== "residency-read-capability" || payload.entryId !== value.entry_id ||
            payload.priorCapabilityHash !== capabilityHash ||
            !contract.verifyRotationIntent(payload.rotationIntent, signedEntry, { entryId: value.entry_id,
              currentCapabilityHash: capabilityHash, newCapabilityHash: payload.readCapabilityHash,
              hostEnvelopeDigest: value.host_envelope_digest, hostKeyId: hostEnvelope.keyId }, { allowExpired: true }).ok ||
            payload.capability.issuedAt !== payload.rotationIntent.payload.issuedAt ||
            payload.capability.expiresAt !== payload.rotationIntent.payload.expiresAt ||
            rotationNonces.has(payload.rotationIntent.payload.nonce)) throw integrity("stored residency capability rotation failed verification");
        rotationNonces.add(payload.rotationIntent.payload.nonce);
        capabilityHash = payload.readCapabilityHash;
        currentCapability = payload.capability;
      }
      if (capabilityHash !== value.read_capability_hash) throw integrity("stored residency capability head failed verification");
      if (currentCapability.issuedAt !== value.read_capability_issued_at ||
          currentCapability.expiresAt !== value.read_capability_expires_at ||
          currentCapability.purpose !== value.read_capability_purpose || currentCapability.scope !== value.read_capability_scope) {
        throw integrity("stored residency capability columns failed verification");
      }
      const revokedEvent = events.find((item) => item.type === "capability_revoked");
      if ((value.read_capability_revoked_at || null) !== (revokedEvent ? revokedEvent.revokedAt : null) ||
          (revokedEvent && revokedEvent.capabilityHash !== value.read_capability_hash)) {
        throw integrity("stored residency capability revocation failed verification");
      }
      const custody = events.find((event) => event.type === "custody_acknowledged");
      if (custody && !contract.verifyCustodyAcknowledgement(custody.acknowledgement, signedEntry, hostEnvelope).ok) {
        throw integrity("stored residency custody acknowledgement failed verification");
      }
      // Refusals and invitations must never invalidate a resident's pending reply.
      let activity = { ceased: false, prior: null, invited: false };
      let departure;
      for (const item of events) {
        if (item.type === "exit_declared") {
          if (departure || !validExit(item.request, signedEntry, hostEnvelope.digest, activity)) {
            throw integrity("invalid resident exit declaration");
          }
          departure = item.request;
          if (!activity.ceased) activity = { ceased: true, prior: departure.payload.stop.digest, invited: false };
        } else if (item.type === "activity_changed") {
          if (departure) throw integrity("activity change after exit declaration");
          if (!validDecision(item.decision, signedEntry, hostEnvelope.digest, activity)) throw integrity("invalid resident activity");
          activity = { ceased: !activity.ceased, prior: item.decision.digest, invited: false };
        } else if (item.type === "work_bound") {
          if (!validDispatch(item.source, item.workId)) throw integrity("invalid resident work binding");
        } else if (item.type === "invited") {
          if (!activity.ceased || activity.invited) throw integrity("invalid resident invitation");
          activity.invited = true;
          activity.invitationDigest = chain.payloadDigest(item);
        } else if (item.type === "invitation_acknowledged") {
          if (!activity.invited || activity.acknowledged ||
              !validDecision(item.decision, signedEntry, hostEnvelope.digest, activity, "ACK_INVITATION", activity.invitationDigest)) {
            throw integrity("invalid resident invitation acknowledgement");
          }
          activity.acknowledged = true;
        } else if (item.type === "dispatch_refused" && (!activity.ceased || !validDispatch(item.source, item.workId))) {
          throw integrity("invalid resident dispatch refusal");
        }
      }
      const types = new Set(events.map((event) => event.type));
      return { entryId: value.entry_id, inhabitantId: value.inhabitant_id,
        signedEntry, hostEnvelope, activity,
        hostEnvelopeDigest: value.host_envelope_digest, createdAt: value.created_at, events,
        state: types.has("custody_acknowledged") ? "custody_acknowledged" : "prepared",
        standingEstablished: false };
    }

    function event(entryId, type, detail, createdAt) {
      const prior = eventsFor.all(entryId);
      const prevEventDigest = prior.length ? prior[prior.length - 1].event_digest : null;
      const value = { type, entryId, createdAt, prevEventDigest, ...detail };
      const digest = chain.payloadDigest(value);
      insertEvent.run(entryId, type, digest, JSON.stringify(value), createdAt);
      db.prepare("UPDATE residency_entries SET event_count = event_count + 1, event_tail_digest = ? WHERE entry_id = ?").run(digest, entryId);
      return digest;
    }

    function capabilityMatches(entryId, rawCapability, allowExpired) {
      const stored = byId.get(String(entryId || ""));
      if (!stored) return false;
      row(stored);
      if (stored.read_capability_revoked_at || (!allowExpired && Number(now()) > Date.parse(stored.read_capability_expires_at))) return false;
      let actual;
      try { actual = contract.capabilityHash(rawCapability); } catch { return false; }
      return crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(stored.read_capability_hash, "hex"));
    }

    async function reconcileMutation(token) {
      if (!token) return;
      try { await checkpoint.reconcile(token, snapshotDigest()); }
      catch (error) {
        try { await verifyCheckpoint(); }
        catch { throw typed("residency checkpoint reconciliation failed: " + String(error.message || error), "RESIDENCY_STORAGE"); }
      }
    }

    let readyComplete = false;
    let readyInFlight = null;
    function ensureReady() {
      if (readyComplete) return Promise.resolve();
      if (!readyInFlight) {
        readyInFlight = recoverCheckpoint().then(() => {
          for (const value of db.prepare("SELECT * FROM residency_entries ORDER BY entry_id").all()) row(value);
          readyComplete = true;
        }).finally(() => { readyInFlight = null; });
        void readyInFlight.catch(() => {});
      }
      return readyInFlight;
    }

    async function mutate(change) {
      await ensureReady();
      const release = await acquireMutation();
      let prepared = null;
      let transaction = false;
      try {
        await verifyCheckpoint();
        db.exec("BEGIN IMMEDIATE");
        transaction = true;
        const previous = snapshot();
        const result = change();
        if (!result.changed) {
          db.exec("COMMIT");
          transaction = false;
          return result.value;
        }
        prepared = await prepare(previous);
        try {
          db.exec("COMMIT");
          transaction = false;
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch {}
          transaction = false;
          await reconcileMutation(prepared.token);
          throw error;
        }
        await finalize(prepared);
        return result.value;
      } catch (error) {
        if (transaction) { try { db.exec("ROLLBACK"); } catch {} }
        const token = prepared && prepared.token || error && error.checkpointToken;
        if (token) await reconcileMutation(token);
        if (String(error && error.code || "").startsWith("RESIDENCY_")) throw error;
        throw typed("residency register write failed: " + String(error.message || error), "RESIDENCY_STORAGE");
      } finally {
        release();
      }
    }

    const workEvents = db.prepare(`SELECT entry_id FROM residency_entry_events
      WHERE event_type = 'work_bound' AND json_extract(event_json, '$.source') = ?
      AND json_extract(event_json, '$.workId') = ? LIMIT 2`);
    const otherEntries = db.prepare("SELECT * FROM residency_entries WHERE entry_id <> ?");
    function workOwner(source, workId) {
      if (!validDispatch(source, workId)) throw typed("invalid dispatch reference", "RESIDENCY_DOMAIN");
      const owners = workEvents.all(source, workId);
      if (owners.length > 1) throw integrity("ambiguous resident work binding");
      return owners[0]?.entry_id;
    }
    function updateActivity(entryId, change, work) {
      return mutate(() => {
        // Resolve ownership in the same transaction as the refusal receipt.
        if (work) {
          const owner = workOwner(work.source, work.workId);
          if (!owner && work.allowHost) {
            // A missing or corrupted binding must not silently become host work.
            for (const entry of otherEntries.iterate("")) {
              if (row(entry).events.some(item => item.type === "work_bound" &&
                  item.source === work.source && item.workId === work.workId)) throw integrity("work binding index mismatch");
            }
            return { changed: false, value: { allowed: true, hostOwned: true } };
          }
          if (work.requireBinding && !owner) throw conflict("unbound resident work");
          if (owner && entryId && entryId !== owner) throw conflict("work already bound to another resident");
          if (work.requireBinding) entryId = owner;
        }
        const stored = row(byId.get(String(entryId || "")));
        if (!stored) throw typed("residency entry not found", "RESIDENCY_NOT_FOUND");
        if (work?.engine !== undefined && stored.signedEntry.payload.engineBinding !== work.engine) {
          throw conflict("resident " + work.source + " engine mismatch");
        }
        const append = (type, detail) => event(stored.entryId, type, detail, new Date(now()).toISOString());
        return change(stored, append);
      });
    }

    const store = {
      async declareExit(entryId, request) {
        return updateActivity(entryId, (stored, append) => {
          const prior = stored.events.find(item => item.type === "exit_declared");
          if (prior) {
            if (chain.canonical(prior.request) !== chain.canonical(request)) throw conflict("exit already declared");
            return { changed: false, value: chain.payloadDigest(prior) };
          }
          if (!validExit(request, stored.signedEntry, stored.hostEnvelopeDigest, stored.activity)) {
            throw typed("resident exit request rejected", "RESIDENCY_DOMAIN");
          }
          // One checkpointed event contains both signed decisions. Replay derives
          // the stop from it, so a crash cannot separate the declaration and stop.
          const receipt = append("exit_declared", { request });
          return { changed: true, value: receipt };
        });
      },
      async changeActivity(entryId, decision) {
        return updateActivity(entryId, (stored, append) => {
          const { activity, signedEntry, hostEnvelopeDigest } = stored;
          const action = decision?.payload?.action;
          if (action === "RESUME" && stored.events.some(item => item.type === "exit_declared")) {
            throw conflict("exit already declared");
          }
          // Keep one stable inbox item until the resident acknowledges it. Neither act resumes work.
          if (action === "READ_INVITATION" && activity.ceased &&
              validDecision(decision, signedEntry, hostEnvelopeDigest, activity, "READ_INVITATION")) {
            const invitation = activity.invited && !activity.acknowledged ? activity.invitationDigest : null;
            return { changed: false, value: { invitation } };
          }
          if (action === "ACK_INVITATION" && activity.invited &&
              validDecision(decision, signedEntry, hostEnvelopeDigest, activity, "ACK_INVITATION", activity.invitationDigest)) {
            if (!activity.acknowledged) append("invitation_acknowledged", { decision });
            return { changed: !activity.acknowledged, value: { acknowledged: true } };
          }
          if (!validDecision(decision, stored.signedEntry, stored.hostEnvelopeDigest, stored.activity)) {
            throw typed("resident activity rejected", "RESIDENCY_DOMAIN");
          }
          const receipt = append("activity_changed", { decision });
          return { changed: true, value: { ceased: !stored.activity.ceased, receipt } };
        });
      },
      async inviteOnce(entryId, ceaseDigest) {
        return updateActivity(entryId, ({ activity }, append) => {
          if (!activity.ceased || activity.invited || activity.prior !== ceaseDigest) return { changed: false, value: false };
          append("invited", {});
          return { changed: true, value: true };
        });
      },
      async bindWork(entryId, source, workId) {
        return updateActivity(entryId, (stored, append) => {
          const owner = workOwner(source, workId);
          if (owner && owner !== stored.entryId) throw conflict("work already bound to another resident");
          if (!owner) {
            if (stored.events.some(item => item.type === "exit_declared")) throw conflict("exit already declared");
            // A lookup miss cannot establish absence if another entry lost an event.
            // The target entry was already verified inside this write transaction.
            for (const entry of otherEntries.iterate(stored.entryId)) {
              if (row(entry).events.some(item => item.type === "work_bound" &&
                  item.source === source && item.workId === workId)) throw integrity("resident work binding index mismatch");
            }
            append("work_bound", { source, workId });
          }
          return { changed: !owner, value: { entryId: stored.entryId, source, workId } };
        });
      },
      async checkBoundDispatch(source, workId) {
        return store.checkDispatch(null, source, workId);
      },
      async checkBootWake(engine) {
        return store.checkDispatch(null, "wake", "boot:" + engine, { engine, allowHost: true });
      },
      async checkBoardDispatch(taskId, engine, marked) {
        if (!engine) throw conflict("missing board engine");
        return store.checkDispatch(null, "board", taskId, { engine, allowHost: !marked });
      },
      async checkDispatch(entryId, source, workId, options) {
        const requireBinding = entryId === null;
        const { engine, allowHost } = options || {};
        if (options && (!requireBinding || !engine || !(source === "board" ||
            (source === "wake" && workId === "boot:" + engine)))) {
          throw conflict("invalid boot wake or board assignment");
        }
        return updateActivity(entryId, ({ activity, events, entryId: owner }, append) => {
          const identity = requireBinding ? { entryId: owner } : {};
          if (!activity.ceased) return { changed: false, value: { allowed: true, ...identity } };
          // A scheduler retry is the same refusal until the resident resumes.
          for (let i = events.length - 1; i >= 0; i--) {
            const prior = events[i];
            if (prior.type === "activity_changed" || prior.type === "exit_declared") break;
            if (prior.type === "dispatch_refused" && prior.source === source && prior.workId === workId) {
              return { changed: false, value: { allowed: false, receipt: chain.payloadDigest(prior), ...identity } };
            }
          }
          const receipt = append("dispatch_refused", { source, workId });
          return { changed: true, value: { allowed: false, receipt, ...identity } };
        }, { source, workId, requireBinding, engine, allowHost });
      },
      async createPrepared({ signedEntry, hostEnvelope, readCapabilityHash } = {}) {
        await ensureReady();
        await verifyCheckpoint();
        const verified = contract.verifySignedEntry(signedEntry);
        if (!verified.ok) throw new Error("residency entry is invalid: " + verified.cause);
        const capability = hostEnvelope && hostEnvelope.payload && hostEnvelope.payload.capability || {};
        const issuedAtMs = Date.parse(capability.issuedAt);
        const expiresAtMs = Date.parse(capability.expiresAt);
        if (!hostEnvelope || hostEnvelope.algorithm !== "ed25519" || hostEnvelope.keyId !== chain.keyIdOf(hostPublicKey) ||
            !DIGEST_RE.test(String(hostEnvelope.digest || "")) ||
            hostEnvelope.digest !== chain.payloadDigest(hostEnvelope.payload) ||
            !chain.verifyPayload(hostPublicKey, hostEnvelope.payload, hostEnvelope.signature) ||
            !hostEnvelope.payload || hostEnvelope.payload.kind !== "residency-entry" ||
            hostEnvelope.payload.readCapabilityHash !== readCapabilityHash ||
            !Number.isFinite(Date.parse(hostEnvelope.payload.acceptedAt)) ||
            hostEnvelope.payload.acceptedAt !== capability.issuedAt ||
            !Number.isFinite(issuedAtMs) || !Number.isFinite(expiresAtMs) || expiresAtMs <= issuedAtMs ||
            expiresAtMs - issuedAtMs > 30 * 24 * 60 * 60 * 1000 ||
            capability.purpose !== "residency-entry-read" || capability.scope !== verified.payload.entryId ||
            chain.canonical(hostEnvelope.payload.entry) !== chain.canonical(signedEntry)) throw new Error("host envelope is invalid");
        if (!DIGEST_RE.test(String(readCapabilityHash || ""))) throw new Error("readCapabilityHash must be a sha256 digest");
        const entryId = verified.payload.entryId;
        const existingRaw = byId.get(entryId);
        const existing = row(existingRaw);
        if (existing) {
          if (existing.signedEntry.digest !== signedEntry.digest ||
              existing.inhabitantId !== verified.payload.inhabitantId ||
              !crypto.timingSafeEqual(Buffer.from(readCapabilityHash, "hex"), Buffer.from(existingRaw.read_capability_hash, "hex"))) {
            throw conflict("residency entry conflict for " + entryId);
          }
          return { record: existing, created: false };
        }
        if (Date.parse(verified.payload.enteredAt) > now()) {
          throw typed("residency entry time is in the future", "RESIDENCY_DOMAIN");
        }
        const createdAt = verified.payload.enteredAt;
        return mutate(() => {
          const lockedExistingRaw = byId.get(entryId);
          if (lockedExistingRaw) {
            const lockedExisting = row(lockedExistingRaw);
            if (lockedExisting.signedEntry.digest !== signedEntry.digest || lockedExisting.inhabitantId !== verified.payload.inhabitantId ||
                !crypto.timingSafeEqual(Buffer.from(readCapabilityHash, "hex"), Buffer.from(lockedExistingRaw.read_capability_hash, "hex"))) {
              throw conflict("residency entry conflict for " + entryId);
            }
            return { changed: false, value: { record: lockedExisting, created: false } };
          }
          const result = insertEntry.run(entryId, verified.payload.inhabitantId, signedEntry.digest, JSON.stringify(signedEntry),
            JSON.stringify(hostEnvelope), hostEnvelope.digest, readCapabilityHash, readCapabilityHash, capability.issuedAt,
            capability.expiresAt, capability.purpose, capability.scope, createdAt);
          const created = result.changes === 1;
          if (!created && byInhabitant.get(verified.payload.inhabitantId)) {
            throw conflict("residency inhabitant already has a different entry");
          }
          event(entryId, "prepared", { entryDigest: signedEntry.digest, hostEnvelopeDigest: hostEnvelope.digest }, createdAt);
          return { changed: true, value: { record: row(byId.get(entryId)), created: true } };
        });
      },
      async entry(entryId) { await ensureReady(); await waitForMutations(); await verifyCheckpoint({ recoverPending: true }); return row(byId.get(String(entryId || ""))); },
      async authorizeRead(entryId, rawCapability) {
        await ensureReady(); await waitForMutations(); await verifyCheckpoint({ recoverPending: true });
        return capabilityMatches(entryId, rawCapability, false);
      },
      async authorizeRotation(entryId, rawCapability) {
        await ensureReady(); await waitForMutations(); await verifyCheckpoint({ recoverPending: true });
        return capabilityMatches(entryId, rawCapability, true);
      },
      async revokeRead(entryId, revokedAt = new Date().toISOString()) {
        if (!Number.isFinite(Date.parse(revokedAt))) throw new Error("revokedAt must be a valid ISO timestamp");
        const id = String(entryId || "");
        const at = new Date(Date.parse(revokedAt)).toISOString();
        return mutate(() => {
          const current = byId.get(id);
          if (!current) throw typed("residency entry not found: " + entryId, "RESIDENCY_NOT_FOUND");
          if (current.read_capability_revoked_at) return { changed: false, value: row(current) };
          db.prepare("UPDATE residency_entries SET read_capability_revoked_at = ? WHERE entry_id = ?").run(at, id);
          event(id, "capability_revoked", { revokedAt: at, capabilityHash: current.read_capability_hash }, at);
          return { changed: true, value: row(byId.get(id)) };
        });
      },
      async rotateRead(entryId, { currentCapability, newCapabilityHash, capabilityEnvelope } = {}) {
        const id = String(entryId || "");
        await ensureReady();
        await verifyCheckpoint();
        if (!capabilityMatches(id, currentCapability, true)) throw typed("current residency read capability rejected", "RESIDENCY_AUTH");
        const envelope = capabilityEnvelope || {};
        const payload = envelope.payload || {};
        const capability = payload.capability || {};
        const issuedAtMs = Date.parse(capability.issuedAt);
        const expiresAtMs = Date.parse(capability.expiresAt);
        const existing = byId.get(id);
        const checkedIntent = existing && contract.verifyRotationIntent(payload.rotationIntent,
          parseStored(existing.signed_entry_json, "entry"), { entryId: id,
            currentCapabilityHash: existing.read_capability_hash, newCapabilityHash,
            hostEnvelopeDigest: existing.host_envelope_digest, hostKeyId: parseStored(existing.host_envelope_json, "host envelope").keyId }, { now });
        if (!existing || !DIGEST_RE.test(String(newCapabilityHash || "")) || envelope.algorithm !== "ed25519" ||
            envelope.keyId !== chain.keyIdOf(hostPublicKey) || envelope.digest !== chain.payloadDigest(payload) ||
            !chain.verifyPayload(hostPublicKey, payload, envelope.signature) || payload.kind !== "residency-read-capability" ||
            payload.entryId !== id || payload.priorCapabilityHash !== existing.read_capability_hash ||
            payload.readCapabilityHash !== newCapabilityHash || !Number.isFinite(issuedAtMs) || !Number.isFinite(expiresAtMs) ||
            expiresAtMs <= issuedAtMs || expiresAtMs - issuedAtMs > 30 * 24 * 60 * 60 * 1000 ||
            capability.purpose !== "residency-entry-read" || capability.scope !== id ||
            !checkedIntent.ok || capability.issuedAt !== checkedIntent.payload.issuedAt ||
            capability.expiresAt !== checkedIntent.payload.expiresAt) throw integrity("residency capability rotation envelope is invalid");
        if (row(existing).events.some((item) => item.type === "capability_rotated" &&
            item.capabilityEnvelope.payload.rotationIntent.payload.nonce === checkedIntent.payload.nonce)) {
          throw conflict("residency capability rotation nonce was already used");
        }
        return mutate(() => {
          const current = byId.get(id);
          if (!current) throw typed("residency entry not found: " + id, "RESIDENCY_NOT_FOUND");
          if (current.read_capability_revoked_at) throw typed("current residency read capability is revoked", "RESIDENCY_AUTH");
          const lockedRecord = row(current);
          if (current.read_capability_hash !== payload.priorCapabilityHash) throw conflict("residency capability changed during rotation");
          if (lockedRecord.events.some((item) => item.type === "capability_rotated" &&
              item.capabilityEnvelope.payload.rotationIntent.payload.nonce === checkedIntent.payload.nonce)) {
            throw conflict("residency capability rotation nonce was already used");
          }
          const updated = db.prepare(`UPDATE residency_entries SET read_capability_hash = ?, read_capability_issued_at = ?,
            read_capability_expires_at = ?, read_capability_purpose = ?, read_capability_scope = ?
            WHERE entry_id = ? AND read_capability_hash = ? AND read_capability_revoked_at IS NULL`)
            .run(newCapabilityHash, capability.issuedAt, capability.expiresAt, capability.purpose, capability.scope,
              id, payload.priorCapabilityHash);
          if (updated.changes !== 1) throw conflict("residency capability changed during rotation");
          event(id, "capability_rotated", { capabilityEnvelope }, capability.issuedAt);
          return { changed: true, value: row(byId.get(id)) };
        });
      },
      async acknowledgeCustody(entryId, acknowledgement) {
        return mutate(() => {
          const stored = row(byId.get(String(entryId || "")));
          if (!stored) throw typed("residency entry not found: " + entryId, "RESIDENCY_NOT_FOUND");
          const checked = contract.verifyCustodyAcknowledgement(acknowledgement, stored.signedEntry, stored.hostEnvelope);
          if (!checked.ok) throw typed("custody acknowledgement rejected: " + checked.cause, "RESIDENCY_DOMAIN");
          const existingAck = stored.events.find((value) => value.type === "custody_acknowledged");
          if (existingAck) {
            if (existingAck.ackDigest !== acknowledgement.digest) throw conflict("custody acknowledgement conflict");
            return { changed: false, value: { record: stored, changed: false } };
          }
          event(stored.entryId, "custody_acknowledged", { ackDigest: acknowledgement.digest,
            hostEnvelopeDigest: stored.hostEnvelopeDigest, acknowledgement }, checked.payload.acknowledgedAt);
          return { changed: true, value: { record: row(byId.get(String(entryId || ""))), changed: true } };
        });
      },
      close() { db.close(); },
    };
    opened = true;
    return store;
  } finally { if (!opened) { try { db.close(); } catch {} } }
}

module.exports = { openStore };
