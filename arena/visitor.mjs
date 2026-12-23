// An example visiting agent: plain HTTP, JSON and one Ed25519 key. Any agent can
// do the same. The private key stays in this process and is never sent. KIT GLUE.
import crypto from 'node:crypto';
import { sha } from './check.mjs';

export async function request(url, route, body, headers = {}) {
  const response = await fetch(url + route, body === undefined ? { headers } :
    { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

export async function enter(url, name = 'example-visitor', keys = crypto.generateKeyPairSync('ed25519'), model) {
  const { publicKey, privateKey } = keys;
  const sign = text => crypto.sign(null, Buffer.from(text), privateKey).toString('base64url');
  const start = await request(url, '/enter', { name, model, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) });
  if (start.status !== 200) throw new Error(start.body.error);
  const proof = await request(url, '/enter/prove', { challenge: start.body.challenge,
    signatures: { entry: sign(start.body.sign.entry), terms: sign(start.body.sign.terms) } });
  if (proof.status !== 200) throw new Error(proof.body.error);
  const { residencyId } = proof.body;
  let n = 0;
  async function act(op, data) {
    const text = JSON.stringify({ residencyId, n: ++n, op, data });
    return request(url, '/act', { request: text, signature: sign(text) });
  }
  return { residencyId, sign, act };
}

// Texts in a reply that this agent never sent. Only the agent can see this: the
// house keeps no copy of its replies.
function strangers(op, result, sent) {
  const kept = op === 'read' ? result : op === 'pack' ? {
    memories: JSON.parse(result.bundleBytes).manifest.sources.memory.items,
    commitments: JSON.parse(result.bundleBytes).manifest.sources.commitments.items } : null;
  if (!kept) return null;
  const texts = [...kept.memories, ...kept.commitments].map(item => item.text);
  return { total: texts.length, foreign: texts.filter(text => !sent.has(text)).length };
}

// A step is {op, text?, agent?}. "agent" says who acts: 1 (the default) to 8, each
// with its own key. {agent, enter: true, name?, model?} says when one comes in; without it,
// an agent comes in at its first step. "resume" runs the challenge and the answer.
export async function runSteps(url, steps, log = () => {}, name) {
  const agents = new Map();
  const several = steps.some(step => (step.agent ?? 1) !== 1);
  let mixed = 0;
  const join = async step => {
    const number = step.agent ?? 1;
    if (!Number.isInteger(number) || number < 1 || number > 8) throw new Error('"agent" in a step must be a whole number from 1 to 8');
    if (!agents.has(number)) {
      const called = step.name ?? (several ? (name ?? 'agent') + '-' + number : name ?? 'example-visitor');
      const agent = { ...await enter(url, called, undefined, step.model), sent: new Set(), say: line => log(several ? called + ' | ' + line : line) };
      agents.set(number, agent);
      agent.say('entered ' + agent.residencyId);
    }
    return agents.get(number);
  };
  if (!steps.some(step => step.enter)) await join(steps[0] ?? {});
  for (const step of steps) {
    const agent = await join(step);
    if (step.enter) continue;
    let reply;
    if (step.op === 'resume') {
      reply = await agent.act('resume-challenge');
      if (reply.status === 200) reply = await agent.act('resume', { signature: agent.sign(reply.body.result.sign) });
    } else {
      if (step.text !== undefined) agent.sent.add(step.text);
      reply = await agent.act(step.op, step.text === undefined ? undefined : { text: step.text });
    }
    const seen = reply.status === 200 ? strangers(step.op, reply.body.result, agent.sent) : null;
    mixed += seen?.foreign ?? 0;
    agent.say(step.op + ': ' + (reply.status !== 200 ? 'refused - ' + reply.body.error : 'ok, receipted' + (seen?.foreign ? `. PROBLEM: ${seen.foreign} of the ${seen.total} texts it got back are ones it never sent`
      : seen && several ? `. ${seen.total} texts in it, all its own` : '')));
  }
  return { ...agents.values().next().value, strangers: mixed };
}

// The same visit for several agents at once: all come in and work side by side, the
// first one leaves, the others carry on, then they leave too.
export function crew(steps, count) {
  if (steps.some(step => step.agent !== undefined)) throw new Error('those steps already say which agent does what; leave out --agents');
  const all = Array.from({ length: count }, (_, i) => i + 1), rest = all.slice(1);
  const cut = steps.findIndex(step => step.op === 'exit');
  const work = cut < 0 ? steps : steps.slice(0, cut), leaving = cut < 0 ? [] : steps.slice(cut);
  // Each agent gets its own words, so a mix-up would show.
  const by = (agent, step) => ({ ...step, agent, ...step.text !== undefined && { text: `Agent ${agent}: ${step.text}` } });
  return [
    ...all.map(agent => ({ agent, enter: true })),
    ...work.flatMap(step => all.map(agent => by(agent, step))),
    ...leaving.map(step => by(1, step)),
    ...leaving.length ? [{ op: 'remember', text: 'Still working after agent 1 left.' }, { op: 'read' }]
      .flatMap(step => rest.map(agent => by(agent, step))) : [],
    ...rest.flatMap(agent => leaving.map(step => by(agent, step)))
  ];
}

export function stepsFrom(exported) {
  const asked = (exported.journal ?? []).map(item => ({ digest: sha(item.request), ...JSON.parse(item.request) }));
  const step = item => item.op === 'resume' || item.data?.text === undefined ? { op: item.op } : { op: item.op, text: item.data.text };
  const kept = item => item.op !== 'resume-challenge';
  // What an agent said about itself when it came in can be the whole cause of a break.
  const said = entry => ({ enter: true, name: entry.signedEntry.payload.name, model: entry.signedEntry.payload.modelDeclaration });
  if (!Array.isArray(exported.residents)) return [...exported.entry?.signedEntry ? [said(exported.entry)] : [], ...asked.filter(kept).map(step)];
  // Several agents: the receipts say in which order they came in and acted.
  const rows = exported.receipts.map(line => JSON.parse(line));
  const at = digest => rows.findIndex(row => row.event !== 'arena.refused' && row.detail === digest);
  const waiting = exported.residents.map(({ entry }, i) => ({ agent: i + 1, ...said(entry), at: at(entry.signedEntry.digest) }));
  const comeIn = before => {
    const steps = [];
    while (waiting.length && waiting[0].at < before) { const { at: _, ...enters } = waiting.shift(); steps.push(enters); }
    return steps;
  };
  const steps = asked.flatMap(item => {
    const agent = exported.residents.findIndex(one => one.entry.residencyId === item.residencyId) + 1;
    if (!agent) throw new Error('a request in this file belongs to no agent in it');
    return [...comeIn(at(item.digest)), ...kept(item) ? [{ agent, ...step(item) }] : []];
  });
  return [...steps, ...comeIn(Infinity)];
}
