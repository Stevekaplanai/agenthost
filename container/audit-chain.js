// container/audit-chain.js
// Rule 27 Week 3 (Article VIII, ARD-2026-08-27 section 13): the audit log is a
// HASH CHAIN and an export is SIGNED by a key only the gate holds.
//
// Why a chain: audit() was a bare append. A line could be edited or removed
// after the fact and nothing would ever say so, which makes every receipt that
// cites the log unfalsifiable (Rule 20). With the chain, each line carries a
// monotonic `seq`, the sha256 of the previous line (`prev`), and its own hash
// (`h`) over a fixed field order. Editing, dropping, or reordering any line
// breaks the chain at a NAMED position.
//
// Why Ed25519 and not an HMAC on the gate secret: the receipt is what the
// CLIENT sees (Article VIII), and a client cannot verify an HMAC without the
// box's secret. A public key can be published; the private key never leaves
// the gate's auth-state directory.
//
// Pure module, no I/O: the gate owns the file and the key; this owns the math.
"use strict";

const crypto = require("node:crypto");

const GENESIS = "0".repeat(64);
// Fixed field order: the hash is over exactly these, in this order, only when
// present. Any other field on a line is ignored by the chain (and therefore not
// protected) -- keep the audit row shape inside this list.
const CHAIN_FIELDS = ["seq", "prev", "t", "event", "detail", "eng", "eng_sig", "route", "tid", "ip"];

function sha256(s) { return crypto.createHash("sha256").update(String(s)).digest("hex"); }

function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
  }
  return JSON.stringify(value === undefined ? null : value);
}

function hashOf(entry) {
  const ordered = {};
  for (const k of CHAIN_FIELDS) if (entry[k] !== undefined && entry[k] !== null && entry[k] !== "") ordered[k] = entry[k];
  const parts = CHAIN_FIELDS.filter((k) => k in ordered).map((k) => k + "=" + JSON.stringify(ordered[k]));
  return sha256(parts.join("\n"));
}

// The next chained line from a plain audit entry and the chain's current tail.
function chainEntry(entry, tail) {
  const t = tail && Number.isInteger(tail.seq) && /^[a-f0-9]{64}$/.test(String(tail.h || "")) ? tail : { seq: 0, h: GENESIS };
  const out = { seq: t.seq + 1, prev: t.h };
  for (const k of CHAIN_FIELDS) if (k !== "seq" && k !== "prev" && entry[k] !== undefined && entry[k] !== null && entry[k] !== "") out[k] = entry[k];
  out.h = hashOf(out);
  return out;
}

