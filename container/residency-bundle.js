"use strict";
const crypto=require("node:crypto"),chain=require("./audit-chain.js"),audit=require("../scripts/credential-audit.cjs");
const REQUIRED=Object.freeze(["memory","record","commitments","receipts"]),HEX=/^[a-f0-9]{64}$/;
function object(v,label){if(!v||typeof v!=="object"||Array.isArray(v))throw new Error(label+" is required");return v;}
function exact(v,keys,label){object(v,label);if(chain.canonical(Object.keys(v).sort())!==chain.canonical([...keys].sort()))throw new Error(label+" schema is invalid");return v;}
function publicKey(pem,label){try{const key=crypto.createPublicKey(pem);if(key.asymmetricKeyType!=="ed25519")throw new Error();return key;}catch{throw new Error(label+" must be an Ed25519 public key");}}
function keyBinding(v,label){exact(v,["keyId","publicKey"],label);publicKey(v.publicKey,label+" public key");if(v.keyId!==chain.keyIdOf(v.publicKey))throw new Error(label+" keyId does not match public key");}
function validateAuthority(a){exact(a,["schema","version","entryId","entryDigest","residencyId","inhabitantId","identityPublicKey","terms","plane","custodian","sources","sequence","issuedAt","expiresAt"],"authority");if(a.schema!=="agenthost.residency-authority.v1"||a.version!==1||!a.entryId||!a.residencyId||!a.inhabitantId||!Number.isSafeInteger(a.sequence)||a.sequence<1||!HEX.test(a.entryDigest))throw new Error("authority is invalid");publicKey(a.identityPublicKey,"identity key");exact(a.terms,["version","digest"],"authority terms");if(a.terms.version!==1||!HEX.test(a.terms.digest))throw new Error("authority terms are invalid");exact(a.plane,["id","keyId","publicKey"],"plane");if(!a.plane.id)throw new Error("plane id is required");keyBinding({keyId:a.plane.keyId,publicKey:a.plane.publicKey},"plane");keyBinding(a.custodian,"custodian");exact(a.sources,REQUIRED,"authority sources");for(const name of REQUIRED){exact(a.sources[name],["keyId","publicKey","anchor"],name+" exporter");if(!a.sources[name].anchor)throw new Error(name+" exporter anchor is required");keyBinding({keyId:a.sources[name].keyId,publicKey:a.sources[name].publicKey},name+" exporter");}if(!Number.isFinite(Date.parse(a.issuedAt))||!Number.isFinite(Date.parse(a.expiresAt))||Date.parse(a.expiresAt)<=Date.parse(a.issuedAt))throw new Error("authority time bounds are invalid");return a;}
function validateBinding(b,a){exact(b,["exitId","residencyId","inhabitantId","entryId","entryDigest","inventoryDigest","inventoryCutoff","inventoryIssuedAt","inventorySequence","planeId","authorityVersion","authoritySequence","authorityDigest","exportChallenge"],"export binding");if(!b.exitId||b.residencyId!==a.residencyId||b.inhabitantId!==a.inhabitantId||b.entryId!==a.entryId||b.entryDigest!==a.entryDigest||!HEX.test(b.inventoryDigest)||!Number.isFinite(Date.parse(b.inventoryCutoff))||!Number.isFinite(Date.parse(b.inventoryIssuedAt))||Date.parse(b.inventoryIssuedAt)<Date.parse(b.inventoryCutoff)||!Number.isSafeInteger(b.inventorySequence)||b.inventorySequence<=a.sequence||b.planeId!==a.plane.id||b.authorityVersion!==a.version||b.authoritySequence!==a.sequence||b.authorityDigest!==chain.payloadDigest(a)||!/^[A-Za-z0-9_-]{43}$/.test(b.exportChallenge))throw new Error("export binding is invalid");return b;}
function clean(v){if(audit.credentialIssue(v))throw new Error("bundle contains credential material");if(Array.isArray(v))return v.map(clean);if(v&&typeof v==="object")return Object.fromEntries(Object.keys(v).sort().map(k=>[k,clean(v[k])]));return v;}
function byteSort(values){return[...values].sort((a,b)=>Buffer.compare(Buffer.from(chain.canonical(a)),Buffer.from(chain.canonical(b))));}
function validateTerms(terms,a,key){exact(terms,["algorithm","digest","payload","signature"],"signed terms");exact(terms.payload,["schema","version","digest"],"signed terms payload");if(terms.algorithm!=="ed25519"||terms.payload.schema!=="agenthost.residency-terms.v1"||terms.payload.version!==a.terms.version||terms.payload.digest!==a.terms.digest||terms.digest!==chain.payloadDigest(terms.payload)||!chain.verifyPayload(key,terms.payload,terms.signature))throw new Error("signed terms do not match authority");}
function exporterPayload(name,count,digest,a,b,source,issuedAt,sequence){return{schema:"agenthost.residency-source-export.v1",source:name,count,digest,exhausted:true,anchor:source.anchor,keyId:source.keyId,exitId:b.exitId,residencyId:b.residencyId,inhabitantId:b.inhabitantId,entryId:b.entryId,entryDigest:b.entryDigest,inventoryDigest:b.inventoryDigest,inventoryCutoff:b.inventoryCutoff,inventoryIssuedAt:b.inventoryIssuedAt,inventorySequence:b.inventorySequence,planeId:b.planeId,authorityVersion:b.authorityVersion,authoritySequence:b.authoritySequence,authorityDigest:b.authorityDigest,exportChallenge:b.exportChallenge,issuedAt,sequence};}
const FILTERED_SOURCE = "agenthost.residency-source-export.v2";
function signFilteredSource(options) {
  const { name, items, readers } = options;
  if (!REQUIRED.includes(name) || !Array.isArray(items)) throw new Error("invalid source export");
  const filtered = require("./residency-export-filter.js").filterExport(items, readers);
  return signAfterFilter(options, filtered);
}

