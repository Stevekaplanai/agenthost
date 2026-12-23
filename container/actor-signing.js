// Per-actor Ed25519 receipts. The protected engine companion signs; Gate
// verifies against a separately provisioned public-key registry. Key custody
// and process isolation live in actor-runtime-identity and the root launcher.
// These cryptographic helpers alone do not establish runtime isolation.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const KNOWN_ACTORS = Object.freeze(["claude-box", "codex-box", "hermes-box", "gemini-box", "kimi-box", "deepseek-box"]);


// ── R2-1(b): the mesh — engine-side signing with secrets the GATE does not hold ──
// The gate writes every audit line in ONE process, so gate-side HMAC proves only
// "the gate wrote eng=X" — not "X did it". For attribution the gate itself cannot
// forge, the ACTING ENGINE signs its proposal with a secret that lives in the
// ENGINE's own jail (not the gate's store), and the gate verifies + embeds the
// signature. The sig field ("eng_sig") joins CHAIN_FIELDS so it is hash-protected
// and cannot be stripped.
//
// Trust boundary (decided, roster/mesh model):
//   - Engine-side key: generated at engine registration, stored in the ENGINE's
//     own protected dir (engine-secrets/<actor>.key, 0600, owned by the engine
//     uid). The gate NEVER reads it.
//   - Gate-side: holds only the PUBLIC verification keys (verify-keys/<actor>.pub).
//   - The gate can attribute "engine X submitted proposal P (sig valid)" — it
//     cannot manufacture a valid sig for X, because it lacks X's private key.
//   - A forged/unattributed line: verifyChain marks eng UNSIGNED/FORGED.

/** Generate an Ed25519 keypair for an engine actor. Returns {publicKey, secretFile}. */
function mintEngineKey(agenthostDir, actor) {
  if (!/^[a-z0-9-]+$/.test(actor)) throw new Error("actor id must be [a-z0-9-]");
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const dir = path.join(agenthostDir, "engine-secrets");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, actor + ".key");
  if (fs.existsSync(file)) throw new Error("engine key already exists — rotation is operator-gated");
  fs.writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const pubDir = path.join(agenthostDir, "verify-keys");
  fs.mkdirSync(pubDir, { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(pubDir, actor + ".pub"), publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 });
  return { actor, publicKey: publicKey.export({ type: "spki", format: "pem" }), secretFile: file };
}

/** ENGINE-SIDE: sign a proposal with the engine's own secret (the engine calls this). */
function signProposal(agenthostDir, actor, proposal) {
  if (!/^[a-z0-9-]+$/.test(actor)) throw new Error("actor id must be [a-z0-9-]");
  const file = path.join(agenthostDir, "engine-secrets", actor + ".key");
  if (!fs.existsSync(file)) throw new Error("no engine key for " + actor);
  const key = crypto.createPrivateKey(fs.readFileSync(file, "utf8"));
  return crypto.sign(null, Buffer.from(JSON.stringify(receiptCore(proposal))), key).toString("hex");
}

/** GATE-SIDE: verify a proposal signature against the actor's PUBLIC key. The gate holds no private keys. */
function verifyProposal(agenthostDir, actor, proposal, sigHex) {
  if (!/^[a-z0-9-]+$/.test(actor)) return false;
  try {
    const pubFile = path.join(agenthostDir, "verify-keys", actor + ".pub");
    if (!fs.existsSync(pubFile)) return false;
    const key = crypto.createPublicKey(fs.readFileSync(pubFile, "utf8"));
    return crypto.verify(null, Buffer.from(JSON.stringify(receiptCore(proposal))), key, Buffer.from(sigHex, "hex"));
  } catch { return false; }
}

function receiptCore(receipt) {
  // The exact fields covered by the signature — stable, minimal, chain-relevant.
  return { t: receipt.t, event: receipt.event, detail: receipt.detail, eng: receipt.eng, tid: receipt.tid };
}

const ATTESTATION_SCHEMA = "agenthost.actor-attestation.v1";
const PAYLOAD_FIELDS = ["schema", "actor", "role", "taskId", "runId", "generation", "nonce", "issuedAt",
  "inputDigest", "outputDigest", "resultDigest", "profileDigest", "subject", "subjectDigest", "authorDigest", "decision", "exitCode"];
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function canonicalJson(value, ancestors = new Set(), depth = 0) {
  if (depth > 32) throw new Error("actor subject exceeds the JSON depth limit");
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (!value || typeof value !== "object" || ancestors.has(value)) throw new Error("actor subject must contain only finite JSON values");
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) throw new Error("actor subject must be plain JSON");
  if (Object.getOwnPropertySymbols(value).length) throw new Error("actor subject cannot have symbol keys");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.keys(value).length !== value.length) throw new Error("actor subject cannot contain sparse or extended arrays");
      return "[" + Array.from(value, (item) => canonicalJson(item, ancestors, depth + 1)).join(",") + "]";
    }
    return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key], ancestors, depth + 1)).join(",") + "}";
  } finally { ancestors.delete(value); }
}

