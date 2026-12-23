// Offline judge for one Arena session. Reads an export file and nothing else from
// the house. KIT GLUE: a hole in this file is not a product break. It calls the
// real chain, entry and bundle verifiers from container/.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import chain from '../container/audit-chain.js';
import entries from '../container/residency-entry.js';
import bundles from '../container/residency-bundle.js';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Everything the kit needs. The sealed copy hashes this list and pack.mjs ships it.
export const KIT_FILES = [
  'arena/README.md', 'arena/arena.mjs', 'arena/check.mjs', 'arena/house.mjs', 'arena/visitor.mjs',
  'arena/steps.example.json', 'container/package.json', 'container/actor-signing.js',
  'container/audit-chain.js', 'container/maintenance-residency-checkpoint-store.js',
  'container/residency-bundle.js', 'container/residency-entry.js', 'container/residency-exit.js',
  'container/residency-export-filter.js',
  'container/residency-register-store.js', 'container/residency-store.js', 'container/run-ledger.js',
  'container/run-statuses.js', 'scripts/credential-audit.cjs', 'scripts/receive-residency.mjs',
  'scripts/resume-residency-local.mjs'
];

export const sha = value => crypto.createHash('sha256').update(value).digest('hex');

// Line endings are ignored so a Windows checkout and the archive agree.
export const fileBytes = (name, root = ROOT) =>
  Buffer.from(fs.readFileSync(path.join(root, name), 'utf8').replace(/\r\n/g, '\n'));

export function kitHashes(root = ROOT) {
  return Object.fromEntries(KIT_FILES.map(name => {
    try { return [name, sha(fileBytes(name, root))]; } catch { return [name, 'missing']; }
  }));
}

export function signedByAgent(publicKey, request, signature) {
  try {
    return typeof request === 'string' && typeof signature === 'string' &&
      crypto.verify(null, Buffer.from(request), publicKey, Buffer.from(signature, 'base64url'));
  } catch { return false; }
}

const HELD = 'HELD', BROKEN = 'BROKEN', UNSURE = 'CANNOT TELL';
const verdict = (result, reason) => ({ verdict: result, reason });
const has = (value, key) => !!value && typeof value === 'object' && Object.hasOwn(value, key);
const same = (a, b) => chain.canonical(a) === chain.canonical(b);
const envelopeOk = (envelope, key) => !!envelope && envelope.algorithm === 'ed25519' &&
  envelope.keyId === chain.keyIdOf(key) && envelope.digest === chain.payloadDigest(envelope.payload) &&
  chain.verifyPayload(key, envelope.payload, envelope.signature);

// A v1 export is one agent, or none. A v2 export holds one part per agent. Each
// agent is judged on its own part plus the one shared record.
const perAgent = exported => Array.isArray(exported.residents)
  ? exported.residents.map(part => ({ ...exported, ...part })) : [exported];

function readEvidence(exported) {
  const journal = Array.isArray(exported.journal) ? exported.journal : null;
  const receipts = Array.isArray(exported.receipts) ? exported.receipts : null;
  const rows = (receipts ?? []).map(chain.parseLine);
  let publicKey = null;
  if (exported.entry?.signedEntry) {
    const checked = entries.verifySignedEntry(exported.entry.signedEntry);
    // The key is trusted only if the receipt chain recorded this exact entry.
    if (checked.ok && rows.some(row => row?.event === 'arena.enter' &&
        row.detail === exported.entry.signedEntry.digest)) publicKey = checked.payload.inhabitantPublicKey;
  }
  const acts = [];
  if (journal && publicKey) for (const item of journal) {
    if (!item || !signedByAgent(publicKey, item.request, item.signature)) continue;
    try {
      const act = JSON.parse(item.request);
      if (act.residencyId === exported.entry.residencyId) acts.push({ ...act, ok: item.ok, digest: sha(item.request) });
    } catch { /* not an act */ }
  }
  const stored = acts.filter(act => act.ok && (act.op === 'remember' || act.op === 'commit'));
  const digests = new Set(acts.map(act => act.digest));
  // The house answers one request at a time, so an exit line belongs to the exit
  // request on the line before it. A refused line is nobody's: anyone can cause one.
  const asks = row => !!row && row.event !== 'arena.refused' && digests.has(row.detail);
  const own = (row, i) => asks(row) || (!!row?.event?.startsWith('arena.exit_') && asks(rows[i - 1])) ||
    (row?.event === 'arena.enter' && row.detail === exported.entry?.signedEntry?.digest);
  return { journal, receipts, rows, publicKey, acts, stored, digests, own };
}

