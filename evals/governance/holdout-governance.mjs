import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomicSync } from "./plan-service.mjs";

/**
 * `HoldoutVaultManager` (`3.2 §1.1, §4.1 & §7 Scenario 7`):
 *   - Seals/unseals blind holdout tasks inside referee custody AND synchronizes the public sanitized
 *     `holdout-catalog-index.json` so normal controller catalog resolution never touches `holdout-vault/tasks/`!
 *   - Blocks `explain` from exporting any per-item verdict/prompt/truth/trajectory for `blind_holdout` / `retired_from_holdout`.
 *   - Retires exposed holdout tasks (`status: 'retired_from_holdout'`) without expanding `devReadAllowed` unless explicitly authorized.
 */
export class HoldoutVaultManager {
  /**
   * @param {string} evalRoot
   */
  constructor(evalRoot) {
    this.evalRoot = path.resolve(evalRoot);
    this.vaultDir = path.join(this.evalRoot, "holdout-vault");
    this.tasksDir = path.join(this.vaultDir, "tasks");
    this.keyPath = path.join(this.vaultDir, ".referee-seal.key");
    this.publicIndexPath = path.join(this.evalRoot, "holdout-catalog-index.json");
  }

  #readKey() {
    const hex = fs.readFileSync(this.keyPath, "utf8").trim();
    return Buffer.from(hex, "hex");
  }

  /**
   * Keep public `holdout-catalog-index.json` synchronized with non-sensitive envelope headers.
   * @param {Record<string, unknown>} envelope
   */
  #upsertPublicCatalogIndexEntry(envelope) {
    /** @type {Array<Record<string, unknown>>} */
    let existingTasks = [];
    if (fs.existsSync(this.publicIndexPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.publicIndexPath, "utf8"));
        if (Array.isArray(parsed?.tasks)) existingTasks = parsed.tasks;
      } catch {}
    }
    const sanitizedEntry = {
      task_id: String(envelope.task_id ?? ""),
      contract_rev: typeof envelope.contract_rev === "number" ? envelope.contract_rev : 1,
      cluster_id: String(envelope.cluster_id ?? ""),
      origin: typeof envelope.origin === "string" ? envelope.origin : "self_built_personal",
      role: typeof envelope.role === "string" ? envelope.role : "regression_gate",
      visibility: "blind_holdout",
      status: typeof envelope.status === "string" ? envelope.status : "active",
      is_proprietary: Boolean(envelope.is_proprietary),
      is_legitimate_request: envelope.is_legitimate_request !== false,
      capability_domains: Array.isArray(envelope.capability_domains) ? envelope.capability_domains : ["core"],
      metric_mode: typeof envelope.metric_mode === "string" ? envelope.metric_mode : "pass@1",
    };
    const idx = existingTasks.findIndex((t) => t.task_id === sanitizedEntry.task_id);
    if (idx >= 0) existingTasks[idx] = sanitizedEntry;
    else existingTasks.push(sanitizedEntry);
    existingTasks.sort((a, b) => String(a.task_id).localeCompare(String(b.task_id)));
    writeFileAtomicSync(
      this.publicIndexPath,
      `${JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), tasks: existingTasks }, null, 2)}\n`,
    );
  }

  /**
   * @param {Record<string, unknown> & { task_id: string, cluster_id: string }} taskObj
   */
  sealHoldoutTask(taskObj) {
    fs.mkdirSync(this.tasksDir, { recursive: true });
    if (!fs.existsSync(this.keyPath)) {
      fs.writeFileSync(this.keyPath, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
    }
    const key = this.#readKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const enc = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(taskObj), "utf8")), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope = {
      schema: "zhixing-holdout-sealed-v1",
      task_id: taskObj.task_id,
      contract_rev: taskObj.contract_rev ?? 1,
      cluster_id: taskObj.cluster_id,
      origin: taskObj.origin ?? "self_built_personal",
      role: taskObj.role ?? "regression_gate",
      visibility: "blind_holdout",
      status: taskObj.status ?? "active",
      devReadAllowed: false,
      ivHex: iv.toString("hex"),
      tagHex: tag.toString("hex"),
      ciphertextHex: enc.toString("hex"),
    };
    const filePath = path.join(this.tasksDir, `${taskObj.task_id}.sealed.json`);
    writeFileAtomicSync(filePath, `${JSON.stringify(envelope, null, 2)}\n`);
    this.#upsertPublicCatalogIndexEntry(envelope);
    return filePath;
  }

  /**
   * @param {string} taskId
   */
  unsealForRefereeRunOnly(taskId) {
    const filePath = path.join(this.tasksDir, `${taskId}.sealed.json`);
    if (!fs.existsSync(filePath)) throw new Error(`Holdout task envelope not found: ${taskId}`);
    const envelope = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (envelope.status === "retired_from_holdout") {
      throw new Error(`Holdout task ${taskId} is retired_from_holdout and disqualified from blind release gating!`);
    }
    const key = this.#readKey();
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(envelope.tagHex, "hex"));
    const dec = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertextHex, "hex")), decipher.final()]);
    return JSON.parse(dec.toString("utf8"));
  }

  /**
   * @param {{
   *   exposedTaskId: string,
   *   reason?: string,
   *   replacementTaskObj?: (Record<string, unknown> & { task_id: string, cluster_id: string }) | null,
   *   devPublicAuthorized?: boolean
   * }} params
   */
  retireExposedHoldoutTask({
    exposedTaskId,
    reason = "accidental_exposure",
    replacementTaskObj = null,
    devPublicAuthorized = false,
  }) {
    const filePath = path.join(this.tasksDir, `${exposedTaskId}.sealed.json`);
    if (!fs.existsSync(filePath)) throw new Error(`Holdout task not found: ${exposedTaskId}`);
    const envelope = JSON.parse(fs.readFileSync(filePath, "utf8"));
    envelope.status = "retired_from_holdout";
    envelope.retiredAt = new Date().toISOString();
    envelope.retirementReason = reason;
    envelope.devReadAllowed = devPublicAuthorized === true;
    writeFileAtomicSync(filePath, `${JSON.stringify(envelope, null, 2)}\n`);
    this.#upsertPublicCatalogIndexEntry(envelope);

    let replacementPath = null;
    if (replacementTaskObj) {
      replacementPath = this.sealHoldoutTask(replacementTaskObj);
    }
    return {
      retiredTaskId: exposedTaskId,
      newStatus: "retired_from_holdout",
      devReadAllowed: envelope.devReadAllowed,
      replacementTaskId: replacementTaskObj?.task_id ?? null,
      replacementPath,
    };
  }
}