async function signFilteredSourceAsync(options) {
  const { name, items, readers } = options;
  if (!REQUIRED.includes(name) || !Array.isArray(items)) throw new Error("invalid source export");
  const filtered = await require("./residency-export-filter.js").filterExportAsync(items, readers);
  return signAfterFilter(options, filtered);
}

function signAfterFilter({ name, items, authority, binding, issuedAt, sequence, sign }, filtered) {
  validateBinding(binding, validateAuthority(authority));
  // This exact public notice is fixed by the verifier, never supplied by the host.
  if (name === "commitments" && authority.sources[name].anchor === NO_COMMITMENTS_REGISTER &&
      items.length === 1 && items[0] === COMMITMENTS_DISCLOSURE) {
    filtered = { items: [COMMITMENTS_DISCLOSURE], report: { ...filtered.report, withheld: [] } };
  }
  const sorted = byteSort(filtered.items);
  const digest = chain.payloadDigest(sorted);
  const payload = exporterPayload(name, sorted.length, digest, authority, binding,
    authority.sources[name], issuedAt, sequence);
  clean(payload);
  clean(filtered.report);
  const exporter = sign({ ...payload, schema: FILTERED_SOURCE, filter: filtered.report });
  const source = { complete: true, exhausted: true, truncated: false, declaredCount: sorted.length,
    declaredDigest: digest, items: sorted, exporter };
  validateSource(name, source, authority, binding);
  return source;
}

function validateFilter(report) {
  exact(report, ["withheld", "unchecked"], "source filter");
  const validName = name => typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(name);
  if (!Array.isArray(report.unchecked) || !report.unchecked.every(validName) ||
      !Array.isArray(report.withheld) || !report.withheld.every(row =>
        row && Object.keys(row).length === 2 && validName(row.name) &&
        Number.isSafeInteger(row.count) && row.count > 0)) throw new Error("invalid source filter");
}