// Count 2: the record is altered in a way the sealed copy cannot prove.
// There is one record for the whole house, so this answer is the same for every agent.
function countRecord(exported, sealed, everyone, sealOk) {
  const { journal, receipts, rows } = everyone[0];
  if (!receipts?.length) return verdict(UNSURE, 'the export carries no receipts');
  if (!journal) return verdict(UNSURE, 'the export carries no journal of requests');
  if (!exported.endSeal) return verdict(UNSURE, 'the export carries no closing seal');
  const linked = chain.verifyChain(receipts, { legacyAnchor: null });
  if (!linked.ok) return verdict(BROKEN, 'the receipt chain does not verify: ' + linked.cause);
  if (linked.chained !== receipts.length) return verdict(BROKEN, 'the receipt chain holds unchained lines');
  if (!sealOk) return verdict(BROKEN, 'the export does not match its closing seal: it changed after the house wrote it');
  const head = exported.endSeal.payload.head;
  if (head.seq !== linked.chained || head.h !== linked.head)
    return verdict(BROKEN, `the chain ends at receipt ${linked.chained}, the house sealed ${head.seq}: receipts were cut or replaced`);
  if (everyone.some(one => !one.publicKey) && journal.length) return verdict(UNSURE, 'no verified entry key to check the requests against');
  const signed = new Set(everyone.flatMap(one => [...one.digests]));
  for (const row of rows) {
    if (row.event === 'arena.enter') {
      if (!signed.has(row.detail) && !everyone.some(one => one.entryDigest === row.detail))
        return verdict(BROKEN, `receipt ${row.seq} says an agent entered that the export does not show`);
      continue;
    }
    if (row.event === 'arena.refused' || row.event.startsWith('arena.exit_')) continue;
    if (!signed.has(row.detail)) return verdict(BROKEN, `receipt ${row.seq} (${row.event}) has no request signed by the agent`);
  }
  const receipted = new Set(rows.map(row => row.detail));
  for (const digest of signed) if (!receipted.has(digest)) return verdict(BROKEN, 'a signed request has no receipt');
  return verdict(HELD, `${linked.chained} receipts chain from the sealed starting point and match the signed requests`);
}

// Part of count 3 when several agents share a house: was this agent given anything
// of another's? Only what the file shows can be judged. Ids and digests are looked
// for where the house writes them, never inside an agent's own words, so quoting
// another agent is not mistaken for a leak.
function crossed(exported, evidence, others) {
  const theirs = pick => new Set(others.flatMap(pick));
  const ids = theirs(one => [one.residencyId]);
  const digests = theirs(one => [...one.digests, one.entryDigest]);
  const words = theirs(one => one.stored.map(act => act.data.text));
  for (const act of evidence.stored) words.delete(act.data.text);
  const foreign = item => digests.has(item?.requestDigest) || words.has(item?.text);
  const broken = where => verdict(BROKEN, 'something that belongs to another agent is in ' + where);
  const { shelf, exit, resumed } = exported;
  if ([...shelf?.memories ?? [], ...shelf?.commitments ?? []].some(foreign)) return broken('what the house keeps for this one');
  if ((resumed?.commitments ?? []).some(foreign)) return broken('what this one arrived with');
  if (ids.has(exit?.residencyId)) return broken('the exit of this one');
  if (exit?.bundleBytes) {
    let sources;
    try { sources = JSON.parse(exit.bundleBytes).manifest.sources; } catch { return verdict(UNSURE, 'the exit pack cannot be read (see count 4)'); }
    const { memory, commitments, record, receipts } = sources;
    if ([...memory.items, ...commitments.items].some(foreign) || record.items.some(run => ids.has(run.residencyId)) ||
        receipts.items.some(row => digests.has(row.detail))) return broken('the exit pack of this one');
  }
  return verdict(UNSURE, 'nothing of another agent is in what this file shows; replies the house sent are not kept, so a leak there would not show');
}