function canonicalDigest(value, maxBytes = 131072) {
  const encoded = canonicalJson(value);
  if (Buffer.byteLength(encoded) > maxBytes) throw new Error("actor payload exceeds the JSON size limit");
  return crypto.createHash("sha256").update(encoded).digest("hex");
}

// Inputs carry complete review evidence; signed claims and results retain the
// smaller default limit. Leave room for metadata in the 4 MiB socket frame.
function invocationDigest(prompt, git) {
  return canonicalDigest(git == null ? { prompt } : { prompt, git }, 3 * 1024 * 1024);
}

function exactFields(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function validateGitSubject(subject) {
  if (!exactFields(subject, ["kind", "repo", "branch", "baseSha", "headSha", "treeSha"])
      || subject.kind !== "git-change"
      || typeof subject.repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(subject.repo)
      || typeof subject.branch !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,239}$/.test(subject.branch)
      || ["baseSha", "headSha", "treeSha"].some((key) => typeof subject[key] !== "string" || !/^[a-f0-9]{40}$/.test(subject[key]))) {
    throw new Error("Git subject must name the exact repository, branch, base, commit and tree");
  }
  return subject;
}

function validateActorPayload(payload) {
  if (!exactFields(payload, PAYLOAD_FIELDS) || payload.schema !== ATTESTATION_SCHEMA) throw new Error("actor attestation schema is invalid");
  if (!KNOWN_ACTORS.includes(payload.actor)) throw new Error("actor identity is unsupported");
  if (!["author", "reviewer"].includes(payload.role)) throw new Error("actor role is invalid");
  for (const key of ["taskId", "runId", "generation"]) {
    if (typeof payload[key] !== "string" || !ID.test(payload[key])) throw new Error("actor " + key + " is invalid");
  }
  if (typeof payload.nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(payload.nonce)
      || Buffer.from(payload.nonce, "base64url").toString("base64url") !== payload.nonce) throw new Error("actor nonce is invalid");
  if (typeof payload.issuedAt !== "string" || !Number.isFinite(Date.parse(payload.issuedAt))
      || new Date(payload.issuedAt).toISOString() !== payload.issuedAt) throw new Error("actor issue time is invalid");
  for (const key of ["inputDigest", "outputDigest", "resultDigest", "profileDigest", "subjectDigest"]) {
    if (typeof payload[key] !== "string" || !HASH.test(payload[key])) throw new Error("actor " + key + " is invalid");
  }
  if (!payload.subject || typeof payload.subject !== "object" || Array.isArray(payload.subject)
      || canonicalDigest(payload.subject) !== payload.subjectDigest) throw new Error("actor subject digest does not match the signed subject");
  if (payload.subject.kind === "git-change") validateGitSubject(payload.subject);
  if (payload.exitCode !== 0) throw new Error("actor execution did not exit successfully");
  if (payload.role === "author") {
    if (payload.authorDigest !== null || payload.decision !== "proposed") throw new Error("author cannot supply a reviewer decision");
  } else if (typeof payload.authorDigest !== "string" || !HASH.test(payload.authorDigest)
      || !["approved", "rejected"].includes(payload.decision)) throw new Error("reviewer requires an exact author and decision");
  canonicalDigest(payload);
  return payload;
}

function edKey(value, privateKey = false) {
  const key = value instanceof crypto.KeyObject ? value : privateKey ? crypto.createPrivateKey(value) : crypto.createPublicKey(value);
  if (key.asymmetricKeyType !== "ed25519" || key.type !== (privateKey ? "private" : "public")) throw new Error("actor key must be Ed25519 " + (privateKey ? "private" : "public"));
  return key;
}

function actorKeyId(publicKey) {
  return crypto.createHash("sha256").update(edKey(publicKey).export({ type: "spki", format: "der" })).digest("hex").slice(0, 16);
}

function signActorEnvelope(privateKey, payload) {
  validateActorPayload(payload);
  const key = edKey(privateKey, true);
  // Snapshot the exact value being signed so later caller mutation cannot alter it.
  const snapshot = JSON.parse(canonicalJson(payload));
  const digest = canonicalDigest(snapshot);
  return { payload: snapshot, digest, signature: crypto.sign(null, Buffer.from(digest, "utf8"), key).toString("base64url"),
    algorithm: "ed25519", keyId: actorKeyId(crypto.createPublicKey(key)) };
}

