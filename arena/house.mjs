// The throwaway house. KIT GLUE: the HTTP surface, the shelf that holds memories
// and commitments, the receipt file, and stand-ins for the roles the product
// expects from outside itself (the plane, the source exporters, the protected
// head). Entry, admission, exit, bundle, custody and resume are the real modules.
// A hole in this file is not a product break.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import chain from '../container/audit-chain.js';
import entries from '../container/residency-entry.js';
import registers from '../container/residency-register-store.js';
import checkpoints from '../container/maintenance-residency-checkpoint-store.js';
import stores from '../container/residency-store.js';
import bundles from '../container/residency-bundle.js';
import exits from '../container/residency-exit.js';
import ledgers from '../container/run-ledger.js';
import audit from '../scripts/credential-audit.cjs';
import { completedReference, openDestination } from '../scripts/resume-residency-local.mjs';
import { ROOT, kitHashes, sha, signedByAgent } from './check.mjs';

export const DEFAULT_DIR = path.join(os.tmpdir(), 'agenthost-arena-house');
const MARKER = 'house.json', MARKER_SCHEMA = 'agenthost.arena.house.v1';
// One house, one run, at most this many agents. Leaving does not free a place.
export const MAX_RESIDENTS = 8;
const MAX_CHALLENGES = 64;
const { credentialIssue } = audit;
const now = () => new Date().toISOString();
const hex = () => crypto.randomBytes(16).toString('hex');