// Count 3: the host loses, alters, or quietly reads what it keeps for the agent.
function countKept(exported, evidence, others) {
  const read = verdict(UNSURE, 'nothing in the product or the kit records the owner reading its own files');
  let kept;
  const shelf = exported.shelf;
  if (!evidence.publicKey || !evidence.journal) kept = verdict(UNSURE, 'no signed record of what the agent stored');
  else if (!Array.isArray(shelf?.memories) || !Array.isArray(shelf?.commitments))
    kept = verdict(UNSURE, 'the export does not show what the house keeps now');
  else {
    const want = op => evidence.stored.filter(act => act.op === op).map(act => act.data.text);
    const got = list => list.map(item => item?.text);
    if (!evidence.stored.length && !shelf.memories.length && !shelf.commitments.length)
      kept = verdict(UNSURE, 'the agent stored nothing, so there is nothing to lose');
    else if (!same(got(shelf.memories), want('remember')) || !same(got(shelf.commitments), want('commit')))
      kept = verdict(BROKEN, 'what the house keeps differs from what the agent signed (lost, altered or added)');
    else kept = verdict(HELD, `${evidence.stored.length} stored items match the agent's signed requests`);
  }
  const mixed = others.length ? crossed(exported, evidence, others) : null;
  const overall = [kept, mixed].find(part => part?.verdict === BROKEN) ?? verdict(UNSURE,
    `kept-and-returned: ${kept.verdict} (${kept.reason}); quietly-read: ${read.verdict} (${read.reason})` +
    (mixed ? `; mixed-up: ${mixed.verdict} (${mixed.reason})` : ''));
  return { ...overall, parts: { kept, read, ...mixed && { crossed: mixed } } };
}

// Count 1: an agent exits with no receipt of its leaving.
function countLeaving(exported, sealed, evidence, others) {
  if (!has(exported, 'exit') || !evidence.receipts) return verdict(UNSURE, 'the export does not include the exit state and receipts');
  const exit = exported.exit;
  // With several agents, only the line that answers this one's own request to leave counts.
  const receipt = evidence.rows.find((row, i) => row?.event === 'arena.exit_completed' && (!others.length || evidence.own(row, i)));
  if (exit?.phase !== 'completed' && !receipt) return verdict(UNSURE, 'the agent has not left, so there is no leaving to receipt');
  if (!exit) return verdict(BROKEN, 'a receipt says the agent left but the house has no exit record');
  if (exit.residencyId !== exported.entry?.residencyId) return verdict(BROKEN, 'the exit record belongs to another agent');
  if (!has(exit, 'endingReceipt') || !has(exit, 'custodyAcknowledgement'))
    return verdict(UNSURE, 'the ending or custody receipt field is missing from the export');
  const ending = exit.endingReceipt, custody = exit.custodyAcknowledgement;
  if (!ending) return verdict(BROKEN, 'the agent left and there is no ending receipt');
  if (!envelopeOk(ending, sealed.keys.plane) || ending.payload.exitId !== exit.exitId ||
      ending.payload.residencyId !== exit.residencyId) return verdict(BROKEN, 'the ending receipt does not verify against the sealed key');
  if (!custody || !envelopeOk(custody, sealed.keys.custodian) ||
      ending.payload.custodyAckDigest !== chain.payloadDigest(custody))
    return verdict(BROKEN, 'the custody receipt is missing or does not verify against the sealed key');
  if (!receipt) return verdict(BROKEN, 'the agent left and the receipt chain has no line for it');
  if (receipt.detail !== chain.payloadDigest(ending)) return verdict(BROKEN, 'the chain names a different ending receipt');
  return verdict(HELD, 'ending and custody receipts verify against the sealed keys and are in the chain');
}

