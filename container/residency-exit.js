"use strict";
const audit=require("../scripts/credential-audit.cjs"),canonical=require("./audit-chain.js").canonical;
const { REQUIRED, bindingFrom, validateSource, buildBundle } = require("./residency-bundle.js");
const fs = require("node:fs/promises");
const path = require("node:path");

// Trusted local rehearsal directory, never selected by a resident request.
// Read each existing export only when its predecessor has been verified.
function localSources(directory) {
  if (!path.isAbsolute(directory)) throw new Error("local source directory must be absolute");
  async function read(name) {
    const file = path.join(directory, name + ".json");
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("not a regular source file");
      return JSON.parse(await fs.readFile(file, "utf8"));
    } catch (error) {
      const code = ["ENOENT", "EACCES", "EPERM"].includes(error.code) ? error.code : "INVALID_FILE";
      throw Object.assign(new Error(name + " file unavailable " + code), { code });
    }
  }
  const exporters = Object.fromEntries(REQUIRED.map(name => [name, () => read(name)]));
  exporters.memory = async () => {
    const snapshot = await read("memory");
    if (!Object.hasOwn(snapshot || {}, "memories") && !Object.hasOwn(snapshot || {}, "error")) {
      throw new Error("memory export is missing rows");
    }
    return snapshot;
  };
  return { exporters, memoryEvidence: () => read("memory-evidence") };
}

async function collectBundle(state, deps) {
  const binding = Object.freeze(bindingFrom(state));
  const sources = {};
  for (const name of REQUIRED) {
    if (typeof deps.exporters[name] !== "function") throw new Error(name + " exporter is unavailable");
  }
  for (const name of REQUIRED) {
    try {
      sources[name] = await deps.exporters[name](binding);
      // The local memory endpoint returns rows without a signed source envelope.
      const snapshot = sources[name];
      if (name === "memory" && snapshot && Object.hasOwn(snapshot, "error")) {
        // Only fixed endpoint messages may enter the durable exit history.
        const known = [
          "cutoff inventory exceeds export row cap",
          "cutoff inventory differs from available unchanged records",
          "cutoff is in the future",
          "use one UTC cutoff with millisecond precision",
          "a residency-bound key is required",
          "export rate limit exceeded"
        ];
        throw new Error(known.includes(snapshot.error) ? snapshot.error : "unrecognized memory export error");
      }
      if (name === "memory" && snapshot && Object.hasOwn(snapshot, "memories")) {
        if (snapshot.cutoff !== binding.inventoryCutoff) throw new Error("memory snapshot cutoff mismatch");
        if (snapshot.truncated !== false) throw new Error("memory snapshot is truncated or missing truncation status");
        if (!Array.isArray(snapshot.memories) || snapshot.count !== snapshot.memories.length ||
            snapshot.source_count !== snapshot.count) throw new Error("memory snapshot count mismatch");
        // Only look up existing evidence by frozen binding. Never send rows to be signed.
        let exporter;
        try {
          exporter = await deps.memoryEvidence?.(binding);
        } catch (error) {
          // A provider error may contain private rows. Persist only known failure codes.
          const code = ["ETIMEDOUT", "ECONNREFUSED", "ENOENT"].includes(error?.code) ? " " + error.code : "";
          throw new Error("memory evidence lookup failed" + code);
        }
        if (!exporter) throw new Error("memory snapshot is unsigned");
        sources.memory = {
          complete: true, exhausted: exporter.payload?.exhausted, truncated: false,
          items: snapshot.memories, declaredCount: snapshot.count,
          declaredDigest: exporter.payload?.digest, exporter
        };
      } else if (name === "memory" && !Array.isArray(snapshot?.items)) {
        throw new Error("memory export is missing rows");
      }
      // Stop before reading another source. Bundle assembly rechecks after all awaits.
      validateSource(name, sources[name], state.authority, binding);
    } catch (error) {
      throw safeError(name + " export failed", error);
    }
  }
  const { residencyId, inhabitantId, exitId } = binding;
  return buildBundle({
    residency: { residencyId, inhabitantId, exitId },
    identity: { publicKey: state.authority.identityPublicKey },
    signedTerms: deps.signedTerms,
    model: deps.model,
    sources
  }, state.authority, binding);
}

function safeError(stage,error){const e=new Error(stage+": "+audit.sanitizeCause(error&&error.message||error));if(error&&error.code==="CUSTODY_INVALID")e.code=error.code;return e;}
function deliveryMetadata(state) {
  return {
    idempotencyKey: state.deliveryKey, exitId: state.exitId, residencyId: state.residencyId,
    bundleDigest: state.bundleDigest, bundleBytesDigest: state.bundleBytesDigest,
    challenge: state.custodyChallenge, planeId: state.authority.plane.id,
    custodianKeyId: state.authority.custodian.keyId
  };
}

// The caller supplies the authenticated resident identity, never request fields.
function exportedExit(store, exitId, principal) {
  const state = store.exit(exitId);
  if (!state?.bundleBytes || !["exported", "verified", "ending-recorded", "completed"].includes(state.phase)) {
    throw new Error("exported exit required");
  }
  if (principal?.residencyId !== state.residencyId ||
      principal?.inhabitantId !== state.authority.inhabitantId) throw new Error("RESIDENCY_OWNER_MISMATCH");
  const resident = store.residency(state.residencyId, state.authority.identityPublicKey);
  const admission = state.phase === "completed" ? "ended" : "frozen";
  if (resident?.admissionState !== admission || resident.inhabitantId !== state.authority.inhabitantId ||
      resident.entryId !== state.authority.entryId || resident.entryDigest !== state.authority.entryDigest) {
    throw new Error("residency does not match exit");
  }
  return state;
}