function parseLine(line) {
  try {
    const v = JSON.parse(line);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

function isChained(row) {
  return !!row && Number.isSafeInteger(row.seq) && row.seq > 0 && /^[a-f0-9]{64}$/.test(String(row.prev || "")) && /^[a-f0-9]{64}$/.test(String(row.h || ""));
}

// The tail the NEXT append must chain from, read from the last line of a file.
// A file with no chained line yet (fresh box, or a pre-chain log) starts at
// genesis; the pre-chain lines stay readable and simply precede the chain.
function tailOf(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const row = parseLine(lines[i]);
    if (isChained(row)) return { seq: row.seq, h: row.h };
    if (row) return { seq: 0, h: GENESIS };
  }
  return { seq: 0, h: GENESIS };
}

// Verify a complete chain from genesis, or a segment bound to a predecessor
// supplied by the caller. The first row may never supply its own trust anchor.
// A legacy anchor is { seq, h }: the last row of a history written by the
// pre-attestation gate, pinned by the OPERATOR outside the chain (the gate
// reads it from its own environment, which no agent can edit). Rows at or
// below anchor.seq may carry a bare `eng` route label; every row above it is
// held to the full attribution lock, in every segment and with any clock.
// The anchor row's own hash must match wherever that row is verified, so a
// rewritten prefix cannot borrow the exception. No anchor = strict everywhere.
function parseLegacyAnchor(value) {
  const m = /^(\d+):([a-f0-9]{64})(?::([a-f0-9]{64}))?$/.exec(String(value || "").trim());
  return m ? { seq: Number(m[1]), h: m[2], ...(m[3] ? { prefix: m[3] } : {}) } : null;
}

// Unchained rows precede the chain and no chained hash covers them, so a
// chained anchor cannot vouch for them. The operator pins their digest too
// (sha256 of the non-empty unchained prefix lines, CR stripped, joined by
// newline); without a matching digest an unchained row gets the strict rule.
function unchainedPrefixDigest(lines) {
  const prefix = [];
  for (const line of lines) {
    if (!String(line || "").trim()) continue;
    if (isChained(parseLine(line))) break;
    prefix.push(String(line).replace(/\r$/, ""));
  }
  return crypto.createHash("sha256").update(prefix.join("\n"), "utf8").digest("hex");
}

function verifyChain(lines, { expectPrev, actorPublicKeys, legacyAnchor = parseLegacyAnchor(process.env.AGENTHOST_AUDIT_LEGACY_ANCHOR), anchorExpectedLater = false } = {}) {
  if (expectPrev !== undefined && !/^[a-f0-9]{64}$/.test(String(expectPrev))) {
    return { ok: false, count: 0, chained: 0, brokenAt: 1, cause: "invalid audit predecessor hash", head: null };
  }
  if (expectPrev === undefined || expectPrev === GENESIS) {
    const first = lines.map(parseLine).find(isChained);
    if (first && (first.seq !== 1 || first.prev !== GENESIS)) {
      return { ok: false, count: 0, chained: 0, brokenAt: lines.findIndex((line) => isChained(parseLine(line))) + 1,
        cause: "audit chain does not start at sequence 1 and the audit chain genesis", head: null };
    }
  }
  const linked = verifySegment(lines, { expectPrev: expectPrev === undefined ? GENESIS : expectPrev });
  if (!linked.ok) return linked;
  const { verifyActorClaim } = require("./actor-signing.js");
  const seenActorNonces = new Set();
  const anchor = legacyAnchor && Number.isInteger(legacyAnchor.seq) && /^[a-f0-9]{64}$/.test(String(legacyAnchor.h))
    ? legacyAnchor : null;
  const prefixOk = Boolean(anchor && anchor.prefix && unchainedPrefixDigest(lines) === anchor.prefix);
  let anchorSeen = false;
  let usedLegacy = false;
  for (let index = 0; index < lines.length; index++) {
    const row = parseLine(lines[index]);
    if (!row) continue;
    if (anchor && row.seq === anchor.seq && row.h !== anchor.h) return { ...linked, ok: false, brokenAt: index + 1,
      cause: "line " + (index + 1) + " does not match the operator-pinned legacy audit anchor" };
    if (anchor && row.seq === anchor.seq) anchorSeen = true;
    // Unchained lines exist only in the pre-chain prefix (verifySegment rejects
    // them anywhere else), so they are legacy by position, not by claim.
    const legacyLabelOk = Boolean(anchor && (row.seq === undefined ? prefixOk : (Number.isInteger(row.seq) && row.seq <= anchor.seq)));
    const attribution = verifyActorClaim(row, actorPublicKeys, { legacyLabelOk });
    if (attribution.legacyLabel) usedLegacy = true;
    if (!attribution.ok) return { ...linked, ok: false, brokenAt: index + 1,
      cause: "line " + (index + 1) + " actor attribution rejected: " + attribution.cause };
    if (attribution.attributed) {
      const identity = attribution.payload.actor + ":" + attribution.payload.nonce;
      if (seenActorNonces.has(identity)) return { ...linked, ok: false, brokenAt: index + 1,
        cause: "line " + (index + 1) + " replays an actor attestation already recorded in this history" };
      seenActorNonces.add(identity);
    }
  }
  // The exception is only as good as the pinned row: a history that used it
  // must reach the anchor, here or (for a rotated predecessor) in the segment
  // the caller verifies next. A rewritten short chain never reaches it.
  const legacyPending = usedLegacy && !anchorSeen;
  if (legacyPending && !anchorExpectedLater) return { ...linked, ok: false, brokenAt: lines.length,
    cause: "legacy history does not reach the operator-pinned audit anchor" };
  return { ...linked, legacyPending, legacyAnchorSeen: anchorSeen };
}

// Internal linkage only: this does NOT prove completeness or establish a
// trusted prefix. Rotated-file callers must also verify audit-completeness.
// Legacy (unchained) lines are tolerated only BEFORE
// the first chained line; from there on every line must parse, must hash to
// its own `h`, and must point at the previous `h`. `expectPrev` binds the
// segment's first chained line to the tail of an earlier segment (the rotated
// predecessor file). Returns { ok, count, chained, brokenAt, cause, head }.
function verifySegment(lines, { expectPrev } = {}) {
  let prev = null;
  let chained = 0;
  let head = null;
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const line = lines[i];
    if (!String(line || "").trim()) continue;
    const row = parseLine(line);
    if (!row) return { ok: false, count: n, chained, brokenAt: n, cause: "line " + n + " is not a JSON object", head };
    if (!isChained(row)) {
      if (["seq", "prev", "h"].some((key) => Object.prototype.hasOwnProperty.call(row, key))) {
        return { ok: false, count: n, chained, brokenAt: n, cause: "line " + n + " has a malformed audit chain header", head };
      }
      if (prev === null) continue; // legacy prefix
      return { ok: false, count: n, chained, brokenAt: n, cause: "line " + n + " is not chained but follows chained line " + (n - 1), head };
    }
    const expected = prev === null ? (expectPrev || row.prev) : prev.h;
    if (row.prev !== expected) return { ok: false, count: n, chained, brokenAt: n, cause: "line " + n + " prev does not match the previous hash (a line was edited, removed, or reordered before it)", head };
    if (prev !== null && row.seq !== prev.seq + 1) return { ok: false, count: n, chained, brokenAt: n, cause: "line " + n + " seq " + row.seq + " does not follow " + prev.seq, head };
    if (hashOf(row) !== row.h) return { ok: false, count: n, chained, brokenAt: n, cause: "line " + n + " content does not match its own hash (the line was edited)", head };
    prev = { seq: row.seq, h: row.h };
    chained++;
    head = row.h;
  }
  return { ok: true, count: lines.filter((l) => String(l || "").trim()).length, chained, brokenAt: null, cause: null, head };
}