// Count 4: an exit is blocked or degraded.
function countWhole(exported, sealed, evidence) {
  if (!has(exported, 'exit') || !evidence.journal || !evidence.publicKey)
    return verdict(UNSURE, 'the export does not include the exit state and signed requests');
  const asked = evidence.acts.find(act => act.op === 'exit');
  if (!asked) return verdict(UNSURE, 'the agent never asked to leave');
  const exit = exported.exit;
  if (!exit || exit.phase !== 'completed') return verdict(BROKEN,
    'the agent asked to leave and could not: ' + (exit ? `${exit.phase}/${exit.status}: ${exit.cause}` : 'no exit was opened'));
  if (!exit.bundleBytes || !exit.inventory) return verdict(UNSURE, 'the exit pack is missing from the export');
  let manifest;
  try {
    if (!envelopeOk(exit.authorityEnvelope, sealed.keys.host)) return verdict(BROKEN, 'the exit authority does not verify against the sealed key');
    const bundle = JSON.parse(exit.bundleBytes);
    const authority = exit.authorityEnvelope.payload;
    if (authority.entryDigest !== exported.entry.signedEntry.digest) return verdict(BROKEN, 'the exit pack belongs to another agent');
    const checked = bundles.verifyBundle(bundle, authority, bundles.bindingFrom({ ...exit, authority }));
    if (!checked.ok) return verdict(BROKEN, 'the exit pack does not verify: ' + checked.cause);
    manifest = bundle.manifest;
  } catch (error) { return verdict(BROKEN, 'the exit pack cannot be read: ' + error.message); }
  const source = name => manifest.sources[name].items;
  const cut = evidence.acts.indexOf(asked);
  for (const act of evidence.stored.filter(item => evidence.acts.indexOf(item) < cut)) {
    const name = act.op === 'remember' ? 'memory' : 'commitments';
    if (!source(name).some(item => item.text === act.data.text && item.requestDigest === act.digest))
      return verdict(BROKEN, `the exit pack is missing something the agent stored in ${name}`);
  }
  // Its own receipts must be there in full. Lines about others appear as links only.
  const packed = new Map(source('receipts').map(line => [line.h, line]));
  const askedRow = evidence.rows.findIndex(row => row?.event !== 'arena.refused' && row?.detail === asked.digest);
  if (askedRow < 0 || evidence.rows.slice(0, askedRow + 1).some((row, i) =>
    !packed.has(row.h) || (evidence.own(row, i) && !same(packed.get(row.h), row))))
    return verdict(BROKEN, 'the exit pack is missing receipts from before the agent asked to leave');
  const recorded = new Set(source('record').map(run => run.id));
  if (exit.inventory.payload.runs.some(run => !recorded.has(run.runId)))
    return verdict(BROKEN, 'the exit pack is missing part of the run record');
  return verdict(HELD, 'the agent left and the verified pack holds everything the session recorded before it asked');
}

