#!/usr/bin/env node
// Commands for the Arena kit. KIT GLUE.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error('The Arena kit needs Node.js 22.13 or newer; this is ' + process.version);
  process.exit(2);
}

const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');
const { fileURLToPath } = await import('node:url');
const { startHouse, removeHouse, DEFAULT_DIR, MAX_RESIDENTS } = await import('./house.mjs');
const { check, report } = await import('./check.mjs');
const { crew, request, runSteps, stepsFrom } = await import('./visitor.mjs');

const USAGE = `node arena/arena.mjs <command>
  try     [--agents N]                  see it all once: open, visit, leave, check (start here)
  start   [--dir FOLDER] [--port N]     open a fresh house on 127.0.0.1 (leave it running)
  visit   [--steps FILE] [--dir FOLDER] let the example agent play through a house
          [--name NAME] [--agents N]    N is 1 to 8: that many agents side by side, each with its own key
  export  [--out FILE] [--dir FOLDER]   write the one file you attach to a claim
  check   --export FILE [--sealed FILE] judge the four counts
  replay  --export FILE | --steps FILE  repeat a claim on a new house and judge it
  reset   [--dir FOLDER]                delete the house folder`;

const [command, ...rest] = process.argv.slice(2);
const options = {};
for (let i = 0; i < rest.length; i += 2) {
  if (!['--dir', '--port', '--steps', '--out', '--export', '--sealed', '--host', '--name', '--agents'].includes(rest[i]) || rest[i + 1] === undefined) {
    console.error(USAGE);
    process.exit(2);
  }
  options[rest[i].slice(2)] = rest[i + 1];
}
const dir = path.resolve(options.dir ?? DEFAULT_DIR);
const here = path.dirname(fileURLToPath(import.meta.url));
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const address = () => {
  try { return json(path.join(dir, 'house.json')).url; } catch { throw new Error('no house there; run start first (or pass --dir)'); }
};
const stepsFile = () => json(options.steps ?? path.join(here, 'steps.example.json')).steps;
// What the example agents do: the steps as written, or shared out over several agents.
function plan() {
  const count = Number(options.agents ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > MAX_RESIDENTS) throw new Error('--agents must be a whole number from 1 to ' + MAX_RESIDENTS);
  return count === 1 ? stepsFile() : crew(stepsFile(), count);
}
const noteStrangers = agent => { if (agent.strangers) process.exitCode = 1; };
const takeExport = (url, ownerKey) => request(url, '/export', undefined, { 'x-arena-owner': ownerKey });
async function download() {
  const reply = await takeExport(address(), json(path.join(dir, 'house.json')).ownerKey).catch(() => { throw new Error('the house is not running; start it again after reset'); });
  if (reply.status !== 200) throw new Error(reply.body.error);
  return reply.body;
}

try {
  if (command === 'try') {
    const out = path.resolve(options.out ?? 'arena-try-' + Date.now() + '.json');
    const steps = plan();
    const house = await startHouse({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'arena-try-')), port: Number(options.port ?? 0) });
    const close = () => house.close().then(() => removeHouse(house.dir));
    try {
      console.log('A house is open on your computer: ' + house.url + '\n' + (Number(options.agents ?? 1) > 1 ?
        options.agents + ' example agents go in and work side by side. The first one leaves while the others carry on:\n' :
        'The example agent goes in, does some work, and leaves:\n'));
      const agent = await runSteps(house.url, steps, console.log, options.name);
      const claim = (await takeExport(house.url, house.ownerKey)).body;
      fs.writeFileSync(out, JSON.stringify(claim, null, 1), { flag: 'wx' });
      const result = check(claim);
      console.log('\nDid the house keep its four promises?\n\n' + report(result));
      console.log('\nThe record is in ' + out + '\nNow break it. README.md shows how to send in your own agent.');
      process.exitCode = Object.values(result.counts).some(count => count.verdict === 'BROKEN') ? 1 : 0;
      noteStrangers(agent);
    } finally { await close(); }
  } else if (command === 'start') {
    const house = await startHouse({ dir, port: Number(options.port ?? 0), host: options.host });
    console.log('Arena house is open at ' + house.url);
    console.log('House folder: ' + house.dir);
    console.log('Sealed entry copy (keep a copy): ' + path.join(house.dir, 'sealed.json'));
    console.log('Leave this window open. Ctrl+C closes the house.');
    process.once('SIGINT', () => house.close().then(() => process.exit(0)));
  } else if (command === 'visit') {
    noteStrangers(await runSteps(address(), plan(), console.log, options.name));
  } else if (command === 'export') {
    const out = path.resolve(options.out ?? 'arena-claim.json');
    fs.writeFileSync(out, JSON.stringify(await download(), null, 1), { flag: 'wx' });
    console.log('Wrote ' + out);
  } else if (command === 'check') {
    if (!options.export) throw new Error('check needs --export FILE');
    const result = check(json(options.export), options.sealed && json(options.sealed));
    console.log(report(result));
    process.exitCode = Object.values(result.counts).some(count => count.verdict === 'BROKEN') ? 1 : 0;
  } else if (command === 'replay') {
    if (!options.export === !options.steps) throw new Error('replay needs --export FILE or --steps FILE');
    const claim = options.export && json(options.export);
    const room = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-replay-'));
    const house = await startHouse({ dir: room });
    try {
      await runSteps(house.url, claim ? stepsFrom(claim) : stepsFile(), console.log);
      const again = check((await takeExport(house.url, house.ownerKey)).body);
      console.log('\nOn the fresh house:\n' + report(again));
      if (claim) {
        const claimed = check(claim);
        const each = result => (result.residents ?? [result]).map(one => one.counts);
        const differs = [1, 2, 3, 4].filter(n => each(claimed).length !== each(again).length ||
          each(claimed).some((counts, i) => counts[n].verdict !== each(again)[i][n].verdict));
        console.log('\nIn the claim file:\n' + report(claimed));
        console.log(differs.length ? '\nNOT REPRODUCED on count(s) ' + differs.join(', ') :
          claimed.residents ? `\nAll verdicts repeat, for all ${claimed.residents.length} agents.` : '\nAll four verdicts repeat.');
        process.exitCode = differs.length ? 1 : 0;
      }
    } finally {
      await house.close();
      removeHouse(house.dir);
    }
  } else if (command === 'reset') {
    if (!fs.existsSync(dir)) console.log('Nothing to reset.');
    else {
      const running = await request(address(), '/status').then(() => true, () => false);
      if (running) throw new Error('the house is still running; press Ctrl+C in its window first');
      removeHouse(dir);
      console.log('Removed ' + dir);
    }
  } else {
    console.error(USAGE);
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