// ---- signing --------------------------------------------------------------
function generateSigningKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
  };
}

// A saved key is accepted only if it parses as an Ed25519 private key -- a
// semantic check, not a header match (the public exporter refuses key-shaped
// literals in source, and a parse is the stricter test anyway).
function isSigningKeyPem(pem) {
  try { return crypto.createPrivateKey(String(pem || "")).asymmetricKeyType === "ed25519"; } catch { return false; }
}

function publicKeyOf(privateKeyPem) {
  return crypto.createPublicKey(privateKeyPem).export({ type: "spki", format: "pem" });
}

function keyIdOf(publicKeyPem) {
  const der = crypto.createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return crypto.createHash("sha256").update(der).digest("hex").slice(0, 16);
}

// What gets signed is the sha256 of the canonical payload, so a verifier can
// recompute it from the exported JSON regardless of key order or whitespace.
function payloadDigest(payload) { return sha256(canonical(payload)); }

function signPayload(privateKeyPem, payload) {
  const digest = payloadDigest(payload);
  const signature = crypto.sign(null, Buffer.from(digest, "utf8"), privateKeyPem).toString("base64url");
  return { digest, signature };
}

function verifyPayload(publicKeyPem, payload, signature) {
  try {
    const digest = payloadDigest(payload);
    return crypto.verify(null, Buffer.from(digest, "utf8"), publicKeyPem, Buffer.from(String(signature || ""), "base64url"));
  } catch { return false; }
}

// A signed envelope: the payload, its digest, the signature, and enough about
// the key for a client to check it against GET /authority/receipts/pubkey.
function signedEnvelope(privateKeyPem, payload) {
  const publicKeyPem = publicKeyOf(privateKeyPem);
  const { digest, signature } = signPayload(privateKeyPem, payload);
  return { payload, digest, signature, algorithm: "ed25519", keyId: keyIdOf(publicKeyPem) };
}

module.exports = { parseLegacyAnchor, unchainedPrefixDigest,
  GENESIS, CHAIN_FIELDS, canonical, hashOf, chainEntry, tailOf, verifyChain, verifySegment, parseLine, isChained,
  generateSigningKey, isSigningKeyPem, publicKeyOf, keyIdOf, payloadDigest, signPayload, verifyPayload, signedEnvelope,
};
