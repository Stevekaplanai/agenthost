// Synthetic rehearsal only. One fresh, private destination database per transfer.
// The reference comes separately from a verified source store, never from the bundle.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import chain from '../container/audit-chain.js';
import bundles from '../container/residency-bundle.js';

export function completedReference(store, exitId) {
  const state = store.exit(exitId);
  if (state?.status !== 'complete' || state.phase !== 'completed' ||
      !state.custodyAcknowledgement || !state.endingReceipt) throw new Error('completed exit required');
  return {
    authority: state.authority, binding: bundles.bindingFrom(state),
    bundleDigest: state.bundleDigest, bytesDigest: state.bundleBytesDigest,
    endingDigest: chain.payloadDigest(state.endingReceipt)
  };
}

export function openDestination(file, destination, reference) {
  const ref = structuredClone(reference);
  const { authority, binding } = ref;
  bundles.validateBinding(binding, bundles.validateAuthority(authority));
  if (!path.isAbsolute(file) || typeof destination !== 'string' || !destination.trim() ||
      destination === authority.plane.id) throw new Error('separate local destination required');
  const scope = { schema: 'agenthost.rehearsal.resume.v1', destination,
    referenceDigest: chain.payloadDigest(ref), exitId: binding.exitId };
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS transfer (slot INTEGER PRIMARY KEY CHECK(slot=1), intent TEXT NOT NULL, bundle TEXT, signature TEXT)');
  const select = db.prepare('SELECT intent,bundle,signature FROM transfer WHERE slot=1');
  function load() {
    const row = select.get();
    if (row && (row.bundle === null) !== (row.signature === null)) throw new Error('incomplete transfer');
    return row;
  }
  function intent(row) {
    if (!row) throw new Error('request a destination challenge first');
    const { nonce } = JSON.parse(row.intent);
    const expected = { ...scope, nonce };
    if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(nonce) ||
        chain.canonical(expected) !== row.intent) throw new Error('destination or reference mismatch');
    return expected;
  }
  function verify(row, bytes, signature) {
    const consent = intent(row);
    if (typeof signature !== 'string' || !chain.verifyPayload(authority.identityPublicKey, consent, signature))
      throw new Error('invalid resident signature');
    if (typeof bytes !== 'string' || createHash('sha256').update(bytes).digest('hex') !== ref.bytesDigest)
      throw new Error('resume bundle bytes mismatch');
    const bundle = JSON.parse(bytes);
    if (chain.canonical(bundle) !== bytes || bundle.digest !== ref.bundleDigest ||
        !bundles.verifyBundle(bundle, authority, binding).ok) throw new Error('invalid resume bundle');
    const unchecked = authority.sources.commitments.anchor === bundles.NO_COMMITMENTS_REGISTER;
    return { destination, inhabitantId: authority.inhabitantId, identityPublicKey: authority.identityPublicKey,
      commitments: unchecked ? null : bundle.manifest.sources.commitments.items,
      ...(unchecked ? { commitmentsDisclosure: bundles.COMMITMENTS_DISCLOSURE } : {}),
      endingDigest: ref.endingDigest };
  }
  return {
    challenge() {
      const current = load();
      if (current) intent(current);
      const request = { ...scope, nonce: randomBytes(32).toString('base64url') };
      const result = db.prepare(`INSERT INTO transfer(slot,intent) VALUES(1,?)
        ON CONFLICT(slot) DO UPDATE SET intent=excluded.intent WHERE bundle IS NULL AND intent=?`)
        .run(chain.canonical(request), current?.intent ?? null);
      if (!result.changes) throw new Error('already resumed or challenge changed');
      return request;
    },
    resume(bytes, signature) {
      const row = load();
      if (row && row.bundle !== null) throw new Error('already resumed');
      const result = verify(row, bytes, signature);
      const saved = db.prepare('UPDATE transfer SET bundle=?,signature=? WHERE slot=1 AND intent=? AND bundle IS NULL')
        .run(bytes, signature, row.intent);
      if (!saved.changes) throw new Error('already resumed or challenge changed');
      return result;
    },
    read() {
      const row = load();
      if (!row || row.bundle === null) return null;
      return verify(row, row.bundle, row.signature);
    },
    close() { db.close(); }
  };
}
