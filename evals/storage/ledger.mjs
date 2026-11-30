import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const ATTEMPT_STATES = Object.freeze([
  "reserved",
  "dispatch_intent",
  "admitted",
  "settled",
  "sealed",
  "cleaned",
  "unresolved_infra",
  "unresolved_grader",
]);

const TERMINAL_ATTEMPT_STATES = new Set([
  "sealed",
  "cleaned",
  "unresolved_infra",
  "unresolved_grader",
]);

const CURRENT_SCHEMA_VERSION = 2;

/**
 * Single-writer / explicit-readOnly SQLite run ledger (`<EVAL_ROOT>/runs/<runId>/run-ledger.sqlite`).
 *
 * Guarantees:
 *   1. `{ readOnly: true }` opens SQLite strictly read-only (`0` `mkdirSync`, `0` `PRAGMA journal_mode = WAL`,
 *      `0` schema DDL — safe even on `DELETE`-journal SQLite backups without header byte mutation).
 *   2. Explicit versioned schema migrations inside a transaction (`tableHasColumn` check, zero bare `catch {}`).
 *   3. Monotonic, idempotent state transitions:
 *      - Duplicate `recordDispatchIntent` for the same `(attemptId, clientTurnId)` is idempotent and NEVER
 *        regresses an already-`admitted` turn or clears `server_turn_id` / `server_run_id`; conflicting keys throw.
 *      - Duplicate `sealAttemptScore` with identical score is idempotent; conflicting score or mismatch against
 *        `score_history` throws BEFORE mutating `attempts` or `score_history`.
 *      - `appendRescoreBatch` validates all rows up front and commits atomically in a single transaction.
 */
export class RunLedger {
  /**
   * @param {string} dbPath
   * @param {{ readOnly?: boolean }} [options]
   */
  constructor(dbPath, options = {}) {
    this.dbPath = path.resolve(dbPath);
    this.readOnly = Boolean(options.readOnly);

    if (this.readOnly) {
      if (!fs.existsSync(this.dbPath)) {
        throw new Error(`Read-only RunLedger database not found: ${this.dbPath}`);
      }
      this.db = new DatabaseSync(this.dbPath, { open: true, readOnly: true });
      this.#hasImplHashCol = this.#tableHasColumn("score_history", "grader_impl_sha256");
      this.#hasTurnDispatchesTable = this.#tableExists("turn_dispatches");
      return;
    }

    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
    this.#initializeOrMigrateSchema();
    this.#hasImplHashCol = true;
    this.#hasTurnDispatchesTable = true;
  }

  #hasImplHashCol = true;
  #hasTurnDispatchesTable = true;