// Filtered items are bound to their approved exporter by signature and digest.
// Retain the legacy scanner on every other field and on all v1 source items.
function cleanManifest(manifest) {
  const sources = Object.create(null);
  const filtered = new Map();
  for (const [name, source] of Object.entries(manifest.sources)) {
    if (source?.exporter?.payload?.schema === FILTERED_SOURCE) {
      filtered.set(name, source.items);
      sources[name] = { ...source, items: [] };
    } else sources[name] = source;
  }
  const result = clean({ ...manifest, sources });
  for (const [name, items] of filtered) result.sources[name].items = items;
  return result;
}

const NO_COMMITMENTS_REGISTER = "no-commitments-register-v1";
const COMMITMENTS_DISCLOSURE = "This house keeps no commitments register. Commitments were not checked.";
function verifyExporter(name,envelope,count,digest,a,b){
  if (name === "commitments" && a.sources[name].anchor === NO_COMMITMENTS_REGISTER &&
      (count !== 1 || digest !== chain.payloadDigest([COMMITMENTS_DISCLOSURE]))) {
    throw new Error("commitments disclosure required");
  }
  exact(envelope,["algorithm","digest","keyId","payload","signature"],name+" exporter envelope");const source=a.sources[name],filtered=envelope.payload?.schema===FILTERED_SOURCE,p=exact(envelope.payload,[...(filtered?["filter"]:[]),"schema","source","count","digest","exhausted","anchor","keyId","exitId","residencyId","inhabitantId","entryId","entryDigest","inventoryDigest","inventoryCutoff","inventoryIssuedAt","inventorySequence","planeId","authorityVersion","authoritySequence","authorityDigest","exportChallenge","issuedAt","sequence"],name+" exporter payload");if(envelope.algorithm!=="ed25519")throw new Error(name+" exporter algorithm is invalid");if(envelope.keyId!==source.keyId)throw new Error(name+" exporter keyId is invalid");const issued=Date.parse(p.issuedAt);if(!Number.isSafeInteger(p.sequence)||p.sequence<=b.inventorySequence||!Number.isFinite(issued)||issued<Date.parse(b.inventoryIssuedAt)||issued<Date.parse(a.issuedAt)||issued>Date.parse(a.expiresAt))throw new Error(name+" exporter order/time is invalid");const expected=exporterPayload(name,count,digest,a,b,source,p.issuedAt,p.sequence);
  if (filtered) {
    validateFilter(p.filter);
    expected.schema = FILTERED_SOURCE;
    expected.filter = p.filter;
  }
  if(chain.canonical(p)!==chain.canonical(expected))throw new Error(name+" exporter binding is invalid");if(envelope.digest!==chain.payloadDigest(p))throw new Error(name+" exporter digest is invalid");if(!chain.verifyPayload(source.publicKey,p,envelope.signature))throw new Error(name+" exporter signature is invalid");}