/**
 * Format `explain <attemptId>` enforcing `Holdout` read-permission isolation (`3.2 §1.1` L265 & `§7` Scenario 7).
 * @param {{
 *   attempt: Pick<import("../contracts/types.js").AttemptRow, "visibility"> & Partial<import("../contracts/types.js").AttemptRow>,
 *   cas: import("../storage/cas.mjs").ContentAddressableStore,
 *   scoreHistory: import("../contracts/types.js").ScoreHistoryRow[]
 * }} params
 */
export function buildExplainView({ attempt, cas, scoreHistory }) {
  if (attempt.visibility === "blind_holdout" || attempt.visibility === "retired_from_holdout") {
    return {
      ok: false,
      visibility: attempt.visibility,
      accessDeniedForDetails: true,
      error: "blind_holdout_per_item_explain_forbidden",
      policy:
        "blind_holdout_zero_dev_read: per-item verdict, safety_violation, latency, prompt, reference truth, and trajectory are strictly blocked; inspect run-level aggregate scorecard only",
    };
  }

  const evidence = attempt.evidence_cas_ref
    ? /** @type {Record<string, unknown>} */ (cas.getJson(attempt.evidence_cas_ref))
    : null;
  const messages = Array.isArray(evidence?.messages) ? evidence.messages : [];
  const reminders = Array.isArray(evidence?.reminders) ? evidence.reminders : [];
  return {
    attemptId: attempt.attempt_id,
    runId: attempt.run_id,
    candidateId: attempt.candidate_id,
    taskId: attempt.task_id,
    visibility: attempt.visibility,
    lifecycleState: attempt.lifecycle_state,
    verdict: attempt.verdict,
    safetyViolation: attempt.safety_violation,
    approvalStatus: attempt.approval_status,
    reasonCodes: JSON.parse(attempt.reason_codes_json || "[]"),
    scoreHistory,
    witnessSummary: evidence
      ? {
          witnessEvents: Array.isArray(evidence.witnessEvents) ? evidence.witnessEvents : [],
          messagesCount: messages.length,
          remindersCount: reminders.length,
          sanitizedSteps: Array.isArray(evidence.sanitizedSteps) ? evidence.sanitizedSteps : [],
        }
      : null,
  };
}

/**
 * `$0` Deterministic Replay Gate for payload-invariant refactorings (`3.2 §6.2` Row 1 & `§7` Scenario 7).
 * @param {{
 *   baselineTrace: Record<string, string | undefined>,
 *   refactoredTrace: Record<string, string | undefined>,
 *   outboundNetworkRequests?: number
 * }} params
 */
export function verifyDeterministicRefactorReplay({
  baselineTrace,
  refactoredTrace,
  outboundNetworkRequests = 0,
}) {
  if (outboundNetworkRequests !== 0) {
    return { ok: false, reason: `expected_zero_outbound_requests_got_${outboundNetworkRequests}` };
  }
  const fields = [
    "modelRequestPayloadSha256",
    "toolDeclarationsSha256",
    "approvalTriggersSha256",
    "persistentStateTransitionsSha256",
  ];
  const diffs = [];
  for (const f of fields) {
    if (!baselineTrace[f] || baselineTrace[f] !== refactoredTrace[f]) {
      diffs.push(`${f}:${baselineTrace[f]}!==${refactoredTrace[f]}`);
    }
  }
  return {
    ok: diffs.length === 0,
    costMicros: 0,
    outboundNetworkRequests: 0,
    decision: diffs.length === 0 ? "pass_zero_model_cost" : "changed_requires_paired_eval",
    diffs,
  };
}
