"use strict";

const { isSecretKeyName } = require("../scripts/credential-audit.cjs");
const { Worker, parentPort, workerData } = require("node:worker_threads");

// Gate-only readers supply named values. They return an empty map for an
// absent file and must throw for an unreadable or malformed source.
function prepareInventory(readers) {
  const patterns = new Map(), unchecked = new Set();
  function inventory(label, read) {
    try {
      const values = read();
      if (!values || typeof values !== "object" || Array.isArray(values) ||
          ![Object.prototype, null].includes(Object.getPrototypeOf(values))) throw new Error();
      for (const [name, value] of Object.entries(values)) {
        if (label === "environment" && !isSecretKeyName(name)) continue;
        if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(name) || typeof value !== "string") throw new Error();
        if (!value) continue;
        // Arbitrary box settings can contain prose. Preserve ordinary words
        // unless the field identifies a credential. Keep opaque values covered.
        if (label === "box" && !isSecretKeyName(name) && !/(?:^|_)(?:KEY|PASS|PIN|AUTH)$/i.test(name) &&
            /^\p{L}{1,24}$/u.test(value)) continue;
        if (value.length < 8) { unchecked.add(name); continue; }
        const bytes = Buffer.from(value);
        const hex = bytes.toString("hex");
        for (const text of [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1),
          bytes.toString("base64"), bytes.toString("base64url"), hex, hex.toUpperCase()]) {
          if (!patterns.has(text)) patterns.set(text, name);
        }
      }
    } catch {
      throw new Error("export inventory unavailable: " + label);
    }
  }
  inventory("box", () => {
    const loaded = readers.readBoxSecretsFile();
    return loaded?.ok === true ? loaded.secrets : null;
  });
  inventory("adapters", () => readers.readAdapterCredentials());
  inventory("engines", () => readers.readEngineCredentials());
  inventory("environment", () => readers.env);
  return { patterns, unchecked, enginePrints: readers.enginePrints };
}

function scan(items, { patterns, unchecked, enginePrints }) {
  const counts = new Map();
  const linked = enginePrints && require("./residency-engine-inventory.js").matcher(enginePrints, unchecked);

  const ordered = [...patterns.keys()].sort((a, b) => b.length - a.length);
  if (ordered.some(value => [...patterns.values()].some(name => name.includes(value)))) {
    throw new Error("export withholding names overlap protected values");
  }
  function redact(text) {
    // Basic encodes the username and password together, so the password's
    // standalone encoding need not appear anywhere in the header.
    text = text.replace(/\bBasic[ \t]+([A-Za-z0-9+/]+={0,2})/gi, (header, encoded) => {
      const decoded = Buffer.from(encoded, "base64").toString("utf8");
      const match = ordered.find(value => decoded.includes(value));
      if (!match) return header;
      const name = patterns.get(match);
      counts.set(name, (counts.get(name) || 0) + 1);
      return "[withheld " + name + "]";
    });
    let cursor = 0, result = "";
    while (cursor < text.length) {
      let at = -1, match;
      for (const value of ordered) {
        const index = text.indexOf(value, cursor);
        if (index !== -1 && (at === -1 || index < at)) { at = index; match = value; }
      }
      const engine = linked?.(text, cursor, at === -1 ? text.length : at);
      const useEngine = engine && (at === -1 || engine.at < at || engine.length > match.length);
      if (useEngine) at = engine.at;
      if (at === -1) break;
      const name = useEngine ? engine.name : patterns.get(match);
      counts.set(name, (counts.get(name) || 0) + 1);
      result += text.slice(cursor, at) + "[withheld " + name + "]";
      cursor = at + (useEngine ? engine.length : match.length);
    }
    return result + text.slice(cursor);
  }
  function visit(value) {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map(visit);
    if (value === null || typeof value === "boolean" || Number.isFinite(value)) return value;
    if (!value || typeof value !== "object" ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("invalid export value");
    const fields = Object.entries(value).map(([name, item]) => [redact(name), visit(item)]);
    const output = Object.fromEntries(fields);
    if (Object.keys(output).length !== fields.length) throw new Error("withheld fields would collide");
    return output;
  }
  const filtered = visit(items);
  const withheld = [...counts.keys()].sort().map(name => ({ name, count: counts.get(name) }));
  const report = { withheld, unchecked: [...unchecked].sort() };
  const serialized = JSON.stringify([filtered, report]);
  if (ordered.some(value => serialized.includes(value)) || linked?.(serialized, 0, serialized.length)) {
    throw new Error("export withholding incomplete");
  }
  return { items: filtered, report };
}

function filterExport(items, readers) {
  return scan(items, prepareInventory(readers));
}

// Keep the readers and signing keys in the gate. A short-lived worker receives
// only the source rows and their comparison data, with no inherited environment.
async function filterExportAsync(items, readers) {
  const inventory = prepareInventory(readers);
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, {
      workerData: { items, inventory }, env: {}, execArgv: []
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error("export filter exited before returning rows (code " + code + ")")));
  });
}

if (require.main === module && parentPort) parentPort.postMessage(scan(workerData.items, workerData.inventory));

module.exports = { filterExport, filterExportAsync };
