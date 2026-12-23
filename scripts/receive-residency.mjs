// Run only on the custodian side, in a private directory. The operator supplies
// the independently authenticated expected delivery file. Never take it or the
// signing key from the incoming bundle. Only bundle bytes arrive on stdin.
// verify EXPECTED | store DB EXPECTED KEY | lookup DB EXPECTED
// Verify checks historical bundle bytes against an independently trusted reference.
// It neither accepts custody nor establishes that the authority is still current.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import chain from '../container/audit-chain.js';
import bundles from '../container/residency-bundle.js';

function check(condition, reason) {
  if (!condition) throw new Error(reason);
}

function receive(action, file, expected, keyFile) {
  const storing = action === 'store';
  const verifying = action === 'verify';
  check((storing && keyFile) || (action === 'lookup' && !keyFile) ||
    (verifying && !file && expected && !keyFile), 'invalid custody operation');
  const { authority, binding, meta } = JSON.parse(fs.readFileSync(expected, 'utf8'));
  bundles.validateBinding(binding, bundles.validateAuthority(authority));
  const { exitId, residencyId, bundleDigest, bundleBytesDigest, challenge, planeId } = meta;
  check(exitId === binding.exitId && residencyId === binding.residencyId &&
    planeId === authority.plane.id && meta.custodianKeyId === authority.custodian.keyId &&
    /^[A-Za-z0-9_-]{43}$/.test(challenge) &&
    meta.idempotencyKey === chain.payloadDigest({
      exitId, bundleDigest, bytesDigest: bundleBytesDigest,
      custodyChallenge: challenge, exportChallenge: binding.exportChallenge
    }), 'delivery binding mismatch');
  const slot = chain.payloadDigest({ planeId, residencyId, exitId });
  const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const payload = { schema: 'agenthost.residency-custody.v1', exitId, residencyId,
    bundleDigest, bundleBytesDigest, challenge, planeId, authorityVersion: authority.version };
  function validate(bytes) {
    const bundle = JSON.parse(bytes);
    check(chain.canonical(bundle) === bytes && bundle.digest === bundleDigest &&
      bundles.verifyBundle(bundle, authority, binding).ok, 'invalid custody bundle');
    return Object.values(bundle.manifest.sources).map(source => source.exporter.payload);
  }
  function receiptPayload(sources, issuedAt, failure = '') {
    check(typeof issuedAt === 'string', failure || 'missing custody time');
    const time = Date.parse(issuedAt);
    check(Number.isFinite(time) && new Date(time).toISOString() === issuedAt &&
      time >= Date.parse(authority.issuedAt) && time <= Date.parse(authority.expiresAt) &&
      sources.every(p => Date.parse(p.issuedAt) <= time), failure || 'custody time outside authority');
    const sequence = 1 + Math.max(...sources.map(p => p.sequence));
    check(Number.isSafeInteger(sequence), failure || 'custody sequence overflow');
    return { ...payload, sequence, issuedAt, storedAt: issuedAt };
  }

  let bytes, proofs;
  if (storing || verifying) {
    const input = fs.readFileSync(0);
    check(digest(input) === bundleBytesDigest, 'incoming bytes mismatch');
    bytes = input.toString('utf8');
    check(digest(bytes) === bundleBytesDigest, 'invalid bundle encoding');
    proofs = validate(bytes);
    if (verifying) {
      const counts = Object.fromEntries(proofs.map(proof => [proof.source, proof.count]));
      if (authority.sources.commitments.anchor === bundles.NO_COMMITMENTS_REGISTER) {
        counts.commitments = null;
        return { verified: true, bundleDigest, bundleBytesDigest, counts,
          commitmentsDisclosure: bundles.COMMITMENTS_DISCLOSURE };
      }
      return { verified: true, bundleDigest, bundleBytesDigest, counts };
    }
  }

  check(file && path.isAbsolute(file) && !file.startsWith('file:'), 'persistent database required');
  if (fs.existsSync(file)) {
    const stat = fs.lstatSync(file);
    check(stat.isFile() && stat.nlink === 1, 'unsafe custody database');
  }
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  let db = new DatabaseSync(file, { readOnly: !storing });
  try {
    if (storing) {
      db.exec(`PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS custody (
          slot TEXT PRIMARY KEY, delivery TEXT UNIQUE NOT NULL,
          bundle TEXT NOT NULL, acknowledgement TEXT NOT NULL
        );
        BEGIN IMMEDIATE`);
    }
    const read = db.prepare('SELECT * FROM custody WHERE slot=?');
    if (storing && !read.get(slot)) {
      const receipt = receiptPayload(proofs, new Date(Date.now()).toISOString());
      const key = fs.readFileSync(keyFile, 'utf8');
      check(chain.isSigningKeyPem(key) && chain.publicKeyOf(key) === authority.custodian.publicKey,
        'custodian key mismatch');
      const ack = chain.signedEnvelope(key, receipt);
      db.prepare('INSERT INTO custody VALUES(?,?,?,?)').run(slot, meta.idempotencyKey, bytes, chain.canonical(ack));
    }
    if (storing) {
      db.exec('COMMIT');
      db.close();
      db = new DatabaseSync(file, { readOnly: true });
    }
    const row = db.prepare('SELECT * FROM custody WHERE slot=?').get(slot);
    check(row && row.delivery === meta.idempotencyKey, 'no matching stored delivery');
    check(digest(row.bundle) === bundleBytesDigest, 'stored bytes mismatch');
    const storedProofs = validate(row.bundle);
    const ack = JSON.parse(row.acknowledgement);
    // Reconstruct what this receiver could have issued at the original storage time.
    const receipt = receiptPayload(storedProofs, ack?.payload?.issuedAt, 'stored acknowledgement invalid');
    check(Object.keys(ack).length === 5 &&
      ack.keyId === authority.custodian.keyId && ack.algorithm === 'ed25519' &&
      ack.digest === chain.payloadDigest(ack.payload) &&
      chain.canonical(ack.payload) === chain.canonical(receipt) &&
      chain.verifyPayload(authority.custodian.publicKey, ack.payload, ack.signature),
      'stored acknowledgement invalid');
    return ack;
  } finally {
    if (db.isOpen) db.close();
  }
}

process.umask(0o077);
try {
  const [action, ...args] = process.argv.slice(2);
  if (action === 'verify') {
    check(args.length === 1, 'verify requires one trusted delivery file');
    args.unshift(null);
  }
  console.log(JSON.stringify(receive(action, ...args)));
} catch (err) {
  // Parser errors can quote private content. Never echo input or key material.
  console.error(err instanceof SyntaxError ? 'invalid custody JSON' : (err.code || err.message));
  process.exitCode = 1;
}