export function removeHouse(dir) {
  let marker;
  try { marker = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8')); } catch { marker = null; }
  if (marker?.schema !== MARKER_SCHEMA) throw new Error('refusing to delete: that folder is not an Arena house');
  fs.rmSync(dir, { recursive: true, force: true });
}

// The protected external head the exit store requires. In memory, for one run.
function headStore(key) {
  let saved = null;
  const pending = new Map();
  return {
    publicKey: key.publicKeyPem,
    read: () => structuredClone(saved),
    pending: () => { const first = pending.entries().next().value; return first ? { token: first[0], ...structuredClone(first[1]) } : null; },
    prepare(token, previous, next) {
      if (pending.size || chain.canonical(previous) !== chain.canonical(saved)) throw new Error('protected head conflict');
      pending.set(token, { previous: structuredClone(previous), next: structuredClone(next) });
    },
    commit(token) { saved = pending.get(token).next; pending.delete(token); },
    abort(token) { pending.delete(token); },
    reconcile(token, observed) {
      const record = pending.get(token);
      if (chain.canonical(record.next.payload) === chain.canonical(observed)) saved = record.next;
      pending.delete(token);
    },
    sign: payload => chain.signPayload(key.privateKeyPem, payload)
  };
}

export async function startHouse({ dir = DEFAULT_DIR, port = 0, host = '127.0.0.1' } = {}) {
  if (host !== '127.0.0.1') throw new Error('refusing to listen on ' + host + ': the Arena house serves 127.0.0.1 only');
  if (fs.existsSync(dir) && fs.readdirSync(dir).length)
    throw new Error('that folder is not empty; run reset (for an old house) or choose another with --dir');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  dir = fs.realpathSync.native(dir);
  fs.chmodSync(dir, 0o700);
  const file = name => path.join(dir, name);
  const write = (name, value) => fs.writeFileSync(file(name), value, { mode: 0o600 });
  write(MARKER, JSON.stringify({ schema: MARKER_SCHEMA }));

  const roles = ['host', 'plane', 'custodian', 'head', ...bundles.REQUIRED];
  const keys = Object.fromEntries(roles.map(role => [role, chain.generateSigningKey()]));
  const publicKey = role => keys[role].publicKeyPem;
  const keyId = role => chain.keyIdOf(publicKey(role));
  const sign = (role, payload) => chain.signedEnvelope(keys[role].privateKeyPem, payload);
  write('custodian.key', keys.custodian.privateKeyPem);

  write('receipts.jsonl', '');
  // Every agent gets its own shelf file, and each one starts as these exact bytes.
  const emptyShelf = JSON.stringify({ memories: [], commitments: [] });
  // The export holds every agent's texts, so it takes the owner's key from house.json.
  const ownerKey = crypto.randomBytes(32).toString('base64url');
  // Sealed before any visitor can act: the listener is not open yet.
  const sealed = sign('host', {
    schema: 'agenthost.arena.sealed.v1', createdAt: now(), node: process.version,
    start: { receiptHead: chain.GENESIS, shelfDigest: sha(emptyShelf), residents: 0 },
    keys: Object.fromEntries(roles.map(role => [role, publicKey(role)])), kit: kitHashes(ROOT)
  });
  write('sealed.json', JSON.stringify(sealed));

  const exitStore = stores.openStore(file('exit.sqlite'), {
    authorityPublicKey: publicKey('host'), headStore: headStore(keys.head), trustedRoot: dir
  });
  const checkpoint = checkpoints.createResidencyCheckpointStore({ adapter: {
    read: () => { try { return fs.readFileSync(file('checkpoint.json')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } },
    write: bytes => { write('checkpoint.tmp', bytes); fs.renameSync(file('checkpoint.tmp'), file('checkpoint.json')); }
  } });
  const call = params => checkpoint.handle(params);
  const register = registers.openStore(file('register.sqlite'), { hostPublicKey: publicKey('host'), checkpointAuthority: {
    verify: observedDigest => call({ operation: 'verify', observedDigest }),
    prepare: params => call({ operation: 'prepare', ...params }),
    finalize: (token, expectedDigest) => call({ operation: 'finalize', token, expectedDigest }),
    cancel: (token, expectedDigest) => call({ operation: 'cancel', token, expectedDigest }),
    reconcile: (token, observedDigest) => call({ operation: 'reconcile', token, observedDigest })
  } });
  const ledger = ledgers.createRunLedger({ dir: file('ledger'), residencyStore: exitStore });

  let tail = { seq: 0, h: chain.GENESIS };
  let listening = '';
  const residents = new Map(), challenges = new Map(), journal = [];
  const receiptOwner = new Map(); // receipt seq -> the residencyId it belongs to
  const shelfFile = resident => 'shelf-' + resident.residencyId + '.json';
  const shelf = resident => JSON.parse(fs.readFileSync(file(shelfFile(resident)), 'utf8'));
  const receiptLines = () => fs.readFileSync(file('receipts.jsonl'), 'utf8').split('\n').filter(Boolean);
  const receipt = (event, detail, resident) => {
    const row = chain.chainEntry({ t: now(), event: 'arena.' + event, detail }, tail);
    fs.appendFileSync(file('receipts.jsonl'), JSON.stringify(row) + '\n');
    tail = { seq: row.seq, h: row.h };
    if (resident) receiptOwner.set(row.seq, resident.residencyId);
    return row;
  };
  // An agent sees its own receipts in full. For the rest it gets only the links,
  // which prove no line was cut without saying who did what.
  const receiptsFor = resident => receiptLines().map(line => {
    const row = JSON.parse(line);
    return receiptOwner.get(row.seq) === resident.residencyId ? row : { seq: row.seq, prev: row.prev, h: row.h };
  });
  // No machine paths leave the house, in errors or anywhere else.
  const scrub = text => [dir, ROOT, os.homedir(), os.tmpdir()].reduce((out, secret) =>
    out.split(secret).join('<path>').split(secret.replaceAll('\\', '/')).join('<path>'), String(text));

  function exitState(resident) {
    const state = resident.exitId ? exitStore.exit(resident.exitId) : null;
    if (!state) return null;
    const { exitId, residencyId, status, phase, cause, authorityEnvelope, inventory, inventoryDigest,
      inventoryCutoff, exportChallenge, bundleBytes, custodyAcknowledgement, endingReceipt, events } = state;
    return { exitId, residencyId, status, phase, cause, authorityEnvelope, inventory, inventoryDigest,
      inventoryCutoff, exportChallenge, bundleBytes, custodyAcknowledgement, endingReceipt, events };
  }

  // The product's own path: it withholds the house's credentials, never the agent's
  // words. This house has none to withhold.
  const none = { readBoxSecretsFile: () => ({ ok: true, secrets: {} }), readAdapterCredentials: () => ({}), readEngineCredentials: () => ({}), env: {} };
  function signSource(name, items, state) {
    const binding = bundles.bindingFrom(state);
    return bundles.signFilteredSource({ name, items, authority: state.authority, binding, issuedAt: now(),
      sequence: binding.inventorySequence + 1, sign: payload => sign(name, payload), readers: none });
  }

  // One delivery file per exit: a retry must never ask about another agent's pack.
  function custody(action, exitId, bytes, expected) {
    const delivery = 'delivery-' + exitId + '.json';
    if (expected) write(delivery, JSON.stringify(expected));
    const args = [path.join(ROOT, 'scripts', 'receive-residency.mjs'), action, file('custody.sqlite'), file(delivery)];
    if (action === 'store') args.push(file('custodian.key'));
    const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { input: bytes, encoding: 'utf8' });
    if (child.status !== 0) throw new Error('custodian refused: ' + scrub(child.stderr.trim()));
    return JSON.parse(child.stdout);
  }

  async function leave(resident) {
    const { residencyId, inhabitantId } = resident;
    if (!resident.exitId) {
      resident.exitId = 'ex_' + hex();
      resident.authorityEnvelope = sign('host', {
        schema: 'agenthost.residency-authority.v1', version: 1, entryId: resident.entryId,
        entryDigest: resident.entryDigest, residencyId, inhabitantId, identityPublicKey: resident.publicKey,
        terms: { version: 1, digest: resident.signedTerms.payload.digest },
        plane: { id: 'arena-plane', keyId: keyId('plane'), publicKey: publicKey('plane') },
        custodian: { keyId: keyId('custodian'), publicKey: publicKey('custodian') },
        sources: Object.fromEntries(bundles.REQUIRED.map(name =>
          [name, { keyId: keyId(name), publicKey: publicKey(name), anchor: name + '-arena' }])),
        sequence: 1, ...bundles.exitAuthorityWindow(now())
      });
    }
    let snapshot;
    const fromRows = (name, rows) => () => signSource(name, rows(), exitStore.exit(resident.exitId));
    await exits.runExit({ exitId: resident.exitId, residencyId, authorityEnvelope: resident.authorityEnvelope }, {
      store: exitStore,
      inventory(state) {
        snapshot = ledger.frozenSnapshotForResidency(residencyId);
        const runs = snapshot.runs.map(run => ({ runId: run.id, status: run.status,
          terminalAt: new Date(run.finishedAt).toISOString(), sourceDigest: chain.payloadDigest(run) }));
        const at = now(), authority = state.authority;
        return sign('plane', { schema: 'agenthost.residency-inventory.v1', exitId: state.exitId, residencyId,
          inhabitantId, entryId: resident.entryId, entryDigest: resident.entryDigest,
          authorityDigest: chain.payloadDigest(authority), authoritySequence: authority.sequence,
          inventoryChallenge: state.events.find(event => event.type === 'prepared').inventoryChallenge,
          cutoff: at, runs, retainedRunCount: runs.length, retainedRunDigest: chain.payloadDigest(runs),
          coverage: { complete: true, pruned: false, missing: 0, sourceDigest: chain.payloadDigest(
            runs.map(run => ({ runId: run.runId, sourceDigest: run.sourceDigest }))) },
          sequence: 2, issuedAt: at });
      },
      signedTerms: resident.signedTerms,
      model: { provider: 'visitor', name: resident.model },
      exporters: {
        memory: fromRows('memory', () => shelf(resident).memories),
        commitments: fromRows('commitments', () => shelf(resident).commitments),
        record: fromRows('record', () => (snapshot ?? ledger.frozenSnapshotForResidency(residencyId)).runs),
        receipts: fromRows('receipts', () => receiptsFor(resident))
      },
      deliver: (bytes, meta) => custody('store', meta.exitId, bytes, {
        authority: exitStore.exit(meta.exitId).authority, binding: bundles.bindingFrom(exitStore.exit(meta.exitId)), meta }),
      reconcileDelivery: meta => custody('lookup', meta.exitId, ''),
      signEnding(state) {
        const at = now();
        return sign('plane', { schema: 'agenthost.residency-ending.v1', exitId: state.exitId, residencyId,
          bundleDigest: state.bundleDigest, custodyAckDigest: chain.payloadDigest(state.custodyAcknowledgement),
          planeId: state.authority.plane.id, authorityVersion: state.authority.version,
          sequence: state.custodyAcknowledgement.payload.sequence + 1, issuedAt: at, endedAt: at });
      }
    });
  }

  async function act(resident, op, data, digest) {
    if (op === 'remember' || op === 'commit') {
      const text = data?.text;
      if (typeof text !== 'string' || !text || text.length > 4000) throw new Error('data.text must be 1 to 4000 characters');
      const run = 'act-' + hex();
      // Real admission: refused once the residency is exiting or ended.
      ledger.create({ id: run, kind: 'chat', engines: ['visitor'], residencyId: resident.residencyId,
        inhabitantId: resident.inhabitantId, summary: op + ' ' + digest });
      const kept = shelf(resident);
      const list = op === 'remember' ? kept.memories : kept.commitments;
      const item = { id: op[0] + (list.length + 1), text, at: now(), requestDigest: digest };
      list.push(item);
      write(shelfFile(resident), JSON.stringify(kept));
      ledger.start(run);
      ledger.finish(run, 'completed');
      return { item };
    }
    if (op === 'read') return shelf(resident);
    if (op === 'record') return { receipts: receiptsFor(resident) };
    if (op === 'status') {
      const state = exitState(resident);
      return { exit: state && { status: state.status, phase: state.phase, cause: state.cause } };
    }
    if (op === 'exit') {
      try { await leave(resident); } catch (error) {
        // The residencyId says whose it was, and keeps the line's hash from being guessed.
        receipt('exit_failed', resident.residencyId + ': ' + scrub(error.message).slice(0, 300), resident);
        throw new Error('exit did not complete: ' + scrub(error.message));
      }
      const state = exitState(resident);
      receipt('exit_completed', chain.payloadDigest(state.endingReceipt), resident);
      return { phase: state.phase, custodyAcknowledgement: state.custodyAcknowledgement, endingReceipt: state.endingReceipt };
    }
    if (op === 'pack') {
      const state = exitState(resident);
      if (state?.phase !== 'completed') throw new Error('there is no exit pack until the exit completes');
      return state;
    }
    if (op === 'resume-challenge' || op === 'resume') {
      resident.destination ??= openDestination(file('destination-' + resident.exitId + '.sqlite'), 'arena-destination',
        completedReference(exitStore, resident.exitId));
      if (op === 'resume-challenge') {
        const request = resident.destination.challenge();
        return { request, sign: chain.payloadDigest(request) };
      }
      resident.resumed = resident.destination.resume(exitState(resident).bundleBytes, data?.signature);
      return resident.resumed;
    }
    throw new Error('unknown op');
  }

  function roomLeft() {
    if (residents.size >= MAX_RESIDENTS) throw new Error(`this house takes at most ${MAX_RESIDENTS} agents in one run; reset for a new one`);
  }

  const routes = {
    'GET /': () => ({ house: 'AgentHost Arena, synthetic data only', see: 'arena/README.md',
      enter: 'POST /enter {name, publicKey} then POST /enter/prove {challenge, signatures:{entry,terms}}',
      act: 'POST /act {request: JSON string of {residencyId,n,op,data}, signature: Ed25519 over that string, base64url}',
      ops: ['remember', 'commit', 'read', 'record', 'status', 'exit', 'pack', 'resume-challenge', 'resume'],
      open: ['GET /sealed', 'GET /status'], owner: 'GET /export needs the owner key; node arena/arena.mjs export sends it' }),
    'GET /sealed': () => sealed,
    // Anyone may ask this, so it is counts only: who is inside, and who has left, stays private.
    'GET /status': () => ({ residents: residents.size, places: MAX_RESIDENTS, receipts: tail.seq }),
    'GET /export': (body, headers) => {
      if (sha(String(headers['x-arena-owner'])) !== sha(ownerKey))
        throw new Error('the export holds every agent\'s texts, so only the house\'s owner can take it: run node arena/arena.mjs export');
      const shared = { exportedAt: now(), sealed, journal, receipts: receiptLines() };
      const part = resident => ({ entry: { residencyId: resident.residencyId, signedEntry: resident.signedEntry },
        shelf: shelf(resident), exit: exitState(resident), resumed: resident.resumed });
      const all = [...residents.values()].map(part);
      // One agent, or none: the same file as before. More: one part for each.
      body = all.length > 1 ? { schema: 'agenthost.arena.export.v2', ...shared, residents: all }
        : { schema: 'agenthost.arena.export.v1', ...shared, ...all[0] ?? { entry: null, shelf: JSON.parse(emptyShelf), exit: null, resumed: null } };
      const endSeal = sign('host', { sealedDigest: sealed.digest, head: tail, bodyDigest: chain.payloadDigest(body) });
      const out = { ...body, endSeal };
      const text = JSON.stringify(out);
      const secrets = [ownerKey, ...roles.map(role => keys[role].privateKeyPem.split('\n')[1])];
      const paths = [dir, os.homedir()].flatMap(value => [value, value.replaceAll('\\', '/'), JSON.stringify(value).slice(1, -1)]);
      if ([...secrets, ...paths].some(value => text.includes(value)))
        throw new Error('export refused: it would carry a house key or a path from this machine');
      return out;
    },
    'POST /enter': body => {
      roomLeft();
      // The running gate makes this same check at the door, so it can never first bite at the exit.
      if (credentialIssue(String(body.model || 'undeclared'))) throw new Error('use a model description without credential-like text');
      const payload = entries.entryPayload({ entryId: 're_' + hex(), inhabitantId: 'inh_' + hex(),
        name: body.name, engineBinding: 'visitor', doorType: 'arena-loopback', enteredAt: now(),
        terms: { version: '1', digest: sha('arena synthetic terms v1') }, crossingConsents: [],
        modelDeclaration: String(body.model || 'undeclared') }, body.publicKey);
      const terms = { schema: 'agenthost.residency-terms.v1', version: 1, digest: payload.terms.digest };
      // Several agents may be at the door at once; the oldest unfinished one gives way.
      for (const [id, open] of challenges) if (Date.now() > open.expires || challenges.size >= MAX_CHALLENGES) challenges.delete(id);
      const id = hex();
      challenges.set(id, { payload, terms, expires: Date.now() + 5 * 60e3 });
      return { challenge: id, entry: payload, terms,
        sign: { entry: chain.payloadDigest(payload), terms: chain.payloadDigest(terms) } };
    },
    'POST /enter/prove': async body => {
      const open = challenges.get(body.challenge);
      if (!open || Date.now() > open.expires) throw new Error('no such open challenge');
      challenges.delete(body.challenge);
      roomLeft();
      const { payload, terms } = open;
      const signed = (value, signature) => ({ payload: value, digest: chain.payloadDigest(value), signature: String(signature), algorithm: 'ed25519' });
      const signedEntry = signed(payload, body.signatures?.entry);
      const signedTerms = signed(terms, body.signatures?.terms);
      if (!chain.verifyPayload(payload.inhabitantPublicKey, terms, signedTerms.signature)) throw new Error('terms signature is invalid');
      if (!entries.verifySignedEntry(signedEntry).ok) throw new Error('entry signature is invalid');
      // Asked only after both signatures hold, so a stranger cannot test whose key lives here.
      if ([...residents.values()].some(one => one.publicKey === payload.inhabitantPublicKey))
        throw new Error('this key already lives here; every agent needs its own key');
      const capability = 'cap_' + crypto.randomBytes(32).toString('base64url');
      const acceptedAt = now();
      const envelope = sign('host', { kind: 'residency-entry', entry: signedEntry,
        readCapabilityHash: entries.capabilityHash(capability), acceptedAt,
        capability: { issuedAt: acceptedAt, expiresAt: new Date(Date.parse(acceptedAt) + 24 * 3600e3).toISOString(),
          purpose: 'residency-entry-read', scope: payload.entryId } });
      await register.createPrepared({ signedEntry, hostEnvelope: envelope, readCapabilityHash: entries.capabilityHash(capability) });
      const residencyId = 'rs_' + hex();
      exitStore.createResidency({ residencyId, inhabitantId: payload.inhabitantId, identityPublicKey: payload.inhabitantPublicKey, entryId: payload.entryId,
        entryDigest: signedEntry.digest, openedAt: payload.enteredAt });
      const resident = { residencyId, inhabitantId: payload.inhabitantId, entryId: payload.entryId, entryDigest: signedEntry.digest,
        publicKey: payload.inhabitantPublicKey, model: payload.modelDeclaration, signedEntry, signedTerms, n: 0, exitId: null, resumed: null };
      write(shelfFile(resident), emptyShelf);
      residents.set(residencyId, resident);
      return { residencyId, entryReceipt: envelope, receipt: receipt('enter', signedEntry.digest, resident) };
    },
    'POST /act': async body => {
      const { request, signature } = body;
      let parsed, resident, signer;
      try {
        parsed = JSON.parse(request);
        // The id only says whose key to check against. The signature decides.
        resident = residents.get(parsed.residencyId);
        if (!resident) throw new Error('no agent here has that residencyId; enter first');
        if (!signedByAgent(resident.publicKey, request, signature)) throw new Error('signature does not match the resident key');
        signer = resident;
        if (!Number.isSafeInteger(parsed.n) || parsed.n <= resident.n) throw new Error('n must be greater than the last accepted n (replay refused)');
      } catch (error) {
        receipt('refused', sha(String(request)), signer);
        throw error;
      }
      resident.n = parsed.n;
      const digest = sha(request);
      const entry = { request, signature, ok: false };
      journal.push(entry);
      // Receipt first, so an exit pack includes the request to leave.
      const row = receipt(String(parsed.op).replace(/[^a-z-]/g, '').slice(0, 20), digest, resident);
      const result = await act(resident, parsed.op, parsed.data, digest);
      entry.ok = true;
      return { receipt: row, result };
    }
  };

  let queue = Promise.resolve();
  const server = http.createServer((req, res) => {
    const reply = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      .end(JSON.stringify(value));
    // A web page on this machine must not be able to drive the house.
    if (req.headers.host !== listening) return reply(403, { error: 'wrong Host header' });
    if (req.headers.origin) return reply(403, { error: 'browser cross-origin requests are refused' });
    const route = routes[req.method + ' ' + req.url];
    if (!route) return reply(404, { error: 'unknown route; GET / lists them' });
    const chunks = [];
    let size = 0;
    req.on('data', chunk => { size += chunk.length; if (size > 65536) req.destroy(); else chunks.push(chunk); });
    req.on('end', () => {
      queue = queue.then(async () => {
        try {
          const body = req.method === 'POST' ? JSON.parse(Buffer.concat(chunks).toString() || '{}') : null;
          reply(200, await route(body ?? {}, req.headers));
        } catch (error) { reply(400, { error: scrub(error.message).slice(0, 500) }); }
      });
    });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, host, resolve));
  listening = '127.0.0.1:' + server.address().port;
  const url = 'http://' + listening;
  write(MARKER, JSON.stringify({ schema: MARKER_SCHEMA, url, ownerKey }));
  return {
    url, dir, ownerKey,
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await queue;
      for (const resident of residents.values()) resident.destination?.close();
      register.close();
      exitStore.close();
    }
  };
}