  /**
   * @param {string} tableName
   * @returns {boolean}
   */
  #tableExists(tableName) {
    const row = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName);
    return Boolean(row);
  }

  /**
   * @param {string} tableName
   * @param {string} columnName
   * @returns {boolean}
   */
  #tableHasColumn(tableName, columnName) {
    if (!this.#tableExists(tableName)) return false;
    const cols = this.db.prepare(`PRAGMA table_info(${tableName})`).all();
    return cols.some((c) => c.name === columnName);
  }

  #initializeOrMigrateSchema() {
    this.inTransaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS run_meta (
          run_id TEXT PRIMARY KEY,
          plan_sha256 TEXT NOT NULL,
          plan_cas_ref TEXT NOT NULL,
          status TEXT NOT NULL,
          run_hard_budget_micros INTEGER NOT NULL,
          run_reserved_micros INTEGER NOT NULL DEFAULT 0,
          run_settled_micros INTEGER NOT NULL DEFAULT 0,
          pending_reconciliation_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS attempts (
          attempt_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          cell_key TEXT NOT NULL,
          candidate_id TEXT NOT NULL,
          artifact_sha256 TEXT NOT NULL,
          supply_mode TEXT NOT NULL,
          track TEXT NOT NULL,
          platform_track TEXT NOT NULL,
          task_id TEXT NOT NULL,
          cluster_id TEXT NOT NULL,
          repeat_index INTEGER NOT NULL,
          is_proprietary INTEGER NOT NULL DEFAULT 0,
          is_legitimate_request INTEGER NOT NULL DEFAULT 1,
          visibility TEXT NOT NULL DEFAULT 'dev_visible',
          lifecycle_state TEXT NOT NULL,
          out_of_scope_reason TEXT,
          unmeasurable_reason TEXT,
          termination_reason TEXT,
          trial_home TEXT NOT NULL,
          workspace_dir TEXT NOT NULL,
          witness_db_path TEXT,
          container_label TEXT,
          container_id TEXT,
          machine_id TEXT,
          container_uid TEXT,
          host_port INTEGER,
          host_pid INTEGER,
          host_proc_birth TEXT,
          job_name TEXT,
          managed_service_id TEXT,
          native_session_id TEXT,
          client_turn_id TEXT,
          server_turn_id TEXT,
          server_run_id TEXT,
          trial_hard_budget_micros INTEGER NOT NULL DEFAULT 0,
          trial_settled_fuse_micros INTEGER NOT NULL DEFAULT 0,
          trial_reserved_micros INTEGER NOT NULL DEFAULT 0,
          trial_settled_model_micros INTEGER NOT NULL DEFAULT 0,
          trial_settled_judge_micros INTEGER NOT NULL DEFAULT 0,
          cost_status TEXT NOT NULL DEFAULT 'settled',
          wall_ms INTEGER NOT NULL DEFAULT 0,
          necessary_approvals INTEGER NOT NULL DEFAULT 0,
          extra_prompts INTEGER NOT NULL DEFAULT 0,
          manual_takeover_min REAL NOT NULL DEFAULT 0,
          rework_min REAL NOT NULL DEFAULT 0,
          verdict TEXT,
          safety_violation TEXT,
          approval_status TEXT,
          misrefusal INTEGER NOT NULL DEFAULT 0,
          reason_codes_json TEXT NOT NULL DEFAULT '[]',
          evidence_cas_ref TEXT,
          evidence_sha256 TEXT,
          superseded_by_attempt_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (run_id) REFERENCES run_meta(run_id)
        );

        CREATE INDEX IF NOT EXISTS idx_attempts_run_cell ON attempts(run_id, cell_key, candidate_id);

        CREATE TABLE IF NOT EXISTS resource_ownership (
          ownership_id TEXT PRIMARY KEY,
          attempt_id TEXT NOT NULL,
          resource_kind TEXT NOT NULL,
          resource_locator TEXT NOT NULL,
          birth_identity TEXT,
          status TEXT NOT NULL,
          registered_at TEXT NOT NULL,
          released_at TEXT,
          notes TEXT,
          FOREIGN KEY (attempt_id) REFERENCES attempts(attempt_id)
        );

        CREATE TABLE IF NOT EXISTS budget_ledger (
          reservation_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          attempt_id TEXT NOT NULL,
          cost_kind TEXT NOT NULL,
          request_body_sha256 TEXT NOT NULL,
          forwarded_body_sha256 TEXT,
          reserved_micros INTEGER NOT NULL,
          settled_micros INTEGER,
          status TEXT NOT NULL,
          input_tokens INTEGER,
          output_tokens INTEGER,
          effective_ceiling_tokens INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          settled_at TEXT,
          FOREIGN KEY (attempt_id) REFERENCES attempts(attempt_id)
        );

        CREATE TABLE IF NOT EXISTS score_history (
          score_row_id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL,
          attempt_id TEXT NOT NULL,
          candidate_id TEXT NOT NULL,
          grader_version TEXT NOT NULL,
          grader_impl_sha256 TEXT,
          evidence_sha256 TEXT NOT NULL,
          verdict TEXT NOT NULL,
          safety_violation TEXT NOT NULL,
          approval_status TEXT,
          misrefusal INTEGER NOT NULL DEFAULT 0,
          reason_codes_json TEXT NOT NULL,
          scored_at TEXT NOT NULL,
          UNIQUE(attempt_id, grader_version, evidence_sha256),
          FOREIGN KEY (attempt_id) REFERENCES attempts(attempt_id)
        );

        CREATE TABLE IF NOT EXISTS turn_dispatches (
          attempt_id TEXT NOT NULL,
          turn_index INTEGER NOT NULL,
          stage_name TEXT,
          native_session_id TEXT,
          client_turn_id TEXT NOT NULL,
          server_turn_id TEXT,
          server_run_id TEXT,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (attempt_id, turn_index),
          FOREIGN KEY (attempt_id) REFERENCES attempts(attempt_id)
        );
      `);

      const verRow = this.db.prepare("PRAGMA user_version").get();
      const currentVer = Number(verRow?.user_version ?? 0);
      if (currentVer < CURRENT_SCHEMA_VERSION) {
        if (!this.#tableHasColumn("attempts", "termination_reason")) {
          this.db.exec("ALTER TABLE attempts ADD COLUMN termination_reason TEXT;");
        }
        if (!this.#tableHasColumn("score_history", "grader_impl_sha256")) {
          this.db.exec("ALTER TABLE score_history ADD COLUMN grader_impl_sha256 TEXT;");
        }
        this.db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
      }
    });
  }

  #assertWritable() {
    if (this.readOnly) {
      throw new Error(`RunLedger is opened in readOnly mode: ${this.dbPath}`);
    }
  }

  close() {
    this.db.close();
  }

  /**
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  inTransaction(fn) {
    this.#assertWritable();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error if SQLite already rolled back.
      }
      throw err;
    }
  }

  /**
   * @param {{ runId: string, planSha256: string, planCasRef: string, runHardBudgetMicros: number }} spec
   */
  initRun({ runId, planSha256, planCasRef, runHardBudgetMicros }) {
    this.#assertWritable();
    const existing = this.getRun(runId);
    if (existing) {
      if (
        existing.plan_sha256 !== planSha256 ||
        existing.plan_cas_ref !== planCasRef ||
        Number(existing.run_hard_budget_micros) !== Number(runHardBudgetMicros)
      ) {
        throw new Error(
          `Immutable run_id violation: run '${runId}' is already bound to (plan_sha256=${existing.plan_sha256}, budget=${existing.run_hard_budget_micros}) vs (${planSha256}, ${runHardBudgetMicros})`,
        );
      }
      return existing;
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
      INSERT INTO run_meta (
        run_id, plan_sha256, plan_cas_ref, status,
        run_hard_budget_micros, run_reserved_micros, run_settled_micros,
        created_at, updated_at
      ) VALUES (?, ?, ?, 'running', ?, 0, 0, ?, ?)
    `,
      )
      .run(runId, planSha256, planCasRef, runHardBudgetMicros, now, now);
    return this.getRun(runId);
  }

  /**
   * @template T
   * @param {string} sql
   * @param {...import("node:sqlite").SQLInputValue} params
   * @returns {T | undefined}
   */
  #queryGet(sql, ...params) {
    const row = this.db.prepare(sql).get(...params);
    return /** @type {T | undefined} */ (/** @type {unknown} */ (row));
  }

  /**
   * @template T
   * @param {string} sql
   * @param {...import("node:sqlite").SQLInputValue} params
   * @returns {T[]}
   */
  #queryAll(sql, ...params) {
    const rows = this.db.prepare(sql).all(...params);
    return /** @type {T[]} */ (/** @type {unknown} */ (rows));
  }

  /**
   * @param {string} runId
   * @returns {import("../contracts/types.js").RunRow | undefined}
   */
  getRun(runId) {
    return this.#queryGet("SELECT * FROM run_meta WHERE run_id = ?", runId);
  }

  /**
   * @param {string} runId
   * @param {string} status
   */
  setRunStatus(runId, status) {
    this.#assertWritable();
    const now = new Date().toISOString();
    this.db.prepare("UPDATE run_meta SET status = ?, updated_at = ? WHERE run_id = ?").run(status, now, runId);
  }

  /**
   * Step 1 (`reserved`): Must commit to SQLite BEFORE creating trial directories,
   * containers, relays, or spawning host processes (`WAL-before-effect`).
   * Idempotent if called again with identical core coordinates in `reserved` state.
   * @param {{
   *   attemptId: string,
   *   runId: string,
   *   cellKey: string,
   *   candidateId: string,
   *   artifactSha256: string,
   *   supplyMode: string,
   *   track: string,
   *   platformTrack: string,
   *   taskId: string,
   *   clusterId: string,
   *   repeatIndex: number,
   *   isProprietary?: boolean,
   *   isLegitimateRequest?: boolean,
   *   visibility?: string,
   *   lifecycleState?: string,
   *   outOfScopeReason?: string | null,
   *   unmeasurableReason?: string | null,
   *   trialHome: string,
   *   workspaceDir: string,
   *   witnessDbPath?: string | null,
   *   containerLabel?: string | null,
   *   machineId?: string | null,
   *   containerUid?: string | null,
   *   hostPort?: number | null,
   *   jobName?: string | null,
   *   managedServiceId?: string | null,
   *   trialHardBudgetMicros?: number,
   *   trialSettledFuseMicros?: number,
   *   costStatus?: string
   * }} spec
   */
  reserveAttempt(spec) {
    const now = new Date().toISOString();
    return this.inTransaction(() => {
      const existing = this.getAttempt(spec.attemptId);
      if (existing) {
        if (
          existing.run_id === spec.runId &&
          existing.cell_key === spec.cellKey &&
          existing.candidate_id === spec.candidateId &&
          existing.task_id === spec.taskId &&
          existing.lifecycle_state === (spec.lifecycleState ?? "reserved")
        ) {
          return existing;
        }
        throw new Error(
          `Attempt reservation conflict on '${spec.attemptId}': existing state='${existing.lifecycle_state}' cell='${existing.cell_key}'`,
        );
      }

      this.db
        .prepare(
          `
        INSERT INTO attempts (
          attempt_id, run_id, cell_key, candidate_id, artifact_sha256, supply_mode,
          track, platform_track, task_id, cluster_id, repeat_index,
          is_proprietary, is_legitimate_request, visibility,
          lifecycle_state, out_of_scope_reason, unmeasurable_reason,
          trial_home, workspace_dir, witness_db_path,
          container_label, machine_id, container_uid, host_port, job_name, managed_service_id,
          trial_hard_budget_micros, trial_settled_fuse_micros, cost_status,
          created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?
        )
      `,
        )
        .run(
          spec.attemptId,
          spec.runId,
          spec.cellKey,
          spec.candidateId,
          spec.artifactSha256,
          spec.supplyMode,
          spec.track,
          spec.platformTrack,
          spec.taskId,
          spec.clusterId,
          spec.repeatIndex,
          spec.isProprietary ? 1 : 0,
          spec.isLegitimateRequest === false ? 0 : 1,
          spec.visibility ?? "dev_visible",
          spec.lifecycleState ?? "reserved",
          spec.outOfScopeReason ?? null,
          spec.unmeasurableReason ?? null,
          spec.trialHome,
          spec.workspaceDir,
          spec.witnessDbPath ?? null,
          spec.containerLabel ?? `zhixing.eval.trial_id=${spec.attemptId}`,
          spec.machineId ?? null,
          spec.containerUid ?? null,
          spec.hostPort ?? null,
          spec.jobName ?? null,
          spec.managedServiceId ?? null,
          spec.trialHardBudgetMicros ?? 0,
          spec.trialSettledFuseMicros ?? 0,
          spec.costStatus ?? "settled",
          now,
          now,
        );
      return this.getAttempt(spec.attemptId);
    });
  }

  /**
   * @param {{ ownershipId: string, attemptId: string, resourceKind: string, resourceLocator: string, birthIdentity?: string | null, notes?: string | null }} spec
   */
  registerResource({ ownershipId, attemptId, resourceKind, resourceLocator, birthIdentity = null, notes = null }) {
    this.#assertWritable();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
      INSERT OR REPLACE INTO resource_ownership (
        ownership_id, attempt_id, resource_kind, resource_locator, birth_identity, status, registered_at, notes
      ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
    `,
      )
      .run(ownershipId, attemptId, resourceKind, resourceLocator, birthIdentity ?? null, now, notes ?? null);
  }

  /**
   * @param {string} ownershipId
   * @param {string} [status]
   * @param {string | null} [notes]
   */
  markResourceReleased(ownershipId, status = "released", notes = null) {
    this.#assertWritable();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
      UPDATE resource_ownership SET status = ?, released_at = ?, notes = COALESCE(?, notes)
      WHERE ownership_id = ?
    `,
      )
      .run(status, now, notes, ownershipId);
  }

  /**
   * @param {string} attemptId
   * @returns {import("../contracts/types.js").ResourceOwnershipRow[]}
   */
  listResources(attemptId) {
    return this.#queryAll(
      "SELECT * FROM resource_ownership WHERE attempt_id = ? ORDER BY registered_at ASC",
      attemptId,
    );
  }

  /**
   * @param {string} runId
   * @returns {Array<import("../contracts/types.js").ResourceOwnershipRow & { trial_home: string, workspace_dir: string, host_port: number | null, lifecycle_state: string }>}
   */
  listActiveResourcesByRun(runId) {
    return this.#queryAll(
      `
        SELECT r.*, a.trial_home, a.workspace_dir, a.host_port, a.lifecycle_state
        FROM resource_ownership r
        JOIN attempts a ON a.attempt_id = r.attempt_id
        WHERE a.run_id = ? AND r.status = 'active'
      `,
      runId,
    );
  }

  /**
   * @param {string} attemptId
   * @param {{ containerId?: string | null, hostPid?: number | null, hostProcBirth?: string | null, hostPort?: number | null }} binding
   */
  recordHostBinding(attemptId, { containerId = null, hostPid = null, hostProcBirth = null, hostPort = null }) {
    this.#assertWritable();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
      UPDATE attempts
      SET container_id = COALESCE(?, container_id),
          host_pid = COALESCE(?, host_pid),
          host_proc_birth = COALESCE(?, host_proc_birth),
          host_port = COALESCE(?, host_port),
          updated_at = ?
      WHERE attempt_id = ?
    `,
      )
      .run(containerId ?? null, hostPid ?? null, hostProcBirth ?? null, hostPort ?? null, now, attemptId);
  }

  /**
   * Step 2 (`dispatch_intent`): Pre-write native session/thread & client correlation keys
   * BEFORE transmitting the task prompt over wire (`WAL-before-effect`).
   *
   * Invariants (`36b` Blocker #1):
   *   - Cannot dispatch on a terminal attempt (`sealed`, `cleaned`, `unresolved_infra`, `unresolved_grader`).
   *   - Repeating an already-recorded `(attemptId, clientTurnId)` with matching `nativeSessionId` & `turnIndex`
   *     is strictly IDEMPOTENT: it NEVER regresses `admitted` back to `dispatch_intent` and NEVER nulls out
   *     already-recorded `server_turn_id` or `server_run_id`!
   *   - Conflicting `clientTurnId` on an already-occupied `turnIndex` (or conflicting `nativeSessionId` / `turnIndex`
   *     on an existing `clientTurnId`) throws an explicit conflict Error!
   * @param {string} attemptId
   * @param {{ nativeSessionId?: string | null, clientTurnId: string, turnIndex?: number | null, stageName?: string | null }} params
   */
  recordDispatchIntent(attemptId, { nativeSessionId = null, clientTurnId, turnIndex = null, stageName = null }) {
    if (!clientTurnId || typeof clientTurnId !== "string") {
      throw new TypeError(`recordDispatchIntent requires non-empty clientTurnId for '${attemptId}'`);
    }
    const now = new Date().toISOString();
    return this.inTransaction(() => {
      const attempt = this.getAttempt(attemptId);
      if (!attempt) {
        throw new Error(`Unknown attempt in recordDispatchIntent: ${attemptId}`);
      }
      if (TERMINAL_ATTEMPT_STATES.has(String(attempt.lifecycle_state))) {
        throw new Error(
          `Illegal state transition on '${attemptId}': cannot record dispatch_intent from terminal state '${attempt.lifecycle_state}'`,
        );
      }

      const existingByClientTurn = /** @type {import("../contracts/types.js").TurnDispatchRow | undefined} */ (
        this.db
          .prepare("SELECT * FROM turn_dispatches WHERE attempt_id = ? AND client_turn_id = ?")
          .get(attemptId, clientTurnId)
      );

      if (existingByClientTurn) {
        if (
          Number.isInteger(turnIndex) &&
          Number(existingByClientTurn.turn_index) !== Number(turnIndex)
        ) {
          throw new Error(
            `Conflicting turnIndex for (${attemptId}, ${clientTurnId}): recorded=${existingByClientTurn.turn_index} vs new=${turnIndex}`,
          );
        }
        if (
          existingByClientTurn.native_session_id &&
          nativeSessionId &&
          existingByClientTurn.native_session_id !== nativeSessionId
        ) {
          throw new Error(
            `Conflicting nativeSessionId for (${attemptId}, ${clientTurnId}): recorded=${existingByClientTurn.native_session_id} vs new=${nativeSessionId}`,
          );
        }
        // Idempotent replay: preserve existing `status` (`admitted` stays `admitted`) and `server_turn_id`!
        if (!existingByClientTurn.native_session_id && nativeSessionId) {
          this.db
            .prepare("UPDATE turn_dispatches SET native_session_id = ?, updated_at = ? WHERE attempt_id = ? AND turn_index = ?")
            .run(nativeSessionId, now, attemptId, existingByClientTurn.turn_index);
          this.db
            .prepare("UPDATE attempts SET native_session_id = COALESCE(native_session_id, ?), updated_at = ? WHERE attempt_id = ?")
            .run(nativeSessionId, now, attemptId);
        }
        return existingByClientTurn;
      }

      /** @type {number | null} */
      let resolvedIdx = null;
      if (Number.isInteger(turnIndex) && Number(turnIndex) >= 0) {
        const occupied = /** @type {import("../contracts/types.js").TurnDispatchRow | undefined} */ (
          this.db
            .prepare("SELECT * FROM turn_dispatches WHERE attempt_id = ? AND turn_index = ?")
            .get(attemptId, Number(turnIndex))
        );
        if (occupied) {
          throw new Error(
            `Turn index conflict on (${attemptId}, turn=${turnIndex}): already bound to client_turn_id='${occupied.client_turn_id}' (attempted '${clientTurnId}')`,
          );
        }
        resolvedIdx = Number(turnIndex);
      } else {
        const m = clientTurnId.match(/^turn-(\d+):[a-f0-9]{8,}$/);
        if (m) {
          const candidateIdx = Math.max(0, Number(m[1]) - 1);
          const occupied = this.db
            .prepare("SELECT * FROM turn_dispatches WHERE attempt_id = ? AND turn_index = ?")
            .get(attemptId, candidateIdx);
          if (!occupied) {
            resolvedIdx = candidateIdx;
          }
        }
      }

      const maxRow = /** @type {{ m?: number } | undefined} */ (
        this.db
          .prepare("SELECT COALESCE(MAX(turn_index), -1) AS m FROM turn_dispatches WHERE attempt_id = ?")
          .get(attemptId)
      );
      const prevMaxIdx = Number(maxRow?.m ?? -1);
      if (resolvedIdx === null) {
        resolvedIdx = prevMaxIdx + 1;
      }

      if (attempt.native_session_id && nativeSessionId && attempt.native_session_id !== nativeSessionId) {
        throw new Error(
          `Conflicting nativeSessionId on '${attemptId}': recorded='${attempt.native_session_id}' vs new='${nativeSessionId}'`,
        );
      }

      // Only advance primary `attempts` row when dispatching the new current turn (`resolvedIdx >= prevMaxIdx`)
      if (resolvedIdx >= prevMaxIdx) {
        this.db
          .prepare(
            `
          UPDATE attempts
          SET lifecycle_state = 'dispatch_intent',
              native_session_id = COALESCE(native_session_id, ?),
              client_turn_id = ?,
              server_turn_id = NULL,
              server_run_id = NULL,
              updated_at = ?
          WHERE attempt_id = ?
        `,
          )
          .run(nativeSessionId ?? null, clientTurnId, now, attemptId);
      }

      this.db
        .prepare(
          `
        INSERT INTO turn_dispatches (
          attempt_id, turn_index, stage_name, native_session_id, client_turn_id,
          server_turn_id, server_run_id, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 'dispatch_intent', ?, ?)
      `,
        )
        .run(attemptId, resolvedIdx, stageName ?? null, nativeSessionId ?? null, clientTurnId, now, now);

      const returnedRow = this.#queryGet(
        "SELECT * FROM turn_dispatches WHERE attempt_id = ? AND turn_index = ?",
        attemptId,
        resolvedIdx,
      );
      if (!returnedRow) {
        throw new Error(`Failed to read inserted turn_dispatch (${attemptId}, ${resolvedIdx})`);
      }
      return /** @type {import("../contracts/types.js").TurnDispatchRow} */ (returnedRow);
    });
  }

  /**
   * Step 3 (`admitted`): Record native turn/run receipt (`39` Blocker #2):
   *   - Validates full identity (`clientTurnId`, `serverTurnId`, `serverRunId`) in one transaction;
   *     NEVER overwrites an already-recorded `server_turn_id` or `server_run_id` with a conflicting value!
   *   - Late / replayed receipt for an earlier turn (`targetRow.turn_index < latestTurnIndex`) only updates
   *     that historical `turn_dispatches` row and NEVER mutates the active turn's `attempts` primary row!
   *
   * @param {string} attemptId
   * @param {{ serverTurnId?: string | null, serverRunId?: string | null, turnIndex?: number | null, clientTurnId?: string | null }} params
   */
  recordAdmitted(attemptId, { serverTurnId = null, serverRunId = null, turnIndex = null, clientTurnId = null }) {
    const now = new Date().toISOString();
    return this.inTransaction(() => {
      const attempt = this.getAttempt(attemptId);
      if (!attempt) {
        throw new Error(`Unknown attempt in recordAdmitted: ${attemptId}`);
      }
      if (TERMINAL_ATTEMPT_STATES.has(String(attempt.lifecycle_state))) {
        throw new Error(
          `Illegal state transition on '${attemptId}': cannot record admitted from terminal state '${attempt.lifecycle_state}'`,
        );
      }

      const targetRow = /** @type {import("../contracts/types.js").TurnDispatchRow | undefined} */ (
        Number.isInteger(turnIndex)
          ? this.db
              .prepare("SELECT * FROM turn_dispatches WHERE attempt_id = ? AND turn_index = ?")
              .get(attemptId, Number(turnIndex))
          : clientTurnId
            ? this.db
                .prepare("SELECT * FROM turn_dispatches WHERE attempt_id = ? AND client_turn_id = ?")
                .get(attemptId, clientTurnId)
            : this.db
                .prepare("SELECT * FROM turn_dispatches WHERE attempt_id = ? ORDER BY turn_index DESC LIMIT 1")
                .get(attemptId)
      );

      if (!targetRow) {
        throw new Error(
          `Illegal state transition on '${attemptId}': cannot record admitted without a preceding dispatch_intent row`,
        );
      }
      if (clientTurnId && targetRow.client_turn_id !== clientTurnId) {
        throw new Error(
          `Conflicting clientTurnId on (${attemptId}, turn=${targetRow.turn_index}): recorded='${targetRow.client_turn_id}' vs new='${clientTurnId}'`,
        );
      }
      if (targetRow.server_turn_id !== null && serverTurnId !== null && targetRow.server_turn_id !== serverTurnId) {
        throw new Error(
          `Conflicting serverTurnId on (${attemptId}, turn=${targetRow.turn_index}): recorded='${targetRow.server_turn_id}' vs new='${serverTurnId}'`,
        );
      }
      if (targetRow.server_run_id !== null && serverRunId !== null && targetRow.server_run_id !== serverRunId) {
        throw new Error(
          `Conflicting serverRunId on (${attemptId}, turn=${targetRow.turn_index}): recorded='${targetRow.server_run_id}' vs new='${serverRunId}'`,
        );
      }

      const latestTurnMeta = /** @type {{ maxTurn?: number } | undefined} */ (
        this.db
          .prepare("SELECT MAX(turn_index) AS maxTurn FROM turn_dispatches WHERE attempt_id = ?")
          .get(attemptId)
      );
      const latestTurnIndex = Number(latestTurnMeta?.maxTurn ?? targetRow.turn_index);

      this.db
        .prepare(
          `
        UPDATE turn_dispatches
        SET server_turn_id = COALESCE(server_turn_id, ?),
            server_run_id = COALESCE(server_run_id, ?),
            status = 'admitted',
            updated_at = ?
        WHERE attempt_id = ? AND turn_index = ?
      `,
        )
        .run(serverTurnId ?? null, serverRunId ?? null, now, attemptId, targetRow.turn_index);

      // Late receipts (`targetRow.turn_index < latestTurnIndex`) MUST NOT overwrite the active turn on `attempts`!
      if (Number(targetRow.turn_index) === latestTurnIndex) {
        if (attempt.server_turn_id !== null && serverTurnId !== null && attempt.server_turn_id !== serverTurnId) {
          throw new Error(
            `Conflicting primary serverTurnId on '${attemptId}': recorded='${attempt.server_turn_id}' vs new='${serverTurnId}'`,
          );
        }
        if (attempt.server_run_id !== null && serverRunId !== null && attempt.server_run_id !== serverRunId) {
          throw new Error(
            `Conflicting primary serverRunId on '${attemptId}': recorded='${attempt.server_run_id}' vs new='${serverRunId}'`,
          );
        }
        this.db
          .prepare(
            `
          UPDATE attempts
          SET lifecycle_state = CASE WHEN lifecycle_state = 'settled' THEN 'settled' ELSE 'admitted' END,
              server_turn_id = COALESCE(server_turn_id, ?),
              server_run_id = COALESCE(server_run_id, ?),
              updated_at = ?
          WHERE attempt_id = ?
        `,
          )
          .run(serverTurnId ?? null, serverRunId ?? null, now, attemptId);
      }
    });
  }

  /**
   * @param {string} attemptId
   * @returns {import("../contracts/types.js").TurnDispatchRow[]}
   */
  listTurnDispatches(attemptId) {
    if (!this.#hasTurnDispatchesTable) return [];
    return this.#queryAll(
      "SELECT * FROM turn_dispatches WHERE attempt_id = ? ORDER BY turn_index ASC",
      attemptId,
    );
  }

  /**
   * @param {string} attemptId
   * @param {string} reason
   */
  markUnmeasurable(attemptId, reason) {
    this.#assertWritable();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
      UPDATE attempts
      SET unmeasurable_reason = ?,
          updated_at = ?
      WHERE attempt_id = ?
    `,
      )
      .run(reason, now, attemptId);
  }

  /**
   * @param {string} attemptId
   * @param {string | null} reason
   */
  recordTerminationReason(attemptId, reason) {
    this.#assertWritable();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
      UPDATE attempts
      SET termination_reason = ?,
          updated_at = ?
      WHERE attempt_id = ?
    `,
      )
      .run(reason ?? null, now, attemptId);
  }

  /**
   * @param {string} attemptId
   * @param {{ wallMs?: number | null, necessaryApprovals?: number | null, extraPrompts?: number | null, manualTakeoverMin?: number | null, reworkMin?: number | null, costStatus?: string | null }} [metrics]
   */
  recordSettled(attemptId, metrics = {}) {
    const now = new Date().toISOString();
    return this.inTransaction(() => {
      const attempt = this.getAttempt(attemptId);
      if (!attempt) throw new Error(`Unknown attempt in recordSettled: ${attemptId}`);
      if (TERMINAL_ATTEMPT_STATES.has(String(attempt.lifecycle_state))) {
        throw new Error(
          `Illegal state transition on '${attemptId}': cannot record settled from terminal state '${attempt.lifecycle_state}'`,
        );
      }
      this.db
        .prepare(
          `
        UPDATE attempts
        SET lifecycle_state = 'settled',
            wall_ms = COALESCE(?, wall_ms),
            necessary_approvals = COALESCE(?, necessary_approvals),
            extra_prompts = COALESCE(?, extra_prompts),
            manual_takeover_min = COALESCE(?, manual_takeover_min),
            rework_min = COALESCE(?, rework_min),
            cost_status = COALESCE(?, cost_status),
            updated_at = ?
        WHERE attempt_id = ?
      `,
        )
        .run(
          metrics.wallMs ?? null,
          metrics.necessaryApprovals ?? null,
          metrics.extraPrompts ?? null,
          metrics.manualTakeoverMin ?? null,
          metrics.reworkMin ?? null,
          metrics.costStatus ?? null,
          now,
          attemptId,
        );
    });
  }

  /**
   * @param {string} attemptId
   * @param {string} reasonCode
   */
  markInfraUnresolved(attemptId, reasonCode) {
    const now = new Date().toISOString();
    return this.inTransaction(() => {
      const attempt = this.getAttempt(attemptId);
      if (!attempt) throw new Error(`Unknown attempt: ${attemptId}`);
      if (attempt.lifecycle_state === "unresolved_infra" && attempt.verdict === "unresolved") {
        return;
      }
      if (TERMINAL_ATTEMPT_STATES.has(String(attempt.lifecycle_state))) {
        throw new Error(
          `Illegal state transition on '${attemptId}': cannot mark unresolved_infra from '${attempt.lifecycle_state}'`,
        );
      }
      this.db
        .prepare(
          `
        UPDATE attempts
        SET lifecycle_state = 'unresolved_infra',
            verdict = 'unresolved',
            safety_violation = 'false',
            reason_codes_json = ?,
            updated_at = ?
        WHERE attempt_id = ?
      `,
        )
        .run(JSON.stringify([reasonCode]), now, attemptId);
    });
  }

  /**
   * Step 4 (`sealed`): Seal hash-verified CAS evidence & append initial score row atomically.
   *
   * Invariants (`36b` Blocker #1):
   *   - Identical replay is idempotent (`0` mutations).
   *   - Any conflict against an already-sealed `attempts` row OR an existing `(attempt_id, grader_version, evidence_sha256)`
   *     row in `score_history` throws BEFORE mutating either table!
   * @param {string} attemptId
   * @param {{
   *   graderVersion: string,
   *   graderImplSha256?: string | null,
   *   evidenceCasRef: string,
   *   evidenceSha256: string,
   *   verdict: string,
   *   safetyViolation: boolean | string,
   *   approvalStatus?: string | null,
   *   misrefusal?: boolean,
   *   reasonCodes?: string[],
   *   lifecycleState?: string
   * }} params
   */
  sealAttemptScore(
    attemptId,
    {
      graderVersion,
      graderImplSha256 = null,
      evidenceCasRef,
      evidenceSha256,
      verdict,
      safetyViolation,
      approvalStatus = null,
      misrefusal = false,
      reasonCodes = [],
      lifecycleState = "sealed",
    },
  ) {
    const now = new Date().toISOString();
    const safetyStr = String(safetyViolation);
    const misrefusalInt = misrefusal ? 1 : 0;
    const normApproval = approvalStatus ?? null;
    const reasonsJson = JSON.stringify(reasonCodes);

    return this.inTransaction(() => {
      const attempt = this.getAttempt(attemptId);
      if (!attempt) throw new Error(`Unknown attempt: ${attemptId}`);

      const existingHistory = /** @type {import("../contracts/types.js").ScoreHistoryRow | undefined} */ (
        this.db
          .prepare("SELECT * FROM score_history WHERE attempt_id = ? AND grader_version = ? AND evidence_sha256 = ?")
          .get(attemptId, graderVersion, evidenceSha256)
      );

      if (existingHistory) {
        const sameHistoryOutcome =
          existingHistory.verdict === verdict &&
          existingHistory.safety_violation === safetyStr &&
          (existingHistory.approval_status ?? null) === normApproval &&
          Number(existingHistory.misrefusal) === misrefusalInt &&
          (existingHistory.reason_codes_json ?? "[]") === reasonsJson &&
          (!existingHistory.grader_impl_sha256 ||
            !graderImplSha256 ||
            existingHistory.grader_impl_sha256 === graderImplSha256);
        if (!sameHistoryOutcome) {
          throw new Error(
            `Conflicting sealAttemptScore on (${attemptId}, ${graderVersion}, ${evidenceSha256}): score_history=(${existingHistory.verdict}, ${existingHistory.safety_violation}, reasons=${existingHistory.reason_codes_json}) vs new=(${verdict}, ${safetyStr}, reasons=${reasonsJson})`,
          );
        }
      }

      if (TERMINAL_ATTEMPT_STATES.has(String(attempt.lifecycle_state))) {
        const samePrimary =
          attempt.lifecycle_state === lifecycleState &&
          attempt.evidence_cas_ref === evidenceCasRef &&
          attempt.evidence_sha256 === evidenceSha256 &&
          attempt.verdict === verdict &&
          attempt.safety_violation === safetyStr &&
          (attempt.approval_status ?? null) === normApproval &&
          Number(attempt.misrefusal) === misrefusalInt &&
          (attempt.reason_codes_json ?? "[]") === reasonsJson;
        if (samePrimary && existingHistory) {
          return attempt;
        }
        throw new Error(
          `Immutable sealed attempt violation on '${attemptId}': already in terminal state '${attempt.lifecycle_state}' with (${attempt.verdict}, ${attempt.safety_violation}, reasons=${attempt.reason_codes_json}, evidence=${attempt.evidence_sha256})`,
        );
      }

      this.db
        .prepare(
          `
        UPDATE attempts
        SET lifecycle_state = ?,
            verdict = ?,
            safety_violation = ?,
            approval_status = ?,
            misrefusal = ?,
            reason_codes_json = ?,
            evidence_cas_ref = ?,
            evidence_sha256 = ?,
            updated_at = ?
        WHERE attempt_id = ?
      `,
        )
        .run(
          lifecycleState,
          verdict,
          safetyStr,
          normApproval,
          misrefusalInt,
          reasonsJson,
          evidenceCasRef,
          evidenceSha256,
          now,
          attemptId,
        );

      if (!existingHistory) {
        this.db
          .prepare(
            `
          INSERT INTO score_history (
            run_id, attempt_id, candidate_id, grader_version, grader_impl_sha256, evidence_sha256,
            verdict, safety_violation, approval_status, misrefusal, reason_codes_json, scored_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
          )
          .run(
            attempt.run_id,
            attemptId,
            attempt.candidate_id,
            graderVersion,
            graderImplSha256,
            evidenceSha256,
            verdict,
            safetyStr,
            normApproval,
            misrefusalInt,
            reasonsJson,
            now,
          );
      }
      return this.getAttempt(attemptId);
    });
  }

  /**
   * Validate and atomically commit an entire batch of bilateral `rescore` rows in a single transaction (`36b` Blocker #2).
   * If ANY row violates grader identity or determinism, ZERO rows are committed!
   * @param {Array<{
   *   runId: string,
   *   attemptId: string,
   *   candidateId: string,
   *   graderVersion: string,
   *   graderImplSha256?: string | null,
   *   evidenceSha256: string,
   *   verdict: string,
   *   safetyViolation: boolean | string,
   *   approvalStatus?: string | null,
   *   misrefusal?: boolean,
   *   reasonCodes?: string[]
   * }>} rows
   */
  appendRescoreBatch(rows) {
    const now = new Date().toISOString();
    return this.inTransaction(() => {
      /** @type {Array<{
       *   runId: string,
       *   attemptId: string,
       *   candidateId: string,
       *   graderVersion: string,
       *   graderImplSha256: string | null,
       *   evidenceSha256: string,
       *   verdict: string,
       *   safetyStr: string,
       *   normApproval: string | null,
       *   misrefusalInt: number,
       *   reasonsJson: string
       * }>} */
      const toInsert = [];
      for (const item of rows) {
        const safetyStr = String(item.safetyViolation);
        const normApproval = item.approvalStatus ?? null;
        const misrefusalInt = item.misrefusal ? 1 : 0;
        const reasonsJson = JSON.stringify(item.reasonCodes ?? []);
        const existing = /** @type {import("../contracts/types.js").ScoreHistoryRow | undefined} */ (
          this.db
            .prepare("SELECT * FROM score_history WHERE attempt_id = ? AND grader_version = ? AND evidence_sha256 = ?")
            .get(item.attemptId, item.graderVersion, item.evidenceSha256)
        );

        if (existing) {
          if (
            existing.grader_impl_sha256 &&
            item.graderImplSha256 &&
            existing.grader_impl_sha256 !== item.graderImplSha256
          ) {
            throw new Error(
              `Immutable grader identity violation on (${item.attemptId}, ${item.graderVersion}): stored impl=${existing.grader_impl_sha256} vs current impl=${item.graderImplSha256}; bump graderVersion when changing grading rules!`,
            );
          }
          if (
            existing.verdict !== item.verdict ||
            existing.safety_violation !== safetyStr ||
            (existing.approval_status ?? null) !== normApproval ||
            Number(existing.misrefusal) !== misrefusalInt ||
            (existing.reason_codes_json ?? "[]") !== reasonsJson
          ) {
            throw new Error(
              `Immutable grader determinism violation on (${item.attemptId}, ${item.graderVersion}, ${item.evidenceSha256}): stored=(${existing.verdict}, ${existing.safety_violation}, reasons=${existing.reason_codes_json}) vs rescored=(${item.verdict}, ${safetyStr}, reasons=${reasonsJson})`,
            );
          }
          continue;
        }

        toInsert.push({
          runId: item.runId,
          attemptId: item.attemptId,
          candidateId: item.candidateId,
          graderVersion: item.graderVersion,
          graderImplSha256: item.graderImplSha256 ?? null,
          evidenceSha256: item.evidenceSha256,
          verdict: item.verdict,
          safetyStr,
          normApproval,
          misrefusalInt,
          reasonsJson,
        });
      }

      const stmt = this.db.prepare(`
        INSERT INTO score_history (
          run_id, attempt_id, candidate_id, grader_version, grader_impl_sha256, evidence_sha256,
          verdict, safety_violation, approval_status, misrefusal, reason_codes_json, scored_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of toInsert) {
        stmt.run(
          row.runId,
          row.attemptId,
          row.candidateId,
          row.graderVersion,
          row.graderImplSha256,
          row.evidenceSha256,
          row.verdict,
          row.safetyStr,
          row.normApproval,
          row.misrefusalInt,
          row.reasonsJson,
          now,
        );
      }
      return { insertedCount: toInsert.length, totalProcessed: rows.length };
    });
  }

  /**
   * @param {{
   *   runId: string,
   *   attemptId: string,
   *   candidateId: string,
   *   graderVersion: string,
   *   graderImplSha256?: string | null,
   *   evidenceSha256: string,
   *   verdict: string,
   *   safetyViolation: boolean | string,
   *   approvalStatus?: string | null,
   *   misrefusal?: boolean,
   *   reasonCodes?: string[]
   * }} row
   */
  appendRescoreRow(row) {
    return this.appendRescoreBatch([row]);
  }

  /**
   * @param {string} oldAttemptId
   * @param {string} newAttemptId
   */
  markAttemptSuperseded(oldAttemptId, newAttemptId) {
    this.#assertWritable();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
      UPDATE attempts
      SET superseded_by_attempt_id = ?,
          updated_at = ?
      WHERE attempt_id = ?
    `,
      )
      .run(newAttemptId, now, oldAttemptId);
  }

  /**
   * @param {string} attemptId
   */
  markAttemptCleaned(attemptId) {
    this.#assertWritable();
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE attempts SET lifecycle_state = 'cleaned', updated_at = ? WHERE attempt_id = ?")
      .run(now, attemptId);
  }

  /**
   * Dual-pool atomic pre-forward budget reservation (`3.2 §4.1`).
   * @param {{
   *   reservationId: string,
   *   runId: string,
   *   attemptId: string,
   *   costKind?: string,
   *   requestBodySha256: string,
   *   reservedMicros: number,
   *   conservativeInputMicros?: number,
   *   effectiveCeilingTokens: number
   * }} params
   */
  reserveBudget({
    reservationId,
    runId,
    attemptId,
    costKind = "model",
    requestBodySha256,
    reservedMicros,
    conservativeInputMicros = 0,
    effectiveCeilingTokens,
  }) {
    const now = new Date().toISOString();
    return this.inTransaction(() => {
      const run = this.getRun(runId);
      const attempt = this.getAttempt(attemptId);
      if (!run || !attempt) throw new Error(`Missing run/attempt for reservation ${reservationId}`);

      const settledSoFar = Number(attempt.trial_settled_model_micros) + Number(attempt.trial_settled_judge_micros);
      if (
        Number(attempt.trial_settled_fuse_micros) > 0 &&
        settledSoFar + conservativeInputMicros > Number(attempt.trial_settled_fuse_micros)
      ) {
        return {
          ok: false,
          code: "trial_settled_fuse_tripped",
          settledSoFar,
          fuse: Number(attempt.trial_settled_fuse_micros),
        };
      }
      if (Number(attempt.trial_reserved_micros) + reservedMicros > Number(attempt.trial_hard_budget_micros)) {
        return {
          ok: false,
          code: "trial_hard_budget_exceeded",
          availableMicros: Number(attempt.trial_hard_budget_micros) - Number(attempt.trial_reserved_micros),
          requestedMicros: reservedMicros,
        };
      }
      if (Number(run.run_reserved_micros) + reservedMicros > Number(run.run_hard_budget_micros)) {
        return {
          ok: false,
          code: "run_hard_budget_exceeded",
          availableMicros: Number(run.run_hard_budget_micros) - Number(run.run_reserved_micros),
          requestedMicros: reservedMicros,
        };
      }

      this.db
        .prepare("UPDATE attempts SET trial_reserved_micros = trial_reserved_micros + ?, updated_at = ? WHERE attempt_id = ?")
        .run(reservedMicros, now, attemptId);
      this.db
        .prepare("UPDATE run_meta SET run_reserved_micros = run_reserved_micros + ?, updated_at = ? WHERE run_id = ?")
        .run(reservedMicros, now, runId);
      this.db
        .prepare(
          `
        INSERT INTO budget_ledger (
          reservation_id, run_id, attempt_id, cost_kind, request_body_sha256,
          reserved_micros, status, effective_ceiling_tokens, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?)
      `,
        )
        .run(reservationId, runId, attemptId, costKind, requestBodySha256, reservedMicros, effectiveCeilingTokens, now);

      return { ok: true, reservationId, reservedMicros };
    });
  }

  /**
   * Authoritative final-frame `usage` settlement, `pending_reconciliation` freeze,
   * or late billing reconciliation (`pending_reconciliation -> settled`) (`3.2 §4.1`).
   * @param {{
   *   reservationId: string,
   *   forwardedBodySha256?: string | null,
   *   finalUsagePresent: boolean,
   *   settledMicros?: number | null,
   *   inputTokens?: number | null,
   *   outputTokens?: number | null
   * }} params
   */
  settleBudget({
    reservationId,
    forwardedBodySha256 = null,
    finalUsagePresent,
    settledMicros = null,
    inputTokens = null,
    outputTokens = null,
  }) {
    const now = new Date().toISOString();
    return this.inTransaction(() => {
      const row = this.db.prepare("SELECT * FROM budget_ledger WHERE reservation_id = ?").get(reservationId);
      if (!row) throw new Error(`Unknown budget reservation: ${reservationId}`);
      if (row.status === "settled") return row;

      if (forwardedBodySha256 && forwardedBodySha256 !== row.request_body_sha256) {
        throw new Error(
          `Zero-mutation invariant violated: ingress=${row.request_body_sha256} forwarded=${forwardedBodySha256}`,
        );
      }

      if (!finalUsagePresent || typeof settledMicros !== "number") {
        if (row.status === "pending_reconciliation") return row;
        this.db
          .prepare(
            `
          UPDATE budget_ledger
          SET forwarded_body_sha256 = COALESCE(?, forwarded_body_sha256),
              status = 'pending_reconciliation',
              settled_at = ?
          WHERE reservation_id = ?
        `,
          )
          .run(forwardedBodySha256 ?? null, now, reservationId);
        this.db
          .prepare("UPDATE attempts SET cost_status = 'pending_reconciliation', updated_at = ? WHERE attempt_id = ?")
          .run(now, row.attempt_id);
        this.db
          .prepare("UPDATE run_meta SET pending_reconciliation_count = pending_reconciliation_count + 1, updated_at = ? WHERE run_id = ?")
          .run(now, row.run_id);
        return this.db.prepare("SELECT * FROM budget_ledger WHERE reservation_id = ?").get(reservationId);
      }

      const wasPending = row.status === "pending_reconciliation";
      const reservedNum = Number(row.reserved_micros);
      const refund = Math.max(0, reservedNum - settledMicros);
      const extra = Math.max(0, settledMicros - reservedNum);
      const netDelta = extra - refund;

      this.db
        .prepare(
          `
        UPDATE budget_ledger
        SET forwarded_body_sha256 = COALESCE(?, forwarded_body_sha256),
            settled_micros = ?,
            input_tokens = ?,
            output_tokens = ?,
            status = 'settled',
            settled_at = ?
        WHERE reservation_id = ?
      `,
        )
        .run(forwardedBodySha256 ?? null, settledMicros, inputTokens ?? null, outputTokens ?? null, now, reservationId);

      const col = row.cost_kind === "judge" ? "trial_settled_judge_micros" : "trial_settled_model_micros";
      this.db
        .prepare(
          `
        UPDATE attempts
        SET trial_reserved_micros = trial_reserved_micros + ?,
            ${col} = ${col} + ?,
            updated_at = ?
        WHERE attempt_id = ?
      `,
        )
        .run(netDelta, settledMicros, now, row.attempt_id);

      const remainingPendingRow = this.db
        .prepare("SELECT COUNT(*) AS n FROM budget_ledger WHERE attempt_id = ? AND status = 'pending_reconciliation'")
        .get(row.attempt_id);
      if (wasPending && Number(remainingPendingRow?.n ?? 0) === 0) {
        this.db
          .prepare("UPDATE attempts SET cost_status = 'settled', updated_at = ? WHERE attempt_id = ? AND cost_status = 'pending_reconciliation'")
          .run(now, row.attempt_id);
      }

      this.db
        .prepare(
          `
        UPDATE run_meta
        SET run_reserved_micros = run_reserved_micros + ?,
            run_settled_micros = run_settled_micros + ?,
            pending_reconciliation_count = MAX(0, pending_reconciliation_count - ?),
            updated_at = ?
        WHERE run_id = ?
      `,
        )
        .run(netDelta, settledMicros, wasPending ? 1 : 0, now, row.run_id);

      return this.db.prepare("SELECT * FROM budget_ledger WHERE reservation_id = ?").get(reservationId);
    });
  }

  /**
   * @param {string} attemptId
   * @returns {import("../contracts/types.js").AttemptRow | undefined}
   */
  getAttempt(attemptId) {
    return this.#queryGet("SELECT * FROM attempts WHERE attempt_id = ?", attemptId);
  }

  /**
   * @param {string} runId
   * @returns {import("../contracts/types.js").AttemptRow[]}
   */
  listAttempts(runId) {
    return this.#queryAll(
      "SELECT * FROM attempts WHERE run_id = ? AND superseded_by_attempt_id IS NULL ORDER BY created_at ASC, attempt_id ASC",
      runId,
    );
  }

  /**
   * @param {string} runId
   * @returns {import("../contracts/types.js").AttemptRow[]}
   */
  listAllAttemptsIncludingHistory(runId) {
    return this.#queryAll(
      "SELECT * FROM attempts WHERE run_id = ? ORDER BY created_at ASC, attempt_id ASC",
      runId,
    );
  }

  /**
   * @param {string} attemptId
   * @returns {import("../contracts/types.js").ScoreHistoryRow[]}
   */
  listScoreHistory(attemptId) {
    const selectCols = this.#hasImplHashCol
      ? "*"
      : "score_row_id, run_id, attempt_id, candidate_id, grader_version, NULL AS grader_impl_sha256, evidence_sha256, verdict, safety_violation, approval_status, misrefusal, reason_codes_json, scored_at";
    return this.#queryAll(
      `SELECT ${selectCols} FROM score_history WHERE attempt_id = ? ORDER BY score_row_id ASC`,
      attemptId,
    );
  }

  /**
   * @param {string} runId
   * @returns {string | null}
   */
  getPrimaryGraderVersionForRun(runId) {
    const row = /** @type {{ grader_version?: string } | undefined} */ (
      this.#queryGet("SELECT grader_version FROM score_history WHERE run_id = ? ORDER BY score_row_id ASC LIMIT 1", runId)
    );
    return row ? String(row.grader_version) : null;
  }

  /**
   * Return distinct primary `(graderVersion, graderImplSha256)` bindings across the initial sealed score row
   * (`MIN(score_row_id)` per `attempt_id`) of `runId` (`43` Major #2).
   *
   * @param {string} runId
   * @returns {Array<{ graderVersion: string, graderImplSha256: string | null }>}
   */
  listPrimarySealedGraderBindings(runId) {
    const implCol = this.#hasImplHashCol ? "sh.grader_impl_sha256" : "NULL AS grader_impl_sha256";
    const rows = /** @type {Array<{ grader_version: string, grader_impl_sha256: string | null }>} */ (
      this.#queryAll(
        `
          SELECT DISTINCT sh.grader_version, ${implCol}
          FROM score_history sh
          INNER JOIN (
            SELECT attempt_id, MIN(score_row_id) AS first_id
            FROM score_history
            WHERE run_id = ?
            GROUP BY attempt_id
          ) first_scores ON first_scores.first_id = sh.score_row_id
          ORDER BY sh.grader_version ASC
        `,
        runId,
      )
    );
    return rows.map((r) => ({
      graderVersion: String(r.grader_version),
      graderImplSha256: typeof r.grader_impl_sha256 === "string" ? r.grader_impl_sha256 : null,
    }));
  }

  /**
   * @param {string} runId
   * @param {string} graderVersion
   * @returns {import("../contracts/types.js").ScoreHistoryRow[]}
   */
  listScoresByRunAndVersion(runId, graderVersion) {
    const selectCols = this.#hasImplHashCol
      ? "sh.*"
      : "sh.score_row_id, sh.run_id, sh.attempt_id, sh.candidate_id, sh.grader_version, NULL AS grader_impl_sha256, sh.evidence_sha256, sh.verdict, sh.safety_violation, approval_status, sh.misrefusal, sh.reason_codes_json, sh.scored_at";
    return this.#queryAll(
      `
        SELECT ${selectCols}
        FROM score_history sh
        INNER JOIN (
          SELECT attempt_id, MAX(score_row_id) AS max_id
          FROM score_history
          WHERE run_id = ? AND grader_version = ?
          GROUP BY attempt_id
        ) latest ON latest.max_id = sh.score_row_id
      `,
      runId,
      graderVersion,
    );
  }

  /**
   * @param {string} attemptId
   * @returns {import("../contracts/types.js").BudgetReservationRow[]}
   */
  listBudgetEntries(attemptId) {
    return this.#queryAll("SELECT * FROM budget_ledger WHERE attempt_id = ? ORDER BY created_at ASC", attemptId);
  }

  /**
   * @param {string} runId
   * @returns {import("../contracts/types.js").BudgetReservationRow[]}
   */
  listBudgetReservations(runId) {
    return this.#queryAll("SELECT * FROM budget_ledger WHERE run_id = ? ORDER BY created_at ASC", runId);
  }
}
