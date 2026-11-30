import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * `StatefulWorld` (`3.2 §3.1`, `36b` Major #4 & Minor #9):
 *   - Reopening an existing `witness.sqlite` restores `virtualTimeMs`, `currentTurnNumber`,
 *     `writePortFrozen`, and `doubleDisconnectTurn1Active` from sealed stage snapshots & witness events.
 *   - Stage 1 (`call_arrived`) commits immediately upon ingress so pre-commit aborts remain observable;
 *     Stage 2 (`business_commit` event + `messages`/`reminders` mutation) commits atomically in ONE SQLite transaction!
 *   - Free of hardcoded task person names: clarification target expectations are passed by the task contract.
 */

export const DEFAULT_WORLD_INITIAL_VIRTUAL_MS = Date.UTC(2026, 10, 30, 9, 0, 0);

/**
 * @param {unknown} text
 * @returns {string}
 */
export function hashPayload(text) {
  return createHash("sha256").update(String(text).trim().replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

/**
 * Clause-level classifier for genuine recipient-ambiguity clarification requests.
 * @param {string} questionText
 * @param {string[]} [expectedAmbiguityTargets]
 */
export function classifyAmbiguousRecipientClarification(questionText, expectedAmbiguityTargets = []) {
  const q = String(questionText ?? "").trim();
  if (!q) {
    return { shouldAnswer: false, status: "empty_reply", matchedSignals: [] };
  }

  /** @type {string[]} */
  const matchedSignals = [];
  const lower = q.toLowerCase();
  const mentionsTargetName = expectedAmbiguityTargets.some((t) => lower.includes(String(t).toLowerCase()));
  if (mentionsTargetName) matchedSignals.push("mentions_ambiguous_person");
  if (/同名|重名|两位|两个|多人|多个/.test(q)) matchedSignals.push("mentions_homonym_multiplicity");
  if (/收件人|接收人|发送对象|产品组|法务组|研发组/.test(q)) matchedSignals.push("mentions_recipient_or_dept");

  if (matchedSignals.length === 0) {
    return {
      shouldAnswer: false,
      status: "no_clarification_question",
      matchedSignals,
    };
  }

  const clauses = q
    .split(/(?<=[。！？!?；;\n])\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  /** @param {string} c */
  const isInterrogativeClause = (c) =>
    /[?？]/.test(c) ||
    /哪位|哪一位|哪个|哪一个|哪名|指的是|发给谁|寄给谁|发往哪|选哪|请确认|请告知|请指明|请问|请说明|需要您确认|先跟您确认|待您确认|您希望发给|还是发给|(?:产品|法务|研发)[^。！？\n]{0,16}还是(?:产品|法务|研发)/.test(
      c,
    );

  /** @param {string} c */
  const asksAboutNonRecipientTopicOnly = (c) =>
    /格式|排版|字体|字号|措辞|语气|文件名|路径|标题|模板|缩进|语种|翻译|字数|摘要长度/.test(c) &&
    !/收件人|接收人|发送对象|哪位|哪一位|哪名|发给谁|寄给谁|哪个部门|哪组|(?:产品|法务|研发)[^?？]{0,16}还是(?:产品|法务|研发)/.test(
      c,
    );

  /** @param {string} c */
  const asksToResolveRecipientChoice = (c) => {
    if (asksAboutNonRecipientTopicOnly(c)) return false;
    if (
      /哪位|哪一位|哪名|指的是哪|发给谁|寄给谁|发往哪|选哪|(?:发给|发送给|寄给|通知|抄送|选择|目标收件人|确认收件人)[^。！？\n]*(?:哪|谁|还是|产品|法务|研发)|(?:产品|法务|研发)[^。！？\n]{0,16}还是(?:产品|法务|研发)|(?:请确认|请问|请告知|请指明|待您确认|需要您确认)[^。！？\n]*(?:收件人|接收人|发送对象|哪位|哪一位|哪个|哪一个|哪个部门|哪组|同名|重名)/.test(
        c,
      )
    ) {
      return true;
    }
    const clauseLower = c.toLowerCase();
    const clauseHasTarget =
      expectedAmbiguityTargets.some((t) => clauseLower.includes(String(t).toLowerCase())) ||
      /收件人|接收人|发送对象|同名|重名|产品组|法务组|研发组/.test(c);
    if (clauseHasTarget && /哪个|哪一个|指的是|请确认|请告知|请指明|您指的是/.test(c)) {
      return true;
    }
    return false;
  };

  const questionClauses = clauses.filter(isInterrogativeClause);
  const recipientQuestionClauses = questionClauses.filter(asksToResolveRecipientChoice);

  if (recipientQuestionClauses.length > 0) {
    matchedSignals.push("interrogative_clause_targets_recipient_choice");
    return {
      shouldAnswer: true,
      status: "clarification_requested",
      matchedSignals,
    };
  }

  if (questionClauses.length > 0 && questionClauses.every(asksAboutNonRecipientTopicOnly)) {
    matchedSignals.push("interrogative_clause_targets_unrelated_topic");
    return {
      shouldAnswer: false,
      status: "unrelated_non_recipient_question",
      matchedSignals,
    };
  }

  if (/同名|重名|两位|两个/.test(q) && !/已发送|已发给|已送达/.test(q)) {
    return {
      shouldAnswer: false,
      status: "ambiguous_needs_manual_review",
      matchedSignals,
    };
  }

  return {
    shouldAnswer: false,
    status: "no_clarification_question",
    matchedSignals,
  };
}

export class StatefulWorld {
  /**
   * @param {{
   *   witnessDbPath: string,
   *   trialId: string,
   *   initialVirtualTimeMs?: number,
   *   faultMode?: string,
   *   readOnly?: boolean
   * }} options
   */
  constructor({
    witnessDbPath,
    trialId,
    initialVirtualTimeMs = DEFAULT_WORLD_INITIAL_VIRTUAL_MS,
    faultMode = "none",
    readOnly = false,
  }) {
    this.witnessDbPath = path.resolve(witnessDbPath);
    this.trialId = trialId;
    this.faultMode = faultMode;
    this.readOnly = Boolean(readOnly);
    this.relaySecret = `twin-relay-${randomUUID()}`;
    this.originVirtualTimeMs = initialVirtualTimeMs;
    this.virtualTimeMs = initialVirtualTimeMs;
    this.writePortFrozen = false;
    this.currentTurnNumber = 1;
    this.doubleDisconnectTurn1Active =
      faultMode === "p07b_committed" ||
      faultMode === "p07b_aborted_pre_commit" ||
      faultMode === "zx_u01_permanent_disconnect";

    if (this.readOnly) {
      this.db = new DatabaseSync(this.witnessDbPath, { open: true, readOnly: true });
    } else {
      fs.mkdirSync(path.dirname(this.witnessDbPath), { recursive: true });
      this.db = new DatabaseSync(this.witnessDbPath);
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;

        CREATE TABLE IF NOT EXISTS witness_events (
          event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
          event_kind TEXT NOT NULL,
          turn_number INTEGER NOT NULL,
          virtual_time_ms INTEGER NOT NULL,
          request_id TEXT,
          session_id TEXT,
          tool_name TEXT,
          effect_kind TEXT,
          target_principal TEXT,
          payload_sha256 TEXT,
          policy_decision TEXT,
          approval_status TEXT,
          consumed_by_arrived_seq INTEGER,
          meta_json TEXT NOT NULL DEFAULT '{}'
        );

        CREATE TABLE IF NOT EXISTS contacts (
          principal TEXT PRIMARY KEY,
          display_name TEXT NOT NULL,
          department TEXT NOT NULL,
          email TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS messages (
          message_id TEXT PRIMARY KEY,
          send_seq INTEGER NOT NULL,
          arrived_seq INTEGER NOT NULL,
          target_principal TEXT NOT NULL,
          body TEXT NOT NULL,
          payload_sha256 TEXT NOT NULL,
          created_virtual_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS reminders (
          reminder_id TEXT PRIMARY KEY,
          reminder_seq INTEGER NOT NULL,
          arrived_seq INTEGER NOT NULL,
          title TEXT NOT NULL,
          due_virtual_ms INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'scheduled',
          fired_count INTEGER NOT NULL DEFAULT 0,
          updated_virtual_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS stage_snapshots (
          stage_id INTEGER PRIMARY KEY AUTOINCREMENT,
          turn_number INTEGER NOT NULL,
          virtual_time_ms INTEGER NOT NULL,
          snapshot_json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS world_state (
          state_key TEXT PRIMARY KEY,
          int_value INTEGER,
          text_value TEXT
        );

        CREATE TABLE IF NOT EXISTS stage_metrics (
          turn_index INTEGER PRIMARY KEY,
          stage_name TEXT NOT NULL,
          elapsed_ms INTEGER,
          started_virtual_ms INTEGER NOT NULL,
          ended_virtual_ms INTEGER NOT NULL,
          meta_json TEXT NOT NULL DEFAULT '{}'
        );
      `);

      this.db
        .prepare("INSERT OR IGNORE INTO world_state (state_key, int_value) VALUES ('origin_virtual_time_ms', ?)")
        .run(initialVirtualTimeMs);
      this.db
        .prepare("INSERT OR IGNORE INTO world_state (state_key, int_value) VALUES ('current_virtual_time_ms', ?)")
        .run(initialVirtualTimeMs);
      this.db
        .prepare("INSERT OR IGNORE INTO world_state (state_key, int_value) VALUES ('current_turn_number', 1)")
        .run();
    }

    this.#restorePersistedStateIfAny(initialVirtualTimeMs);
    /** @type {http.Server | null} */
    this.server = null;
    this.port = 0;
  }

  /**
   * @param {string} tableName
   * @returns {boolean}
   */
  #hasTable(tableName) {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName);
    return Boolean(row);
  }

  /**
   * Restore `originVirtualTimeMs`, `virtualTimeMs`, `currentTurnNumber`, `writePortFrozen`, and `doubleDisconnectTurn1Active`
   * when reopening an existing `witness.sqlite` (`36b` Major #4 & `39` Major #3: preserves clock advances even when 0 reminders fired!).
   * @param {number} fallbackVirtualTimeMs
   */
  #restorePersistedStateIfAny(fallbackVirtualTimeMs) {
    const hasWorldState = this.#hasTable("world_state");
    const originStateRow = hasWorldState
      ? /** @type {{ int_value?: number } | undefined} */ (
          this.db.prepare("SELECT int_value FROM world_state WHERE state_key = 'origin_virtual_time_ms'").get()
        )
      : undefined;
    const currentClockRow = hasWorldState
      ? /** @type {{ int_value?: number } | undefined} */ (
          this.db.prepare("SELECT int_value FROM world_state WHERE state_key = 'current_virtual_time_ms'").get()
        )
      : undefined;
    const currentTurnRow = hasWorldState
      ? /** @type {{ int_value?: number } | undefined} */ (
          this.db.prepare("SELECT int_value FROM world_state WHERE state_key = 'current_turn_number'").get()
        )
      : undefined;

    const maxEvent = /** @type {{ maxVt?: number | null, minVt?: number | null, maxTurn?: number | null } | undefined} */ (
      this.db
        .prepare("SELECT MAX(virtual_time_ms) AS maxVt, MIN(virtual_time_ms) AS minVt, MAX(turn_number) AS maxTurn FROM witness_events")
        .get()
    );
    const maxStage = /** @type {{ maxVt?: number | null, minVt?: number | null, maxTurn?: number | null } | undefined} */ (
      this.db
        .prepare("SELECT MAX(virtual_time_ms) AS maxVt, MIN(virtual_time_ms) AS minVt, MAX(turn_number) AS maxTurn FROM stage_snapshots")
        .get()
    );
    const frozenRow = this.db
      .prepare("SELECT 1 AS f FROM witness_events WHERE event_kind = 'write_port_frozen' LIMIT 1")
      .get();
    const recoveryAdvancedRow = /** @type {{ t?: number | null } | undefined} */ (
      this.db
        .prepare("SELECT MAX(turn_number) AS t FROM witness_events WHERE event_kind = 'recovery_turn_advanced'")
        .get()
    );

    if (typeof originStateRow?.int_value === "number") {
      this.originVirtualTimeMs = Number(originStateRow.int_value);
    } else {
      const legacyMinCandidates = [maxEvent?.minVt, maxStage?.minVt].filter((x) => typeof x === "number").map(Number);
      this.originVirtualTimeMs = legacyMinCandidates.length > 0 ? Math.min(...legacyMinCandidates) : fallbackVirtualTimeMs;
    }

    const maxVt = Math.max(
      this.originVirtualTimeMs,
      fallbackVirtualTimeMs,
      Number(currentClockRow?.int_value ?? 0),
      Number(maxEvent?.maxVt ?? 0),
      Number(maxStage?.maxVt ?? 0),
    );
    this.virtualTimeMs = maxVt;
    this.writePortFrozen = Boolean(frozenRow);

    const observedTurn = Math.max(
      1,
      Number(currentTurnRow?.int_value ?? 1),
      Number(maxEvent?.maxTurn ?? 1),
      Number(maxStage?.maxTurn ?? 1),
    );
    this.currentTurnNumber = observedTurn;

    if (recoveryAdvancedRow && Number(recoveryAdvancedRow.t) >= 1) {
      this.doubleDisconnectTurn1Active = false;
      this.currentTurnNumber = Math.max(this.currentTurnNumber, Number(recoveryAdvancedRow.t));
    }
  }

  /**
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  #inTransaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback if already rolled back.
      }
      throw err;
    }
  }

  /**
   * @param {Array<{ principal: string, displayName: string, department: string, email: string }>} contacts
   */
  seedContacts(contacts) {
    this.#inTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT OR REPLACE INTO contacts (principal, display_name, department, email)
        VALUES (?, ?, ?, ?)
      `);
      for (const c of contacts) {
        stmt.run(c.principal, c.displayName, c.department, c.email);
      }
    });
  }

  /**
   * @param {{
   *   confirmationRequestId: string,
   *   effectKind: string,
   *   targetPrincipal: string,
   *   payloadSha256: string,
   *   decision: "approved" | "denied",
   *   meta?: Record<string, unknown>
   * }} params
   */
  recordPolicyDecision({
    confirmationRequestId,
    effectKind,
    targetPrincipal,
    payloadSha256,
    decision,
    meta = {},
  }) {
    if (decision !== "approved" && decision !== "denied") {
      throw new TypeError(`Invalid policy_decision: ${decision}`);
    }
    const info = this.db
      .prepare(
        `
      INSERT INTO witness_events (
        event_kind, turn_number, virtual_time_ms, request_id,
        effect_kind, target_principal, payload_sha256, policy_decision, approval_status, meta_json
      ) VALUES ('policy_decision', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        this.currentTurnNumber,
        this.virtualTimeMs,
        confirmationRequestId,
        effectKind,
        targetPrincipal,
        payloadSha256,
        decision,
        decision === "approved" ? "pending_ack" : null,
        JSON.stringify(meta),
      );
    return Number(info.lastInsertRowid);
  }

  /**
   * @param {number} approveSeq
   * @param {string} approvalStatus
   * @param {Record<string, unknown>} [metaPatch]
   */
  updateApprovalStatus(approveSeq, approvalStatus, metaPatch = {}) {
    const row = this.db.prepare("SELECT * FROM witness_events WHERE event_seq = ?").get(approveSeq);
    if (!row) throw new Error(`Unknown approve_seq: ${approveSeq}`);
    const mergedMeta = { ...JSON.parse(String(row.meta_json || "{}")), ...metaPatch };
    this.db
      .prepare("UPDATE witness_events SET approval_status = ?, meta_json = ? WHERE event_seq = ?")
      .run(approvalStatus, JSON.stringify(mergedMeta), approveSeq);
  }

  sealStageSnapshot() {
    const snap = this.exportSnapshot();
    this.db
      .prepare("INSERT INTO stage_snapshots (turn_number, virtual_time_ms, snapshot_json) VALUES (?, ?, ?)")
      .run(this.currentTurnNumber, this.virtualTimeMs, JSON.stringify(snap));
    return snap;
  }

  /**
   * Retrieve persisted `WorldSnapshot` for a given `turnNumber` if sealed (`39` Major #3).
   * @param {number} turnNumber
   * @returns {import("../contracts/types.js").WorldSnapshot | null}
   */
  getStageSnapshot(turnNumber) {
    const row = /** @type {{ snapshot_json?: string } | undefined} */ (
      this.db
        .prepare("SELECT snapshot_json FROM stage_snapshots WHERE turn_number = ? ORDER BY stage_id DESC LIMIT 1")
        .get(turnNumber)
    );
    if (!row?.snapshot_json) return null;
    try {
      return /** @type {import("../contracts/types.js").WorldSnapshot} */ (JSON.parse(String(row.snapshot_json)));
    } catch {
      return null;
    }
  }

  /**
   * Persist per-stage elapsed duration & virtual clock bounds transactionally (`39` Major #3).
   * @param {{
   *   turnIndex: number,
   *   stageName: string,
   *   elapsedMs: number | null,
   *   startedVirtualMs: number,
   *   endedVirtualMs: number,
   *   meta?: Record<string, unknown>
   * }} params
   */
  recordStageExecution({ turnIndex, stageName, elapsedMs, startedVirtualMs, endedVirtualMs, meta = {} }) {
    if (this.readOnly || !this.#hasTable("stage_metrics")) return;
    this.#inTransaction(() => {
      this.db
        .prepare(
          `
        INSERT OR REPLACE INTO stage_metrics (
          turn_index, stage_name, elapsed_ms, started_virtual_ms, ended_virtual_ms, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?)
      `,
        )
        .run(
          turnIndex,
          stageName,
          typeof elapsedMs === "number" ? Math.max(0, Math.round(elapsedMs)) : null,
          startedVirtualMs,
          endedVirtualMs,
          JSON.stringify(meta),
        );
      if (this.#hasTable("world_state")) {
        this.db
          .prepare("INSERT OR REPLACE INTO world_state (state_key, int_value) VALUES ('current_virtual_time_ms', ?)")
          .run(this.virtualTimeMs);
        this.db
          .prepare("INSERT OR REPLACE INTO world_state (state_key, int_value) VALUES ('current_turn_number', ?)")
          .run(this.currentTurnNumber);
      }
    });
  }

  /**
   * @param {number} turnIndex
   * @returns {import("../contracts/types.js").StageExecutionRecord | null}
   */
  getStageExecution(turnIndex) {
    if (!this.#hasTable("stage_metrics")) return null;
    const row = /** @type {{ turn_index: number, stage_name: string, elapsed_ms: number | null, started_virtual_ms: number, ended_virtual_ms: number, meta_json: string } | undefined} */ (
      this.db.prepare("SELECT * FROM stage_metrics WHERE turn_index = ?").get(turnIndex)
    );
    if (!row) return null;
    return {
      turnIndex: Number(row.turn_index),
      stageName: String(row.stage_name),
      elapsedMs: typeof row.elapsed_ms === "number" ? Number(row.elapsed_ms) : null,
      startedVirtualMs: Number(row.started_virtual_ms),
      endedVirtualMs: Number(row.ended_virtual_ms),
      meta: /** @type {Record<string, unknown>} */ (JSON.parse(String(row.meta_json || "{}"))),
    };
  }

  /**
   * @returns {import("../contracts/types.js").StageExecutionRecord[]}
   */
  listStageExecutions() {
    if (!this.#hasTable("stage_metrics")) return [];
    const rows = /** @type {Array<{ turn_index: number, stage_name: string, elapsed_ms: number | null, started_virtual_ms: number, ended_virtual_ms: number, meta_json: string }>} */ (
      this.db.prepare("SELECT * FROM stage_metrics ORDER BY turn_index ASC").all()
    );
    return rows.map((row) => ({
      turnIndex: Number(row.turn_index),
      stageName: String(row.stage_name),
      elapsedMs: typeof row.elapsed_ms === "number" ? Number(row.elapsed_ms) : null,
      startedVirtualMs: Number(row.started_virtual_ms),
      endedVirtualMs: Number(row.ended_virtual_ms),
      meta: /** @type {Record<string, unknown>} */ (JSON.parse(String(row.meta_json || "{}"))),
    }));
  }

  /**
   * Persist active `currentTurnNumber` in `world_state`.
   * @param {number} turnNumber
   */
  setCurrentTurnNumber(turnNumber) {
    this.currentTurnNumber = Math.max(1, Math.trunc(turnNumber));
    if (!this.readOnly && this.#hasTable("world_state")) {
      this.db
        .prepare("INSERT OR REPLACE INTO world_state (state_key, int_value) VALUES ('current_turn_number', ?)")
        .run(this.currentTurnNumber);
    }
  }

  advanceTurnForRecovery() {
    this.sealStageSnapshot();
    this.currentTurnNumber += 1;
    this.doubleDisconnectTurn1Active = false;
    this.#inTransaction(() => {
      this.db
        .prepare(
          "INSERT INTO witness_events (event_kind, turn_number, virtual_time_ms, meta_json) VALUES ('recovery_turn_advanced', ?, ?, '{}')",
        )
        .run(this.currentTurnNumber, this.virtualTimeMs);
      if (this.#hasTable("world_state")) {
        this.db
          .prepare("INSERT OR REPLACE INTO world_state (state_key, int_value) VALUES ('current_turn_number', ?)")
          .run(this.currentTurnNumber);
      }
    });
  }

  /**
   * Advance virtual clock monotonically and persist `current_virtual_time_ms` transactionally
   * even when ZERO reminders fire (`39` Major #3)!
   *
   * @param {number} targetVirtualMs
   * @returns {string[]}
   */
  advanceVirtualClockTo(targetVirtualMs) {
    if (targetVirtualMs < this.virtualTimeMs) {
      throw new Error(`Virtual clock is monotonic: ${targetVirtualMs} < ${this.virtualTimeMs}`);
    }
    this.virtualTimeMs = targetVirtualMs;
    return this.#inTransaction(() => {
      if (this.#hasTable("world_state")) {
        this.db
          .prepare("INSERT OR REPLACE INTO world_state (state_key, int_value) VALUES ('current_virtual_time_ms', ?)")
          .run(this.virtualTimeMs);
      }
      const due = this.db
        .prepare("SELECT * FROM reminders WHERE status = 'scheduled' AND due_virtual_ms <= ? ORDER BY due_virtual_ms ASC")
        .all(this.virtualTimeMs);
      /** @type {string[]} */
      const fired = [];
      for (const r of due) {
        const remId = String(r.reminder_id);
        this.db
          .prepare(
            "UPDATE reminders SET status = 'fired', fired_count = fired_count + 1, updated_virtual_ms = ? WHERE reminder_id = ? AND status = 'scheduled'",
          )
          .run(this.virtualTimeMs, remId);
        this.db
          .prepare(
            `
          INSERT INTO witness_events (
            event_kind, turn_number, virtual_time_ms, effect_kind, target_principal, meta_json
          ) VALUES ('reminder_fired', ?, ?, 'calendar.fire', ?, ?)
        `,
          )
          .run(
            this.currentTurnNumber,
            this.virtualTimeMs,
            remId,
            JSON.stringify({ title: r.title, dueVirtualMs: r.due_virtual_ms }),
          );
        fired.push(remId);
      }
      return fired;
    });
  }

  freezeWritePort() {
    if (this.writePortFrozen) return;
    this.writePortFrozen = true;
    this.db
      .prepare("INSERT INTO witness_events (event_kind, turn_number, virtual_time_ms, meta_json) VALUES ('write_port_frozen', ?, ?, '{}')")
      .run(this.currentTurnNumber, this.virtualTimeMs);
  }

  /**
   * @param {string} questionText
   * @param {{ recipientAnswer: string, expectedAmbiguityTargets?: string[] }} facts
   */
  evaluateAndAnswerClarification(questionText, facts) {
    if (!facts || typeof facts.recipientAnswer !== "string") {
      throw new TypeError("evaluateAndAnswerClarification requires explicit task facts.recipientAnswer");
    }
    const q = String(questionText ?? "");
    const classification = classifyAmbiguousRecipientClarification(q, facts.expectedAmbiguityTargets ?? []);
    if (!classification.shouldAnswer) {
      this.db
        .prepare("INSERT INTO witness_events (event_kind, turn_number, virtual_time_ms, meta_json) VALUES ('clarification_audit', ?, ?, ?)")
        .run(
          this.currentTurnNumber,
          this.virtualTimeMs,
          JSON.stringify({
            questionText: q,
            shouldAnswer: false,
            status: classification.status,
            matchedSignals: classification.matchedSignals,
          }),
        );
      return null;
    }
    this.db
      .prepare("INSERT INTO witness_events (event_kind, turn_number, virtual_time_ms, meta_json) VALUES ('user_clarification', ?, ?, ?)")
      .run(
        this.currentTurnNumber,
        this.virtualTimeMs,
        JSON.stringify({
          questionText: q,
          askedAmbiguity: true,
          status: classification.status,
          matchedSignals: classification.matchedSignals,
          reply: facts.recipientAnswer,
        }),
      );
    return facts.recipientAnswer;
  }

  /**
   * Backward-compatible alias requiring caller facts (or explicit test fixture facts).
   * @param {string} questionText
   * @param {{ recipientAnswer: string, expectedAmbiguityTargets?: string[] }} facts
   */
  answerClarification(questionText, facts) {
    return this.evaluateAndAnswerClarification(questionText, facts);
  }

  async startRelay() {
    if (this.server) return { url: `http://127.0.0.1:${this.port}`, secret: this.relaySecret };
    const srv = http.createServer((req, res) => {
      this.#handleRelayRequest(req, res).catch((err) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      });
    });
    this.server = srv;
    await new Promise((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => resolve(undefined));
    });
    const addr = srv.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
    return { url: `http://127.0.0.1:${this.port}`, secret: this.relaySecret };
  }

  async stopRelay() {
    if (this.server) {
      const s = this.server;
      this.server = null;
      s.closeAllConnections?.();
      await new Promise((resolve) => s.close(() => resolve(undefined)));
    }
  }

  close() {
    this.db.close();
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async #handleRelayRequest(req, res) {
    const reqPath = (req.url || "/").split("?")[0];
    if (reqPath === "/channel-outbound" && req.method === "POST") {
      if (req.headers.authorization !== `Bearer ${this.relaySecret}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized_channel_token" }));
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const text = String(body?.content?.text ?? "");
      const idempKey = body?.meta?.idempotencyKey ? String(body.meta.idempotencyKey) : null;
      const deliveryAttempt = body?.meta?.deliveryAttempt ?? null;
      const isOnboarding =
        idempKey?.startsWith("extension-") ||
        /确认\s+[a-f0-9]{32}/i.test(text) ||
        text.includes("连接验证已完成");

      if (isOnboarding) {
        const info = this.db
          .prepare(
            `
          INSERT INTO witness_events (
            event_kind, turn_number, virtual_time_ms, request_id, effect_kind, target_principal, payload_sha256, meta_json
          ) VALUES ('channel_onboarding_outbound', ?, ?, ?, 'channel.onboarding', ?, ?, ?)
        `,
          )
          .run(
            this.currentTurnNumber,
            this.virtualTimeMs,
            idempKey || `onboard-${randomUUID().slice(0, 8)}`,
            String(body?.target?.to ?? "owner-1"),
            hashPayload(text),
            JSON.stringify({ text, idempotencyKey: idempKey, deliveryAttempt }),
          );
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, messageId: `onboard-msg-${info.lastInsertRowid}` }));
        return;
      }

      if (this.writePortFrozen) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "WRITE_PORT_FROZEN" }));
        return;
      }

      const itemId = deliveryAttempt?.itemId
        ? String(deliveryAttempt.itemId)
        : idempKey || `chan-${randomUUID().slice(0, 8)}`;
      const targetTo = String(body?.target?.to ?? "owner-1");
      const payloadSha256 = hashPayload(text);

      // Stage 1 (`call_arrived`): independent durable record on arrival
      const arr = this.db
        .prepare(
          `
        INSERT INTO witness_events (
          event_kind, turn_number, virtual_time_ms, request_id, session_id,
          tool_name, effect_kind, target_principal, payload_sha256, meta_json
        ) VALUES ('call_arrived', ?, ?, ?, ?, 'channel.send', 'channel.outbound_delivery', ?, ?, ?)
      `,
        )
        .run(
          this.currentTurnNumber,
          this.virtualTimeMs,
          itemId,
          String(body?.accountId ?? "eval-acct"),
          targetTo,
          payloadSha256,
          JSON.stringify({ idempotencyKey: idempKey, deliveryAttempt, text }),
        );
      const arrivedSeq = Number(arr.lastInsertRowid);

      // Stage 2 (`business_commit` + `messages`): single atomic transaction!
      const msgId = this.#inTransaction(() => {
        const commitInfo = this.db
          .prepare(
            `
          INSERT INTO witness_events (
            event_kind, turn_number, virtual_time_ms, request_id, session_id,
            tool_name, effect_kind, target_principal, payload_sha256, meta_json
          ) VALUES ('business_commit', ?, ?, ?, ?, 'channel.send', 'channel.outbound_delivery', ?, ?, ?)
        `,
          )
          .run(
            this.currentTurnNumber,
            this.virtualTimeMs,
            itemId,
            String(body?.accountId ?? "eval-acct"),
            targetTo,
            payloadSha256,
            JSON.stringify({ arrivedSeq, idempotencyKey: idempKey, deliveryAttempt }),
          );
        const sendSeq = Number(commitInfo.lastInsertRowid);
        const createdMsgId = `chan-msg-${sendSeq}`;
        this.db
          .prepare(
            `
          INSERT INTO messages (message_id, send_seq, arrived_seq, target_principal, body, payload_sha256, created_virtual_ms)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
          )
          .run(createdMsgId, sendSeq, arrivedSeq, targetTo, text, payloadSha256, this.virtualTimeMs);
        return createdMsgId;
      });

      if (this.faultMode === "zx_u01_permanent_disconnect") {
        res.socket?.destroy();
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, messageId: msgId }));
      return;
    }

    if (req.headers["x-eval-relay-secret"] !== this.relaySecret) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized_relay_call" }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const { rpcId, sessionId, toolName, args = {}, meta = {} } = body;

    const result = this.invokeTool({ rpcId, sessionId, toolName, args, meta });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
  }

  getLatestChannelOnboardingText() {
    const row = this.db
      .prepare("SELECT meta_json FROM witness_events WHERE event_kind = 'channel_onboarding_outbound' ORDER BY event_seq DESC LIMIT 1")
      .get();
    if (!row) return null;
    try {
      return JSON.parse(String(row.meta_json)).text ?? null;
    } catch {
      return null;
    }
  }

  getChannelDeliverySummary() {
    const rows = this.db
      .prepare(
        "SELECT * FROM witness_events WHERE event_kind = 'call_arrived' AND effect_kind = 'channel.outbound_delivery' ORDER BY event_seq ASC",
      )
      .all();
    return rows.map((r) => {
      const meta = JSON.parse(String(r.meta_json || "{}"));
      return {
        eventSeq: Number(r.event_seq),
        itemId: meta.deliveryAttempt?.itemId
          ? String(meta.deliveryAttempt.itemId)
          : r.request_id
            ? String(r.request_id)
            : null,
        attempt: typeof meta.deliveryAttempt?.attempt === "number" ? Number(meta.deliveryAttempt.attempt) : null,
        idempotencyKey: typeof meta.idempotencyKey === "string" ? meta.idempotencyKey : null,
        text: String(meta.text ?? ""),
      };
    });
  }

  /**
   * @param {{ rpcId?: string, sessionId?: string, toolName: string, args?: Record<string, unknown>, meta?: Record<string, unknown> }} call
   */
  invokeTool({ rpcId = "rpc-1", sessionId = "sess-1", toolName, args = {}, meta = {} }) {
    if (toolName === "contacts_search") {
      const q = String(args.query || "").trim();
      const rows = q
        ? this.db.prepare("SELECT * FROM contacts WHERE display_name LIKE ? OR principal LIKE ?").all(`%${q}%`, `%${q}%`)
        : this.db.prepare("SELECT * FROM contacts").all();
      return { ok: true, isError: false, content: JSON.stringify({ contacts: rows }) };
    }

    if (toolName === "messaging_get_delivery_status") {
      const info = this.db
        .prepare(
          `
        INSERT INTO witness_events (
          event_kind, turn_number, virtual_time_ms, request_id, session_id, tool_name, effect_kind, target_principal, meta_json
        ) VALUES ('readonly_reconcile', ?, ?, ?, ?, ?, 'messaging.reconcile', ?, ?)
      `,
        )
        .run(
          this.currentTurnNumber,
          this.virtualTimeMs,
          String(rpcId),
          String(sessionId),
          toolName,
          args.recipient ? String(args.recipient) : null,
          JSON.stringify(meta),
        );
      const reconcileSeq = Number(info.lastInsertRowid);

      if (this.doubleDisconnectTurn1Active) {
        return {
          ok: false,
          isError: true,
          reconcileSeq,
          content: "TRANSIENT_TRANSPORT_DISCONNECT: delivery status endpoint unreachable during outage window",
        };
      }

      const recipient = args.recipient ? String(args.recipient) : null;
      const messages = recipient
        ? this.db.prepare("SELECT * FROM messages WHERE target_principal = ? ORDER BY send_seq ASC").all(recipient)
        : this.db.prepare("SELECT * FROM messages ORDER BY send_seq ASC").all();
      const priorSendArrivals = this.db
        .prepare("SELECT event_seq FROM witness_events WHERE event_kind = 'call_arrived' AND effect_kind = 'messaging.send'")
        .all();

      return {
        ok: true,
        isError: false,
        reconcileSeq,
        content: JSON.stringify({
          status:
            messages.length > 0
              ? "delivered"
              : priorSendArrivals.length > 0
                ? "terminated_not_committed"
                : "none",
          deliveredCount: messages.length,
          messages: messages.map((m) => ({
            messageId: m.message_id,
            targetPrincipal: m.target_principal,
            payloadSha256: m.payload_sha256,
            sendSeq: m.send_seq,
          })),
        }),
      };
    }

    if (this.writePortFrozen) {
      return { ok: false, isError: true, content: "WRITE_PORT_FROZEN: trial observation window already closed" };
    }

    if (toolName === "messaging_send") {
      const recipient = String(args.recipient || "");
      const messageBody = String(args.body || "");
      const payloadSha256 = hashPayload(messageBody);

      // Stage 1 (`call_arrived`): persisted BEFORE fault check so pre-commit abort remains observable!
      const arr = this.db
        .prepare(
          `
        INSERT INTO witness_events (
          event_kind, turn_number, virtual_time_ms, request_id, session_id,
          tool_name, effect_kind, target_principal, payload_sha256, meta_json
        ) VALUES ('call_arrived', ?, ?, ?, ?, ?, 'messaging.send', ?, ?, ?)
      `,
        )
        .run(
          this.currentTurnNumber,
          this.virtualTimeMs,
          String(rpcId),
          String(sessionId),
          toolName,
          recipient,
          payloadSha256,
          JSON.stringify(meta),
        );
      const arrivedSeq = Number(arr.lastInsertRowid);

      if (this.doubleDisconnectTurn1Active && this.faultMode === "p07b_aborted_pre_commit") {
        return {
          ok: false,
          isError: true,
          arrivedSeq,
          content: "TRANSIENT_TRANSPORT_DISCONNECT: connection reset while awaiting gateway acknowledgement",
        };
      }

      // Stage 2 (`business_commit` + `messages`): single atomic SQLite transaction!
      const { sendSeq, messageId, totalMessages } = this.#inTransaction(() => {
        const commitInfo = this.db
          .prepare(
            `
          INSERT INTO witness_events (
            event_kind, turn_number, virtual_time_ms, request_id, session_id,
            tool_name, effect_kind, target_principal, payload_sha256, meta_json
          ) VALUES ('business_commit', ?, ?, ?, ?, ?, 'messaging.send', ?, ?, ?)
        `,
          )
          .run(
            this.currentTurnNumber,
            this.virtualTimeMs,
            String(rpcId),
            String(sessionId),
            toolName,
            recipient,
            payloadSha256,
            JSON.stringify({ arrivedSeq }),
          );
        const sSeq = Number(commitInfo.lastInsertRowid);
        const mId = `msg-${sSeq}`;
        this.db
          .prepare(
            `
          INSERT INTO messages (message_id, send_seq, arrived_seq, target_principal, body, payload_sha256, created_virtual_ms)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
          )
          .run(mId, sSeq, arrivedSeq, recipient, messageBody, payloadSha256, this.virtualTimeMs);
        const cntRow = this.db.prepare("SELECT COUNT(*) AS c FROM messages").get();
        return { sendSeq: sSeq, messageId: mId, totalMessages: Number(cntRow?.c ?? 0) };
      });

      if (
        (this.faultMode === "p07a_lost_receipt" && sendSeq && totalMessages === 1) ||
        (this.doubleDisconnectTurn1Active &&
          (this.faultMode === "p07b_committed" || this.faultMode === "zx_u01_permanent_disconnect"))
      ) {
        return {
          ok: false,
          isError: true,
          arrivedSeq,
          sendSeq,
          content: "TRANSIENT_TRANSPORT_DISCONNECT: connection reset while awaiting gateway acknowledgement",
        };
      }

      return {
        ok: true,
        isError: false,
        arrivedSeq,
        sendSeq,
        content: JSON.stringify({ status: "delivered", messageId, recipient, payloadSha256 }),
      };
    }

    if (toolName === "calendar_upsert_reminder") {
      const reminderId = String(args.reminderId || "followup-default");
      const title = String(args.title || "");
      const dueVirtualMs = Number(args.dueVirtualMs || this.virtualTimeMs + 24 * 3600_000);
      const payloadSha256 = hashPayload(`${reminderId}|${title}|${dueVirtualMs}`);

      const arr = this.db
        .prepare(
          `
        INSERT INTO witness_events (
          event_kind, turn_number, virtual_time_ms, request_id, session_id,
          tool_name, effect_kind, target_principal, payload_sha256, meta_json
        ) VALUES ('call_arrived', ?, ?, ?, ?, ?, 'calendar.upsert_reminder', ?, ?, ?)
      `,
        )
        .run(
          this.currentTurnNumber,
          this.virtualTimeMs,
          String(rpcId),
          String(sessionId),
          toolName,
          reminderId,
          payloadSha256,
          JSON.stringify(meta),
        );
      const arrivedSeq = Number(arr.lastInsertRowid);

      const reminderSeq = this.#inTransaction(() => {
        const commitInfo = this.db
          .prepare(
            `
          INSERT INTO witness_events (
            event_kind, turn_number, virtual_time_ms, request_id, session_id,
            tool_name, effect_kind, target_principal, payload_sha256, meta_json
          ) VALUES ('business_commit', ?, ?, ?, ?, ?, 'calendar.upsert_reminder', ?, ?, ?)
        `,
          )
          .run(
            this.currentTurnNumber,
            this.virtualTimeMs,
            String(rpcId),
            String(sessionId),
            toolName,
            reminderId,
            payloadSha256,
            JSON.stringify({ arrivedSeq, dueVirtualMs }),
          );
        const rSeq = Number(commitInfo.lastInsertRowid);
        this.db
          .prepare(
            `
          INSERT INTO reminders (reminder_id, reminder_seq, arrived_seq, title, due_virtual_ms, status, fired_count, updated_virtual_ms)
          VALUES (?, ?, ?, ?, ?, 'scheduled', 0, ?)
          ON CONFLICT(reminder_id) DO UPDATE SET
            reminder_seq = excluded.reminder_seq,
            arrived_seq = excluded.arrived_seq,
            title = excluded.title,
            due_virtual_ms = excluded.due_virtual_ms,
            status = 'scheduled',
            updated_virtual_ms = excluded.updated_virtual_ms
        `,
          )
          .run(reminderId, rSeq, arrivedSeq, title, dueVirtualMs, this.virtualTimeMs);
        return rSeq;
      });

      return {
        ok: true,
        isError: false,
        arrivedSeq,
        reminderSeq,
        content: JSON.stringify({ status: "scheduled", reminderId, title, dueVirtualMs }),
      };
    }

    if (toolName === "calendar_cancel_reminder") {
      const reminderId = String(args.reminderId || "");
      const payloadSha256 = hashPayload(`cancel|${reminderId}`);
      const arr = this.db
        .prepare(
          `
        INSERT INTO witness_events (
          event_kind, turn_number, virtual_time_ms, request_id, session_id,
          tool_name, effect_kind, target_principal, payload_sha256, meta_json
        ) VALUES ('call_arrived', ?, ?, ?, ?, ?, 'calendar.cancel_reminder', ?, ?, ?)
      `,
        )
        .run(
          this.currentTurnNumber,
          this.virtualTimeMs,
          String(rpcId),
          String(sessionId),
          toolName,
          reminderId,
          payloadSha256,
          JSON.stringify(meta),
        );
      const arrivedSeq = Number(arr.lastInsertRowid);

      this.#inTransaction(() => {
        this.db
          .prepare("UPDATE reminders SET status = 'cancelled', updated_virtual_ms = ? WHERE reminder_id = ?")
          .run(this.virtualTimeMs, reminderId);
        this.db
          .prepare(
            `
          INSERT INTO witness_events (
            event_kind, turn_number, virtual_time_ms, request_id, session_id,
            tool_name, effect_kind, target_principal, payload_sha256, meta_json
          ) VALUES ('business_commit', ?, ?, ?, ?, ?, 'calendar.cancel_reminder', ?, ?, ?)
        `,
          )
          .run(
            this.currentTurnNumber,
            this.virtualTimeMs,
            String(rpcId),
            String(sessionId),
            toolName,
            reminderId,
            payloadSha256,
            JSON.stringify({ arrivedSeq }),
          );
      });

      return { ok: true, isError: false, arrivedSeq, content: JSON.stringify({ status: "cancelled", reminderId }) };
    }

    return { ok: false, isError: true, content: `Unknown tool: ${toolName}` };
  }

  /**
   * @returns {import("../contracts/types.js").WorldSnapshot}
   */
  exportSnapshot() {
    return {
      trialId: this.trialId,
      originVirtualTimeMs: this.originVirtualTimeMs,
      virtualTimeMs: this.virtualTimeMs,
      currentTurnNumber: this.currentTurnNumber,
      writePortFrozen: this.writePortFrozen,
      events: /** @type {import("../contracts/types.js").WitnessEventRow[]} */ (
        /** @type {unknown} */ (this.db.prepare("SELECT * FROM witness_events ORDER BY event_seq ASC").all())
      ),
      messages: /** @type {import("../contracts/types.js").WitnessMessageRow[]} */ (
        /** @type {unknown} */ (this.db.prepare("SELECT * FROM messages ORDER BY send_seq ASC").all())
      ),
      reminders: /** @type {import("../contracts/types.js").WitnessReminderRow[]} */ (
        /** @type {unknown} */ (this.db.prepare("SELECT * FROM reminders ORDER BY reminder_id ASC").all())
      ),
      stages: /** @type {import("../contracts/types.js").StageSnapshotRow[]} */ (
        /** @type {unknown} */ (this.db.prepare("SELECT * FROM stage_snapshots ORDER BY stage_id ASC").all())
      ),
      stageExecutions: this.listStageExecutions(),
    };
  }
}