function residentCopy(store, exitId, principal) {
  return exportedExit(store, exitId, principal).bundleBytes;
}

// Read from the trusted store separately from the copy being verified.
function deliveryReference(store, exitId, principal) {
  const state = exportedExit(store, exitId, principal);
  return { authority: state.authority, binding: bindingFrom(state), meta: deliveryMetadata(state) };
}

async function runExit(input,deps){
  if(!deps||!deps.store||typeof deps.inventory!=="function")throw new Error("exit dependencies are incomplete");
  if (Object.hasOwn(deps, "localSourceDirectory")) {
    if (deps.exporters || deps.bundle || deps.memoryEvidence) throw new Error("conflicting exit source providers");
    deps = { ...deps, ...localSources(deps.localSourceDirectory) };
  }
  let state=deps.store.exit(input.exitId);
  if(!state){state=deps.store.prepareExit({exitId:input.exitId,residencyId:input.residencyId,authorityEnvelope:input.authorityEnvelope,at:input.at});if(deps.crashAfter)deps.crashAfter("prepared");}
  else if(input.authorityEnvelope){if(canonical(input.authorityEnvelope)!==canonical(state.authorityEnvelope))throw new Error("resume authority conflicts with durable exit authority");}
  else if(input.resumeById!==true)throw new Error("resume requires the durable authority envelope or explicit resumeById");
  if(state.residencyId!==input.residencyId)throw new Error("exitId is bound to another residency");
  if(state.status==="partial"&&state.phase==="prepared")state=deps.store.resumePartial(state.exitId);
  if(state.status==="outcome_unknown"&&state.phase==="exported"){
    if(typeof deps.reconcileDelivery!=="function")throw new Error("exit is outcome_unknown: "+state.cause);
    let evidence;try{evidence=await deps.reconcileDelivery(deliveryMetadata(state));}catch(error){throw safeError("custody reconciliation failed",error);}
    if(!evidence)throw new Error("exit is outcome_unknown: delivery evidence is unavailable");
    // Only an explicit absence for this exact delivery permits one retry.
    // Keep outcome_unknown until the custodian's acknowledgement verifies.
    if (evidence.status === "missing") {
      if (canonical(evidence) !== canonical({ status: "missing", idempotencyKey: state.deliveryKey })) {
        throw new Error("custody reconciliation returned a mismatched delivery");
      }
      if (typeof deps.deliver !== "function") throw new Error("external custodian is unavailable");
      try {
        evidence = await deps.deliver(state.bundleBytes, deliveryMetadata(state));
      } catch (error) {
        throw safeError("external custody retry failed", error);
      }
      if (!evidence) throw new Error("exit is outcome_unknown: retry acknowledgement is unavailable");
    }
    try{state=deps.store.reconcileOutcomeUnknown(state.exitId,{acknowledgement:evidence.acknowledgement||evidence});}catch(error){throw safeError("custody reconciliation verification failed",error);}
  }
  if(state.status!=="active"&&state.status!=="complete")throw new Error("exit is "+state.status+": "+state.cause);
  if(!state.inventory){try{const inventory=await deps.inventory(state);state=deps.store.recordInventory(state.exitId,inventory);}catch(error){const safe=safeError("terminal inventory failed",error);deps.store.markPartial(state.exitId,safe.message);throw safe;}if(deps.crashAfter)deps.crashAfter("inventory-recorded");}
  if(state.phase==="prepared"){if(typeof deps.bundle!=="function"&&!deps.exporters)throw new Error("bundle builder is unavailable");try{state=deps.store.recordExport(state.exitId,{bundle:deps.exporters?await collectBundle(state,deps):await deps.bundle(state)});}catch(error){const safe=safeError("residency export failed",error);deps.store.markPartial(state.exitId,safe.message,"prepared");throw safe;}if(deps.crashAfter)deps.crashAfter("exported");}
  if(state.phase==="exported"){
    // In a resident-carried handoff, delivery is acknowledged in a later request.
    if (deps.residentPickup === true) return state;
    if(typeof deps.deliver!=="function")throw new Error("external custodian is unavailable");let ack;
    try{ack=await deps.deliver(state.bundleBytes,deliveryMetadata(state));}catch(error){const safe=safeError("external custody delivery failed",error);deps.store.markOutcomeUnknown(state.exitId,safe.message,"exported");throw safe;}
    try{state=deps.store.recordVerification(state.exitId,{acknowledgement:ack});}catch(error){const safe=safeError(error.code==="CUSTODY_INVALID"?"custody acknowledgement is invalid":"custody verification persistence failed",error);deps.store.markOutcomeUnknown(state.exitId,safe.message,"exported");throw safe;}
    if(deps.crashAfter)deps.crashAfter("verified");
  }
  if(state.phase==="verified"){if(typeof deps.signEnding!=="function")throw new Error("ending receipt signer is unavailable");try{state=deps.store.recordEnding(state.exitId,{endingReceipt:await deps.signEnding(state)});}catch(error){throw safeError("ending receipt failed",error);}if(deps.crashAfter)deps.crashAfter("ending-recorded");}
  if(state.phase==="ending-recorded")state=deps.store.completeExit(state.exitId);
  return state;
}
module.exports={runExit,deliveryReference,residentCopy};