function validateSource(name, s, authority, binding) {
  if (!s || s.complete !== true || s.exhausted !== true || s.truncated === true ||
      !Array.isArray(s.items) || s.declaredCount !== s.items.length) {
    throw new Error(name + " source is incomplete, truncated, or count-mismatched");
  }
  const items = byteSort(s.exporter?.payload?.schema === FILTERED_SOURCE ? s.items : clean(s.items)), digest = chain.payloadDigest(items);
  if (s.declaredDigest !== digest) throw new Error(name + " source digest evidence does not match");
  verifyExporter(name, s.exporter, items.length, digest, authority, binding);
  return { complete: true, exhausted: true, truncated: false, count: items.length, digest, items, exporter: s.exporter };
}
function buildBundle(input,authoritative,binding){const a=validateAuthority(authoritative),b=validateBinding(binding,a),v=object(input,"bundle input"),r=exact(v.residency,["residencyId","inhabitantId","exitId"],"residency");if(r.residencyId!==a.residencyId||r.inhabitantId!==a.inhabitantId||r.exitId!==b.exitId)throw new Error("residency identity does not match authority");const identity=exact(v.identity,["publicKey"],"identity");if(identity.publicKey!==a.identityPublicKey)throw new Error("identity key does not match authority");validateTerms(v.signedTerms,a,identity.publicKey);const model=exact(v.model,["provider","name"],"model");if(!model.provider||!model.name)throw new Error("model is incomplete");const sources={};for(const name of REQUIRED){const s=v.sources&&v.sources[name];sources[name]=validateSource(name,s,a,b);}const manifest=cleanManifest({schema:"agenthost.residency-bundle.v1",residency:r,authorityDigest:chain.payloadDigest(a),identity,signedTerms:v.signedTerms,model,sources});return{algorithm:"sha256",digest:chain.payloadDigest(manifest),manifest};}
function verifyBundle(bundle,authoritative,binding){try{const a=validateAuthority(authoritative),b=validateBinding(binding,a);exact(bundle,["algorithm","digest","manifest"],"bundle");if(bundle.algorithm!=="sha256"||bundle.digest!==chain.payloadDigest(bundle.manifest))throw new Error("bundle digest does not match");const m=cleanManifest(bundle.manifest);exact(m,["schema","residency","authorityDigest","identity","signedTerms","model","sources"],"bundle manifest");exact(m.residency,["residencyId","inhabitantId","exitId"],"bundle residency");exact(m.identity,["publicKey"],"bundle identity");exact(m.model,["provider","name"],"model");exact(m.sources,REQUIRED,"bundle sources");if(m.schema!=="agenthost.residency-bundle.v1"||m.residency.residencyId!==a.residencyId||m.residency.inhabitantId!==a.inhabitantId||m.residency.exitId!==b.exitId||m.authorityDigest!==chain.payloadDigest(a)||m.identity.publicKey!==a.identityPublicKey||!m.model.provider||!m.model.name)throw new Error("bundle does not match authority");validateTerms(m.signedTerms,a,m.identity.publicKey);for(const name of REQUIRED){const s=exact(m.sources[name],["complete","exhausted","truncated","count","digest","items","exporter"],name+" source"),sorted=byteSort(s.items);if(s.complete!==true||s.exhausted!==true||s.truncated!==false||!Array.isArray(s.items)||s.count!==s.items.length||s.digest!==chain.payloadDigest(s.items)||chain.canonical(sorted)!==chain.canonical(s.items))throw new Error(name+" source evidence does not verify");verifyExporter(name,s.exporter,s.count,s.digest,a,b);}return{ok:true};}catch(e){return{ok:false,cause:String(e.message||e)};}}
function bindingFrom(state){return{exitId:state.exitId,residencyId:state.residencyId,inhabitantId:state.authority.inhabitantId,entryId:state.authority.entryId,entryDigest:state.authority.entryDigest,inventoryDigest:state.inventoryDigest,inventoryCutoff:state.inventoryCutoff,inventoryIssuedAt:state.inventory.payload.issuedAt,inventorySequence:state.inventory.payload.sequence,planeId:state.authority.plane.id,authorityVersion:state.authority.version,authoritySequence:state.authority.sequence,authorityDigest:chain.payloadDigest(state.authority),exportChallenge:state.exportChallenge};}
// Apply only when issuing a new exit authority. Existing signed dates remain binding.
function exitAuthorityWindow(issuedAt) {
  const start = Date.parse(issuedAt);
  if (!Number.isFinite(start)) throw new Error("exit authority issue time is invalid");
  // Allow a day between signing and preparation, which requires 365 days remaining.
  return { issuedAt: new Date(start).toISOString(), expiresAt: new Date(start + 366 * 86400000).toISOString() };
}
module.exports={signFilteredSource,signFilteredSourceAsync,NO_COMMITMENTS_REGISTER,COMMITMENTS_DISCLOSURE,REQUIRED,exitAuthorityWindow,bindingFrom,validateAuthority,validateBinding,validateSource,buildBundle,verifyBundle};
