"use strict";

const crypto = require("node:crypto");
const chain = require("./audit-chain.js");

const ENTRY_ID_RE = /^re_[a-f0-9]{32}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const CAPABILITY_RE = /^cap_[A-Za-z0-9_-]{43,128}$/;
const SIGNED_FIELDS = Object.freeze([
  "entryId", "inhabitantId", "name", "engineBinding", "doorType", "enteredAt", "terms",
  "crossingConsents", "modelDeclaration", "inhabitantPublicKey", "inhabitantKeyId", "signatureGround",
]);
const SIGNING_GROUND = Object.freeze({
  statement: "This signature proves that the holder of the listed inhabitant key signed this exact register entry, declared fields, and terms version. It does not prove that signing was freely chosen.",
  signedFields: SIGNED_FIELDS,
});

function boundedString(value, label, max = 256) {
  if (typeof value !== "string" || !value || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(label + " must be a non-empty bounded string without control characters");
  }
  return value;
}

function identifier(value, label) {
  const text = String(value || "");
  if (!ID_RE.test(text)) throw new Error(label + " must be a bounded identifier");
  return text;
}

function edPublicKey(value) {
  let key;
  try { key = crypto.createPublicKey(String(value || "")); } catch { throw new Error("inhabitantPublicKey must be an Ed25519 public key"); }
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") throw new Error("inhabitantPublicKey must be an Ed25519 public key");
  return key.export({ type: "spki", format: "pem" });
}

function entryPayload(input, publicKeyPem) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const entryId = String(source.entryId || "");
  if (!ENTRY_ID_RE.test(entryId)) throw new Error("entryId must match " + ENTRY_ID_RE);
  const name = boundedString(source.name, "name", 160);
  const enteredAtMs = Date.parse(source.enteredAt);
  if (!Number.isFinite(enteredAtMs)) throw new Error("enteredAt must be a valid ISO timestamp");
  const terms = source.terms && typeof source.terms === "object" && !Array.isArray(source.terms) ? source.terms : {};
  const termsVersion = identifier(terms.version, "terms version");
  const termsDigest = String(terms.digest || "");
  if (!DIGEST_RE.test(termsDigest)) throw new Error("terms digest must be a sha256 digest");
  if (!Array.isArray(source.crossingConsents)) throw new Error("crossingConsents must be an array");
  const crossingConsents = [...new Set(source.crossingConsents.map((value) => identifier(value, "crossing consent")))].sort();
  const publicKey = edPublicKey(publicKeyPem || source.inhabitantPublicKey);
  return {
    schema: "agenthost.residency-entry.v1",
    entryId,
    inhabitantId: identifier(source.inhabitantId, "inhabitantId"),
    name,
    engineBinding: identifier(source.engineBinding, "engineBinding"),
    doorType: identifier(source.doorType, "doorType"),
    enteredAt: new Date(enteredAtMs).toISOString(),
    terms: { version: termsVersion, digest: termsDigest },
    crossingConsents,
    modelDeclaration: boundedString(source.modelDeclaration, "modelDeclaration", 512),
    inhabitantPublicKey: publicKey,
    inhabitantKeyId: chain.keyIdOf(publicKey),
    signatureGround: { statement: SIGNING_GROUND.statement, signedFields: [...SIGNED_FIELDS] },
  };
}

function signEntry(input, privateKeyPem) {
  let key;
  try { key = crypto.createPrivateKey(String(privateKeyPem || "")); } catch { throw new Error("inhabitant key must be an Ed25519 private key"); }
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") throw new Error("inhabitant key must be an Ed25519 private key");
  const publicKey = crypto.createPublicKey(key).export({ type: "spki", format: "pem" });
  const payload = entryPayload(input, publicKey);
  return { payload, ...chain.signPayload(key, payload), algorithm: "ed25519" };
}

function verifySignedEntry(value) {
  try {
    if (!value || value.algorithm !== "ed25519" || typeof value.signature !== "string") return { ok: false, cause: "entry signature is missing" };
    const payload = entryPayload(value.payload, value.payload && value.payload.inhabitantPublicKey);
    if (chain.canonical(payload) !== chain.canonical(value.payload)) return { ok: false, cause: "entry payload is not canonical" };
    if (value.digest !== chain.payloadDigest(payload)) return { ok: false, cause: "entry digest does not match" };
    if (!chain.verifyPayload(payload.inhabitantPublicKey, payload, value.signature)) return { ok: false, cause: "entry signature is invalid" };
    return { ok: true, payload };
  } catch (error) { return { ok: false, cause: String(error.message || error) }; }
}

function custodyPayload(input) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  if (!ENTRY_ID_RE.test(String(source.entryId || ""))) throw new Error("custody entryId is invalid");
  if (!DIGEST_RE.test(String(source.hostEnvelopeCommitment || ""))) throw new Error("host envelope commitment is invalid");
  if (!/^[a-f0-9]{16}$/.test(String(source.hostKeyId || ""))) throw new Error("hostKeyId is invalid");
  const time = Date.parse(source.acknowledgedAt);
  if (!Number.isFinite(time)) throw new Error("acknowledgedAt must be a valid ISO timestamp");
  return { schema: "agenthost.residency-custody.v1", entryId: source.entryId,
    hostEnvelopeCommitment: source.hostEnvelopeCommitment, hostKeyId: source.hostKeyId,
    acknowledgedAt: new Date(time).toISOString() };
}

