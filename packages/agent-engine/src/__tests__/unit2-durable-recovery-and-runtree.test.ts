import { spawn } from "node:child_process";
import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ArtifactLimitExceededError,
  CrossAuthorityMigrationError,
  DefaultPolicyGate,
  DurabilityRequiredError,
  DurableRecoveryOrchestrator,
  FileArtifactSpillStore,
  FileTransactionalJournal,
  HierarchicalBudgetLease,
  IdempotencyConflictError,
  MemoryJournal,
  ResourceLockCoordinator,
  SharedBudgetLineageCoordinator,
  StaleWriterEpochError,
  SubRunLimitExceededError,
  WriterLivenessTracker,
  createAgentEngine,
  type BudgetLease,
  type EngineToolSpec,
  type FactEvent,
  type JournalPort,
  type JournalRecord,
  type ModelPort,
  type ModelStreamFrame,
  type ModelTargetDescriptor,
  type PolicyGate,
  type ToolSettlementItem,
} from "../durable.js";
import { createCodeModeOrchestrationStrategy } from "../strategies.js";

const TEST_TARGET: ModelTargetDescriptor = {
  provider: "mock",
  endpoint: "https://mock.local",
  authDomain: "default",
  protocol: "openai-responses",
  model: "mock-model-1",
};

// A reservation may also commit multiple rows while detach is queued.
function loseTransferAck(root: string, transferId: string, message: string) {
  let lost = false;
  return async (txId: string) => {
    if (lost) return;
    const marker = await fs.readFile(path.join(root, "tx", txId + ".commit.json"), "utf8");
    if (!marker.includes(JSON.stringify(transferId))) return;
    lost = true;
    throw new Error(message);
  };
}

function makeScriptedModelPort(
  turns: readonly ((req: Parameters<ModelPort["stream"]>[0]) => AsyncIterable<ModelStreamFrame>)[],
): { readonly port: ModelPort; readonly requests: Parameters<ModelPort["stream"]>[0][] } {
  const requests: Parameters<ModelPort["stream"]>[0][] = [];
  let idx = 0;
  const port: ModelPort = {
    canContinue: () => true,
    stream(req) {
      requests.push(req);
      const fn = turns[idx++];
      if (!fn) {
        return (async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "done" } as const;
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
        })();
      }
      return fn(req);
    },
  };
  return { port, requests };
}

describe("Unit 2: Durable Journal, Artifact Spill, 4-Cutpoint Crash Recovery, Lazy Domain Locks & Governed RunTree", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "zx-u2-engine-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  });

  // ─── 1. Stack-releasing durable parking, early buffered notification, edit-then-allow & CAS refusal ───

  it("releases call stack, execution slots & locks on durable approval park, supports cross-restart resume, early notifications, editedArgs & CAS refusal", async () => {
    const journalDir = path.join(tmpDir, "journal-1");
    const targetFile = path.join(tmpDir, "memo.txt");
    await fs.writeFile(targetFile, "v1-content", "utf8");

    const fileVersion = async (): Promise<string> => {
      const buf = await fs.readFile(targetFile);
      return `sha256:${crypto.createHash("sha256").update(buf).digest("hex")}`;
    };

    let writeExecCount = 0;
    const casWriteTool: EngineToolSpec = {
      name: "cas_write",
      schema: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
      effectClass: "stateful_local",
      conflictDomain: "workspace",
      supportsCasPrecondition: true,
      resolveResources: (args) => [`file:${String(args["path"])}`],
      inspectResourceVersion: () => fileVersion(),
      execute: async (args, ctx) => {
        writeExecCount += 1;
        const actual = await fileVersion();
        if (ctx.expectedResourceVersion && actual !== ctx.expectedResourceVersion) {
          return {
            kind: "completed",
            content: "CAS mismatch",
            isError: true,
            writeReceipt: { committed: false, target: targetFile },
          };
        }
        await fs.writeFile(targetFile, String(args["content"]), "utf8");
        return {
          kind: "completed",
          content: `wrote:${String(args["content"])}`,
          isError: false,
          writeReceipt: { committed: true, target: targetFile },
        };
      },
    };

    const approvalGate: PolicyGate = {
      authorize: (ctx) => ({
        decision: "require_approval",
        policyRev: "p1",
        ticket: {
          requestId: "req-cas-1",
          toolName: ctx.toolName,
          targetResources: ctx.targetResources,
          effectClass: ctx.effectClass,
          argsDigest: ctx.argsDigest,
          deadlineMs: Date.now() + 30_000,
          requiresCrossRestartDurability: true,
        },
      }),
      reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
    };

    // Process 1: opens run, reaches approval park, and genuinely releases call stack (0 active drivers, 0 locks)!
    const journal1 = new FileTransactionalJournal({ rootDir: journalDir });
    const locks1 = new ResourceLockCoordinator();
    const { port: port1 } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield {
          type: "tool_call_start",
          frameSeq: 2,
          sourceIndex: 0,
          providerCallId: "w1",
          name: "cas_write",
        };
        yield {
          type: "tool_call_delta",
          frameSeq: 3,
          sourceIndex: 0,
          providerCallId: "w1",
          argsFragment: JSON.stringify({ path: targetFile, content: "v2-agent" }),
        };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "w1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
    ]);

    const eng1 = createAgentEngine({
      modelPort: port1,
      journal: journal1,
      lockCoordinator: locks1,
      autoResumeParked: false,
    });
    await eng1.open(
      "run-park-cas",
      {
        target: TEST_TARGET,
        input: "update memo",
        tools: [casWriteTool],
        governance: { policyGate: approvalGate },
      },
      "in-park-1",
    );

    // Wait until parked on disk.
    for (let i = 0; i < 40; i++) {
      const snap = await journal1.snapshot("run-park-cas");
      if (snap?.parked) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect((await journal1.snapshot("run-park-cas"))?.parked).toBe(true);
    expect(eng1.getActiveDriverCount?.()).toBe(0);
    expect(locks1.activeHoldCount).toBe(0);
    expect(writeExecCount).toBe(0);

    // Simulate external writer editing `memo.txt` while run is parked across restart!
    await fs.writeFile(targetFile, "v2-external-override", "utf8");

    // Process 2: brand new journal & engine instance! Submit approval -> scanRunnable finds it -> resume catches version drift with 0 overwrite!
    const journal2 = new FileTransactionalJournal({ rootDir: journalDir });
    const { port: port2 } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "detected external change" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const eng2 = createAgentEngine({
      modelPort: port2,
      journal: journal2,
      defaultTools: [casWriteTool],
      defaultGovernance: { policyGate: approvalGate },
      autoResumeParked: false,
    });

    await eng2.submit("run-park-cas", "approve-cas-1", {
      type: "approval_decision",
      requestId: "req-cas-1",
      approved: true,
    });
    const scan = await eng2.scanRunnable(Date.now());
    expect(scan.runIds).toContain("run-park-cas");

    const resumed = await eng2.resume("run-park-cas");
    const term = await resumed.waitForTerminal();
    expect(term.status).toBe("completed");
    expect(term.settlements[0]?.status).toBe("denied");
    expect(term.settlements[0]?.notStartedReason).toBe("resource_version_changed");
    expect(writeExecCount).toBe(0);
    expect(await fs.readFile(targetFile, "utf8")).toBe("v2-external-override");

    // Terminal idempotent re-delivery + versioned snapshot compaction!
    const compacted = await journal2.compactRun("run-park-cas");
    expect(compacted.compactedThroughVersion).toBeGreaterThan(0);
    const resumedAgain = await eng2.resume("run-park-cas");
    const termAgain = await resumedAgain.waitForTerminal();
    expect(termAgain.terminalSeq).toBe(term.terminalSeq);
    expect(termAgain.finalOutputText).toBe("detected external change");

    // Test edit-then-allow (`editedArgs`): valid edited args re-checked by Schema + PolicyGate!
    const journalEdit = new FileTransactionalJournal({
      rootDir: path.join(tmpDir, "journal-edit"),
    });
    let receivedArgs: Record<string, unknown> | undefined;
    const editableTool: EngineToolSpec = {
      name: "deploy_cfg",
      schema: {
        type: "object",
        properties: { env: { type: "string", enum: ["staging", "prod"] } },
        required: ["env"],
      },
      effectClass: "stateful_local",
      conflictDomain: "deploy",
      resolveResources: (args) => [`env:${String(args["env"])}`],
      execute: async (args) => {
        receivedArgs = { ...args };
        return `deployed:${String(args["env"])}`;
      },
    };
    const editGate: PolicyGate = {
      authorize: (ctx) => {
        if (ctx.args["env"] === "prod") {
          return {
            decision: "require_approval",
            policyRev: "p1",
            ticket: {
              requestId: "req-edit-1",
              toolName: ctx.toolName,
              targetResources: ctx.targetResources,
              effectClass: ctx.effectClass,
              argsDigest: ctx.argsDigest,
              deadlineMs: Date.now() + 30_000,
            },
          };
        }
        return { decision: "allow", policyRev: "p1" };
      },
      reauthorizeOnAcquire: (ctx) =>
        ctx.args["env"] === "staging"
          ? { decision: "allow", policyRev: "p1" }
          : { decision: "deny", reason: "prod blocked", policyRev: "p1" },
    };
    const { port: editPort } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield {
          type: "tool_call_start",
          frameSeq: 2,
          sourceIndex: 0,
          providerCallId: "d1",
          name: "deploy_cfg",
        };
        yield {
          type: "tool_call_delta",
          frameSeq: 3,
          sourceIndex: 0,
          providerCallId: "d1",
          argsFragment: '{"env":"prod"}',
        };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "d1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "staged ok" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const editEng = createAgentEngine({ modelPort: editPort, journal: journalEdit });
    const hEdit = await editEng.open(
      "run-edit-allow",
      {
        target: TEST_TARGET,
        input: "deploy",
        tools: [editableTool],
        governance: { policyGate: editGate },
      },
      "in-edit-1",
    );
    for (let i = 0; i < 40; i++) {
      if ((await journalEdit.snapshot("run-edit-allow"))?.parked) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    await editEng.submit(hEdit, "cmd-edit-approve", {
      type: "approval_decision",
      requestId: "req-edit-1",
      approved: true,
      editedArgs: { env: "staging" },
    });
    const editTerm = await hEdit.waitForTerminal();
    expect(editTerm.status).toBe("completed");
    expect(receivedArgs).toEqual({ env: "staging" });

    // Early buffered notification arriving BEFORE parked_state lands -> zero lost wakeup!
    const journalEarly = new FileTransactionalJournal({
      rootDir: path.join(tmpDir, "journal-early"),
    });
    await journalEarly.openRun({
      runId: "run-early",
      inputId: "in-early",
      payloadDigest: "dig-early",
      writerEpoch: 1,
    });
    await journalEarly.append("run-early", 0, 1, [
      {
        kind: "buffered_notification",
        requestId: "req-early-99",
        commandId: "cmd-early-99",
        payload: { approved: true },
      },
      {
        kind: "parked_state",
        state: {
          step: 1,
          attemptId: "att-1",
          lastAssistantText: "",
          origin: TEST_TARGET,
          stopReason: "tool_use",
          assistantBlocks: [],
          completedSettlements: [],
          unconfirmedEffects: [],
          pendingApprovals: [
            {
              sourceIndex: 0,
              callKey: "att-1:c0",
              providerCallId: "c0",
              toolName: "deploy_cfg",
              args: { env: "staging" },
              argsDigest: "dig",
              effectClass: "stateful_local",
              conflictDomain: "deploy",
              targetResources: ["env:staging"],
              ticket: {
                requestId: "req-early-99",
                toolName: "deploy_cfg",
                targetResources: ["env:staging"],
                effectClass: "stateful_local",
                argsDigest: "dig",
                deadlineMs: Date.now() + 60_000,
              },
            },
          ],
          pendingExternalJobs: [],
          deferredCalls: [],
        },
      },
    ]);
    const earlyScan = await journalEarly.scanRunnable(Date.now());
    expect(earlyScan.runIds).toContain("run-early");
  }, 15_000);

  // ─── 2. Real OS subprocess hard-kill crash + 4-Cutpoint Recovery + Zero Writable Dispatch After Cancel ───

  it("recovers deterministically across real OS SIGKILL crash, fences dual recoverers, and enforces 0 writable dispatches after cancel", async () => {
    const journalDir = path.join(tmpDir, "journal-crash");
    const readyFile = path.join(tmpDir, "worker-ready.txt");
    const workerScript = path.join(tmpDir, "crash-worker.mjs");
    const distEngineUrl = pathToFileURL(path.resolve(__dirname, "../../dist/durable.js")).href;

    // REAL child process driving `createAgentEngine` + `FileTransactionalJournal` until `dispatch_intent`
    // is durably committed and `charge_card.execute()` begins -> hard-killed with OS SIGKILL!
    await fs.writeFile(
      workerScript,
      [
        'import * as fs from "node:fs/promises";',
        `import { createAgentEngine, FileTransactionalJournal } from ${JSON.stringify(distEngineUrl)};`,
        `const readyFile = ${JSON.stringify(readyFile)};`,
        "const runDir = process.argv[2];",
        "const journal = new FileTransactionalJournal({ rootDir: runDir });",
        "const port = {",
        "  canContinue: () => true,",
        "  stream() {",
        "    return (async function* () {",
        '      yield { type: "turn_start", frameSeq: 1 };',
        '      yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "p1", name: "charge_card" };',
        '      yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "p1", argsFragment: JSON.stringify({ amount: 500 }) };',
        '      yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "p1" };',
        '      yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };',
        "    })();",
        "  },",
        "};",
        "const chargeTool = {",
        '  name: "charge_card",',
        '  schema: { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] },',
        '  effectClass: "external",',
        '  conflictDomain: "payments",',
        '  resolveResources: () => ["account:acct-42"],',
        "  execute: async () => {",
        '    await fs.writeFile(readyFile, "READY", "utf8");',
        "    await new Promise(() => {});",
        "  },",
        "};",
        "const engine = createAgentEngine({ modelPort: port, journal });",
        'await engine.open("run-real-sigkill", { target: { provider: "mock", endpoint: "https://mock.local", authDomain: "default", protocol: "openai-responses", model: "mock-model-1" }, input: "charge", tools: [chargeTool] }, "in-sigkill");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8",
    );

    const child = spawn(process.execPath, [workerScript, journalDir], {
      windowsHide: true,
      stdio: "ignore",
    });
    for (let i = 0; i < 160; i++) {
      try {
        await fs.access(readyFile);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    await fs.access(readyFile);
    // Hard-kill real engine child process mid-dispatch_intent!
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));

    // Verify dual concurrent recoverers racing on writerEpoch=2: exactly one wins, loser gets StaleWriterEpochError!
    const journalA = new FileTransactionalJournal({ rootDir: journalDir });
    const journalB = new FileTransactionalJournal({ rootDir: journalDir });
    const [claimA, claimB] = await Promise.allSettled([
      journalA.claimRun("run-real-sigkill", 2),
      journalB.claimRun("run-real-sigkill", 2),
    ]);
    const fulfilled = [claimA, claimB].filter((r) => r.status === "fulfilled");
    const rejected = [claimA, claimB].filter((r) => r.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(StaleWriterEpochError);

    // Now test ALL 3 cancel-before-crash branches + 2 non-cancel branches!
    for (const scenario of [
      { name: "cancel_committed_lost_receipt", cancelled: true, recState: "committed" as const, idempotent: true },
      { name: "cancel_missing_key_idempotent", cancelled: true, recState: "unknown" as const, idempotent: true },
      { name: "cancel_unqueryable", cancelled: true, recState: "unknown" as const, idempotent: false },
      { name: "nocancel_missing_key_idempotent", cancelled: false, recState: "unknown" as const, idempotent: true },
      { name: "nocancel_unqueryable", cancelled: false, recState: "unknown" as const, idempotent: false },
    ]) {
      const sDir = path.join(tmpDir, `s-${scenario.name}`);
      const j = new FileTransactionalJournal({ rootDir: sDir });
      const runId = `run-${scenario.name}`;
      await j.openRun({
        runId,
        inputId: `in-${scenario.name}`,
        payloadDigest: "p",
        writerEpoch: 1,
        persistedSpec: { target: TEST_TARGET },
      });
      const baseEntries: Parameters<FileTransactionalJournal["append"]>[3] = [
        { kind: "fact", event: { channel: "fact", runId, seq: 1, version: 1, type: "run_opened", inputId: `in-${scenario.name}` } },
        { kind: "canonical", item: { kind: "user_input", seq: 2, commandId: `in-${scenario.name}`, parts: [{ type: "text", text: "go" }] } },
        {
          kind: "dispatch_intent",
          callKey: `${runId}:c0`,
          providerCallId: "c0",
          sourceIndex: 0,
          toolName: "remote_pay",
          effectClass: "external",
          effectIdempotencyKey: `${runId}:${runId}:c0`,
          supportsIdempotentReplay: scenario.idempotent,
          argsDigest: "d",
          args: { id: 1 },
          targetResources: ["account:1"],
          conflictDomain: "payments",
          effectOutcome: "pending",
          writerLiveness: "alive",
        },
        ...(scenario.cancelled
          ? [
              {
                kind: "fact" as const,
                event: {
                  channel: "fact" as const,
                  runId,
                  seq: 3,
                  version: 4,
                  type: "cancel_accepted" as const,
                  commandId: "cmd-cancel",
                },
              },
            ]
          : []),
      ];
      await j.append(runId, 0, 1, baseEntries);

      let writeExecutions = 0;
      let reconcileCalls = 0;
      const remoteTool: EngineToolSpec = {
        name: "remote_pay",
        schema: { type: "object", properties: { id: { type: "number" } } },
        effectClass: "external",
        conflictDomain: "payments",
        supportsIdempotentReplay: scenario.idempotent,
        resolveResources: () => ["account:1"],
        reconcile: async () => {
          reconcileCalls += 1;
          if (scenario.recState === "committed") {
            return {
              state: "committed",
              writerStopped: true,
              outcome: { kind: "completed", content: "already-paid", isError: false },
            };
          }
          return { state: "unknown", writerStopped: false };
        },
        execute: async () => {
          writeExecutions += 1;
          return { kind: "completed", content: "idempotent-replay-paid", isError: false };
        },
      };

      const { port } = makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "post-recovery" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]);
      const eng = createAgentEngine({
        modelPort: port,
        journal: j,
        defaultTools: [remoteTool],
      });
      const h = await eng.resume(runId);
      const term = await h.waitForTerminal();

      expect(reconcileCalls).toBe(1);
      if (scenario.name === "cancel_committed_lost_receipt") {
        expect(writeExecutions).toBe(0);
        expect(term.status).toBe("cancelled");
        expect(term.cancelAccepted).toBe(true);
        expect(term.unconfirmedEffects).toHaveLength(0);
      } else if (
        scenario.name === "cancel_missing_key_idempotent" ||
        scenario.name === "cancel_unqueryable"
      ) {
        // CRITICAL: ZERO writable dispatches (even on idempotent endpoints) once cancelAccepted is true!
        expect(writeExecutions).toBe(0);
        expect(term.status).toBe("uncertain");
        expect(term.cancelAccepted).toBe(true);
        expect(term.unconfirmedEffects).toHaveLength(1);
      } else if (scenario.name === "nocancel_missing_key_idempotent") {
        expect(writeExecutions).toBe(1);
        expect(term.status).toBe("completed");
        expect(term.unconfirmedEffects).toHaveLength(0);
      } else {
        expect(writeExecutions).toBe(0);
        expect(term.status).toBe("uncertain");
        expect(term.cancelAccepted).toBe(false);
        expect(term.unconfirmedEffects).toHaveLength(1);
      }
    }
  }, 15_000);

  // ─── 3. Lazy Per-Domain Active-Writer Lock Reconstruction (Incl. Expired Deadline) & 2-Axis Unlock ───

  it("lazily reconstructs expired awaiting_external_job locks on restart before Run 2 write A, lets read B & disjoint domains run immediately, and unlocks on verified termination without mutating uncertain RunTerminal", async () => {
    const journalDir = path.join(tmpDir, "journal-lazy-locks");
    const j1 = new FileTransactionalJournal({ rootDir: journalDir });
    const expiredDeadline = Date.now() - 5_000;

    await j1.openRun({
      runId: "run-1-expired-job",
      inputId: "in-1",
      payloadDigest: "p1",
      writerEpoch: 1,
      persistedSpec: { target: TEST_TARGET },
    });
    await j1.append("run-1-expired-job", 0, 1, [
      {
        kind: "fact",
        event: {
          channel: "fact",
          runId: "run-1-expired-job",
          seq: 1,
          version: 1,
          type: "run_opened",
          inputId: "in-1",
        },
      },
      {
        kind: "dispatch_intent",
        callKey: "r1:callA",
        providerCallId: "cA",
        sourceIndex: 0,
        toolName: "write_a",
        effectClass: "external",
        effectIdempotencyKey: "run-1-expired-job:r1:callA",
        argsDigest: "da",
        args: {},
        targetResources: ["file:A"],
        conflictDomain: "workspace",
        jobId: "job-expired-A",
        effectOutcome: "uncertain",
        writerLiveness: "alive",
        finalCommitEpochFenced: false,
      },
      {
        kind: "parked_state",
        state: {
          step: 1,
          attemptId: "r1:s1",
          lastAssistantText: "",
          origin: TEST_TARGET,
          stopReason: "tool_use",
          assistantBlocks: [],
          completedSettlements: [],
          unconfirmedEffects: [
            {
              callKey: "r1:callA",
              toolName: "write_a",
              effectIdempotencyKey: "run-1-expired-job:r1:callA",
              targetResources: ["file:A"],
              reason: "job expired unverified",
            },
          ],
          pendingApprovals: [],
          pendingExternalJobs: [
            {
              sourceIndex: 0,
              callKey: "r1:callA",
              providerCallId: "cA",
              toolName: "write_a",
              effectIdempotencyKey: "run-1-expired-job:r1:callA",
              conflictDomain: "workspace",
              targetResources: ["file:A"],
              jobId: "job-expired-A",
              ownerEpoch: 1,
              deadlineMs: expiredDeadline,
              finalCommitEpochFenced: false,
            },
          ],
          deferredCalls: [],
        },
      },
    ]);

    // Restart into fresh journal + fresh ResourceLockCoordinator!
    const j2 = new FileTransactionalJournal({ rootDir: journalDir });
    const sharedLocks = new ResourceLockCoordinator();
    const order: string[] = [];

    const writeATool: EngineToolSpec = {
      name: "write_a",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      conflictDomain: "workspace",
      resolveResources: () => ["file:A"],
      execute: async () => {
        order.push("run2:write_a");
        return "wrote-A";
      },
    };
    const readBTool: EngineToolSpec = {
      name: "read_b",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      conflictDomain: "workspace",
      resolveResources: () => ["file:B"],
      execute: async () => {
        order.push("run3:read_b");
        return "read-B";
      },
    };
    const disjointNetTool: EngineToolSpec = {
      name: "net_ping",
      schema: { type: "object", properties: {} },
      effectClass: "external",
      conflictDomain: "network",
      resolveResources: () => ["net:endpoint"],
      execute: async () => {
        order.push("run4:net_ping");
        return "pong";
      },
    };

    const makeOneToolPort = (toolName: string): ModelPort =>
      makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "t1", name: toolName };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "t1", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "t1" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: `ok-${toolName}` };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port;

    const engWriteA = createAgentEngine({
      modelPort: makeOneToolPort("write_a"),
      journal: j2,
      lockCoordinator: sharedLocks,
      defaultTools: [writeATool],
    });
    const engReadB = createAgentEngine({
      modelPort: makeOneToolPort("read_b"),
      journal: j2,
      lockCoordinator: sharedLocks,
    });
    const engNet = createAgentEngine({
      modelPort: makeOneToolPort("net_ping"),
      journal: j2,
      lockCoordinator: sharedLocks,
    });

    // Launch Run 2 `write A` BEFORE Run 1 ever reconciles!
    const run2Handle = await engWriteA.open(
      "run-2-write-a",
      { target: TEST_TARGET, input: "write A", tools: [writeATool] },
      "in-r2",
    );

    // Unrelated `read B` AND disjoint domain `net_ping` complete immediately while Run 2 `write A` waits!
    const [termReadB, termNet] = await Promise.all([
      engReadB.run({ target: TEST_TARGET, input: "read B", tools: [readBTool] }),
      engNet.run({ target: TEST_TARGET, input: "ping", tools: [disjointNetTool] }),
    ]);
    expect(termReadB.status).toBe("completed");
    expect(termNet.status).toBe("completed");
    expect(order).toContain("run3:read_b");
    expect(order).toContain("run4:net_ping");
    expect(order).not.toContain("run2:write_a");

    // Reconcile Run 1 expired job (reconcile returns unknown / admission-only fence -> stays locked & seals uncertain!).
    const r1Resumed = await engWriteA.resume("run-1-expired-job", {
      tools: [
        {
          ...writeATool,
          reconcile: async () => ({
            state: "unknown",
            writerStopped: false,
            finalCommitEpochFenced: false,
          }),
        },
      ],
    });
    const r1Term = await r1Resumed.waitForTerminal();
    expect(r1Term.status).toBe("uncertain");
    expect(order).not.toContain("run2:write_a");

    // Now submit verified termination proof / late reconciliation receipt AFTER Run 1 sealed terminal:
    //   1) `A` unlocks IMMEDIATELY so Run 2 proceeds;
    //   2) Run 1's sealed `RunTerminal` stays IMMUTABLE (`uncertain`), while late fact is appended!
    await engWriteA.submit("run-1-expired-job", "late-proof-1", {
      type: "late_reconciliation_receipt",
      callKey: "r1:callA",
      jobId: "job-expired-A",
      outcomeSummary: "remote job drained and terminated",
      writerStopped: true,
    });

    const run2Term = await run2Handle.waitForTerminal();
    expect(run2Term.status).toBe("completed");
    expect(order).toContain("run2:write_a");

    const r1FinalSnap = await j2.snapshot("run-1-expired-job");
    expect(r1FinalSnap?.terminal?.status).toBe("uncertain");
    expect(r1FinalSnap?.terminal?.version).toBe(r1Term.version);
    expect(r1FinalSnap?.facts.some((f) => f.type === "late_effect_reconciled")).toBe(true);
  }, 15_000);

  // ─── 4. FileArtifactSpillStore Streaming, Paged Read, Reader Pin & Hard Caps ───

  it("enforces write-before-reference, paged read, active-reader pin retention, and hard byte/count caps in FileArtifactSpillStore", async () => {
    const spillDir = path.join(tmpDir, "spill");
    const store = new FileArtifactSpillStore({
      rootDir: spillDir,
      maxArtifactBytes: 64,
      maxArtifactCount: 2,
      maxTotalBytes: 128,
      retentionTtlMs: 10,
    });

    const payload1 = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz", "utf8");
    const sha1 = crypto.createHash("sha256").update(payload1).digest("hex");
    const writer = await store.openSpillStream();
    await writer.write(payload1.subarray(0, 10));
    await writer.write(payload1.subarray(10));
    const ref1 = await writer.finish({
      totalBytes: payload1.byteLength,
      sha256: sha1,
      inlineBytes: 10,
    });

    // Bounded paged read matches exact slice.
    const page = await store.readPage(ref1.spillId, 10, 8);
    expect(Buffer.from(page).toString("utf8")).toBe("abcdefgh");

    // Pin protects ref1 against TTL prune!
    store.pin(ref1.spillId);
    await new Promise((r) => setTimeout(r, 25));
    const prunedWhilePinned = await store.prune(Date.now());
    expect(prunedWhilePinned.removedIds).not.toContain(ref1.spillId);

    // Over maxArtifactBytes rejected fail-closed.
    const bigWriter = await store.openSpillStream();
    await expect(bigWriter.write(Buffer.alloc(100, 0x41))).rejects.toBeInstanceOf(
      ArtifactLimitExceededError,
    );

    // Unpin allows TTL prune!
    store.unpin(ref1.spillId);
    const prunedAfterUnpin = await store.prune(Date.now() + 100);
    expect(prunedAfterUnpin.removedIds).toContain(ref1.spillId);
  });

  // ─── 5. Scenario 5: Parallel Run Trees, Shared Root Hard Budget + cache_read, Live Intersection, Atomic detachSubRun & Unattended ───

  it("enforces shared root hard budget (incl. cache_read & missing turn_end), live permission intersection, atomic detachSubRun races, crash roll-forward & unattended policies", async () => {
    // 5A. Two parallel run trees racing hard root budget with large cacheReadTokens + missing terminal frame!
    const rootBudget = new HierarchicalBudgetLease({
      maxTotalTokens: 700,
      hardBudget: true,
    });
    const missingFramePort = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "partial..." };
        // Deliberately drop stream without `turn_end` usage frame!
      },
    ]).port;
    const engMissing = createAgentEngine({ modelPort: missingFramePort });
    const hMissing = await engMissing.open(
      "run-missing-frame",
      {
        target: TEST_TARGET,
        input: "hello",
        maxOutputTokens: 100,
        governance: { budgetLease: rootBudget.deriveChildLease({ childRunId: "run-missing-frame" }) },
      },
      "in-mf",
    );
    const termMf = await hMissing.waitForTerminal();
    expect(termMf.status).toBe("failed");
    const snapAfterMissing = rootBudget.snapshot();
    // Conservative reservation MUST remain held (not released!) after missing terminal frame.
    expect(snapAfterMissing.reservedPendingTokens).toBeGreaterThan(0);

    // Second parallel tree with large cache_read usage rolls up into the SAME root cap without overrun!
    const cacheReadPort = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "cached ok" };
        yield {
          type: "turn_end",
          frameSeq: 3,
          stopReason: "end_turn",
          usage: {
            totalInputTokens: 120,
            uncachedInputTokens: 20,
            cacheReadTokens: 100,
            cacheWriteTokens: 0,
            outputTokens: 30,
            authoritative: true,
          },
        };
      },
    ]).port;
    const engTree2 = createAgentEngine({ modelPort: cacheReadPort });
    const termTree2 = await engTree2.run({
      target: TEST_TARGET,
      input: "hi",
      maxOutputTokens: 50,
      governance: { budgetLease: rootBudget.deriveChildLease({ childRunId: "tree-2" }) },
    });
    expect(termTree2.status).toBe("completed");
    expect(rootBudget.snapshot().consumedTokens).toBe(150);
    // Attempting a 3rd run exceeding remaining root cap fails with budget_exceeded!
    const termTree3 = await engTree2.run({
      target: TEST_TARGET,
      input: "too big",
      maxOutputTokens: 400,
      governance: { budgetLease: rootBudget.deriveChildLease({ childRunId: "tree-3" }) },
    });
    expect(termTree3.status).toBe("limit_exceeded");
    expect(termTree3.error?.code).toBe("budget_exceeded");

    // 5B. Same-authority multi-run atomic `detachSubRun` races + global PolicyGate revocation + cross-authority rejection + crash roll-forward!
    const detachDir = path.join(tmpDir, "journal-detach");
    const jDetach = new FileTransactionalJournal({
      rootDir: detachDir,
      onAfterMultiRunCommitMarker: loseTransferAck(detachDir, "tx-detach-1", "SIMULATED_CRASH_AFTER_MULTI_RUN_COMMIT_MARKER"),
    });
    const globalGate = new DefaultPolicyGate({ allowedTools: ["slow_tool", "second_tool"] });
    const parentBudget = new HierarchicalBudgetLease({ maxTotalTokens: 10_000, hardBudget: true });

    let releaseParent!: () => void;
    const parentHold = new Promise<void>((r) => {
      releaseParent = r;
    });
    let releaseChildBg1!: () => void;
    const childBg1Hold = new Promise<void>((r) => {
      releaseChildBg1 = r;
    });
    let releaseChildBg2!: () => void;
    const childBg2Hold = new Promise<void>((r) => {
      releaseChildBg2 = r;
    });
    let secondToolExecs = 0;

    const slowTool: EngineToolSpec = {
      name: "slow_tool",
      schema: { type: "object", properties: { who: { type: "string" } } },
      effectClass: "pure_read",
      execute: async (args) => {
        if (args["who"] === "parent") await parentHold;
        if (args["who"] === "child-bg") await childBg1Hold;
        if (args["who"] === "child-bg-2") await childBg2Hold;
        return "ok";
      },
    };
    const secondTool: EngineToolSpec = {
      name: "second_tool",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      execute: async () => {
        secondToolExecs += 1;
        return "ran-second";
      },
    };

    const reqCountByRun = new Map<string, number>();
    const smallAuthUsage = {
      uncachedInputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalInputTokens: 20,
      outputTokens: 10,
      authoritative: true,
    } as const;
    const multiRunPort: ModelPort = {
      canContinue: () => true,
      stream(req) {
        const nextCount = (reqCountByRun.get(req.runId) ?? 0) + 1;
        reqCountByRun.set(req.runId, nextCount);
        if (req.runId === "parent-run") {
          if (nextCount === 1) {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "p0", name: "slow_tool" } as const;
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "p0", argsFragment: '{"who":"parent"}' } as const;
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "p0" } as const;
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", usage: smallAuthUsage } as const;
            })();
          }
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "parent done" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", usage: smallAuthUsage } as const;
          })();
        }
        // child-detached runs: step 1 slow_tool -> step 2 tries second_tool (blocked when globalGate revokes it!)
        if (nextCount === 1) {
          const whoArg = JSON.stringify({ who: req.runId });
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "c0", name: "slow_tool" } as const;
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "c0", argsFragment: whoArg } as const;
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "c0" } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", usage: smallAuthUsage } as const;
          })();
        }
        if (nextCount === 2) {
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "c1", name: "second_tool" } as const;
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "c1", argsFragment: "{}" } as const;
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "c1" } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", usage: smallAuthUsage } as const;
          })();
        }
        return (async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "child bg finished" } as const;
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", usage: smallAuthUsage } as const;
        })();
      },
    };

    const engTree = createAgentEngine({ modelPort: multiRunPort, journal: jDetach });
    const hParent = await engTree.open(
      "parent-run",
      {
        target: TEST_TARGET,
        input: "start parent",
        maxOutputTokens: 100,
        tools: [slowTool, secondTool],
        limits: { maxSubRunDepth: 1, maxActiveSubRuns: 2 },
        governance: { policyGate: globalGate, budgetLease: parentBudget },
      },
      "in-parent",
    );
    await new Promise((r) => setTimeout(r, 30));

    // Spawn foreground child with `fork_prefix` explicitly authorized!
    const hChild = await engTree.spawnSubRun!(
      "parent-run",
      {
        runId: "child-bg",
        input: "child task",
        contextMode: "fork_prefix",
        allowForkPrefix: true,
        budgetSlice: { maxTotalTokens: 1_500 },
      },
      "in-child-bg",
    );
    expect(hChild.runId).toBe("child-bg");
    // Wait until both parent-run & child-bg have finished committing Step 1 budget settlement and are stably parked in slow_tool.
    for (let i = 0; i < 80; i++) {
      const pSnap = await jDetach.snapshot("parent-run");
      const cSnap = await jDetach.snapshot("child-bg");
      if (
        pSnap?.facts.some((f) => f.type === "budget_updated") &&
        cSnap?.facts.some((f) => f.type === "budget_updated")
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    // Verify depth cap (`maxSubRunDepth: 1`) blocks grandchild!
    await expect(
      engTree.spawnSubRun!(
        "child-bg",
        { runId: "grandchild-blocked", input: "too deep" },
        "in-gc",
      ),
    ).rejects.toBeInstanceOf(SubRunLimitExceededError);

    // Cross-authority mid-run hot migration rejected deterministically!
    const otherJournal = new FileTransactionalJournal({
      rootDir: path.join(tmpDir, "other-authority"),
    });
    await expect(
      engTree.detachSubRun!({
        transferId: "tx-cross-rejected",
        parentRunId: "parent-run",
        childRunId: "child-bg",
        controllerId: "bg-ctrl",
        targetJournal: otherJournal,
      }),
    ).rejects.toBeInstanceOf(CrossAuthorityMigrationError);

    // Simulate crash right after multi-run commit marker is durably written!
    await expect(
      engTree.detachSubRun!({
        transferId: "tx-detach-1",
        parentRunId: "parent-run",
        childRunId: "child-bg",
        controllerId: "bg-ctrl-1",
        backgroundLimits: { maxTotalTokens: 300 },
      }),
    ).rejects.toThrow(/SIMULATED_CRASH_AFTER_MULTI_RUN_COMMIT_MARKER/u);

    // Fresh journal on same dir rolls forward `tx/*.commit.json` atomically & removes marker (0 torn state, 0 leftover markers)!
    const jRecovered = new FileTransactionalJournal({ rootDir: detachDir });
    const recoveredParentSnap = await jRecovered.snapshot("parent-run");
    const recoveredChildSnap = await jRecovered.snapshot("child-bg");
    expect(recoveredParentSnap?.detachedTransferIds).toContain("tx-detach-1");
    expect(recoveredChildSnap?.detachedTransferIds).toContain("tx-detach-1");
    const txLeftovers = await fs.readdir(path.join(detachDir, "tx"));
    expect(txLeftovers.filter((f) => f.endsWith(".commit.json"))).toHaveLength(0);

    // Re-querying original `transferId` with exact original parameters converges idempotently!
    const idempotentReceipt = await engTree.detachSubRun!({
      transferId: "tx-detach-1",
      parentRunId: "parent-run",
      childRunId: "child-bg",
      controllerId: "bg-ctrl-1",
      backgroundLimits: { maxTotalTokens: 300 },
    });
    expect(idempotentReceipt.detached).toBe(true);
    expect(idempotentReceipt.controllerId).toBe("bg-ctrl-1");

    // Now test clean detachSubRun + parent ordinary cancel does NOT kill detached child, while global PolicyGate revoke DOES block child's unstarted second_tool!
    const hChild2 = await engTree.spawnSubRun!(
      "parent-run",
      {
        runId: "child-bg-2",
        input: "child 2",
        budgetSlice: { maxTotalTokens: 3_000 },
      },
      "in-child-bg-2",
    );
    await new Promise((r) => setTimeout(r, 30));
    const det2 = await engTree.detachSubRun!({
      transferId: "tx-detach-2",
      parentRunId: "parent-run",
      childRunId: "child-bg-2",
      controllerId: "bg-ctrl-2",
    });
    expect(det2.detached).toBe(true);

    // Cancel parent -> detached child-bg-2 survives ordinary parent cancel!
    await engTree.submit(hParent, "cancel-parent-1", { type: "cancel", reason: "user cancelled parent" });
    releaseParent();
    const parentTerm = await hParent.waitForTerminal();
    expect(parentTerm.status).toBe("cancelled");

    // Global PolicyGate revocation STILL blocks unstarted `second_tool` inside detached background child!
    globalGate.revokeTool("second_tool");
    releaseChildBg2();
    const child2Term = await hChild2.waitForTerminal();
    expect(child2Term.status).toBe("completed");
    expect(secondToolExecs).toBe(0);
    expect(child2Term.settlements.some((s) => s.toolName === "second_tool" && s.status === "denied")).toBe(true);

    // Detach after parent cancelled -> deterministically fails with `parent_cancelled`!
    const lateDetach = await engTree.detachSubRun!({
      transferId: "tx-late-after-cancel",
      parentRunId: "parent-run",
      childRunId: "child-bg-2",
      controllerId: "bg-ctrl-late",
    });
    expect(lateDetach.detached).toBe(false);
    expect(lateDetach.reason).toBe("parent_cancelled");

    // Release first detached child cleanly so no active run lingers.
    releaseChildBg1();
    await hChild.waitForTerminal();

    // 5C. Unattended approval policies: `auto_deny` vs `park_for_assignee` expiry (distinct from denied & uncertain)!
    const approvalOnlyGate: PolicyGate = {
      authorize: (ctx) => ({
        decision: "require_approval",
        policyRev: "u1",
        ticket: {
          requestId: `req-${ctx.runId}`,
          toolName: ctx.toolName,
          targetResources: ctx.targetResources,
          effectClass: ctx.effectClass,
          argsDigest: ctx.argsDigest,
          deadlineMs: Date.now() + 60_000,
        },
      }),
    };
    const gatedTool: EngineToolSpec = {
      name: "guarded_op",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      execute: async () => "should-not-run",
    };

    const autoDenyPort = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "g1", name: "guarded_op" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "g1", argsFragment: "{}" };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "g1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "auto denied" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]).port;
    const engUnattended = createAgentEngine({
      modelPort: autoDenyPort,
      journal: new FileTransactionalJournal({ rootDir: path.join(tmpDir, "j-unattended") }),
    });
    const autoDenyTerm = await engUnattended.run({
      target: TEST_TARGET,
      input: "unattended deny",
      tools: [gatedTool],
      governance: { policyGate: approvalOnlyGate },
      unattendedPolicy: { mode: "auto_deny" },
    });
    expect(autoDenyTerm.status).toBe("completed");
    expect(autoDenyTerm.settlements[0]?.status).toBe("denied");

    // `park_for_assignee` expires cleanly with `approval_expired` (distinct from `denied` and `uncertain`)!
    const jExp = new FileTransactionalJournal({ rootDir: path.join(tmpDir, "j-assignee-exp") });
    const expPort = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "g2", name: "guarded_op" };
        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "g2", argsFragment: "{}" };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "g2" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "expired handled" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]).port;
    const engExp = createAgentEngine({
      modelPort: expPort,
      journal: jExp,
      defaultTools: [gatedTool],
      defaultGovernance: { policyGate: approvalOnlyGate },
      autoResumeParked: false,
    });
    await engExp.open(
      "run-assignee-exp",
      {
        target: TEST_TARGET,
        input: "park for assignee",
        tools: [gatedTool],
        governance: { policyGate: approvalOnlyGate },
        unattendedPolicy: { mode: "park_for_assignee", assignee: "oncall-alice", maxApprovalWaitMs: 30 },
      },
      "in-exp",
    );
    for (let i = 0; i < 40; i++) {
      if ((await jExp.snapshot("run-assignee-exp"))?.parked) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 50));
    const expScan = await engExp.scanRunnable(Date.now());
    expect(expScan.runIds).toContain("run-assignee-exp");
    const expTerm = await (await engExp.resume("run-assignee-exp")).waitForTerminal();
    expect(expTerm.status).toBe("completed");
    expect(expTerm.settlements[0]?.status).toBe("cancelled");
    expect(expTerm.settlements[0]?.notStartedReason).toBe("approval_expired");
  }, 20_000);

  // ─── 6. P0 #1: Real Child-Process Approval SIGKILL After Effect Committed -> Zero Duplicate Execution ───

  it("P0 #1: executes an approved effect strictly ONCE across real child-process SIGKILL after effect commit and produces exactly 1 paired settlement", async () => {
    const journalDir = path.join(tmpDir, "journal-p0-approval");
    const counterFile = path.join(tmpDir, "effect-counter.txt");
    const committedMarker = path.join(tmpDir, "effect-committed.txt");
    const workerScript = path.join(tmpDir, "approval-crash-worker.mjs");
    const distEngineUrl = pathToFileURL(path.resolve(__dirname, "../../dist/durable.js")).href;
    await fs.writeFile(counterFile, "0", "utf8");

    await fs.writeFile(
      workerScript,
      [
        'import * as fs from "node:fs/promises";',
        `import { createAgentEngine, FileTransactionalJournal } from ${JSON.stringify(distEngineUrl)};`,
        `const journalDir = ${JSON.stringify(journalDir)};`,
        `const counterFile = ${JSON.stringify(counterFile)};`,
        `const committedMarker = ${JSON.stringify(committedMarker)};`,
        "const journal = new FileTransactionalJournal({ rootDir: journalDir });",
        "const gate = {",
        "  authorize: (ctx) => ({",
        '    decision: "require_approval",',
        '    policyRev: "p1",',
        '    ticket: { requestId: "req-once-1", toolName: ctx.toolName, targetResources: ctx.targetResources, effectClass: ctx.effectClass, argsDigest: ctx.argsDigest, deadlineMs: Date.now() + 60_000, requiresCrossRestartDurability: true },',
        "  }),",
        '  reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),',
        "};",
        "const tool = {",
        '  name: "inc_counter",',
        '  schema: { type: "object", properties: {} },',
        '  effectClass: "stateful_local",',
        '  conflictDomain: "counter",',
        '  resolveResources: () => ["counter:main"],',
        "  execute: async () => {",
        '    const cur = Number.parseInt((await fs.readFile(counterFile, "utf8")).trim(), 10);',
        '    await fs.writeFile(counterFile, String(cur + 1), "utf8");',
        '    await fs.writeFile(committedMarker, "COMMITTED", "utf8");',
        "    await new Promise(() => {});",
        "  },",
        "};",
        "const port = {",
        "  canContinue: () => true,",
        "  stream() {",
        "    return (async function* () {",
        '      yield { type: "turn_start", frameSeq: 1 };',
        '      yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "c-once", name: "inc_counter" };',
        '      yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "c-once", argsFragment: "{}" };',
        '      yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "c-once" };',
        '      yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };',
        "    })();",
        "  },",
        "};",
        "const engine = createAgentEngine({ modelPort: port, journal, defaultTools: [tool], defaultGovernance: { policyGate: gate }, autoResumeParked: false });",
        'await engine.open("run-once", { target: { provider: "mock", endpoint: "https://mock.local", authDomain: "default", protocol: "openai-responses", model: "mock-model-1" }, input: "increment once", tools: [tool], governance: { policyGate: gate } }, "in-once");',
        "for (let i = 0; i < 100; i++) {",
        '  if ((await journal.snapshot("run-once"))?.parked) break;',
        "  await new Promise((r) => setTimeout(r, 15));",
        "}",
        'await engine.submit("run-once", "cmd-approve-once", { type: "approval_decision", requestId: "req-once-1", approved: true });',
        'await engine.resume("run-once");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8",
    );

    const child = spawn(process.execPath, [workerScript], { windowsHide: true, stdio: "ignore" });
    for (let i = 0; i < 200; i++) {
      try {
        await fs.access(committedMarker);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    await fs.access(committedMarker);
    expect((await fs.readFile(counterFile, "utf8")).trim()).toBe("1");

    // Hard-kill right after the approved effect mutated disk and BEFORE turn settlement commits!
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));

    // Fresh process resumes: reconcile proves committed -> ZERO duplicate execution!
    let reconcileCalls = 0;
    let recoveredExecs = 0;
    const recoveredTool: EngineToolSpec = {
      name: "inc_counter",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      conflictDomain: "counter",
      resolveResources: () => ["counter:main"],
      reconcile: async () => {
        reconcileCalls += 1;
        const val = (await fs.readFile(counterFile, "utf8")).trim();
        return val === "1"
          ? {
              state: "committed",
              writerStopped: true,
              outcome: { kind: "completed", content: "reconciled:1", isError: false },
            }
          : { state: "unknown", writerStopped: false };
      },
      execute: async () => {
        recoveredExecs += 1;
        const cur = Number.parseInt((await fs.readFile(counterFile, "utf8")).trim(), 10);
        await fs.writeFile(counterFile, String(cur + 1), "utf8");
        return `exec:${cur + 1}`;
      },
    };
    const recoveredGate: PolicyGate = {
      authorize: () => ({ decision: "allow", policyRev: "p1" }),
      reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
    };

    const { port: port2, requests: reqs2 } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "done once" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const j2 = new FileTransactionalJournal({ rootDir: journalDir });
    const eng2 = createAgentEngine({
      modelPort: port2,
      journal: j2,
      defaultTools: [recoveredTool],
      defaultGovernance: { policyGate: recoveredGate },
    });
    const term = await (await eng2.resume("run-once")).waitForTerminal();

    expect(term.status).toBe("completed");
    expect(reconcileCalls).toBe(1);
    expect(recoveredExecs).toBe(0);
    expect((await fs.readFile(counterFile, "utf8")).trim()).toBe("1");
    expect(term.settlements).toHaveLength(1);
    expect(term.settlements[0]?.status).toBe("ok");

    // Verify model saw strictly ONE paired tool_call + ONE tool_result!
    const allBlocks = reqs2[0]!.messages.flatMap((m) => m.blocks);
    expect(allBlocks.filter((b) => b.type === "tool_call")).toHaveLength(1);
    expect(allBlocks.filter((b) => b.type === "tool_result")).toHaveLength(1);
  }, 15_000);

  // ─── 7. P0 #2: Multi-Instance FileTransactionalJournal Redo Consistency & Lossless Compaction ───

  it("P0 #2: never loses a confirmed append from an already-initialized journal instance after a multi-run commit marker crash, and keeps recovery identical before vs after compactRun", async () => {
    const jDir = path.join(tmpDir, "journal-p0-redo");
    let dropAck = true;
    const j1 = new FileTransactionalJournal({
      rootDir: jDir,
      onAfterMultiRunCommitMarker: () => {
        if (dropAck) {
          dropAck = false;
          throw new Error("SIMULATED_LOST_ACK_AFTER_COMMIT_MARKER");
        }
      },
    });
    const j2 = new FileTransactionalJournal({ rootDir: jDir });

    await j1.openRun({ runId: "r-parent", inputId: "ip", payloadDigest: "dp", writerEpoch: 1 });
    await j1.openRun({ runId: "r-child", inputId: "ic", payloadDigest: "dc", writerEpoch: 1 });
    // Pre-initialize j2 BEFORE j1's multi-run crash!
    expect((await j2.snapshot("r-parent"))?.version).toBe(0);

    await expect(
      j1.commitMultiRun([
        {
          runId: "r-parent",
          expectedVersion: 0,
          writerEpoch: 1,
          entries: [
            {
              kind: "fact",
              event: {
                channel: "fact",
                runId: "r-parent",
                seq: 1,
                version: 1,
                type: "subrun_detached_from_parent",
                transferId: "tx-1",
                childRunId: "r-child",
              },
            },
          ],
        },
        {
          runId: "r-child",
          expectedVersion: 0,
          writerEpoch: 1,
          entries: [
            {
              kind: "fact",
              event: {
                channel: "fact",
                runId: "r-child",
                seq: 1,
                version: 1,
                type: "subrun_promoted_to_background",
                transferId: "tx-1",
                parentRunId: "r-parent",
                controllerId: "ctrl-A",
              },
            },
          ],
        },
      ]),
    ).rejects.toThrow(/SIMULATED_LOST_ACK/u);

    // Already-initialized j2 MUST see rolled-forward version 1 (NOT stale version 0) and append `after-transfer` cleanly!
    const snapFromJ2 = await j2.snapshot("r-parent");
    expect(snapFromJ2?.version).toBe(1);
    expect(snapFromJ2?.detachedTransferIds).toContain("tx-1");
    await j2.append("r-parent", 1, 1, [
      {
        kind: "canonical",
        item: {
          kind: "context_delta",
          seq: 2,
          key: "phase",
          value: "after-transfer",
          digest: "d-after",
        },
      },
    ]);

    // 3rd brand-new instance reopens: BOTH `tx-1` AND `after-transfer` MUST survive!
    const j3 = new FileTransactionalJournal({ rootDir: jDir });
    const snap3 = await j3.snapshot("r-parent");
    expect(snap3?.version).toBe(2);
    expect(snap3?.detachedTransferIds).toContain("tx-1");
    expect(
      snap3?.items.some((i) => i.kind === "context_delta" && i.value === "after-transfer"),
    ).toBe(true);

    // Lossless compaction: compacting a run with an unsettled/uncertain `dispatch_intent` + `writer_state_update`
    // MUST preserve identical recovery state & `forbiddenEffectKeys`!
    const cDir = path.join(tmpDir, "journal-p0-compact");
    const jc = new FileTransactionalJournal({ rootDir: cDir });
    await jc.openRun({
      runId: "r-compact",
      inputId: "in-c",
      payloadDigest: "dc",
      writerEpoch: 1,
      persistedSpec: { target: TEST_TARGET },
    });
    await jc.append("r-compact", 0, 1, [
      {
        kind: "dispatch_intent",
        callKey: "ck-uncertain",
        providerCallId: "p-u",
        sourceIndex: 0,
        toolName: "pay",
        effectClass: "external",
        effectIdempotencyKey: "r-compact:ck-uncertain",
        argsDigest: "a",
        args: {},
        targetResources: ["acct:1"],
        conflictDomain: "billing",
        effectOutcome: "pending",
        writerLiveness: "alive",
      },
      {
        kind: "writer_state_update",
        callKey: "ck-uncertain",
        effectOutcome: "uncertain",
        writerLiveness: "terminated_verified",
      },
    ]);
    const orchBefore = new DurableRecoveryOrchestrator(
      jc,
      new ResourceLockCoordinator(),
      new WriterLivenessTracker(),
    );
    const stateBefore = await orchBefore.reconstructRunState("r-compact");
    await jc.compactRun("r-compact");
    const jcFresh = new FileTransactionalJournal({ rootDir: cDir });
    const orchAfter = new DurableRecoveryOrchestrator(
      jcFresh,
      new ResourceLockCoordinator(),
      new WriterLivenessTracker(),
    );
    const stateAfter = await orchAfter.reconstructRunState("r-compact");

    expect(stateAfter?.forbiddenEffectKeys.has("r-compact:ck-uncertain")).toBe(true);
    expect(stateAfter?.forbiddenEffectKeys.has("r-compact:ck-uncertain")).toBe(
      stateBefore?.forbiddenEffectKeys.has("r-compact:ck-uncertain"),
    );
    expect(stateAfter?.allIntentsByCallKey.get("ck-uncertain")?.effectOutcome).toBe("uncertain");
    expect(stateAfter?.allIntentsByCallKey.get("ck-uncertain")?.writerLiveness).toBe(
      "terminated_verified",
    );
  });

  // ─── 8. P1 #4: Real SIGKILL Cold Input + 199-Token Pending Budget + Deadline + Revocation + Receipts + Stale Handle ───

  it("P1 #4: preserves admitted input, 199-token pending budget intent, absolute deadline, cold receipts, cold revocations, missing-authority fail-closed, and stale-handle settlement across SIGKILL", async () => {
    const jDir = path.join(tmpDir, "journal-p1-cold-state");
    const readyFile = path.join(tmpDir, "cold-input-ready.txt");
    const workerScript = path.join(tmpDir, "cold-input-worker.mjs");
    const distEngineUrl = pathToFileURL(path.resolve(__dirname, "../../dist/durable.js")).href;

    // Real child process: starts model attempt (reserving 199 tokens via exact counter + maxOutputTokens),
    // accepts `submit(append_input)` returning `accepted_in_run`, then gets SIGKILL!
    await fs.writeFile(
      workerScript,
      [
        'import * as fs from "node:fs/promises";',
        `import { createAgentEngine, FileTransactionalJournal, HierarchicalBudgetLease } from ${JSON.stringify(distEngineUrl)};`,
        `const jDir = ${JSON.stringify(jDir)};`,
        `const readyFile = ${JSON.stringify(readyFile)};`,
        "const journal = new FileTransactionalJournal({ rootDir: jDir });",
        "const budget = new HierarchicalBudgetLease({ maxTotalTokens: 300, hardBudget: true });",
        "let streamStartedResolve;",
        "const streamStarted = new Promise((r) => { streamStartedResolve = r; });",
        "const port = {",
        "  canContinue: () => true,",
        "  countInputTokensUpperBound: () => 149,",
        "  stream() {",
        "    return (async function* () {",
        '      yield { type: "turn_start", frameSeq: 1 };',
        "      streamStartedResolve();",
        "      await new Promise(() => {});",
        "    })();",
        "  },",
        "};",
        "const engine = createAgentEngine({ modelPort: port, journal });",
        'await engine.open("run-cold-199", { target: { provider: "mock", endpoint: "https://mock.local", authDomain: "default", protocol: "openai-responses", model: "mock-model-1" }, input: "initial", maxOutputTokens: 50, limits: { deadlineMs: 120_000 }, governance: { budgetLease: budget } }, "in-cold-0");',
        "await streamStarted;",
        'const rec = await engine.submit("run-cold-199", "cmd-follow-1", { type: "append_input", parts: [{ type: "text", text: "follow-up-after-crash" }] });',
        'await fs.writeFile(readyFile, JSON.stringify({ status: rec.status, pending: budget.snapshot().reservedPendingTokens }), "utf8");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8",
    );

    const child = spawn(process.execPath, [workerScript], { windowsHide: true, stdio: "ignore" });
    for (let i = 0; i < 160; i++) {
      try {
        await fs.access(readyFile);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    const readyPayload = JSON.parse(await fs.readFile(readyFile, "utf8")) as {
      status: string;
      pending: number;
    };
    expect(readyPayload.status).toBe("accepted_in_run");
    expect(readyPayload.pending).toBe(199);

    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));

    // Cold restart on brand-new FileTransactionalJournal:
    // 1) Absolute deadline was persisted (NOT null);
    // 2) `budget_intent` persisted 199 pending tokens -> attempting a 150-token request fails `budget_exceeded` (199 + 150 > 300)!
    const jCold1 = new FileTransactionalJournal({ rootDir: jDir });
    const snapBefore = await jCold1.snapshot("run-cold-199");
    expect(snapBefore?.runDeadlineAtMs).toBeTypeOf("number");

    // First verify restored 199-token pending reservation blocks an over-cap attempt!
    const overCapPort: ModelPort = {
      canContinue: () => true,
      countInputTokensUpperBound: () => 100,
      stream() {
        return (async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "delivered" } as const;
          yield {
            type: "turn_end",
            frameSeq: 3,
            stopReason: "end_turn",
            usage: {
              totalInputTokens: 20,
              uncachedInputTokens: 20,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 10,
              authoritative: true,
            },
          } as const;
        })();
      },
    };
    // Clone journal dir so we can verify BOTH (a) hard budget cap rejection (199 + 150 > 300) AND (b) full input delivery under remaining 101-token headroom!
    const jDirOverCap = path.join(tmpDir, "journal-p1-overcap");
    await fs.cp(jDir, jDirOverCap, { recursive: true });
    const engOverCap = createAgentEngine({
      modelPort: overCapPort,
      journal: new FileTransactionalJournal({ rootDir: jDirOverCap }),
    });
    // A different lease with more headroom cannot replace the already committed root.
    const overCapTerm = await (await engOverCap.resume("run-cold-199", {
      governance: { budgetLease: new HierarchicalBudgetLease({ maxTotalTokens: 350, hardBudget: true }) },
    })).waitForTerminal();
    expect(overCapTerm.status).toBe("limit_exceeded");
    expect(overCapTerm.error?.code).toBe("budget_exceeded");
    // Unconsumed input MUST be reported honestly in terminal.unconsumedInputs & persisted receipt `sealed_unconsumed`!
    expect(overCapTerm.unconsumedInputs.map((u) => u.commandId)).toContain("cmd-follow-1");
    const coldSealedReceipt = await createAgentEngine({
      modelPort: overCapPort,
      journal: new FileTransactionalJournal({ rootDir: jDirOverCap }),
    }).submit("run-cold-199", "cmd-follow-1", {
      type: "append_input",
      parts: [{ type: "text", text: "follow-up-after-crash" }],
    });
    expect(coldSealedReceipt.status).toBe("sealed_unconsumed");

    // Now resume with 50-token input + 50-token output (199 + 100 <= 300) -> queued input MUST be delivered & receipt `consumed` across cold reopen!
    const deliveredRequests: Parameters<ModelPort["stream"]>[0][] = [];
    const fitPort: ModelPort = {
      canContinue: () => true,
      countInputTokensUpperBound: () => 50,
      stream(req) {
        deliveredRequests.push(req);
        return (async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "saw follow-up" } as const;
          yield {
            type: "turn_end",
            frameSeq: 3,
            stopReason: "end_turn",
            usage: {
              totalInputTokens: 30,
              uncachedInputTokens: 30,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 10,
              authoritative: true,
            },
          } as const;
        })();
      },
    };
    const engFit = createAgentEngine({
      modelPort: fitPort,
      journal: new FileTransactionalJournal({ rootDir: jDir }),
    });
    const fitHandle = await engFit.resume("run-cold-199", {
      governance: {
        budgetLease: new HierarchicalBudgetLease({ maxTotalTokens: 350, hardBudget: true }),
      },
    });
    const fitTerm = await fitHandle.waitForTerminal();
    expect(fitTerm.status).toBe("completed");
    expect(deliveredRequests[0]?.maxOutputTokens).toBe(50);
    expect(
      deliveredRequests.some((r) =>
        JSON.stringify(r.messages).includes("follow-up-after-crash"),
      ),
    ).toBe(true);
    const snapFinal = await new FileTransactionalJournal({ rootDir: jDir }).snapshot("run-cold-199");
    expect(
      snapFinal?.items.some((i) => i.kind === "user_input" && i.commandId === "cmd-follow-1"),
    ).toBe(true);

    // Cold reopen retry of `cmd-follow-1` returns `consumed` (NEVER `run_closed`!)
    const coldConsumedReceipt = await createAgentEngine({
      modelPort: fitPort,
      journal: new FileTransactionalJournal({ rootDir: jDir }),
    }).submit("run-cold-199", "cmd-follow-1", {
      type: "append_input",
      parts: [{ type: "text", text: "follow-up-after-crash" }],
    });
    expect(coldConsumedReceipt.status).toBe("consumed");

    // Cold `revoke_permission` + absolute deadline expiry + stale-epoch old handle settlement!
    const jRevDir = path.join(tmpDir, "journal-p1-revoke");
    const jRev1 = new FileTransactionalJournal({ rootDir: jRevDir });
    let blockedToolExecs = 0;
    const revocableTool: EngineToolSpec = {
      name: "secret_op",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      execute: async () => {
        blockedToolExecs += 1;
        return "ran";
      },
    };
    let holdStream!: () => void;
    const streamGate = new Promise<void>((r) => {
      holdStream = r;
    });
    const stalePort: ModelPort = {
      canContinue: () => true,
      stream() {
        return (async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          await streamGate;
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "s1", name: "secret_op" } as const;
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "s1", argsFragment: "{}" } as const;
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "s1" } as const;
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
        })();
      },
    };
    const engOld = createAgentEngine({ modelPort: stalePort, journal: jRev1 });
    const oldHandle = await engOld.open(
      "run-stale-and-revoke",
      { target: TEST_TARGET, input: "go", tools: [revocableTool] },
      "in-sr",
    );
    await engOld.submit(oldHandle, "cmd-rev-1", {
      type: "revoke_permission",
      toolName: "secret_op",
    });

    // Second engine claims writerEpoch=2 on the SAME journal -> old handle settles cleanly (NO hang!),
    // AND cold-recovered revocation blocks `secret_op` with 0 executions!
    const engNew = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "s2", name: "secret_op" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "s2", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "s2" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "revoked handled" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
      journal: new FileTransactionalJournal({ rootDir: jRevDir }),
      defaultTools: [revocableTool],
    });
    const newHandle = await engNew.resume("run-stale-and-revoke", { writerEpoch: 2 });
    const newTerm = await newHandle.waitForTerminal();
    expect(newTerm.status).toBe("completed");
    expect(blockedToolExecs).toBe(0);
    expect(newTerm.settlements[0]?.status).toBe("denied");
    expect(newTerm.settlements[0]?.notStartedReason).toBe("permission_revoked");

    // Release old driver: it hits StaleWriterEpochError and resolves/rejects cleanly (NEVER hangs!).
    holdStream();
    const oldOutcome = await oldHandle.waitForTerminal().then(
      (t) => ({ kind: "terminal" as const, status: t.status }),
      (e) => ({ kind: "error" as const, isStale: e instanceof StaleWriterEpochError }),
    );
    expect(
      (oldOutcome.kind === "terminal" && oldOutcome.status === "completed") ||
        (oldOutcome.kind === "error" && oldOutcome.isStale),
    ).toBe(true);
  }, 20_000);

  // ─── 9. P1 #5: Disjoint Domain Locks, `run_tool_batch` on FileTransactionalJournal & Joint (callKey, jobId) ───

  it("P1 #5: isolates disjoint accounting vs calendar domains, runs run_tool_batch (incl. nested approval park) on FileTransactionalJournal without self-deadlock, and matches external jobs by (callKey, jobId) preserving spill metadata", async () => {
    // 9A. Disjoint domain isolation: an active lock held in `accounting` NEVER blocks `calendar` reconstruction!
    const domDir = path.join(tmpDir, "journal-p1-domains");
    const jDom = new FileTransactionalJournal({ rootDir: domDir });
    await jDom.openRun({ runId: "r-acct", inputId: "ia", payloadDigest: "da", writerEpoch: 1 });
    await jDom.append("r-acct", 0, 1, [
      {
        kind: "dispatch_intent",
        callKey: "acct:c1",
        providerCallId: "a1",
        sourceIndex: 0,
        toolName: "post_ledger",
        effectClass: "external",
        effectIdempotencyKey: "r-acct:acct:c1",
        argsDigest: "d",
        args: {},
        targetResources: ["ledger:main"],
        conflictDomain: "accounting",
        effectOutcome: "pending",
        writerLiveness: "alive",
      },
    ]);
    const locks = new ResourceLockCoordinator();
    const heldAcctLease = await locks.acquire(["ledger:main"], "write");
    const orch = new DurableRecoveryOrchestrator(jDom, locks, new WriterLivenessTracker());
    // Must complete IMMEDIATELY while `ledger:main` in `accounting` is still held!
    const calDone = await Promise.race([
      orch.ensureDomainLocksReconstructed("calendar").then(() => "calendar_done"),
      new Promise<string>((r) => setTimeout(() => r("blocked_timeout"), 300)),
    ]);
    heldAcctLease.release();
    expect(calDone).toBe("calendar_done");

    // 9B. `run_tool_batch` on `FileTransactionalJournal` — both pure-read AND nested durable approval park!
    const batchDir = path.join(tmpDir, "journal-p1-batch");
    const jBatch = new FileTransactionalJournal({ rootDir: batchDir });
    let leafReads = 0;
    let nestedWrites = 0;
    const readLeaf: EngineToolSpec = {
      name: "read_leaf",
      schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      effectClass: "pure_read",
      conflictDomain: "workspace",
      resolveResources: (a) => [`file:${String(a["id"])}`],
      execute: async (a) => {
        leafReads += 1;
        return `read:${String(a["id"])}`;
      },
    };
    const approvedLeaf: EngineToolSpec = {
      name: "write_leaf",
      schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      effectClass: "stateful_local",
      conflictDomain: "workspace",
      resolveResources: (a) => [`file:${String(a["id"])}`],
      execute: async (a) => {
        nestedWrites += 1;
        return `wrote:${String(a["id"])}`;
      },
    };
    const batchGate: PolicyGate = {
      authorize: (ctx) =>
        ctx.toolName === "write_leaf"
          ? {
              decision: "require_approval",
              policyRev: "p1",
              ticket: {
                requestId: "req-nested-leaf",
                toolName: ctx.toolName,
                targetResources: ctx.targetResources,
                effectClass: ctx.effectClass,
                argsDigest: ctx.argsDigest,
                deadlineMs: Date.now() + 30_000,
                requiresCrossRestartDurability: true,
              },
            }
          : { decision: "allow", policyRev: "p1" },
      reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
    };

    const { port: batchPort } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "b-1", name: "run_tool_batch" };
        yield {
          type: "tool_call_delta",
          frameSeq: 3,
          sourceIndex: 0,
          providerCallId: "b-1",
          argsFragment: JSON.stringify({
            calls: [
              { name: "read_leaf", args: { id: "doc1" } },
              { name: "write_leaf", args: { id: "doc2" } },
            ],
          }),
        };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "b-1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "batch complete" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const engBatch1 = createAgentEngine({
      modelPort: batchPort,
      journal: jBatch,
      autoResumeParked: false,
    });
    await engBatch1.open(
      "run-batch-durable",
      {
        target: TEST_TARGET,
        input: "run batch",
        tools: [readLeaf, approvedLeaf],
        toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: batchGate }),
        governance: { policyGate: batchGate },
      },
      "in-batch",
    );
    for (let i = 0; i < 60; i++) {
      if ((await jBatch.snapshot("run-batch-durable"))?.parked) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect((await jBatch.snapshot("run-batch-durable"))?.parked).toBe(true);
    expect(leafReads).toBe(1);
    expect(nestedWrites).toBe(0);

    // Resume on fresh engine after approving nested `write_leaf`!
    const engBatch2 = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "batch resumed ok" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
      journal: new FileTransactionalJournal({ rootDir: batchDir }),
      defaultTools: [readLeaf, approvedLeaf],
      defaultGovernance: { policyGate: batchGate },
    });
    await engBatch2.submit("run-batch-durable", "cmd-app-nested", {
      type: "approval_decision",
      requestId: "req-nested-leaf",
      approved: true,
    });
    const batchTerm = await (await engBatch2.resume("run-batch-durable")).waitForTerminal();
    expect(batchTerm.status).toBe("completed");
    expect(nestedWrites).toBe(1);
    expect(batchTerm.settlements[0]?.toolName).toBe("run_tool_batch");
    expect(JSON.stringify(batchTerm.settlements[0]?.content)).toContain("wrote:doc2");

    // 9C. Joint `(callKey, jobId)` matching across colliding local `jobId: "1"` + full spill metadata preservation!
    const jobDir = path.join(tmpDir, "journal-p1-joint-job");
    const jJob = new FileTransactionalJournal({ rootDir: jobDir });
    const makeJobTool = (name: string, domain: string): EngineToolSpec => ({
      name,
      schema: { type: "object", properties: {} },
      effectClass: "external",
      conflictDomain: domain,
      resolveResources: () => [`job:${domain}`],
      execute: async () => ({
        kind: "accepted",
        jobId: "1",
        ownerEpoch: 1,
        targetResources: [`job:${domain}`],
        deadlineMs: Date.now() + 60_000,
        finalCommitEpochFenced: true,
      }),
    });
    const engJob = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "jA", name: "job_a" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "jA", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "jA" };
          yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "jB", name: "job_b" };
          yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "jB", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "jB" };
          yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "both jobs done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
      journal: jJob,
      defaultTools: [makeJobTool("job_a", "domA"), makeJobTool("job_b", "domB")],
      autoResumeParked: false,
    });
    await engJob.open(
      "run-joint-jobs",
      {
        target: TEST_TARGET,
        input: "launch two jobs with local id 1",
        tools: [makeJobTool("job_a", "domA"), makeJobTool("job_b", "domB")],
      },
      "in-jj",
    );
    for (let i = 0; i < 60; i++) {
      if ((await jJob.snapshot("run-joint-jobs"))?.parked) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const parkedJobs = (await jJob.getParkedState("run-joint-jobs"))?.pendingExternalJobs ?? [];
    expect(parkedJobs).toHaveLength(2);
    const ckA = parkedJobs.find((j) => j.toolName === "job_a")!.callKey;
    const ckB = parkedJobs.find((j) => j.toolName === "job_b")!.callKey;

    await engJob.submit("run-joint-jobs", "res-job-a", {
      type: "external_job_result",
      jobId: "1",
      callKey: ckA,
      writerStopped: true,
      outcome: {
        kind: "completed",
        content: "result-A",
        isError: false,
        outputTruncated: true,
        outputSha256: "sha-a",
        totalOutputBytes: 4096,
        spillRef: { spillId: "sp-a", sha256: "sha-a", totalBytes: 4096, inlineBytes: 8 },
        spillStatus: "spilled",
      },
    });
    await engJob.submit("run-joint-jobs", "res-job-b", {
      type: "external_job_result",
      jobId: "1",
      callKey: ckB,
      writerStopped: true,
      outcome: { kind: "completed", content: "result-B", isError: false },
    });
    const jobTerm = await (await engJob.resume("run-joint-jobs")).waitForTerminal();
    expect(jobTerm.status).toBe("completed");
    const setA = jobTerm.settlements.find((s) => s.callKey === ckA)!;
    const setB = jobTerm.settlements.find((s) => s.callKey === ckB)!;
    expect(JSON.stringify(setA.content)).toContain("result-A");
    expect(setA.outputTruncated).toBe(true);
    expect(setA.outputSha256).toBe("sha-a");
    expect(setA.totalOutputBytes).toBe(4096);
    expect(setA.spillRef?.spillId).toBe("sp-a");
    expect(JSON.stringify(setB.content)).toContain("result-B");
  }, 15_000);

  // ─── 10. P1 #6: RunTree Spawn Race, Parent Completion Teardown, Sliced Lease, Cold Double-Detach & MemoryJournal Guard ───

  it("P1 #6: serializes concurrent spawnSubRun slots, tears down foreground children on normal parent completion, slices custom BudgetLeases, rejects cold double-detach & MemoryJournal detach, and accepts two instances of the same journal root", async () => {
    const rtDir = path.join(tmpDir, "journal-p1-runtree");
    const jRt1 = new FileTransactionalJournal({ rootDir: rtDir });
    const jRt2SameRoot = new FileTransactionalJournal({ rootDir: rtDir });

    let releaseParent!: () => void;
    const parentGate = new Promise<void>((r) => {
      releaseParent = r;
    });
    let releaseChild!: () => void;
    const childGate = new Promise<void>((r) => {
      releaseChild = r;
    });

    // Custom BudgetLease WITHOUT `deriveChildLease` -> SlicedChildBudgetLease MUST enforce child slice cap!
    let customConsumed = 0;
    const customParentLease: BudgetLease = {
      reserve: (req) => ({
        granted: true,
        reservedTokens: req.estimatedInputTokens + req.effectiveMaxOutputTokens,
      }),
      settle: (inp) => {
        if (inp.usage) customConsumed += inp.usage.totalInputTokens + inp.usage.outputTokens;
      },
      releaseUndelivered: () => undefined,
      snapshot: () => ({
        hardBudget: true,
        maxTotalTokens: 100_000,
        consumedTokens: customConsumed,
        reservedPendingTokens: 0,
        consumedCostMicros: 0,
        reservedPendingCostMicros: 0,
      }),
    };

    const rtPort: ModelPort = {
      canContinue: () => true,
      countInputTokensUpperBound: () => 50,
      stream(req) {
        return (async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          if (req.runId === "rt-parent") {
            await parentGate;
          } else if (req.runId === "rt-child-1") {
            await new Promise<void>((resolve) => {
              if (req.abortSignal.aborted) {
                resolve();
                return;
              }
              req.abortSignal.addEventListener("abort", () => resolve(), { once: true });
              void childGate.then(resolve);
            });
          }
          yield { type: "text_delta", frameSeq: 2, text: `done:${req.runId}` } as const;
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
        })();
      },
    };

    const engRt = createAgentEngine({ modelPort: rtPort, journal: jRt1 });
    const hParent = await engRt.open(
      "rt-parent",
      {
        target: TEST_TARGET,
        input: "parent",
        maxOutputTokens: 100,
        limits: { maxActiveSubRuns: 1 },
        governance: { budgetLease: customParentLease },
      },
      "in-rtp",
    );

    // 1. Concurrent `spawnSubRun` racing `maxActiveSubRuns: 1`: strictly 1 succeeds, 1 rejects SubRunLimitExceededError!
    const [s1, s2] = await Promise.allSettled([
      engRt.spawnSubRun!(
        "rt-parent",
        { runId: "rt-child-1", input: "c1", budgetSlice: { maxTotalTokens: 80 } },
        "in-c1",
      ),
      engRt.spawnSubRun!(
        "rt-parent",
        { runId: "rt-child-2", input: "c2", budgetSlice: { maxTotalTokens: 80 } },
        "in-c2",
      ),
    ]);
    expect([s1, s2].filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rej = [s1, s2].find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rej.reason).toBeInstanceOf(SubRunLimitExceededError);

    // Custom `SlicedChildBudgetLease` enforced child's 80-token slice (50 input + 100 output = 150 > 80 -> budget_exceeded)!
    const winnerHandle = (
      [s1, s2].find((r) => r.status === "fulfilled") as PromiseFulfilledResult<
        Awaited<ReturnType<NonNullable<typeof engRt.spawnSubRun>>>
      >
    ).value;
    const winnerTerm = await winnerHandle.waitForTerminal();
    expect(winnerTerm.status).toBe("limit_exceeded");
    expect(winnerTerm.error?.code).toBe("budget_exceeded");

    // 2. Parent normal completion MUST cancel and await any un-detached foreground child BEFORE returning `completed`!
    const hFgChild = await engRt.spawnSubRun!(
      "rt-parent",
      { runId: "rt-child-1", input: "still waiting" },
      "in-fg-wait",
    ).catch(() =>
      engRt.spawnSubRun!(
        "rt-parent",
        { runId: "rt-child-fg-hold", input: "still waiting" },
        "in-fg-wait-2",
      ),
    );
    // Use a child whose stream actually blocks until aborted:
    const hBlockingParent = await engRt.open(
      "rt-parent-norm",
      { target: TEST_TARGET, input: "p-norm", maxOutputTokens: 50, limits: { maxActiveSubRuns: 2 } },
      "in-pnorm",
    );
    // Actually test with dedicated blocking child on rt-parent-norm:
    const holdPort: ModelPort = {
      canContinue: () => true,
      stream(req) {
        return (async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          if (req.runId === "norm-parent") {
            await new Promise((r) => setTimeout(r, 40));
          } else {
            await new Promise<void>((resolve) => {
              req.abortSignal.addEventListener("abort", () => resolve(), { once: true });
            });
          }
          yield { type: "text_delta", frameSeq: 2, text: "ok" } as const;
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
        })();
      },
    };
    const engNorm = createAgentEngine({
      modelPort: holdPort,
      journal: new FileTransactionalJournal({ rootDir: path.join(tmpDir, "journal-norm-td") }),
    });
    const hNormParent = await engNorm.open(
      "norm-parent",
      { target: TEST_TARGET, input: "finish normally" },
      "in-np",
    );
    const hNormChild = await engNorm.spawnSubRun!(
      "norm-parent",
      { runId: "norm-fg-child", input: "foreground work" },
      "in-nc",
    );
    const normParentTerm = await hNormParent.waitForTerminal();
    expect(normParentTerm.status).toBe("completed");
    const normChildTerm = await hNormChild.waitForTerminal();
    expect(normChildTerm.status).toBe("cancelled");

    // 3. Same-rootdir two journal instances SUCCEED on detach, AND cold reopen with a NEW `transferId` rejects double-detach to Controller B!
    const dDir = path.join(tmpDir, "journal-p1-cold-detach");
    const jdA = new FileTransactionalJournal({ rootDir: dDir });
    const jdB = new FileTransactionalJournal({ rootDir: dDir });
    const engDet = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        stream(req) {
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            await new Promise<void>((resolve) => {
              req.abortSignal.addEventListener("abort", () => resolve(), { once: true });
            });
            yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
          })();
        },
      },
      journal: jdA,
    });
    const hDP = await engDet.open("dp-1", { target: TEST_TARGET, input: "dp" }, "in-dp");
    const hDC = await engDet.spawnSubRun!("dp-1", { runId: "dc-1", input: "dc" }, "in-dc");
    const detA = await engDet.detachSubRun!({
      transferId: "tx-ctrl-A",
      parentRunId: "dp-1",
      childRunId: "dc-1",
      controllerId: "controller-A",
      targetJournal: jdB, // Different instance, SAME rootDir -> MUST SUCCEED!
    });
    expect(detA.detached).toBe(true);
    expect(detA.controllerId).toBe("controller-A");

    // Brand new engine on the same journal dir attempts a SECOND detach with a DIFFERENT transferId to controller-B -> MUST REJECT (`already_detached`)!
    const engColdDet = createAgentEngine({
      modelPort: holdPort,
      journal: new FileTransactionalJournal({ rootDir: dDir }),
    });
    const detB = await engColdDet.detachSubRun!({
      transferId: "tx-ctrl-B",
      parentRunId: "dp-1",
      childRunId: "dc-1",
      controllerId: "controller-B",
    });
    expect(detB.detached).toBe(false);
    expect(detB.reason).toBe("already_detached");
    const childSnapAfterDetB = await jdB.snapshot("dc-1");
    expect(
      childSnapAfterDetB?.facts.filter((f) => f.type === "subrun_promoted_to_background"),
    ).toHaveLength(1);

    // 4. Non-durable MemoryJournal rejects `detachSubRun` with `DurabilityRequiredError`!
    const engMem = createAgentEngine({ modelPort: holdPort, journal: new MemoryJournal() });
    await expect(
      engMem.detachSubRun!({
        transferId: "tx-mem",
        parentRunId: "p",
        childRunId: "c",
        controllerId: "ctrl",
      }),
    ).rejects.toBeInstanceOf(DurabilityRequiredError);

    // Cleanly finish open test handles.
    releaseParent();
    releaseChild();
    await engDet.submit(hDP, "c-dp", { type: "cancel" });
    await engDet.submit(hDC, "c-dc", { type: "cancel" });
    await Promise.allSettled([
      hParent.waitForTerminal(),
      hBlockingParent.waitForTerminal(),
      hFgChild.waitForTerminal(),
      hDP.waitForTerminal(),
      hDC.waitForTerminal(),
    ]);
    expect(jRt2SameRoot.authorityId).toBe(jRt1.authorityId);
  }, 15_000);

  // ─── 11. P1 #8: FileArtifactSpillStore Strict maxTotalBytes, Multi-Instance Index & Shared Reader Pin ───

  it("P1 #8: enforces strict maxTotalBytes < maxArtifactBytes, preserves both entries across 2-instance concurrent publish, and shares reader pins across instances during TTL prune", async () => {
    // 1. maxTotalBytes=8, maxArtifactBytes=100 -> 21 B payload MUST reject fail-closed!
    const tightDir = path.join(tmpDir, "spill-tight");
    const tightStore = new FileArtifactSpillStore({
      rootDir: tightDir,
      maxTotalBytes: 8,
      maxArtifactBytes: 100,
    });
    const payload21 = Buffer.from("012345678901234567890", "utf8");
    const sha21 = crypto.createHash("sha256").update(payload21).digest("hex");
    await expect(
      tightStore.writeSpill({ chunks: [payload21], totalBytes: payload21.byteLength, sha256: sha21 }),
    ).rejects.toBeInstanceOf(ArtifactLimitExceededError);

    // 2. Two independent instances concurrently publish 2 distinct artifacts -> BOTH survive in shared index!
    const sharedDir = path.join(tmpDir, "spill-shared");
    const storeA = new FileArtifactSpillStore({
      rootDir: sharedDir,
      maxArtifactBytes: 1024,
      maxTotalBytes: 4096,
      maxArtifactCount: 10,
      retentionTtlMs: 80,
    });
    const storeB = new FileArtifactSpillStore({
      rootDir: sharedDir,
      maxArtifactBytes: 1024,
      maxTotalBytes: 4096,
      maxArtifactCount: 10,
      retentionTtlMs: 80,
    });
    const bufA = Buffer.from("artifact-from-instance-A", "utf8");
    const bufB = Buffer.from("artifact-from-instance-B", "utf8");
    const [refA, refB] = await Promise.all([
      storeA.writeSpill({
        chunks: [bufA],
        totalBytes: bufA.byteLength,
        sha256: crypto.createHash("sha256").update(bufA).digest("hex"),
      }),
      storeB.writeSpill({
        chunks: [bufB],
        totalBytes: bufB.byteLength,
        sha256: crypto.createHash("sha256").update(bufB).digest("hex"),
      }),
    ]);
    expect(Buffer.from(await storeA.readPage(refA.spillId, 0, 100)).toString("utf8")).toBe(
      "artifact-from-instance-A",
    );
    expect(Buffer.from(await storeB.readPage(refB.spillId, 0, 100)).toString("utf8")).toBe(
      "artifact-from-instance-B",
    );

    // 3. Instance A pins `refA`; after TTL elapses, Instance B runs `prune()` -> `refA` MUST survive & remain readable!
    storeA.pin(refA.spillId);
    await new Promise((r) => setTimeout(r, 120));
    const prunedByB = await storeB.prune(Date.now());
    expect(prunedByB.removedIds).not.toContain(refA.spillId);
    expect(prunedByB.removedIds).toContain(refB.spillId);
    expect(Buffer.from(await storeA.readPage(refA.spillId, 0, 100)).toString("utf8")).toBe(
      "artifact-from-instance-A",
    );

    // Once Instance A unpins `refA`, Instance B's prune reclaims it cleanly!
    storeA.unpin(refA.spillId);
    const prunedAfterUnpin = await storeB.prune(Date.now() + 50);
    expect(prunedAfterUnpin.removedIds).toContain(refA.spillId);
  });

  // ─── 12. R2 #1 (P0): Nested 2-Item Batch SIGKILL Mid-Item-2 -> Reconciles Both Without Self-Deadlock ───

  it("R2 #1: restores committed item 1 and reconciles item 2 in run_tool_batch after approval + SIGKILL mid-item-2 with 0 self-deadlock, both files === 1, and unique wrapper settlement", async () => {
    const jDir = path.join(tmpDir, "journal-r2-batch-kill");
    const file1 = path.join(tmpDir, "batch-item-1.txt");
    const file2 = path.join(tmpDir, "batch-item-2.txt");
    const item2ReadyFile = path.join(tmpDir, "item2-written.flag");
    const workerScript = path.join(tmpDir, "r2-batch-worker.mjs");
    const distEngineUrl = pathToFileURL(path.resolve(__dirname, "../../dist/durable.js")).href;
    const distStrategiesUrl = pathToFileURL(path.resolve(__dirname, "../../dist/strategies.js")).href;
    await fs.writeFile(file1, "0", "utf8");
    await fs.writeFile(file2, "0", "utf8");

    await fs.writeFile(
      workerScript,
      [
        'import * as fs from "node:fs/promises";',
        `import { createAgentEngine, FileTransactionalJournal } from ${JSON.stringify(distEngineUrl)};`,
        `import { createCodeModeOrchestrationStrategy } from ${JSON.stringify(distStrategiesUrl)};`,
        `const jDir = ${JSON.stringify(jDir)};`,
        `const file1 = ${JSON.stringify(file1)};`,
        `const file2 = ${JSON.stringify(file2)};`,
        `const item2ReadyFile = ${JSON.stringify(item2ReadyFile)};`,
        "const journal = new FileTransactionalJournal({ rootDir: jDir });",
        "const gate = {",
        "  authorize: (ctx) => {",
        '    if (ctx.toolName === "w1") {',
        "      return {",
        '        decision: "require_approval",',
        '        policyRev: "p1",',
        '        ticket: { requestId: "appr-b-w1", toolName: "w1", targetResources: ctx.targetResources, effectClass: ctx.effectClass, argsDigest: ctx.argsDigest, deadlineMs: Date.now() + 60_000, requiresCrossRestartDurability: true },',
        "      };",
        "    }",
        '    return { decision: "allow", policyRev: "p1" };',
        "  },",
        '  reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),',
        "};",
        "const w1 = {",
        '  name: "w1",',
        '  schema: { type: "object", properties: {} },',
        '  effectClass: "stateful_local",',
        '  conflictDomain: "workspace",',
        '  resolveResources: () => [`file:${file1}`],',
        "  execute: async () => {",
        '    const n = Number(await fs.readFile(file1, "utf8")) + 1;',
        '    await fs.writeFile(file1, String(n), "utf8");',
        '    return "w1-ok";',
        "  },",
        "};",
        "const w2 = {",
        '  name: "w2",',
        '  schema: { type: "object", properties: {} },',
        '  effectClass: "stateful_local",',
        '  conflictDomain: "workspace",',
        '  resolveResources: () => [`file:${file2}`],',
        "  execute: async () => {",
        '    const n = Number(await fs.readFile(file2, "utf8")) + 1;',
        '    await fs.writeFile(file2, String(n), "utf8");',
        '    await fs.writeFile(item2ReadyFile, "READY", "utf8");',
        "    await new Promise((r) => setTimeout(r, 60_000));",
        "  },",
        "};",
        "const modelPort = {",
        "  canContinue: () => true,",
        "  stream() {",
        "    return (async function* () {",
        '      yield { type: "turn_start", frameSeq: 1 };',
        '      yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "b1", name: "run_tool_batch" };',
        '      yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "b1", argsFragment: JSON.stringify({ calls: [{ name: "w1", args: {} }, { name: "w2", args: {} }] }) };',
        '      yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "b1" };',
        '      yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };',
        "    })();",
        "  },",
        "};",
        "const engine = createAgentEngine({",
        "  modelPort,",
        "  journal,",
        "  defaultTools: [w1, w2],",
        "  defaultGovernance: { policyGate: gate },",
        "  autoResumeParked: false,",
        "});",
        'await engine.open("run-r2-batch", { target: { provider: "mock", endpoint: "https://mock.local", authDomain: "default", protocol: "openai-responses", model: "mock-1" }, input: "batch", tools: [w1, w2], governance: { policyGate: gate }, toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) }, "in-b");',
        "for (let i = 0; i < 100; i++) {",
        '  if ((await journal.snapshot("run-r2-batch"))?.parked && engine.getActiveDriverCount() === 0) break;',
        "  await new Promise((r) => setTimeout(r, 20));",
        "}",
        'await engine.submit("run-r2-batch", "cmd-appr-b1", { type: "approval_decision", requestId: "appr-b-w1", approved: true });',
        'await engine.resume("run-r2-batch", { governance: { policyGate: gate }, toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) });',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8",
    );

    const child = spawn(process.execPath, [workerScript], { stdio: "ignore", windowsHide: true });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        if ((await fs.readFile(item2ReadyFile, "utf8")) === "READY") break;
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(await fs.readFile(item2ReadyFile, "utf8")).toBe("READY");
    if (child.exitCode === null && child.signalCode === null) {
      const exitP = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      await exitP;
    }

    expect(await fs.readFile(file1, "utf8")).toBe("1");
    expect(await fs.readFile(file2, "utf8")).toBe("1");

    let w1Reconciles = 0;
    let w2Reconciles = 0;
    let w1ReExecs = 0;
    let w2ReExecs = 0;
    const w1Resume: EngineToolSpec = {
      name: "w1",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      conflictDomain: "workspace",
      resolveResources: () => [`file:${file1}`],
      execute: async () => {
        w1ReExecs += 1;
        return "should-not-rerun-w1";
      },
      reconcile: async () => {
        w1Reconciles += 1;
        return {
          state: "committed",
          writerStopped: true,
          outcome: { kind: "completed", content: "w1-reconciled", isError: false },
        };
      },
    };
    const w2Resume: EngineToolSpec = {
      name: "w2",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      conflictDomain: "workspace",
      resolveResources: () => [`file:${file2}`],
      execute: async () => {
        w2ReExecs += 1;
        return "should-not-rerun-w2";
      },
      reconcile: async () => {
        w2Reconciles += 1;
        return {
          state: "committed",
          writerStopped: true,
          outcome: { kind: "completed", content: "w2-reconciled", isError: false },
        };
      },
    };

    const resumeEngine = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "batch recovered cleanly" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
      journal: new FileTransactionalJournal({ rootDir: jDir }),
      defaultTools: [w1Resume, w2Resume],
    });

    const resumeGate = new DefaultPolicyGate({ allowedTools: ["w1", "w2", "run_tool_batch"] });
    const handle = await resumeEngine.resume("run-r2-batch", {
      governance: { policyGate: resumeGate },
      toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: resumeGate }),
    });
    const term = await handle.waitForTerminal();
    expect(term.status).toBe("completed");
    // Item 1 committed its result before item 2 began. Only the interrupted write needs reconciliation.
    expect(w1Reconciles).toBe(0);
    const text = term.settlements.find(s => s.toolName === "run_tool_batch")?.content[0];
    expect(text?.type === "text" && JSON.parse(text.text).results).toMatchObject([
      { name: "w1", output: "w1-ok" }, { name: "w2", output: "w2-reconciled" },
    ]);
    expect(w2Reconciles).toBe(1);
    expect(w1ReExecs).toBe(0);
    expect(w2ReExecs).toBe(0);
    expect(await fs.readFile(file1, "utf8")).toBe("1");
    expect(await fs.readFile(file2, "utf8")).toBe("1");
    const batchSettlements = term.settlements.filter((s) => s.toolName === "run_tool_batch");
    expect(batchSettlements).toHaveLength(1);
    expect(batchSettlements[0]?.status).toBe("ok");
    expect(resumeEngine.getActiveDriverCount!()).toBe(0);
  }, 20_000);

  // ─── 13. R2 #2 (P1): compactRun Preserves Committed/Stopped Intents Lacking Canonical tool_settlement ───

  it.each([false, true])("R2 #2: preserves an unsettled intent after compaction (same key in prefix: %s)", async (withPrefix) => {
    const jDir = path.join(tmpDir, "journal-r2-compact-settled-gap");
    const j = new FileTransactionalJournal({ rootDir: jDir });
    const opening = await j.openRun({ runId: "r-cmp-gap", inputId: "in-1", payloadDigest: "d1", writerEpoch: 1,
      initialEntries: withPrefix ? [
        { kind:"fact", event:{type:"run_opened",channel:"fact",runId:"r-cmp-gap",inputId:"in-1",seq:1,version:1,initialHistoryLength:2} },
        { kind:"canonical", item:{kind:"assistant_turn",seq:2,attemptId:"old",origin:TEST_TARGET,stopReason:"tool_use",
          blocks:[{type:"tool_call",callKey:"once",providerCallId:"old",sourceIndex:0,name:"write_once",args:{},argsDigest:"old",effectIdempotencyKey:"old:once"}]} },
        { kind:"canonical", item:{kind:"tool_settlement",seq:3,callKey:"once",providerCallId:"old",toolName:"write_once",status:"ok",content:[],isError:false} },
        { kind:"canonical", item:{kind:"user_input",seq:4,commandId:"in-1",parts:[{type:"text",text:"current request"}]} },
      ] : undefined });
    await j.append("r-cmp-gap", opening.version, 1, [
      {
        kind: "dispatch_intent",
        callKey: "once",
        providerCallId: "p-once",
        sourceIndex: 0,
        toolName: "write_once",
        effectClass: "stateful_local",
        effectIdempotencyKey: "r-cmp-gap:once",
        argsDigest: "da",
        args: { k: 1 },
        targetResources: ["file:once.txt"],
        conflictDomain: "workspace",
        effectOutcome: "pending",
        writerLiveness: "alive",
      },
      {
        kind: "writer_state_update",
        callKey: "once",
        effectOutcome: "committed",
        writerLiveness: "terminated_verified",
      },
    ]);

    const orchBefore = new DurableRecoveryOrchestrator(
      j,
      new ResourceLockCoordinator(),
      new WriterLivenessTracker(),
    );
    const beforeState = await orchBefore.reconstructRunState("r-cmp-gap");
    expect(beforeState?.unsettledIntents.map((u) => u.callKey)).toEqual(["once"]);

    await j.compactRun("r-cmp-gap");

    const jAfter = new FileTransactionalJournal({ rootDir: jDir });
    const orchAfter = new DurableRecoveryOrchestrator(
      jAfter,
      new ResourceLockCoordinator(),
      new WriterLivenessTracker(),
    );
    const afterState = await orchAfter.reconstructRunState("r-cmp-gap");
    expect(afterState?.unsettledIntents.map((u) => u.callKey)).toEqual(["once"]);
  });

  // ─── 14. R2 #4 (P1): Persist-Before-Reserve Budget, Cross-Instance Receipt Refresh, Pre-Recovery Governance & Shared Root ───

  it("R2 #4: persists pending budget_intent before reserve & leaks 0 tokens on reserved-append reject, refreshes cross-instance accepted_in_run receipts, blocks writable recovery without governance authority, and shares root lease on cold resume", async () => {
    // 14A. Persist `pending` BEFORE `reserve()`, and on rejected `reserved` append revoke external lease (0 leaked tokens!).
    const jBudDir = path.join(tmpDir, "journal-r2-bud-order");
    const rawJournal = new FileTransactionalJournal({ rootDir: jBudDir });
    let sawPendingInJournalDuringReserve = false;
    let rejectReservedOnce = true;

    const faultJournal = {
      isDurable: true as const,
      authorityId: rawJournal.authorityId,
      admitStart: rawJournal.admitStart.bind(rawJournal),
      openRun: rawJournal.openRun.bind(rawJournal),
      claimRun: rawJournal.claimRun.bind(rawJournal),
      getCurrentWriterEpoch: rawJournal.getCurrentWriterEpoch.bind(rawJournal),
      getCommandReceipt: rawJournal.getCommandReceipt.bind(rawJournal),
      read: rawJournal.read.bind(rawJournal),
      snapshot: rawJournal.snapshot.bind(rawJournal),
      scanRunnable: rawJournal.scanRunnable.bind(rawJournal),
      listUnverifiedWritersInDomain: rawJournal.listUnverifiedWritersInDomain.bind(rawJournal),
      isWriterVerifiedTerminated: rawJournal.isWriterVerifiedTerminated.bind(rawJournal),
      compactRun: rawJournal.compactRun.bind(rawJournal),
      commitMultiRun: rawJournal.commitMultiRun.bind(rawJournal),
      append: async (
        runId: string,
        expectedVersion: number,
        writerEpoch: number,
        entries: Parameters<FileTransactionalJournal["append"]>[3],
      ) => {
        if (
          rejectReservedOnce &&
          entries.some((e) => e.kind === "budget_intent" && e.status === "reserved")
        ) {
          rejectReservedOnce = false;
          throw new Error("injected-reserved-append-failure");
        }
        return rawJournal.append(runId, expectedVersion, writerEpoch, entries);
      },
    };

    const innerLease = new HierarchicalBudgetLease({ maxTotalTokens: 1000, hardBudget: true });
    const observingExternalLease: BudgetLease = {
      reserve: async (req) => {
        const recs = await rawJournal.read(req.runId, 0);
        sawPendingInJournalDuringReserve = recs.some(
          (r) =>
            r.entry.kind === "budget_intent" &&
            r.entry.attemptId === req.attemptId &&
            r.entry.status === "pending",
        );
        return innerLease.reserve(req);
      },
      settle: (input) => innerLease.settle(input),
      releaseUndelivered: (attemptId) => innerLease.releaseUndelivered(attemptId),
      snapshot: () => innerLease.snapshot(),
    };

    let modelCalls = 0;
    const engBud = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        countInputTokensUpperBound: () => 100,
        stream() {
          modelCalls += 1;
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
          })();
        },
      },
      journal: faultJournal,
    });
    const budTerm = await engBud.run({
      target: TEST_TARGET,
      input: "budget fault test",
      maxOutputTokens: 93,
      governance: { budgetLease: observingExternalLease },
    });
    expect(budTerm.status).toBe("failed");
    expect(modelCalls).toBe(0);
    expect(sawPendingInJournalDuringReserve).toBe(true);
    expect(observingExternalLease.snapshot().reservedPendingTokens).toBe(0);

    // 14B. Cross-instance non-final receipt refresh: Engine 2 sees `accepted_in_run` -> Engine 1 consumes -> Engine 2 sees `consumed`!
    const jRecDir = path.join(tmpDir, "journal-r2-receipt-refresh");
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((r) => {
      releaseTurn1 = r;
    });
    let turn1Started!: () => void;
    const turn1StartedP = new Promise<void>((r) => {
      turn1Started = r;
    });
    const engRec1 = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          turn1Started();
          await turn1Gate;
          yield { type: "text_delta", frameSeq: 2, text: "t1" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "t2-consumed" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
      journal: new FileTransactionalJournal({ rootDir: jRecDir }),
    });
    const engRec2 = createAgentEngine({
      modelPort: makeScriptedModelPort([]).port,
      journal: new FileTransactionalJournal({ rootDir: jRecDir }),
    });
    const hRec = await engRec1.open("run-rec-refresh", { target: TEST_TARGET, input: "first" }, "in-r1");
    await turn1StartedP;
    const accepted1 = await engRec1.submit("run-rec-refresh", "cmd-msg-2", {
      type: "append_input",
      parts: [{ type: "text", text: "second" }],
    });
    expect(accepted1.status).toBe("accepted_in_run");
    const seenByEng2Before = await engRec2.submit("run-rec-refresh", "cmd-msg-2", {
      type: "append_input",
      parts: [{ type: "text", text: "second" }],
    });
    expect(seenByEng2Before.status).toBe("accepted_in_run");

    releaseTurn1();
    const recTerm = await hRec.waitForTerminal();
    expect(recTerm.status).toBe("completed");
    const seenByEng2After = await engRec2.submit("run-rec-refresh", "cmd-msg-2", {
      type: "append_input",
      parts: [{ type: "text", text: "second" }],
    });
    expect(seenByEng2After.status).toBe("consumed");

    // 14C. Cold resume missing external budget authority blocks writable approved tool BEFORE execution!
    const jGovDir = path.join(tmpDir, "journal-r2-gov-gate");
    let govToolExecs = 0;
    const govTool: EngineToolSpec = {
      name: "paid_write",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      execute: async () => {
        govToolExecs += 1;
        return "ran-without-authority";
      },
    };
    const apprGate: PolicyGate = {
      authorize: (ctx) => ({
        decision: "require_approval",
        policyRev: "p1",
        ticket: {
          requestId: "appr-gov-1",
          toolName: ctx.toolName,
          targetResources: ctx.targetResources,
          effectClass: ctx.effectClass,
          argsDigest: ctx.argsDigest,
          deadlineMs: Date.now() + 60_000,
          requiresCrossRestartDurability: true,
        },
      }),
      reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
    };
    const customExtLease: BudgetLease = {
      reserve: () => ({ granted: true, reservedTokens: 10 }),
      settle: () => undefined,
      releaseUndelivered: () => undefined,
      snapshot: () => ({
        hardBudget: true,
        maxTotalTokens: 1000,
        consumedTokens: 0,
        reservedPendingTokens: 0,
        consumedCostMicros: 0,
        reservedPendingCostMicros: 0,
      }),
    };
    const jGov1 = new FileTransactionalJournal({ rootDir: jGovDir });
    const engGov1 = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "gv1", name: "paid_write" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "gv1", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "gv1" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
      ]).port,
      journal: jGov1,
      autoResumeParked: false,
    });
    await engGov1.open(
      "run-gov-missing",
      {
        target: TEST_TARGET,
        input: "need approval",
        tools: [govTool],
        governance: { policyGate: apprGate, budgetLease: customExtLease },
      },
      "in-gov",
    );
    for (let i = 0; i < 60; i++) {
      if ((await jGov1.snapshot("run-gov-missing"))?.parked) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    await engGov1.submit("run-gov-missing", "cmd-appr-gov", {
      type: "approval_decision",
      requestId: "appr-gov-1",
      approved: true,
    });

    // Cold resume WITHOUT supplying external `budgetLease` -> MUST refuse `paid_write` pre-dispatch!
    const engGovCold = createAgentEngine({
      modelPort: makeScriptedModelPort([]).port,
      journal: new FileTransactionalJournal({ rootDir: jGovDir }),
      defaultTools: [govTool],
    });
    const govColdTerm = await (await engGovCold.resume("run-gov-missing")).waitForTerminal();
    expect(govToolExecs).toBe(0);
    expect(govColdTerm.status).toBe("limit_exceeded");
    expect(govColdTerm.error?.code).toBe("budget_exceeded");

    // 14D. Shared root HierarchicalBudgetLease across sibling runs accounts sibling consumption on cold resume!
    const jRootDir = path.join(tmpDir, "journal-r2-shared-root");
    const jRoot1 = new FileTransactionalJournal({ rootDir: jRootDir });
    const sharedRootLease = new HierarchicalBudgetLease({ maxTotalTokens: 150, hardBudget: true });
    const engRoot1 = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        countInputTokensUpperBound: () => 50,
        stream() {
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "sibling-1-done" } as const;
            yield {
              type: "turn_end",
              frameSeq: 3,
              stopReason: "end_turn",
              usage: {
                totalInputTokens: 90,
                uncachedInputTokens: 90,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 10,
                authoritative: true,
              },
            } as const;
          })();
        },
      },
      journal: jRoot1,
    });
    // Sibling 1 consumes 100 tokens of the 150-token shared root cap.
    const sib1Term = await (
      await engRoot1.open(
        "run-sib-1",
        {
          target: TEST_TARGET,
          input: "sib 1",
          maxOutputTokens: 50,
          governance: { budgetLease: sharedRootLease },
        },
        "in-s1",
      )
    ).waitForTerminal();
    expect(sib1Term.status).toBe("completed");

    // Sibling 2 opens under a child slice derived from the SAME root lease (cap 150), parks on approval!
    const sib2Lease = sharedRootLease.deriveChildLease({ childRunId: "run-sib-2", maxTotalTokens: 120 });
    const engRoot2 = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "rs2", name: "paid_write" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "rs2", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "rs2" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
      ]).port,
      journal: jRoot1,
      autoResumeParked: false,
    });
    await engRoot2.open(
      "run-sib-2",
      {
        target: TEST_TARGET,
        input: "sib 2",
        maxOutputTokens: 20,
        tools: [govTool],
        governance: { policyGate: apprGate, budgetLease: sib2Lease },
      },
      "in-s2",
    );
    for (let i = 0; i < 60; i++) {
      if ((await jRoot1.snapshot("run-sib-2"))?.parked) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    await engRoot2.submit("run-sib-2", "cmd-deny-s2", {
      type: "approval_decision",
      requestId: "appr-gov-1",
      approved: false,
    });

    // Cold resume sibling 2 with 60-token next request: 100 (sib1) + 60 > 150 shared root cap -> MUST reject `budget_exceeded`!
    const engRootCold = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        countInputTokensUpperBound: () => 40,
        stream() {
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
          })();
        },
      },
      journal: new FileTransactionalJournal({ rootDir: jRootDir }),
      defaultTools: [govTool],
    });
    const sib2ColdTerm = await (await engRootCold.resume("run-sib-2")).waitForTerminal();
    expect(sib2ColdTerm.status).toBe("limit_exceeded");
    expect(sib2ColdTerm.error?.code).toBe("budget_exceeded");
  }, 20_000);

  // ─── 15. R2 #5 (P1): Orphan Running Job Pairing, Colliding Bare jobId Guard & Warm Cross-Instance Lock Release ───

  it("R2 #5: pairs tool_call for orphan running external job after SIGKILL, blocks ambiguous bare jobId fan-out, and releases warm reconstructed locks after cross-instance termination proof", async () => {
    // 15A. Real child-process SIGKILL mid-tool (no parked_state) -> reconcile returns `running` ->
    //      submitting `(callKey, jobId)` completion MUST send 1 tool_call + 1 tool_result to next model turn!
    const jOrphDir = path.join(tmpDir, "journal-r2-orphan-job");
    const enteredFlag = path.join(tmpDir, "orphan-job-entered.flag");
    const workerScript = path.join(tmpDir, "r2-orphan-worker.mjs");
    const distEngineUrl = pathToFileURL(path.resolve(__dirname, "../../dist/durable.js")).href;
    await fs.writeFile(
      workerScript,
      [
        'import * as fs from "node:fs/promises";',
        `import { createAgentEngine, FileTransactionalJournal } from ${JSON.stringify(distEngineUrl)};`,
        `const jOrphDir = ${JSON.stringify(jOrphDir)};`,
        `const enteredFlag = ${JSON.stringify(enteredFlag)};`,
        "const journal = new FileTransactionalJournal({ rootDir: jOrphDir });",
        "const slowTool = {",
        '  name: "long_job",',
        '  schema: { type: "object", properties: {} },',
        '  effectClass: "external",',
        '  conflictDomain: "jobs",',
        '  resolveResources: () => ["job:orphan-1"],',
        "  execute: async () => {",
        '    await fs.writeFile(enteredFlag, "IN", "utf8");',
        "    await new Promise((r) => setTimeout(r, 60_000));",
        "  },",
        "};",
        "const engine = createAgentEngine({",
        "  modelPort: {",
        "    canContinue: () => true,",
        "    stream() {",
        "      return (async function* () {",
        '        yield { type: "turn_start", frameSeq: 1 };',
        '        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "oj1", name: "long_job" };',
        '        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "oj1", argsFragment: "{}" };',
        '        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "oj1" };',
        '        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };',
        "      })();",
        "    },",
        "  },",
        "  journal,",
        "});",
        'await engine.open("run-r2-orphan", { target: { provider: "mock", endpoint: "https://mock.local", authDomain: "default", protocol: "openai-responses", model: "mock-1" }, input: "start job", tools: [slowTool] }, "in-oj");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8",
    );
    const child = spawn(process.execPath, [workerScript], { stdio: "ignore", windowsHide: true });
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      try {
        if ((await fs.readFile(enteredFlag, "utf8")) === "IN") break;
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    if (child.exitCode === null && child.signalCode === null) {
      const exitP = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      await exitP;
    }

    let execCountOnResume = 0;
    const orphanResumeTool: EngineToolSpec = {
      name: "long_job",
      schema: { type: "object", properties: {} },
      effectClass: "external",
      conflictDomain: "jobs",
      resolveResources: () => ["job:orphan-1"],
      execute: async () => {
        execCountOnResume += 1;
        return "must-not-rerun";
      },
      reconcile: async () => ({
        state: "running",
        writerStopped: false,
        jobId: "ext-job-99",
      }),
    };
    const { port: orphanPort, requests: orphanReqs } = makeScriptedModelPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "text_delta", frameSeq: 2, text: "paired!" };
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
      },
    ]);
    const jOrphResume = new FileTransactionalJournal({ rootDir: jOrphDir });
    const engOrphResume = createAgentEngine({
      modelPort: orphanPort,
      journal: jOrphResume,
      defaultTools: [orphanResumeTool],
      autoResumeParked: false,
    });
    await engOrphResume.resume("run-r2-orphan");
    for (let i = 0; i < 60; i++) {
      if ((await jOrphResume.snapshot("run-r2-orphan"))?.parked && engOrphResume.getActiveDriverCount!() === 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const parkedInfo = await jOrphResume.getParkedState("run-r2-orphan");
    expect(parkedInfo?.pendingExternalJobs).toHaveLength(1);
    const orphanCallKey = parkedInfo!.pendingExternalJobs[0]!.callKey;
    await engOrphResume.submit("run-r2-orphan", "cmd-oj-done", {
      type: "external_job_result",
      callKey: orphanCallKey,
      jobId: "ext-job-99",
      outcome: { kind: "completed", content: "job-finished-ok", isError: false },
      writerStopped: true,
    });
    const orphanTerm = await (await engOrphResume.resume("run-r2-orphan")).waitForTerminal();
    expect(orphanTerm.status).toBe("completed");
    expect(execCountOnResume).toBe(0);
    expect(orphanReqs).toHaveLength(1);
    const msgBlocks = orphanReqs[0]!.messages.flatMap((m) => m.blocks);
    const toolCallsSent = msgBlocks.filter((p) => p.type === "tool_call");
    const toolResultsSent = msgBlocks.filter((p) => p.type === "tool_result");
    expect(toolCallsSent).toHaveLength(1);
    expect(toolResultsSent).toHaveLength(1);

    // 15B. Colliding bare `jobId: "1"` across 2 tools -> unkeyed notification MUST NOT fan out!
    const jCollDir = path.join(tmpDir, "journal-r2-job-collide");
    const jColl = new FileTransactionalJournal({ rootDir: jCollDir });
    const makeJobTool = (name: string): EngineToolSpec => ({
      name,
      schema: { type: "object", properties: {} },
      effectClass: "external",
      conflictDomain: `dom-${name}`,
      resolveResources: () => [`res:${name}`],
      execute: async (_args, ctx) => ({
        kind: "accepted",
        jobId: "1",
        ownerEpoch: ctx.writerEpoch,
        targetResources: [`res:${name}`],
        deadlineMs: Date.now() + 60_000,
      }),
      reconcile: async () => ({ state: "running", writerStopped: false, jobId: "1" }),
    });
    const tA = makeJobTool("job_a");
    const tB = makeJobTool("job_b");
    const engColl = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ca", name: "job_a" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ca", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ca" };
          yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "cb", name: "job_b" };
          yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "cb", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "cb" };
          yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "both disambiguated" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
      journal: jColl,
      defaultTools: [tA, tB],
      autoResumeParked: false,
    });
    await engColl.open("run-coll", { target: TEST_TARGET, input: "two jobs", tools: [tA, tB] }, "in-c");
    for (let i = 0; i < 60; i++) {
      if ((await jColl.snapshot("run-coll"))?.parked && engColl.getActiveDriverCount!() === 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    // Submit bare `jobId: "1"` WITHOUT `callKey` -> BOTH jobs MUST remain parked (no fan-out!).
    await engColl.submit("run-coll", "cmd-ambig-1", {
      type: "external_job_result",
      jobId: "1",
      outcome: { kind: "completed", content: "ambiguous-result", isError: false },
      writerStopped: true,
    });
    await engColl.resume("run-coll");
    for (let i = 0; i < 60; i++) {
      if ((await jColl.snapshot("run-coll"))?.parked && engColl.getActiveDriverCount!() === 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const stillParkedColl = await jColl.getParkedState("run-coll");
    expect(stillParkedColl?.pendingExternalJobs).toHaveLength(2);

    // Now submit explicit `(callKey, jobId)` completions -> settles cleanly!
    const [j1, j2] = stillParkedColl!.pendingExternalJobs;
    await engColl.submit("run-coll", "cmd-keyed-a", {
      type: "external_job_result",
      callKey: j1!.callKey,
      jobId: "1",
      outcome: { kind: "completed", content: "res-a", isError: false },
      writerStopped: true,
    });
    await engColl.submit("run-coll", "cmd-keyed-b", {
      type: "external_job_result",
      callKey: j2!.callKey,
      jobId: "1",
      outcome: { kind: "completed", content: "res-b", isError: false },
      writerStopped: true,
    });
    const collTerm = await (await engColl.resume("run-coll")).waitForTerminal();
    expect(collTerm.status).toBe("completed");
    expect(collTerm.settlements.map((s) => (s.content[0] as { text?: string })?.text).sort()).toEqual([
      "res-a",
      "res-b",
    ]);

    // 15C. Warm cross-instance lock release: Instance A holds reconstructed lock -> Instance B submits proof ->
    //      Instance A's next domain reconstruction verifies authoritative termination & releases lock!
    const jWarmDir = path.join(tmpDir, "journal-r2-warm-unlock");
    const jWarmA = new FileTransactionalJournal({ rootDir: jWarmDir });
    const jWarmB = new FileTransactionalJournal({ rootDir: jWarmDir });
    await jWarmA.openRun({ runId: "r-warm-w", inputId: "iw", payloadDigest: "dw", writerEpoch: 1 });
    await jWarmA.append("r-warm-w", 0, 1, [
      {
        kind: "dispatch_intent",
        callKey: "cw-1",
        providerCallId: "pcw",
        sourceIndex: 0,
        toolName: "mut",
        effectClass: "external",
        effectIdempotencyKey: "r-warm-w:cw-1",
        argsDigest: "dw",
        args: {},
        targetResources: ["file:warm.txt"],
        conflictDomain: "workspace",
        effectOutcome: "pending",
        writerLiveness: "alive",
      },
    ]);
    const locksA = new ResourceLockCoordinator();
    const orchA = new DurableRecoveryOrchestrator(jWarmA, locksA, new WriterLivenessTracker());
    await orchA.ensureDomainLocksReconstructed("workspace");
    expect(locksA.activeHoldCount).toBe(1);

    // Instance B commits verified termination proof to shared journal.
    const engWarmB = createAgentEngine({ modelPort: makeScriptedModelPort([]).port, journal: jWarmB });
    await engWarmB.submit("r-warm-w", "cmd-proof-b", {
      type: "writer_termination_proof",
      callKey: "cw-1",
      evidence: "stopped by instance B",
    });

    // Instance A queries domain again -> sees 0 unverified writers AND verified termination -> releases lock!
    await orchA.ensureDomainLocksReconstructed("workspace");
    expect(locksA.activeHoldCount).toBe(0);
  }, 20_000);

  // ─── 16. R2 #6 (P1): In-Flight Spawn vs Parent Seal, Async Slice Cap & Bilateral/Digest Detach Idempotency ───

  it("R2 #6: orders in-flight spawnSubRun before parent run_terminal & cancels child, prevents async SlicedChildBudgetLease overshoot, and enforces bilateral/digest detachSubRun idempotency + custom lease slice", async () => {
    // 16A. Child `openRun` paused while parent naturally finishes -> `subrun_spawned` precedes `run_terminal`,
    //      and when unpaused child is cancelled with 0 model calls!
    const jSpDir = path.join(tmpDir, "journal-r2-spawn-race");
    const realJSp = new FileTransactionalJournal({ rootDir: jSpDir });
    let childOpenEntered!: () => void;
    const childOpenEnteredP = new Promise<void>((r) => {
      childOpenEntered = r;
    });
    let releaseChildOpen!: () => void;
    const childOpenGate = new Promise<void>((r) => {
      releaseChildOpen = r;
    });
    const gatedJournal = {
      isDurable: true as const,
      authorityId: realJSp.authorityId,
      admitStart: realJSp.admitStart.bind(realJSp),
      openRun: realJSp.openRun.bind(realJSp),
      claimRun: async (...args: Parameters<FileTransactionalJournal["claimRun"]>) => {
        if (args[0] === "child-delayed" && args[1] === 1) {
          childOpenEntered();
          await childOpenGate;
        }
        return realJSp.claimRun(...args);
      },
      getCurrentWriterEpoch: realJSp.getCurrentWriterEpoch.bind(realJSp),
      getCommandReceipt: realJSp.getCommandReceipt.bind(realJSp),
      append: realJSp.append.bind(realJSp),
      commitMultiRun: realJSp.commitMultiRun.bind(realJSp),
      read: realJSp.read.bind(realJSp),
      snapshot: realJSp.snapshot.bind(realJSp),
      scanRunnable: realJSp.scanRunnable.bind(realJSp),
      listUnverifiedWritersInDomain: realJSp.listUnverifiedWritersInDomain.bind(realJSp),
      isWriterVerifiedTerminated: realJSp.isWriterVerifiedTerminated.bind(realJSp),
      compactRun: realJSp.compactRun.bind(realJSp),
    };

    let childModelCalls = 0;
    let releaseParentTurn!: () => void;
    const parentTurnGate = new Promise<void>((r) => {
      releaseParentTurn = r;
    });
    let parentTurnStarted!: () => void;
    const parentTurnStartedP = new Promise<void>((r) => {
      parentTurnStarted = r;
    });
    const engSp = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        stream(req) {
          if (req.attemptId.startsWith("child-delayed")) {
            childModelCalls += 1;
          }
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            if (req.attemptId.startsWith("parent-fast")) {
              parentTurnStarted();
              await parentTurnGate;
            }
            yield { type: "text_delta", frameSeq: 2, text: "ok" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          })();
        },
      },
      journal: gatedJournal,
    });
    const pHandle = await engSp.open(
      "parent-fast",
      { target: TEST_TARGET, input: "parent" },
      "in-pf",
    );
    await parentTurnStartedP;

    const spawnPromise = engSp.spawnSubRun!(
      "parent-fast",
      { runId: "child-delayed", input: "child" },
      "in-cd",
    );
    await childOpenEnteredP;

    // Release parent turn so parent seals while child initialization is still blocked!
    releaseParentTurn();
    const pTerm = await pHandle.waitForTerminal();
    expect(pTerm.runId).toBe("parent-fast");

    // Verify parent's journal ALWAYS ordered `subrun_spawned` STRICTLY BEFORE `run_terminal`!
    const pSnap = await realJSp.snapshot("parent-fast");
    const spawnedIdx = pSnap!.facts.findIndex((f) => f.type === "subrun_spawned");
    const terminalIdx = pSnap!.facts.findIndex((f) => f.type === "run_terminal");
    expect(spawnedIdx).toBeGreaterThanOrEqual(0);
    expect(terminalIdx).toBeGreaterThan(spawnedIdx);

    // Unblock child initialization -> child MUST immediately cancel with 0 model calls!
    releaseChildOpen();
    const cHandle = await spawnPromise;
    const cTerm = await cHandle.waitForTerminal();
    expect(cTerm.status).toBe("cancelled");
    expect(childModelCalls).toBe(0);

    // 16B. Async custom parent BudgetLease (no `deriveChildLease`) + 125-token child slice + 3x60 parallel calls ->
    //      at most 2 granted (120 <= 125; 3rd rejected `budget_exceeded`)!
    const asyncParentBacking = new HierarchicalBudgetLease({ maxTotalTokens: 1000, hardBudget: true });
    const asyncExternalLease: BudgetLease = {
      reserve: async (req) => {
        await new Promise((r) => setTimeout(r, 25));
        return asyncParentBacking.reserve(req);
      },
      settle: (input) => asyncParentBacking.settle(input),
      releaseUndelivered: (attemptId) => asyncParentBacking.releaseUndelivered(attemptId),
      snapshot: () => asyncParentBacking.snapshot(),
    };
    let sliceModelCalls = 0;
    let releaseSliceParent!: () => void;
    const sliceParentGate = new Promise<void>((r) => {
      releaseSliceParent = r;
    });
    let releaseSliceChildren!: () => void;
    const sliceChildrenGate = new Promise<void>((r) => {
      releaseSliceChildren = r;
    });
    const engSlice = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        countInputTokensUpperBound: () => 30,
        stream(req) {
          if (!req.attemptId.startsWith("p-slice")) {
            sliceModelCalls += 1;
          }
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            if (req.attemptId.startsWith("p-slice")) {
              await sliceParentGate;
            } else {
              await sliceChildrenGate;
            }
            yield { type: "text_delta", frameSeq: 2, text: "ok" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          })();
        },
      },
    });
    const hPSlice = await engSlice.open(
      "p-slice",
      {
        target: TEST_TARGET,
        input: "p",
        maxOutputTokens: 30,
        limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        governance: { budgetLease: asyncExternalLease },
      },
      "in-ps",
    );
    const hChildSlice = await engSlice.spawnSubRun!(
      "p-slice",
      { runId: "c-slice", input: "c", budgetSlice: { maxTotalTokens: 125 } },
      "in-cs",
    );
    const [hGc1, hGc2] = await Promise.all([
      engSlice.spawnSubRun!("c-slice", { runId: "gc-slice-1", input: "gc1" }, "in-gc1"),
      engSlice.spawnSubRun!("c-slice", { runId: "gc-slice-2", input: "gc2" }, "in-gc2"),
    ]);
    await new Promise((r) => setTimeout(r, 120));
    releaseSliceChildren();
    const [tC, tGc1, tGc2] = await Promise.all([
      hChildSlice.waitForTerminal(),
      hGc1.waitForTerminal(),
      hGc2.waitForTerminal(),
    ]);
    releaseSliceParent();
    await hPSlice.waitForTerminal();
    expect(sliceModelCalls).toBeLessThanOrEqual(2);
    expect([tC.status, tGc1.status, tGc2.status].filter((s) => s === "limit_exceeded").length).toBeGreaterThanOrEqual(1);

    // 16C. `detachSubRun` bilateral + digest idempotency & external BudgetLease pre-reserve CrossAuthorityMigrationError!
    const jDetDir = path.join(tmpDir, "journal-r2-detach-idemp");
    const jDet1 = new FileTransactionalJournal({ rootDir: jDetDir });
    const customDetachBacking = new HierarchicalBudgetLease({
      leaseId: "r2-det-root",
      maxTotalTokens: 500,
      hardBudget: true,
    });
    let detachSliceReservedOnCustom = false;
    const customDetachLease: BudgetLease = {
      reserve: (req) => {
        if (req.runId !== "det-ext-p" && req.runId !== "det-ext-c") {
          detachSliceReservedOnCustom = true;
        }
        return customDetachBacking.reserve(req);
      },
      settle: (input) => customDetachBacking.settle(input),
      releaseUndelivered: (attemptId) => customDetachBacking.releaseUndelivered(attemptId),
      snapshot: () => customDetachBacking.snapshot(),
    };
    let releaseDetHold!: () => void;
    const detHoldGate = new Promise<void>((r) => {
      releaseDetHold = r;
    });
    const engDet1 = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        countInputTokensUpperBound: () => 20,
        stream() {
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            await detHoldGate;
            yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
          })();
        },
      },
      journal: jDet1,
    });
    const hDetExtP = await engDet1.open(
      "det-ext-p",
      {
        target: TEST_TARGET,
        input: "p-ext",
        maxOutputTokens: 20,
        governance: { budgetLease: customDetachLease },
      },
      "in-dp-ext",
    );
    const hDetExtC = await engDet1.spawnSubRun!("det-ext-p", { runId: "det-ext-c", input: "c-ext" }, "in-dc-ext");
    await expect(
      engDet1.detachSubRun!({
        transferId: "tx-ext-refused",
        parentRunId: "det-ext-p",
        childRunId: "det-ext-c",
        controllerId: "ctrl-ext",
        backgroundLimits: { maxTotalTokens: 120 },
      }),
    ).rejects.toBeInstanceOf(CrossAuthorityMigrationError);
    expect(detachSliceReservedOnCustom).toBe(false);

    const hDetP = await engDet1.open(
      "det-p-1",
      {
        target: TEST_TARGET,
        input: "p",
        maxOutputTokens: 20,
        governance: { budgetLease: customDetachBacking },
      },
      "in-dp",
    );
    const hDetC = await engDet1.spawnSubRun!("det-p-1", { runId: "det-c-1", input: "c" }, "in-dc");

    const detOk = await engDet1.detachSubRun!({
      transferId: "tx-strict-1",
      parentRunId: "det-p-1",
      childRunId: "det-c-1",
      controllerId: "ctrl-1",
      backgroundLimits: { maxTotalTokens: 120 },
    });
    expect(detOk.detached).toBe(true);
    expect(detOk.transferredTokens).toBe(120);

    // Hot retry with modified `backgroundLimits` MUST throw `IdempotencyConflictError`!
    await expect(
      engDet1.detachSubRun!({
        transferId: "tx-strict-1",
        parentRunId: "det-p-1",
        childRunId: "det-c-1",
        controllerId: "ctrl-1",
        backgroundLimits: { maxTotalTokens: 200 },
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    // Cold engine retry with SAME `transferId` and DIFFERENT/NON-EXISTENT `childRunId` MUST throw `IdempotencyConflictError`!
    const engDetCold = createAgentEngine({
      modelPort: makeScriptedModelPort([]).port,
      journal: new FileTransactionalJournal({ rootDir: jDetDir }),
    });
    await expect(
      engDetCold.detachSubRun!({
        transferId: "tx-strict-1",
        parentRunId: "det-p-1",
        childRunId: "non-existent-child",
        controllerId: "ctrl-1",
        backgroundLimits: { maxTotalTokens: 120 },
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    // Cold exact replay succeeds idempotently!
    const coldExact = await engDetCold.detachSubRun!({
      transferId: "tx-strict-1",
      parentRunId: "det-p-1",
      childRunId: "det-c-1",
      controllerId: "ctrl-1",
      backgroundLimits: { maxTotalTokens: 120 },
    });
    expect(coldExact.detached).toBe(true);
    expect(coldExact.childRunId).toBe("det-c-1");

    releaseDetHold();
    await Promise.allSettled([
      hDetExtP.waitForTerminal(),
      hDetExtC.waitForTerminal(),
      hDetP.waitForTerminal(),
      hDetC.waitForTerminal(),
    ]);
  }, 20_000);

  // ─── 17. R2 #8 (P1): FileArtifactSpillStore Shared In-Flight Quota & Dead-PID Orphan .part Sweep ───

  it("R2 #8: accounts concurrent in-flight streaming bytes across instances against shared maxTotalBytes and sweeps dead-PID .part files on prune", async () => {
    const spillDir = path.join(tmpDir, "spill-r2-inflight");
    const store1 = new FileArtifactSpillStore({
      rootDir: spillDir,
      maxTotalBytes: 20,
      maxArtifactBytes: 20,
      retentionTtlMs: 60_000,
    });
    const store2 = new FileArtifactSpillStore({
      rootDir: spillDir,
      maxTotalBytes: 20,
      maxArtifactBytes: 20,
      retentionTtlMs: 60_000,
    });

    const w1 = await store1.openSpillStream();
    const w2 = await store2.openSpillStream();
    const chunk14A = Buffer.from("aaaaaaaaaaaaaa", "utf8");
    const chunk14B = Buffer.from("bbbbbbbbbbbbbb", "utf8");

    await w1.write(chunk14A);
    // Combined 14 + 14 = 28 > 20 -> w2 MUST reject BEFORE writing!
    await expect(w2.write(chunk14B)).rejects.toBeInstanceOf(ArtifactLimitExceededError);

    const tmpFilesAfter = await fs.readdir(path.join(spillDir, "tmp"));
    let totalTmpBytes = 0;
    for (const f of tmpFilesAfter) {
      totalTmpBytes += (await fs.stat(path.join(spillDir, "tmp", f))).size;
    }
    expect(totalTmpBytes).toBeLessThanOrEqual(20);
    await w1.abort?.();

    // Dead-PID orphan `.part` file in `tmp/` MUST be reclaimed by `prune()`!
    const deadPartPath = path.join(spillDir, "tmp", "spill-99999999-0-orphan.part");
    await fs.writeFile(deadPartPath, "123456789012345678", "utf8");
    await store1.prune(Date.now());
    await expect(fs.access(deadPartPath)).rejects.toThrow();
  });

  // ─── 18. R3 #1 (P0): Same-Resource 2-Item Batch SIGKILL Recovery Without Pre-Reconcile Self-Deadlock ───

  it("R3 #1: recovers 2-item run_tool_batch targeting the SAME file after real SIGKILL without self-deadlock before reconcile", async () => {
    const jDir = path.join(tmpDir, "journal-r3-same-res-batch");
    const sharedFile = path.join(tmpDir, "shared-target.txt");
    const readyFlag = path.join(tmpDir, "r3-same-res-ready.flag");
    const workerScript = path.join(tmpDir, "r3-same-res-worker.mjs");
    const distEngineUrl = pathToFileURL(path.resolve(__dirname, "../../dist/durable.js")).href;
    const distStrategiesUrl = pathToFileURL(path.resolve(__dirname, "../../dist/strategies.js")).href;
    await fs.writeFile(sharedFile, "", "utf8");

    await fs.writeFile(
      workerScript,
      [
        'import * as fs from "node:fs/promises";',
        `import { createAgentEngine, FileTransactionalJournal } from ${JSON.stringify(distEngineUrl)};`,
        `import { createCodeModeOrchestrationStrategy } from ${JSON.stringify(distStrategiesUrl)};`,
        `const jDir = ${JSON.stringify(jDir)};`,
        `const sharedFile = ${JSON.stringify(sharedFile)};`,
        `const readyFlag = ${JSON.stringify(readyFlag)};`,
        "const journal = new FileTransactionalJournal({ rootDir: jDir });",
        "const gate = {",
        "  authorize: (ctx) => {",
        '    if (ctx.toolName === "append_first") {',
        "      return {",
        '        decision: "require_approval",',
        '        policyRev: "p1",',
        '        ticket: { requestId: "appr-same-1", toolName: "append_first", targetResources: ctx.targetResources, effectClass: ctx.effectClass, argsDigest: ctx.argsDigest, deadlineMs: Date.now() + 60_000, requiresCrossRestartDurability: true },',
        "      };",
        "    }",
        '    return { decision: "allow", policyRev: "p1" };',
        "  },",
        '  reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),',
        "};",
        "const appendFirst = {",
        '  name: "append_first",',
        '  schema: { type: "object", properties: {} },',
        '  effectClass: "stateful_local",',
        '  conflictDomain: "workspace",',
        '  resolveResources: () => [`file:${sharedFile}`],',
        "  execute: async () => {",
        '    const prev = await fs.readFile(sharedFile, "utf8");',
        '    await fs.writeFile(sharedFile, prev + "first;", "utf8");',
        '    return "first-ok";',
        "  },",
        "};",
        "const appendSecond = {",
        '  name: "append_second",',
        '  schema: { type: "object", properties: {} },',
        '  effectClass: "stateful_local",',
        '  conflictDomain: "workspace",',
        '  resolveResources: () => [`file:${sharedFile}`],',
        "  execute: async () => {",
        '    const prev = await fs.readFile(sharedFile, "utf8");',
        '    await fs.writeFile(sharedFile, prev + "second;", "utf8");',
        '    await fs.writeFile(readyFlag, "READY", "utf8");',
        "    await new Promise((r) => setTimeout(r, 60_000));",
        "  },",
        "};",
        "const modelPort = {",
        "  canContinue: () => true,",
        "  stream() {",
        "    return (async function* () {",
        '      yield { type: "turn_start", frameSeq: 1 };',
        '      yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "bs1", name: "run_tool_batch" };',
        '      yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "bs1", argsFragment: JSON.stringify({ calls: [{ name: "append_first", args: {} }, { name: "append_second", args: {} }] }) };',
        '      yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "bs1" };',
        '      yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };',
        "    })();",
        "  },",
        "};",
        "const engine = createAgentEngine({",
        "  modelPort,",
        "  journal,",
        "  defaultTools: [appendFirst, appendSecond],",
        "  defaultGovernance: { policyGate: gate },",
        "  autoResumeParked: false,",
        "});",
        'await engine.open("run-r3-same-res", { target: { provider: "mock", endpoint: "https://mock.local", authDomain: "default", protocol: "openai-responses", model: "mock-1" }, input: "same res batch", tools: [appendFirst, appendSecond], governance: { policyGate: gate }, toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) }, "in-sr");',
        "for (let i = 0; i < 100; i++) {",
        '  if ((await journal.snapshot("run-r3-same-res"))?.parked && engine.getActiveDriverCount() === 0) break;',
        "  await new Promise((r) => setTimeout(r, 20));",
        "}",
        'await engine.submit("run-r3-same-res", "cmd-appr-same-1", { type: "approval_decision", requestId: "appr-same-1", approved: true });',
        'await engine.resume("run-r3-same-res", { governance: { policyGate: gate }, toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) });',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8",
    );

    const child = spawn(process.execPath, [workerScript], { stdio: "ignore", windowsHide: true });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        if ((await fs.readFile(readyFlag, "utf8")) === "READY") break;
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(await fs.readFile(readyFlag, "utf8")).toBe("READY");
    if (child.exitCode === null && child.signalCode === null) {
      const exitP = new Promise<void>((r) => child.once("exit", () => r()));
      child.kill("SIGKILL");
      await exitP;
    }
    expect(await fs.readFile(sharedFile, "utf8")).toBe("first;second;");

    let firstReconciles = 0;
    let secondReconciles = 0;
    let firstReExecs = 0;
    let secondReExecs = 0;
    const firstResume: EngineToolSpec = {
      name: "append_first",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      conflictDomain: "workspace",
      resolveResources: () => [`file:${sharedFile}`],
      execute: async () => {
        firstReExecs += 1;
        return "unexpected-rerun-first";
      },
      reconcile: async () => {
        firstReconciles += 1;
        return {
          state: "committed",
          writerStopped: true,
          outcome: { kind: "completed", content: "first-reconciled", isError: false },
        };
      },
    };
    const secondResume: EngineToolSpec = {
      name: "append_second",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      conflictDomain: "workspace",
      resolveResources: () => [`file:${sharedFile}`],
      execute: async () => {
        secondReExecs += 1;
        return "unexpected-rerun-second";
      },
      reconcile: async () => {
        secondReconciles += 1;
        return {
          state: "committed",
          writerStopped: true,
          outcome: { kind: "completed", content: "second-reconciled", isError: false },
        };
      },
    };

    const resumeGate = new DefaultPolicyGate({
      allowedTools: ["append_first", "append_second", "run_tool_batch"],
    });
    const resumeEngine = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "same-resource batch recovered" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
      journal: new FileTransactionalJournal({ rootDir: jDir }),
      defaultTools: [firstResume, secondResume],
    });

    const handle = await resumeEngine.resume("run-r3-same-res", {
      governance: { policyGate: resumeGate },
      toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: resumeGate }),
    });
    const term = await Promise.race([
      handle.waitForTerminal(),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("R3 #1 deadlocked before reconcile")), 5_000),
      ),
    ]);
    expect(term.status).toBe("completed");
    expect(firstReconciles).toBe(0);
    const text = term.settlements.find(s => s.toolName === "run_tool_batch")?.content[0];
    expect(text?.type === "text" && JSON.parse(text.text).results).toMatchObject([
      { name: "append_first", output: "first-ok" }, { name: "append_second", output: "second-reconciled" },
    ]);
    expect(secondReconciles).toBe(1);
    expect(firstReExecs).toBe(0);
    expect(secondReExecs).toBe(0);
    expect(await fs.readFile(sharedFile, "utf8")).toBe("first;second;");
    expect(term.settlements.filter((s) => s.toolName === "run_tool_batch")).toHaveLength(1);
    expect(resumeEngine.getActiveDriverCount!()).toBe(0);
  }, 20_000);

  // ─── 19. R3 #4 (P1): Cross-Engine Atomic Shared Root Budget, Released Clears Pending & Approval Receipt Consumed ───

  it("R3 #4: enforces shared 150-token root cap atomically across two cold-resuming engines, clears pending on restored released intent, and updates durable approval receipt to consumed", async () => {
    // 19A. Two separate cold engines resuming two sibling runs sharing a 150-token root lease simultaneously:
    //      each requires 90 tokens -> strictly 1 sends & completes (90), the other hits limit_exceeded (total 90)!
    const jDir = path.join(tmpDir, "journal-r3-two-engine-root-budget");
    const jInit = new FileTransactionalJournal({ rootDir: jDir });
    const sharedRoot = new HierarchicalBudgetLease({
      leaseId: "shared-root-150",
      maxTotalTokens: 150,
      hardBudget: true,
    });
    const openOnlySpec = (runName: string) => ({
      target: TEST_TARGET,
      input: runName,
      maxOutputTokens: 0,
      governance: { budgetLease: sharedRoot },
    });
    await jInit.openRun({
      runId: "r3-root-a",
      inputId: "in-a",
      payloadDigest: "da",
      writerEpoch: 1,
      persistedSpec: {
        target: TEST_TARGET,
        maxOutputTokens: 0,
        budgetSpec: {
          hardBudget: true,
          maxTotalTokens: 150,
          rootLeaseId: "shared-root-150",
          rootMaxTotalTokens: 150,
        },
      },
    });
    await jInit.append("r3-root-a", 0, 1, [
      { kind: "fact", event: { channel: "fact", runId: "r3-root-a", seq: 1, version: 0, type: "run_opened", inputId: "in-a" } },
      { kind: "canonical", item: { kind: "user_input", seq: 2, commandId: "in-a", parts: [{ type: "text", text: "go a" }] } },
    ]);
    await jInit.openRun({
      runId: "r3-root-b",
      inputId: "in-b",
      payloadDigest: "db",
      writerEpoch: 1,
      persistedSpec: {
        target: TEST_TARGET,
        maxOutputTokens: 0,
        budgetSpec: {
          hardBudget: true,
          maxTotalTokens: 150,
          rootLeaseId: "shared-root-150",
          rootMaxTotalTokens: 150,
        },
      },
    });
    await jInit.append("r3-root-b", 0, 1, [
      { kind: "fact", event: { channel: "fact", runId: "r3-root-b", seq: 1, version: 0, type: "run_opened", inputId: "in-b" } },
      { kind: "canonical", item: { kind: "user_input", seq: 2, commandId: "in-b", parts: [{ type: "text", text: "go b" }] } },
    ]);
    void openOnlySpec;

    let counted = 0;
    let releaseBarrier!: () => void;
    const barrierP = new Promise<void>((r) => {
      releaseBarrier = r;
    });
    let sentRequests = 0;
    let totalSpent = 0;

    const makeTwoEngineModelPort = (): ModelPort => ({
      canContinue: () => true,
      countInputTokensUpperBound: async () => {
        counted += 1;
        if (counted === 2) {
          releaseBarrier();
        }
        await barrierP;
        return 90;
      },
      stream() {
        sentRequests += 1;
        return (async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "ok" } as const;
          totalSpent += 90;
          yield {
            type: "turn_end",
            frameSeq: 3,
            stopReason: "end_turn",
            usage: {
              totalInputTokens: 90,
              uncachedInputTokens: 90,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 0,
              authoritative: true,
            },
          } as const;
        })();
      },
    });

    const engCold1 = createAgentEngine({
      modelPort: makeTwoEngineModelPort(),
      journal: new FileTransactionalJournal({ rootDir: jDir }),
    });
    const engCold2 = createAgentEngine({
      modelPort: makeTwoEngineModelPort(),
      journal: new FileTransactionalJournal({ rootDir: jDir }),
    });

    const [hA, hB] = await Promise.all([
      engCold1.resume("r3-root-a"),
      engCold2.resume("r3-root-b"),
    ]);
    const [tA, tB] = await Promise.all([hA.waitForTerminal(), hB.waitForTerminal()]);
    const statuses = [tA.status, tB.status].sort();
    expect(statuses).toEqual(["completed", "limit_exceeded"]);
    expect(sentRequests).toBe(1);
    expect(totalSpent).toBe(90);

    // 19B. `restorePersistedAttempts`: `reserved(61)` followed by `released` clears pending to 0!
    const leaseRest = new HierarchicalBudgetLease({ maxTotalTokens: 200, hardBudget: true });
    leaseRest.restorePersistedAttempts([
      {
        attemptId: "att-rel-1",
        estimatedInputTokens: 61,
        effectiveMaxOutputTokens: 0,
        reservedTokens: 61,
        status: "reserved",
      },
    ]);
    expect(leaseRest.snapshot().reservedPendingTokens).toBe(61);
    leaseRest.restorePersistedAttempts([
      {
        attemptId: "att-rel-1",
        estimatedInputTokens: 61,
        effectiveMaxOutputTokens: 0,
        reservedTokens: 0,
        status: "released",
      },
    ]);
    expect(leaseRest.snapshot().reservedPendingTokens).toBe(0);

    // 19C. Durable approval consumption transitions disk `command_receipt` AND retry `submit()` to `"consumed"`!
    const jApprDir = path.join(tmpDir, "journal-r3-appr-consumed");
    const jAppr = new FileTransactionalJournal({ rootDir: jApprDir });
    let apprToolRuns = 0;
    const apprTool: EngineToolSpec = {
      name: "guarded_op",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      conflictDomain: "workspace",
      resolveResources: () => ["res:g1"],
      execute: async () => {
        apprToolRuns += 1;
        return "executed-once";
      },
    };
    const apprGate: PolicyGate = {
      authorize: (ctx) => ({
        decision: "require_approval",
        policyRev: "p1",
        ticket: {
          requestId: "req-appr-cons",
          toolName: ctx.toolName,
          targetResources: ctx.targetResources,
          effectClass: ctx.effectClass,
          argsDigest: ctx.argsDigest,
          deadlineMs: Date.now() + 60_000,
          requiresCrossRestartDurability: true,
        },
      }),
      reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
    };
    const engAppr1 = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ga1", name: "guarded_op" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ga1", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ga1" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
      ]).port,
      journal: jAppr,
      defaultTools: [apprTool],
      defaultGovernance: { policyGate: apprGate },
      autoResumeParked: false,
    });
    await engAppr1.open(
      "run-r3-appr",
      { target: TEST_TARGET, input: "do guarded", tools: [apprTool], governance: { policyGate: apprGate } },
      "in-ga",
    );
    for (let i = 0; i < 60; i++) {
      if ((await jAppr.snapshot("run-r3-appr"))?.parked) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const firstSubmit = await engAppr1.submit("run-r3-appr", "cmd-appr-cons", {
      type: "approval_decision",
      requestId: "req-appr-cons",
      approved: true,
    });
    expect(firstSubmit.status).toBe("accepted_in_run");

    const engAppr2 = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
      journal: new FileTransactionalJournal({ rootDir: jApprDir }),
      defaultTools: [apprTool],
      defaultGovernance: { policyGate: apprGate },
    });
    const apprTerm = await (await engAppr2.resume("run-r3-appr")).waitForTerminal();
    expect(apprTerm.status).toBe("completed");
    expect(apprToolRuns).toBe(1);

    const diskRec = await jAppr.getCommandReceipt("run-r3-appr", "cmd-appr-cons");
    expect(diskRec?.receipt.status).toBe("consumed");
    const retrySameEng = await engAppr1.submit("run-r3-appr", "cmd-appr-cons", {
      type: "approval_decision",
      requestId: "req-appr-cons",
      approved: true,
    });
    expect(retrySameEng.status).toBe("consumed");
    const retryOtherEng = await engAppr2.submit("run-r3-appr", "cmd-appr-cons", {
      type: "approval_decision",
      requestId: "req-appr-cons",
      approved: true,
    });
    expect(retryOtherEng.status).toBe("consumed");
  }, 20_000);

  // ─── 20. R3 #5 (P1): Ambiguous Bare jobId Notification NEVER Claimed by Peer B After A Settles ───

  it("R3 #5: permanently refuses to assign an earlier ambiguous bare jobId notification to job B after job A settles via keyed result", async () => {
    const jDir = path.join(tmpDir, "journal-r3-ambiguous-bare-job");
    const jJob = new FileTransactionalJournal({ rootDir: jDir });
    const mkJob = (name: string, dom: string): EngineToolSpec => ({
      name,
      schema: { type: "object", properties: {} },
      effectClass: "external",
      conflictDomain: dom,
      resolveResources: () => [`job:${dom}`],
      execute: async () => ({
        kind: "accepted",
        jobId: "1",
        ownerEpoch: 1,
        targetResources: [`job:${dom}`],
        deadlineMs: Date.now() + 60_000,
        finalCommitEpochFenced: true,
      }),
    });
    const tools = [mkJob("job_alpha", "domA"), mkJob("job_beta", "domB")];
    const eng = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "a1", name: "job_alpha" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "a1", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "a1" };
          yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "b1", name: "job_beta" };
          yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "b1", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "b1" };
          yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
        },
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "should not complete before B keyed receipt" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
      journal: jJob,
      defaultTools: tools,
      autoResumeParked: false,
    });

    await eng.open("run-r3-ambig", { target: TEST_TARGET, input: "launch A and B", tools }, "in-amb");
    for (let i = 0; i < 60; i++) {
      if ((await jJob.snapshot("run-r3-ambig"))?.parked) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const parked1 = (await jJob.getParkedState("run-r3-ambig"))!.pendingExternalJobs;
    expect(parked1).toHaveLength(2);
    const ckA = parked1.find((j) => j.toolName === "job_alpha")!.callKey;
    const ckB = parked1.find((j) => j.toolName === "job_beta")!.callKey;

    // 1. Submit an AMBIGUOUS bare notification (no callKey) for jobId="1" -> both stay parked!
    await eng.submit("run-r3-ambig", "cmd-bare-1", {
      type: "external_job_result",
      jobId: "1",
      writerStopped: true,
      outcome: { kind: "completed", content: "ambiguous-unattributed", isError: false },
    });
    await eng.resume("run-r3-ambig");
    for (let i = 0; i < 40; i++) {
      if (eng.getActiveDriverCount!() === 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect((await jJob.getParkedState("run-r3-ambig"))?.pendingExternalJobs).toHaveLength(2);

    // 2. Submit keyed receipt for A ONLY -> A settles, B remains parked!
    await eng.submit("run-r3-ambig", "cmd-keyed-A", {
      type: "external_job_result",
      jobId: "1",
      callKey: ckA,
      writerStopped: true,
      outcome: { kind: "completed", content: "A-confirmed", isError: false },
    });
    await eng.resume("run-r3-ambig");
    for (let i = 0; i < 40; i++) {
      if (eng.getActiveDriverCount!() === 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const afterA = await jJob.getParkedState("run-r3-ambig");
    expect(afterA?.pendingExternalJobs.map((j) => j.callKey)).toEqual([ckB]);

    // 3. Wake AGAIN with NO new receipt for B -> B MUST remain parked and NEVER claim the old ambiguous bare receipt!
    await eng.resume("run-r3-ambig");
    for (let i = 0; i < 40; i++) {
      if (eng.getActiveDriverCount!() === 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const snapAfterRewake = await jJob.snapshot("run-r3-ambig");
    expect(snapAfterRewake?.closed).toBe(false);
    expect(snapAfterRewake?.parked).toBe(true);
    expect((await jJob.getParkedState("run-r3-ambig"))?.pendingExternalJobs.map((j) => j.callKey)).toEqual([ckB]);

    // 4. Finally submit keyed receipt for B -> run completes cleanly with A-confirmed & B-confirmed!
    await eng.submit("run-r3-ambig", "cmd-keyed-B", {
      type: "external_job_result",
      jobId: "1",
      callKey: ckB,
      writerStopped: true,
      outcome: { kind: "completed", content: "B-confirmed", isError: false },
    });
    const finalAmbigTerm = await (await eng.resume("run-r3-ambig")).waitForTerminal();
    expect(finalAmbigTerm.status).toBe("completed");
    expect(JSON.stringify(finalAmbigTerm.settlements.find((s) => s.callKey === ckA)?.content)).toContain(
      "A-confirmed",
    );
    expect(JSON.stringify(finalAmbigTerm.settlements.find((s) => s.callKey === ckB)?.content)).toContain(
      "B-confirmed",
    );
  }, 15_000);

  // ─── 21. R3 #6 (P1): Custom External Lease Lost-Confirm & Cost-Only Slice, Failed Spawn & Grandchild Detach ───

  it("R3 #6: keeps shared lease slice across lost-confirmation commit, transfers cost-only slices, cleans failed pre-header spawnSubRun, and allows detaching C after detaching grandchild G", async () => {
    // 21A. Shared root lease lost-confirmation + retry consistency + cost-only slice!
    const jLostDir = path.join(tmpDir, "journal-r3-ext-lost");
    const jLost = new FileTransactionalJournal({
      rootDir: jLostDir,
      onAfterMultiRunCommitMarker: loseTransferAck(jLostDir, "tx-ext-lost-1", "simulated-lost-confirmation-after-redo-marker"),
    });
    const sharedLostLease = new HierarchicalBudgetLease({
      leaseId: "r3-lost-root",
      maxTotalTokens: 1_000,
      hardBudget: true,
    });
    sharedLostLease.reserve({
      runId: "pre-existing-run",
      attemptId: "pre-existing-50",
      estimatedInputTokens: 50,
      effectiveMaxOutputTokens: 0,
      pricingKnown: false,
    });
    let releaseHold!: () => void;
    const holdP = new Promise<void>((r) => {
      releaseHold = r;
    });
    const engLost = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        countInputTokensUpperBound: () => 0,
        stream() {
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            await holdP;
            yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
          })();
        },
      },
      journal: jLost,
    });
    const hLP = await engLost.open(
      "r3-lp",
      {
        target: TEST_TARGET,
        input: "p",
        maxOutputTokens: 0,
        governance: { budgetLease: sharedLostLease },
      },
      "in-lp",
    );
    const hLC = await engLost.spawnSubRun!("r3-lp", { runId: "r3-lc", input: "c" }, "in-lc");
    await expect(
      engLost.detachSubRun!({
        transferId: "tx-ext-lost-1",
        parentRunId: "r3-lp",
        childRunId: "r3-lc",
        controllerId: "ctrl-lost",
        backgroundLimits: { maxTotalTokens: 80 },
      }),
    ).rejects.toThrow(/simulated-lost-confirmation/);

    const retryDet = await engLost.detachSubRun!({
      transferId: "tx-ext-lost-1",
      parentRunId: "r3-lp",
      childRunId: "r3-lc",
      controllerId: "ctrl-lost",
      backgroundLimits: { maxTotalTokens: 80 },
    });
    expect(retryDet.detached).toBe(true);
    expect(retryDet.transferredTokens).toBe(80);
    // Remaining headroom on 1000-token root = 1000 - 50(pre-existing) - 80(transferred) = 870!
    expect(
      sharedLostLease.reserve({
        runId: "r3-lp",
        attemptId: "check-871",
        estimatedInputTokens: 871,
        effectiveMaxOutputTokens: 0,
        pricingKnown: false,
      }).granted,
    ).toBe(false);
    const ok870 = sharedLostLease.reserve({
      runId: "r3-lp",
      attemptId: "check-870",
      estimatedInputTokens: 870,
      effectiveMaxOutputTokens: 0,
      pricingKnown: false,
    });
    expect(ok870.granted).toBe(true);
    sharedLostLease.releaseUndelivered("check-870");

    // Pure cost-only shared lease (`maxTotalTokens: undefined, maxCostMicros: 50_000`) MUST transfer cost micros!
    const costOnlyLease = new HierarchicalBudgetLease({
      leaseId: "r3-cost-only-root",
      maxCostMicros: 50_000,
      hardBudget: true,
    });
    const hLP2 = await engLost.open(
      "r3-lp-cost",
      {
        target: TEST_TARGET,
        input: "p-cost",
        maxOutputTokens: 0,
        pricing: {
          inputPerMillionMicros: 0,
          cacheReadPerMillionMicros: 0,
          cacheWritePerMillionMicros: 0,
          outputPerMillionMicros: 0,
        },
        pricingKnown: true,
        governance: { budgetLease: costOnlyLease },
      },
      "in-lpc",
    );
    const hLC2 = await engLost.spawnSubRun!(
      "r3-lp-cost",
      { runId: "r3-lc-cost", input: "c2" },
      "in-lc2",
    );
    const costDet = await engLost.detachSubRun!({
      transferId: "tx-ext-cost-only",
      parentRunId: "r3-lp-cost",
      childRunId: "r3-lc-cost",
      controllerId: "ctrl-cost",
      backgroundLimits: { maxCostMicros: 7_500 },
    });
    expect(costDet.detached).toBe(true);
    expect(costDet.transferredTokens).toBeUndefined();
    expect(costDet.transferredCostMicros).toBe(7_500);
    expect(
      costOnlyLease.reserve({
        runId: "r3-lp-cost",
        attemptId: "check-cost-42501",
        estimatedInputTokens: 0,
        effectiveMaxOutputTokens: 0,
        pricingKnown: true,
        explicitCostMicros: 42_501,
      }).granted,
    ).toBe(false);

    releaseHold();
    await Promise.allSettled([
      hLP.waitForTerminal(),
      hLC.waitForTerminal(),
      hLP2.waitForTerminal(),
      hLC2.waitForTerminal(),
    ]);

    // 21B. Failed `spawnSubRun` before child `openRun` writes header MUST NOT leave parent `uncertain`!
    const jFailSpawnRaw = new FileTransactionalJournal({
      rootDir: path.join(tmpDir, "journal-r3-fail-spawn"),
    });
    const jFailSpawn = {
      isDurable: true as const,
      authorityId: jFailSpawnRaw.authorityId,
      listUnverifiedWritersInDomain: jFailSpawnRaw.listUnverifiedWritersInDomain.bind(jFailSpawnRaw),
      admitStart: jFailSpawnRaw.admitStart.bind(jFailSpawnRaw),
      openRun: jFailSpawnRaw.openRun.bind(jFailSpawnRaw),
      append: jFailSpawnRaw.append.bind(jFailSpawnRaw),
      commitMultiRun: async (ops: Parameters<FileTransactionalJournal["commitMultiRun"]>[0]) => {
        if (ops.some(op => op.create && op.runId === "r3-child-fail-open")) throw new Error("injected-openRun-before-header");
        return jFailSpawnRaw.commitMultiRun(ops);
      },
      claimRun: jFailSpawnRaw.claimRun.bind(jFailSpawnRaw),
      read: jFailSpawnRaw.read.bind(jFailSpawnRaw),
      snapshot: jFailSpawnRaw.snapshot.bind(jFailSpawnRaw),
    };
    let releaseFailParent!: () => void;
    const failParentGate = new Promise<void>((r) => {
      releaseFailParent = r;
    });
    const engFailSpawn = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        stream() {
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            await failParentGate;
            yield { type: "text_delta", frameSeq: 2, text: "parent ok" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          })();
        },
      },
      journal: jFailSpawn,
    });
    const hFailP = await engFailSpawn.open("r3-fail-p", { target: TEST_TARGET, input: "p" }, "in-fp");
    await expect(
      engFailSpawn.spawnSubRun!("r3-fail-p", { runId: "r3-child-fail-open", input: "c" }, "in-fc"),
    ).rejects.toThrow(/injected-openRun-before-header/);
    expect(await jFailSpawnRaw.snapshot("r3-child-fail-open")).toBeUndefined();
    releaseFailParent();
    const failPTerm = await hFailP.waitForTerminal();
    expect(failPTerm.status).toBe("completed");
    expect(failPTerm.unconfirmedEffects).toEqual([]);

    // 21C. Detaching grandchild G from child C MUST NOT mark C itself as detached from parent P!
    const jGrandDir = path.join(tmpDir, "journal-r3-grandchild-detach");
    const jGrand = new FileTransactionalJournal({ rootDir: jGrandDir });
    let releaseGrand!: () => void;
    const grandGate = new Promise<void>((r) => {
      releaseGrand = r;
    });
    const engGrand = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        stream() {
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            await grandGate;
            yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
          })();
        },
      },
      journal: jGrand,
    });
    const hGP = await engGrand.open(
      "r3-gp",
      { target: TEST_TARGET, input: "P", limits: { maxSubRunDepth: 3 } },
      "in-gp",
    );
    const hGC = await engGrand.spawnSubRun!(
      "r3-gp",
      { runId: "r3-gc", input: "C", limits: { maxSubRunDepth: 3 } },
      "in-gc",
    );
    const hGG = await engGrand.spawnSubRun!("r3-gc", { runId: "r3-gg", input: "G" }, "in-gg");

    const detG = await engGrand.detachSubRun!({
      transferId: "tx-detach-G",
      parentRunId: "r3-gc",
      childRunId: "r3-gg",
      controllerId: "ctrl-G",
    });
    expect(detG.detached).toBe(true);

    // Now detach C itself from P -> MUST SUCCEED (`detached: true`), NOT `already_detached`!
    const detC = await engGrand.detachSubRun!({
      transferId: "tx-detach-C",
      parentRunId: "r3-gp",
      childRunId: "r3-gc",
      controllerId: "ctrl-C",
    });
    expect(detC.detached).toBe(true);
    const cSnapAfter = await jGrand.snapshot("r3-gc");
    const promotions = cSnapAfter?.facts.filter((f) => f.type === "subrun_promoted_to_background");
    expect(promotions).toHaveLength(1);
    expect(promotions?.[0]?.preDetachTransferIds).toEqual(
      detG.transferredTokens || detG.transferredCostMicros ? ["tx-detach-G"] : [],
    );

    releaseGrand();
    await Promise.allSettled([hGP.waitForTerminal(), hGC.waitForTerminal(), hGG.waitForTerminal()]);
  }, 20_000);

  // ─── 22. R3 #8 (P1): Concurrent Writes on the SAME ArtifactSpillStreamWriter Strictly Enforce Hard Caps ───

  it("R3 #8: serializes concurrent write() calls on the SAME ArtifactSpillStreamWriter and rejects before exceeding maxArtifactBytes / maxTotalBytes", async () => {
    const spillDir = path.join(tmpDir, "spill-r3-same-stream-race");
    const store = new FileArtifactSpillStore({
      rootDir: spillDir,
      maxTotalBytes: 20,
      maxArtifactBytes: 20,
      retentionTtlMs: 60_000,
    });
    const writer = await store.openSpillStream();
    const chunk14A = Buffer.from("aaaaaaaaaaaaaa", "utf8");
    const chunk14B = Buffer.from("bbbbbbbbbbbbbb", "utf8");

    const [r1, r2] = await Promise.allSettled([writer.write(chunk14A), writer.write(chunk14B)]);
    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(ArtifactLimitExceededError);

    const tmpFiles = await fs.readdir(path.join(spillDir, "tmp")).catch(() => []);
    for (const f of tmpFiles) {
      const st = await fs.stat(path.join(spillDir, "tmp", f));
      expect(st.size).toBeLessThanOrEqual(20);
    }
  });

  // ─── 23. R4 #1 (P0): Overlapping Concrete vs Domain Wildcard Reconstruction Without Self-Deadlock ───

  it("R4 #1: reconstructs overlapping concrete (`notes:file`) and domain wildcard (`domain:notes:*`) intents without self-deadlock while blocking external conflicting work until the last writer stops", async () => {
    const jDir = path.join(tmpDir, "journal-r4-overlap-locks");
    const j = new FileTransactionalJournal({ rootDir: jDir });
    await j.openRun({ runId: "r-ov", inputId: "i1", payloadDigest: "d1", writerEpoch: 1 });
    await j.append("r-ov", 0, 1, [
      {
        kind: "dispatch_intent",
        callKey: "c-specific",
        providerCallId: "p1",
        sourceIndex: 0,
        toolName: "edit_note",
        effectClass: "stateful_local",
        effectIdempotencyKey: "r-ov:c-specific",
        argsDigest: "d1",
        args: {},
        targetResources: ["notes:file"],
        conflictDomain: "notes",
        effectOutcome: "pending",
        writerLiveness: "alive",
      },
      {
        kind: "dispatch_intent",
        callKey: "c-wildcard",
        providerCallId: "p2",
        sourceIndex: 1,
        toolName: "bulk_notes",
        effectClass: "stateful_local",
        effectIdempotencyKey: "r-ov:c-wildcard",
        argsDigest: "d2",
        args: {},
        targetResources: ["domain:notes:*"],
        conflictDomain: "notes",
        effectOutcome: "pending",
        writerLiveness: "alive",
      },
    ]);

    const locks = new ResourceLockCoordinator();
    const liveness = new WriterLivenessTracker();
    const orch = new DurableRecoveryOrchestrator(j, locks, liveness);

    // Must complete IMMEDIATELY without externally releasing the first lock!
    const reconOutcome = await Promise.race([
      orch.ensureDomainLocksReconstructed("notes").then(() => "reconstructed"),
      new Promise<string>((r) => setTimeout(() => r("deadlocked"), 350)),
    ]);
    expect(reconOutcome).toBe("reconstructed");
    expect(locks.activeHoldCount).toBeGreaterThan(0);

    // Unrelated domain (`calendar:item`) MUST acquire immediately!
    const calLease = await Promise.race([
      locks.acquire(["calendar:item"], "write").then((l) => l),
      new Promise<undefined>((r) => setTimeout(() => r(undefined), 200)),
    ]);
    expect(calLease).toBeDefined();
    calLease!.release();

    // Conflicting work in `notes` (`notes:file` & `notes:other`) MUST stay blocked!
    let otherAcquired = false;
    const otherP = locks.acquire(["notes:other"], "write").then((l) => {
      otherAcquired = true;
      return l;
    });
    let fileAcquired = false;
    const fileP = locks.acquire(["notes:file"], "write").then((l) => {
      fileAcquired = true;
      return l;
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(otherAcquired).toBe(false);
    expect(fileAcquired).toBe(false);

    // Stop first writer (`c-specific`) -> `domain:notes:*` still protects BOTH `notes:file` and `notes:other`!
    orch.releaseVerifiedWriterLock("r-ov", "c-specific");
    await new Promise((r) => setTimeout(r, 40));
    expect(otherAcquired).toBe(false);
    expect(fileAcquired).toBe(false);
    expect(locks.activeHoldCount).toBeGreaterThan(0);

    // Stop last writer (`c-wildcard`) -> conflicting work unblocks and hold count drops cleanly to 0 after release!
    orch.releaseVerifiedWriterLock("r-ov", "c-wildcard");
    const [otherLease, fileLease] = await Promise.all([otherP, fileP]);
    expect(otherAcquired).toBe(true);
    expect(fileAcquired).toBe(true);
    otherLease.release();
    fileLease.release();
    expect(locks.activeHoldCount).toBe(0);
  }, 15_000);

  // ─── 24. R4 #4 (P1): Intermediate Subtree Hard Budget Slice (`P(500) -> C(125) -> G1, G2`) After Real SIGKILL ───

  it("R4 #4: enforces intermediate subtree hard slice C(125) across two cold engines resuming grandchildren G1 and G2 after real SIGKILL even while root P(500) has spare quota", async () => {
    const jDir = path.join(tmpDir, "journal-r4-subtree-slice");
    const readyFlag = path.join(tmpDir, "r4-subtree-ready.flag");
    const workerScript = path.join(tmpDir, "r4-subtree-worker.mjs");
    const distEngineUrl = pathToFileURL(path.resolve(__dirname, "../../dist/durable.js")).href;

    await fs.writeFile(
      workerScript,
      [
        'import * as fs from "node:fs/promises";',
        `import { createAgentEngine, FileTransactionalJournal, HierarchicalBudgetLease } from ${JSON.stringify(distEngineUrl)};`,
        `const jDir = ${JSON.stringify(jDir)};`,
        `const readyFlag = ${JSON.stringify(readyFlag)};`,
        "const journal = new FileTransactionalJournal({ rootDir: jDir });",
        "let enteredCount = 0;",
        "const holdPort = {",
        "  canContinue: () => true,",
        "  countInputTokensUpperBound: async () => {",
        "    enteredCount += 1;",
        "    if (enteredCount >= 4) {",
        '      await fs.writeFile(readyFlag, "READY", "utf8");',
        "    }",
        "    await new Promise((r) => setTimeout(r, 60_000));",
        "    return 70;",
        "  },",
        "  stream() {",
        "    return (async function* () {",
        '      yield { type: "turn_start", frameSeq: 1 };',
        '      yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" };',
        "    })();",
        "  },",
        "};",
        "const rootLease = new HierarchicalBudgetLease({ leaseId: 'r4-root-500', maxTotalTokens: 500, hardBudget: true });",
        "const engine = createAgentEngine({ modelPort: holdPort, journal });",
        'const target = { provider: "mock", endpoint: "https://mock.local", authDomain: "default", protocol: "openai-responses", model: "mock-1" };',
        'await engine.open("r4-P", { target, input: "P", maxOutputTokens: 0, limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 }, governance: { budgetLease: rootLease } }, "in-P");',
        'await engine.spawnSubRun("r4-P", { runId: "r4-C", input: "C", budgetSlice: { maxTotalTokens: 125 }, limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 } }, "in-C");',
        'await engine.spawnSubRun("r4-C", { runId: "r4-G1", input: "G1" }, "in-G1");',
        'await engine.spawnSubRun("r4-C", { runId: "r4-G2", input: "G2" }, "in-G2");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8",
    );

    const child = spawn(process.execPath, [workerScript], { stdio: "ignore", windowsHide: true });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        if ((await fs.readFile(readyFlag, "utf8")) === "READY") break;
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(await fs.readFile(readyFlag, "utf8")).toBe("READY");
    if (child.exitCode === null && child.signalCode === null) {
      const exitP = new Promise<void>((r) => child.once("exit", () => r()));
      child.kill("SIGKILL");
      await exitP;
    }

    // Two separate cold engines resume G1 and G2 simultaneously (70 tokens each under C's 125 cap, P's 500 root cap)!
    let counted = 0;
    let releaseBarrier!: () => void;
    const barrierP = new Promise<void>((r) => {
      releaseBarrier = r;
    });
    let sent = 0;
    let spent = 0;
    const mkResumePort = (): ModelPort => ({
      canContinue: () => true,
      countInputTokensUpperBound: async () => {
        counted += 1;
        if (counted === 2) releaseBarrier();
        await barrierP;
        return 70;
      },
      stream() {
        sent += 1;
        return (async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "grandchild ok" } as const;
          spent += 70;
          yield {
            type: "turn_end",
            frameSeq: 3,
            stopReason: "end_turn",
            usage: {
              totalInputTokens: 70,
              uncachedInputTokens: 70,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 0,
              authoritative: true,
            },
          } as const;
        })();
      },
    });

    const engCold1 = createAgentEngine({
      modelPort: mkResumePort(),
      journal: new FileTransactionalJournal({ rootDir: jDir }),
    });
    const engCold2 = createAgentEngine({
      modelPort: mkResumePort(),
      journal: new FileTransactionalJournal({ rootDir: jDir }),
    });

    const [hG1, hG2] = await Promise.all([engCold1.resume("r4-G1"), engCold2.resume("r4-G2")]);
    const [tG1, tG2] = await Promise.all([hG1.waitForTerminal(), hG2.waitForTerminal()]);
    expect([tG1.status, tG2.status].sort()).toEqual(["completed", "limit_exceeded"]);
    expect(sent).toBe(1);
    expect(spent).toBe(70);
  }, 20_000);

  // ─── 25. R4 #5 (P1): `ambiguousAtArrival` Bare jobId Verdict Remains Identical Before & After `compactRun` ───

  it("R4 #5: preserves ambiguousAtArrival attribution across compactRun so job B never claims an ambiguous bare receipt after job A is compacted away", async () => {
    const runScenario = async (compactBeforeWake: boolean): Promise<{ closed: boolean; parked: boolean; pendingCount: number }> => {
      const jDir = path.join(tmpDir, `journal-r4-compact-ambig-${compactBeforeWake ? "yes" : "no"}`);
      const j = new FileTransactionalJournal({ rootDir: jDir });
      const mkJob = (name: string, dom: string): EngineToolSpec => ({
        name,
        schema: { type: "object", properties: {} },
        effectClass: "external",
        conflictDomain: dom,
        resolveResources: () => [`job:${dom}`],
        execute: async () => ({
          kind: "accepted",
          jobId: "1",
          ownerEpoch: 1,
          targetResources: [`job:${dom}`],
          deadlineMs: Date.now() + 60_000,
          finalCommitEpochFenced: true,
        }),
      });
      const tools = [mkJob("job_a", "domA"), mkJob("job_b", "domB")];
      const eng = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "qa1", name: "job_a" };
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "qa1", argsFragment: "{}" };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "qa1" };
            yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "qb1", name: "job_b" };
            yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "qb1", argsFragment: "{}" };
            yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "qb1" };
            yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
          },
          async function* () {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "should never finish on ambiguous" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        ]).port,
        journal: j,
        defaultTools: tools,
        autoResumeParked: false,
      });

      await eng.open("run-ca", { target: TEST_TARGET, input: "ab", tools }, "in-ca");
      for (let i = 0; i < 60; i++) {
        if ((await j.snapshot("run-ca"))?.parked) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const parked1 = (await j.getParkedState("run-ca"))!.pendingExternalJobs;
      const ckA = parked1.find((p) => p.toolName === "job_a")!.callKey;

      // Settle A via keyed result FIRST while B stays parked.
      await eng.submit("run-ca", "cmd-a-real", {
        type: "external_job_result",
        jobId: "1",
        callKey: ckA,
        writerStopped: true,
        outcome: { kind: "completed", content: "A-real", isError: false },
      });
      await eng.resume("run-ca");
      for (let i = 0; i < 40; i++) {
        if (eng.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }

      // Now submit an ambiguous bare receipt for jobId="1" (A & B both historically owned "1"!).
      await eng.submit("run-ca", "cmd-bare-amb", {
        type: "external_job_result",
        jobId: "1",
        writerStopped: true,
        outcome: { kind: "completed", content: "unassigned", isError: false },
      });
      const buf = await j.getBufferedNotifications("run-ca");
      expect(buf["1"]?.payload["ambiguousAtArrival"]).toBe(true);

      if (compactBeforeWake) {
        await j.compactRun("run-ca");
      }

      const engCold = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "unexpected complete" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        ]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        defaultTools: tools,
        autoResumeParked: false,
      });
      await engCold.resume("run-ca");
      for (let i = 0; i < 40; i++) {
        if (engCold.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const snap = (await j.snapshot("run-ca"))!;
      const pState = await j.getParkedState("run-ca");
      return {
        closed: snap.closed,
        parked: snap.parked === true,
        pendingCount: pState?.pendingExternalJobs.length ?? 0,
      };
    };

    const withoutCompact = await runScenario(false);
    const withCompact = await runScenario(true);
    expect(withoutCompact).toEqual({ closed: false, parked: true, pendingCount: 1 });
    expect(withCompact).toEqual({ closed: false, parked: true, pendingCount: 1 });
  }, 15_000);

  // ─── 26. R4 #6 (P1): Cross-Engine First `detachSubRun` Reserves External Budget & Verifies Grant Coverage ───

  it("R4 #6: rejects uncommitted detachSubRun on independent external BudgetLease pre-reserve (hot & cold) while clamping shared-authority cross-engine detachSubRun in a single transaction", async () => {
    const jDir = path.join(tmpDir, "journal-r4-cross-eng-detach");
    const j1 = new FileTransactionalJournal({ rootDir: jDir });
    const j2 = new FileTransactionalJournal({ rootDir: jDir });

    const reserved = new Map<string, number>();
    reserved.set("existing-50", 50);
    let startedStreams = 0;
    let resolveBothStreams!: () => void;
    const bothStreamsStarted = new Promise<void>((r) => {
      resolveBothStreams = r;
    });
    const extLease: BudgetLease = {
      reserve: (req) => {
        const prev = reserved.get(req.attemptId);
        if (prev !== undefined) return { granted: true, reservedTokens: prev };
        const reqTok = req.estimatedInputTokens + req.effectiveMaxOutputTokens;
        reserved.set(req.attemptId, reqTok);
        return { granted: true, reservedTokens: reqTok };
      },
      settle: () => undefined,
      releaseUndelivered: (attemptId) => {
        reserved.delete(attemptId);
      },
      snapshot: () => {
        let sum = 0;
        for (const v of reserved.values()) sum += v;
        return {
          hardBudget: true,
          maxTotalTokens: 1_000,
          consumedTokens: 0,
          reservedPendingTokens: sum,
          consumedCostMicros: 0,
          reservedPendingCostMicros: 0,
        };
      },
    };

    let releaseHold!: () => void;
    const holdP = new Promise<void>((r) => {
      releaseHold = r;
    });
    const holdPort: ModelPort = {
      canContinue: () => true,
      countInputTokensUpperBound: () => 0,
      stream() {
        return (async function* () {
          startedStreams++;
          if (startedStreams >= 2) resolveBothStreams();
          yield { type: "turn_start", frameSeq: 1 } as const;
          await holdP;
          yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
        })();
      },
    };

    const eng1 = createAgentEngine({ modelPort: holdPort, journal: j1 });
    const eng2WithLease = createAgentEngine({
      modelPort: holdPort,
      journal: j2,
      defaultGovernance: { budgetLease: extLease },
    });
    const eng3NoLease = createAgentEngine({
      modelPort: holdPort,
      journal: new FileTransactionalJournal({ rootDir: jDir }),
    });

    const hP = await eng1.open(
      "r4-det-P",
      { target: TEST_TARGET, input: "p", maxOutputTokens: 0, governance: { budgetLease: extLease } },
      "in-dp",
    );
    const hC1 = await eng1.spawnSubRun!("r4-det-P", { runId: "r4-det-C1", input: "c1" }, "in-dc1");
    await bothStreamsStarted;

    // 1. Secondary engines (both without and with independent external BudgetLease) AND primary engine
    //    MUST reject uncommitted detachSubRun pre-reserve with CrossAuthorityMigrationError (zero external debits)!
    for (const [caller, tid] of [
      [eng3NoLease, "tx-r4-no-auth"],
      [eng2WithLease, "tx-r4-with-ext"],
      [eng1, "tx-r4-hot-ext"],
    ] as const) {
      await expect(
        caller.detachSubRun!({
          transferId: tid,
          parentRunId: "r4-det-P",
          childRunId: "r4-det-C1",
          controllerId: "ctrl-ext",
          backgroundLimits: { maxTotalTokens: 80 },
        }),
      ).rejects.toBeInstanceOf(CrossAuthorityMigrationError);
    }
    expect(extLease.snapshot().reservedPendingTokens).toBe(50);

    // 2. Shared-authority HierarchicalBudgetLease (130 cap, 50 pre-reserved) initiated on secondary engine
    //    clamps to remaining 80 in a single atomic transaction and converges idempotently on Engine 1!
    const sharedRoot = new HierarchicalBudgetLease({
      leaseId: "r4-shared-root-130",
      maxTotalTokens: 130,
      hardBudget: true,
    });
    await new SharedBudgetLineageCoordinator(j1).reserveSharedRootBudget({
      rootLeaseId: "r4-shared-root-130",
      runId: "r4-pre-existing",
      attemptId: "att-pre-50",
      reservedTokens: 50,
      reservedCostMicros: 0,
      rootMaxTotalTokens: 130,
      hardBudget: true,
    });
    const hPS = await eng1.open(
      "r4-shared-P",
      { target: TEST_TARGET, input: "ps", maxOutputTokens: 0, governance: { budgetLease: sharedRoot } },
      "in-dps",
    );
    const hCS = await eng1.spawnSubRun!("r4-shared-P", { runId: "r4-shared-C1", input: "cs1" }, "in-dcs1");
    const detOk = await eng3NoLease.detachSubRun!({
      transferId: "tx-r4-ok",
      parentRunId: "r4-shared-P",
      childRunId: "r4-shared-C1",
      controllerId: "ctrl-2",
      backgroundLimits: { maxTotalTokens: 100 },
    });
    expect(detOk.detached).toBe(true);
    expect(detOk.transferredTokens).toBe(80);
    const retryOnEng1 = await eng1.detachSubRun!({
      transferId: "tx-r4-ok",
      parentRunId: "r4-shared-P",
      childRunId: "r4-shared-C1",
      controllerId: "ctrl-2",
      backgroundLimits: { maxTotalTokens: 100 },
    });
    expect(retryOnEng1.detached).toBe(true);
    expect(retryOnEng1.transferredTokens).toBe(80);

    releaseHold();
    await Promise.allSettled([
      hP.waitForTerminal(),
      hC1.waitForTerminal(),
      hPS.waitForTerminal(),
      hCS.waitForTerminal(),
    ]);
  }, 15_000);

  // ─── 27. R4 #8 (P1): Cross-Worker-Thread Live Spill Stream Protection + Concurrent Valid Writes ───

  it("R4 #8: never prunes a live ArtifactSpillStreamWriter owned by a sibling Node worker_thread, preserves ordered concurrent valid writes, and still sweeps dead-PID orphans", async () => {
    const spillDir = path.join(tmpDir, "spill-r4-worker-thread");
    const mainStore = new FileArtifactSpillStore({
      rootDir: spillDir,
      maxTotalBytes: 20,
      maxArtifactBytes: 20,
      retentionTtlMs: 60_000,
    });

    // 1. Concurrent valid writes (`8B + 8B <= 20B`) on the SAME stream succeed in FIFO order!
    const wValid = await mainStore.openSpillStream();
    const b1 = Buffer.from("12345678", "utf8");
    const b2 = Buffer.from("abcdefgh", "utf8");
    await Promise.all([wValid.write(b1), wValid.write(b2)]);
    const expectedCombined = Buffer.concat([b1, b2]);
    const validSha = crypto.createHash("sha256").update(expectedCombined).digest("hex");
    const validRef = await wValid.finish({
      totalBytes: expectedCombined.byteLength,
      sha256: validSha,
      inlineBytes: 4,
    });
    expect(Buffer.from(await mainStore.readPage(validRef.spillId, 0, 16)).toString("utf8")).toBe(
      "12345678abcdefgh",
    );

    // 2. Sibling Node `worker_threads.Worker` opens a stream on a separate spill dir, writes 5 B,
    //    keeps stream open while main thread calls `prune()`, then finishes cleanly (0 ENOENT)!
    const wtDir = path.join(tmpDir, "spill-r4-wt-shared");
    const wtMainStore = new FileArtifactSpillStore({
      rootDir: wtDir,
      maxTotalBytes: 100,
      maxArtifactBytes: 100,
      retentionTtlMs: 60_000,
    });
    const distEngineUrl = pathToFileURL(path.resolve(__dirname, "../../dist/durable.js")).href;
    const workerCode = [
      'import crypto from "node:crypto";',
      'import { parentPort, workerData } from "node:worker_threads";',
      `import { FileArtifactSpillStore } from ${JSON.stringify(distEngineUrl)};`,
      "const store = new FileArtifactSpillStore({ rootDir: workerData.rootDir, maxTotalBytes: 100, maxArtifactBytes: 100, retentionTtlMs: 60_000 });",
      "const writer = await store.openSpillStream();",
      'const payload = Buffer.from("hello", "utf8");',
      "await writer.write(payload);",
      'parentPort.postMessage({ type: "written" });',
      "await new Promise((resolve) => {",
      '  parentPort.once("message", (m) => { if (m === "finish") resolve(); });',
      "});",
      'const sha256 = crypto.createHash("sha256").update(payload).digest("hex");',
      "const ref = await writer.finish({ totalBytes: payload.byteLength, sha256, inlineBytes: 5 });",
      'parentPort.postMessage({ type: "finished", ref });',
    ].join("\n");

    const workerScriptPath = path.join(tmpDir, "r4-spill-worker.mjs");
    await fs.writeFile(workerScriptPath, workerCode, "utf8");
    const worker = new Worker(workerScriptPath, { workerData: { rootDir: wtDir } });
    try {
      await new Promise<void>((resolve, reject) => {
        worker.once("error", reject);
        worker.on("message", (msg: { type?: string }) => {
          if (msg?.type === "written") resolve();
        });
      });

      // Main thread calls `prune()` while worker thread's stream is still open!
      await wtMainStore.prune(Date.now());
      const tmpAfterPrune = await fs.readdir(path.join(wtDir, "tmp"));
      expect(tmpAfterPrune.filter((f) => f.endsWith(".part"))).toHaveLength(1);

      // Signal worker thread to call `finish()` -> MUST SUCCEED with 0 ENOENT!
      const finishedRef = await new Promise<{ readonly spillId: string; readonly totalBytes: number }>(
        (resolve, reject) => {
          worker.once("error", reject);
          worker.on("message", (msg: { type?: string; ref?: { spillId: string; totalBytes: number } }) => {
            if (msg?.type === "finished" && msg.ref) resolve(msg.ref);
          });
          worker.postMessage("finish");
        },
      );
      expect(finishedRef.totalBytes).toBe(5);
      expect(Buffer.from(await wtMainStore.readPage(finishedRef.spillId, 0, 10)).toString("utf8")).toBe(
        "hello",
      );
    } finally {
      await worker.terminate();
    }

    // Dead external PID `.part` file is still swept immediately!
    const deadPart = path.join(wtDir, "tmp", "spill-99999999-1-dead.part");
    await fs.writeFile(deadPart, "dead", "utf8");
    await wtMainStore.prune(Date.now());
    await expect(fs.access(deadPart)).rejects.toThrow();
  }, 15_000);

  // ─── 28. R5 #1 (P0): Queued Normal Writer Never Deadlocks Same-Group Reconstruction ───

  it("R5 #1: allows same-group reconstruction (`domain:notes:*` after `notes:file`) to complete while a normal writer is already queued on `notes:file`, keeping normal writer blocked until all reconstructed writers stop and unrelated resources parallel", async () => {
    const jDir = path.join(tmpDir, "journal-r5-queued-normal-reconstruct");
    const j = new FileTransactionalJournal({ rootDir: jDir });
    await j.openRun({
      runId: "r5-q1",
      inputId: "in-q1",
      payloadDigest: "d-q1",
      writerEpoch: 1,
    });
    await j.append("r5-q1", 0, 1, [
      {
        kind: "dispatch_intent",
        callKey: "ck-file",
        toolName: "write_note",
        effectIdempotencyKey: "ek-file",
        argsDigest: "a-file",
        targetResources: ["notes:file"],
        conflictDomain: "notes_a",
        effectOutcome: "pending",
        writerLiveness: "alive",
      },
    ]);

    const locks = new ResourceLockCoordinator();
    const orch = new DurableRecoveryOrchestrator(j, locks, new WriterLivenessTracker());

    // 1. Reconstruct first concrete intent (`notes:file`)
    await orch.ensureDomainLocksReconstructed("notes_a");

    // 2. Normal writer starts waiting on `notes:file` (queued behind reconstructed `notes:file`)
    let normalAcquired = false;
    const normalWriterP = locks.acquire(["notes:file"], "write").then((lease) => {
      normalAcquired = true;
      return lease;
    });

    // Unrelated resource (`other:file`) MUST STILL run in parallel without blocking!
    const unrelatedLease = await Promise.race([
      locks.acquire(["other:file"], "write"),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("Unrelated resource lock unexpectedly blocked")), 200),
      ),
    ]);
    unrelatedLease.release();

    // 3. Register and reconstruct overlapping wildcard intent (`domain:notes:*`) WHILE normal writer is queued!
    await j.append("r5-q1", 1, 1, [
      {
        kind: "dispatch_intent",
        callKey: "ck-wild",
        toolName: "bulk_notes",
        effectIdempotencyKey: "ek-wild",
        argsDigest: "a-wild",
        targetResources: ["domain:notes:*"],
        conflictDomain: "notes_b",
        effectOutcome: "pending",
        writerLiveness: "alive",
      },
    ]);

    await Promise.race([
      orch.ensureDomainLocksReconstructed("notes_b"),
      new Promise<never>((_, rej) =>
        setTimeout(
          () => rej(new Error("R5 #1 deadlock: queued normal writer blocked second reconstruction")),
          300,
        ),
      ),
    ]);

    // Normal writer MUST stay blocked after releasing ONLY the first reconstructed hold!
    orch.releaseVerifiedWriterLock("r5-q1", "ck-file");
    await new Promise((r) => setTimeout(r, 30));
    expect(normalAcquired).toBe(false);

    // Releasing the second (`domain:notes:*`) unblocks normal writer cleanly!
    orch.releaseVerifiedWriterLock("r5-q1", "ck-wild");
    const normalLease = await Promise.race([
      normalWriterP,
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("Normal writer failed to acquire after all holds released")), 300),
      ),
    ]);
    expect(normalAcquired).toBe(true);
    normalLease.release();
    expect(locks.activeHoldCount).toBe(0);
  }, 15_000);

  // ─── 29. R5 #4 (P1): Detached Child Cold Resume Never Double-Deducts Pre-Detach Usage & Terminal Reports Parked Turn Usage ───

  it("R5 #4: matches hot vs cold post-detach remaining budget (100 - 40 = 60 -> next 40 allowed, next 70 denied) and includes parked-turn authoritative usage in RunTerminal", async () => {
    const runTrajectory = async (mode: "hot" | "cold_ok" | "cold_over") => {
      const jDir = path.join(tmpDir, `journal-r5-detached-usage-${mode}`);
      const j1 = new FileTransactionalJournal({ rootDir: jDir });
      const rootLease = new HierarchicalBudgetLease({
        leaseId: `root-${mode}`,
        hardBudget: true,
        maxTotalTokens: 200,
      });

      const step2Tokens = mode === "cold_over" ? 70 : 40;
      let childModelCalls = 0;
      let releaseParent!: () => void;
      const parentHold = new Promise<void>((r) => {
        releaseParent = r;
      });
      const makeModelPort = (): ModelPort => ({
        canContinue: () => true,
        countInputTokensUpperBound: (req) => {
          if (req.runId === "r5-u-P") return 10;
          return childModelCalls === 0 ? 40 : step2Tokens;
        },
        stream(req) {
          if (req.runId === "r5-u-P") {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              await parentHold;
              yield { type: "text_delta", frameSeq: 2, text: "parent done" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  uncachedInputTokens: 10,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  totalInputTokens: 10,
                  authoritative: true,
                },
              } as const;
            })();
          }
          childModelCalls++;
          const callNo = childModelCalls;
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            if (callNo === 1) {
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "tc-park-1",
                name: "ext_park",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "tc-park-1",
                argsFragment: "{}",
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "tc-park-1",
              } as const;
              yield {
                type: "turn_end",
                frameSeq: 5,
                stopReason: "tool_use",
                usage: {
                  uncachedInputTokens: 40,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  totalInputTokens: 40,
                  authoritative: true,
                },
              } as const;
            } else {
              yield { type: "text_delta", frameSeq: 2, text: "child step 2 done" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  uncachedInputTokens: step2Tokens,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  totalInputTokens: step2Tokens,
                  authoritative: true,
                },
              } as const;
            }
          })();
        },
      });

      const extParkTool: EngineToolSpec = {
        name: "ext_park",
        description: "parks external job",
        schema: { type: "object", properties: {} },
        effectClass: "external",
        conflictDomain: "ext",
        resolveResources: () => ["job:ext4"],
        execute: async () => ({
          kind: "accepted" as const,
          jobId: "r5-job-4",
          ownerEpoch: 1,
          targetResources: ["job:ext4"],
          deadlineMs: Date.now() + 30_000,
          finalCommitEpochFenced: true,
        }),
      };

      const eng1 = createAgentEngine({
        modelPort: makeModelPort(),
        journal: j1,
        defaultTools: [extParkTool],
        autoResumeParked: mode === "hot",
      });
      const hP = await eng1.open(
        "r5-u-P",
        {
          target: TEST_TARGET,
          input: "P",
          maxOutputTokens: 0,
          tools: [extParkTool],
          governance: { budgetLease: rootLease },
        },
        "in-P",
      );
      const hC = await eng1.spawnSubRun!(
        "r5-u-P",
        {
          runId: "r5-u-C",
          input: "C",
          budgetSlice: { maxTotalTokens: 100 },
          tools: [extParkTool],
        },
        "in-C",
      );

      try {
        // Wait until C parks after consuming 40 tokens in Step 1.
        for (let i = 0; i < 80; i++) {
          if ((await j1.snapshot("r5-u-C"))?.parked) break;
          await new Promise((r) => setTimeout(r, 15));
        }
        expect((await j1.snapshot("r5-u-C"))?.parked).toBe(true);
        const parkedState = await j1.getParkedState("r5-u-C");
        const jobCallKey = parkedState!.pendingExternalJobs[0]!.callKey;

        // Detach remaining 60 tokens to background!
        const det = await eng1.detachSubRun!({
          transferId: `tx-r5-4-${mode}`,
          parentRunId: "r5-u-P",
          childRunId: "r5-u-C",
          controllerId: "bg-ctrl",
          backgroundLimits: { maxTotalTokens: 60 },
        });
        expect(det.detached).toBe(true);
        expect(det.transferredTokens).toBe(60);

        releaseParent();
        await hP.waitForTerminal();

        // Original account (200) paid 10 (P) + 40 (C pre-detach) + 60 (detached slice) = 110 -> exactly 90 remains!
        const probeOver = rootLease.reserve({
          runId: "probe",
          attemptId: `probe-over-${mode}`,
          estimatedInputTokens: 91,
          effectiveMaxOutputTokens: 0,
          pricingKnown: true,
        });
        expect(probeOver.granted).toBe(false);

        // Deliver explicit keyed job result!
        const submitTarget =
          mode === "hot"
            ? eng1
            : createAgentEngine({
                modelPort: makeModelPort(),
                journal: new FileTransactionalJournal({ rootDir: jDir }),
                defaultTools: [extParkTool],
                autoResumeParked: false,
              });
        await submitTarget.submit("r5-u-C", `cmd-job-${mode}`, {
          type: "external_job_result",
          jobId: "r5-job-4",
          callKey: jobCallKey,
          outcome: { kind: "completed", content: "ok", isError: false },
          writerStopped: true,
        });

        const term =
          mode === "hot"
            ? await hC.waitForTerminal()
            : await (await submitTarget.resume("r5-u-C")).waitForTerminal();

        const snap = (await j1.snapshot("r5-u-C"))!;
        const assistantUsages = snap.items
          .filter(
            (it): it is Extract<typeof it, { kind: "assistant_turn" }> =>
              it.kind === "assistant_turn",
          )
          .map((it) => it.usage?.totalInputTokens ?? 0);

        return {
          status: term.status,
          assistantUsages,
          reportedInputTokens: term.usage.totalInputTokens,
          rootConsumed: rootLease.snapshot().consumedTokens,
          childModelCalls,
        };
      } finally {
        releaseParent();
      }
    };

    const hot = await runTrajectory("hot");
    expect(hot.status).toBe("completed");
    expect(hot.assistantUsages).toEqual([40, 40]);
    expect(hot.reportedInputTokens).toBe(80);
    expect(hot.childModelCalls).toBe(2);

    const coldOk = await runTrajectory("cold_ok");
    expect(coldOk.status).toBe("completed");
    expect(coldOk.assistantUsages).toEqual([40, 40]);
    expect(coldOk.reportedInputTokens).toBe(80);
    expect(coldOk.childModelCalls).toBe(2);

    const coldOver = await runTrajectory("cold_over");
    expect(coldOver.status).toBe("limit_exceeded");
    expect(coldOver.assistantUsages).toEqual([40]);
    expect(coldOver.reportedInputTokens).toBe(40);
    expect(coldOver.childModelCalls).toBe(1);
  }, 20_000);

  // ─── 30. R5 #5 (P1): Arbitrary JobId Strings (`build::1`, `input:1`) Preserve Ambiguity Across `compactRun` ───

  it("R5 #5: preserves bare jobId ambiguity across compactRun even for jobIds containing delimiters (`build::1`, `input:1`), while still waking B on explicit keyed receipt", async () => {
    for (const reusedJobId of ["build::1", "input:1"]) {
      for (const compactBeforeWake of [false, true]) {
        const safeTag = reusedJobId.replace(/[^a-z0-9]/gi, "_");
        const jDir = path.join(tmpDir, `journal-r5-jobid-${safeTag}-${compactBeforeWake}`);
        const j = new FileTransactionalJournal({ rootDir: jDir });
        let stepNo = 0;
        const modelPort: ModelPort = {
          canContinue: () => true,
          stream() {
            stepNo++;
            const cur = stepNo;
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              if (cur === 1 || cur === 2) {
                const callId = cur === 1 ? "tc-A" : "tc-B";
                yield {
                  type: "tool_call_start",
                  frameSeq: 2,
                  sourceIndex: 0,
                  providerCallId: callId,
                  name: "ext_job",
                } as const;
                yield {
                  type: "tool_call_delta",
                  frameSeq: 3,
                  sourceIndex: 0,
                  providerCallId: callId,
                  argsFragment: "{}",
                } as const;
                yield {
                  type: "tool_call_end",
                  frameSeq: 4,
                  sourceIndex: 0,
                  providerCallId: callId,
                } as const;
                yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
              } else {
                yield { type: "text_delta", frameSeq: 2, text: "done-B" } as const;
                yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
              }
            })();
          },
        };
        const extJobTool: EngineToolSpec = {
          name: "ext_job",
          description: "returns reused delimiter jobId",
          schema: { type: "object", properties: {} },
          effectClass: "external",
          conflictDomain: "ext",
          resolveResources: () => ["job:ext5"],
          execute: async (_args, ctx) => ({
            kind: "accepted" as const,
            jobId: reusedJobId,
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["job:ext5"],
            deadlineMs: Date.now() + 60_000,
            finalCommitEpochFenced: true,
          }),
        };

        const eng1 = createAgentEngine({
          modelPort,
          journal: j,
          defaultTools: [extJobTool],
          autoResumeParked: false,
        });
        await eng1.open("run-delim", { target: TEST_TARGET, input: "go", tools: [extJobTool] }, "in-delim");
        for (let i = 0; i < 60; i++) {
          if ((await j.snapshot("run-delim"))?.parked) break;
          await new Promise((r) => setTimeout(r, 15));
        }
        const parkA = (await j.getParkedState("run-delim"))!;
        const callKeyA = parkA.pendingExternalJobs[0]!.callKey;

        // Settle A in Turn 1 via explicit keyed receipt -> advances to Turn 2 where B parks with same jobId!
        await eng1.submit("run-delim", "cmd-settle-A", {
          type: "external_job_result",
          jobId: reusedJobId,
          callKey: callKeyA,
          outcome: { kind: "completed", content: "A-ok", isError: false },
          writerStopped: true,
        });
        await eng1.resume("run-delim");
        for (let i = 0; i < 60; i++) {
          const p = await j.getParkedState("run-delim");
          if (p && p.pendingExternalJobs.some((x) => x.callKey !== callKeyA)) break;
          await new Promise((r) => setTimeout(r, 15));
        }
        const parkB = (await j.getParkedState("run-delim"))!;
        const callKeyB = parkB.pendingExternalJobs[0]!.callKey;
        expect(callKeyB).not.toBe(callKeyA);

        // Submit unassigned (bare) receipt with NO `callKey` -> MUST be marked `ambiguousAtArrival: true`!
        await eng1.submit("run-delim", "cmd-bare-ambig", {
          type: "external_job_result",
          jobId: reusedJobId,
          outcome: { kind: "completed", content: "unassigned-wrong", isError: false },
          writerStopped: true,
        });
        const buf = await j.getBufferedNotifications("run-delim");
        expect(buf[reusedJobId]?.payload["ambiguousAtArrival"]).toBe(true);

        if (compactBeforeWake) {
          await j.compactRun("run-delim");
        }

        // Cold resume MUST keep B parked and refuse the unassigned receipt!
        const engCold = createAgentEngine({
          modelPort,
          journal: new FileTransactionalJournal({ rootDir: jDir }),
          defaultTools: [extJobTool],
          autoResumeParked: false,
        });
        await engCold.resume("run-delim");
        for (let i = 0; i < 40; i++) {
          if (engCold.getActiveDriverCount!() === 0) break;
          await new Promise((r) => setTimeout(r, 15));
        }
        const snapAfterBare = (await j.snapshot("run-delim"))!;
        expect(snapAfterBare.closed).toBe(false);
        expect(snapAfterBare.parked).toBe(true);

        // Now deliver EXPLICIT keyed receipt for B -> B wakes & seals completed!
        await engCold.submit("run-delim", "cmd-settle-B", {
          type: "external_job_result",
          jobId: reusedJobId,
          callKey: callKeyB,
          outcome: { kind: "completed", content: "B-ok", isError: false },
          writerStopped: true,
        });
        const hDone = await engCold.resume("run-delim");
        const term = await hDone.waitForTerminal();
        expect(term.status).toBe("completed");
        expect(term.finalOutputText).toBe("done-B");
      }
    }
  }, 20_000);

  // ─── 31. R5 #6 (P0): Cross-Engine Detach Syncs Hot Drivers (0 VersionConflictError) & Subtracts In-Flight Child Spend ───

  it("R5 #6: calculates exact unused child slice (100 - 40 = 60) on secondary engine and lets original Engine 1 parent/child handles finish cleanly without VersionConflictError", async () => {
    const jDir = path.join(tmpDir, "journal-r5-cross-eng-sync");
    const j1 = new FileTransactionalJournal({ rootDir: jDir });
    const j2 = new FileTransactionalJournal({ rootDir: jDir });

    const sharedRoot = new HierarchicalBudgetLease({
      leaseId: "r5-sync-root",
      maxTotalTokens: 1_000,
      hardBudget: true,
    });

    let startedCount = 0;
    let resolveBothStarted!: () => void;
    const bothStarted = new Promise<void>((r) => {
      resolveBothStarted = r;
    });
    let releaseStreams!: () => void;
    const holdStreams = new Promise<void>((r) => {
      releaseStreams = r;
    });

    const holdPort: ModelPort = {
      canContinue: () => true,
      countInputTokensUpperBound: (req) => (req.runId === "r5-sync-C" ? 40 : 10),
      stream(req) {
        return (async function* () {
          startedCount++;
          if (startedCount >= 2) resolveBothStarted();
          yield { type: "turn_start", frameSeq: 1 } as const;
          await holdStreams;
          yield { type: "text_delta", frameSeq: 2, text: `done:${req.runId}` } as const;
          yield {
            type: "turn_end",
            frameSeq: 3,
            stopReason: "end_turn",
            usage: {
              uncachedInputTokens: req.runId === "r5-sync-C" ? 40 : 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 0,
              totalInputTokens: req.runId === "r5-sync-C" ? 40 : 10,
              authoritative: true,
            },
          } as const;
        })();
      },
    };

    const eng1 = createAgentEngine({ modelPort: holdPort, journal: j1 });
    const eng2 = createAgentEngine({
      modelPort: holdPort,
      journal: j2,
    });

    const hP = await eng1.open(
      "r5-sync-P",
      { target: TEST_TARGET, input: "P", maxOutputTokens: 0, governance: { budgetLease: sharedRoot } },
      "in-sp",
    );
    const hC = await eng1.spawnSubRun!(
      "r5-sync-P",
      { runId: "r5-sync-C", input: "C", budgetSlice: { maxTotalTokens: 100 } },
      "in-sc",
    );
    await bothStarted;

    // Wait briefly to ensure C's 40-token `budget_intent` is committed on disk.
    for (let i = 0; i < 40; i++) {
      const cSnapNow = await j1.snapshot("r5-sync-C");
      if (Object.keys(cSnapNow?.budgetIntents ?? {}).length > 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    // Secondary engine requests up to 100 -> MUST subtract C's 40 in-flight tokens and transfer EXACTLY 60!
    const det = await eng2.detachSubRun!({
      transferId: "tx-r5-sync-60",
      parentRunId: "r5-sync-P",
      childRunId: "r5-sync-C",
      controllerId: "ctrl-bg",
      backgroundLimits: { maxTotalTokens: 100 },
    });
    expect(det.detached).toBe(true);
    expect(det.transferredTokens).toBe(60);

    // Release BOTH original Engine 1 model streams -> BOTH original handles MUST finish `completed` (0 VersionConflictError)!
    releaseStreams();
    const [termP, termC] = await Promise.all([hP.waitForTerminal(), hC.waitForTerminal()]);
    expect(termP.status).toBe("completed");
    expect(termC.status).toBe("completed");
    expect((await j1.snapshot("r5-sync-P"))?.closed).toBe(true);
    expect((await j1.snapshot("r5-sync-C"))?.closed).toBe(true);
    expect((await j1.snapshot("r5-sync-P"))?.terminal?.status).toBe("completed");
    expect((await j1.snapshot("r5-sync-C"))?.terminal?.status).toBe("completed");

    // Idempotent same-transferId retry on Engine 1 returns 60 with single deduction (1000 - 50 settled - 60 detached = 890 remaining)!
    const retryDet = await eng1.detachSubRun!({
      transferId: "tx-r5-sync-60",
      parentRunId: "r5-sync-P",
      childRunId: "r5-sync-C",
      controllerId: "ctrl-bg",
      backgroundLimits: { maxTotalTokens: 100 },
    });
    expect(retryDet.detached).toBe(true);
    expect(retryDet.transferredTokens).toBe(60);
    const headroomAfter = await new SharedBudgetLineageCoordinator(j1).inspectSharedBudgetHeadroom({
      rootLeaseId: "r5-sync-root",
      parentRunId: "r5-sync-P",
    });
    expect(headroomAfter.remainingTokens).toBe(890);
  }, 15_000);

  // ─── 32. R5 #8 (P1): Live Worker Thread Blocking Synchronously > staleLockAgeMs Keeps `.part` Alive Under `retentionTtlMs: 0` ───

  it("R5 #8: protects live worker_thread `.part` file even during a 1.3s synchronous pause exceeding staleLockAgeMs with retentionTtlMs=0, while still sweeping dead workers", async () => {
    const wtDir = path.join(tmpDir, "spill-r5-blocked-wt");
    const mainStore = new FileArtifactSpillStore({
      rootDir: wtDir,
      maxTotalBytes: 100,
      maxArtifactBytes: 100,
      retentionTtlMs: 0,
      staleLockAgeMs: 1_000,
    });

    const distEngineUrl = pathToFileURL(path.resolve(__dirname, "../../dist/durable.js")).href;
    const sab = new SharedArrayBuffer(4);
    const workerCode = [
      'import crypto from "node:crypto";',
      'import { parentPort, workerData } from "node:worker_threads";',
      `import { FileArtifactSpillStore } from ${JSON.stringify(distEngineUrl)};`,
      "const store = new FileArtifactSpillStore({ rootDir: workerData.rootDir, maxTotalBytes: 100, maxArtifactBytes: 100, retentionTtlMs: 0, staleLockAgeMs: 1000 });",
      "const writer = await store.openSpillStream();",
      'const payload = Buffer.from("live", "utf8");',
      "await writer.write(payload);",
      'parentPort.postMessage({ type: "paused" });',
      // Synchronously block worker event loop for 1.3s (> staleLockAgeMs: 1000ms) so NO timer heartbeat can fire!
      "Atomics.wait(new Int32Array(workerData.sab), 0, 0, 1300);",
      'const sha256 = crypto.createHash("sha256").update(payload).digest("hex");',
      "const ref = await writer.finish({ totalBytes: payload.byteLength, sha256, inlineBytes: 4 });",
      'parentPort.postMessage({ type: "finished", ref });',
    ].join("\n");

    const scriptPath = path.join(tmpDir, "r5-blocked-spill-worker.mjs");
    await fs.writeFile(scriptPath, workerCode, "utf8");
    const worker = new Worker(scriptPath, { workerData: { rootDir: wtDir, sab } });
    try {
      await new Promise<void>((resolve, reject) => {
        worker.once("error", reject);
        worker.on("message", (msg: { type?: string }) => {
          if (msg?.type === "paused") resolve();
        });
      });

      // Wait 1.15s on real clock (> staleLockAgeMs=1000ms) while worker is STILL synchronously blocked, then prune()!
      await new Promise((r) => setTimeout(r, 1_150));
      await mainStore.prune(Date.now());
      const partsAfterPrune = (await fs.readdir(path.join(wtDir, "tmp"))).filter((f) =>
        f.endsWith(".part"),
      );
      expect(partsAfterPrune).toHaveLength(1);

      // Worker exits its synchronous wait and calls `finish()` -> MUST publish 4B cleanly (0 ENOENT)!
      const finishedRef = await new Promise<{ readonly spillId: string; readonly totalBytes: number }>(
        (resolve, reject) => {
          worker.once("error", reject);
          worker.on("message", (msg: { type?: string; ref?: { spillId: string; totalBytes: number } }) => {
            if (msg?.type === "finished" && msg.ref) resolve(msg.ref);
          });
        },
      );
      expect(finishedRef.totalBytes).toBe(4);
      expect(Buffer.from(await mainStore.readPage(finishedRef.spillId, 0, 10)).toString("utf8")).toBe(
        "live",
      );
    } finally {
      await worker.terminate();
    }

    // Verify a `.part` tagged with a genuinely dead sibling worker threadId (e.g. threadId 999999) IS swept by prune()!
    const deadThreadPart = path.join(wtDir, "tmp", `spill-${process.pid}-999999-dead.part`);
    await fs.writeFile(deadThreadPart, "gone", "utf8");
    await mainStore.prune(Date.now());
    await expect(fs.access(deadThreadPart)).rejects.toThrow();
  }, 15_000);

  // ─── 33. R6 #4 (P1): Pre-Detach In-Flight Attempt Settles Actual Usage Onto Original Parent/Root & Refunds Difference ───

  it("R6 #4: settles pre-detach in-flight child attempt actual usage (10) onto original root lease and refunds unused 30 reservation headroom while preserving conservative retention on missing turn_end", async () => {
    const jDir = path.join(tmpDir, "journal-r6-predetach-refund");
    const j = new FileTransactionalJournal({ rootDir: jDir });
    const rootLease = new HierarchicalBudgetLease({
      leaseId: "r6-root-120",
      maxTotalTokens: 120,
      hardBudget: true,
    });

    let started = 0;
    let resolveBoth!: () => void;
    const bothStarted = new Promise<void>((r) => {
      resolveBoth = r;
    });
    let releaseStreams!: () => void;
    const holdStreams = new Promise<void>((r) => {
      releaseStreams = r;
    });

    const port: ModelPort = {
      canContinue: () => true,
      countInputTokensUpperBound: () => 40,
      stream(req) {
        return (async function* () {
          started += 1;
          if (started >= 2) resolveBoth();
          yield { type: "turn_start", frameSeq: 1 } as const;
          await holdStreams;
          yield { type: "text_delta", frameSeq: 2, text: `done:${req.runId}` } as const;
          yield {
            type: "turn_end",
            frameSeq: 3,
            stopReason: "end_turn",
            usage: {
              uncachedInputTokens: 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 0,
              totalInputTokens: 10,
              authoritative: true,
            },
          } as const;
        })();
      },
    };

    const eng = createAgentEngine({ modelPort: port, journal: j });
    const hP = await eng.open(
      "r6-b4-P",
      {
        target: TEST_TARGET,
        input: "parent",
        maxOutputTokens: 0,
        governance: { budgetLease: rootLease },
      },
      "in-b4-p",
    );
    const hC = await eng.spawnSubRun!(
      "r6-b4-P",
      { runId: "r6-b4-C", input: "child", budgetSlice: { maxTotalTokens: 100 } },
      "in-b4-c",
    );
    await bothStarted;

    // Parent (40) + Child (40) in flight -> remaining root headroom is 40 -> detach transfers 40!
    const det = await eng.detachSubRun!({
      transferId: "tx-r6-b4",
      parentRunId: "r6-b4-P",
      childRunId: "r6-b4-C",
      controllerId: "ctrl-b4",
      backgroundLimits: { maxTotalTokens: 100 },
    });
    expect(det.detached).toBe(true);
    expect(det.transferredTokens).toBe(40);

    // Release both streams -> both settle authoritative usage = 10 on original root!
    releaseStreams();
    const [tP, tC] = await Promise.all([hP.waitForTerminal(), hC.waitForTerminal()]);
    expect(tP.status).toBe("completed");
    expect(tC.status).toBe("completed");
    expect(tP.usage.totalInputTokens + tP.usage.outputTokens).toBe(10);
    expect(tC.usage.totalInputTokens + tC.usage.outputTokens).toBe(10);

    // Root lease MUST report 20 consumed (10 + 10), 0 pending, and allow reserving the exact 60 headroom (120 - 10 - 10 - 40)!
    const snap = rootLease.snapshot();
    expect(snap.consumedTokens).toBe(20);
    expect(snap.reservedPendingTokens).toBe(0);
    const ok60 = rootLease.reserve({
      runId: "r6-b4-P",
      attemptId: "check-60",
      estimatedInputTokens: 60,
      effectiveMaxOutputTokens: 0,
      pricingKnown: false,
    });
    expect(ok60.granted).toBe(true);
    rootLease.releaseUndelivered("check-60");

    const deny61 = rootLease.reserve({
      runId: "r6-b4-P",
      attemptId: "check-61",
      estimatedInputTokens: 61,
      effectiveMaxOutputTokens: 0,
      pricingKnown: false,
    });
    expect(deny61.granted).toBe(false);

    // Missing `turn_end` conservative control: pre-detach attempt settled without authoritative usage retains 40 upper bound!
    const rootCons = new HierarchicalBudgetLease({ maxTotalTokens: 120, hardBudget: true });
    const childCons = rootCons.deriveChildLease({ childRunId: "cons-C", maxTotalTokens: 100 });
    expect(
      rootCons.reserve({
        runId: "cons-P",
        attemptId: "p-1",
        estimatedInputTokens: 40,
        effectiveMaxOutputTokens: 0,
        pricingKnown: false,
      }).granted,
    ).toBe(true);
    expect(
      childCons.reserve({
        runId: "cons-C",
        attemptId: "c-1",
        estimatedInputTokens: 40,
        effectiveMaxOutputTokens: 0,
        pricingKnown: false,
      }).granted,
    ).toBe(true);
    const consTransfer = rootCons.transferUnusedSliceOnce({
      transferId: "tx-cons",
      childRunId: "cons-C",
      childLease: childCons,
      requestedMaxTotalTokens: 100,
    });
    expect(consTransfer.transferredTokens).toBe(40);
    // Parent settles 10, child misses turn_end -> conservative upper bound 40 retained on root!
    rootCons.settle({
      runId: "cons-P",
      attemptId: "p-1",
      usage: {
        uncachedInputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        totalInputTokens: 10,
        authoritative: true,
      },
      terminalUsageMissing: false,
    });
    childCons.settle({
      runId: "cons-C",
      attemptId: "c-1",
      terminalUsageMissing: true,
    });
    // Remaining = 120 - 10 (parent) - 40 (child conservative) - 40 (transferred) = 30 (NOT 60!).
    expect(
      rootCons.reserve({
        runId: "cons-P",
        attemptId: "cons-check-31",
        estimatedInputTokens: 31,
        effectiveMaxOutputTokens: 0,
        pricingKnown: false,
      }).granted,
    ).toBe(false);
    expect(
      rootCons.reserve({
        runId: "cons-P",
        attemptId: "cons-check-30",
        estimatedInputTokens: 30,
        effectiveMaxOutputTokens: 0,
        pricingKnown: false,
      }).granted,
    ).toBe(true);
  }, 15_000);

  // ─── 34. R6 #5 (P1): Typed Notification Namespaces Isolate Same-ID Approval/ExternalJob ("42") & Reclaim Consumed Queued Input ───

  it("R6 #5: isolates approval requestId '42' from external jobId '42' and reclaims delivered parked append_input from bufferedNotifications", async () => {
    // Part A: Simultaneous parked approval "42" + external job "42"; deliver ONLY external job "42"!
    const jDirA = path.join(tmpDir, "journal-r6-id-collision-42");
    const jA = new FileTransactionalJournal({ rootDir: jDirA });
    let apprToolRuns = 0;
    const apprTool: EngineToolSpec = {
      name: "needs_approval_42",
      schema: { type: "object", properties: {} },
      effectClass: "stateful_local",
      conflictDomain: "dom_appr",
      resolveResources: () => ["res:appr-42"],
      execute: async () => {
        apprToolRuns += 1;
        return "approved-42-ok";
      },
    };
    const extJobTool: EngineToolSpec = {
      name: "ext_job_42",
      schema: { type: "object", properties: {} },
      effectClass: "external",
      conflictDomain: "dom_job",
      resolveResources: () => ["res:job-42"],
      execute: async (_args, ctx) => ({
        kind: "accepted" as const,
        jobId: "42",
        ownerEpoch: ctx.writerEpoch,
        targetResources: ["res:job-42"] as const,
        deadlineMs: Date.now() + 60_000,
      }),
    };
    const gate42: PolicyGate = {
      authorize: (ctx) => {
        if (ctx.toolName === "needs_approval_42") {
          return {
            decision: "require_approval",
            policyRev: "p1",
            ticket: {
              requestId: "42",
              toolName: ctx.toolName,
              targetResources: ctx.targetResources,
              effectClass: ctx.effectClass,
              argsDigest: ctx.argsDigest,
              deadlineMs: Date.now() + 60_000,
              requiresCrossRestartDurability: true,
            },
          };
        }
        return { decision: "allow", policyRev: "p1" };
      },
      reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
    };

    const eng1 = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "a42", name: "needs_approval_42" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "a42", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "a42" };
          yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "j42", name: "ext_job_42" };
          yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "j42", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "j42" };
          yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
        },
      ]).port,
      journal: jA,
      defaultTools: [apprTool, extJobTool],
      defaultGovernance: { policyGate: gate42 },
      autoResumeParked: false,
    });

    await eng1.open(
      "run-42-both",
      {
        target: TEST_TARGET,
        input: "park both 42s",
        tools: [apprTool, extJobTool],
        governance: { policyGate: gate42 },
      },
      "in-42",
    );
    for (let i = 0; i < 60; i++) {
      if ((await jA.snapshot("run-42-both"))?.parked && eng1.getActiveDriverCount!() === 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const parkedInitial = await jA.getParkedState("run-42-both");
    expect(parkedInitial?.pendingApprovals).toHaveLength(1);
    expect(parkedInitial?.pendingExternalJobs).toHaveLength(1);

    // Deliver ONLY external job "42" success receipt — NO approval decision!
    await eng1.submit("run-42-both", "cmd-job-42", {
      type: "external_job_result",
      jobId: "42",
      outcome: { kind: "completed", content: "job-42-done", isError: false },
      writerStopped: true,
    });

    const engCold = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "both-42-completed" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
      journal: new FileTransactionalJournal({ rootDir: jDirA }),
      defaultTools: [apprTool, extJobTool],
      defaultGovernance: { policyGate: gate42 },
      autoResumeParked: false,
    });

    await engCold.resume("run-42-both");
    for (let i = 0; i < 60; i++) {
      if (engCold.getActiveDriverCount!() === 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    // Job "42" MUST be settled `ok`, approval "42" MUST STILL be parked (NOT denied!), and job receipt consumed!
    const parkedMid = await jA.getParkedState("run-42-both");
    expect(parkedMid).not.toBeNull();
    expect(parkedMid?.pendingExternalJobs).toHaveLength(0);
    expect(parkedMid?.pendingApprovals).toHaveLength(1);
    expect(parkedMid?.pendingApprovals[0]?.ticket.requestId).toBe("42");
    expect(
      parkedMid?.completedSettlements.some((s) => s.toolName === "ext_job_42" && s.status === "ok"),
    ).toBe(true);
    expect((await jA.getCommandReceipt("run-42-both", "cmd-job-42"))?.receipt.status).toBe("consumed");
    expect(Object.keys(await jA.getBufferedNotifications("run-42-both"))).toHaveLength(0);

    // Now deliver approval "42" -> run wakes, executes approved tool, and completes cleanly!
    await engCold.submit("run-42-both", "cmd-appr-42", {
      type: "approval_decision",
      requestId: "42",
      approved: true,
    });
    const hDone = await engCold.resume("run-42-both");
    const termA = await hDone.waitForTerminal();
    expect(termA.status).toBe("completed");
    expect(apprToolRuns).toBe(1);
    expect(termA.settlements.find((s) => s.toolName === "ext_job_42")?.status).toBe("ok");
    expect(termA.settlements.find((s) => s.toolName === "needs_approval_42")?.status).toBe("ok");
    expect((await jA.getCommandReceipt("run-42-both", "cmd-appr-42"))?.receipt.status).toBe("consumed");
    expect(Object.keys(await jA.getBufferedNotifications("run-42-both"))).toHaveLength(0);

    // Part B: Parked `append_input("note")` delivered on cold resume MUST be reclaimed from `bufferedNotifications`!
    const jDirB = path.join(tmpDir, "journal-r6-input-reclaim");
    const jB = new FileTransactionalJournal({ rootDir: jDirB });
    const parkToolB: EngineToolSpec = {
      name: "ext_park_b",
      schema: { type: "object", properties: {} },
      effectClass: "external",
      conflictDomain: "dom_b",
      resolveResources: () => ["res:b"],
      execute: async (_args, ctx) => ({
        kind: "accepted" as const,
        jobId: "jb-1",
        ownerEpoch: ctx.writerEpoch,
        targetResources: ["res:b"] as const,
        deadlineMs: Date.now() + 60_000,
      }),
    };
    const engB1 = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "pb1", name: "ext_park_b" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "pb1", argsFragment: "{}" };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "pb1" };
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
        },
      ]).port,
      journal: jB,
      defaultTools: [parkToolB],
      autoResumeParked: false,
    });
    await engB1.open("run-note", { target: TEST_TARGET, input: "start", tools: [parkToolB] }, "in-note-0");
    for (let i = 0; i < 60; i++) {
      if ((await jB.snapshot("run-note"))?.parked && engB1.getActiveDriverCount!() === 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    await engB1.submit("run-note", "note", {
      type: "append_input",
      parts: [{ type: "text", text: "delivered-note-body" }],
    });
    await engB1.submit("run-note", "cmd-jb-1", {
      type: "external_job_result",
      jobId: "jb-1",
      outcome: { kind: "completed", content: "jb-ok", isError: false },
      writerStopped: true,
    });

    const deliveredNotes: string[] = [];
    const engB2 = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* (req) {
          for (const m of req.messages) {
            if (m.role === "user") {
              for (const b of m.blocks) {
                if (b.type === "text" && b.text.includes("delivered-note-body")) {
                  deliveredNotes.push(b.text);
                }
              }
            }
          }
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "step-after-job" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
        async function* (req) {
          for (const m of req.messages) {
            if (m.role === "user") {
              for (const b of m.blocks) {
                if (b.type === "text" && b.text.includes("delivered-note-body")) {
                  deliveredNotes.push(b.text);
                }
              }
            }
          }
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "note-seen" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
      journal: new FileTransactionalJournal({ rootDir: jDirB }),
      defaultTools: [parkToolB],
    });
    const termB = await (await engB2.resume("run-note")).waitForTerminal();
    expect(termB.status).toBe("completed");
    expect(deliveredNotes.length).toBeGreaterThanOrEqual(1);
    expect((await jB.getCommandReceipt("run-note", "note"))?.receipt.status).toBe("consumed");
    // Closed journal MUST have ZERO lingering queued-input payloads (`__queued_input__:note` or `input:note`)!
    expect(Object.keys(await jB.getBufferedNotifications("run-note"))).toHaveLength(0);
    await jB.compactRun("run-note");
    expect(Object.keys(await jB.getBufferedNotifications("run-note"))).toHaveLength(0);
  }, 20_000);

  // ─── 35. R6 #6 (P0): Cross-Engine Cancel/Input Terminal Re-Evaluation, Monotonic Settlement Seq, Built-In Budget Clamping & Live Background Deadline ───

  it("R6 #6: re-evaluates terminal on cross-engine cancel/input, keeps settlement seq monotonic & aligned, clamps built-in durable budget on secondary engine, and aborts in-flight stream on hot & cross-engine background deadline", async () => {
    // 35.1A: Cross-engine `cancel` lands while Engine 1's natural `run_terminal` append is paused -> MUST seal `cancelled / cancelAccepted:true`!
    const jDirCancel = path.join(tmpDir, "journal-r6-6-1-cancel");
    const jCancelReal = new FileTransactionalJournal({ rootDir: jDirCancel });
    let hitTermPause!: () => void;
    const termPauseHit = new Promise<void>((r) => {
      hitTermPause = r;
    });
    let releaseTermPause!: () => void;
    const termPauseGate = new Promise<void>((r) => {
      releaseTermPause = r;
    });
    let pausedCancelOnce = false;
    const jCancelWrapped: JournalPort = new Proxy(jCancelReal, {
      get(target, prop, receiver) {
        if (prop === "append") {
          return async (
            runId: string,
            expectedVersion: number,
            writerEpoch: number,
            entries: readonly JournalRecord["entry"][],
          ) => {
            if (
              !pausedCancelOnce &&
              entries.some((e) => e.kind === "fact" && e.event.type === "run_terminal")
            ) {
              pausedCancelOnce = true;
              hitTermPause();
              await termPauseGate;
            }
            return target.append(runId, expectedVersion, writerEpoch, entries);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const eng1Cancel = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "almost done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
      journal: jCancelWrapped,
    });
    const eng2Cancel = createAgentEngine({
      modelPort: makeScriptedModelPort([]).port,
      journal: new FileTransactionalJournal({ rootDir: jDirCancel }),
    });
    const hCancel = await eng1Cancel.open("run-61-cancel", { target: TEST_TARGET, input: "go" }, "in-c1");
    await termPauseHit;
    const cancelRec = await eng2Cancel.submit("run-61-cancel", "cmd-ext-cancel", {
      type: "cancel",
      reason: "external-cancel-wins",
    });
    expect(cancelRec.status).toBe("consumed");
    releaseTermPause();
    const termCancel = await hCancel.waitForTerminal();
    expect(termCancel.status).toBe("cancelled");
    expect(termCancel.cancelAccepted).toBe(true);
    const snapCancel = (await jCancelReal.snapshot("run-61-cancel"))!;
    expect(snapCancel.terminal?.status).toBe("cancelled");
    expect(snapCancel.terminal?.cancelAccepted).toBe(true);
    const cancelFactIdx = snapCancel.facts.findIndex((f) => f.type === "cancel_accepted");
    const termFactIdx = snapCancel.facts.findIndex((f) => f.type === "run_terminal");
    expect(cancelFactIdx).toBeGreaterThanOrEqual(0);
    expect(termFactIdx).toBeGreaterThan(cancelFactIdx);

    // 35.1B: Cross-engine `append_input` lands while Engine 1's natural `run_terminal` append is paused -> MUST continue Step 2 and consume input!
    const jDirIn = path.join(tmpDir, "journal-r6-6-1-input");
    const jInReal = new FileTransactionalJournal({ rootDir: jDirIn });
    let hitInPause!: () => void;
    const inPauseHit = new Promise<void>((r) => {
      hitInPause = r;
    });
    let releaseInPause!: () => void;
    const inPauseGate = new Promise<void>((r) => {
      releaseInPause = r;
    });
    let pausedInOnce = false;
    const jInWrapped: JournalPort = new Proxy(jInReal, {
      get(target, prop, receiver) {
        if (prop === "append") {
          return async (
            runId: string,
            expectedVersion: number,
            writerEpoch: number,
            entries: readonly JournalRecord["entry"][],
          ) => {
            if (
              !pausedInOnce &&
              entries.some((e) => e.kind === "fact" && e.event.type === "run_terminal")
            ) {
              pausedInOnce = true;
              hitInPause();
              await inPauseGate;
            }
            return target.append(runId, expectedVersion, writerEpoch, entries);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    let modelCalls61b = 0;
    const eng1In = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          modelCalls61b += 1;
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "turn-1" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
        async function* () {
          modelCalls61b += 1;
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "turn-2-with-ext-input" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
      journal: jInWrapped,
    });
    const eng2In = createAgentEngine({
      modelPort: makeScriptedModelPort([]).port,
      journal: new FileTransactionalJournal({ rootDir: jDirIn }),
    });
    const hIn = await eng1In.open("run-61-input", { target: TEST_TARGET, input: "first" }, "in-i1");
    await inPauseHit;
    const extInRec = await eng2In.submit("run-61-input", "cmd-ext-followup", {
      type: "append_input",
      parts: [{ type: "text", text: "second-from-eng2" }],
    });
    expect(extInRec.status).toBe("accepted_in_run");
    releaseInPause();
    const termIn = await hIn.waitForTerminal();
    expect(termIn.status).toBe("completed");
    expect(termIn.finalOutputText).toBe("turn-2-with-ext-input");
    expect(modelCalls61b).toBe(2);
    expect(termIn.unconsumedInputs).toHaveLength(0);
    const recheckRec = await eng2In.submit("run-61-input", "cmd-ext-followup", {
      type: "append_input",
      parts: [{ type: "text", text: "second-from-eng2" }],
    });
    expect(recheckRec.status).toBe("consumed");
    expect(Object.keys(await jInReal.getBufferedNotifications("run-61-input"))).toHaveLength(0);

    // Completion precedes concurrent submissions. The canonical and terminal
    // records share the later rebased cursor and exactly the original result.
    const jDirSeq = path.join(tmpDir, "journal-r6-6-2-seq");
    const jSeqReal = new FileTransactionalJournal({ rootDir: jDirSeq });
    let hitToolCommitPause!: () => void;
    const toolCommitPauseHit = new Promise<void>((r) => {
      hitToolCommitPause = r;
    });
    let releaseToolCommitPause!: () => void;
    const toolCommitPauseGate = new Promise<void>((r) => {
      releaseToolCommitPause = r;
    });
    let pausedToolCommitOnce = false;
    const jSeqWrapped: JournalPort = new Proxy(jSeqReal, {
      get(target, prop, receiver) {
        if (prop === "append") {
          return async (
            runId: string,
            expectedVersion: number,
            writerEpoch: number,
            entries: readonly JournalRecord["entry"][],
          ) => {
            if (
              !pausedToolCommitOnce &&
              runId === "run-62-P" &&
              entries.some((e) => e.kind === "canonical" && e.item.kind === "tool_settlement")
            ) {
              pausedToolCommitOnce = true;
              hitToolCommitPause();
              await toolCommitPauseGate;
            }
            return target.append(runId, expectedVersion, writerEpoch, entries);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const readTool: EngineToolSpec = {
      name: "pure_probe",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      conflictDomain: "ro",
      execute: async () => "probe-ok",
    };
    let releaseChildSeq!: () => void;
    const childSeqGate = new Promise<void>((r) => {
      releaseChildSeq = r;
    });
    let pStepCount = 0;
    const eng1Seq = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        stream(req) {
          if (req.runId === "run-62-C") {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              await childSeqGate;
              yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
            })();
          }
          pStepCount += 1;
          const stepNo = pStepCount;
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            if (stepNo === 1) {
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "pr1", name: "pure_probe" } as const;
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "pr1", argsFragment: "{}" } as const;
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "pr1" } as const;
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
            } else {
              yield { type: "text_delta", frameSeq: 2, text: `p-step-${stepNo}` } as const;
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
            }
          })();
        },
      },
      journal: jSeqWrapped,
    });
    const eng2Seq = createAgentEngine({
      modelPort: makeScriptedModelPort([]).port,
      journal: new FileTransactionalJournal({ rootDir: jDirSeq }),
    });
    const hSeqP = await eng1Seq.open(
      "run-62-P",
      { target: TEST_TARGET, input: "run probe", tools: [readTool] },
      "in-s62-p",
    );
    const hSeqC = await eng1Seq.spawnSubRun!(
      "run-62-P",
      { runId: "run-62-C", input: "child" },
      "in-s62-c",
    );
    await toolCommitPauseHit;
    await eng2Seq.detachSubRun!({
      transferId: "tx-seq-62",
      parentRunId: "run-62-P",
      childRunId: "run-62-C",
      controllerId: "ctrl-62",
    });
    await eng2Seq.submit("run-62-P", "cmd-62-in1", {
      type: "append_input",
      parts: [{ type: "text", text: "interleaved-1" }],
    });
    await eng2Seq.submit("run-62-P", "cmd-62-in2", {
      type: "append_input",
      parts: [{ type: "text", text: "interleaved-2" }],
    });
    releaseToolCommitPause();
    releaseChildSeq();
    const [termSeqP, termSeqC] = await Promise.all([hSeqP.waitForTerminal(), hSeqC.waitForTerminal()]);
    expect(termSeqP.status).toBe("completed");
    expect(termSeqC.status).toBe("completed");

    const seqRecords = await jSeqReal.read("run-62-P", 0);
    let prevSeq = 0;
    for (const r of seqRecords) {
      const s =
        r.entry.kind === "canonical"
          ? r.entry.item.seq
          : r.entry.kind === "fact"
            ? r.entry.event.seq
            : undefined;
      if (s !== undefined) {
        expect(s).toBeGreaterThan(prevSeq);
        prevSeq = s;
      }
    }
    const snapSeqP = (await jSeqReal.snapshot("run-62-P"))!;
    const canonicalSettlement = snapSeqP.items.find(
      (i): i is ToolSettlementItem => i.kind === "tool_settlement",
    )!;
    const settledFact = snapSeqP.facts.find(
      (f): f is Extract<FactEvent, { type: "tool_settled" }> => f.type === "tool_settled",
    )!;
    expect(snapSeqP.facts.filter(event => event.type === "tool_settled")).toHaveLength(1);
    expect(settledFact.seq).toBe(settledFact.settlement.seq);
    expect(settledFact.seq).toBeLessThan(canonicalSettlement.seq);
    expect({ ...settledFact.settlement, seq: canonicalSettlement.seq }).toEqual(canonicalSettlement);
    expect(termSeqP.settlements).toEqual([canonicalSettlement]);
    await jSeqReal.compactRun("run-62-P");
    const reopened = await new FileTransactionalJournal({ rootDir: jDirSeq }).snapshot("run-62-P");
    expect(reopened!.facts.filter(event => event.type === "tool_settled")).toEqual([settledFact]);
    expect(reopened!.terminal?.settlements).toEqual([canonicalSettlement]);
    expect(termSeqP.settlements[0]?.seq).toBe(canonicalSettlement.seq);

    // 35.3: Secondary engine with default config clamps built-in durable budget headroom (120 - 40 - 40 = 40, NOT 100)!
    const jDirClamp = path.join(tmpDir, "journal-r6-6-3-clamp");
    const jClamp1 = new FileTransactionalJournal({ rootDir: jDirClamp });
    const jClamp2 = new FileTransactionalJournal({ rootDir: jDirClamp });
    const rootClamp = new HierarchicalBudgetLease({
      leaseId: "r6-clamp-120",
      maxTotalTokens: 120,
      hardBudget: true,
    });
    let clampStarted = 0;
    let resolveClampBoth!: () => void;
    const clampBothStarted = new Promise<void>((r) => {
      resolveClampBoth = r;
    });
    let releaseClamp!: () => void;
    const clampHold = new Promise<void>((r) => {
      releaseClamp = r;
    });
    const clampPort: ModelPort = {
      canContinue: () => true,
      countInputTokensUpperBound: () => 40,
      stream() {
        return (async function* () {
          clampStarted += 1;
          if (clampStarted >= 2) resolveClampBoth();
          yield { type: "turn_start", frameSeq: 1 } as const;
          await clampHold;
          yield { type: "text_delta", frameSeq: 2, text: "ok" } as const;
          yield {
            type: "turn_end",
            frameSeq: 3,
            stopReason: "end_turn",
            usage: {
              uncachedInputTokens: 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 0,
              totalInputTokens: 10,
              authoritative: true,
            },
          } as const;
        })();
      },
    };
    const engClamp1 = createAgentEngine({ modelPort: clampPort, journal: jClamp1 });
    const engClamp2 = createAgentEngine({ modelPort: makeScriptedModelPort([]).port, journal: jClamp2 });
    const hClampP = await engClamp1.open(
      "r6-cl-P",
      {
        target: TEST_TARGET,
        input: "P",
        maxOutputTokens: 0,
        governance: { budgetLease: rootClamp },
      },
      "in-cl-p",
    );
    const hClampC = await engClamp1.spawnSubRun!(
      "r6-cl-P",
      { runId: "r6-cl-C", input: "C", budgetSlice: { maxTotalTokens: 100 } },
      "in-cl-c",
    );
    await clampBothStarted;
    for (let i = 0; i < 40; i++) {
      const pS = await jClamp1.snapshot("r6-cl-P");
      const cS = await jClamp1.snapshot("r6-cl-C");
      if (
        Object.keys(pS?.budgetIntents ?? {}).length > 0 &&
        Object.keys(cS?.budgetIntents ?? {}).length > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    const detClamp = await engClamp2.detachSubRun!({
      transferId: "tx-r6-clamp",
      parentRunId: "r6-cl-P",
      childRunId: "r6-cl-C",
      controllerId: "ctrl-cl",
      backgroundLimits: { maxTotalTokens: 100 },
    });
    expect(detClamp.detached).toBe(true);
    expect(detClamp.transferredTokens).toBe(40);
    releaseClamp();
    const [tClampP, tClampC] = await Promise.all([hClampP.waitForTerminal(), hClampC.waitForTerminal()]);
    expect(tClampP.status).toBe("completed");
    expect(tClampC.status).toBe("completed");

    // 35.4: BOTH hot and cross-engine `backgroundLimits.deadlineMs: 50` interrupt an in-flight 3s model stream promptly!
    for (const mode of ["hot", "cross_engine"] as const) {
      const jDirDl = path.join(tmpDir, `journal-r6-6-4-dl-${mode}`);
      const jDl1 = new FileTransactionalJournal({ rootDir: jDirDl });
      const jDl2 = new FileTransactionalJournal({ rootDir: jDirDl });
      let childStreamEntered!: () => void;
      const childInFlight = new Promise<void>((r) => {
        childStreamEntered = r;
      });
      let releaseParentDl!: () => void;
      const parentDlHold = new Promise<void>((r) => {
        releaseParentDl = r;
      });
      let childAbortedAtMs = 0;

      const dlPort: ModelPort = {
        canContinue: () => true,
        stream(req) {
          const abortSignal = req.abortSignal;
          if (req.runId === "r6-dl-P") {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              await parentDlHold;
              yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
            })();
          }
          return (async function* () {
            childStreamEntered();
            yield { type: "turn_start", frameSeq: 1 } as const;
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 3_000);
              abortSignal.addEventListener(
                "abort",
                () => {
                  childAbortedAtMs = Date.now();
                  clearTimeout(t);
                  resolve();
                },
                { once: true },
              );
            });
            if (abortSignal.aborted) {
              throw new DOMException("Aborted by background deadline", "AbortError");
            }
            yield { type: "text_delta", frameSeq: 2, text: "too-late" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          })();
        },
      };

      const engDl1 = createAgentEngine({ modelPort: dlPort, journal: jDl1 });
      const engDl2 = createAgentEngine({ modelPort: makeScriptedModelPort([]).port, journal: jDl2 });
      const hDlP = await engDl1.open("r6-dl-P", { target: TEST_TARGET, input: "P" }, "in-dl-p");
      const hDlC = await engDl1.spawnSubRun!(
        "r6-dl-P",
        { runId: "r6-dl-C", input: "C" },
        "in-dl-c",
      );
      await childInFlight;

      const detCaller = mode === "hot" ? engDl1 : engDl2;
      const detDl = await detCaller.detachSubRun!({
        transferId: `tx-dl-${mode}`,
        parentRunId: "r6-dl-P",
        childRunId: "r6-dl-C",
        controllerId: "ctrl-dl",
        backgroundLimits: { deadlineMs: 50 },
      });
      const tAfterDetach = Date.now();
      expect(detDl.detached).toBe(true);

      const childTerm = await Promise.race([
        hDlC.waitForTerminal(),
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error(`Child (${mode}) did not seal within 1500ms`)), 1_500),
        ),
      ]);
      expect(childAbortedAtMs).toBeGreaterThan(0);
      expect(childAbortedAtMs - tAfterDetach).toBeLessThan(200);
      expect(childTerm.status).toBe("limit_exceeded");
      expect(childTerm.error?.code).toBe("deadline_exceeded");

      releaseParentDl();
      expect((await hDlP.waitForTerminal()).status).toBe("completed");
    }
  }, 20_000);

  // ─── 36. R6 #8 (P1): Sibling Worker Thread `prune()` Protects Live Worker Stream & Sweeps Terminated Worker Stream ───

  it("R6 #8: protects live Worker 1 spill stream when sibling Worker 2 calls prune(retentionTtlMs=0) and sweeps dead Worker 3 stream", async () => {
    const wtDir = path.join(tmpDir, "spill-r6-sibling-worker-prune");
    const distEngineUrl = pathToFileURL(path.resolve(__dirname, "../../dist/durable.js")).href;

    const writerScriptPath = path.join(tmpDir, "r6-spill-writer-worker.mjs");
    await fs.writeFile(
      writerScriptPath,
      [
        'import crypto from "node:crypto";',
        'import { parentPort, workerData } from "node:worker_threads";',
        `import { FileArtifactSpillStore } from ${JSON.stringify(distEngineUrl)};`,
        "const store = new FileArtifactSpillStore({ rootDir: workerData.rootDir, maxTotalBytes: 100, maxArtifactBytes: 100, retentionTtlMs: 0, staleLockAgeMs: 1000 });",
        "const writer = await store.openSpillStream();",
        "const payload = Buffer.from(workerData.payload, 'utf8');",
        "await writer.write(payload);",
        'parentPort.postMessage({ type: "ready" });',
        'await new Promise((resolve) => { parentPort.on("message", (m) => { if (m === "finish") resolve(); }); });',
        'const sha256 = crypto.createHash("sha256").update(payload).digest("hex");',
        "const ref = await writer.finish({ totalBytes: payload.byteLength, sha256, inlineBytes: payload.byteLength });",
        'parentPort.postMessage({ type: "finished", ref });',
      ].join("\n"),
      "utf8",
    );

    const prunerScriptPath = path.join(tmpDir, "r6-spill-pruner-worker.mjs");
    await fs.writeFile(
      prunerScriptPath,
      [
        'import { parentPort, workerData } from "node:worker_threads";',
        `import { FileArtifactSpillStore } from ${JSON.stringify(distEngineUrl)};`,
        "const store = new FileArtifactSpillStore({ rootDir: workerData.rootDir, maxTotalBytes: 100, maxArtifactBytes: 100, retentionTtlMs: 0, staleLockAgeMs: 1000 });",
        'parentPort.on("message", async (msg) => {',
        '  if (msg === "prune") {',
        "    await store.prune(Date.now());",
        '    parentPort.postMessage({ type: "pruned" });',
        "  }",
        "});",
      ].join("\n"),
      "utf8",
    );

    const w1 = new Worker(writerScriptPath, { workerData: { rootDir: wtDir, payload: "live" } });
    const w2Pruner = new Worker(prunerScriptPath, { workerData: { rootDir: wtDir } });
    const w3Dead = new Worker(writerScriptPath, { workerData: { rootDir: wtDir, payload: "dead" } });

    const waitMsg = <T = Record<string, unknown>>(w: Worker, type: string): Promise<T> =>
      new Promise((resolve, reject) => {
        const onErr = (e: Error) => reject(e);
        const onMsg = (m: Record<string, unknown>) => {
          if (m?.type === type) {
            w.off("error", onErr);
            w.off("message", onMsg);
            resolve(m as T);
          }
        };
        w.on("error", onErr);
        w.on("message", onMsg);
      });

    try {
      await Promise.all([waitMsg(w1, "ready"), waitMsg(w3Dead, "ready")]);
      const partsBefore = (await fs.readdir(path.join(wtDir, "tmp"))).filter((f) =>
        f.endsWith(".part"),
      );
      expect(partsBefore).toHaveLength(2);

      // Kill Worker 3 while Worker 1 remains alive with a normal event loop!
      await w3Dead.terminate();

      // Sibling Worker 2 runs `prune()` -> MUST sweep dead Worker 3's `.part` AND protect live Worker 1's `.part`!
      const prunedP = waitMsg(w2Pruner, "pruned");
      w2Pruner.postMessage("prune");
      await prunedP;

      const partsAfter = (await fs.readdir(path.join(wtDir, "tmp"))).filter((f) =>
        f.endsWith(".part"),
      );
      expect(partsAfter).toHaveLength(1);

      // Live Worker 1 finishes cleanly and publishes exact 4B `"live"` (0 ENOENT)!
      const finishedP = waitMsg<{ readonly ref: { readonly spillId: string; readonly totalBytes: number } }>(
        w1,
        "finished",
      );
      w1.postMessage("finish");
      const { ref } = await finishedP;
      expect(ref.totalBytes).toBe(4);
      const verifyStore = new FileArtifactSpillStore({ rootDir: wtDir });
      expect(Buffer.from(await verifyStore.readPage(ref.spillId, 0, 10)).toString("utf8")).toBe(
        "live",
      );
    } finally {
      await Promise.allSettled([w1.terminate(), w2Pruner.terminate(), w3Dead.terminate()]);
    }
  }, 15_000);

  // ─── 37. R7 #4 (P1): Successive 3-Generation Detaches (`Root 500 -> C 100 -> G 60`, Then `Root -> C`) Transfer Strictly 40 on Both Hot & Cold Engines ───

  it("R7 #4: subtracts child transferredOut (60) during successive detaches so hot and cold engines both transfer strictly 40 (never 100)", async () => {
    for (const mode of ["hot", "secondary"] as const) {
      const jDir = path.join(tmpDir, `journal-r7-succ-detach-${mode}`);
      const j1 = new FileTransactionalJournal({ rootDir: jDir });
      const j2 = new FileTransactionalJournal({ rootDir: jDir });
      const rootLease = new HierarchicalBudgetLease({
        leaseId: `r7-root-500-${mode}`,
        maxTotalTokens: 500,
        hardBudget: true,
      });

      let releaseAll!: () => void;
      const holdAll = new Promise<void>((r) => {
        releaseAll = r;
      });
      const zeroUsagePort: ModelPort = {
        canContinue: () => true,
        countInputTokensUpperBound: () => 0,
        stream() {
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            await holdAll;
            yield {
              type: "turn_end",
              frameSeq: 2,
              stopReason: "end_turn",
              usage: {
                uncachedInputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 0,
                totalInputTokens: 0,
                authoritative: true,
              },
            } as const;
          })();
        },
      };

      const eng1 = createAgentEngine({ modelPort: zeroUsagePort, journal: j1 });
      const eng2 = createAgentEngine({ modelPort: zeroUsagePort, journal: j2 });
      const hR = await eng1.open(
        "r7-R",
        { target: TEST_TARGET, input: "R", maxOutputTokens: 0, governance: { budgetLease: rootLease } },
        "in-r7-r",
      );
      const hC = await eng1.spawnSubRun!(
        "r7-R",
        { runId: "r7-C", input: "C", budgetSlice: { maxTotalTokens: 100 } },
        "in-r7-c",
      );
      const hG = await eng1.spawnSubRun!(
        "r7-C",
        { runId: "r7-G", input: "G", budgetSlice: { maxTotalTokens: 100 } },
        "in-r7-g",
      );

      // First detach: C -> G transfers 60!
      const detG = await eng1.detachSubRun!({
        transferId: `tx-g-${mode}`,
        parentRunId: "r7-C",
        childRunId: "r7-G",
        controllerId: "ctrl-g",
        backgroundLimits: { maxTotalTokens: 60 },
      });
      expect(detG.detached).toBe(true);
      expect(detG.transferredTokens).toBe(60);

      // Second detach: Root -> C requesting up to 100 MUST transfer strictly 40 (100 - 60) on BOTH hot & secondary engines!
      const caller = mode === "hot" ? eng1 : eng2;
      const detC = await caller.detachSubRun!({
        transferId: `tx-c-${mode}`,
        parentRunId: "r7-R",
        childRunId: "r7-C",
        controllerId: "ctrl-c",
        backgroundLimits: { maxTotalTokens: 100 },
      });
      expect(detC.detached).toBe(true);
      expect(detC.transferredTokens).toBe(40);

      releaseAll();
      const [tR, tC, tG] = await Promise.all([
        hR.waitForTerminal(),
        hC.waitForTerminal(),
        hG.waitForTerminal(),
      ]);
      expect(tR.status).toBe("completed");
      expect(tC.status).toBe("completed");
      expect(tG.status).toBe("completed");
    }
  }, 15_000);

  // ─── 38. R7 #5 (P1): Reversible Bijective Keyed Encoding & Bare Prefix Isolation ───

  it("R7 #5: prevents keyed tuple collisions (batch / part::42 vs batch::part / 42) and isolates bare jobIds containing typed prefixes (extjob:bare:42 vs 42)", async () => {
    // Part A: Keyed collision test ("batch" + "part::42" vs "batch::part" + "42")
    const jDirA = path.join(tmpDir, "journal-r7-keyed-collision");
    const jA = new FileTransactionalJournal({ rootDir: jDirA });
    const extToolA: EngineToolSpec = {
      name: "ext_tuple",
      schema: { type: "object", properties: { jid: { type: "string" } }, required: ["jid"] },
      effectClass: "external",
      conflictDomain: "dom_tuple",
      resolveResources: (args) => [`res:tuple:${String(args["jid"])}`],
      execute: async (args, ctx) => ({
        kind: "accepted" as const,
        jobId: String(args["jid"]),
        ownerEpoch: ctx.writerEpoch,
        targetResources: [`res:tuple:${String(args["jid"])}`] as const,
        deadlineMs: Date.now() + 60_000,
      }),
    };
    const engA1 = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "batch", name: "ext_tuple" };
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "batch", argsFragment: JSON.stringify({ jid: "part::42" }) };
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "batch" };
          yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "batch::part", name: "ext_tuple" };
          yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "batch::part", argsFragment: JSON.stringify({ jid: "42" }) };
          yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "batch::part" };
          yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
        },
      ]).port,
      journal: jA,
      defaultTools: [extToolA],
      autoResumeParked: false,
    });
    await engA1.open("run-tuple", { target: TEST_TARGET, input: "go", tools: [extToolA] }, "in-t1");
    for (let i = 0; i < 60; i++) {
      if ((await jA.snapshot("run-tuple"))?.parked && engA1.getActiveDriverCount!() === 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const parkedTuple = (await jA.getParkedState("run-tuple"))!;
    expect(parkedTuple.pendingExternalJobs).toHaveLength(2);
    const jobA = parkedTuple.pendingExternalJobs.find((j) => j.jobId === "part::42")!;
    const jobB = parkedTuple.pendingExternalJobs.find((j) => j.jobId === "42")!;
    expect(jobA.providerCallId).toBe("batch");
    expect(jobB.providerCallId).toBe("batch::part");

    await engA1.submit("run-tuple", "cmd-tuple-A", {
      type: "external_job_result",
      callKey: jobA.callKey,
      jobId: jobA.jobId,
      outcome: { kind: "completed", content: "RESULT-A", isError: false },
      writerStopped: true,
    });
    await engA1.submit("run-tuple", "cmd-tuple-B", {
      type: "external_job_result",
      callKey: jobB.callKey,
      jobId: jobB.jobId,
      outcome: { kind: "completed", content: "RESULT-B", isError: false },
      writerStopped: true,
    });
    // BOTH notifications MUST coexist on disk without overwriting each other!
    expect(Object.keys(await jA.getBufferedNotifications("run-tuple"))).toHaveLength(2);

    const engA2 = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 };
          yield { type: "text_delta", frameSeq: 2, text: "tuple-done" };
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
        },
      ]).port,
      journal: new FileTransactionalJournal({ rootDir: jDirA }),
      defaultTools: [extToolA],
    });
    const termTuple = await (await engA2.resume("run-tuple")).waitForTerminal();
    expect(termTuple.status).toBe("completed");
    const sA = termTuple.settlements.find((s) => s.callKey === jobA.callKey)!;
    const sB = termTuple.settlements.find((s) => s.callKey === jobB.callKey)!;
    expect(sA.content[0]?.type === "text" ? sA.content[0].text : "").toBe("RESULT-A");
    expect(sB.content[0]?.type === "text" ? sB.content[0].text : "").toBe("RESULT-B");
    expect((await jA.getCommandReceipt("run-tuple", "cmd-tuple-A"))?.receipt.status).toBe("consumed");
    expect((await jA.getCommandReceipt("run-tuple", "cmd-tuple-B"))?.receipt.status).toBe("consumed");

    // Part B: Bare jobId literally named `"extjob:bare:42"` AND `'v2:extjob:bare:"42"'` vs `"42"`
    for (const trickyJobId of ["extjob:bare:42", 'v2:extjob:bare:"42"'] as const) {
      const jDirB = path.join(tmpDir, `journal-r7-bare-prefix-${trickyJobId.length}`);
      const jB = new FileTransactionalJournal({ rootDir: jDirB });
      const extToolB: EngineToolSpec = {
        name: "ext_bare",
        schema: { type: "object", properties: { jid: { type: "string" } }, required: ["jid"] },
        effectClass: "external",
        conflictDomain: "dom_bare",
        resolveResources: (args) => [`res:bare:${String(args["jid"])}`],
        execute: async (args, ctx) => ({
          kind: "accepted" as const,
          jobId: String(args["jid"]),
          ownerEpoch: ctx.writerEpoch,
          targetResources: [`res:bare:${String(args["jid"])}`] as const,
          deadlineMs: Date.now() + 60_000,
        }),
      };
      const engB1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "pa", name: "ext_bare" };
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "pa", argsFragment: JSON.stringify({ jid: trickyJobId }) };
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "pa" };
            yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "pb", name: "ext_bare" };
            yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "pb", argsFragment: JSON.stringify({ jid: "42" }) };
            yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "pb" };
            yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" };
          },
        ]).port,
        journal: jB,
        defaultTools: [extToolB],
        autoResumeParked: false,
      });
      await engB1.open("run-bare", { target: TEST_TARGET, input: "go", tools: [extToolB] }, "in-b1");
      for (let i = 0; i < 60; i++) {
        if ((await jB.snapshot("run-bare"))?.parked && engB1.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      // Submit ONLY B's bare result ("42")!
      await engB1.submit("run-bare", "cmd-only-B", {
        type: "external_job_result",
        jobId: "42",
        outcome: { kind: "completed", content: "ONLY-B-BODY", isError: false },
        writerStopped: true,
      });
      const engB2 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "bare-done" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        ]).port,
        journal: new FileTransactionalJournal({ rootDir: jDirB }),
        defaultTools: [extToolB],
        autoResumeParked: false,
      });
      await engB2.resume("run-bare");
      for (let i = 0; i < 60; i++) {
        if (engB2.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      // ONLY B ("42") MUST be settled; A (`trickyJobId`) MUST STILL be parked!
      const parkedAfterB = (await jB.getParkedState("run-bare"))!;
      expect(parkedAfterB.pendingExternalJobs).toHaveLength(1);
      expect(parkedAfterB.pendingExternalJobs[0]?.jobId).toBe(trickyJobId);
      const settledB = parkedAfterB.completedSettlements.find((s) => s.providerCallId === "pb")!;
      expect(settledB.status).toBe("ok");
      expect(settledB.content[0]?.type === "text" ? settledB.content[0].text : "").toBe("ONLY-B-BODY");
      expect(parkedAfterB.completedSettlements.find((s) => s.providerCallId === "pa")).toBeUndefined();

      // Now submit A's bare result -> run finishes cleanly!
      await engB2.submit("run-bare", "cmd-only-A", {
        type: "external_job_result",
        jobId: trickyJobId,
        outcome: { kind: "completed", content: "ONLY-A-BODY", isError: false },
        writerStopped: true,
      });
      const termB = await (await engB2.resume("run-bare")).waitForTerminal();
      expect(termB.status).toBe("completed");
      const finalA = termB.settlements.find((s) => s.providerCallId === "pa")!;
      expect(finalA.content[0]?.type === "text" ? finalA.content[0].text : "").toBe("ONLY-A-BODY");
    }
  }, 20_000);

  // ─── 39. R7 #6 (P0): Concurrent Cross-Engine Submit, CompactRun Terminal Re-Eval, Cross-Engine Native Steer, Atomic Multi-Run Headroom Guard & Re-Query Lease Preservation ───

  it("R7 #6: enforces concurrent cross-engine submit idempotency/seq, compacted cancel/input terminal re-eval, cross-engine native steerInFlight, atomic multi-run budget guard, and idempotent detach re-query lease preservation", async () => {
    // 39.1: Concurrent submit races (same ID+same body, same ID+different body, different IDs seq alignment)
    for (const subMode of ["same_same", "same_diff", "diff_ids"] as const) {
      const jDir = path.join(tmpDir, `journal-r7-6a-${subMode}`);
      const jReal = new FileTransactionalJournal({ rootDir: jDir });
      let hitInputAppend!: () => void;
      const inputAppendHit = new Promise<void>((r) => {
        hitInputAppend = r;
      });
      let releaseInputAppend!: () => void;
      const inputAppendGate = new Promise<void>((r) => {
        releaseInputAppend = r;
      });
      let pausedOnce = false;
      const jWrapped: JournalPort = new Proxy(jReal, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              runId: string,
              expectedVersion: number,
              writerEpoch: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              if (
                !pausedOnce &&
                entries.some((e) => e.kind === "fact" && e.event.type === "input_accepted")
              ) {
                pausedOnce = true;
                hitInputAppend();
                await inputAppendGate;
              }
              return target.append(runId, expectedVersion, writerEpoch, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      let releaseStream1!: () => void;
      const stream1Gate = new Promise<void>((r) => {
        releaseStream1 = r;
      });
      let stream1Entered!: () => void;
      const stream1Started = new Promise<void>((r) => {
        stream1Entered = r;
      });
      let modelCalls = 0;
      const seenUserTexts: string[] = [];
      const racePort: ModelPort = {
        canContinue: () => true,
        stream(req) {
          modelCalls += 1;
          const callNo = modelCalls;
          for (const m of req.messages) {
            if (m.role === "user") {
              for (const b of m.blocks) {
                if (b.type === "text") seenUserTexts.push(b.text);
              }
            }
          }
          return (async function* () {
            if (callNo === 1) {
              stream1Entered();
              yield { type: "turn_start", frameSeq: 1 } as const;
              await stream1Gate;
              yield { type: "text_delta", frameSeq: 2, text: "turn-1" } as const;
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
            } else {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: `turn-${callNo}` } as const;
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
            }
          })();
        },
      };
      const eng1 = createAgentEngine({ modelPort: racePort, journal: jWrapped });
      const eng2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
      });
      const h = await eng1.open("run-6a", { target: TEST_TARGET, input: "init" }, "in-6a-0");
      await stream1Started;

      const eng1CmdId = subMode === "diff_ids" ? "cmd-eng1" : "cmd-shared";
      const eng1Text = subMode === "same_diff" ? "body-from-eng1" : "shared-body";
      const eng2CmdId = subMode === "diff_ids" ? "cmd-eng2" : "cmd-shared";
      const eng2Text = subMode === "same_diff" ? "body-from-eng2" : "shared-body";

      const p1 = eng1.submit("run-6a", eng1CmdId, {
        type: "append_input",
        parts: [{ type: "text", text: eng1Text }],
      });
      await inputAppendHit;
      const r2 = await eng2.submit("run-6a", eng2CmdId, {
        type: "append_input",
        parts: [{ type: "text", text: eng2Text }],
      });
      releaseInputAppend();

      if (subMode === "same_diff") {
        await expect(p1).rejects.toBeInstanceOf(IdempotencyConflictError);
        releaseStream1();
        const term = await h.waitForTerminal();
        expect(term.status).toBe("completed");
        expect(modelCalls).toBe(2);
        expect(seenUserTexts).toContain("body-from-eng2");
        expect(seenUserTexts).not.toContain("body-from-eng1");
      } else if (subMode === "same_same") {
        const r1 = await p1;
        expect(r1.acceptedSeq).toBe(r2.acceptedSeq);
        releaseStream1();
        const term = await h.waitForTerminal();
        expect(term.status).toBe("completed");
        expect(modelCalls).toBe(2);
        const snap = (await jReal.snapshot("run-6a"))!;
        expect(snap.facts.filter((f) => f.type === "input_accepted" && f.commandId === "cmd-shared")).toHaveLength(1);
        expect(snap.items.filter((i) => i.kind === "user_input" && i.commandId === "cmd-shared")).toHaveLength(1);
      } else {
        const r1 = await p1;
        expect(r2.acceptedSeq).toBe(3);
        expect(r1.acceptedSeq).toBe(4);
        releaseStream1();
        const term = await h.waitForTerminal();
        expect(term.status).toBe("completed");
        const snap = (await jReal.snapshot("run-6a"))!;
        const f2 = snap.facts.find((f) => f.type === "input_accepted" && f.commandId === "cmd-eng2")!;
        const f1 = snap.facts.find((f) => f.type === "input_accepted" && f.commandId === "cmd-eng1")!;
        expect(f2.seq).toBe(3);
        expect(f1.seq).toBe(4);
        const u2 = snap.items.find((i) => i.kind === "user_input" && i.commandId === "cmd-eng2")!;
        const u1 = snap.items.find((i) => i.kind === "user_input" && i.commandId === "cmd-eng1")!;
        expect(u2.kind === "user_input" ? u2.acceptedSeq : 0).toBe(3);
        expect(u1.kind === "user_input" ? u1.acceptedSeq : 0).toBe(4);
      }
    }

    // 39.2: `compactRun` between Engine 2 `cancel` / `append_input` and Engine 1 natural `run_terminal`!
    for (const ctrlMode of ["cancel", "append_input"] as const) {
      const jDir = path.join(tmpDir, `journal-r7-6b-${ctrlMode}`);
      const jReal = new FileTransactionalJournal({ rootDir: jDir });
      let hitTerm!: () => void;
      const termHit = new Promise<void>((r) => {
        hitTerm = r;
      });
      let releaseTerm!: () => void;
      const termGate = new Promise<void>((r) => {
        releaseTerm = r;
      });
      let pausedTerm = false;
      const jWrapped: JournalPort = new Proxy(jReal, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              runId: string,
              expectedVersion: number,
              writerEpoch: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              if (
                !pausedTerm &&
                entries.some((e) => e.kind === "fact" && e.event.type === "run_terminal")
              ) {
                pausedTerm = true;
                hitTerm();
                await termGate;
              }
              return target.append(runId, expectedVersion, writerEpoch, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      let calls = 0;
      const eng1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            calls += 1;
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "step-1" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
          async function* () {
            calls += 1;
            yield { type: "turn_start", frameSeq: 1 };
            yield { type: "text_delta", frameSeq: 2, text: "step-2-after-compact" };
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" };
          },
        ]).port,
        journal: jWrapped,
      });
      const eng2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
      });
      const h = await eng1.open("run-6b", { target: TEST_TARGET, input: "start" }, "in-6b-0");
      await termHit;
      if (ctrlMode === "cancel") {
        await eng2.submit("run-6b", "cmd-6b-c", { type: "cancel", reason: "before-compact" });
      } else {
        await eng2.submit("run-6b", "cmd-6b-i", {
          type: "append_input",
          parts: [{ type: "text", text: "after-compact-input" }],
        });
      }
      // Compact the journal right before Engine 1's stale `run_terminal` resumes!
      await jReal.compactRun("run-6b");
      releaseTerm();
      const term = await h.waitForTerminal();
      if (ctrlMode === "cancel") {
        expect(term.status).toBe("cancelled");
        expect(term.cancelAccepted).toBe(true);
        expect((await jReal.snapshot("run-6b"))?.terminal?.status).toBe("cancelled");
      } else {
        expect(term.status).toBe("completed");
        expect(calls).toBe(2);
        expect(term.unconsumedInputs).toHaveLength(0);
        expect((await jReal.getCommandReceipt("run-6b", "cmd-6b-i"))?.receipt.status).toBe("consumed");
      }
    }

    // 39.3: Cross-engine `steer` while active stream is open (native `steerInFlight` AND non-native preemption)
    {
      const jDirNative = path.join(tmpDir, "journal-r7-6c-native-steer");
      const jNative = new FileTransactionalJournal({ rootDir: jDirNative });
      let streamEntered!: () => void;
      const streamStarted = new Promise<void>((r) => {
        streamEntered = r;
      });
      let releaseStream!: () => void;
      const streamGate = new Promise<void>((r) => {
        releaseStream = r;
      });
      let nativeSteerCalls = 0;
      let streamCalls = 0;
      const nativePort: ModelPort = {
        canContinue: () => true,
        steerInFlight: async () => {
          nativeSteerCalls += 1;
          return true;
        },
        stream() {
          streamCalls += 1;
          return (async function* () {
            streamEntered();
            yield { type: "turn_start", frameSeq: 1 } as const;
            await streamGate;
            yield { type: "text_delta", frameSeq: 2, text: "steered-in-single-call" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          })();
        },
      };
      const eng1 = createAgentEngine({ modelPort: nativePort, journal: jNative });
      const eng2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDirNative }),
      });
      const h = await eng1.open("run-6c-nat", { target: TEST_TARGET, input: "go" }, "in-6c-0");
      await streamStarted;

      await eng2.submit("run-6c-nat", "cmd-ext-steer-nat", {
        type: "steer",
        parts: [{ type: "text", text: "steer-now" }],
      });
      // Wait up to 250ms while stream 1 is STILL open for native steerInFlight to fire!
      for (let i = 0; i < 25; i++) {
        if (nativeSteerCalls > 0) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(nativeSteerCalls).toBe(1);
      releaseStream();
      const termNat = await h.waitForTerminal();
      expect(termNat.status).toBe("completed");
      expect(streamCalls).toBe(1);
      expect((await jNative.getCommandReceipt("run-6c-nat", "cmd-ext-steer-nat"))?.receipt.status).toBe(
        "consumed",
      );
    }
    {
      // Non-native fallback: Engine 2 `steer` MUST preempt open 1500ms stream promptly!
      const jDirPre = path.join(tmpDir, "journal-r7-6c-preempt-steer");
      const jPre = new FileTransactionalJournal({ rootDir: jDirPre });
      let s1Entered!: () => void;
      const s1Started = new Promise<void>((r) => {
        s1Entered = r;
      });
      let s1AbortedAt = 0;
      let callsPre = 0;
      const prePort: ModelPort = {
        canContinue: () => true,
        stream(req) {
          callsPre += 1;
          const n = callsPre;
          return (async function* () {
            if (n === 1) {
              s1Entered();
              yield { type: "turn_start", frameSeq: 1 } as const;
              await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, 1_500);
                req.abortSignal.addEventListener(
                  "abort",
                  () => {
                    s1AbortedAt = Date.now();
                    clearTimeout(t);
                    resolve();
                  },
                  { once: true },
                );
              });
              if (req.abortSignal.aborted) {
                throw new DOMException("Preempted", "AbortError");
              }
              yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
            } else {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "step-2-steered" } as const;
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
            }
          })();
        },
      };
      const eng1 = createAgentEngine({ modelPort: prePort, journal: jPre });
      const eng2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDirPre }),
      });
      const h = await eng1.open("run-6c-pre", { target: TEST_TARGET, input: "go" }, "in-6c-p0");
      await s1Started;
      const tSteer = Date.now();
      await eng2.submit("run-6c-pre", "cmd-ext-steer-pre", {
        type: "steer",
        parts: [{ type: "text", text: "preempt-me" }],
      });
      const termPre = await h.waitForTerminal();
      expect(termPre.status).toBe("completed");
      expect(callsPre).toBe(2);
      expect(s1AbortedAt).toBeGreaterThan(0);
      expect(s1AbortedAt - tSteer).toBeLessThan(250);
    }

    // 39.4: TOCTOU 3rd sibling run reserving 90 between `inspectSharedBudgetHeadroom` and `commitMultiRun` -> MUST transfer strictly 10!
    {
      const jDirToctou = path.join(tmpDir, "journal-r7-6d-toctou");
      const j1 = new FileTransactionalJournal({ rootDir: jDirToctou });
      const j2Real = new FileTransactionalJournal({ rootDir: jDirToctou });
      const rootLease = new HierarchicalBudgetLease({
        leaseId: "r7-toctou-root-120",
        maxTotalTokens: 120,
        hardBudget: true,
      });
      let startedPC = 0;
      let resolvePC!: () => void;
      const pcStarted = new Promise<void>((r) => {
        resolvePC = r;
      });
      let releasePC!: () => void;
      const pcGate = new Promise<void>((r) => {
        releasePC = r;
      });
      const port10: ModelPort = {
        canContinue: () => true,
        countInputTokensUpperBound: () => 10,
        stream() {
          return (async function* () {
            startedPC += 1;
            if (startedPC >= 2) resolvePC();
            yield { type: "turn_start", frameSeq: 1 } as const;
            await pcGate;
            yield {
              type: "turn_end",
              frameSeq: 2,
              stopReason: "end_turn",
              usage: {
                uncachedInputTokens: 10,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 0,
                totalInputTokens: 10,
                authoritative: true,
              },
            } as const;
          })();
        },
      };
      const eng1 = createAgentEngine({ modelPort: port10, journal: j1 });
      const hP = await eng1.open(
        "r7-t-P",
        { target: TEST_TARGET, input: "P", maxOutputTokens: 0, governance: { budgetLease: rootLease } },
        "in-t-p",
      );
      const hC = await eng1.spawnSubRun!(
        "r7-t-P",
        { runId: "r7-t-C", input: "C", budgetSlice: { maxTotalTokens: 100 } },
        "in-t-c",
      );
      await pcStarted;
      for (let i = 0; i < 40; i++) {
        const ps = await j1.snapshot("r7-t-P");
        const cs = await j1.snapshot("r7-t-C");
        if (Object.keys(ps?.budgetIntents ?? {}).length > 0 && Object.keys(cs?.budgetIntents ?? {}).length > 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      let injectedThirdOnce = false;
      const j2Wrapped: JournalPort = new Proxy(j2Real, {
        get(target, prop, receiver) {
          if (prop === "commitMultiRun") {
            return async (ops: Parameters<FileTransactionalJournal["commitMultiRun"]>[0]) => {
              if (!injectedThirdOnce) {
                injectedThirdOnce = true;
                // 3rd sibling run on the exact same root reserves 90 right BEFORE `commitMultiRun`!
                const r3Res = await new SharedBudgetLineageCoordinator(j1).reserveSharedRootBudget({
                  rootLeaseId: "r7-toctou-root-120",
                  runId: "r7-t-R3",
                  attemptId: "r3-att-90",
                  reservedTokens: 90,
                  reservedCostMicros: 0,
                  hardBudget: true,
                  rootMaxTotalTokens: 120,
                });
                expect(r3Res.granted).toBe(true);
              }
              return target.commitMultiRun(ops);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const eng2 = createAgentEngine({ modelPort: makeScriptedModelPort([]).port, journal: j2Wrapped });
      const detToctou = await eng2.detachSubRun!({
        transferId: "tx-toctou-1",
        parentRunId: "r7-t-P",
        childRunId: "r7-t-C",
        controllerId: "ctrl-toctou",
        backgroundLimits: { maxTotalTokens: 80 },
      });
      expect(injectedThirdOnce).toBe(true);
      expect(detToctou.detached).toBe(true);
      // 120 - 10 (P) - 10 (C) - 90 (R3) = 10 -> MUST commit strictly 10, NEVER 80!
      expect(detToctou.transferredTokens).toBe(10);

      releasePC();
      await Promise.all([hP.waitForTerminal(), hC.waitForTerminal()]);
    }

    // 39.5: Same-`transferId` re-query on original Engine 1 after Engine 2 detached 40 MUST preserve C's 40-token lease so C's 30-token Step 2 completes!
    {
      const jDirReq = path.join(tmpDir, "journal-r7-6e-requery");
      const j1 = new FileTransactionalJournal({ rootDir: jDirReq });
      const j2 = new FileTransactionalJournal({ rootDir: jDirReq });
      const rootLease = new HierarchicalBudgetLease({
        leaseId: "r7-req-root-120",
        maxTotalTokens: 120,
        hardBudget: true,
      });
      let started = 0;
      let resolveBoth!: () => void;
      const bothStarted = new Promise<void>((r) => {
        resolveBoth = r;
      });
      let releaseStep1!: () => void;
      const step1Gate = new Promise<void>((r) => {
        releaseStep1 = r;
      });
      let childStep2Started!: () => void;
      const cStep2GateHit = new Promise<void>((r) => {
        childStep2Started = r;
      });
      let releaseChildStep2!: () => void;
      const cStep2Gate = new Promise<void>((r) => {
        releaseChildStep2 = r;
      });
      let cTurnCount = 0;
      const portReq: ModelPort = {
        canContinue: () => true,
        countInputTokensUpperBound: (req) => (req.runId === "r7-rq-C" && cTurnCount >= 1 ? 30 : 40),
        stream(req) {
          if (req.runId === "r7-rq-C") {
            cTurnCount += 1;
            const tn = cTurnCount;
            return (async function* () {
              if (tn === 1) {
                started += 1;
                if (started >= 2) resolveBoth();
                yield { type: "turn_start", frameSeq: 1 } as const;
                await step1Gate;
                yield { type: "text_delta", frameSeq: 2, text: "c-1" } as const;
                yield {
                  type: "turn_end",
                  frameSeq: 3,
                  stopReason: "end_turn",
                  usage: {
                    uncachedInputTokens: 10,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0,
                    outputTokens: 0,
                    totalInputTokens: 10,
                    authoritative: true,
                  },
                } as const;
              } else {
                childStep2Started();
                yield { type: "turn_start", frameSeq: 1 } as const;
                await cStep2Gate;
                yield { type: "text_delta", frameSeq: 2, text: "c-2-ok" } as const;
                yield {
                  type: "turn_end",
                  frameSeq: 3,
                  stopReason: "end_turn",
                  usage: {
                    uncachedInputTokens: 30,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0,
                    outputTokens: 0,
                    totalInputTokens: 30,
                    authoritative: true,
                  },
                } as const;
              }
            })();
          }
          return (async function* () {
            started += 1;
            if (started >= 2) resolveBoth();
            yield { type: "turn_start", frameSeq: 1 } as const;
            await step1Gate;
            yield { type: "text_delta", frameSeq: 2, text: "p-1" } as const;
            yield {
              type: "turn_end",
              frameSeq: 3,
              stopReason: "end_turn",
              usage: {
                uncachedInputTokens: 10,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 0,
                totalInputTokens: 10,
                authoritative: true,
              },
            } as const;
          })();
        },
      };
      const eng1 = createAgentEngine({ modelPort: portReq, journal: j1 });
      const eng2 = createAgentEngine({ modelPort: makeScriptedModelPort([]).port, journal: j2 });
      const hP = await eng1.open(
        "r7-rq-P",
        { target: TEST_TARGET, input: "P", maxOutputTokens: 0, governance: { budgetLease: rootLease } },
        "in-rq-p",
      );
      const hC = await eng1.spawnSubRun!(
        "r7-rq-P",
        { runId: "r7-rq-C", input: "C", budgetSlice: { maxTotalTokens: 100 } },
        "in-rq-c",
      );
      await bothStarted;
      for (let i = 0; i < 40; i++) {
        const ps = await j1.snapshot("r7-rq-P");
        const cs = await j1.snapshot("r7-rq-C");
        if (Object.keys(ps?.budgetIntents ?? {}).length > 0 && Object.keys(cs?.budgetIntents ?? {}).length > 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      // Engine 2 detaches C with 40!
      const detExt = await eng2.detachSubRun!({
        transferId: "tx-rq-40",
        parentRunId: "r7-rq-P",
        childRunId: "r7-rq-C",
        controllerId: "ctrl-rq",
        backgroundLimits: { maxTotalTokens: 100 },
      });
      expect(detExt.detached).toBe(true);
      expect(detExt.transferredTokens).toBe(40);

      // Queue follow-up on C so C stays open for Step 2 (30 tokens), wait for Engine 1 to sync facts, then re-query `tx-rq-40` on Engine 1!
      await eng1.submit("r7-rq-C", "cmd-rq-c2", {
        type: "append_input",
        parts: [{ type: "text", text: "step-2-needs-30" }],
      });
      // Give Engine 1's control poller a tick to sync detach facts, then re-query on Engine 1 BEFORE releasing Step 1!
      await new Promise((r) => setTimeout(r, 40));
      const requery = await eng1.detachSubRun!({
        transferId: "tx-rq-40",
        parentRunId: "r7-rq-P",
        childRunId: "r7-rq-C",
        controllerId: "ctrl-rq",
        backgroundLimits: { maxTotalTokens: 100 },
      });
      expect(requery.detached).toBe(true);
      expect(requery.transferredTokens).toBe(40);

      releaseStep1();
      await cStep2GateHit;
      releaseChildStep2();
      const [tP, tC] = await Promise.all([hP.waitForTerminal(), hC.waitForTerminal()]);
      expect(tP.status).toBe("completed");
      expect(tC.status).toBe("completed");
      expect(tC.finalOutputText).toBe("c-2-ok");
    }
  }, 25_000);

  // ─── 40. R7 #8 (P1): Kernel Liveness Endpoint Bound BEFORE `.part` Creation Eliminates Open-Window `prune()` Race ───

  it("R7 #8: binds OS-kernel liveness endpoint before creating .part so main-thread and sibling-worker prune() cannot delete an opening stream", async () => {
    const wtDir = path.join(tmpDir, "spill-r7-open-window");
    const distEngineUrl = pathToFileURL(path.resolve(__dirname, "../../dist/durable.js")).href;
    const mainStore = new FileArtifactSpillStore({
      rootDir: wtDir,
      maxTotalBytes: 100,
      maxArtifactBytes: 100,
      retentionTtlMs: 0,
      staleLockAgeMs: 1_000,
    });

    const openingWorkerPath = path.join(tmpDir, "r7-opening-spill-worker.mjs");
    await fs.writeFile(
      openingWorkerPath,
      [
        'import crypto from "node:crypto";',
        'import { createRequire, syncBuiltinESMExports } from "node:module";',
        'import { parentPort, workerData } from "node:worker_threads";',
        `import { FileArtifactSpillStore } from ${JSON.stringify(distEngineUrl)};`,
        'const req = createRequire(import.meta.url);',
        'const fsp = req("node:fs/promises");',
        "const origOpen = fsp.open;",
        "let paused = false;",
        "let resumeOpen;",
        "const openGate = new Promise((r) => { resumeOpen = r; });",
        'parentPort.on("message", (m) => { if (m === "resume_open") resumeOpen(); });',
        "fsp.open = async (p, flags, ...rest) => {",
        "  const fh = await origOpen(p, flags, ...rest);",
        '  if (!paused && String(p).endsWith(".part") && flags === "w") {',
        "    paused = true;",
        '    parentPort.postMessage({ type: "part_created_before_open_return" });',
        "    await openGate;",
        "  }",
        "  return fh;",
        "};",
        "syncBuiltinESMExports();",
        "const store = new FileArtifactSpillStore({ rootDir: workerData.rootDir, maxTotalBytes: 100, maxArtifactBytes: 100, retentionTtlMs: 0, staleLockAgeMs: 1000 });",
        "const writer = await store.openSpillStream();",
        "fsp.open = origOpen;",
        "syncBuiltinESMExports();",
        'const payload = Buffer.from("live", "utf8");',
        "await writer.write(payload);",
        'const sha256 = crypto.createHash("sha256").update(payload).digest("hex");',
        "const ref = await writer.finish({ totalBytes: payload.byteLength, sha256, inlineBytes: 4 });",
        'parentPort.postMessage({ type: "finished", ref });',
      ].join("\n"),
      "utf8",
    );

    const w = new Worker(openingWorkerPath, { workerData: { rootDir: wtDir } });
    try {
      await new Promise<void>((resolve, reject) => {
        w.once("error", reject);
        w.on("message", (m: { type?: string }) => {
          if (m?.type === "part_created_before_open_return") resolve();
        });
      });

      // Right after `.part` was created on disk and BEFORE `fs.open` returns to `openSpillStream()`,
      // main-thread `prune()` MUST see the already-bound kernel endpoint and keep `.part` intact!
      const partsBefore = (await fs.readdir(path.join(wtDir, "tmp"))).filter((f) =>
        f.endsWith(".part"),
      );
      expect(partsBefore).toHaveLength(1);
      await mainStore.prune(Date.now());
      const partsAfter = (await fs.readdir(path.join(wtDir, "tmp"))).filter((f) =>
        f.endsWith(".part"),
      );
      expect(partsAfter).toHaveLength(1);

      const finishedP = new Promise<{ readonly spillId: string; readonly totalBytes: number }>(
        (resolve, reject) => {
          w.once("error", reject);
          w.on("message", (m: { type?: string; ref?: { spillId: string; totalBytes: number } }) => {
            if (m?.type === "finished" && m.ref) resolve(m.ref);
          });
        },
      );
      w.postMessage("resume_open");
      const ref = await finishedP;
      expect(ref.totalBytes).toBe(4);
      expect(Buffer.from(await mainStore.readPage(ref.spillId, 0, 10)).toString("utf8")).toBe(
        "live",
      );
    } finally {
      await w.terminate();
    }
  }, 15_000);

  // ─── 41. R8 #4 (P0): Multi-Level Subtree Accounting (Foreground Grandchild + Cold Detached Grandchild) ───

  it("R8 #4: deducts foreground grandchild spend on cold/auxiliary child detach (60, not 100) and enforces detached subtree cap (60) across background grandchild + cold resume", async () => {
    // 41A. Root 500 -> Child C (slice 100) -> foreground Grandchild G spends 40 and completes.
    //      Both hot primary engine AND auxiliary cold engine MUST transfer strictly 60 (never 100)!
    for (const mode of ["hot", "cold_aux"] as const) {
      const jDir = path.join(tmpDir, `journal-r8-4a-${mode}`);
      const rootLease = new HierarchicalBudgetLease({
        leaseId: `root500-${mode}`,
        maxTotalTokens: 500,
        hardBudget: true,
      });
      let releaseHold!: () => void;
      const holdP = new Promise<void>((r) => {
        releaseHold = r;
      });
      const port: ModelPort = {
        canContinue: () => true,
        countInputTokensUpperBound: (req) => {
          const txt = JSON.stringify(req.messages);
          return txt.includes("grandchild-40") ? 40 : 0;
        },
        stream(req) {
          const txt = JSON.stringify(req.messages);
          if (txt.includes("grandchild-40")) {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "g-done" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: 40,
                  uncachedInputTokens: 40,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  authoritative: true,
                },
              } as const;
            })();
          }
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            await holdP;
            yield { type: "text_delta", frameSeq: 2, text: "done" } as const;
            yield {
              type: "turn_end",
              frameSeq: 3,
              stopReason: "end_turn",
              usage: {
                totalInputTokens: 0,
                uncachedInputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 0,
                authoritative: true,
              },
            } as const;
          })();
        },
      };

      const eng1 = createAgentEngine({
        modelPort: port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
      });
      const hP = await eng1.open(
        `r8-4a-p-${mode}`,
        { target: TEST_TARGET, input: "parent", maxOutputTokens: 0, governance: { budgetLease: rootLease } },
        `in-p-${mode}`,
      );
      const hC = await eng1.spawnSubRun!(
        `r8-4a-p-${mode}`,
        { runId: `r8-4a-c-${mode}`, input: "child", budgetSlice: { maxTotalTokens: 100 } },
        `in-c-${mode}`,
      );
      const hG = await eng1.spawnSubRun!(
        `r8-4a-c-${mode}`,
        { runId: `r8-4a-g-${mode}`, input: "grandchild-40" },
        `in-g-${mode}`,
      );
      const gTerm = await hG.waitForTerminal();
      expect(gTerm.status).toBe("completed");
      expect(gTerm.usage.totalInputTokens).toBe(40);

      const detacher =
        mode === "hot"
          ? eng1
          : createAgentEngine({
              modelPort: makeScriptedModelPort([]).port,
              journal: new FileTransactionalJournal({ rootDir: jDir }),
            });
      const det = await detacher.detachSubRun!({
        transferId: `tx-r8-4a-${mode}`,
        parentRunId: `r8-4a-p-${mode}`,
        childRunId: `r8-4a-c-${mode}`,
        controllerId: "ctrl-bg",
        backgroundLimits: { maxTotalTokens: 100 },
      });
      try {
        expect(det.detached).toBe(true);
        expect(det.transferredTokens).toBe(60);
      } finally {
        releaseHold();
        await Promise.allSettled([hP.waitForTerminal(), hC.waitForTerminal()]);
      }
    }

    // 41B. Child C detached with 60, spawns background Grandchild G; G spends 40 and finishes;
    //      C parks on external job, cold-resumes on fresh engine, next step needs 40 -> rejected
    //      (`budget_exceeded`, total 40 <= 60); control step needing 20 -> completes (`40 + 20 = 60`)!
    //      Verify BOTH built-in `HierarchicalBudgetLease(500)` AND custom external parent `BudgetLease(500)`.
    for (const parentKind of ["builtin", "external"] as const) {
      for (const nextStepTokens of [40, 20] as const) {
        const jDir = path.join(tmpDir, `journal-r8-4b-${parentKind}-${nextStepTokens}`);
        const parkJobTool: EngineToolSpec = {
          name: "bg_wait_job",
          schema: { type: "object", properties: {} },
          effectClass: "external",
          conflictDomain: "bg-jobs",
          resolveResources: () => ["job:bg-c"],
          execute: async (_args, ctx) => ({
            kind: "accepted",
            jobId: "job-c-4b",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["job:bg-c"],
            deadlineMs: Date.now() + 60_000,
            finalCommitEpochFenced: true,
          }),
        };

        let releaseParent!: () => void;
        const parentHoldP = new Promise<void>((r) => {
          releaseParent = r;
        });
        let releaseChildStart!: () => void;
        const childStartGate = new Promise<void>((r) => {
          releaseChildStart = r;
        });

        const makeParentLease = (): BudgetLease => {
          if (parentKind === "builtin") {
            return new HierarchicalBudgetLease({
              leaseId: `root500-4b-${nextStepTokens}`,
              maxTotalTokens: 500,
              hardBudget: true,
            });
          }
          const inner = new HierarchicalBudgetLease({ maxTotalTokens: 500, hardBudget: true });
          return {
            reserve: (req) => inner.reserve(req),
            settle: (inp) => inner.settle(inp),
            releaseUndelivered: (id) => inner.releaseUndelivered(id),
            snapshot: () => inner.snapshot(),
          };
        };

        const engHot = createAgentEngine({
          modelPort: {
            canContinue: () => true,
            countInputTokensUpperBound: (req) => {
              const txt = JSON.stringify(req.messages);
              return txt.includes("bg-grandchild-40") ? 40 : 0;
            },
            stream(req) {
              const txt = JSON.stringify(req.messages);
              if (txt.includes("bg-grandchild-40")) {
                return (async function* () {
                  yield { type: "turn_start", frameSeq: 1 } as const;
                  yield { type: "text_delta", frameSeq: 2, text: "bg-g-done" } as const;
                  yield {
                    type: "turn_end",
                    frameSeq: 3,
                    stopReason: "end_turn",
                    usage: {
                      totalInputTokens: 40,
                      uncachedInputTokens: 40,
                      cacheReadTokens: 0,
                      cacheWriteTokens: 0,
                      outputTokens: 0,
                      authoritative: true,
                    },
                  } as const;
                })();
              }
              if (txt.includes("bg-child-park")) {
                return (async function* () {
                  yield { type: "turn_start", frameSeq: 1 } as const;
                  await childStartGate;
                  yield {
                    type: "tool_call_start",
                    frameSeq: 2,
                    sourceIndex: 0,
                    providerCallId: "jb1",
                    name: "bg_wait_job",
                  } as const;
                  yield {
                    type: "tool_call_delta",
                    frameSeq: 3,
                    sourceIndex: 0,
                    providerCallId: "jb1",
                    argsFragment: "{}",
                  } as const;
                  yield {
                    type: "tool_call_end",
                    frameSeq: 4,
                    sourceIndex: 0,
                    providerCallId: "jb1",
                  } as const;
                  yield {
                    type: "turn_end",
                    frameSeq: 5,
                    stopReason: "tool_use",
                    usage: {
                      totalInputTokens: 0,
                      uncachedInputTokens: 0,
                      cacheReadTokens: 0,
                      cacheWriteTokens: 0,
                      outputTokens: 0,
                      authoritative: true,
                    },
                  } as const;
                })();
              }
              return (async function* () {
                yield { type: "turn_start", frameSeq: 1 } as const;
                await parentHoldP;
                yield { type: "text_delta", frameSeq: 2, text: "p-done" } as const;
                yield {
                  type: "turn_end",
                  frameSeq: 3,
                  stopReason: "end_turn",
                  usage: {
                    totalInputTokens: 0,
                    uncachedInputTokens: 0,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0,
                    outputTokens: 0,
                    authoritative: true,
                  },
                } as const;
              })();
            },
          },
          journal: new FileTransactionalJournal({ rootDir: jDir }),
          defaultTools: [parkJobTool],
          autoResumeParked: false,
        });

        const pId = `r8-4b-p-${parentKind}-${nextStepTokens}`;
        const cId = `r8-4b-c-${parentKind}-${nextStepTokens}`;
        const gId = `r8-4b-g-${parentKind}-${nextStepTokens}`;
        const hP = await engHot.open(
          pId,
          {
            target: TEST_TARGET,
            input: "parent",
            maxOutputTokens: 0,
            tools: [parkJobTool],
            governance: { budgetLease: makeParentLease() },
          },
          `in-${pId}`,
        );
        try {
        await engHot.spawnSubRun!(
          pId,
          { runId: cId, input: "bg-child-park", tools: [parkJobTool] },
          `in-${cId}`,
        );
        if (parentKind === "external") {
          await expect(
            engHot.detachSubRun!({
              transferId: `tx-${cId}`,
              parentRunId: pId,
              childRunId: cId,
              controllerId: "ctrl-bg",
              backgroundLimits: { maxTotalTokens: 60 },
            }),
          ).rejects.toThrow(CrossAuthorityMigrationError);
          continue;
        }
        const detC = await engHot.detachSubRun!({
          transferId: `tx-${cId}`,
          parentRunId: pId,
          childRunId: cId,
          controllerId: "ctrl-bg",
          backgroundLimits: { maxTotalTokens: 60 },
        });
        expect(detC.detached).toBe(true);
        expect(detC.transferredTokens).toBe(60);

        // Background child C spawns grandchild G; G spends 40 and completes!
        const hG = await engHot.spawnSubRun!(
          cId,
          { runId: gId, input: "bg-grandchild-40" },
          `in-${gId}`,
        );
        const gTerm = await hG.waitForTerminal();
        expect(gTerm.status).toBe("completed");
        expect(gTerm.usage.totalInputTokens).toBe(40);

        // Release C to park on external job `job-c-4b`.
        releaseChildStart();
        const jCheck = new FileTransactionalJournal({ rootDir: jDir });
        for (let i = 0; i < 80; i++) {
          const s = await jCheck.snapshot(cId);
          if (s?.parked && engHot.getActiveDriverCount!() <= 1) break;
          await new Promise((r) => setTimeout(r, 15));
        }
        expect((await jCheck.snapshot(cId))?.parked).toBe(true);

        // Cold fresh engine submits job completion and resumes C for next step requiring `nextStepTokens`!
        let coldModelCalls = 0;
        const engCold = createAgentEngine({
          modelPort: {
            canContinue: () => true,
            countInputTokensUpperBound: () => nextStepTokens,
            stream() {
              coldModelCalls += 1;
              return (async function* () {
                yield { type: "turn_start", frameSeq: 1 } as const;
                yield { type: "text_delta", frameSeq: 2, text: "c-next-done" } as const;
                yield {
                  type: "turn_end",
                  frameSeq: 3,
                  stopReason: "end_turn",
                  usage: {
                    totalInputTokens: nextStepTokens,
                    uncachedInputTokens: nextStepTokens,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0,
                    outputTokens: 0,
                    authoritative: true,
                  },
                } as const;
              })();
            },
          },
          journal: new FileTransactionalJournal({ rootDir: jDir }),
          defaultTools: [parkJobTool],
          autoResumeParked: false,
        });
        await engCold.submit(cId, `cmd-job-${cId}`, {
          type: "external_job_result",
          jobId: "job-c-4b",
          outcome: { kind: "completed", content: "job-ok", isError: false },
          writerStopped: true,
        });
        const cTerm = await (await engCold.resume(cId)).waitForTerminal();
        if (nextStepTokens === 40) {
          expect(coldModelCalls).toBe(0);
          expect(cTerm.status).toBe("limit_exceeded");
          expect(cTerm.error?.code).toBe("budget_exceeded");
        } else {
          expect(coldModelCalls).toBe(1);
          expect(cTerm.status).toBe("completed");
          expect(cTerm.usage.totalInputTokens).toBe(20);
        }
        } finally {
          releaseChildStart();
          releaseParent();
          await hP.waitForTerminal().catch(() => undefined);
        }
      }
    }
  }, 40_000);

  // ─── 43. R8 #6 (P0): Post-Miss Command Ownership Race, Concurrent Post-Terminal Reconciliation & Cold Detached Re-Query ───

  it("R8 #6: prevents duplicate admission after stale getCommandReceipt miss, serializes concurrent post-terminal reconciliation, and preserves cold-restored external detached spend on transferId re-query", async () => {
    // 43.1A/B/C. Auxiliary engine gets `undefined` from `getCommandReceipt("x")`, pauses; primary
    //            engine admits & consumes `"x"` (`consumed / acceptedSeq=3`), then auxiliary resumes!
    for (const subcase of ["open_same_text", "open_diff_text", "closed_same_text"] as const) {
      const jDir = path.join(tmpDir, `journal-r8-6-1-${subcase}`);
      const jPrimary = new FileTransactionalJournal({ rootDir: jDir });
      let releaseTurn1!: () => void;
      const turn1Gate = new Promise<void>((r) => {
        releaseTurn1 = r;
      });
      let turn1Entered!: () => void;
      const turn1EnteredP = new Promise<void>((r) => {
        turn1Entered = r;
      });
      let releaseTurn2!: () => void;
      const turn2Gate = new Promise<void>((r) => {
        releaseTurn2 = r;
      });
      let turn2Entered!: () => void;
      const turn2EnteredP = new Promise<void>((r) => {
        turn2Entered = r;
      });
      let modelCalls = 0;

      const engPrimary = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          stream() {
            modelCalls += 1;
            const callNo = modelCalls;
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              if (callNo === 1) {
                yield { type: "text_delta", frameSeq: 2, text: "t1-head" } as const;
                turn1Entered();
                await turn1Gate;
              } else if (callNo === 2 && subcase !== "closed_same_text") {
                yield { type: "text_delta", frameSeq: 2, text: "t2-head" } as const;
                turn2Entered();
                await turn2Gate;
              }
              yield { type: "text_delta", frameSeq: 3, text: `turn-${callNo}` } as const;
              yield { type: "turn_end", frameSeq: 4, stopReason: "end_turn" } as const;
            })();
          },
        },
        journal: jPrimary,
      });

      const runId = `run-miss-${subcase}`;
      const h = await engPrimary.open(runId, { target: TEST_TARGET, input: "initial" }, "in-0");
      await turn1EnteredP;

      // Auxiliary engine pauses right after first `getCommandReceipt("cmd-x")` returns `undefined`.
      const jAuxRaw = new FileTransactionalJournal({ rootDir: jDir });
      let auxSawMiss!: () => void;
      const auxSawMissP = new Promise<void>((r) => {
        auxSawMiss = r;
      });
      let releaseAux!: () => void;
      const auxReleaseGate = new Promise<void>((r) => {
        releaseAux = r;
      });
      let pausedOnce = false;
      const jAuxPaused: JournalPort = {
        isDurable: true,
        authorityId: jAuxRaw.authorityId,
        listUnverifiedWritersInDomain: jAuxRaw.listUnverifiedWritersInDomain.bind(jAuxRaw),
        admitStart: jAuxRaw.admitStart.bind(jAuxRaw),
      openRun: jAuxRaw.openRun.bind(jAuxRaw),
        append: jAuxRaw.append.bind(jAuxRaw),
        read: jAuxRaw.read.bind(jAuxRaw),
        snapshot: jAuxRaw.snapshot.bind(jAuxRaw),
        claimRun: jAuxRaw.claimRun.bind(jAuxRaw),
        getCurrentWriterEpoch: jAuxRaw.getCurrentWriterEpoch.bind(jAuxRaw),
        getCommandReceipt: async (rId, cId) => {
          const res = await jAuxRaw.getCommandReceipt(rId, cId);
          if (!pausedOnce && cId === "cmd-x" && res === undefined) {
            pausedOnce = true;
            auxSawMiss();
            await auxReleaseGate;
          }
          return res;
        },
      };
      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: jAuxPaused,
      });

      const auxPayloadText = subcase === "open_diff_text" ? "DIFFERENT" : "same-payload";
      const auxPromise = engAux.submit(runId, "cmd-x", {
        type: "append_input",
        parts: [{ type: "text", text: auxPayloadText }],
      });
      await auxSawMissP;

      // Primary admits & consumes `"cmd-x"` while auxiliary is paused after its miss!
      const pRec = await engPrimary.submit(runId, "cmd-x", {
        type: "append_input",
        parts: [{ type: "text", text: "same-payload" }],
      });
      expect(pRec.status).toBe("accepted_in_run");
      const canonicalAcceptedSeq = pRec.acceptedSeq!;
      releaseTurn1();
      if (subcase === "closed_same_text") {
        const closedTerm = await h.waitForTerminal();
        expect(closedTerm.status).toBe("completed");
      } else {
        await turn2EnteredP;
      }

      // Now verify disk receipt is already `consumed`, then resume auxiliary engine!
      const beforeAuxDisk = await jPrimary.getCommandReceipt(runId, "cmd-x");
      expect(beforeAuxDisk?.receipt.status).toBe("consumed");
      expect(beforeAuxDisk?.receipt.acceptedSeq).toBe(canonicalAcceptedSeq);

      releaseAux();
      if (subcase === "open_diff_text") {
        await expect(auxPromise).rejects.toBeInstanceOf(IdempotencyConflictError);
      } else {
        const auxReceipt = await auxPromise;
        expect(auxReceipt.status).toBe("consumed");
        expect(auxReceipt.acceptedSeq).toBe(canonicalAcceptedSeq);
      }

      if (subcase !== "closed_same_text") {
        releaseTurn2();
        const term = await h.waitForTerminal();
        expect(term.status).toBe("completed");
      }

      const finalSnap = (await jPrimary.snapshot(runId))!;
      const xAcceptFacts = finalSnap.facts.filter(
        (f) => f.type === "input_accepted" && f.commandId === "cmd-x",
      );
      expect(xAcceptFacts).toHaveLength(1);
      expect(xAcceptFacts[0]?.seq).toBe(canonicalAcceptedSeq);
      expect(modelCalls).toBe(2);
      const afterAuxDisk = await jPrimary.getCommandReceipt(runId, "cmd-x");
      expect(afterAuxDisk?.receipt.status).toBe("consumed");
      expect(afterAuxDisk?.receipt.acceptedSeq).toBe(canonicalAcceptedSeq);
    }

    // 43.2. Concurrent post-terminal `late_reconciliation_receipt` across two engines on a sealed run!
    const jLateDir = path.join(tmpDir, "journal-r8-6-2-late");
    const jLate1 = new FileTransactionalJournal({ rootDir: jLateDir });
    const engLate1 = createAgentEngine({
      modelPort: makeScriptedModelPort([]).port,
      journal: jLate1,
    });
    const engLate2 = createAgentEngine({
      modelPort: makeScriptedModelPort([]).port,
      journal: new FileTransactionalJournal({ rootDir: jLateDir }),
    });
    const hLate = await engLate1.open("run-late-cas", { target: TEST_TARGET, input: "done" }, "in-l");
    expect((await hLate.waitForTerminal()).status).toBe("completed");

    // Same ID, same payload concurrently -> both succeed `consumed` with strictly 1 fact!
    const [same1, same2] = await Promise.all([
      engLate1.submit("run-late-cas", "cmd-late-same", {
        type: "late_reconciliation_receipt",
        callKey: "ck-1",
        outcomeSummary: "settled-remote",
        writerStopped: true,
      }),
      engLate2.submit("run-late-cas", "cmd-late-same", {
        type: "late_reconciliation_receipt",
        callKey: "ck-1",
        outcomeSummary: "settled-remote",
        writerStopped: true,
      }),
    ]);
    expect(same1.status).toBe("consumed");
    expect(same2.status).toBe("consumed");

    // Same ID, different payload -> IdempotencyConflictError!
    await expect(
      engLate2.submit("run-late-cas", "cmd-late-same", {
        type: "late_reconciliation_receipt",
        callKey: "ck-1",
        outcomeSummary: "DIFFERENT-SUMMARY",
        writerStopped: true,
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    // Different IDs concurrently -> BOTH persist cleanly (0 VersionConflictError)!
    const [diff1, diff2] = await Promise.all([
      engLate1.submit("run-late-cas", "cmd-late-d1", {
        type: "late_reconciliation_receipt",
        callKey: "ck-d1",
        outcomeSummary: "remote-d1",
        writerStopped: true,
      }),
      engLate2.submit("run-late-cas", "cmd-late-d2", {
        type: "late_reconciliation_receipt",
        callKey: "ck-d2",
        outcomeSummary: "remote-d2",
        writerStopped: true,
      }),
    ]);
    expect(diff1.status).toBe("consumed");
    expect(diff2.status).toBe("consumed");
    const lateSnap = (await jLate1.snapshot("run-late-cas"))!;
    const lateFacts = lateSnap.facts.filter((f) => f.type === "late_effect_reconciled");
    expect(lateFacts).toHaveLength(3);

    // 43.3. Cold recovery of detached 40-token slice after spending 30 & re-parking,
    //       followed by same-transferId re-query -> MUST keep 30 spent and reject 15!
    const jColdDetDir = path.join(tmpDir, "journal-r8-6-3-cold-requery");
    const extParentLease = new HierarchicalBudgetLease({
      leaseId: "r8-63-root",
      maxTotalTokens: 500,
      hardBudget: true,
    });
    const jobTool3: EngineToolSpec = {
      name: "ext_park_job",
      schema: { type: "object", properties: {} },
      effectClass: "external",
      conflictDomain: "ext-dom",
      resolveResources: () => ["job:cold-det"],
      execute: async (_args, ctx) => ({
        kind: "accepted",
        jobId: "job-cold-det",
        ownerEpoch: ctx.writerEpoch,
        targetResources: ["job:cold-det"],
        deadlineMs: Date.now() + 60_000,
        finalCommitEpochFenced: true,
      }),
    };
    let releaseP3!: () => void;
    const p3Hold = new Promise<void>((r) => {
      releaseP3 = r;
    });
    let releaseC3!: () => void;
    const c3Start = new Promise<void>((r) => {
      releaseC3 = r;
    });
    const engDetA = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        countInputTokensUpperBound: async (req) => {
          if (JSON.stringify(req.messages).includes("child-spend-30")) {
            await c3Start;
            return 30;
          }
          return 0;
        },
        stream(req) {
          if (JSON.stringify(req.messages).includes("child-spend-30")) {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ec1", name: "ext_park_job" } as const;
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ec1", argsFragment: "{}" } as const;
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ec1" } as const;
              yield {
                type: "turn_end",
                frameSeq: 5,
                stopReason: "tool_use",
                usage: {
                  totalInputTokens: 30,
                  uncachedInputTokens: 30,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  authoritative: true,
                },
              } as const;
            })();
          }
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            await p3Hold;
            yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
          })();
        },
      },
      journal: new FileTransactionalJournal({ rootDir: jColdDetDir }),
      defaultTools: [jobTool3],
      autoResumeParked: false,
    });
    const hP3 = await engDetA.open(
      "r8-63-p",
      { target: TEST_TARGET, input: "p", maxOutputTokens: 0, tools: [jobTool3], governance: { budgetLease: extParentLease } },
      "in-p3",
    );
    await engDetA.spawnSubRun!(
      "r8-63-p",
      { runId: "r8-63-c", input: "child-spend-30", tools: [jobTool3] },
      "in-c3",
    );
    const det40 = await engDetA.detachSubRun!({
      transferId: "tx-ext-cold-40",
      parentRunId: "r8-63-p",
      childRunId: "r8-63-c",
      controllerId: "ctrl-bg",
      backgroundLimits: { maxTotalTokens: 40 },
    });
    expect(det40.transferredTokens).toBe(40);
    releaseC3();
    const jCheck3 = new FileTransactionalJournal({ rootDir: jColdDetDir });
    for (let i = 0; i < 80; i++) {
      if ((await jCheck3.snapshot("r8-63-c"))?.parked) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect((await jCheck3.snapshot("r8-63-c"))?.parked).toBe(true);

    // Fresh cold engine resumes & re-parks `r8-63-c`, then re-queries `tx-ext-cold-40`, then wakes for 15 tokens!
    let postRequeryModelCalls = 0;
    const engDetB = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        countInputTokensUpperBound: () => 15,
        stream() {
          postRequeryModelCalls += 1;
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "should-not-spend-15" } as const;
            yield {
              type: "turn_end",
              frameSeq: 3,
              stopReason: "end_turn",
              usage: {
                totalInputTokens: 15,
                uncachedInputTokens: 15,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 0,
                authoritative: true,
              },
            } as const;
          })();
        },
      },
      journal: new FileTransactionalJournal({ rootDir: jColdDetDir }),
      defaultTools: [jobTool3],
      defaultGovernance: { budgetLease: extParentLease },
      autoResumeParked: false,
    });
    await engDetB.resume("r8-63-c");
    for (let i = 0; i < 60; i++) {
      if ((await jCheck3.snapshot("r8-63-c"))?.parked && engDetB.getActiveDriverCount!() === 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    // Re-query the already-committed transferId on the cold engine after re-park!
    const requery = await engDetB.detachSubRun!({
      transferId: "tx-ext-cold-40",
      parentRunId: "r8-63-p",
      childRunId: "r8-63-c",
      controllerId: "ctrl-bg",
      backgroundLimits: { maxTotalTokens: 40 },
    });
    expect(requery.detached).toBe(true);
    expect(requery.transferredTokens).toBe(40);

    await engDetB.submit("r8-63-c", "cmd-wake-c3", {
      type: "external_job_result",
      jobId: "job-cold-det",
      outcome: { kind: "completed", content: "done", isError: false },
      writerStopped: true,
    });
    const c3Term = await (await engDetB.resume("r8-63-c")).waitForTerminal();
    expect(postRequeryModelCalls).toBe(0);
    expect(c3Term.status).toBe("limit_exceeded");
    expect(c3Term.error?.code).toBe("budget_exceeded");

    releaseP3();
    await hP3.waitForTerminal();
  }, 25_000);

  // ─── 44. R8 #8 (P1): Directory Junction / Symlink Spill Root Preserves Live Stream Without Self-Prune ENOENT ───

  it("R8 #8: publishes distinct artifacts through a Windows directory junction / symlink without self-deleting live .part streams", async () => {
    const realRoot = path.join(tmpDir, "spill-real-root");
    const junctionRoot = path.join(tmpDir, "spill-junction-root");
    await fs.mkdir(realRoot, { recursive: true });
    await fs.symlink(realRoot, junctionRoot, process.platform === "win32" ? "junction" : "dir");

    const realStore = new FileArtifactSpillStore({
      rootDir: realRoot,
      maxTotalBytes: 1024,
      maxArtifactBytes: 1024,
      retentionTtlMs: 0,
    });
    const junctionStore = new FileArtifactSpillStore({
      rootDir: junctionRoot,
      maxTotalBytes: 1024,
      maxArtifactBytes: 1024,
      retentionTtlMs: 0,
    });

    const alfa = Buffer.from("alfa", "utf8");
    const alfaSha = crypto.createHash("sha256").update(alfa).digest("hex");
    const wReal = await realStore.openSpillStream();
    await wReal.write(alfa);
    const refReal = await wReal.finish({ totalBytes: 4, sha256: alfaSha, inlineBytes: 4 });
    expect(Buffer.from(await realStore.readPage(refReal.spillId, 0, 10)).toString("utf8")).toBe(
      "alfa",
    );

    // Distinct payload ("brvo") through junction path: write() quota scan AND realStore.prune()
    // MUST recognize the exact same canonical liveness endpoint and keep `.part` intact!
    const brvo = Buffer.from("brvo", "utf8");
    const brvoSha = crypto.createHash("sha256").update(brvo).digest("hex");
    const wJunc = await junctionStore.openSpillStream();
    await wJunc.write(brvo);
    const partsAfterWrite = (await fs.readdir(path.join(realRoot, "tmp"))).filter((f) =>
      f.endsWith(".part"),
    );
    expect(partsAfterWrite).toHaveLength(1);
    await realStore.prune(Date.now());
    const partsAfterPrune = (await fs.readdir(path.join(realRoot, "tmp"))).filter((f) =>
      f.endsWith(".part"),
    );
    expect(partsAfterPrune).toHaveLength(1);

    const refJunc = await wJunc.finish({ totalBytes: 4, sha256: brvoSha, inlineBytes: 4 });
    expect(Buffer.from(await junctionStore.readPage(refJunc.spillId, 0, 10)).toString("utf8")).toBe(
      "brvo",
    );
  });

  // ─── 45. R8 SIGKILL (P1): Atomic Hardlink Lock Publication & Default-Timeout Recovery from 0-Byte Lock Cutpoint ───

  it("R8 SIGKILL: recovers well within default 10s lock timeout when a child is SIGKILLed leaving a 0-byte journal.lock or populated dead-PID journal.lock", async () => {
    // 45A. Real child creates 0-byte `journal.lock` (exact crash cutpoint between raw `open(wx)` & PID write)
    //      and is hard-killed via SIGKILL -> default FileTransactionalJournal recovers in < 3.5s (<< 10s)!
    const jZeroDir = path.join(tmpDir, "journal-r8-sigkill-zero-lock");
    const jInit = new FileTransactionalJournal({ rootDir: jZeroDir });
    await jInit.openRun({ runId: "r-zero-lock", inputId: "in-z", payloadDigest: "dz", writerEpoch: 1 });

    const readyFlag = path.join(tmpDir, "zero-lock-ready.flag");
    const killerScript = path.join(tmpDir, "zero-lock-child.mjs");
    const lockPath = path.join(jZeroDir, "journal.lock");
    await fs.writeFile(
      killerScript,
      [
        'import * as fs from "node:fs/promises";',
        `const fh = await fs.open(${JSON.stringify(lockPath)}, "wx");`,
        `await fs.writeFile(${JSON.stringify(readyFlag)}, "LOCKED_0B", "utf8");`,
        "setInterval(() => {}, 1000);",
        "void fh;",
      ].join("\n"),
      "utf8",
    );
    const child = spawn(process.execPath, [killerScript], { stdio: "ignore", windowsHide: true });
    for (let i = 0; i < 120; i++) {
      try {
        if ((await fs.readFile(readyFlag, "utf8")) === "LOCKED_0B") break;
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(await fs.readFile(readyFlag, "utf8")).toBe("LOCKED_0B");
    const exitP = new Promise<void>((r) => child.once("exit", () => r()));
    child.kill("SIGKILL");
    await exitP;
    expect((await fs.stat(lockPath)).size).toBe(0);

    const t0 = Date.now();
    // Default options (`lockAcquireTimeoutMs: 10_000, staleLockAgeMs: 30_000`)!
    const jCold = new FileTransactionalJournal({ rootDir: jZeroDir });
    const snap = await jCold.snapshot("r-zero-lock");
    const elapsedMs = Date.now() - t0;
    expect(snap?.runId).toBe("r-zero-lock");
    expect(elapsedMs).toBeLessThan(3_500);

    // 45B. Same cutpoint on `journal.lock.reclaim` (0-byte `.reclaim` + dead-PID `journal.lock`) -> recovers cleanly!
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: 999_999_991, token: "dead-tok", createdAtMs: Date.now() }),
      "utf8",
    );
    await fs.writeFile(`${lockPath}.reclaim`, "", "utf8");
    const t1 = Date.now();
    const snap2 = await jCold.snapshot("r-zero-lock");
    const elapsedMs2 = Date.now() - t1;
    expect(snap2?.runId).toBe("r-zero-lock");
    expect(elapsedMs2).toBeLessThan(3_500);
  }, 15_000);

  // ─── 46. R9 #4 (P0): Pre-existing Foreground Descendant Spanning Parent Detach + External Parent Detach Headroom Guard ───

  it("R9 #4: accounts post-detach spend of a pre-existing foreground descendant G against C's detached slice (hot & cold) and guards external parent detach against concurrent G reservation", async () => {
    // ── 46A: Built-in root 500 -> C(100) -> G created & parked at 0 usage BEFORE C detaches with 60 ──
    const run46AScenario = async (mode: "hot_c_40" | "cold_c_40" | "cold_c_20") => {
      const jDir = path.join(tmpDir, `journal-r9-4a-${mode}`);
      const rootLease = new HierarchicalBudgetLease({
        leaseId: `root-r9-4a-${mode}`,
        maxTotalTokens: 500,
        hardBudget: true,
      });

      const makeExtJobTool = (fixedJobId: string): EngineToolSpec => ({
        name: `ext_job_${fixedJobId}`,
        schema: { type: "object", properties: {}, additionalProperties: false },
        effectClass: "external",
        conflictDomain: `dom-${fixedJobId}`,
        resolveResources: () => [`res:${fixedJobId}`],
        executionMode: "background_job",
        async execute(_args, ctx) {
          return {
            kind: "accepted",
            jobId: fixedJobId,
            ownerEpoch: ctx.writerEpoch,
            targetResources: [`res:${fixedJobId}`],
            deadlineMs: Date.now() + 60_000,
            finalCommitEpochFenced: true,
          };
        },
      });

      const gTool = makeExtJobTool(`job-g-${mode}`);
      const cTool = makeExtJobTool(`job-c-${mode}`);

      let releaseP!: () => void;
      const pGate = new Promise<void>((r) => {
        releaseP = r;
      });
      let releaseCHot!: () => void;
      const cHotGate = new Promise<void>((r) => {
        releaseCHot = r;
      });

      let cTurn1Done = false;
      let cPost40Calls = 0;
      let gTurn2Calls = 0;

      const primaryModel: ModelPort = {
        canContinue: () => true,
        countInputTokensUpperBound(req) {
          if (req.runId === "r9-4a-p") return 0;
          if (req.runId === "r9-4a-g") {
            return req.messages.length === 1 ? 0 : 40;
          }
          if (req.runId === "r9-4a-c") {
            if (mode === "hot_c_40") {
              return cTurn1Done ? 40 : 0;
            }
            return 0;
          }
          return 0;
        },
        stream(req) {
          if (req.runId === "r9-4a-p") {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              await pGate;
              yield { type: "text_delta", frameSeq: 2, text: "p-done" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: 0,
                  uncachedInputTokens: 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  authoritative: true,
                },
              } as const;
            })();
          }
          if (req.runId === "r9-4a-g") {
            if (req.messages.length === 1) {
              return (async function* () {
                yield { type: "turn_start", frameSeq: 1 } as const;
                yield {
                  type: "tool_call_start",
                  frameSeq: 2,
                  sourceIndex: 0,
                  providerCallId: "call-g1",
                  name: gTool.name,
                } as const;
                yield {
                  type: "tool_call_delta",
                  frameSeq: 3,
                  sourceIndex: 0,
                  providerCallId: "call-g1",
                  argsFragment: "{}",
                } as const;
                yield {
                  type: "tool_call_end",
                  frameSeq: 4,
                  sourceIndex: 0,
                  providerCallId: "call-g1",
                } as const;
                yield {
                  type: "turn_end",
                  frameSeq: 5,
                  stopReason: "tool_use",
                  usage: {
                    totalInputTokens: 0,
                    uncachedInputTokens: 0,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0,
                    outputTokens: 0,
                    authoritative: true,
                  },
                } as const;
              })();
            }
            gTurn2Calls += 1;
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "g-spent-40" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: 40,
                  uncachedInputTokens: 40,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  authoritative: true,
                },
              } as const;
            })();
          }
          // r9-4a-c
          if (mode === "hot_c_40") {
            if (!cTurn1Done) {
              return (async function* () {
                yield { type: "turn_start", frameSeq: 1 } as const;
                await cHotGate;
                cTurn1Done = true;
                yield { type: "text_delta", frameSeq: 2, text: "c-turn1-zero" } as const;
                yield {
                  type: "turn_end",
                  frameSeq: 3,
                  stopReason: "end_turn",
                  usage: {
                    totalInputTokens: 0,
                    uncachedInputTokens: 0,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0,
                    outputTokens: 0,
                    authoritative: true,
                  },
                } as const;
              })();
            }
            cPost40Calls += 1;
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "c-overrun" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: 40,
                  uncachedInputTokens: 40,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  authoritative: true,
                },
              } as const;
            })();
          }
          // cold_c modes: park C on Turn 1 at 0 usage BEFORE detach!
          return (async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: "call-c1",
              name: cTool.name,
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "call-c1",
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: "call-c1",
            } as const;
            yield {
              type: "turn_end",
              frameSeq: 5,
              stopReason: "tool_use",
              usage: {
                totalInputTokens: 0,
                uncachedInputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 0,
                authoritative: true,
              },
            } as const;
          })();
        },
      };

      const jPrimary = new FileTransactionalJournal({ rootDir: jDir });
      const engPrimary = createAgentEngine({
        modelPort: primaryModel,
        journal: jPrimary,
        defaultTools: [gTool, cTool],
        autoResumeParked: false,
      });

      const hP = await engPrimary.open(
        "r9-4a-p",
        {
          target: TEST_TARGET,
          input: "root-p",
          maxOutputTokens: 0,
          tools: [gTool, cTool],
          governance: { budgetLease: rootLease },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p",
      );
      const hC = await engPrimary.spawnSubRun!(
        "r9-4a-p",
        {
          runId: "r9-4a-c",
          input: "child-c",
          tools: [gTool, cTool],
          budgetSlice: { maxTotalTokens: 100 },
        },
        "in-c",
      );
      // Spawn foreground grandchild G BEFORE C detaches, and wait until G parks at 0 usage!
      const hG = await engPrimary.spawnSubRun!(
        "r9-4a-c",
        {
          runId: "r9-4a-g",
          input: "grandchild-g",
          tools: [gTool],
        },
        "in-g",
      );
      for (let i = 0; i < 80; i++) {
        const gSnap = await jPrimary.snapshot("r9-4a-g");
        const cSnap = await jPrimary.snapshot("r9-4a-c");
        if (gSnap?.parked && (mode === "hot_c_40" || cSnap?.parked)) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect((await jPrimary.snapshot("r9-4a-g"))?.parked).toBe(true);

      // Detach C to background with hard 60-token slice!
      const detRec = await engPrimary.detachSubRun!({
        transferId: `tx-4a-${mode}`,
        parentRunId: "r9-4a-p",
        childRunId: "r9-4a-c",
        controllerId: "ctrl-bg",
        backgroundLimits: { maxTotalTokens: 60 },
      });
      expect(detRec.detached).toBe(true);
      expect(detRec.transferredTokens).toBe(60);

      // Wake G and let G execute Turn 2 AFTER C detached, spending 40 tokens!
      await engPrimary.submit("r9-4a-g", `cmd-wake-g-${mode}`, {
        type: "external_job_result",
        jobId: `job-g-${mode}`,
        outcome: { kind: "completed", content: "g-ok", isError: false },
        writerStopped: true,
      });
      const gTerm = await (await engPrimary.resume("r9-4a-g")).waitForTerminal();
      expect(gTerm.status).toBe("completed");
      expect(gTerm.usage.totalInputTokens).toBe(40);
      expect(gTurn2Calls).toBe(1);
      await hG.waitForTerminal();

      if (mode === "hot_c_40") {
        // Queue a follow-up step on hot C (40 tokens) after G already spent 40 out of 60!
        await engPrimary.submit("r9-4a-c", "cmd-c-next-40", {
          type: "append_input",
          parts: [{ type: "text", text: "spend-40-more" }],
        });
        releaseCHot();
        const cTerm = await hC.waitForTerminal();
        expect(cPost40Calls).toBe(0);
        expect(cTerm.status).toBe("limit_exceeded");
        expect(cTerm.error?.code).toBe("budget_exceeded");
        expect(cTerm.usage.totalInputTokens + gTerm.usage.totalInputTokens).toBe(40);
      } else {
        const requestedC = mode === "cold_c_40" ? 40 : 20;
        let coldCModelCalls = 0;
        const engCold = createAgentEngine({
          modelPort: {
            canContinue: () => true,
            countInputTokensUpperBound: () => requestedC,
            stream() {
              coldCModelCalls += 1;
              return (async function* () {
                yield { type: "turn_start", frameSeq: 1 } as const;
                yield { type: "text_delta", frameSeq: 2, text: `c-cold-${requestedC}` } as const;
                yield {
                  type: "turn_end",
                  frameSeq: 3,
                  stopReason: "end_turn",
                  usage: {
                    totalInputTokens: requestedC,
                    uncachedInputTokens: requestedC,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0,
                    outputTokens: 0,
                    authoritative: true,
                  },
                } as const;
              })();
            },
          },
          journal: new FileTransactionalJournal({ rootDir: jDir }),
          defaultTools: [gTool, cTool],
          autoResumeParked: false,
        });
        await engCold.submit("r9-4a-c", `cmd-wake-c-${mode}`, {
          type: "external_job_result",
          jobId: `job-c-${mode}`,
          outcome: { kind: "completed", content: "c-ok", isError: false },
          writerStopped: true,
        });
        const cColdTerm = await (await engCold.resume("r9-4a-c")).waitForTerminal();
        if (mode === "cold_c_40") {
          expect(coldCModelCalls).toBe(0);
          expect(cColdTerm.status).toBe("limit_exceeded");
          expect(cColdTerm.error?.code).toBe("budget_exceeded");
          expect(cColdTerm.usage.totalInputTokens + gTerm.usage.totalInputTokens).toBe(40);
        } else {
          expect(coldCModelCalls).toBe(1);
          expect(cColdTerm.status).toBe("completed");
          expect(cColdTerm.usage.totalInputTokens + gTerm.usage.totalInputTokens).toBe(60);
        }
      }

      releaseP();
      await hP.waitForTerminal();
    };

    // Each mode owns its journal, budget and gates. Keep the same deadline for all three.
    await Promise.all([run46AScenario("hot_c_40"), run46AScenario("cold_c_40"), run46AScenario("cold_c_20")]);

    // ── 46B: Shared parent HierarchicalBudgetLease(500) + C(100) + concurrent foreground G reserving 40
    //         BETWEEN aux engine subtree read and commitMultiRun -> sharedBudgetTransferGuard retries & commits 60;
    //         AND independent external BudgetLease rejects uncommitted detachSubRun pre-reserve with CrossAuthorityMigrationError! ──
    const jExtDir = path.join(tmpDir, "journal-r9-4b-ext");
    const shared4BLease = new HierarchicalBudgetLease({
      leaseId: "r9-4b-shared",
      maxTotalTokens: 500,
      hardBudget: true,
    });

    let releaseP4B!: () => void;
    const p4BGate = new Promise<void>((r) => {
      releaseP4B = r;
    });
    let releaseC4B!: () => void;
    const c4BGate = new Promise<void>((r) => {
      releaseC4B = r;
    });
    let releaseG4BStream!: () => void;
    const g4BStreamGate = new Promise<void>((r) => {
      releaseG4BStream = r;
    });
    let markG4BEnteredStream!: () => void;
    const g4BEnteredStream = new Promise<void>((r) => {
      markG4BEnteredStream = r;
    });
    let releaseG4BStart!: () => void;
    const g4BStartGate = new Promise<void>((r) => {
      releaseG4BStart = r;
    });

    const eng4BPrimary = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        async countInputTokensUpperBound(req) {
          if (req.runId === "r9-4b-g") {
            await g4BStartGate;
            return 40;
          }
          return 0;
        },
        stream(req) {
          if (req.runId === "r9-4b-p") {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              await p4BGate;
              yield { type: "text_delta", frameSeq: 2, text: "p4b-ok" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: 0,
                  uncachedInputTokens: 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  authoritative: true,
                },
              } as const;
            })();
          }
          if (req.runId === "r9-4b-c") {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              await c4BGate;
              yield { type: "text_delta", frameSeq: 2, text: "c4b-ok" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: 0,
                  uncachedInputTokens: 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  authoritative: true,
                },
              } as const;
            })();
          }
          // r9-4b-g
          return (async function* () {
            markG4BEnteredStream();
            yield { type: "turn_start", frameSeq: 1 } as const;
            await g4BStreamGate;
            yield { type: "text_delta", frameSeq: 2, text: "g4b-spent-40" } as const;
            yield {
              type: "turn_end",
              frameSeq: 3,
              stopReason: "end_turn",
              usage: {
                totalInputTokens: 40,
                uncachedInputTokens: 40,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 0,
                authoritative: true,
              },
            } as const;
          })();
        },
      },
      journal: new FileTransactionalJournal({ rootDir: jExtDir }),
      autoResumeParked: false,
    });

    const hP4B = await eng4BPrimary.open(
      "r9-4b-p",
      {
        target: TEST_TARGET,
        input: "p4b",
        maxOutputTokens: 0,
        governance: { budgetLease: shared4BLease },
        limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
      },
      "in-p4b",
    );
    const hC4B = await eng4BPrimary.spawnSubRun!(
      "r9-4b-p",
      {
        runId: "r9-4b-c",
        input: "c4b",
        budgetSlice: { maxTotalTokens: 100 },
      },
      "in-c4b",
    );
    const hG4B = await eng4BPrimary.spawnSubRun!(
      "r9-4b-c",
      {
        runId: "r9-4b-g",
        input: "g4b",
      },
      "in-g4b",
    );

    // Intercept the FIRST commitMultiRun on aux engine: right AFTER aux read C's subtree (= 0),
    // let G reserve 40 on disk!
    const jAuxReal = new FileTransactionalJournal({ rootDir: jExtDir });
    let injectedGReservation = false;
    const jAuxWrapped: JournalPort = {
      isDurable: jAuxReal.isDurable,
      authorityId: jAuxReal.authorityId,
      listUnverifiedWritersInDomain: jAuxReal.listUnverifiedWritersInDomain.bind(jAuxReal),
      admitStart: jAuxReal.admitStart.bind(jAuxReal),
      openRun: (i) => jAuxReal.openRun(i),
      append: (r, v, e, entries) => jAuxReal.append(r, v, e, entries),
      read: (r, v) => jAuxReal.read(r, v),
      snapshot: (r) => jAuxReal.snapshot(r),
      commitMultiRun: async (ops) => {
        if (!injectedGReservation) {
          injectedGReservation = true;
          releaseG4BStart();
          await g4BEnteredStream;
        }
        return jAuxReal.commitMultiRun(ops);
      },
    };
    const eng4BAux = createAgentEngine({
      modelPort: makeScriptedModelPort([]).port,
      journal: jAuxWrapped,
      autoResumeParked: false,
    });

    const det4B = await eng4BAux.detachSubRun!({
      transferId: "tx-r9-4b-ext-race",
      parentRunId: "r9-4b-p",
      childRunId: "r9-4b-c",
      controllerId: "ctrl-bg",
      backgroundLimits: { maxTotalTokens: 100 },
    });
    expect(det4B.detached).toBe(true);
    expect(det4B.transferredTokens).toBe(60);

    const p4BSnap = await jAuxReal.snapshot("r9-4b-p");
    const c4BSnap = await jAuxReal.snapshot("r9-4b-c");
    const p4BEv = p4BSnap?.facts.find(
      (f): f is Extract<FactEvent, { type: "subrun_detached_from_parent" }> =>
        f.type === "subrun_detached_from_parent" && f.transferId === "tx-r9-4b-ext-race",
    );
    const c4BEv = c4BSnap?.facts.find(
      (f): f is Extract<FactEvent, { type: "subrun_promoted_to_background" }> =>
        f.type === "subrun_promoted_to_background" && f.transferId === "tx-r9-4b-ext-race",
    );
    expect(p4BEv?.transferredTokens).toBe(60);
    expect(c4BEv?.transferredTokens).toBe(60);

    releaseG4BStream();
    releaseC4B();
    releaseP4B();
    await Promise.all([hG4B.waitForTerminal(), hC4B.waitForTerminal(), hP4B.waitForTerminal()]);
  }, 30_000);

  // ─── 48. R9 #6 (P0): Re-querying an Already-Committed Detach Reconciles Intermediate Control Facts ───

  it("R9 #6: re-querying a committed detach while version polling is paused reconciles later append_input(x) and cancel without skipping them", async () => {
    const run48Scenario = async (ctrlCmd: "append_input" | "cancel") => {
      const jDir = path.join(tmpDir, `journal-r9-6-${ctrlCmd}`);
      const jPrimaryReal = new FileTransactionalJournal({ rootDir: jDir });
      let peekPaused = true;
      let releasePeek!: () => void;
      const peekGate = new Promise<void>((r) => {
        releasePeek = r;
      });
      const jPrimary: JournalPort = {
        isDurable: jPrimaryReal.isDurable,
        authorityId: jPrimaryReal.authorityId,
        listUnverifiedWritersInDomain: jPrimaryReal.listUnverifiedWritersInDomain.bind(jPrimaryReal),
        admitStart: jPrimaryReal.admitStart.bind(jPrimaryReal),
      openRun: (i) => jPrimaryReal.openRun(i),
        append: (r, v, e, entries) => jPrimaryReal.append(r, v, e, entries),
        commitMultiRun: (ops) => jPrimaryReal.commitMultiRun(ops),
        claimRun: (r, ep) => jPrimaryReal.claimRun(r, ep),
        getCurrentWriterEpoch: (r) => jPrimaryReal.getCurrentWriterEpoch(r),
        getCommandReceipt: (r, c) => jPrimaryReal.getCommandReceipt(r, c),
        read: (r, v) => jPrimaryReal.read(r, v),
        snapshot: (r) => jPrimaryReal.snapshot(r),
        peekRunVersionHint: async (runId) => {
          if (peekPaused) {
            await peekGate;
          }
          return jPrimaryReal.peekRunVersionHint(runId);
        },
      };

      let releasePTurn1!: () => void;
      const pTurn1Gate = new Promise<void>((r) => {
        releasePTurn1 = r;
      });
      let markPTurn1Started!: () => void;
      const pTurn1Started = new Promise<void>((r) => {
        markPTurn1Started = r;
      });
      let releaseC!: () => void;
      const cGate = new Promise<void>((r) => {
        releaseC = r;
      });

      const pRequests: Parameters<ModelPort["stream"]>[0][] = [];
      const engPrimary = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          stream(req) {
            if (req.runId === `r9-6-p-${ctrlCmd}`) {
              pRequests.push(req);
              const callNo = pRequests.length;
              return (async function* () {
                if (callNo === 1) {
                  yield { type: "turn_start", frameSeq: 1 } as const;
                  yield { type: "text_delta", frameSeq: 2, text: "turn1" } as const;
                  markPTurn1Started();
                  await pTurn1Gate;
                  yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
                } else {
                  yield { type: "turn_start", frameSeq: 1 } as const;
                  yield { type: "text_delta", frameSeq: 2, text: "turn2-saw-x" } as const;
                  yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
                }
              })();
            }
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              await cGate;
              yield { type: "text_delta", frameSeq: 2, text: "c-done" } as const;
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
            })();
          },
        },
        journal: jPrimary,
        autoResumeParked: false,
      });

      const pId = `r9-6-p-${ctrlCmd}`;
      const cId = `r9-6-c-${ctrlCmd}`;
      const txId = `tx-r9-6-${ctrlCmd}`;
      const hP = await engPrimary.open(pId, { target: TEST_TARGET, input: "hello-p" }, "in-p");
      await pTurn1Started;
      const hC = await engPrimary.spawnSubRun!(pId, { runId: cId, input: "hello-c" }, "in-c");

      // Auxiliary engine detaches C, then submits append_input("x") or cancel to P while primary's
      // version poller is still paused!
      const jAux = new FileTransactionalJournal({ rootDir: jDir });
      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: jAux,
        autoResumeParked: false,
      });
      const detAux = await engAux.detachSubRun!({
        transferId: txId,
        parentRunId: pId,
        childRunId: cId,
        controllerId: "ctrl-bg",
      });
      expect(detAux.detached).toBe(true);

      if (ctrlCmd === "append_input") {
        const subRec = await engAux.submit(pId, "cmd-ext-x", {
          type: "append_input",
          parts: [{ type: "text", text: "x-from-aux" }],
        });
        expect(subRec.status).toBe("accepted_in_run");
      } else {
        const cancelRec = await engAux.submit(pId, "cmd-ext-cancel", {
          type: "cancel",
          reason: "aux-cancelled",
        });
        expect(cancelRec.status).toBe("consumed");
      }

      // Primary re-queries the SAME transferId BEFORE version polling resumes!
      const detPrimary = await engPrimary.detachSubRun!({
        transferId: txId,
        parentRunId: pId,
        childRunId: cId,
        controllerId: "ctrl-bg",
      });
      expect(detPrimary.detached).toBe(true);

      // Release version poller & Turn 1 stream.
      peekPaused = false;
      releasePeek();
      releasePTurn1();
      releaseC();

      const [pTerm] = await Promise.all([hP.waitForTerminal(), hC.waitForTerminal()]);
      const pDiskSnap = await jAux.snapshot(pId);

      if (ctrlCmd === "append_input") {
        expect(pRequests).toHaveLength(2);
        const turn2Texts = pRequests[1]!.messages
          .flatMap((m) => m.blocks)
          .map((b) => (b.type === "text" ? b.text : ""));
        expect(turn2Texts).toContain("x-from-aux");
        expect(pTerm.status).toBe("completed");
        expect(pTerm.unconsumedInputs).toHaveLength(0);
        expect((await jAux.getCommandReceipt(pId, "cmd-ext-x"))?.receipt.status).toBe("consumed");
      } else {
        expect(pTerm.status).toBe("cancelled");
        expect(pTerm.cancelAccepted).toBe(true);
        expect(pDiskSnap?.cancelAccepted).toBe(true);
        expect(pDiskSnap?.terminal?.status).toBe("cancelled");
        expect(pDiskSnap?.terminal?.cancelAccepted).toBe(true);
      }
    };

    await run48Scenario("append_input");
    await run48Scenario("cancel");
  }, 20_000);

});