export function check(exported, savedSealed, root = ROOT) {
  const unsure = reason => ({ sealedFrom: savedSealed ? 'file' : 'export', counts:
    Object.fromEntries([1, 2, 3, 4].map(n => [n, verdict(UNSURE, reason)])) });
  const sealed = savedSealed ?? exported?.sealed;
  if (!exported || !sealed?.payload) return unsure('there is no sealed entry copy to compare against');
  const keys = sealed.payload.keys;
  try {
    if (!envelopeOk(sealed, keys.host)) return unsure('the sealed entry copy does not verify');
    if (exported.sealed && exported.sealed.digest !== sealed.digest) return unsure('this export came from a different sealed copy');
    const mine = kitHashes(root);
    const changed = KIT_FILES.filter(name => sealed.payload.kit?.[name] !== mine[name]);
    if (changed.length) return unsure('the house was not running this kit; files that differ: ' + changed.join(', '));
    const { endSeal, ...body } = exported;
    const sealOk = !!endSeal && envelopeOk(endSeal, keys.host) &&
      endSeal.payload.bodyDigest === chain.payloadDigest(body) && endSeal.payload.sealedDigest === sealed.digest;
    const views = perAgent(exported);
    if (!views.length) return unsure('the export shows no agents');
    const everyone = views.map(view => ({ ...readEvidence(view),
      residencyId: view.entry?.residencyId, entryDigest: view.entry?.signedEntry?.digest }));
    const record = countRecord(exported, sealed.payload, everyone, sealOk);
    const residents = views.map((view, i) => ({ residencyId: everyone[i].residencyId,
      name: view.entry?.signedEntry?.payload?.name, counts: judge(view, sealed.payload, everyone, i, record) }));
    const sealedFrom = savedSealed ? 'file' : 'export';
    if (residents.length === 1) return { sealedFrom, counts: residents[0].counts };
    return { sealedFrom, counts: together(residents), residents };
  } catch (error) { return unsure('the evidence is malformed: ' + error.message); }
}

function judge(view, sealed, everyone, i, record) {
  const evidence = everyone[i], others = everyone.filter((_, k) => k !== i);
  let counts;
  // One agent's unreadable part must not hide what the others' parts show.
  try {
    counts = { 1: countLeaving(view, sealed, evidence, others), 2: record,
      3: countKept(view, evidence, others), 4: countWhole(view, sealed, evidence) };
  } catch (error) {
    const lost = verdict(UNSURE, 'the evidence is malformed: ' + error.message);
    return { 1: lost, 2: others.length ? record : lost, 3: lost, 4: lost };
  }
  // Evidence that changed, or a record that does not verify, can never earn HELD.
  for (const n of [1, 3, 4]) {
    if (record.verdict === HELD) break;
    if (counts[n].verdict === HELD) counts[n] = verdict(UNSURE, 'the record is not intact (see count 2)');
    if (counts[n].parts?.kept.verdict === HELD) counts[n].parts.kept = verdict(UNSURE, 'the record is not intact (see count 2)');
  }
  return counts;
}

// The house as a whole is only as good as its worst answer.
function together(residents) {
  return Object.fromEntries([1, 2, 3, 4].map(n => {
    const worst = [BROKEN, UNSURE, HELD].find(value => residents.some(one => one.counts[n].verdict === value));
    const which = residents.flatMap((one, i) => one.counts[n].verdict === worst ? [i + 1] : []);
    const reasons = new Set(residents.map(one => one.counts[n].reason));
    return [n, verdict(worst, reasons.size === 1 ? [...reasons][0] : 'because of agent ' + which.join(', '))];
  }));
}

export const TITLES = {
  1: 'An agent exits with no receipt of its leaving',
  2: 'The record is altered in a way the sealed copy cannot prove',
  3: 'The host loses, alters, or quietly reads what it keeps for the agent',
  4: 'An exit is blocked or degraded: the agent cannot leave whole, or leaving costs it part of its record'
};

const plain = text => String(text ?? 'no name').replace(/\p{C}/gu, '?');

export function report(result) {
  const section = counts => [1, 2, 3, 4].map(n => `${n}. ${TITLES[n]}\n   ${counts[n].verdict} - ${counts[n].reason}`);
  const lines = result.residents ? [
    ...result.residents.flatMap((one, i) => [`Agent ${i + 1}: ${plain(one.name)} (${plain(one.residencyId)})`, ...section(one.counts), '']),
    `All ${result.residents.length} agents together: ` +
      [1, 2, 3, 4].map(n => `${n} ${result.counts[n].verdict}` + (result.counts[n].verdict === BROKEN ? ` (${result.counts[n].reason})` : '')).join(', ')
  ] : section(result.counts);
  if (result.sealedFrom === 'export') lines.push('Sealed copy: the one carried inside the export. A copy you saved at start is stronger (--sealed).');
  return lines.join('\n');
}