function signCustodyAcknowledgement(input, privateKeyPem) {
  const key = crypto.createPrivateKey(String(privateKeyPem || ""));
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") throw new Error("inhabitant key must be an Ed25519 private key");
  const payload = custodyPayload(input);
  return { payload, ...chain.signPayload(key, payload), algorithm: "ed25519" };
}

function envelopeCommitment(envelope) { return crypto.createHash("sha256").update(chain.canonical(envelope), "utf8").digest("hex"); }

function verifyCustodyAcknowledgement(ack, signedEntry, expectedEnvelope) {
  const verified = verifySignedEntry(signedEntry);
  if (!verified.ok) return { ok: false, cause: "signed entry is invalid" };
  try {
    const payload = custodyPayload(ack && ack.payload);
    if (!ack || ack.algorithm !== "ed25519" || ack.digest !== chain.payloadDigest(payload) ||
        payload.entryId !== verified.payload.entryId ||
        payload.hostEnvelopeCommitment !== envelopeCommitment(expectedEnvelope) || payload.hostKeyId !== expectedEnvelope.keyId ||
        chain.canonical(payload) !== chain.canonical(ack.payload) ||
        !chain.verifyPayload(verified.payload.inhabitantPublicKey, payload, ack.signature)) {
      return { ok: false, cause: "custody acknowledgement is invalid" };
    }
    return { ok: true, payload };
  } catch (error) { return { ok: false, cause: String(error.message || error) }; }
}

function capabilityHash(value) {
  const raw = String(value || "");
  if (!CAPABILITY_RE.test(raw)) throw new Error("read capability is invalid");
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function rotationIntentPayload(input) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  if (!ENTRY_ID_RE.test(String(source.entryId || ""))) throw new Error("rotation entryId is invalid");
  if (!DIGEST_RE.test(String(source.currentCapabilityHash || "")) || !DIGEST_RE.test(String(source.newCapabilityHash || ""))) {
    throw new Error("rotation capability commitments are invalid");
  }
  if (!DIGEST_RE.test(String(source.hostEnvelopeDigest || "")) || !/^[a-f0-9]{16}$/.test(String(source.hostKeyId || ""))) {
    throw new Error("rotation host commitment is invalid");
  }
  const issued = Date.parse(source.issuedAt); const expires = Date.parse(source.expiresAt);
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= issued || expires - issued > 30 * 24 * 60 * 60 * 1000) {
    throw new Error("rotation lifetime is invalid");
  }
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(String(source.nonce || ""))) throw new Error("rotation nonce is invalid");
  return { schema: "agenthost.residency-capability-rotation.v1", entryId: source.entryId,
    currentCapabilityHash: source.currentCapabilityHash, newCapabilityHash: source.newCapabilityHash,
    hostEnvelopeDigest: source.hostEnvelopeDigest, hostKeyId: source.hostKeyId,
    issuedAt: new Date(issued).toISOString(), expiresAt: new Date(expires).toISOString(), nonce: source.nonce };
}

function signRotationIntent(input, privateKeyPem) {
  const key = crypto.createPrivateKey(String(privateKeyPem || ""));
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") throw new Error("inhabitant key must be an Ed25519 private key");
  const payload = rotationIntentPayload(input);
  return { payload, ...chain.signPayload(key, payload), algorithm: "ed25519" };
}

function verifyRotationIntent(intent, signedEntry, expected = {}, options = {}) {
  const verified = verifySignedEntry(signedEntry);
  if (!verified.ok) return { ok: false, cause: "signed entry is invalid" };
  try {
    const payload = rotationIntentPayload(intent && intent.payload);
    if (!intent || intent.algorithm !== "ed25519" || intent.digest !== chain.payloadDigest(payload) ||
        chain.canonical(payload) !== chain.canonical(intent.payload) ||
        !chain.verifyPayload(verified.payload.inhabitantPublicKey, payload, intent.signature)) return { ok: false, cause: "rotation intent signature is invalid" };
    const now = typeof options.now === "function" ? options.now() : options.now === undefined ? Date.now() : Number(options.now);
    if (!options.allowExpired && (!Number.isFinite(now) || Date.parse(payload.expiresAt) <= now)) {
      return { ok: false, cause: "rotation intent is expired" };
    }
    for (const key of ["entryId", "currentCapabilityHash", "newCapabilityHash", "hostEnvelopeDigest", "hostKeyId"]) {
      if (expected[key] !== undefined && payload[key] !== expected[key]) return { ok: false, cause: "rotation intent " + key + " does not match" };
    }
    return { ok: true, payload };
  } catch (error) { return { ok: false, cause: String(error.message || error) }; }
}

module.exports = { ENTRY_ID_RE, SIGNING_GROUND, entryPayload, signEntry, verifySignedEntry,
  custodyPayload, signCustodyAcknowledgement, verifyCustodyAcknowledgement, envelopeCommitment, capabilityHash,
  rotationIntentPayload, signRotationIntent, verifyRotationIntent };