function verifyActorEnvelope(envelope, publicKeys, expected = {}) {
  try {
    if (!exactFields(envelope, ["payload", "digest", "signature", "algorithm", "keyId"]) || envelope.algorithm !== "ed25519") throw new Error("actor envelope is missing or invalid");
    const payload = validateActorPayload(envelope.payload);
    if (!publicKeys || !Object.prototype.hasOwnProperty.call(publicKeys, payload.actor)) throw new Error("actor has no pinned public key");
    const key = edKey(publicKeys[payload.actor]);
    if (envelope.keyId !== actorKeyId(key) || envelope.digest !== canonicalDigest(payload)) throw new Error("actor key or payload digest does not match");
    if (typeof envelope.signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(envelope.signature)
        || Buffer.from(envelope.signature, "base64url").toString("base64url") !== envelope.signature
        || !crypto.verify(null, Buffer.from(envelope.digest, "utf8"), key, Buffer.from(envelope.signature, "base64url"))) throw new Error("actor signature is invalid");
    if (!expected || typeof expected !== "object" || Array.isArray(expected)) throw new Error("actor expected context is invalid");
    for (const key of Object.keys(expected)) {
      if (!PAYLOAD_FIELDS.includes(key) || canonicalJson(expected[key]) !== canonicalJson(payload[key])) throw new Error("actor " + key + " does not match the expected run");
    }
    return { ok: true, cause: null, payload: JSON.parse(canonicalJson(payload)), digest: envelope.digest };
  } catch (error) { return { ok: false, cause: String(error.message || error).slice(0, 200) }; }
}

function verifyReviewPair(author, review, publicKeys, subject, context) {
  if (!exactFields(context, ["taskId", "author", "reviewer"]) || typeof context.taskId !== "string"
      || !exactFields(context.author, ["runId", "generation", "nonce"])
      || !exactFields(context.reviewer, ["runId", "generation", "nonce"])) {
    return { ok: false, cause: "author and reviewer require the current task and run identities" };
  }
  let subjectDigest;
  try { subjectDigest = canonicalDigest(subject); }
  catch (error) { return { ok: false, cause: String(error.message).slice(0, 200) }; }
  const proposed = verifyActorEnvelope(author, publicKeys, { role: "author", subjectDigest, taskId: context.taskId, ...context.author });
  if (!proposed.ok) return proposed;
  const reviewed = verifyActorEnvelope(review, publicKeys, { role: "reviewer", subjectDigest: proposed.payload.subjectDigest,
    taskId: proposed.payload.taskId, authorDigest: proposed.digest, decision: "approved", ...context.reviewer });
  if (!reviewed.ok) return reviewed;
  if (proposed.payload.actor === reviewed.payload.actor) return { ok: false, cause: "author cannot approve its own result" };
  if (author.keyId === review.keyId) return { ok: false, cause: "author and reviewer must use distinct signing keys" };
  return { ok: true, cause: null, author: proposed, reviewer: reviewed };
}

function verifyActorClaim(row, publicKeys, { legacyLabelOk = false } = {}) {
  const attestationEvent = ["actor_proposal", "actor_review"].includes(row.event);
  const hasSig = Object.prototype.hasOwnProperty.call(row, "eng_sig");
  const hasLabel = Object.prototype.hasOwnProperty.call(row, "eng");
  // Pre-era history only (the chain verifier decides when): a bare label is a
  // route the old gate recorded, hash-protected, never attribution.
  if (legacyLabelOk && hasLabel && !hasSig && !attestationEvent) {
    return { ok: true, attributed: false, legacyLabel: true, cause: null };
  }
  if (!attestationEvent && !hasLabel && !hasSig) {
    return { ok: true, attributed: false, cause: null };
  }
  if (typeof row.eng !== "string" || !row.eng_sig) return { ok: false, cause: "actor claim has no per-actor signature" };
  const verified = verifyActorEnvelope(row.eng_sig, publicKeys, { actor: row.eng, taskId: row.tid, issuedAt: row.t });
  if (!verified.ok) return verified;
  const expectedEvent = verified.payload.role === "author" ? "actor_proposal" : "actor_review";
  if (row.event !== expectedEvent || row.detail !== verified.payload.decision + ":" + verified.payload.subjectDigest) {
    return { ok: false, cause: "audit event does not match the actor's signed decision" };
  }
  return { ...verified, attributed: true };
}

module.exports = { KNOWN_ACTORS, mintEngineKey, signProposal, verifyProposal, receiptCore,
  ATTESTATION_SCHEMA, canonicalDigest, invocationDigest, validateGitSubject, validateActorPayload, signActorEnvelope, verifyActorEnvelope, verifyReviewPair, verifyActorClaim, actorKeyId };
