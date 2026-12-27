import { spawn } from "node:child_process";
import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const fsFaultHooks = vi.hoisted(() => ({
  link: undefined as
    | ((
        actual: typeof import("node:fs/promises").link,
        existingPath: Parameters<typeof import("node:fs/promises").link>[0],
        newPath: Parameters<typeof import("node:fs/promises").link>[1],
      ) => ReturnType<typeof import("node:fs/promises").link>)
    | undefined,
  open: undefined as
    | ((
        actual: typeof import("node:fs/promises").open,
        ...args: Parameters<typeof import("node:fs/promises").open>
      ) => ReturnType<typeof import("node:fs/promises").open>)
    | undefined,
  readFile: undefined as
    | ((
        actual: typeof import("node:fs/promises").readFile,
        ...args: Parameters<typeof import("node:fs/promises").readFile>
      ) => ReturnType<typeof import("node:fs/promises").readFile>)
    | undefined,
  readdir: undefined as
    | ((
        actual: typeof import("node:fs/promises").readdir,
        ...args: Parameters<typeof import("node:fs/promises").readdir>
      ) => ReturnType<typeof import("node:fs/promises").readdir>)
    | undefined,
  unlink: undefined as
    | ((
        actual: typeof import("node:fs/promises").unlink,
        targetPath: Parameters<typeof import("node:fs/promises").unlink>[0],
      ) => ReturnType<typeof import("node:fs/promises").unlink>)
    | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const link: typeof actual.link = (existingPath, newPath) =>
    fsFaultHooks.link
      ? fsFaultHooks.link(actual.link, existingPath, newPath)
      : actual.link(existingPath, newPath);
  const open: typeof actual.open = (...args) =>
    fsFaultHooks.open ? fsFaultHooks.open(actual.open, ...args) : actual.open(...args);
  const readFile = ((...args: Parameters<typeof actual.readFile>) =>
    fsFaultHooks.readFile
      ? fsFaultHooks.readFile(actual.readFile, ...args)
      : actual.readFile(...args)) as typeof actual.readFile;
  const readdir = ((...args: Parameters<typeof actual.readdir>) =>
    fsFaultHooks.readdir
      ? fsFaultHooks.readdir(actual.readdir, ...args)
      : actual.readdir(...args)) as typeof actual.readdir;
  const unlink: typeof actual.unlink = (targetPath) =>
    fsFaultHooks.unlink ? fsFaultHooks.unlink(actual.unlink, targetPath) : actual.unlink(targetPath);
  return {
    ...actual,
    link,
    open,
    readFile,
    readdir,
    unlink,
    default: {
      ...actual,
      link,
      open,
      readFile,
      readdir,
      unlink,
    },
  };
});
import {
  CrossAuthorityMigrationError,
  DefaultPolicyGate,
  FileArtifactSpillStore,
  FileTransactionalJournal,
  HierarchicalBudgetLease,
  IdempotencyConflictError,
  MemoryJournal,
  ResourceLockCoordinator,
  SharedBudgetLineageCoordinator,
  VersionConflictError,
  createAgentEngine,
  rootBudgetCoordStreamId,
  transferCoordStreamId,
  type BudgetLease,
  type EngineCommand,
  type EngineToolSpec,
  type FactEvent,
  type JournalPort,
  type JournalRecord,
  type ModelPort,
  type ModelStreamFrame,
  type ModelTargetDescriptor,
  type NotificationSlotTarget,
  type PolicyGate,
} from "../durable.js";
import {
  createCodeModeOrchestrationStrategy,
  createOnDemandToolSearchStrategy,
} from "../strategies.js";

async function finishParkedJobs(
  engine: ReturnType<typeof createAgentEngine>, journal: JournalPort, runId: string,
  jobIds: readonly string[], options: Parameters<typeof engine.resume>[1],
): Promise<void> {
  await vi.waitFor(async () => expect((await journal.snapshot(runId))?.parked).toBe(true), { timeout: 7000 });
  for (const jobId of jobIds) {
    await engine.submit(runId, `done-${jobId}`, {
      type: "external_job_result", jobId, outcome: { kind: "completed", content: `result-${jobId}` }, writerStopped: true,
    });
  }
  await engine.resume(runId, options);
}

const TEST_TARGET: ModelTargetDescriptor = {
  provider: "mock",
  endpoint: "https://mock.local",
  authDomain: "default",
  protocol: "openai-responses",
  model: "mock-model-1",
};

function untilCut<T>(cut: Promise<T>, run: { waitForTerminal(): Promise<{ status: string }> }) {
  return Promise.race([cut, run.waitForTerminal().then(terminal => {
    throw new Error(`Run ended before the selected cut (${terminal.status}).`);
  })]);
}

function makeScriptedModelPort(
  turns: readonly ((req: Parameters<ModelPort["stream"]>[0]) => AsyncIterable<ModelStreamFrame>)[],
  inputUpperBound?: number,
): { readonly port: ModelPort; readonly requests: Parameters<ModelPort["stream"]>[0][] } {
  const requests: Parameters<ModelPort["stream"]>[0][] = [];
  let idx = 0;
  const port: ModelPort = {
    ...(inputUpperBound !== undefined && { countInputTokensUpperBound: () => inputUpperBound }),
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

describe("Unit 2 (Part 2): Durable Journal Transactions, Slice Coordination, Lock Faults & Notification Bijection", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "zx-u2-engine-"));
  });

  afterEach(async () => {
    fsFaultHooks.link = undefined;
    fsFaultHooks.open = undefined;
    fsFaultHooks.readFile = undefined;
    fsFaultHooks.readdir = undefined;
    fsFaultHooks.unlink = undefined;
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  });

  // ─── 49. R9 Lock (P1): Fail Closed on Unsupported Hardlink, Live .init Preservation, Bounded EACCES Timeout ───

  it("R9 Lock: fails closed on ENOSYS without creating 0B lock, keeps live .init intact across 1.35s pause, and enforces bounded timeout on EACCES with nonexistent lockfile", async () => {
    // 49A: ENOSYS on fs.link MUST fail explicitly and create ZERO journal.lock / spill.lock!
    {
      const jEnosysDir = path.join(tmpDir, "journal-r9-lock-enosys");
      const sEnosysDir = path.join(tmpDir, "spill-r9-lock-enosys");
      fsFaultHooks.link = async (actualLink, existing, next) => {
        if (String(next).endsWith("journal.lock") || String(next).endsWith("spill.lock")) {
          const e = new Error("hardlink unsupported") as NodeJS.ErrnoException;
          e.code = "ENOSYS";
          throw e;
        }
        return actualLink(existing, next);
      };
      try {
        const jEnosys = new FileTransactionalJournal({ rootDir: jEnosysDir });
        await expect(
          jEnosys.openRun({
            runId: "r-enosys",
            inputId: "in-1",
            payloadDigest: "d1",
            writerEpoch: 1,
          }),
        ).rejects.toThrow(/ENOSYS|unsupported/iu);
        await expect(fs.stat(path.join(jEnosysDir, "journal.lock"))).rejects.toThrow();

        const sEnosys = new FileArtifactSpillStore({ rootDir: sEnosysDir });
        const payload = Buffer.from("abc", "utf8");
        await expect(
          sEnosys.writeSpill({
            chunks: [payload],
            totalBytes: payload.byteLength,
            sha256: crypto.createHash("sha256").update(payload).digest("hex"),
          }),
        ).rejects.toThrow(/ENOSYS|unsupported/iu);
        await expect(fs.stat(path.join(sEnosysDir, "spill.lock"))).rejects.toThrow();
      } finally {
        fsFaultHooks.link = undefined;
      }
    }

    // 49B: Live initializer paused 1,350ms before completing `.init` write stays 100% intact and succeeds!
    {
      const jPauseDir = path.join(tmpDir, "journal-r9-lock-live-init");
      const jA = new FileTransactionalJournal({ rootDir: jPauseDir });
      await jA.openRun({ runId: "r-init", inputId: "in-0", payloadDigest: "d0", writerEpoch: 1 });

      let delayedOnce = false;
      fsFaultHooks.open = async (actualOpen, ...args) => {
        const fh = await actualOpen(...args);
        if (!delayedOnce && String(args[0]).includes("journal.lock.init-")) {
          delayedOnce = true;
          const origWrite = fh.writeFile.bind(fh);
          fh.writeFile = (async (...wArgs: Parameters<typeof fh.writeFile>) => {
            await new Promise((r) => setTimeout(r, 1_350));
            return origWrite(...wArgs);
          }) as typeof fh.writeFile;
        }
        return fh;
      };
      try {
        const snap = await jA.snapshot("r-init");
        expect(delayedOnce).toBe(true);
        expect(snap?.runId).toBe("r-init");
      } finally {
        fsFaultHooks.open = undefined;
      }
    }

    // 49C: lockAcquireTimeoutMs=100 with 450ms EACCES on fs.link & nonexistent lockfile rejects in < 250ms!
    {
      const jAccDir = path.join(tmpDir, "journal-r9-lock-eacces");
      const sAccDir = path.join(tmpDir, "spill-r9-lock-eacces");
      let denyUntilMs = Date.now() + 450;
      fsFaultHooks.link = async (actualLink, existing, next) => {
        if (
          Date.now() < denyUntilMs &&
          (String(next).endsWith("journal.lock") || String(next).endsWith("spill.lock"))
        ) {
          const e = new Error("access denied") as NodeJS.ErrnoException;
          e.code = "EACCES";
          throw e;
        }
        return actualLink(existing, next);
      };
      try {
        const jAcc = new FileTransactionalJournal({
          rootDir: jAccDir,
          lockAcquireTimeoutMs: 100,
        });
        // An idle missing-run lookup must not create storage. Exercise the lock at writer admission.
        expect(await jAcc.snapshot("missing-run")).toBeUndefined();
        await expect(fs.stat(jAccDir)).rejects.toMatchObject({ code: "ENOENT" });
        const t0 = Date.now();
        await expect(jAcc.openRun({ runId: "missing-run", inputId: "in", payloadDigest: "d", writerEpoch: 1 }))
          .rejects.toThrow(/Timed out after 100ms/iu);
        expect(Date.now() - t0).toBeLessThan(250);
        await expect(fs.stat(path.join(jAccDir, "journal.lock"))).rejects.toMatchObject({ code: "ENOENT" });
        denyUntilMs = 0;
        expect(await jAcc.snapshot("missing-run")).toBeUndefined();

        denyUntilMs = Date.now() + 450;
        const sAcc = new FileArtifactSpillStore({
          rootDir: sAccDir,
          lockAcquireTimeoutMs: 100,
        });
        const payload = Buffer.from("xyz", "utf8");
        const t1 = Date.now();
        await expect(
          sAcc.writeSpill({
            chunks: [payload],
            totalBytes: payload.byteLength,
            sha256: crypto.createHash("sha256").update(payload).digest("hex"),
          }),
        ).rejects.toThrow(/Timed out after 100ms/iu);
        expect(Date.now() - t1).toBeLessThan(250);
      } finally {
        fsFaultHooks.link = undefined;
      }
    }
  }, 20_000);

  // ─── 50. R10 #4 (P0/P1): Post-Metering Live Lease Resolution, In-Tx PreDetach Cut, Fail-Closed Revoke Retry & Injective Slice Keys ───

  it("R10 #4: resolves live budgetLease after async metering (same & aux engine), freezes in-tx preDetachAttemptIds across 3 timings, and avoids transferId collisions", async () => {
    // 50A: Shared parent(500) -> C(100) -> G pauses in async countInputTokensUpperBound(80),
    //      C detaches 60 (BOTH same-engine AND aux-engine), then G finishes metering -> rejected pre-send (0 model calls)!
    for (const detachMode of ["same_engine", "aux_engine"] as const) {
      const jDir = path.join(tmpDir, `journal-r10-4a-${detachMode}`);
      const root50A = new HierarchicalBudgetLease({
        leaseId: `r10-4a-root-${detachMode}`,
        maxTotalTokens: 500,
        hardBudget: true,
      });
      let releaseP!: () => void;
      const pGate = new Promise<void>((r) => {
        releaseP = r;
      });
      let releaseC!: () => void;
      const cGate = new Promise<void>((r) => {
        releaseC = r;
      });
      let markGEnteredMetering!: () => void;
      const gEnteredMetering = new Promise<void>((r) => {
        markGEnteredMetering = r;
      });
      let releaseGMetering!: () => void;
      const gMeteringGate = new Promise<void>((r) => {
        releaseGMetering = r;
      });
      let gModelCalls = 0;

      const j50A = new FileTransactionalJournal({ rootDir: jDir });
      const engPrimary = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          async countInputTokensUpperBound(req) {
            if (req.runId === `r10-4a-g-${detachMode}`) {
              markGEnteredMetering();
              await gMeteringGate;
              return 80;
            }
            return 0;
          },
          stream(req) {
            if (req.runId === `r10-4a-g-${detachMode}`) {
              gModelCalls += 1;
            }
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              if (req.runId === `r10-4a-p-${detachMode}`) await pGate;
              if (req.runId === `r10-4a-c-${detachMode}`) await cGate;
              yield { type: "text_delta", frameSeq: 2, text: "ok" } as const;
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
        journal: j50A,
        autoResumeParked: false,
      });

      const pId = `r10-4a-p-${detachMode}`;
      const cId = `r10-4a-c-${detachMode}`;
      const gId = `r10-4a-g-${detachMode}`;
      const hP = await engPrimary.open(
        pId,
        {
          target: TEST_TARGET,
          input: "p",
          maxOutputTokens: 0,
          governance: { budgetLease: root50A },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p",
      );
      const hC = await engPrimary.spawnSubRun!(
        pId,
        { runId: cId, input: "c", budgetSlice: { maxTotalTokens: 100 } },
        "in-c",
      );
      const hG = await engPrimary.spawnSubRun!(cId, { runId: gId, input: "g" }, "in-g");
      await gEnteredMetering;

      const detacher =
        detachMode === "same_engine"
          ? engPrimary
          : createAgentEngine({
              modelPort: makeScriptedModelPort([]).port,
              journal: new FileTransactionalJournal({ rootDir: jDir }),
              autoResumeParked: false,
            });
      const det = await detacher.detachSubRun!({
        transferId: `tx-r10-4a-${detachMode}`,
        parentRunId: pId,
        childRunId: cId,
        controllerId: "ctrl-bg",
        backgroundLimits: { maxTotalTokens: 60 },
      });
      expect(det.detached).toBe(true);
      expect(det.transferredTokens).toBe(60);

      releaseGMetering();
      const tG = await hG.waitForTerminal();
      expect(gModelCalls).toBe(0);
      expect(tG.status).toBe("limit_exceeded");
      expect(tG.error?.code).toBe("budget_exceeded");
      expect(
        (
          await new SharedBudgetLineageCoordinator(j50A).inspectSharedBudgetHeadroom({
            rootLeaseId: `r10-4a-root-${detachMode}`,
            parentRunId: pId,
          })
        ).remainingTokens,
      ).toBe(440);

      releaseC();
      releaseP();
      await Promise.all([hC.waitForTerminal(), hP.waitForTerminal()]);
    }

    // 50B: Built-in root(500) -> C(100) -> G spends 30, C detaches 40 across all 3 timings:
    //      timing 1 (before prep) & timing 2 (between prep & commitMultiRun) => C's subsequent 40-token turn completes;
    //      timing 3 (after commitMultiRun) => C's subsequent 40-token turn rejects budget_exceeded!
    const runTiming50B = async (
      timing: "before_prep" | "between_prep_and_commit" | "after_commit",
    ) => {
      const jDir = path.join(tmpDir, `journal-r10-4b-${timing}`);
      const rootLease = new HierarchicalBudgetLease({
        leaseId: `r10-4b-root-${timing}`,
        maxTotalTokens: 500,
        hardBudget: true,
      });
      const parkTool: EngineToolSpec = {
        name: "park_wait_c",
        schema: { type: "object", properties: {}, additionalProperties: false },
        effectClass: "stateful_local",
        conflictDomain: "dom-c",
        execute: async () => ({ kind: "completed", content: "tool-ok", isError: false }),
      };
      const approvalGate = new DefaultPolicyGate({
        allowedTools: ["park_wait_c"],
        approvalRequiredTools: ["park_wait_c"],
      });

      let releaseP!: () => void;
      const pGate = new Promise<void>((r) => {
        releaseP = r;
      });
      let releaseGStart!: () => void;
      const gStartGate = new Promise<void>((r) => {
        releaseGStart = r;
      });
      const pId = `r10-4b-p-${timing}`;
      const cId = `r10-4b-c-${timing}`;
      const gId = `r10-4b-g-${timing}`;
      const jPrimary = new FileTransactionalJournal({ rootDir: jDir });
      const engPrimary = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          async countInputTokensUpperBound(req) {
            if (req.runId === gId) {
              await gStartGate;
              return 30;
            }
            return 0;
          },
          stream(req) {
            if (req.runId === pId) {
              return (async function* () {
                yield { type: "turn_start", frameSeq: 1 } as const;
                await pGate;
                yield { type: "text_delta", frameSeq: 2, text: "p-ok" } as const;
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
            if (req.runId === cId) {
              return (async function* () {
                yield { type: "turn_start", frameSeq: 1 } as const;
                yield {
                  type: "tool_call_start",
                  frameSeq: 2,
                  sourceIndex: 0,
                  providerCallId: "tc-park-c",
                  name: "park_wait_c",
                } as const;
                yield {
                  type: "tool_call_delta",
                  frameSeq: 3,
                  sourceIndex: 0,
                  providerCallId: "tc-park-c",
                  argsFragment: "{}",
                } as const;
                yield {
                  type: "tool_call_end",
                  frameSeq: 4,
                  sourceIndex: 0,
                  providerCallId: "tc-park-c",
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
            // gId spends 30 tokens
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "g-spent-30" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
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
          },
        },
        journal: jPrimary,
        defaultTools: [parkTool],
        autoResumeParked: false,
      });

      const hP = await engPrimary.open(
        pId,
        {
          target: TEST_TARGET,
          input: "p",
          maxOutputTokens: 0,
          tools: [parkTool],
          governance: { budgetLease: rootLease, policyGate: approvalGate },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p",
      );
      await engPrimary.spawnSubRun!(
        pId,
        {
          runId: cId,
          input: "c",
          budgetSlice: { maxTotalTokens: 100 },
        },
        "in-c",
      );
      const hG = await engPrimary.spawnSubRun!(cId, { runId: gId, input: "g" }, "in-g");
      // Wait for C to park cleanly on approval.
      for (let i = 0; i < 80; i++) {
        if ((await jPrimary.snapshot(cId))?.parked) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect((await jPrimary.snapshot(cId))?.parked).toBe(true);
      const pendingApprReqId = (await jPrimary.getParkedState(cId))!.pendingApprovals[0]!.ticket.requestId;

      if (timing === "before_prep") {
        releaseGStart();
        const tG = await hG.waitForTerminal();
        expect(tG.status).toBe("completed");
      }

      const jAuxReal = new FileTransactionalJournal({ rootDir: jDir });
      let injectedBetween = false;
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
          if (timing === "between_prep_and_commit" && !injectedBetween) {
            injectedBetween = true;
            releaseGStart();
            const tG = await hG.waitForTerminal();
            expect(tG.status).toBe("completed");
          }
          return jAuxReal.commitMultiRun(ops);
        },
      };
      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: jAuxWrapped,
        autoResumeParked: false,
      });

      const det = await engAux.detachSubRun!({
        transferId: `tx-r10-4b-${timing}`,
        parentRunId: pId,
        childRunId: cId,
        controllerId: "ctrl-bg",
        backgroundLimits: { maxTotalTokens: 40 },
      });
      expect(det.detached).toBe(true);
      expect(det.transferredTokens).toBe(40);

      if (timing === "after_commit") {
        releaseGStart();
        const tG = await hG.waitForTerminal();
        expect(tG.status).toBe("completed");
      }

      // Cold-resume C with approval denied so C runs its next model turn requiring 40 tokens!
      let cTurn2Calls = 0;
      const engCold = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          countInputTokensUpperBound: () => 40,
          stream() {
            cTurn2Calls += 1;
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "c-spent-40" } as const;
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
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        defaultTools: [parkTool],
        autoResumeParked: false,
      });
      await engCold.submit(cId, `cmd-approve-${timing}`, {
        type: "approval_decision",
        requestId: pendingApprReqId,
        approved: false,
        reason: "continue-without-tool",
      });
      const tC = await (
        await engCold.resume(cId, {
          governance: { policyGate: approvalGate },
        })
      ).waitForTerminal();

      releaseP();
      await hP.waitForTerminal();
      return { status: tC.status, errorCode: tC.error?.code, cTurn2Calls };
    };

    const resBefore = await runTiming50B("before_prep");
    expect(resBefore).toEqual({ status: "completed", errorCode: undefined, cTurn2Calls: 1 });
    const resBetween = await runTiming50B("between_prep_and_commit");
    expect(resBetween).toEqual({ status: "completed", errorCode: undefined, cTurn2Calls: 1 });
    const resAfter = await runTiming50B("after_commit");
    expect(resAfter).toEqual({
      status: "limit_exceeded",
      errorCode: "budget_exceeded",
      cTurn2Calls: 0,
    });

    // 50D: transferId="t" shrinks & retries to 60, then independent sibling detach with transferId="t:try-1"
    //      for 60 MUST NOT collide -> remaining shared headroom drops from 400 to 340!
    {
      const jDir = path.join(tmpDir, "journal-r10-4d-collision");
      const root50D = new HierarchicalBudgetLease({
        leaseId: "r10-4d-root",
        maxTotalTokens: 500,
        hardBudget: true,
      });
      let releaseHold!: () => void;
      const holdGate = new Promise<void>((r) => {
        releaseHold = r;
      });
      let releaseG1Start!: () => void;
      const g1StartGate = new Promise<void>((r) => {
        releaseG1Start = r;
      });
      let markG1Entered!: () => void;
      const g1Entered = new Promise<void>((r) => {
        markG1Entered = r;
      });
      const engPrimary = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          async countInputTokensUpperBound(req) {
            if (req.runId === "r10-4d-g1") {
              await g1StartGate;
              return 40;
            }
            return 0;
          },
          stream(req) {
            return (async function* () {
              if (req.runId === "r10-4d-g1") markG1Entered();
              yield { type: "turn_start", frameSeq: 1 } as const;
              await holdGate;
              yield {
                type: "turn_end",
                frameSeq: 2,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: req.runId === "r10-4d-g1" ? 40 : 0,
                  uncachedInputTokens: req.runId === "r10-4d-g1" ? 40 : 0,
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
        autoResumeParked: false,
      });

      const hP = await engPrimary.open(
        "r10-4d-p",
        {
          target: TEST_TARGET,
          input: "p",
          maxOutputTokens: 0,
          governance: { budgetLease: root50D },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p",
      );
      const hC1 = await engPrimary.spawnSubRun!(
        "r10-4d-p",
        { runId: "r10-4d-c1", input: "c1", budgetSlice: { maxTotalTokens: 100 } },
        "in-c1",
      );
      const hG1 = await engPrimary.spawnSubRun!(
        "r10-4d-c1",
        { runId: "r10-4d-g1", input: "g1" },
        "in-g1",
      );
      const hC2 = await engPrimary.spawnSubRun!(
        "r10-4d-p",
        { runId: "r10-4d-c2", input: "c2", budgetSlice: { maxTotalTokens: 100 } },
        "in-c2",
      );

      const jAuxReal = new FileTransactionalJournal({ rootDir: jDir });
      let injectedG1 = false;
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
          if (!injectedG1) {
            injectedG1 = true;
            releaseG1Start();
            await g1Entered;
          }
          return jAuxReal.commitMultiRun(ops);
        },
      };
      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: jAuxWrapped,
        autoResumeParked: false,
      });

      const det1 = await engAux.detachSubRun!({
        transferId: "t",
        parentRunId: "r10-4d-p",
        childRunId: "r10-4d-c1",
        controllerId: "ctrl-1",
        backgroundLimits: { maxTotalTokens: 100 },
      });
      expect(det1.detached).toBe(true);
      expect(det1.transferredTokens).toBe(60);
      expect(
        (
          await new SharedBudgetLineageCoordinator(jAuxReal).inspectSharedBudgetHeadroom({
            rootLeaseId: "r10-4d-root",
            parentRunId: "r10-4d-p",
          })
        ).remainingTokens,
      ).toBe(400);

      const det2 = await engAux.detachSubRun!({
        transferId: "t:try-1",
        parentRunId: "r10-4d-p",
        childRunId: "r10-4d-c2",
        controllerId: "ctrl-2",
        backgroundLimits: { maxTotalTokens: 60 },
      });
      expect(det2.detached).toBe(true);
      expect(det2.transferredTokens).toBe(60);
      expect(
        (
          await new SharedBudgetLineageCoordinator(jAuxReal).inspectSharedBudgetHeadroom({
            rootLeaseId: "r10-4d-root",
            parentRunId: "r10-4d-p",
          })
        ).remainingTokens,
      ).toBe(340);

      releaseHold();
      await Promise.all([
        hG1.waitForTerminal(),
        hC1.waitForTerminal(),
        hC2.waitForTerminal(),
        hP.waitForTerminal(),
      ]);
    }
  }, 40_000);

  // ─── 52. R10 #6 (P1): Strict Ascending & Deduplicated Active observe() Cursors Across Compaction & Concurrent Commits ───

  it("R10 #6: keeps active observe() cursors strictly ascending and deduplicated across compactRun and concurrent commits between snapshot() and read()", async () => {
    const run52 = async (mode: "compact_then_y" | "commit_y_between_snapshot_and_read") => {
      const jDir = path.join(tmpDir, `journal-r10-6-${mode}`);
      const jPrimaryReal = new FileTransactionalJournal({ rootDir: jDir });
      const jAux = new FileTransactionalJournal({ rootDir: jDir });
      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: jAux,
        autoResumeParked: false,
      });

      const pId = `r10-6-p-${mode}`;
      const cId = `r10-6-c-${mode}`;
      const txId = `tx-r10-6-${mode}`;

      // Suppress observer updates. A stalled hint would trigger an authoritative fallback.
      let peekPaused = true;
      let armMidReadInjection = false;
      let injectedMidReadY = false;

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
        snapshot: (r) => jPrimaryReal.snapshot(r),
        read: async (r, afterVer) => {
          if (
            mode === "commit_y_between_snapshot_and_read" &&
            armMidReadInjection &&
            !injectedMidReadY &&
            r === pId
          ) {
            injectedMidReadY = true;
            await engAux.submit(pId, "cmd-r10-6-y", {
              type: "append_input",
              parts: [{ type: "text", text: "y-mid-read" }],
            });
          }
          return jPrimaryReal.read(r, afterVer);
        },
        peekRunVersionHint: async (runId) => {
          if (peekPaused) return -1;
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
            if (req.runId === pId) {
              pRequests.push(req);
              const callNo = pRequests.length;
              return (async function* () {
                yield { type: "turn_start", frameSeq: 1 } as const;
                if (callNo === 1) {
                  yield { type: "text_delta", frameSeq: 2, text: "turn1" } as const;
                  markPTurn1Started();
                  await pTurn1Gate;
                } else {
                  yield { type: "text_delta", frameSeq: 2, text: "turn2-ok" } as const;
                }
                yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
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

      const hP = await engPrimary.open(pId, { target: TEST_TARGET, input: "hello-p" }, "in-p");
      await pTurn1Started;
      const hC = await engPrimary.spawnSubRun!(pId, { runId: cId, input: "hello-c" }, "in-c");

      // Start live active observe() cursors BEFORE aux commits!
      const liveFactVersions: number[] = [];
      const liveFactTypes: string[] = [];
      const liveObsDone = (async () => {
        for await (const env of engPrimary.observe(pId)) {
          if (env.event.channel === "fact") {
            liveFactVersions.push(env.event.version);
            liveFactTypes.push(`${env.event.version}:${env.event.type}`);
          }
        }
      })();

      const detAux = await engAux.detachSubRun!({
        transferId: txId,
        parentRunId: pId,
        childRunId: cId,
        controllerId: "ctrl-bg",
      });
      expect(detAux.detached).toBe(true);

      await engAux.submit(pId, "cmd-r10-6-x", {
        type: "append_input",
        parts: [{ type: "text", text: "x-before-compact" }],
      });
      if (mode === "compact_then_y") {
        await jAux.compactRun(pId);
        await engAux.submit(pId, "cmd-r10-6-y", {
          type: "append_input",
          parts: [{ type: "text", text: "y-after-compact" }],
        });
      } else {
        armMidReadInjection = true;
      }

      const detPrimary = await engPrimary.detachSubRun!({
        transferId: txId,
        parentRunId: pId,
        childRunId: cId,
        controllerId: "ctrl-bg",
      });
      expect(detPrimary.detached).toBe(true);
      if (mode === "commit_y_between_snapshot_and_read") {
        expect(injectedMidReadY).toBe(true);
      }

      peekPaused = false;
      releasePTurn1();
      releaseC();
      await Promise.all([hP.waitForTerminal(), hC.waitForTerminal(), liveObsDone]);

      // Verify strict monotonically increasing unique fact versions on active observe()!
      for (let i = 1; i < liveFactVersions.length; i++) {
        expect(liveFactVersions[i]!).toBeGreaterThan(liveFactVersions[i - 1]!);
      }
      expect(new Set(liveFactVersions).size).toBe(liveFactVersions.length);

      // Compare against a cold observe() on a fresh engine reading the same journal!
      const engCold = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });
      const coldFactTypes: string[] = [];
      for await (const env of engCold.observe(pId)) {
        if (env.event.channel === "fact") {
          coldFactTypes.push(`${env.event.version}:${env.event.type}`);
        }
      }
      expect(liveFactTypes).toEqual(coldFactTypes);

      // Verify both x and y were delivered to Turn 2!
      const turn2Texts = pRequests
        .slice(1)
        .flatMap((r) => r.messages)
        .flatMap((m) => m.blocks)
        .map((b) => (b.type === "text" ? b.text : ""));
      expect(turn2Texts).toContain("x-before-compact");
      expect(turn2Texts).toContain(
        mode === "compact_then_y" ? "y-after-compact" : "y-mid-read",
      );
    };

    await run52("compact_then_y");
    await run52("commit_y_between_snapshot_and_read");
  }, 25_000);

  // ─── 53. R10 Lock (P1): Post-Link Ownership Readback EIO Cleans Up / Releases Own Lock Token ───

  it("R10 Lock: cleans up / marks released own lock token after post-link readFile EIO so subsequent journal.snapshot and spillStore.prune succeed cleanly", async () => {
    // 53A: FileTransactionalJournal
    {
      const jDir = path.join(tmpDir, "journal-r10-lock-eio");
      const j = new FileTransactionalJournal({
        rootDir: jDir,
        lockAcquireTimeoutMs: 160,
      });
      await j.openRun({ runId: "r-eio", inputId: "in-1", payloadDigest: "d1", writerEpoch: 1 });

      let linkedOnce = false;
      let threwEioOnce = false;
      fsFaultHooks.link = async (actualLink, existing, next) => {
        const res = await actualLink(existing, next);
        if (!linkedOnce && String(next).endsWith("journal.lock")) {
          linkedOnce = true;
        }
        return res;
      };
      fsFaultHooks.readFile = async (actualReadFile, ...args) => {
        if (linkedOnce && !threwEioOnce && String(args[0]).endsWith("journal.lock")) {
          threwEioOnce = true;
          const e = new Error("injected post-link readFile EIO") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return actualReadFile(...args);
      };

      try {
        await expect(j.snapshot("r-eio")).rejects.toThrow(/EIO/iu);
        expect(linkedOnce).toBe(true);
        expect(threwEioOnce).toBe(true);

        // Next two calls on the same live host MUST succeed promptly and leave zero lockfile!
        for (let k = 0; k < 2; k++) {
          const t0 = Date.now();
          const snap = await j.snapshot("r-eio");
          expect(Date.now() - t0).toBeLessThan(140);
          expect(snap?.runId).toBe("r-eio");
        }
        await expect(fs.stat(path.join(jDir, "journal.lock"))).rejects.toThrow();
      } finally {
        fsFaultHooks.link = undefined;
        fsFaultHooks.readFile = undefined;
      }
    }

    // 53B: FileArtifactSpillStore
    {
      const sDir = path.join(tmpDir, "spill-r10-lock-eio");
      const store = new FileArtifactSpillStore({
        rootDir: sDir,
        lockAcquireTimeoutMs: 160,
      });
      const payload = Buffer.from("hello-spill-eio", "utf8");
      await store.writeSpill({
        chunks: [payload],
        totalBytes: payload.byteLength,
        sha256: crypto.createHash("sha256").update(payload).digest("hex"),
      });

      let linkedOnce = false;
      let threwEioOnce = false;
      fsFaultHooks.link = async (actualLink, existing, next) => {
        const res = await actualLink(existing, next);
        if (!linkedOnce && String(next).endsWith("spill.lock")) {
          linkedOnce = true;
        }
        return res;
      };
      fsFaultHooks.readFile = async (actualReadFile, ...args) => {
        if (linkedOnce && !threwEioOnce && String(args[0]).endsWith("spill.lock")) {
          threwEioOnce = true;
          const e = new Error("injected post-link spill readFile EIO") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return actualReadFile(...args);
      };

      try {
        await expect(store.prune()).rejects.toThrow(/EIO/iu);
        expect(linkedOnce).toBe(true);
        expect(threwEioOnce).toBe(true);

        for (let k = 0; k < 2; k++) {
          const t0 = Date.now();
          await store.prune();
          expect(Date.now() - t0).toBeLessThan(140);
        }
        await expect(fs.stat(path.join(sDir, "spill.lock"))).rejects.toThrow();
      } finally {
        fsFaultHooks.link = undefined;
        fsFaultHooks.readFile = undefined;
      }
    }
  }, 15_000);

  // Exercise the actual atomic boundary. Both the root allocation and the
  // run's unissued attempt must be present in that transaction.
  function reservationCut(
    journal: FileTransactionalJournal, scope: string, before: boolean, stop: () => Promise<void>,
  ): NonNullable<JournalPort["commitMultiRun"]> {
    let paused = false;
    return async operations => {
      const run = scope + "-g";
      const hold = operations.find(op => op.runId === run)?.entries.find(entry =>
        entry.kind === "budget_intent" && entry.status === "pending" && entry.undelivered);
      const pause = !paused && hold?.kind === "budget_intent";
      if (pause) {
        const payment = operations.find(op => typeof op.runId === "object" &&
          op.runId.coordinationId === "__coord__:root:" + scope + "-root")?.entries.find(e => e.kind === "coordination_state");
        expect(payment).toMatchObject({ doc: { attempts: {
          [hold.attemptId]: { runId: run, status: "reserved" },
        } } });
      }
      // A conflicting first submission hasn't reached the post-commit cut.
      if (pause && before) {
        paused = true;
        await stop();
      }
      await journal.commitMultiRun(operations);
      if (pause && !before) {
        paused = true;
        await stop();
      }
    };
  }

  // ─── 54. R11 #4 (P0): Post-Intent Lease Cutpoint, Self-Promotion Direct Check, Root-Budget PreDetach Inclusion & Cross-Instance External Slice Recovery ───

  it("R11 #4: enforces unified post-intent detach cutpoint (G and direct C) and includes root-budgets attempts in preDetachAttemptIds", async () => {
    // 54A-1: Shared root(500), C(100), G(80): pause G's `budget_intent(pending)` append AFTER
    //        metering & initial lease resolution, detach C(60), then release G's append -> G rejects
    //        pre-send (0 model calls, 0 spend, remaining root headroom === 440)!
    {
      const jDir = path.join(tmpDir, "journal-r11-4a1-post-intent");
      const jReal = new FileTransactionalJournal({ rootDir: jDir });
      const root54A1 = new HierarchicalBudgetLease({
        leaseId: "r11-4a1-root",
        maxTotalTokens: 500,
        hardBudget: true,
      });

      let markGPausedAtPendingAppend!: () => void;
      const gPausedAtPendingAppend = new Promise<void>((r) => {
        markGPausedAtPendingAppend = r;
      });
      let releaseGPendingAppend!: () => void;
      const gPendingAppendGate = new Promise<void>((r) => {
        releaseGPendingAppend = r;
      });

      const jPrimary: JournalPort = {
        isDurable: jReal.isDurable,
        authorityId: jReal.authorityId,
        listUnverifiedWritersInDomain: jReal.listUnverifiedWritersInDomain.bind(jReal),
        admitStart: jReal.admitStart.bind(jReal),
        openRun: (i) => jReal.openRun(i),
        append: jReal.append.bind(jReal),
        commitMultiRun: reservationCut(jReal, "r11-4a1", true, async () => {
          markGPausedAtPendingAppend();
          await gPendingAppendGate;
        }),
        claimRun: (r, ep) => jReal.claimRun(r, ep),
        getCurrentWriterEpoch: (r) => jReal.getCurrentWriterEpoch(r),
        getCommandReceipt: (r, c) => jReal.getCommandReceipt(r, c),
        read: (r, v) => jReal.read(r, v),
        snapshot: (r) => jReal.snapshot(r),
      };

      let releaseP!: () => void;
      const pGate = new Promise<void>((r) => {
        releaseP = r;
      });
      let releaseC!: () => void;
      const cGate = new Promise<void>((r) => {
        releaseC = r;
      });
      let gModelCalls = 0;

      const engPrimary = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          countInputTokensUpperBound: (req) => (req.runId === "r11-4a1-g" ? 80 : 0),
          stream(req) {
            if (req.runId === "r11-4a1-g") gModelCalls += 1;
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              if (req.runId === "r11-4a1-p") await pGate;
              if (req.runId === "r11-4a1-c") await cGate;
              yield { type: "text_delta", frameSeq: 2, text: "ok" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: req.runId === "r11-4a1-g" ? 80 : 0,
                  uncachedInputTokens: req.runId === "r11-4a1-g" ? 80 : 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  authoritative: true,
                },
              } as const;
            })();
          },
        },
        journal: jPrimary,
        autoResumeParked: false,
      });

      const hP = await engPrimary.open(
        "r11-4a1-p",
        {
          target: TEST_TARGET,
          input: "p",
          maxOutputTokens: 0,
          governance: { budgetLease: root54A1 },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p",
      );
      const hC = await engPrimary.spawnSubRun!(
        "r11-4a1-p",
        { runId: "r11-4a1-c", input: "c", budgetSlice: { maxTotalTokens: 100 } },
        "in-c",
      );
      const hG = await engPrimary.spawnSubRun!("r11-4a1-c", { runId: "r11-4a1-g", input: "g" }, "in-g");

      await gPausedAtPendingAppend;
      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });
      const det = await engAux.detachSubRun!({
        transferId: "tx-r11-4a1",
        parentRunId: "r11-4a1-p",
        childRunId: "r11-4a1-c",
        controllerId: "ctrl-bg",
        backgroundLimits: { maxTotalTokens: 60 },
      });
      expect(det.detached).toBe(true);
      expect(det.transferredTokens).toBe(60);

      releaseGPendingAppend();
      const tG = await hG.waitForTerminal();
      expect(gModelCalls).toBe(0);
      expect(tG.status).toBe("limit_exceeded");
      expect(tG.error?.code).toBe("budget_exceeded");
      expect(
        (
          await new SharedBudgetLineageCoordinator(jReal).inspectSharedBudgetHeadroom({
            rootLeaseId: "r11-4a1-root",
            parentRunId: "r11-4a1-p",
          })
        ).remainingTokens,
      ).toBe(440);

      releaseC();
      releaseP();
      await Promise.all([hC.waitForTerminal(), hP.waitForTerminal()]);
    }

    // 54A-2: Direct child C itself metering 80 (with primary peekRunVersionHint paused!) while
    //        primary vs aux engine detaches C(60) -> BOTH transfer 60 and BOTH make 0 model calls!
    for (const detachMode of ["same_engine", "aux_engine"] as const) {
      const jDir = path.join(tmpDir, `journal-r11-4a2-${detachMode}`);
      const jReal = new FileTransactionalJournal({ rootDir: jDir });
      const root54A2 = new HierarchicalBudgetLease({
        leaseId: `r11-4a2-root-${detachMode}`,
        maxTotalTokens: 500,
        hardBudget: true,
      });
      // Suppress observer updates. A stalled hint would trigger an authoritative fallback.
      let peekPaused = true;
      const jPrimary: JournalPort = {
        isDurable: jReal.isDurable,
        authorityId: jReal.authorityId,
        listUnverifiedWritersInDomain: jReal.listUnverifiedWritersInDomain.bind(jReal),
        admitStart: jReal.admitStart.bind(jReal),
      openRun: (i) => jReal.openRun(i),
        append: (r, v, e, entries) => jReal.append(r, v, e, entries),
        commitMultiRun: (ops) => jReal.commitMultiRun(ops),
        claimRun: (r, ep) => jReal.claimRun(r, ep),
        getCurrentWriterEpoch: (r) => jReal.getCurrentWriterEpoch(r),
        getCommandReceipt: (r, c) => jReal.getCommandReceipt(r, c),
        read: (r, v) => jReal.read(r, v),
        snapshot: (r) => jReal.snapshot(r),
        peekRunVersionHint: async (runId) => {
          if (peekPaused) return -1;
          return jReal.peekRunVersionHint(runId);
        },
      };

      let releaseP!: () => void;
      const pGate = new Promise<void>((r) => {
        releaseP = r;
      });
      let markCEnteredMetering!: () => void;
      const cEnteredMetering = new Promise<void>((r) => {
        markCEnteredMetering = r;
      });
      let releaseCMetering!: () => void;
      const cMeteringGate = new Promise<void>((r) => {
        releaseCMetering = r;
      });
      let cModelCalls = 0;

      const pId = `r11-4a2-p-${detachMode}`;
      const cId = `r11-4a2-c-${detachMode}`;
      const engPrimary = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          async countInputTokensUpperBound(req) {
            if (req.runId === cId) {
              markCEnteredMetering();
              await cMeteringGate;
              return 80;
            }
            return 0;
          },
          stream(req) {
            if (req.runId === cId) cModelCalls += 1;
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              if (req.runId === pId) await pGate;
              yield { type: "text_delta", frameSeq: 2, text: "ok" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: req.runId === cId ? 80 : 0,
                  uncachedInputTokens: req.runId === cId ? 80 : 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  authoritative: true,
                },
              } as const;
            })();
          },
        },
        journal: jPrimary,
        autoResumeParked: false,
      });

      const hP = await engPrimary.open(
        pId,
        {
          target: TEST_TARGET,
          input: "p",
          maxOutputTokens: 0,
          governance: { budgetLease: root54A2 },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p",
      );
      const hC = await engPrimary.spawnSubRun!(
        pId,
        { runId: cId, input: "c", budgetSlice: { maxTotalTokens: 100 } },
        "in-c",
      );
      await cEnteredMetering;

      const detacher =
        detachMode === "same_engine"
          ? engPrimary
          : createAgentEngine({
              modelPort: makeScriptedModelPort([]).port,
              journal: new FileTransactionalJournal({ rootDir: jDir }),
              autoResumeParked: false,
            });
      const det = await detacher.detachSubRun!({
        transferId: `tx-r11-4a2-${detachMode}`,
        parentRunId: pId,
        childRunId: cId,
        controllerId: "ctrl-bg",
        backgroundLimits: { maxTotalTokens: 60 },
      });
      expect(det.detached).toBe(true);
      expect(det.transferredTokens).toBe(60);

      // Keep peekPaused=true while C resumes from metering!
      releaseCMetering();
      const tC = await hC.waitForTerminal();
      expect(cModelCalls).toBe(0);
      expect(tC.status).toBe("limit_exceeded");
      expect(tC.error?.code).toBe("budget_exceeded");
      expect(
        (
          await new SharedBudgetLineageCoordinator(jReal).inspectSharedBudgetHeadroom({
            rootLeaseId: `r11-4a2-root-${detachMode}`,
            parentRunId: pId,
          })
        ).remainingTokens,
      ).toBe(440);

      peekPaused = false;
      releaseP();
      await hP.waitForTerminal();
    }

    // 54B: Built-in root(500), C(100), G(30): pause G after the root holds 30
    //      and before the run is allowed to dispatch the attempt. Detach
    //      C(40), let G finish 30 -> C's subsequent 40-token step MUST complete!
    {
      const jDir = path.join(tmpDir, "journal-r11-4b-root-ledger-cut");
      const jPrimaryReal = new FileTransactionalJournal({ rootDir: jDir });
      let markGRootReserved!: () => void;
      const gRootReserved = new Promise<void>((r) => {
        markGRootReserved = r;
      });
      let releaseGRootReturn!: () => void;
      const gRootReturnGate = new Promise<void>((r) => {
        releaseGRootReturn = r;
      });

      const jPrimary: JournalPort = {
        isDurable: jPrimaryReal.isDurable,
        authorityId: jPrimaryReal.authorityId,
        listUnverifiedWritersInDomain: jPrimaryReal.listUnverifiedWritersInDomain.bind(jPrimaryReal),
        admitStart: jPrimaryReal.admitStart.bind(jPrimaryReal),
        openRun: (i) => jPrimaryReal.openRun(i),
        append: jPrimaryReal.append.bind(jPrimaryReal),
        commitMultiRun: reservationCut(jPrimaryReal, "r11-4b", false, async () => {
          markGRootReserved();
          await gRootReturnGate;
        }),
        claimRun: (r, ep) => jPrimaryReal.claimRun(r, ep),
        getCurrentWriterEpoch: (r) => jPrimaryReal.getCurrentWriterEpoch(r),
        getCommandReceipt: (r, c) => jPrimaryReal.getCommandReceipt(r, c),
        read: (r, v) => jPrimaryReal.read(r, v),
        snapshot: (r) => jPrimaryReal.snapshot(r),
      };

      const rootLease = new HierarchicalBudgetLease({
        leaseId: "r11-4b-root",
        maxTotalTokens: 500,
        hardBudget: true,
      });
      const parkTool: EngineToolSpec = {
        name: "park_c_4b",
        schema: { type: "object", properties: {}, additionalProperties: false },
        effectClass: "stateful_local",
        conflictDomain: "dom-4b",
        execute: async () => ({ kind: "completed", content: "ok", isError: false }),
      };
      const approvalGate = new DefaultPolicyGate({
        allowedTools: ["park_c_4b"],
        approvalRequiredTools: ["park_c_4b"],
      });

      let releaseP!: () => void;
      const pGate = new Promise<void>((r) => {
        releaseP = r;
      });
      const engPrimary = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          countInputTokensUpperBound: (req) => (req.runId === "r11-4b-g" ? 30 : 0),
          stream(req) {
            if (req.runId === "r11-4b-p") {
              return (async function* () {
                yield { type: "turn_start", frameSeq: 1 } as const;
                await pGate;
                yield { type: "text_delta", frameSeq: 2, text: "p-ok" } as const;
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
            if (req.runId === "r11-4b-c") {
              return (async function* () {
                yield { type: "turn_start", frameSeq: 1 } as const;
                yield {
                  type: "tool_call_start",
                  frameSeq: 2,
                  sourceIndex: 0,
                  providerCallId: "tc-park-4b",
                  name: "park_c_4b",
                } as const;
                yield {
                  type: "tool_call_delta",
                  frameSeq: 3,
                  sourceIndex: 0,
                  providerCallId: "tc-park-4b",
                  argsFragment: "{}",
                } as const;
                yield {
                  type: "tool_call_end",
                  frameSeq: 4,
                  sourceIndex: 0,
                  providerCallId: "tc-park-4b",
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
              yield { type: "text_delta", frameSeq: 2, text: "g-30" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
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
          },
        },
        journal: jPrimary,
        defaultTools: [parkTool],
        autoResumeParked: false,
      });

      const hP = await engPrimary.open(
        "r11-4b-p",
        {
          target: TEST_TARGET,
          input: "p",
          maxOutputTokens: 0,
          tools: [parkTool],
          governance: { budgetLease: rootLease, policyGate: approvalGate },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p",
      );
      await engPrimary.spawnSubRun!(
        "r11-4b-p",
        { runId: "r11-4b-c", input: "c", budgetSlice: { maxTotalTokens: 100 } },
        "in-c",
      );
      const hG = await engPrimary.spawnSubRun!("r11-4b-c", { runId: "r11-4b-g", input: "g" }, "in-g");
      for (let i = 0; i < 80; i++) {
        if ((await jPrimaryReal.snapshot("r11-4b-c"))?.parked) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect((await jPrimaryReal.snapshot("r11-4b-c"))?.parked).toBe(true);
      const apprReqId = (await jPrimaryReal.getParkedState("r11-4b-c"))!.pendingApprovals[0]!.ticket
        .requestId;

      await gRootReserved;
      const attempts = Object.values((await jPrimaryReal.snapshot("r11-4b-g"))?.budgetIntents ?? {});
      expect(attempts).toMatchObject([{ status: "pending", undelivered: true, reservedTokens: 30 }]);
      expect(attempts.filter(entry => !entry.undelivered)).toHaveLength(0);

      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });
      const det = await engAux.detachSubRun!({
        transferId: "tx-r11-4b",
        parentRunId: "r11-4b-p",
        childRunId: "r11-4b-c",
        controllerId: "ctrl-bg",
        backgroundLimits: { maxTotalTokens: 40 },
      });
      expect(det.detached).toBe(true);
      expect(det.transferredTokens).toBe(40);

      releaseGRootReturn();
      const tG = await hG.waitForTerminal();
      expect(tG.status).toBe("completed");

      let cTurn2Calls = 0;
      const engCold = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          countInputTokensUpperBound: () => 40,
          stream() {
            cTurn2Calls += 1;
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "c-40-ok" } as const;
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
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        defaultTools: [parkTool],
        autoResumeParked: false,
      });
      await engCold.submit("r11-4b-c", "cmd-deny-4b", {
        type: "approval_decision",
        requestId: apprReqId,
        approved: false,
        reason: "continue",
      });
      const tC = await (
        await engCold.resume("r11-4b-c", { governance: { policyGate: approvalGate } })
      ).waitForTerminal();
      expect(tC.status).toBe("completed");
      expect(cTurn2Calls).toBe(1);

      releaseP();
      await hP.waitForTerminal();
    }
  }, 45_000);

  // ─── 56. R11 #6 (P1): Connected observe(runId, 0) Across Durable Park Never Skips Aux-Admitted Facts ───

  it("R11 #6: preserves exact cursor/version parity on connected observe(runId, 0) across durable park when aux engine admits x before primary admits y and resumes", async () => {
    for (const submitYOnPrimary of [true, false] as const) {
      const jDir = path.join(tmpDir, `journal-r11-6-parked-obs-${submitYOnPrimary ? "xy" : "xonly"}`);
      const jPrimary = new FileTransactionalJournal({ rootDir: jDir });
      const jAux = new FileTransactionalJournal({ rootDir: jDir });
      const bgTool: EngineToolSpec = {
        name: "park_bg_job",
        schema: { type: "object", properties: {}, additionalProperties: false },
        effectClass: "external",
        conflictDomain: "dom-obs",
        resolveResources: () => ["res:obs"],
        executionMode: "background_job",
        async execute(_args, ctx) {
          return {
            kind: "accepted",
            jobId: "obs-job-1",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:obs"],
            deadlineMs: Date.now() + 60_000,
            finalCommitEpochFenced: true,
          };
        },
      };

      const engPrimary = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: "tc-obs",
              name: "park_bg_job",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "tc-obs",
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: "tc-obs",
            } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "done-after-xy" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: jPrimary,
        defaultTools: [bgTool],
        autoResumeParked: false,
      });
      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: jAux,
        defaultTools: [bgTool],
        autoResumeParked: false,
      });

      const runId = `run-r11-6-${submitYOnPrimary ? "xy" : "xonly"}`;
      const h = await engPrimary.open(runId, { target: TEST_TARGET, input: "init", tools: [bgTool] }, "in-56");

      // Connected observer from run start!
      const liveObserved: string[] = [];
      const obsDone = (async () => {
        for await (const env of engPrimary.observe(runId, 0)) {
          if (env.event.channel === "fact") {
            liveObserved.push(`${env.cursor}:${env.event.version}:${env.event.type}`);
          }
        }
      })();

      for (let i = 0; i < 60; i++) {
        if ((await jPrimary.snapshot(runId))?.parked && engPrimary.getActiveDriverCount!() === 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect((await jPrimary.snapshot(runId))?.parked).toBe(true);

      // Aux engine admits x while parked!
      const recX = await engAux.submit(runId, "cmd-obs-x", {
        type: "append_input",
        parts: [{ type: "text", text: "input-x" }],
      });
      expect(recX.status).toBe("accepted_in_run");

      // Optionally Primary engine admits y while parked!
      if (submitYOnPrimary) {
        const recY = await engPrimary.submit(runId, "cmd-obs-y", {
          type: "append_input",
          parts: [{ type: "text", text: "input-y" }],
        });
        expect(recY.status).toBe("accepted_in_run");
      }

      // Complete external job & resume on Primary!
      await engPrimary.submit(runId, "cmd-obs-job-done", {
        type: "external_job_result",
        jobId: "obs-job-1",
        outcome: { kind: "completed", content: "job-ok", isError: false },
        writerStopped: true,
      });
      await engPrimary.resume(runId);
      const term = await h.waitForTerminal();
      await obsDone;
      expect(term.status).toBe("completed");

      const engCold = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });
      const coldObserved: string[] = [];
      for await (const env of engCold.observe(runId, 0)) {
        if (env.event.channel === "fact") {
          coldObserved.push(`${env.cursor}:${env.event.version}:${env.event.type}`);
        }
      }
      expect(liveObserved).toEqual(coldObserved);
    }
  }, 20_000);

  // ─── 57. R11 Lock (P1): Safe `.reclaim` Auxiliary Lock Handback on Single Unlink EIO & Dual Readback+Cleanup EIO ───

  it("R11 Lock: never wedges live host when .reclaim unlink hits single EIO or when post-link .reclaim readback + first cleanup both hit EIO", async () => {
    // 57A: Single EIO on normal release `unlink` of `.reclaim` on both FileTransactionalJournal & FileArtifactSpillStore!
    {
      const jDir = path.join(tmpDir, "journal-r11-reclaim-unlink-eio");
      const j = new FileTransactionalJournal({ rootDir: jDir, lockAcquireTimeoutMs: 160 });
      await j.openRun({ runId: "r-rec", inputId: "in-1", payloadDigest: "d1", writerEpoch: 1 });

      let injectedOnce = false;
      fsFaultHooks.unlink = async (actualUnlink, targetPath) => {
        if (!injectedOnce && String(targetPath).endsWith("journal.lock.reclaim")) {
          injectedOnce = true;
          const e = new Error("injected single reclaim unlink EIO") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return actualUnlink(targetPath);
      };
      try {
        expect((await j.snapshot("r-rec"))?.runId).toBe("r-rec");
        expect(injectedOnce).toBe(true);
        for (let k = 0; k < 3; k++) {
          const t0 = Date.now();
          expect((await j.snapshot("r-rec"))?.runId).toBe("r-rec");
          expect(Date.now() - t0).toBeLessThan(140);
        }
        await expect(fs.stat(path.join(jDir, "journal.lock"))).rejects.toThrow();
        await expect(fs.stat(path.join(jDir, "journal.lock.reclaim"))).rejects.toThrow();
      } finally {
        fsFaultHooks.unlink = undefined;
      }

      const sDir = path.join(tmpDir, "spill-r11-reclaim-unlink-eio");
      const store = new FileArtifactSpillStore({ rootDir: sDir, lockAcquireTimeoutMs: 160 });
      const payload = Buffer.from("spill-rec-eio", "utf8");
      await store.writeSpill({
        chunks: [payload],
        totalBytes: payload.byteLength,
        sha256: crypto.createHash("sha256").update(payload).digest("hex"),
      });

      let injectedSpillOnce = false;
      fsFaultHooks.unlink = async (actualUnlink, targetPath) => {
        if (!injectedSpillOnce && String(targetPath).endsWith("spill.lock.reclaim")) {
          injectedSpillOnce = true;
          const e = new Error("injected single spill reclaim unlink EIO") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return actualUnlink(targetPath);
      };
      try {
        await store.prune();
        expect(injectedSpillOnce).toBe(true);
        for (let k = 0; k < 3; k++) {
          const t0 = Date.now();
          await store.prune();
          expect(Date.now() - t0).toBeLessThan(140);
        }
        await expect(fs.stat(path.join(sDir, "spill.lock"))).rejects.toThrow();
        await expect(fs.stat(path.join(sDir, "spill.lock.reclaim"))).rejects.toThrow();
      } finally {
        fsFaultHooks.unlink = undefined;
      }
    }

    // 57B: Post-link `.reclaim` readback fails ONCE AND immediate first `.reclaim` unlink cleanup fails ONCE ->
    //      once faults clear, next two calls on BOTH stores succeed promptly with 0 leftover locks!
    {
      const jDir = path.join(tmpDir, "journal-r11-reclaim-dual-eio");
      const j = new FileTransactionalJournal({ rootDir: jDir, lockAcquireTimeoutMs: 160 });
      await j.openRun({ runId: "r-dual", inputId: "in-1", payloadDigest: "d1", writerEpoch: 1 });

      let linkedReclaim = false;
      let failedReadOnce = false;
      let failedUnlinkOnce = false;
      fsFaultHooks.link = async (actualLink, existing, next) => {
        const res = await actualLink(existing, next);
        if (!linkedReclaim && String(next).endsWith("journal.lock.reclaim")) {
          linkedReclaim = true;
        }
        return res;
      };
      fsFaultHooks.readFile = async (actualReadFile, ...args) => {
        if (linkedReclaim && !failedReadOnce && String(args[0]).endsWith("journal.lock.reclaim")) {
          failedReadOnce = true;
          const e = new Error("injected reclaim readback EIO") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return actualReadFile(...args);
      };
      fsFaultHooks.unlink = async (actualUnlink, targetPath) => {
        if (failedReadOnce && !failedUnlinkOnce && String(targetPath).endsWith("journal.lock.reclaim")) {
          failedUnlinkOnce = true;
          const e = new Error("injected reclaim first cleanup unlink EIO") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return actualUnlink(targetPath);
      };
      try {
        await j.snapshot("r-dual");
        expect(failedReadOnce).toBe(true);
        expect(failedUnlinkOnce).toBe(true);
      } finally {
        fsFaultHooks.link = undefined;
        fsFaultHooks.readFile = undefined;
        fsFaultHooks.unlink = undefined;
      }
      for (let k = 0; k < 2; k++) {
        const t0 = Date.now();
        expect((await j.snapshot("r-dual"))?.runId).toBe("r-dual");
        expect(Date.now() - t0).toBeLessThan(140);
      }
      await expect(fs.stat(path.join(jDir, "journal.lock"))).rejects.toThrow();
      await expect(fs.stat(path.join(jDir, "journal.lock.reclaim"))).rejects.toThrow();

      const sDir = path.join(tmpDir, "spill-r11-reclaim-dual-eio");
      const store = new FileArtifactSpillStore({ rootDir: sDir, lockAcquireTimeoutMs: 160 });
      const payload = Buffer.from("spill-dual-eio", "utf8");
      await store.writeSpill({
        chunks: [payload],
        totalBytes: payload.byteLength,
        sha256: crypto.createHash("sha256").update(payload).digest("hex"),
      });

      let linkedSpillReclaim = false;
      let failedSpillReadOnce = false;
      let failedSpillUnlinkOnce = false;
      fsFaultHooks.link = async (actualLink, existing, next) => {
        const res = await actualLink(existing, next);
        if (!linkedSpillReclaim && String(next).endsWith("spill.lock.reclaim")) {
          linkedSpillReclaim = true;
        }
        return res;
      };
      fsFaultHooks.readFile = async (actualReadFile, ...args) => {
        if (
          linkedSpillReclaim &&
          !failedSpillReadOnce &&
          String(args[0]).endsWith("spill.lock.reclaim")
        ) {
          failedSpillReadOnce = true;
          const e = new Error("injected spill reclaim readback EIO") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return actualReadFile(...args);
      };
      fsFaultHooks.unlink = async (actualUnlink, targetPath) => {
        if (
          failedSpillReadOnce &&
          !failedSpillUnlinkOnce &&
          String(targetPath).endsWith("spill.lock.reclaim")
        ) {
          failedSpillUnlinkOnce = true;
          const e = new Error("injected spill reclaim first cleanup unlink EIO") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return actualUnlink(targetPath);
      };
      try {
        await store.prune();
        expect(failedSpillReadOnce).toBe(true);
        expect(failedSpillUnlinkOnce).toBe(true);
      } finally {
        fsFaultHooks.link = undefined;
        fsFaultHooks.readFile = undefined;
        fsFaultHooks.unlink = undefined;
      }
      for (let k = 0; k < 2; k++) {
        const t0 = Date.now();
        await store.prune();
        expect(Date.now() - t0).toBeLessThan(140);
      }
      await expect(fs.stat(path.join(sDir, "spill.lock"))).rejects.toThrow();
      await expect(fs.stat(path.join(sDir, "spill.lock.reclaim"))).rejects.toThrow();
    }
  }, 20_000);

  // ─── 58. R12 #4 (P0): Pre-Detach Lease Preservation, Strict Lineage Read, Concurrent CAS Takeover, Pair Isolation & Zero-Tombstone Compaction ───

  it("R12 #4: preserves pre-detach lease on hot rehome, retries/fails-closed on lineage EIO, serializes concurrent pair collisions, rejects external detach pre-reserve, and preserves compacted idempotency", async () => {
    const makeTrackingExternalLease = (maxTotalTokens: number) => {
      const reservedByAttempt = new Map<string, number>();
      const revokedAttempts = new Set<string>();
      const settledByAttempt = new Map<string, number>();
      let sliceReserveCalls = 0;
      const totalReserved = () => [...reservedByAttempt.values()].reduce((a, b) => a + b, 0);
      const totalConsumed = () => [...settledByAttempt.values()].reduce((a, b) => a + b, 0);
      const lease: BudgetLease = {
        async reserve(req) {
          if (req.runId !== "r12-ext-p" && req.runId !== "r12-ext-c") sliceReserveCalls += 1;
          if (settledByAttempt.has(req.attemptId)) {
            return { granted: true, reservedTokens: settledByAttempt.get(req.attemptId)! };
          }
          if (revokedAttempts.has(req.attemptId)) {
            return { granted: false, reason: "budget_exceeded", reservedTokens: 0 };
          }
          const existing = reservedByAttempt.get(req.attemptId);
          if (existing !== undefined) {
            return {
              granted: true,
              reservedTokens: existing,
              revoke: async () => {
                reservedByAttempt.delete(req.attemptId);
                revokedAttempts.add(req.attemptId);
              },
            };
          }
          const need = Math.ceil(req.estimatedInputTokens + req.effectiveMaxOutputTokens);
          if (totalReserved() + totalConsumed() + need > maxTotalTokens) {
            return { granted: false, reason: "budget_exceeded", reservedTokens: 0 };
          }
          reservedByAttempt.set(req.attemptId, need);
          return {
            granted: true,
            reservedTokens: need,
            revoke: async () => {
              reservedByAttempt.delete(req.attemptId);
              revokedAttempts.add(req.attemptId);
            },
          };
        },
        async settle(input) {
          reservedByAttempt.delete(input.attemptId);
          const actual = input.usage
            ? input.usage.totalInputTokens + input.usage.outputTokens
            : 0;
          settledByAttempt.set(input.attemptId, actual);
        },
        async releaseUndelivered(attemptId) {
          reservedByAttempt.delete(attemptId);
          revokedAttempts.add(attemptId);
        },
        snapshot() {
          return {
            maxTotalTokens,
            hardBudget: true,
            consumedTokens: totalConsumed(),
            reservedPendingTokens: totalReserved(),
            consumedCostMicros: 0,
            reservedPendingCostMicros: 0,
          };
        },
      };
      return {
        lease,
        getSliceReserveCalls: () => sliceReserveCalls,
        totalHold: () => totalReserved() + totalConsumed(),
      };
    };

    // 58A-1: G's budget_intent(pending, 80) commits to disk FIRST, return to G is paused while
    //        primary engine detaches C (stamping G in preDetachAttemptIds, transferring 20, and
    //        hot-rehoming G's ctx.budgetLease to detached:c(20)). Releasing G MUST use G's
    //        preserved pre-detach lease (consuming 80), and C spends its 20 post-detach slice!
    {
      const jDir = path.join(tmpDir, "journal-r12-4a1-predetach-lease");
      const jReal = new FileTransactionalJournal({ rootDir: jDir });
      const root58A1 = new HierarchicalBudgetLease({
        leaseId: "r12-4a1-root",
        maxTotalTokens: 500,
        hardBudget: true,
      });

      let markGPendingCommitted!: () => void;
      const gPendingCommitted = new Promise<void>((r) => {
        markGPendingCommitted = r;
      });
      let releaseGPendingReturn!: () => void;
      const gPendingReturnGate = new Promise<void>((r) => {
        releaseGPendingReturn = r;
      });

      const jPrimary: JournalPort = {
        isDurable: jReal.isDurable,
        authorityId: jReal.authorityId,
        listUnverifiedWritersInDomain: jReal.listUnverifiedWritersInDomain.bind(jReal),
        admitStart: jReal.admitStart.bind(jReal),
        openRun: (i) => jReal.openRun(i),
        append: jReal.append.bind(jReal),
        commitMultiRun: reservationCut(jReal, "r12-4a1", false, async () => {
          markGPendingCommitted();
          await gPendingReturnGate;
        }),
        claimRun: (r, ep) => jReal.claimRun(r, ep),
        getCurrentWriterEpoch: (r) => jReal.getCurrentWriterEpoch(r),
        getCommandReceipt: (r, c) => jReal.getCommandReceipt(r, c),
        read: (r, v) => jReal.read(r, v),
        snapshot: (r) => jReal.snapshot(r),
      };

      let releaseP!: () => void;
      const pGate = new Promise<void>((r) => {
        releaseP = r;
      });
      let releaseCTool!: () => void;
      const cToolGate = new Promise<void>((r) => {
        releaseCTool = r;
      });
      let cTurnCount = 0;
      let gModelCalls = 0;

      const waitTool: EngineToolSpec = {
        name: "wait_c_4a1",
        schema: { type: "object", properties: {}, additionalProperties: false },
        effectClass: "pure_read",
        conflictDomain: "dom-4a1",
        async execute() {
          await cToolGate;
          return { kind: "completed", content: "tool-done", isError: false };
        },
      };

      const engPrimary = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          countInputTokensUpperBound: (req) => {
            if (req.runId === "r12-4a1-g") return 80;
            if (req.runId === "r12-4a1-c") return cTurnCount === 0 ? 0 : 20;
            return 0;
          },
          stream(req) {
            if (req.runId === "r12-4a1-p") {
              return (async function* () {
                yield { type: "turn_start", frameSeq: 1 } as const;
                await pGate;
                yield { type: "text_delta", frameSeq: 2, text: "p-ok" } as const;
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
            if (req.runId === "r12-4a1-c") {
              cTurnCount += 1;
              if (cTurnCount === 1) {
                return (async function* () {
                  yield { type: "turn_start", frameSeq: 1 } as const;
                  yield {
                    type: "tool_call_start",
                    frameSeq: 2,
                    sourceIndex: 0,
                    providerCallId: "tc-wait-c",
                    name: "wait_c_4a1",
                  } as const;
                  yield {
                    type: "tool_call_delta",
                    frameSeq: 3,
                    sourceIndex: 0,
                    providerCallId: "tc-wait-c",
                    argsFragment: "{}",
                  } as const;
                  yield {
                    type: "tool_call_end",
                    frameSeq: 4,
                    sourceIndex: 0,
                    providerCallId: "tc-wait-c",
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
                yield { type: "text_delta", frameSeq: 2, text: "c-20-ok" } as const;
                yield {
                  type: "turn_end",
                  frameSeq: 3,
                  stopReason: "end_turn",
                  usage: {
                    totalInputTokens: 20,
                    uncachedInputTokens: 20,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0,
                    outputTokens: 0,
                    authoritative: true,
                  },
                } as const;
              })();
            }
            gModelCalls += 1;
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "g-80-ok" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: 80,
                  uncachedInputTokens: 80,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  authoritative: true,
                },
              } as const;
            })();
          },
        },
        journal: jPrimary,
        autoResumeParked: false,
      });

      const hP = await engPrimary.open(
        "r12-4a1-p",
        {
          target: TEST_TARGET,
          input: "p",
          maxOutputTokens: 0,
          tools: [waitTool],
          governance: { budgetLease: root58A1 },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p",
      );
      const hC = await engPrimary.spawnSubRun!(
        "r12-4a1-p",
        { runId: "r12-4a1-c", input: "c", budgetSlice: { maxTotalTokens: 100 } },
        "in-c",
      );
      const hG = await engPrimary.spawnSubRun!("r12-4a1-c", { runId: "r12-4a1-g", input: "g" }, "in-g");

      await gPendingCommitted;
      // Primary engine detaches C -> stamps G in preDetachAttemptIds, transfers remaining 20, hot-rehomes G!
      const det = await engPrimary.detachSubRun!({
        transferId: "tx-r12-4a1",
        parentRunId: "r12-4a1-p",
        childRunId: "r12-4a1-c",
        controllerId: "ctrl-bg",
        backgroundLimits: { maxTotalTokens: 100 },
      });
      expect(det.detached).toBe(true);
      expect(det.transferredTokens).toBe(20);

      releaseGPendingReturn();
      const tG = await hG.waitForTerminal();
      expect(tG.status).toBe("completed");
      expect(gModelCalls).toBe(1);

      releaseCTool();
      const tC = await hC.waitForTerminal();
      expect(tC.status).toBe("completed");
      expect(cTurnCount).toBe(2);
      expect(
        (
          await new SharedBudgetLineageCoordinator(jReal).inspectSharedBudgetHeadroom({
            rootLeaseId: "r12-4a1-root",
            parentRunId: "r12-4a1-p",
          })
        ).remainingTokens,
      ).toBe(400); // 500 - 80(G consumed) - 20(C detached slice)

      releaseP();
      await hP.waitForTerminal();
    }

    // 58A-2: Single transient EIO on journal.snapshot(C) inside resolveLiveAttemptBudgetLease retries
    //        and rejects G pre-send (0 model calls, 0 spend); persistent EIO fails closed pre-reserve/pre-send!
    for (const faultMode of ["single_eio", "persistent_eio"] as const) {
      const jDir = path.join(tmpDir, `journal-r12-4a2-${faultMode}`);
      const jReal = new FileTransactionalJournal({ rootDir: jDir });
      const root58A2 = new HierarchicalBudgetLease({
        leaseId: `r12-4a2-root-${faultMode}`,
        maxTotalTokens: 500,
        hardBudget: true,
      });
      const pId = `r12-4a2-p-${faultMode}`;
      const cId = `r12-4a2-c-${faultMode}`;
      const gId = `r12-4a2-g-${faultMode}`;

      // Suppress observer updates. A stalled hint would trigger an authoritative fallback.
      let peekPaused = true;
      let markGMetering!: () => void;
      const gMetering = new Promise<void>((r) => {
        markGMetering = r;
      });
      let releaseGMetering!: () => void;
      const gMeteringGate = new Promise<void>((r) => {
        releaseGMetering = r;
      });
      let eioRemaining = 0;

      const jPrimary: JournalPort = {
        isDurable: jReal.isDurable,
        authorityId: jReal.authorityId,
        listUnverifiedWritersInDomain: jReal.listUnverifiedWritersInDomain.bind(jReal),
        admitStart: jReal.admitStart.bind(jReal),
      openRun: (i) => jReal.openRun(i),
        append: (r, v, e, entries) => jReal.append(r, v, e, entries),
        commitMultiRun: (ops) => jReal.commitMultiRun(ops),
        claimRun: (r, ep) => jReal.claimRun(r, ep),
        getCurrentWriterEpoch: (r) => jReal.getCurrentWriterEpoch(r),
        getCommandReceipt: (r, c) => jReal.getCommandReceipt(r, c),
        read: (r, v) => jReal.read(r, v),
        snapshot: async (r) => {
          if (r === cId && eioRemaining > 0) {
            eioRemaining -= 1;
            const err = new Error("injected snapshot EIO") as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          }
          return jReal.snapshot(r);
        },
        peekRunVersionHint: async (runId) => {
          if (peekPaused) return -1;
          return jReal.peekRunVersionHint(runId);
        },
      };

      let releaseHold!: () => void;
      const holdGate = new Promise<void>((r) => {
        releaseHold = r;
      });
      let gModelCalls = 0;

      const engPrimary = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          async countInputTokensUpperBound(req) {
            if (req.runId === gId) {
              markGMetering();
              await gMeteringGate;
              return 80;
            }
            return 0;
          },
          stream(req) {
            if (req.runId === gId) gModelCalls += 1;
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              if (req.runId === pId || req.runId === cId) await holdGate;
              yield { type: "text_delta", frameSeq: 2, text: "ok" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: req.runId === gId ? 80 : 0,
                  uncachedInputTokens: req.runId === gId ? 80 : 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  authoritative: true,
                },
              } as const;
            })();
          },
        },
        journal: jPrimary,
        autoResumeParked: false,
      });

      const hP = await engPrimary.open(
        pId,
        {
          target: TEST_TARGET,
          input: "p",
          maxOutputTokens: 0,
          governance: { budgetLease: root58A2 },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p",
      );
      const hC = await engPrimary.spawnSubRun!(
        pId,
        { runId: cId, input: "c", budgetSlice: { maxTotalTokens: 100 } },
        "in-c",
      );
      const hG = await engPrimary.spawnSubRun!(cId, { runId: gId, input: "g" }, "in-g");
      await gMetering;

      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });
      const det = await engAux.detachSubRun!({
        transferId: `tx-r12-4a2-${faultMode}`,
        parentRunId: pId,
        childRunId: cId,
        controllerId: "ctrl-bg",
        backgroundLimits: { maxTotalTokens: 60 },
      });
      expect(det.detached).toBe(true);
      expect(det.transferredTokens).toBe(60);

      // Arm EIO on primary's snapshot(C), then release G!
      eioRemaining = faultMode === "single_eio" ? 1 : 99;
      releaseGMetering();
      const tG = await hG.waitForTerminal();
      expect(gModelCalls).toBe(0);
      expect(
        (
          await new SharedBudgetLineageCoordinator(jReal).inspectSharedBudgetHeadroom({
            rootLeaseId: `r12-4a2-root-${faultMode}`,
            parentRunId: pId,
          })
        ).remainingTokens,
      ).toBe(440);
      if (faultMode === "single_eio") {
        expect(tG.status).toBe("limit_exceeded");
        expect(tG.error?.code).toBe("budget_exceeded");
      } else {
        expect(tG.status).toBe("failed");
        const gSnap = await jReal.snapshot(gId);
        const stillPendingOrReserved = Object.values(gSnap?.budgetIntents ?? {}).filter(
          (bi) => bi.status === "pending" || bi.status === "reserved",
        );
        expect(stillPendingOrReserved).toHaveLength(0);
      }

      eioRemaining = 0;
      peekPaused = false;
      releaseHold();
      await Promise.all([hC.waitForTerminal(), hP.waitForTerminal()]);
    }

    // 58B-2: Two DIFFERENT (parent, child) pairs concurrently calling detachSubRun with the SAME
    //        transferId on same authority + shared root budget -> AT MOST ONE commits, the other
    //        rejects with IdempotencyConflictError, and remaining headroom === 440!
    {
      const jDir = path.join(tmpDir, "journal-r12-4b2-diff-pairs");
      const jCheck = new FileTransactionalJournal({ rootDir: jDir });
      const root58B2 = new HierarchicalBudgetLease({
        leaseId: "r12-4b2-root",
        maxTotalTokens: 500,
        hardBudget: true,
      });
      let releaseHold!: () => void;
      const holdGate = new Promise<void>((r) => {
        releaseHold = r;
      });
      const engPrimary = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          countInputTokensUpperBound: () => 0,
          stream() {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              await holdGate;
              yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
            })();
          },
        },
        journal: jCheck,
        autoResumeParked: false,
      });

      const hP1 = await engPrimary.open(
        "r12-4b2-p1",
        {
          target: TEST_TARGET,
          input: "p1",
          maxOutputTokens: 0,
          governance: { budgetLease: root58B2 },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p1",
      );
      const hC1 = await engPrimary.spawnSubRun!(
        "r12-4b2-p1",
        { runId: "r12-4b2-c1", input: "c1", budgetSlice: { maxTotalTokens: 100 } },
        "in-c1",
      );
      const hP2 = await engPrimary.open(
        "r12-4b2-p2",
        {
          target: TEST_TARGET,
          input: "p2",
          maxOutputTokens: 0,
          governance: { budgetLease: root58B2 },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p2",
      );
      const hC2 = await engPrimary.spawnSubRun!(
        "r12-4b2-p2",
        { runId: "r12-4b2-c2", input: "c2", budgetSlice: { maxTotalTokens: 100 } },
        "in-c2",
      );

      let seenCommitCount = 0;
      let releaseBoth!: () => void;
      const bothReadyGate = new Promise<void>((r) => {
        releaseBoth = r;
      });
      const makeBarrierJournal = (): JournalPort => {
        const jReal = new FileTransactionalJournal({ rootDir: jDir });
        let hitOnce = false;
        return {
          isDurable: jReal.isDurable,
          authorityId: jReal.authorityId,
          listUnverifiedWritersInDomain: jReal.listUnverifiedWritersInDomain.bind(jReal),
          admitStart: jReal.admitStart.bind(jReal),
      openRun: (i) => jReal.openRun(i),
          append: (r, v, e, entries) => jReal.append(r, v, e, entries),
          commitMultiRun: async (ops) => {
            if (!hitOnce) {
              hitOnce = true;
              seenCommitCount += 1;
              if (seenCommitCount === 2) releaseBoth();
              await bothReadyGate;
            }
            return jReal.commitMultiRun(ops);
          },
          read: (r, v) => jReal.read(r, v),
          snapshot: (r) => jReal.snapshot(r),
        };
      };

      const engA = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: makeBarrierJournal(),
        autoResumeParked: false,
      });
      const engB = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: makeBarrierJournal(),
        autoResumeParked: false,
      });

      const [resA, resB] = await Promise.allSettled([
        engA.detachSubRun!({
          transferId: "tx-r12-4b2-shared-id",
          parentRunId: "r12-4b2-p1",
          childRunId: "r12-4b2-c1",
          controllerId: "ctrl-a",
          backgroundLimits: { maxTotalTokens: 60 },
        }),
        engB.detachSubRun!({
          transferId: "tx-r12-4b2-shared-id",
          parentRunId: "r12-4b2-p2",
          childRunId: "r12-4b2-c2",
          controllerId: "ctrl-b",
          backgroundLimits: { maxTotalTokens: 60 },
        }),
      ]);

      const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
      const rejected = [resA, resB].filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toBeInstanceOf(IdempotencyConflictError);
      expect(
        (
          await new SharedBudgetLineageCoordinator(jCheck).inspectSharedBudgetHeadroom({
            rootLeaseId: "r12-4b2-root",
            parentRunId: "r12-4b2-p1",
          })
        ).remainingTokens,
      ).toBe(440);

      releaseHold();
      await Promise.all([
        hC1.waitForTerminal(),
        hP1.waitForTerminal(),
        hC2.waitForTerminal(),
        hP2.waitForTerminal(),
      ]);
    }

    // 58B-3: (i) Independent external BudgetLease rejects uncommitted detachSubRun pre-reserve with
    //            CrossAuthorityMigrationError (0 external slice reservations);
    //        (ii) Terminal compactRun preserves eternal idempotency & conflict detection in parent/child facts!
    {
      const jDir = path.join(tmpDir, "journal-r12-4b3-cap-and-cleanup");
      const jReal = new FileTransactionalJournal({ rootDir: jDir });
      const ext = makeTrackingExternalLease(500);
      const root58B3 = new HierarchicalBudgetLease({
        leaseId: "r12-4b3-root",
        maxTotalTokens: 500,
        hardBudget: true,
      });
      let releaseHold!: () => void;
      const holdGate = new Promise<void>((r) => {
        releaseHold = r;
      });
      const engPrimary = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          countInputTokensUpperBound: () => 0,
          stream() {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              await holdGate;
              yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
            })();
          },
        },
        journal: jReal,
        autoResumeParked: false,
      });

      const hExtP = await engPrimary.open(
        "r12-ext-p",
        {
          target: TEST_TARGET,
          input: "pe",
          maxOutputTokens: 0,
          governance: { budgetLease: ext.lease },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-pe",
      );
      const hExtC = await engPrimary.spawnSubRun!(
        "r12-ext-p",
        { runId: "r12-ext-c", input: "ce", budgetSlice: { maxTotalTokens: 100 } },
        "in-ce",
      );
      await expect(
        engPrimary.detachSubRun!({
          transferId: "tx-r12-ext-refused",
          parentRunId: "r12-ext-p",
          childRunId: "r12-ext-c",
          controllerId: "ctrl-ext",
          backgroundLimits: { maxTotalTokens: 60 },
        }),
      ).rejects.toThrow(CrossAuthorityMigrationError);
      expect(ext.getSliceReserveCalls()).toBe(0);
      expect(ext.totalHold()).toBe(0);

      const hP = await engPrimary.open(
        "r12-4b3-p",
        {
          target: TEST_TARGET,
          input: "p",
          maxOutputTokens: 0,
          governance: { budgetLease: root58B3 },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p",
      );
      const hC = await engPrimary.spawnSubRun!(
        "r12-4b3-p",
        { runId: "r12-4b3-c", input: "c", budgetSlice: { maxTotalTokens: 100 } },
        "in-c",
      );
      const hP2 = await engPrimary.open(
        "r12-4b3-p2",
        {
          target: TEST_TARGET,
          input: "p2",
          maxOutputTokens: 0,
          governance: { budgetLease: root58B3 },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p2",
      );
      const hC2 = await engPrimary.spawnSubRun!(
        "r12-4b3-p2",
        { runId: "r12-4b3-c2", input: "c2", budgetSlice: { maxTotalTokens: 100 } },
        "in-c2",
      );

      const req = {
        transferId: "tx-r12-4b3-clean",
        parentRunId: "r12-4b3-p",
        childRunId: "r12-4b3-c",
        controllerId: "ctrl-bg",
        backgroundLimits: { maxTotalTokens: 60 },
      };
      const det = await engPrimary.detachSubRun!(req);
      expect(det.detached).toBe(true);
      expect(det.transferredTokens).toBe(60);

      releaseHold();
      await Promise.all([
        hExtC.waitForTerminal(),
        hExtP.waitForTerminal(),
        hC.waitForTerminal(),
        hP.waitForTerminal(),
        hC2.waitForTerminal(),
        hP2.waitForTerminal(),
      ]);

      await jReal.compactRun("r12-4b3-p");
      await jReal.compactRun("r12-4b3-c");

      // Fresh engine re-querying compacted transferId converges cleanly!
      const engColdCheck = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });
      const detAgain = await engColdCheck.detachSubRun!(req);
      expect(detAgain.detached).toBe(true);
      expect(detAgain.transferredTokens).toBe(60);

      // Reusing the compacted transferId on a different pair STILL throws IdempotencyConflictError!
      await expect(
        engColdCheck.detachSubRun!({
          transferId: "tx-r12-4b3-clean",
          parentRunId: "r12-4b3-p2",
          childRunId: "r12-4b3-c2",
          controllerId: "ctrl-other",
          backgroundLimits: { maxTotalTokens: 60 },
        }),
      ).rejects.toThrow(IdempotencyConflictError);
    }
  }, 45_000);

  // ─── 60. R12 #6 (P1): `claimed.closed` Recovery Exit Finalizes Parked Waiter Handle & Observer ───

  it("R12 #6: single primary.resume() resolves original waitForTerminal() and connected observe(runId, 0) when aux seals terminal between snapshot and claimRun", async () => {
    const jDir = path.join(tmpDir, "journal-r12-6-claimed-closed-waiter");
    const jPrimaryReal = new FileTransactionalJournal({ rootDir: jDir });
    const bgTool: EngineToolSpec = {
      name: "park_bg_60",
      schema: { type: "object", properties: {}, additionalProperties: false },
      effectClass: "external",
      conflictDomain: "dom-60",
      resolveResources: () => ["res:60"],
      executionMode: "background_job",
      async execute(_args, ctx) {
        return {
          kind: "accepted",
          jobId: "job-60",
          ownerEpoch: ctx.writerEpoch,
          targetResources: ["res:60"],
          deadlineMs: Date.now() + 60_000,
          finalCommitEpochFenced: true,
        };
      },
    };

    const runId = "run-r12-6";
    const engAux = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "aux-completed" } as const;
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
        },
      ]).port,
      journal: new FileTransactionalJournal({ rootDir: jDir }),
      defaultTools: [bgTool],
      autoResumeParked: false,
    });

    let triggerAuxSealBeforeClaim = false;
    let auxSealedBeforeClaim = false;
    const jPrimaryWrapped: JournalPort = {
      isDurable: jPrimaryReal.isDurable,
      authorityId: jPrimaryReal.authorityId,
      listUnverifiedWritersInDomain: jPrimaryReal.listUnverifiedWritersInDomain.bind(jPrimaryReal),
      admitStart: jPrimaryReal.admitStart.bind(jPrimaryReal),
      openRun: (i) => jPrimaryReal.openRun(i),
      append: (r, v, e, entries) => jPrimaryReal.append(r, v, e, entries),
      commitMultiRun: (ops) => jPrimaryReal.commitMultiRun(ops),
      getCurrentWriterEpoch: (r) => jPrimaryReal.getCurrentWriterEpoch(r),
      getCommandReceipt: (r, c) => jPrimaryReal.getCommandReceipt(r, c),
      read: (r, v) => jPrimaryReal.read(r, v),
      snapshot: (r) => jPrimaryReal.snapshot(r),
      claimRun: async (r, ep) => {
        if (triggerAuxSealBeforeClaim && !auxSealedBeforeClaim && r === runId) {
          auxSealedBeforeClaim = true;
          await engAux.submit(runId, "cmd-aux-job-60", {
            type: "external_job_result",
            jobId: "job-60",
            outcome: { kind: "completed", content: "aux-job-ok", isError: false },
            writerStopped: true,
          });
          const auxTerm = await (await engAux.resume(runId)).waitForTerminal();
          expect(auxTerm.status).toBe("completed");
        }
        return jPrimaryReal.claimRun(r, ep);
      },
    };

    const engPrimary = createAgentEngine({
      modelPort: makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield {
            type: "tool_call_start",
            frameSeq: 2,
            sourceIndex: 0,
            providerCallId: "tc-60",
            name: "park_bg_60",
          } as const;
          yield {
            type: "tool_call_delta",
            frameSeq: 3,
            sourceIndex: 0,
            providerCallId: "tc-60",
            argsFragment: "{}",
          } as const;
          yield {
            type: "tool_call_end",
            frameSeq: 4,
            sourceIndex: 0,
            providerCallId: "tc-60",
          } as const;
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
        },
      ]).port,
      journal: jPrimaryWrapped,
      defaultTools: [bgTool],
      autoResumeParked: false,
    });

    const origHandle = await engPrimary.open(
      runId,
      { target: TEST_TARGET, input: "go-60", tools: [bgTool] },
      "in-60",
    );
    const liveObserved: string[] = [];
    const obsDone = (async () => {
      for await (const env of engPrimary.observe(runId, 0)) {
        if (env.event.channel === "fact") {
          liveObserved.push(`${env.cursor}:${env.event.version}:${env.event.type}`);
        }
      }
    })();

    for (let i = 0; i < 60; i++) {
      if ((await jPrimaryReal.snapshot(runId))?.parked && engPrimary.getActiveDriverCount!() === 0) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    expect((await jPrimaryReal.snapshot(runId))?.parked).toBe(true);

    // Arm aux completion RIGHT BETWEEN primary's initial snapshot (!closed) and claimRun (claimed.closed)!
    triggerAuxSealBeforeClaim = true;
    const resumedHandle = await engPrimary.resume(runId);
    expect(auxSealedBeforeClaim).toBe(true);

    const resumedTerm = await resumedHandle.waitForTerminal();
    expect(resumedTerm.status).toBe("completed");

    // Original handle AND connected observer MUST complete immediately without needing a 2nd resume()!
    const origTerm = await Promise.race([
      origHandle.waitForTerminal(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("original waitForTerminal hung after claimed.closed")), 500),
      ),
    ]);
    expect(origTerm.status).toBe("completed");
    await Promise.race([
      obsDone,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("connected observe() hung after claimed.closed")), 500),
      ),
    ]);

    const engCold = createAgentEngine({
      modelPort: makeScriptedModelPort([]).port,
      journal: new FileTransactionalJournal({ rootDir: jDir }),
      autoResumeParked: false,
    });
    const coldObserved: string[] = [];
    for await (const env of engCold.observe(runId, 0)) {
      if (env.event.channel === "fact") {
        coldObserved.push(`${env.cursor}:${env.event.version}:${env.event.type}`);
      }
    }
    expect(liveObserved).toEqual(coldObserved);
  }, 20_000);

  // ─── 61. R12 Lock (P1): Bounded `.reclaim` EACCES Handback & Serialized Single-Remover Cleanup ───

  it("R12 Lock: bounds foreground .reclaim handback under sustained EACCES when no .reclaim exists, reaps cleanly once fault clears, and serializes in-process .reclaim cleanup", async () => {
    // 61A: Sustained 750ms EACCES on fs.link(* -> *.reclaim) with lockAcquireTimeoutMs=160 and NO existing .reclaim file!
    {
      const jDir = path.join(tmpDir, "journal-r12-reclaim-eacces-bounded");
      const j = new FileTransactionalJournal({ rootDir: jDir, lockAcquireTimeoutMs: 160 });
      await j.openRun({ runId: "r-eacces", inputId: "in-1", payloadDigest: "d1", writerEpoch: 1 });

      const jFaultUntil = Date.now() + 750;
      let jEaccesHits = 0;
      fsFaultHooks.link = async (actualLink, existing, next) => {
        if (String(next).endsWith("journal.lock.reclaim") && Date.now() < jFaultUntil) {
          jEaccesHits += 1;
          const e = new Error("injected sustained reclaim link EACCES") as NodeJS.ErrnoException;
          e.code = "EACCES";
          throw e;
        }
        return actualLink(existing, next);
      };
      try {
        const t0 = Date.now();
        expect((await j.snapshot("r-eacces"))?.runId).toBe("r-eacces");
        const elapsedMs = Date.now() - t0;
        const foregroundHits = jEaccesHits;
        expect(foregroundHits).toBeGreaterThan(0);
        // Must return bounded well inside 750ms fault window with minimal retries (NOT spinning 24x / 780ms)!
        expect(foregroundHits).toBeLessThanOrEqual(4);
        expect(elapsedMs).toBeLessThan(350);
        // Wait for fault window to clear + background reaper ticks to finish!
        await new Promise((r) => setTimeout(r, Math.max(100, jFaultUntil - Date.now() + 120)));
      } finally {
        fsFaultHooks.link = undefined;
      }
      await expect(fs.stat(path.join(jDir, "journal.lock"))).rejects.toThrow();
      await expect(fs.stat(path.join(jDir, "journal.lock.reclaim"))).rejects.toThrow();
      const tAfter = Date.now();
      expect((await j.snapshot("r-eacces"))?.runId).toBe("r-eacces");
      expect(Date.now() - tAfter).toBeLessThan(200);

      const sDir = path.join(tmpDir, "spill-r12-reclaim-eacces-bounded");
      const store = new FileArtifactSpillStore({ rootDir: sDir, lockAcquireTimeoutMs: 160 });
      const payload = Buffer.from("spill-eacces-bounded", "utf8");
      await store.writeSpill({
        chunks: [payload],
        totalBytes: payload.byteLength,
        sha256: crypto.createHash("sha256").update(payload).digest("hex"),
      });

      const sFaultUntil = Date.now() + 750;
      let sEaccesHits = 0;
      fsFaultHooks.link = async (actualLink, existing, next) => {
        if (String(next).endsWith("spill.lock.reclaim") && Date.now() < sFaultUntil) {
          sEaccesHits += 1;
          const e = new Error("injected sustained spill reclaim link EACCES") as NodeJS.ErrnoException;
          e.code = "EACCES";
          throw e;
        }
        return actualLink(existing, next);
      };
      try {
        const t0 = Date.now();
        await store.prune();
        const elapsedMs = Date.now() - t0;
        const foregroundSpillHits = sEaccesHits;
        expect(foregroundSpillHits).toBeGreaterThan(0);
        expect(foregroundSpillHits).toBeLessThanOrEqual(4);
        expect(elapsedMs).toBeLessThan(350);
        await new Promise((r) => setTimeout(r, Math.max(100, sFaultUntil - Date.now() + 120)));
      } finally {
        fsFaultHooks.link = undefined;
      }
      await expect(fs.stat(path.join(sDir, "spill.lock"))).rejects.toThrow();
      await expect(fs.stat(path.join(sDir, "spill.lock.reclaim"))).rejects.toThrow();
      const tAfterSpill = Date.now();
      await store.prune();
      expect(Date.now() - tAfterSpill).toBeLessThan(200);
    }

    // 61B: Serialized single-remover `.reclaim` cleanup under active 25ms reaper + rapid contenders!
    {
      const jDir = path.join(tmpDir, "journal-r12-reclaim-serialized");
      const j1 = new FileTransactionalJournal({ rootDir: jDir, lockAcquireTimeoutMs: 500 });
      const j2 = new FileTransactionalJournal({ rootDir: jDir, lockAcquireTimeoutMs: 500 });
      await j1.openRun({ runId: "r-ser", inputId: "in-1", payloadDigest: "d1", writerEpoch: 1 });

      let failUnlinkOnce = true;
      fsFaultHooks.unlink = async (actualUnlink, targetPath) => {
        if (failUnlinkOnce && String(targetPath).endsWith("journal.lock.reclaim")) {
          failUnlinkOnce = false;
          const e = new Error("injected reclaim unlink EIO") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return actualUnlink(targetPath);
      };
      try {
        expect((await j1.snapshot("r-ser"))?.runId).toBe("r-ser");
      } finally {
        fsFaultHooks.unlink = undefined;
      }
      const results = await Promise.all([
        j1.snapshot("r-ser"),
        j2.snapshot("r-ser"),
        j1.snapshot("r-ser"),
        j2.snapshot("r-ser"),
      ]);
      for (const snap of results) {
        expect(snap?.runId).toBe("r-ser");
      }
      await new Promise((r) => setTimeout(r, 80));
      await expect(fs.stat(path.join(jDir, "journal.lock"))).rejects.toThrow();
      await expect(fs.stat(path.join(jDir, "journal.lock.reclaim"))).rejects.toThrow();
    }
  }, 25_000);

  // ─── 62. R13 #4 (P0): ENOENT Lineage Fail-Closed, Authoritative Readdir EIO & Peer-Takeover Tombstone Convergence ───

  it("R13 #4: ancestor ENOENT fails closed and authoritative readdir EIO never silently drops scans", async () => {
    // 62A: Single & persistent ENOENT on ancestor C's run file (`runs/<hash(C)>.json`) during G's lineage check!
    for (const mode of ["single_enoent", "persistent_enoent"] as const) {
      const jDir = path.join(tmpDir, `journal-r13-4a-${mode}`);
      const jCheck = new FileTransactionalJournal({ rootDir: jDir });
      const root62A = new HierarchicalBudgetLease({
        leaseId: `r13-4a-root-${mode}`,
        maxTotalTokens: 500,
        hardBudget: true,
      });
      const pId = `r13-4a-${mode}-p`;
      const cId = `r13-4a-${mode}-c`;
      const gId = `r13-4a-${mode}-g`;
      const cRunFileSuffix = `${crypto.createHash("sha256").update(cId, "utf8").digest("hex")}.json`;

      let markGMetering!: () => void;
      const gMeteringHit = new Promise<void>((r) => {
        markGMetering = r;
      });
      let releaseGMetering!: () => void;
      const gMeteringGate = new Promise<void>((r) => {
        releaseGMetering = r;
      });
      let releaseHold!: () => void;
      const holdGate = new Promise<void>((r) => {
        releaseHold = r;
      });
      let gModelCalls = 0;

      const engPrimary = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          async countInputTokensUpperBound(req) {
            if (req.runId === gId) {
              markGMetering();
              await gMeteringGate;
              return 80;
            }
            return 0;
          },
          stream(req) {
            if (req.runId === gId) gModelCalls += 1;
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              if (req.runId === pId || req.runId === cId) await holdGate;
              yield { type: "text_delta", frameSeq: 2, text: "ok" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: req.runId === gId ? 80 : 0,
                  uncachedInputTokens: req.runId === gId ? 80 : 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  authoritative: true,
                },
              } as const;
            })();
          },
        },
        journal: jCheck,
        autoResumeParked: false,
      });

      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });

      const hP = await engPrimary.open(
        pId,
        {
          target: TEST_TARGET,
          input: "p",
          maxOutputTokens: 0,
          governance: { budgetLease: root62A },
          limits: { maxSubRunDepth: 4, maxActiveSubRuns: 4 },
        },
        "in-p",
      );
      const hC = await engPrimary.spawnSubRun!(
        pId,
        { runId: cId, input: "c", budgetSlice: { maxTotalTokens: 100 } },
        "in-c",
      );
      const hG = await engPrimary.spawnSubRun!(cId, { runId: gId, input: "g" }, "in-g");
      await gMeteringHit;

      const det = await engAux.detachSubRun!({
        transferId: `tx-r13-4a-${mode}`,
        parentRunId: pId,
        childRunId: cId,
        controllerId: "ctrl-bg",
        backgroundLimits: { maxTotalTokens: 60 },
      });
      expect(det.detached).toBe(true);
      expect(det.transferredTokens).toBe(60);

      let enoentRemaining = mode === "single_enoent" ? 1 : 20;
      let enoentInjected = 0;
      fsFaultHooks.readFile = async (actualReadFile, ...args) => {
        const filePath = String(args[0] ?? "");
        if (filePath.endsWith(cRunFileSuffix) && enoentRemaining > 0) {
          enoentRemaining -= 1;
          enoentInjected += 1;
          const e = new Error("injected transient ENOENT on ancestor run file") as NodeJS.ErrnoException;
          e.code = "ENOENT";
          throw e;
        }
        return actualReadFile(...args);
      };
      try {
        releaseGMetering();
        const termG = await hG.waitForTerminal();
        expect(enoentInjected).toBeGreaterThan(0);
        expect(gModelCalls).toBe(0);
        expect(
          (
            await new SharedBudgetLineageCoordinator(jCheck).inspectSharedBudgetHeadroom({
              rootLeaseId: `r13-4a-root-${mode}`,
              parentRunId: pId,
            })
          ).remainingTokens,
        ).toBe(440);
        if (mode === "single_enoent") {
          expect(termG.status).toBe("limit_exceeded");
          expect(termG.error?.code).toBe("budget_exceeded");
        } else {
          expect(termG.status).not.toBe("completed");
        }
      } finally {
        fsFaultHooks.readFile = undefined;
      }

      releaseHold();
      await Promise.all([hC.waitForTerminal(), hP.waitForTerminal()]);
    }

    // 62B-1: `fs.readdir(runsDir)` EIO after `compactRun` NEVER double-commits `transferId`!
    for (const budgetMode of ["builtin"] as const) {
      const jDir = path.join(tmpDir, `journal-r13-4b-runs-eio-${budgetMode}`);
      const jReal = new FileTransactionalJournal({ rootDir: jDir });
      const rootLease = new HierarchicalBudgetLease({
        leaseId: "builtin-root-4b",
        maxTotalTokens: 500,
        hardBudget: true,
      });

      let releasePair1!: () => void;
      const pair1Hold = new Promise<void>((r) => {
        releasePair1 = r;
      });
      let releasePair2!: () => void;
      const pair2Hold = new Promise<void>((r) => {
        releasePair2 = r;
      });
      const eng = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          countInputTokensUpperBound: () => 0,
          stream(req) {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              if (req.runId.endsWith("-1")) await pair1Hold;
              if (req.runId.endsWith("-2")) await pair2Hold;
              yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
            })();
          },
        },
        journal: jReal,
        autoResumeParked: false,
      });
      const engDet = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        defaultGovernance: { budgetLease: rootLease },
        autoResumeParked: false,
      });

      const hP1 = await eng.open(
        "r13-4b-p-1",
        {
          target: TEST_TARGET,
          input: "p1",
          maxOutputTokens: 0,
          governance: { budgetLease: rootLease },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p1",
      );
      const hC1 = await eng.spawnSubRun!(
        "r13-4b-p-1",
        { runId: "r13-4b-c-1", input: "c1", budgetSlice: { maxTotalTokens: 100 } },
        "in-c1",
      );
      const d1 = await engDet.detachSubRun!({
        transferId: "tx-r13-4b-dup",
        parentRunId: "r13-4b-p-1",
        childRunId: "r13-4b-c-1",
        controllerId: "ctrl-1",
        backgroundLimits: { maxTotalTokens: 60 },
      });
      expect(d1.detached).toBe(true);
      expect(d1.transferredTokens).toBe(60);

      releasePair1();
      await Promise.all([hC1.waitForTerminal(), hP1.waitForTerminal()]);
      await jReal.compactRun("r13-4b-p-1");
      await jReal.compactRun("r13-4b-c-1");

      const hP2 = await eng.open(
        "r13-4b-p-2",
        {
          target: TEST_TARGET,
          input: "p2",
          maxOutputTokens: 0,
          governance: { budgetLease: rootLease },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p2",
      );
      const hC2 = await eng.spawnSubRun!(
        "r13-4b-p-2",
        { runId: "r13-4b-c-2", input: "c2", budgetSlice: { maxTotalTokens: 100 } },
        "in-c2",
      );

      const transferCoordFileResolved = path.resolve(
        jDir,
        "runs",
        `coord-${crypto.createHash("sha256").update(transferCoordStreamId("tx-r13-4b-dup"), "utf8").digest("hex")}.json`,
      );
      const engDet2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        defaultGovernance: { budgetLease: rootLease },
        autoResumeParked: false,
      });
      let eioRemaining = 10;
      fsFaultHooks.readFile = async (actualReadFile, ...args) => {
        if (path.resolve(String(args[0] ?? "")) === transferCoordFileResolved && eioRemaining > 0) {
          eioRemaining -= 1;
          const e = new Error("injected transferCoord readFile EIO") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return actualReadFile(...args);
      };
      try {
        await expect(
          engDet2.detachSubRun!({
            transferId: "tx-r13-4b-dup",
            parentRunId: "r13-4b-p-2",
            childRunId: "r13-4b-c-2",
            controllerId: "ctrl-2",
            backgroundLimits: { maxTotalTokens: 60 },
          }),
        ).rejects.toThrow(/EIO/);
      } finally {
        fsFaultHooks.readFile = undefined;
      }
      expect(
        (await jReal.snapshot("r13-4b-c-2"))?.facts.some(
          (f) => f.type === "subrun_promoted_to_background",
        ),
      ).toBe(false);

      const engDet3 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        defaultGovernance: { budgetLease: rootLease },
        autoResumeParked: false,
      });
      eioRemaining = 1;
      fsFaultHooks.readFile = async (actualReadFile, ...args) => {
        if (path.resolve(String(args[0] ?? "")) === transferCoordFileResolved && eioRemaining > 0) {
          eioRemaining -= 1;
          const e = new Error("injected single transferCoord readFile EIO") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return actualReadFile(...args);
      };
      try {
        await expect(
          engDet3.detachSubRun!({
            transferId: "tx-r13-4b-dup",
            parentRunId: "r13-4b-p-2",
            childRunId: "r13-4b-c-2",
            controllerId: "ctrl-2",
            backgroundLimits: { maxTotalTokens: 60 },
          }),
        ).rejects.toBeInstanceOf(IdempotencyConflictError);
      } finally {
        fsFaultHooks.readFile = undefined;
      }

      releasePair2();
      await Promise.all([hC2.waitForTerminal(), hP2.waitForTerminal()]);
    }

    // 62B-2: Single EIO on `fs.readdir(rootBudgetsDir)` during detach retries and preserves G's 30 in preDetachAttemptIds!
    {
      const jDir = path.join(tmpDir, "journal-r13-4b-rb-eio");
      const jReal = new FileTransactionalJournal({ rootDir: jDir });
      const rootLease = new HierarchicalBudgetLease({
        leaseId: "root-rb-eio",
        maxTotalTokens: 100,
        hardBudget: true,
      });
      let releaseP!: () => void;
      const pGate = new Promise<void>((r) => {
        releaseP = r;
      });
      let markCReady!: () => void;
      const cReady = new Promise<void>((r) => {
        markCReady = r;
      });
      let releaseC!: () => void;
      const cGate = new Promise<void>((r) => {
        releaseC = r;
      });

      const eng = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          async countInputTokensUpperBound(req) {
            if (req.runId === "rb-g") return 30;
            if (req.runId === "rb-c") {
              markCReady();
              await cGate;
              return 40;
            }
            return 0;
          },
          stream(req) {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              if (req.runId === "rb-p") await pGate;
              yield { type: "text_delta", frameSeq: 2, text: `done-${req.runId}` } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: req.runId === "rb-g" ? 30 : req.runId === "rb-c" ? 40 : 0,
                  uncachedInputTokens: req.runId === "rb-g" ? 30 : req.runId === "rb-c" ? 40 : 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  authoritative: true,
                },
              } as const;
            })();
          },
        },
        journal: jReal,
        autoResumeParked: false,
      });
      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });

      const hP = await eng.open(
        "rb-p",
        {
          target: TEST_TARGET,
          input: "p",
          maxOutputTokens: 0,
          governance: { budgetLease: rootLease },
          limits: { maxSubRunDepth: 4, maxActiveSubRuns: 4 },
        },
        "in-p",
      );
      const hC = await eng.spawnSubRun!(
        "rb-p",
        { runId: "rb-c", input: "c", budgetSlice: { maxTotalTokens: 80 } },
        "in-c",
      );
      await cReady;
      const hG = await eng.spawnSubRun!(
        "rb-c",
        { runId: "rb-g", input: "g", budgetSlice: { maxTotalTokens: 80 } },
        "in-g",
      );
      const termG = await hG.waitForTerminal();
      expect(termG.status).toBe("completed");

      const rbCoordFileResolved = path.resolve(
        jDir,
        "runs",
        `coord-${crypto.createHash("sha256").update(rootBudgetCoordStreamId("root-rb-eio"), "utf8").digest("hex")}.json`,
      );
      let rbEioRemaining = 1;
      let rbEioInjected = 0;
      fsFaultHooks.readFile = async (actualReadFile, ...args) => {
        if (path.resolve(String(args[0] ?? "")) === rbCoordFileResolved && rbEioRemaining > 0) {
          rbEioRemaining -= 1;
          rbEioInjected += 1;
          const e = new Error("injected single rootBudgetCoord EIO") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return actualReadFile(...args);
      };
      try {
        const detC = await engAux.detachSubRun!({
          transferId: "tx-rb-eio",
          parentRunId: "rb-p",
          childRunId: "rb-c",
          controllerId: "ctrl-rb",
          backgroundLimits: { maxTotalTokens: 40 },
        });
        expect(rbEioInjected).toBe(1);
        expect(detC.detached).toBe(true);
        expect(detC.transferredTokens).toBe(40);
      } finally {
        fsFaultHooks.readFile = undefined;
      }

      releaseC();
      const termC = await hC.waitForTerminal();
      expect(termC.status).toBe("completed");
      releaseP();
      await hP.waitForTerminal();
    }
  }, 30_000);

  // ─── 64. R13 #6 (P1): Post-Terminal `late_reconciliation_receipt` & `writer_termination_proof` Finalize Parked Waiter & Observer ───

  it("R13 #6: post-terminal late_reconciliation_receipt and writer_termination_proof resolve primary waitForTerminal() and connected observe(runId, 0) with exact cold-read parity", async () => {
    async function checkProof(
      cmdKind: "late_reconciliation_receipt" | "writer_termination_proof",
      first: "submit" | "peer",
    ) {
      const jDir = path.join(tmpDir, `journal-r13-6-${cmdKind}-${first}`);
      const runId = `run-r13-6-${cmdKind}`;
      const bgTool: EngineToolSpec = {
        name: "park_bg_64",
        schema: { type: "object", properties: {}, additionalProperties: false },
        effectClass: "external",
        conflictDomain: "dom-64",
        resolveResources: () => ["res:64"],
        executionMode: "background_job",
        async execute(_args, ctx) {
          return {
            kind: "accepted",
            jobId: "job-64",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:64"],
            deadlineMs: Date.now() + 60_000,
            finalCommitEpochFenced: true,
          };
        },
      };

      const jPrimary = new FileTransactionalJournal({ rootDir: jDir });
      const engPrimary = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "tc-64", name: "park_bg_64" } as const;
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "tc-64", argsFragment: "{}" } as const;
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "tc-64" } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
        ]).port,
        journal: jPrimary,
        defaultTools: [bgTool],
        autoResumeParked: false,
      });

      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: `aux-done-${cmdKind}` } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        defaultTools: [bgTool],
        autoResumeParked: false,
      });

      const origHandle = await engPrimary.open(
        runId,
        { target: TEST_TARGET, input: "go", tools: [bgTool] },
        "in-64",
      );
      for (let i = 0; i < 60; i++) {
        if ((await jPrimary.snapshot(runId))?.parked && engPrimary.getActiveDriverCount!() === 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      expect((await jPrimary.snapshot(runId))?.parked).toBe(true);
      expect(engPrimary.getActiveDriverCount!()).toBe(0);
      // With stale hints, only the post-terminal command can wake the parked reader.
      if (first === "submit") {
        const hint = vi.spyOn(jPrimary, "peekRunVersionHint").mockResolvedValue(-1);
        onTestFinished(() => { hint.mockRestore(); });
      }

      const observe = (cursor = 0) => engPrimary.observe(runId, cursor)[Symbol.asyncIterator]();
      async function readThrough(
        reader: ReturnType<typeof observe>, facts: FactEvent[], through?: "run_parked" | "run_terminal",
      ) {
        for (;;) {
          const item = await reader.next();
          if (item.done) {
            expect(through).toBeUndefined();
            return;
          }
          const { cursor, event } = item.value;
          if (event.channel !== "fact") continue;
          facts.push(event);
          expect(cursor).toBe(facts.length);
          if (event.type === through) return;
        }
      }

      const liveFacts: FactEvent[] = [];
      const reader = observe();
      await readThrough(reader, liveFacts, "run_parked");
      // One reader stops pulling at the seal. Its peer drains to EOF before proof exists.
      const earlyFacts: FactEvent[] = [];
      const early = first === "peer" ? readThrough(observe(), earlyFacts) : undefined;
      const connected = readThrough(reader, liveFacts, early ? "run_terminal" : undefined);

      // Aux engine settles job-64 and seals terminal!
      await engAux.submit(runId, "cmd-aux-job-64", {
        type: "external_job_result",
        jobId: "job-64",
        outcome: { kind: "completed", content: "job-64-ok", isError: false },
        writerStopped: true,
      });
      const auxTerm = await (await engAux.resume(runId)).waitForTerminal();
      expect(auxTerm.status).toBe("completed");
      if (early) {
        await Promise.all([connected, early]);
        expect(earlyFacts).toEqual((await jPrimary.snapshot(runId))?.facts);
        expect(liveFacts).toEqual(earlyFacts);
        expect(liveFacts.at(-1)?.type).toBe("run_terminal");
      } else {
        expect(liveFacts.some(f => f.type === "run_terminal")).toBe(false);
      }

      // Primary engine submits post-terminal reconciliation receipt / writer termination proof!
      const postCmdReceipt =
        cmdKind === "late_reconciliation_receipt"
          ? await engPrimary.submit(runId, "cmd-post-64", {
              type: "late_reconciliation_receipt",
              callKey: "1:0:park_bg_64",
              jobId: "job-64",
              outcomeSummary: "late-confirmed",
              writerStopped: true,
            })
          : await engPrimary.submit(runId, "cmd-post-64", {
              type: "writer_termination_proof",
              callKey: "1:0:park_bg_64",
              jobId: "job-64",
              evidence: "pid-exited",
            });
      expect(postCmdReceipt.status).toBe("consumed");
      const obsDone = early ? readThrough(reader, liveFacts) : connected;

      // Original primary handle AND connected observe(runId, 0) MUST resolve promptly!
      const origTerm = await Promise.race([
        origHandle.waitForTerminal(),
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error(`origHandle.waitForTerminal() hung for ${cmdKind}`)), 1_500),
        ),
      ]);
      expect(origTerm.status).toBe("completed");
      expect(origTerm).toEqual(auxTerm);
      expect(origTerm.finalOutputText).toBe(`aux-done-${cmdKind}`);

      await Promise.race([
        obsDone,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error(`connected observe(runId, 0) hung for ${cmdKind}`)), 1_500),
        ),
      ]);

      // Cold engine observe(runId, 0) parity check!
      const engCold = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });
      const coldFacts: FactEvent[] = [];
      for await (const env of engCold.observe(runId, 0)) {
        if (env.event.channel === "fact") {
          coldFacts.push(env.event);
        }
      }
      expect(liveFacts).toEqual(coldFacts);
      const afterProof = await jPrimary.snapshot(runId);
      expect(afterProof?.terminal).toEqual(auxTerm);
      expect(coldFacts).toEqual(afterProof?.facts);
      expect(liveFacts.at(-2)?.type).toBe("run_terminal");
      expect(liveFacts.at(-1)).toMatchObject({
        callKey: "1:0:park_bg_64",
        jobId: "job-64",
        ...(cmdKind === "late_reconciliation_receipt"
          ? { type: "late_effect_reconciled", outcomeSummary: "late-confirmed", writerStopped: true }
          : { type: "writer_termination_verified", evidence: "pid-exited" }),
      });
      if (early) {
        expect(coldFacts).toHaveLength(earlyFacts.length + 1);
        await readThrough(observe(earlyFacts.length), earlyFacts);
        expect(earlyFacts).toEqual(coldFacts);
      }
      expect(liveFacts.some((f) => f.type === "run_terminal")).toBe(true);
      expect(
        liveFacts.some(
          (f) =>
            f.type ===
            (cmdKind === "late_reconciliation_receipt"
              ? "late_effect_reconciled"
              : "writer_termination_verified"),
        ),
      ).toBe(true);
    }
    for (const cmdKind of ["late_reconciliation_receipt", "writer_termination_proof"] as const) {
      await checkProof(cmdKind, "submit");
      await checkProof(cmdKind, "peer");
    }
  }, 25_000);

  // ─── 65. R14 #4B (P0): Redo Marker & Required-Dir ENOENT Resilience + No Winner Hold Revocation ───

  it("R14 #4B: preserves and rolls forward redo commit markers across ENOENT, never misreads required dirs as empty on ENOENT, and never revokes an earlier pair's external hold", async () => {
    // 65A: `commitMultiRun` interrupted right after durable redo marker write:
    //   (1) single ENOENT on readFile(markerPath) retries & applies both runs to version 1;
    //   (2) persistent ENOENT on readFile(markerPath) throws & LEAVES marker intact (never unlinks!),
    //       then clean reopen recovers both runs to version 1;
    //   (3) single ENOENT on readdir(txDir) retries & rolls forward before append(v0) -> VersionConflictError!
    for (const mode of ["marker_read_single_enoent", "marker_read_persistent_enoent", "txdir_single_enoent"] as const) {
      const jDir = path.join(tmpDir, `journal-r14-4b-redo-${mode}`);
      const jWriter = new FileTransactionalJournal({
        rootDir: jDir,
        onAfterMultiRunCommitMarker: () => {
          throw new Error("simulated crash after redo marker");
        },
      });
      await jWriter.openRun({ runId: "redo-p", inputId: "in-p", payloadDigest: "dp", writerEpoch: 1 });
      await jWriter.openRun({
        runId: "redo-c",
        inputId: "in-c",
        payloadDigest: "dc",
        writerEpoch: 1,
      });
      await expect(
        jWriter.commitMultiRun([
          {
            runId: "redo-p",
            expectedVersion: 0,
            writerEpoch: 1,
            entries: [
              {
                kind: "fact",
                event: {
                  channel: "fact",
                  runId: "redo-p",
                  seq: 1,
                  version: 1,
                  type: "subrun_detached_from_parent",
                  transferId: "tx-redo-1",
                  childRunId: "redo-c",
                  requestDigest: "dig-redo-1",
                  transferredTokens: 60,
                },
              },
            ],
          },
          {
            runId: "redo-c",
            expectedVersion: 0,
            writerEpoch: 1,
            entries: [
              {
                kind: "fact",
                event: {
                  channel: "fact",
                  runId: "redo-c",
                  seq: 1,
                  version: 1,
                  type: "subrun_promoted_to_background",
                  transferId: "tx-redo-1",
                  parentRunId: "redo-p",
                  controllerId: "ctrl-redo",
                  requestDigest: "dig-redo-1",
                  transferredTokens: 60,
                },
              },
            ],
          },
        ]),
      ).rejects.toThrow("simulated crash after redo marker");

      const txDirResolved = path.resolve(jDir, "tx");
      const markersBefore = (await fs.readdir(txDirResolved)).filter((f) => f.endsWith(".commit.json"));
      expect(markersBefore).toHaveLength(1);

      const jRecover = new FileTransactionalJournal({ rootDir: jDir });
      if (mode === "marker_read_single_enoent") {
        let enoentLeft = 1;
        fsFaultHooks.readFile = async (actualReadFile, ...args) => {
          const p = String(args[0] ?? "");
          if (p.endsWith(".commit.json") && enoentLeft > 0) {
            enoentLeft -= 1;
            const e = new Error("injected single marker ENOENT") as NodeJS.ErrnoException;
            e.code = "ENOENT";
            throw e;
          }
          return actualReadFile(...args);
        };
        try {
          const pSnap = (await jRecover.snapshot("redo-p"))!;
          const cSnap = (await jRecover.snapshot("redo-c"))!;
          expect(enoentLeft).toBe(0);
          expect(pSnap.version).toBe(1);
          expect(cSnap.version).toBe(1);
          expect(pSnap.facts.some((f) => f.type === "subrun_detached_from_parent")).toBe(true);
          expect(cSnap.facts.some((f) => f.type === "subrun_promoted_to_background")).toBe(true);
        } finally {
          fsFaultHooks.readFile = undefined;
        }
      } else if (mode === "marker_read_persistent_enoent") {
        fsFaultHooks.readFile = async (actualReadFile, ...args) => {
          const p = String(args[0] ?? "");
          if (p.endsWith(".commit.json")) {
            const e = new Error("injected persistent marker ENOENT") as NodeJS.ErrnoException;
            e.code = "ENOENT";
            throw e;
          }
          return actualReadFile(...args);
        };
        try {
          await expect(jRecover.snapshot("redo-p")).rejects.toThrow(/ENOENT/);
        } finally {
          fsFaultHooks.readFile = undefined;
        }
        // Marker MUST still exist intact on disk — NEVER deleted on failed read!
        const markersStill = (await fs.readdir(txDirResolved)).filter((f) => f.endsWith(".commit.json"));
        expect(markersStill).toHaveLength(1);
        const jClean = new FileTransactionalJournal({ rootDir: jDir });
        expect((await jClean.snapshot("redo-p"))?.version).toBe(1);
        expect((await jClean.snapshot("redo-c"))?.version).toBe(1);
      } else {
        let txDirEnoentLeft = 1;
        fsFaultHooks.readdir = async (actualReaddir, ...args) => {
          if (path.resolve(String(args[0] ?? "")) === txDirResolved && txDirEnoentLeft > 0) {
            txDirEnoentLeft -= 1;
            const e = new Error("injected single txDir ENOENT") as NodeJS.ErrnoException;
            e.code = "ENOENT";
            throw e;
          }
          return actualReaddir(...args);
        };
        try {
          // Attempting a stale version-0 append MUST fail with VersionConflictError after rolling forward!
          await expect(
            jRecover.append("redo-p", 0, 1, [
              {
                kind: "canonical",
                item: {
                  kind: "user_input",
                  seq: 1,
                  commandId: "stale-v0",
                  parts: [{ type: "text", text: "must-not-succeed" }],
                },
              },
            ]),
          ).rejects.toBeInstanceOf(VersionConflictError);
          expect(txDirEnoentLeft).toBe(0);
        } finally {
          fsFaultHooks.readdir = undefined;
        }
        const jCold = new FileTransactionalJournal({ rootDir: jDir });
        const pCold = (await jCold.snapshot("redo-p"))!;
        const cCold = (await jCold.snapshot("redo-c"))!;
        expect(pCold.version).toBe(1);
        expect(cCold.version).toBe(1);
        expect(pCold.facts.some((f) => f.type === "subrun_detached_from_parent")).toBe(true);
        expect(cCold.facts.some((f) => f.type === "subrun_promoted_to_background")).toBe(true);
      }
    }

    // 65B: Pair 1 transfers 60, closes & compacts. Pair 2 reuses transferId on same
    //      authority + shared root budget while `readdir(runsDir)` injects 1x ENOENT and 20x ENOENT ->
    //      NEVER drops Pair 1's shared hold, NEVER double-commits Pair 2!
    {
      const jDir = path.join(tmpDir, "journal-r14-4b-runs-enoent");
      const jReal = new FileTransactionalJournal({ rootDir: jDir });
      const root65B = new HierarchicalBudgetLease({
        leaseId: "r14-4b-dup-root",
        maxTotalTokens: 500,
        hardBudget: true,
      });

      let releaseP1!: () => void;
      const p1Hold = new Promise<void>((r) => {
        releaseP1 = r;
      });
      let releaseP2!: () => void;
      const p2Hold = new Promise<void>((r) => {
        releaseP2 = r;
      });
      const eng = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          countInputTokensUpperBound: () => 0,
          stream(req) {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              if (req.runId.endsWith("-1")) await p1Hold;
              if (req.runId.endsWith("-2")) await p2Hold;
              yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
            })();
          },
        },
        journal: jReal,
        autoResumeParked: false,
      });
      const hP1 = await eng.open(
        "r14-4b-p-1",
        {
          target: TEST_TARGET,
          input: "p1",
          maxOutputTokens: 0,
          governance: { budgetLease: root65B },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p1",
      );
      const hC1 = await eng.spawnSubRun!(
        "r14-4b-p-1",
        { runId: "r14-4b-c-1", input: "c1", budgetSlice: { maxTotalTokens: 100 } },
        "in-c1",
      );
      const engDet1 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });
      const d1 = await engDet1.detachSubRun!({
        transferId: "tx-r14-4b-dup",
        parentRunId: "r14-4b-p-1",
        childRunId: "r14-4b-c-1",
        controllerId: "ctrl-1",
        backgroundLimits: { maxTotalTokens: 60 },
      });
      expect(d1.detached).toBe(true);
      expect(
        (
          await new SharedBudgetLineageCoordinator(jReal).inspectSharedBudgetHeadroom({
            rootLeaseId: "r14-4b-dup-root",
            parentRunId: "r14-4b-p-1",
          })
        ).remainingTokens,
      ).toBe(440);

      releaseP1();
      await Promise.all([hC1.waitForTerminal(), hP1.waitForTerminal()]);
      await jReal.compactRun("r14-4b-p-1");
      await jReal.compactRun("r14-4b-c-1");

      const hP2 = await eng.open(
        "r14-4b-p-2",
        {
          target: TEST_TARGET,
          input: "p2",
          maxOutputTokens: 0,
          governance: { budgetLease: root65B },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p2",
      );
      const hC2 = await eng.spawnSubRun!(
        "r14-4b-p-2",
        { runId: "r14-4b-c-2", input: "c2", budgetSlice: { maxTotalTokens: 100 } },
        "in-c2",
      );

      const runsDirResolved = path.resolve(jDir, "runs");
      const transferCoordPath = path.resolve(
        jDir,
        "runs",
        `coord-${crypto
          .createHash("sha256")
          .update(transferCoordStreamId("tx-r14-4b-dup"), "utf8")
          .digest("hex")}.json`,
      );
      let runsDirScans = 0;
      const engDet2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });
      let coordEioLeft = 1;
      fsFaultHooks.readdir = async (actualReaddir, ...args) => {
        if (path.resolve(String(args[0] ?? "")) === runsDirResolved) {
          runsDirScans += 1;
        }
        return actualReaddir(...args);
      };
      fsFaultHooks.readFile = async (actualReadFile, ...args) => {
        if (path.resolve(String(args[0] ?? "")) === transferCoordPath && coordEioLeft > 0) {
          coordEioLeft -= 1;
          const e = new Error("injected single transferCoord EIO") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return actualReadFile(...args);
      };
      try {
        await expect(
          engDet2.detachSubRun!({
            transferId: "tx-r14-4b-dup",
            parentRunId: "r14-4b-p-2",
            childRunId: "r14-4b-c-2",
            controllerId: "ctrl-2",
            backgroundLimits: { maxTotalTokens: 60 },
          }),
        ).rejects.toBeInstanceOf(IdempotencyConflictError);
        expect(runsDirScans).toBe(0);
      } finally {
        fsFaultHooks.readdir = undefined;
        fsFaultHooks.readFile = undefined;
      }
      expect(
        (
          await new SharedBudgetLineageCoordinator(jReal).inspectSharedBudgetHeadroom({
            rootLeaseId: "r14-4b-dup-root",
            parentRunId: "r14-4b-p-2",
          })
        ).remainingTokens,
      ).toBe(440);

      const engDet3 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });
      let coordPersistentEio = 20;
      fsFaultHooks.readFile = async (actualReadFile, ...args) => {
        if (path.resolve(String(args[0] ?? "")) === transferCoordPath && coordPersistentEio > 0) {
          coordPersistentEio -= 1;
          const e = new Error("injected persistent transferCoord EIO") as NodeJS.ErrnoException;
          e.code = "EIO";
          throw e;
        }
        return actualReadFile(...args);
      };
      try {
        await expect(
          engDet3.detachSubRun!({
            transferId: "tx-r14-4b-dup",
            parentRunId: "r14-4b-p-2",
            childRunId: "r14-4b-c-2",
            controllerId: "ctrl-2",
            backgroundLimits: { maxTotalTokens: 60 },
          }),
        ).rejects.toThrow(/EIO/);
      } finally {
        fsFaultHooks.readFile = undefined;
      }
      expect(
        (
          await new SharedBudgetLineageCoordinator(jReal).inspectSharedBudgetHeadroom({
            rootLeaseId: "r14-4b-dup-root",
            parentRunId: "r14-4b-p-2",
          })
        ).remainingTokens,
      ).toBe(440);
      expect(
        (await jReal.snapshot("r14-4b-c-2"))?.facts.some(
          (f) => f.type === "subrun_promoted_to_background",
        ),
      ).toBe(false);

      releaseP2();
      await Promise.all([hC2.waitForTerminal(), hP2.waitForTerminal()]);
    }

    // 65C: Single ENOENT on `readdir(rootBudgetsDir)` during detach retries & keeps G's 30 in preDetachAttemptIds!
    {
      const jDir = path.join(tmpDir, "journal-r14-4b-rb-enoent");
      const jReal = new FileTransactionalJournal({ rootDir: jDir });
      const rootLease = new HierarchicalBudgetLease({
        leaseId: "root-rb-enoent",
        maxTotalTokens: 100,
        hardBudget: true,
      });
      let releaseP!: () => void;
      const pGate = new Promise<void>((r) => {
        releaseP = r;
      });
      let markCReady!: () => void;
      const cReady = new Promise<void>((r) => {
        markCReady = r;
      });
      let releaseC!: () => void;
      const cGate = new Promise<void>((r) => {
        releaseC = r;
      });
      const eng = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          async countInputTokensUpperBound(req) {
            if (req.runId === "rbe-g") return 30;
            if (req.runId === "rbe-c") {
              markCReady();
              await cGate;
              return 40;
            }
            return 0;
          },
          stream(req) {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              if (req.runId === "rbe-p") await pGate;
              yield { type: "text_delta", frameSeq: 2, text: "ok" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: req.runId === "rbe-g" ? 30 : req.runId === "rbe-c" ? 40 : 0,
                  uncachedInputTokens: req.runId === "rbe-g" ? 30 : req.runId === "rbe-c" ? 40 : 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  authoritative: true,
                },
              } as const;
            })();
          },
        },
        journal: jReal,
        autoResumeParked: false,
      });
      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });
      const hP = await eng.open(
        "rbe-p",
        {
          target: TEST_TARGET,
          input: "p",
          maxOutputTokens: 0,
          governance: { budgetLease: rootLease },
          limits: { maxSubRunDepth: 4, maxActiveSubRuns: 4 },
        },
        "in-p",
      );
      const hC = await eng.spawnSubRun!(
        "rbe-p",
        { runId: "rbe-c", input: "c", budgetSlice: { maxTotalTokens: 80 } },
        "in-c",
      );
      await cReady;
      const hG = await eng.spawnSubRun!(
        "rbe-c",
        { runId: "rbe-g", input: "g", budgetSlice: { maxTotalTokens: 80 } },
        "in-g",
      );
      expect((await hG.waitForTerminal()).status).toBe("completed");

      const rbCoordFileResolved = path.resolve(
        jDir,
        "runs",
        `coord-${crypto.createHash("sha256").update(rootBudgetCoordStreamId("root-rb-enoent"), "utf8").digest("hex")}.json`,
      );
      let rbEnoentLeft = 1;
      fsFaultHooks.readFile = async (actualReadFile, ...args) => {
        if (path.resolve(String(args[0] ?? "")) === rbCoordFileResolved && rbEnoentLeft > 0) {
          rbEnoentLeft -= 1;
          const e = new Error("injected single rootBudgetCoord ENOENT") as NodeJS.ErrnoException;
          e.code = "ENOENT";
          throw e;
        }
        return actualReadFile(...args);
      };
      try {
        const detC = await engAux.detachSubRun!({
          transferId: "tx-rbe-enoent",
          parentRunId: "rbe-p",
          childRunId: "rbe-c",
          controllerId: "ctrl-rbe",
          backgroundLimits: { maxTotalTokens: 40 },
        });
        expect(rbEnoentLeft).toBe(0);
        expect(detC.detached).toBe(true);
        expect(detC.transferredTokens).toBe(40);
      } finally {
        fsFaultHooks.readFile = undefined;
      }
      releaseC();
      expect((await hC.waitForTerminal()).status).toBe("completed");
      releaseP();
      await hP.waitForTerminal();
    }
  }, 30_000);

  // ─── 66. R14 #4C: Torn Pair Snapshot Re-Read Convergence & External `reserve()` Rejection Convergence ───

  it("R14 #4C: re-reads consistent bilateral snapshots on torn concurrent commit", async () => {
    // 66A: Zero-fault torn snapshot read (parent read at v0, Engine 2 commits v1, child read at v1) ->
    //      Engine 1 MUST converge to `{ detached: true, transferredTokens: 60 }`, NOT IdempotencyConflictError!
    {
      const jDir = path.join(tmpDir, "journal-r14-4c-torn-pair");
      const jCheck = new FileTransactionalJournal({ rootDir: jDir });
      const root66A = new HierarchicalBudgetLease({
        leaseId: "r14-torn-root",
        maxTotalTokens: 500,
        hardBudget: true,
      });

      let releaseHold!: () => void;
      const holdGate = new Promise<void>((r) => {
        releaseHold = r;
      });
      const engPrimary = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          countInputTokensUpperBound: () => 0,
          stream() {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              await holdGate;
              yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
            })();
          },
        },
        journal: jCheck,
        autoResumeParked: false,
      });
      const hP = await engPrimary.open(
        "r14-torn-p",
        {
          target: TEST_TARGET,
          input: "p",
          maxOutputTokens: 0,
          governance: { budgetLease: root66A },
          limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
        },
        "in-p",
      );
      const hC = await engPrimary.spawnSubRun!(
        "r14-torn-p",
        { runId: "r14-torn-c", input: "c", budgetSlice: { maxTotalTokens: 100 } },
        "in-c",
      );

      const req = {
        transferId: "tx-r14-torn",
        parentRunId: "r14-torn-p",
        childRunId: "r14-torn-c",
        controllerId: "ctrl-torn",
        backgroundLimits: { maxTotalTokens: 60 },
      };

      const eng2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });
      const eng3 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });

      let markParentReadDone!: () => void;
      const parentReadDone = new Promise<void>((r) => {
        markParentReadDone = r;
      });
      let releaseChildRead!: () => void;
      const childReadGate = new Promise<void>((r) => {
        releaseChildRead = r;
      });
      let interceptedFirstChild = false;
      const j1Real = new FileTransactionalJournal({ rootDir: jDir });
      const j1Wrapped: JournalPort = {
        isDurable: j1Real.isDurable,
        authorityId: j1Real.authorityId,
        listUnverifiedWritersInDomain: j1Real.listUnverifiedWritersInDomain.bind(j1Real),
        admitStart: j1Real.admitStart.bind(j1Real),
      openRun: (i) => j1Real.openRun(i),
        append: (r, v, e, entries) => j1Real.append(r, v, e, entries),
        commitMultiRun: (ops) => j1Real.commitMultiRun(ops),
        read: (r, v) => j1Real.read(r, v),
        snapshot: async (runId) => {
          if (runId === "r14-torn-c" && !interceptedFirstChild) {
            interceptedFirstChild = true;
            await parentReadDone;
            await childReadGate;
          }
          const res = await j1Real.snapshot(runId);
          if (runId === "r14-torn-p") {
            markParentReadDone();
          }
          return res;
        },
      };
      const eng1 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: j1Wrapped,
        autoResumeParked: false,
      });

      const p1 = eng1.detachSubRun!(req);
      await parentReadDone;
      // Engine 2 commits atomically AFTER Engine 1 read parentSnap(v0) and BEFORE Engine 1 reads childSnap!
      const r2 = await eng2.detachSubRun!(req);
      expect(r2.detached).toBe(true);
      expect(r2.transferredTokens).toBe(60);

      releaseChildRead();
      const r1 = await p1;
      expect(r1.detached).toBe(true);
      expect(r1.transferredTokens).toBe(60);

      const r3 = await eng3.detachSubRun!(req);
      expect(r3.detached).toBe(true);
      expect(r3.transferredTokens).toBe(60);
      expect(
        (
          await new SharedBudgetLineageCoordinator(jCheck).inspectSharedBudgetHeadroom({
            rootLeaseId: "r14-torn-root",
            parentRunId: "r14-torn-p",
          })
        ).remainingTokens,
      ).toBe(440);

      releaseHold();
      await Promise.all([hC.waitForTerminal(), hP.waitForTerminal()]);
    }
  }, 30_000);

  // ─── 68. R14 #6 (P1): Post-Terminal Durable Append Under ENOENT + Idempotent Waiter-Sync Retry ───

  it("R14 #6: retries ENOENT before post-terminal late_reconciliation_receipt / writer_termination_proof append (never lies consumed on zero write) and retries transient waiter-sync read failure on idempotent replay", async () => {
    // 68A: Single ENOENT on run file read before append of post-terminal `late_reconciliation_receipt`
    //      -> retries, persists BOTH command receipt and `late_effect_reconciled` fact, and finalizes handle!
    //      Persistent ENOENT -> throws and does NOT cache fake `consumed`!
    for (const cmdKind of ["late_reconciliation_receipt", "writer_termination_proof"] as const) {
      const jDir = path.join(tmpDir, `journal-r14-6a-${cmdKind}`);
      const runId = `run-r14-6a-${cmdKind}`;
      const runFileSuffix = `${crypto.createHash("sha256").update(runId, "utf8").digest("hex")}.json`;
      const bgTool: EngineToolSpec = {
        name: "park_bg_68a",
        schema: { type: "object", properties: {}, additionalProperties: false },
        effectClass: "external",
        conflictDomain: "dom-68a",
        resolveResources: () => ["res:68a"],
        executionMode: "background_job",
        async execute(_args, ctx) {
          return {
            kind: "accepted",
            jobId: "job-68a",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:68a"],
            deadlineMs: Date.now() + 60_000,
            finalCommitEpochFenced: true,
          };
        },
      };
      const jPrimary = new FileTransactionalJournal({ rootDir: jDir });
      const engPrimary = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "tc-68a", name: "park_bg_68a" } as const;
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "tc-68a", argsFragment: "{}" } as const;
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "tc-68a" } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
        ]).port,
        journal: jPrimary,
        defaultTools: [bgTool],
        autoResumeParked: false,
      });
      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "aux-68a-done" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        defaultTools: [bgTool],
        autoResumeParked: false,
      });

      const origHandle = await engPrimary.open(
        runId,
        { target: TEST_TARGET, input: "go", tools: [bgTool] },
        "in-68a",
      );
      for (let i = 0; i < 60; i++) {
        if ((await jPrimary.snapshot(runId))?.parked && engPrimary.getActiveDriverCount!() === 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      await engAux.submit(runId, "cmd-aux-68a", {
        type: "external_job_result",
        jobId: "job-68a",
        outcome: { kind: "completed", content: "ok", isError: false },
        writerStopped: true,
      });
      expect((await (await engAux.resume(runId)).waitForTerminal()).status).toBe("completed");

      // Persistent ENOENT on runFile read -> MUST throw (NEVER lie `consumed` with zero write)!
      fsFaultHooks.readFile = async (actualReadFile, ...args) => {
        if (String(args[0] ?? "").endsWith(runFileSuffix)) {
          const e = new Error("injected persistent runFile ENOENT") as NodeJS.ErrnoException;
          e.code = "ENOENT";
          throw e;
        }
        return actualReadFile(...args);
      };
      const postCmd =
        cmdKind === "late_reconciliation_receipt"
          ? ({
              type: "late_reconciliation_receipt",
              callKey: "1:0:park_bg_68a",
              jobId: "job-68a",
              outcomeSummary: "late-ok",
              writerStopped: true,
            } as const)
          : ({
              type: "writer_termination_proof",
              callKey: "1:0:park_bg_68a",
              jobId: "job-68a",
              evidence: "pid-dead",
            } as const);
      try {
        await expect(engPrimary.submit(runId, "cmd-post-68a", postCmd)).rejects.toThrow(/ENOENT/);
      } finally {
        fsFaultHooks.readFile = undefined;
      }

      // Single ENOENT on runFile read -> MUST retry, commit durably, finalize origHandle, and survive cold reopen!
      let singleEnoentLeft = 1;
      fsFaultHooks.readFile = async (actualReadFile, ...args) => {
        if (String(args[0] ?? "").endsWith(runFileSuffix) && singleEnoentLeft > 0) {
          singleEnoentLeft -= 1;
          const e = new Error("injected single runFile ENOENT") as NodeJS.ErrnoException;
          e.code = "ENOENT";
          throw e;
        }
        return actualReadFile(...args);
      };
      try {
        const rec = await engPrimary.submit(runId, "cmd-post-68a", postCmd);
        expect(singleEnoentLeft).toBe(0);
        expect(rec.status).toBe("consumed");
      } finally {
        fsFaultHooks.readFile = undefined;
      }

      const term = await Promise.race([
        origHandle.waitForTerminal(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("origHandle hung")), 1_500)),
      ]);
      expect(term.status).toBe("completed");

      // Cold reopen MUST see BOTH durable command receipt AND appended fact!
      const jCold = new FileTransactionalJournal({ rootDir: jDir });
      expect((await jCold.getCommandReceipt(runId, "cmd-post-68a"))?.receipt.status).toBe("consumed");
      const coldSnap = (await jCold.snapshot(runId))!;
      expect(
        coldSnap.facts.some(
          (f) =>
            f.type ===
            (cmdKind === "late_reconciliation_receipt"
              ? "late_effect_reconciled"
              : "writer_termination_verified"),
        ),
      ).toBe(true);
    }

    // 68B: Already durably `consumed` input `x` replayed on primary while waiter-sync `snapshot(runId)`
    //      hits a single transient read error -> retries & finalizes BOTH `waitForTerminal()` and `observe(runId, 0)`!
    {
      const jDir = path.join(tmpDir, "journal-r14-6b-idempotent-sync-retry");
      const runId = "run-r14-6b";
      const bgTool: EngineToolSpec = {
        name: "park_bg_68b",
        schema: { type: "object", properties: {}, additionalProperties: false },
        effectClass: "external",
        conflictDomain: "dom-68b",
        resolveResources: () => ["res:68b"],
        executionMode: "background_job",
        async execute(_args, ctx) {
          return {
            kind: "accepted",
            jobId: "job-68b",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:68b"],
            deadlineMs: Date.now() + 60_000,
            finalCommitEpochFenced: true,
          };
        },
      };
      const jReal = new FileTransactionalJournal({ rootDir: jDir });
      let failPrimarySnapshotOnce = false;
      let replayReads = 0;
      const jPrimaryWrapped: JournalPort = {
        isDurable: jReal.isDurable,
        authorityId: jReal.authorityId,
        listUnverifiedWritersInDomain: jReal.listUnverifiedWritersInDomain.bind(jReal),
        admitStart: jReal.admitStart.bind(jReal),
      openRun: (i) => jReal.openRun(i),
        append: (r, v, e, entries) => jReal.append(r, v, e, entries),
        commitMultiRun: (ops) => jReal.commitMultiRun(ops),
        claimRun: (r, ep) => jReal.claimRun(r, ep),
        // Only replay can wake the original waiter, even after a slow hint would time out.
        peekRunVersionHint: async () => -1,
        getCurrentWriterEpoch: (r) => jReal.getCurrentWriterEpoch(r),
        getCommandReceipt: (r, c) => jReal.getCommandReceipt(r, c),
        read: (r, v) => jReal.read(r, v),
        snapshot: async (r) => {
          if (r === runId && (failPrimarySnapshotOnce || replayReads)) replayReads++;
          if (failPrimarySnapshotOnce && r === runId) {
            failPrimarySnapshotOnce = false;
            const e = new Error("injected transient waiter-sync snapshot EIO") as NodeJS.ErrnoException;
            e.code = "EIO";
            throw e;
          }
          return jReal.snapshot(r);
        },
      };

      const engPrimary = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "tc-68b", name: "park_bg_68b" } as const;
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "tc-68b", argsFragment: "{}" } as const;
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "tc-68b" } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
        ]).port,
        journal: jPrimaryWrapped,
        defaultTools: [bgTool],
        autoResumeParked: false,
      });
      const engAux = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "aux-68b-done" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        defaultTools: [bgTool],
        autoResumeParked: false,
      });

      const origHandle = await engPrimary.open(
        runId,
        { target: TEST_TARGET, input: "go", tools: [bgTool] },
        "in-68b",
      );
      for (let i = 0; i < 60; i++) {
        if ((await jReal.snapshot(runId))?.parked && engPrimary.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }

      // Connect observer BEFORE aux consumes input x and seals terminal!
      const liveFacts: FactEvent[] = [];
      const obsDone = (async () => {
        for await (const env of engPrimary.observe(runId, 0)) {
          if (env.event.channel === "fact") liveFacts.push(env.event);
        }
      })();
      await new Promise((r) => setTimeout(r, 20));

      const cmdX = {
        type: "append_input" as const,
        parts: [{ type: "text" as const, text: "followup-x" }],
      };
      await engAux.submit(runId, "cmd-x-68b", cmdX);
      await engAux.submit(runId, "cmd-job-68b", {
        type: "external_job_result",
        jobId: "job-68b",
        outcome: { kind: "completed", content: "ok", isError: false },
        writerStopped: true,
      });
      expect((await (await engAux.resume(runId)).waitForTerminal()).status).toBe("completed");
      expect((await jReal.getCommandReceipt(runId, "cmd-x-68b"))?.receipt.status).toBe("consumed");

      // Replay already-consumed `cmd-x-68b` on primary with single transient snapshot EIO during waiter sync!
      failPrimarySnapshotOnce = true;
      const replayRec = await engPrimary.submit(runId, "cmd-x-68b", cmdX);
      expect(replayReads).toBeGreaterThanOrEqual(2);
      expect(failPrimarySnapshotOnce).toBe(false);
      expect(replayRec.status).toBe("consumed");

      // BOTH origHandle.waitForTerminal() AND connected observe(runId, 0) MUST resolve without any extra resume()!
      const origTerm = await Promise.race([
        origHandle.waitForTerminal(),
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("origHandle hung after idempotent replay")), 1_500),
        ),
      ]);
      expect(origTerm.status).toBe("completed");
      await Promise.race([
        obsDone,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("observe hung after idempotent replay")), 1_500),
        ),
      ]);
      expect(liveFacts.some((f) => f.type === "run_terminal")).toBe(true);
    }
  }, 25_000);

  // ─── 69. R15 #4B (P0): Retired Commit Marker Under EBUSY Never Regresses Root Budget Or Runnable Index ───

  it("R15 #4B: retires already-applied redo commit markers whose unlink hits EBUSY so replay never regresses shared root budget (80 <= 100, never 120) or hides newly opened runs from scanRunnable", async () => {
    // 69A-1: Direct FileTransactionalJournal.reserveSharedRootBudget with sustained EBUSY on first marker unlink
    //        -> A (40) + B (40) granted, C (40) denied under 100 hard budget; cold reopen retains BOTH A & B!
    {
      const jDir = path.join(tmpDir, "journal-r15-4b-direct");
      const txDir = path.join(jDir, "tx");
      const j = new FileTransactionalJournal({ rootDir: jDir });
      let pinnedMarkerPath: string | undefined;
      let blockPinnedMarker = true;

      fsFaultHooks.unlink = async (actualUnlink, targetPath) => {
        const p = String(targetPath);
        if (
          blockPinnedMarker &&
          p.startsWith(txDir) &&
          p.endsWith(".commit.json")
        ) {
          if (!pinnedMarkerPath) {
            pinnedMarkerPath = p;
          }
          if (p === pinnedMarkerPath) {
            const err = new Error("injected EBUSY on retired marker unlink") as NodeJS.ErrnoException;
            err.code = "EBUSY";
            throw err;
          }
        }
        return actualUnlink(targetPath);
      };

      try {
        const coord = new SharedBudgetLineageCoordinator(j);
        const rA = await coord.reserveSharedRootBudget({
          rootLeaseId: "r15-4b-direct-100",
          runId: "run-a",
          attemptId: "att-a",
          reservedTokens: 40,
          reservedCostMicros: 0,
          rootMaxTotalTokens: 100,
          hardBudget: true,
        });
        expect(rA.granted).toBe(true);
        expect(pinnedMarkerPath).toBeDefined();

        // Marker A is still stuck on disk under EBUSY; B reserves 40 and MUST succeed while A stays retired!
        const rB = await coord.reserveSharedRootBudget({
          rootLeaseId: "r15-4b-direct-100",
          runId: "run-b",
          attemptId: "att-b",
          reservedTokens: 40,
          reservedCostMicros: 0,
          rootMaxTotalTokens: 100,
          hardBudget: true,
        });
        expect(rB.granted).toBe(true);

        // Clear EBUSY before C attempts to reserve -> A's retired marker unlinks WITHOUT regressing B, so C MUST be denied!
        blockPinnedMarker = false;
        const rC = await coord.reserveSharedRootBudget({
          rootLeaseId: "r15-4b-direct-100",
          runId: "run-c",
          attemptId: "att-c",
          reservedTokens: 40,
          reservedCostMicros: 0,
          rootMaxTotalTokens: 100,
          hardBudget: true,
        });
        expect(rC.granted).toBe(false);
        expect(rC.reason).toBe("budget_exceeded");
      } finally {
        fsFaultHooks.unlink = undefined;
      }

      // Cold reopen: remaining budget is strictly 20 (both A=40 & B=40 preserved), and tx/ has 0 leftover markers!
      const jCold = new FileTransactionalJournal({ rootDir: jDir });
      const coordCold = new SharedBudgetLineageCoordinator(jCold);
      const r21 = await coordCold.reserveSharedRootBudget({
        rootLeaseId: "r15-4b-direct-100",
        runId: "run-d",
        attemptId: "att-21",
        reservedTokens: 21,
        reservedCostMicros: 0,
        rootMaxTotalTokens: 100,
        hardBudget: true,
      });
      expect(r21.granted).toBe(false);
      const r20 = await coordCold.reserveSharedRootBudget({
        rootLeaseId: "r15-4b-direct-100",
        runId: "run-d",
        attemptId: "att-20",
        reservedTokens: 20,
        reservedCostMicros: 0,
        rootMaxTotalTokens: 100,
        hardBudget: true,
      });
      expect(r20.granted).toBe(true);
      const leftoverTx = (await fs.readdir(txDir)).filter((f) => f.endsWith(".commit.json"));
      expect(leftoverTx).toHaveLength(0);
    }

    // 69A-2: Public run-tree API — 3 runs sharing a 100-token hard root lease (40 each).
    //        Pin the first root-budget `.commit.json` marker under EBUSY until after Run B commits its root reservation,
    //        then clear EBUSY before Run C -> A & B complete (total authoritative tokens === 80), C fails pre-send `limit_exceeded`!
    {
      const jDir = path.join(tmpDir, "journal-r15-4b-tree");
      const txDir = path.join(jDir, "tx");
      const rootLease = new HierarchicalBudgetLease({
        leaseId: "r15-4b-tree-100",
        maxTotalTokens: 100,
        hardBudget: true,
      });

      let modelCalls = 0;
      let releaseParent!: () => void;
      const parentGate = new Promise<void>((r) => {
        releaseParent = r;
      });
      let markParentStarted!: () => void;
      const parentStarted = new Promise<void>((r) => {
        markParentStarted = r;
      });
      let pinnedBudgetMarker: string | undefined;
      let holdBudgetMarkerBusy = true;

      fsFaultHooks.unlink = async (actualUnlink, targetPath) => {
        const p = String(targetPath);
        if (holdBudgetMarkerBusy && p.startsWith(txDir) && p.endsWith(".commit.json")) {
          if (!pinnedBudgetMarker) {
            try {
              const raw = await fs.readFile(p, "utf8");
              const marker = JSON.parse(raw);
              if (marker.runUpdates.some(({ doc }: { doc: { runId: string; coordinationState?: { attempts?: Record<string, { runId: string; status: string }> } } }) =>
                doc.runId === rootBudgetCoordStreamId(rootLease.leaseId) &&
                Object.values(doc.coordinationState?.attempts ?? {}).some(
                  (a) => a.runId === "r15-4b-p" && a.status === "reserved",
                ),
              )) {
                pinnedBudgetMarker = p;
              }
            } catch {
              // ignore
            }
          }
          if (p === pinnedBudgetMarker) {
            const err = new Error("injected EBUSY on tree budget marker unlink") as NodeJS.ErrnoException;
            err.code = "EBUSY";
            throw err;
          }
        }
        return actualUnlink(targetPath);
      };

      const port: ModelPort = {
        canContinue: () => true,
        countInputTokensUpperBound: () => 40,
        stream(req) {
          return (async function* () {
            modelCalls += 1;
            yield { type: "turn_start", frameSeq: 1 } as const;
            if (req.runId === "r15-4b-p") {
              markParentStarted();
              await parentGate;
            }
            yield { type: "text_delta", frameSeq: 2, text: `ok:${req.runId}` } as const;
            yield {
              type: "turn_end",
              frameSeq: 3,
              stopReason: "end_turn",
              usage: {
                uncachedInputTokens: 40,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 0,
                totalInputTokens: 40,
                authoritative: true,
              },
            } as const;
          })();
        },
      };

      try {
        const eng = createAgentEngine({
          modelPort: port,
          journal: new FileTransactionalJournal({ rootDir: jDir }),
        });
        const hP = await eng.open(
          "r15-4b-p",
          {
            target: TEST_TARGET,
            input: "parent",
            maxOutputTokens: 0,
            governance: { budgetLease: rootLease },
            limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
          },
          "in-p",
        );
        await parentStarted;
        expect(pinnedBudgetMarker).toBeDefined();

        // While Run A's root-budget marker is still stuck under EBUSY, Run B reserves 40 and completes!
        const hB = await eng.spawnSubRun!(
          "r15-4b-p",
          { runId: "r15-4b-b", input: "child-b", budgetSlice: { maxTotalTokens: 100 } },
          "in-b",
        );
        const termB = await hB.waitForTerminal();
        expect(termB.status).toBe("completed");
        expect(termB.usage.totalInputTokens + termB.usage.outputTokens).toBe(40);

        // Now release EBUSY before Run C reserves -> retired marker A cleans up cleanly without regressing B!
        holdBudgetMarkerBusy = false;

        const hC = await eng.spawnSubRun!(
          "r15-4b-p",
          { runId: "r15-4b-c", input: "child-c", budgetSlice: { maxTotalTokens: 100 } },
          "in-c",
        );
        const termC = await hC.waitForTerminal();
        expect(termC.status).toBe("limit_exceeded");
        expect(termC.usage.totalInputTokens + termC.usage.outputTokens).toBe(0);

        releaseParent();
        const termP = await hP.waitForTerminal();
        expect(termP.status).toBe("completed");
        expect(termP.usage.totalInputTokens + termP.usage.outputTokens).toBe(40);

        // Total model calls === 2, total authoritative usage === 80 (strictly <= 100, NEVER 120)!
        expect(modelCalls).toBe(2);
        const totalTokens =
          termP.usage.totalInputTokens +
          termP.usage.outputTokens +
          termB.usage.totalInputTokens +
          termB.usage.outputTokens +
          termC.usage.totalInputTokens +
          termC.usage.outputTokens;
        expect(totalTokens).toBe(80);
      } finally {
        fsFaultHooks.unlink = undefined;
      }
    }

    // 69B: Roll-forward `commitMultiRun` marker hits EBUSY on unlink, then `openRun` creates a new run
    //      -> cold `snapshot` shows `closed: false` AND `scanRunnable()` enumerates the new run!
    {
      const jDir = path.join(tmpDir, "journal-r15-4b-runnable");
      const txDir = path.join(jDir, "tx");
      let redoMarkerFile: string | undefined;
      const jInit = new FileTransactionalJournal({
        rootDir: jDir,
        onAfterMultiRunCommitMarker: (txId) => {
          redoMarkerFile = path.join(txDir, `${txId}.commit.json`);
          throw new Error("simulated crash after commitMultiRun redo marker");
        },
      });
      await jInit.openRun({
        runId: "r15-69b-p",
        inputId: "in-69b-p",
        payloadDigest: "dig-69b-p",
        writerEpoch: 1,
      });
      await jInit.openRun({
        runId: "r15-69b-c",
        inputId: "in-69b-c",
        payloadDigest: "dig-69b-c",
        writerEpoch: 1,
      });

      // Crash right after writing `commitMultiRun` redo marker so recovery must roll it forward!
      await expect(
        jInit.commitMultiRun([
          {
            runId: "r15-69b-p",
            expectedVersion: 0,
            writerEpoch: 1,
            entries: [
              {
                kind: "fact",
                event: {
                  channel: "fact",
                  runId: "r15-69b-p",
                  seq: 1,
                  version: 1,
                  type: "subrun_detached_from_parent",
                  transferId: "tx-69b",
                  childRunId: "r15-69b-c",
                  transferredTokens: 25,
                },
              },
            ],
          },
          {
            runId: "r15-69b-c",
            expectedVersion: 0,
            writerEpoch: 1,
            entries: [
              {
                kind: "fact",
                event: {
                  channel: "fact",
                  runId: "r15-69b-c",
                  seq: 1,
                  version: 1,
                  type: "subrun_promoted_to_background",
                  transferId: "tx-69b",
                  parentRunId: "r15-69b-p",
                  controllerId: "ctrl-69b",
                  transferredTokens: 25,
                },
              },
            ],
          },
        ]),
      ).rejects.toThrow("simulated crash after commitMultiRun redo marker");
      expect(redoMarkerFile).toBeDefined();

      // Inject sustained EBUSY on the rolled-forward marker unlink during recovery, then open a brand-new run!
      let holdMarkerBusy = true;
      fsFaultHooks.unlink = async (actualUnlink, targetPath) => {
        if (holdMarkerBusy && String(targetPath) === redoMarkerFile) {
          const err = new Error("injected EBUSY on recovery marker unlink") as NodeJS.ErrnoException;
          err.code = "EBUSY";
          throw err;
        }
        return actualUnlink(targetPath);
      };

      try {
        const jRec = new FileTransactionalJournal({ rootDir: jDir });
        expect((await jRec.snapshot("r15-69b-p"))?.version).toBe(1);
        expect((await jRec.snapshot("r15-69b-c"))?.version).toBe(1);

        const opened = await jRec.openRun({
          runId: "r15-69b-new",
          inputId: "in-69b-new",
          payloadDigest: "dig-69b-new",
          writerEpoch: 1,
        });
        expect(opened.created).toBe(true);
        // An identity reservation alone is not runnable. Publish the opening before
        // the stale marker is replayed, then verify it cannot revert the new index.
        expect((await jRec.scanRunnable()).runIds).not.toContain("r15-69b-new");
        await jRec.append("r15-69b-new", opened.version, opened.writerEpoch, [
          { kind: "fact", event: { channel: "fact", runId: "r15-69b-new", type: "run_opened",
            inputId: "in-69b-new", version: 1, seq: 1, initialHistoryLength: 0 } },
          { kind: "canonical", item: { kind: "user_input", seq: 2, commandId: "in-69b-new", parts: [{ type: "text", text: "go" }] } },
        ]);

        // Clear EBUSY and cold-reopen -> retired redo marker cleans up WITHOUT regressing runnable-index.json!
        holdMarkerBusy = false;
        const jCold = new FileTransactionalJournal({ rootDir: jDir });
        const snapNew = await jCold.snapshot("r15-69b-new");
        expect(snapNew).toBeDefined();
        expect(snapNew?.closed).toBe(false);
        const runnable = await jCold.scanRunnable();
        expect(runnable.runIds.includes("r15-69b-new")).toBe(true);
      } finally {
        fsFaultHooks.unlink = undefined;
      }
    }
  }, 30_000);

  // ─── 72. R15 #6 (P1): Idempotent Retry Of `late_reconciliation_receipt(writerStopped: true)` After Lost Append Ack Releases Held Resource Lock ───

  it("R15 #6: retrying late_reconciliation_receipt(writerStopped: true) after durable journal.append commits but loses confirmation releases the held resource lock (1 -> 0) and unblocks queued waiters while preserving uncertain terminal", async () => {
    const jDir = path.join(tmpDir, "journal-r15-6-lost-ack-lock-release");
    const jReal = new FileTransactionalJournal({ rootDir: jDir });
    const sharedLocks = new ResourceLockCoordinator();
    const runId1 = "run-r15-6-uncertain";
    const runId2 = "run-r15-6-waiter";

    let dropLateAppendAckOnce = false;
    const jWrapped: JournalPort = new Proxy(jReal, {
      get(target, prop, receiver) {
        if (prop === "append") {
          return async (
            runId: string,
            expectedVersion: number,
            writerEpoch: number,
            entries: readonly JournalRecord["entry"][],
          ) => {
            const res = await target.append(runId, expectedVersion, writerEpoch, entries);
            if (
              dropLateAppendAckOnce &&
              entries.some((e) => e.kind === "fact" && e.event.type === "late_effect_reconciled")
            ) {
              dropLateAppendAckOnce = false;
              throw new Error("simulated lost confirmation after durable late_reconciliation_receipt append");
            }
            return res;
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const writeResTool: EngineToolSpec = {
      name: "write_res_72",
      schema: { type: "object", properties: {}, additionalProperties: false },
      effectClass: "external",
      conflictDomain: "dom-72",
      resolveResources: () => ["res:shared-72"],
      executionMode: "background_job",
      async execute(_args, ctx) {
        return {
          kind: "accepted",
          jobId: "job-72-expired",
          ownerEpoch: ctx.writerEpoch,
          targetResources: ["res:shared-72"],
          deadlineMs: Date.now() - 1_000,
          finalCommitEpochFenced: false,
        };
      },
      reconcile: async () => ({
        state: "unknown",
        writerStopped: false,
        finalCommitEpochFenced: false,
      }),
    };

    let waiterExecuted = false;
    const waiterTool: EngineToolSpec = {
      name: "waiter_write_72",
      schema: { type: "object", properties: {}, additionalProperties: false },
      effectClass: "stateful_local",
      conflictDomain: "dom-72",
      resolveResources: () => ["res:shared-72"],
      async execute() {
        waiterExecuted = true;
        return "waiter-72-ok";
      },
    };

    const firstRun = makeScriptedModelPort([
        // The uncertain run may request a convergence turn. It must never consume Run 2's call.
        async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "tc-72-1", name: "write_res_72" } as const;
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "tc-72-1", argsFragment: "{}" } as const;
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "tc-72-1" } as const;
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
        },
    ]).port;
    const secondRun = makeScriptedModelPort([
        // Run 2 turn 1: request conflicting lock on res:shared-72
        async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "tc-72-2", name: "waiter_write_72" } as const;
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "tc-72-2", argsFragment: "{}" } as const;
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "tc-72-2" } as const;
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
        },
        // Run 2 turn 2: complete
        async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "waiter-done" } as const;
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
        },
    ]).port;
    const eng = createAgentEngine({
      modelPort: {
        canContinue: () => true,
        stream: (req) => (req.runId === runId1 ? firstRun : secondRun).stream(req),
      },
      journal: jWrapped,
      lockCoordinator: sharedLocks,
      defaultTools: [writeResTool, waiterTool],
      autoResumeParked: false,
    });

    // Run 1 parks and reconciles as `uncertain`, leaving 1 held resource lock on res:shared-72!
    const h1 = await eng.open(runId1, { target: TEST_TARGET, input: "go-1", tools: [writeResTool] }, "in-72-1");
    for (let i = 0; i < 60; i++) {
      const snap = await jReal.snapshot(runId1);
      if ((snap?.parked || snap?.closed) && eng.getActiveDriverCount!() === 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    if (!(await jReal.snapshot(runId1))?.closed) {
      await eng.resume(runId1);
    }
    const term1 = await h1.waitForTerminal();
    expect(term1.status).toBe("uncertain");
    expect(sharedLocks.activeHoldCount).toBe(1);

    const callKey1 = term1.settlements[0]!.callKey;
    expect(callKey1).toBeTruthy();

    // Launch conflicting Run 2 -> MUST stay queued behind Run 1's held lock!
    const h2 = await eng.open(runId2, { target: TEST_TARGET, input: "go-2", tools: [waiterTool] }, "in-72-2");
    await new Promise((r) => setTimeout(r, 80));
    expect(waiterExecuted).toBe(false);
    expect(sharedLocks.activeHoldCount).toBe(1);

    const lateCmd = {
      type: "late_reconciliation_receipt" as const,
      callKey: callKey1,
      jobId: "job-72-expired",
      outcomeSummary: "remote writer drained and stopped",
      writerStopped: true,
    };

    // The operation is already durable when its append acknowledgement is lost.
    dropLateAppendAckOnce = true;
    const first = await eng.submit(runId1, "cmd-late-72", lateCmd);
    expect(dropLateAppendAckOnce).toBe(false);
    expect(first.status).toBe("consumed");

    const term2 = await Promise.race([
      h2.waitForTerminal(),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("queued conflicting waiter stayed blocked after commit")), 3_000),
      ),
    ]);
    expect(term2.status).toBe("completed");
    expect(waiterExecuted).toBe(true);
    expect(sharedLocks.activeHoldCount).toBe(0);

    // Cold journal verification: sealed `uncertain` terminal unchanged, exactly 1 `late_effect_reconciled` fact & 1 `consumed` receipt!
    expect(await eng.submit(runId1, "cmd-late-72", lateCmd)).toEqual(first);
    const jCold = new FileTransactionalJournal({ rootDir: jDir });
    const coldSnap = (await jCold.snapshot(runId1))!;
    expect(coldSnap.terminal?.status).toBe("uncertain");
    expect(coldSnap.terminal?.version).toBe(term1.version);
    expect(coldSnap.facts.filter((f) => f.type === "late_effect_reconciled")).toHaveLength(1);
    expect((await jCold.getCommandReceipt(runId1, "cmd-late-72"))?.receipt.status).toBe("consumed");
  }, 20_000);

  // ─── 73. R16 #4B: Strict v1 Redo Marker Schema Validation (Missing Numeric txSeq Fails Closed Without Regressing Ledgers) ───

  it("R16 #4B: fails closed on corrupt redo commit marker missing mandatory numeric txSeq without regressing existing rootBudgets or runnable-index", async () => {
    const jDir = path.join(tmpDir, "journal-r16-4b-strict-v1-marker");
    const jSeed = new FileTransactionalJournal({ rootDir: jDir });
    const coordSeed = new SharedBudgetLineageCoordinator(jSeed);
    const rootLeaseId = "r16-v1-root-100";
    expect(
      (
        await coordSeed.reserveSharedRootBudget({
          rootLeaseId,
          runId: "run-a",
          attemptId: "att-a",
          reservedTokens: 40,
          reservedCostMicros: 0,
          rootMaxTotalTokens: 100,
          hardBudget: true,
        })
      ).granted,
    ).toBe(true);
    expect(
      (
        await coordSeed.reserveSharedRootBudget({
          rootLeaseId,
          runId: "run-b",
          attemptId: "att-b",
          reservedTokens: 40,
          reservedCostMicros: 0,
          rootMaxTotalTokens: 100,
          hardBudget: true,
        })
      ).granted,
    ).toBe(true);

    const corruptMarkerPath = path.join(jDir, "tx", "0000000000000001-corrupt.commit.json");
    await fs.writeFile(
      corruptMarkerPath,
      JSON.stringify({
        schemaVersion: 1,
        txId: "0000000000000001-corrupt",
        runUpdates: [],
        domainUpdates: [],
      }),
      "utf8",
    );

    const jCold = new FileTransactionalJournal({ rootDir: jDir });
    await expect(
      new SharedBudgetLineageCoordinator(jCold).reserveSharedRootBudget({
        rootLeaseId,
        runId: "run-c",
        attemptId: "att-c",
        reservedTokens: 40,
        reservedCostMicros: 0,
        rootMaxTotalTokens: 100,
        hardBudget: true,
      }),
    ).rejects.toThrow(/Invalid or unreadable write-ahead commit marker/);

    // Removing the corrupt marker confirms both att-a (40) & att-b (40) stayed untouched on disk (C 40 denied)!
    await fs.unlink(corruptMarkerPath);
    const jVerify = new FileTransactionalJournal({ rootDir: jDir });
    const rC = await new SharedBudgetLineageCoordinator(jVerify).reserveSharedRootBudget({
      rootLeaseId,
      runId: "run-c",
      attemptId: "att-c",
      reservedTokens: 40,
      reservedCostMicros: 0,
      rootMaxTotalTokens: 100,
      hardBudget: true,
    });
    expect(rC.granted).toBe(false);
    expect(rC.reason).toBe("budget_exceeded");
  }, 15_000);

  it("NotificationSlot: isolates cross-category same-ID coexistence and arbitrary literal IDs across submit(), direct JournalPort.append(), compactRun, and cold resume", async () => {
    // Part A: Same literal ID `"42"` coexisting across approval, external job, and queued input;
    // expired approval `"42"` and consumed input `"42"` never shadow external job `"42"`.
    {
      const jDir = path.join(tmpDir, "journal-notif-bijection-same-id");
      const j1 = new FileTransactionalJournal({ rootDir: jDir });
      const bgTool: EngineToolSpec = {
        name: "notif_bg_job",
        schema: { type: "object", properties: {}, additionalProperties: false },
        effectClass: "external",
        conflictDomain: "dom-notif-job",
        resolveResources: () => ["res:notif-job"],
        executionMode: "background_job",
        async execute(_args, ctx) {
          return {
            kind: "accepted",
            jobId: "42",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:notif-job"],
            deadlineMs: Date.now() + 60_000,
            finalCommitEpochFenced: true,
          };
        },
      };
      const gatedTool: EngineToolSpec = {
        name: "notif_gated_op",
        schema: { type: "object", properties: {}, additionalProperties: false },
        effectClass: "stateful_local",
        conflictDomain: "dom-notif-appr",
        async execute() {
          return { kind: "completed", content: "gated-ok", isError: false };
        },
      };
      const policyGate: PolicyGate = {
        authorize(req) {
          if (req.toolName === "notif_gated_op") {
            return {
              decision: "require_approval",
              policyRev: "p1",
              ticket: {
                requestId: "42",
                toolName: req.toolName,
                targetResources: req.targetResources,
                effectClass: req.effectClass,
                argsDigest: req.argsDigest,
                reason: "approval with same id 42",
                deadlineMs: Date.now() + 80,
              },
            };
          }
          return { decision: "allow", policyRev: "p1" };
        },
        reauthorizeOnAcquire() {
          return { decision: "allow", policyRev: "p1" };
        },
      };
      const engInit = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: "tc-job-42",
              name: "notif_bg_job",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "tc-job-42",
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: "tc-job-42",
            } as const;
            yield {
              type: "tool_call_start",
              frameSeq: 5,
              sourceIndex: 1,
              providerCallId: "tc-appr-42",
              name: "notif_gated_op",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 6,
              sourceIndex: 1,
              providerCallId: "tc-appr-42",
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 7,
              sourceIndex: 1,
              providerCallId: "tc-appr-42",
            } as const;
            yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" } as const;
          },
        ]).port,
        journal: j1,
        defaultGovernance: { policyGate },
        defaultTools: [bgTool, gatedTool],
        autoResumeParked: false,
      });

      const runId = "run-notif-same-id-42";
      await engInit.open(
        runId,
        { target: TEST_TARGET, input: "go", tools: [bgTool, gatedTool] },
        "42",
      );
      for (let i = 0; i < 60; i++) {
        if ((await j1.snapshot(runId))?.parked && engInit.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect((await j1.snapshot(runId))?.parked).toBe(true);

      // Let approval `"42"` expire while submitting external job result `"42"` and queued input `"42-follow"`.
      await new Promise((r) => setTimeout(r, 120));
      await engInit.submit(runId, "cmd-job-42", {
        type: "external_job_result",
        jobId: "42",
        outcome: { kind: "completed", content: "job-42-done", isError: false },
        writerStopped: true,
      });
      await engInit.submit(runId, "42-follow", {
        type: "append_input",
        parts: [{ type: "text", text: "follow-up" }],
      });
      await j1.compactRun(runId);

      const jCold = new FileTransactionalJournal({ rootDir: jDir });
      const scan = await jCold.scanRunnable(Date.now());
      expect(scan.runIds).toContain(runId);

      const engCold = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "all-done" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: jCold,
        defaultGovernance: { policyGate },
        defaultTools: [bgTool, gatedTool],
        autoResumeParked: false,
      });
      const term = await (await engCold.resume(runId)).waitForTerminal();
      expect(term.status).toBe("completed");
      expect(term.settlements.find((s) => s.toolName === "notif_bg_job")?.status).toBe("ok");
      expect(term.settlements.find((s) => s.toolName === "notif_gated_op")?.notStartedReason).toBe(
        "approval_expired",
      );
      expect((await jCold.getCommandReceipt(runId, "cmd-job-42"))?.receipt.status).toBe("consumed");
    }

    // Part B: Arbitrary adversarial literal job IDs via both submit() and direct JournalPort.append()
    const adversarialIds = [
      '["approval","42"]',
      '["extjob_bare","42"]',
      "approval:42",
      "input:42",
      "legslot:42",
    ];
    for (let idx = 0; idx < adversarialIds.length; idx++) {
      const literalId = adversarialIds[idx]!;
      const viaDirectJournal = idx % 2 === 1;
      const jDir = path.join(tmpDir, `journal-notif-adv-${idx}`);
      const j = new FileTransactionalJournal({ rootDir: jDir });
      const jobTool: EngineToolSpec = {
        name: "adv_job",
        schema: { type: "object", properties: {}, additionalProperties: false },
        effectClass: "external",
        conflictDomain: "dom-adv",
        resolveResources: () => ["res:adv"],
        executionMode: "background_job",
        async execute(_args, ctx) {
          return {
            kind: "accepted",
            jobId: literalId,
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:adv"],
            deadlineMs: Date.now() + 60_000,
            finalCommitEpochFenced: true,
          };
        },
      };
      const eng = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: "tc-adv",
              name: "adv_job",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "tc-adv",
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: "tc-adv",
            } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
        ]).port,
        journal: j,
        defaultTools: [jobTool],
        autoResumeParked: false,
      });

      const runId = `run-adv-${idx}`;
      await eng.open(runId, { target: TEST_TARGET, input: "go", tools: [jobTool] }, `in-${idx}`);
      for (let i = 0; i < 60; i++) {
        if ((await j.snapshot(runId))?.parked && eng.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect((await j.snapshot(runId))?.parked).toBe(true);

      const cmdId = `cmd-adv-${idx}`;
      if (viaDirectJournal) {
        const snap = (await j.snapshot(runId))!;
        await j.append(runId, snap.version, snap.writerEpoch, [
          {
            kind: "buffered_notification",
            requestId: literalId,
            commandId: cmdId,
            payload: {
              jobId: literalId,
              outcome: { kind: "completed", content: `ok:${literalId}`, isError: false },
              writerStopped: true,
            },
          },
          {
            kind: "command_receipt",
            commandId: cmdId,
            digest: `dig-${idx}`,
            receipt: { runId, commandId: cmdId, status: "accepted_in_run" },
          },
        ]);
      } else {
        await eng.submit(runId, cmdId, {
          type: "external_job_result",
          jobId: literalId,
          outcome: { kind: "completed", content: `ok:${literalId}`, isError: false },
          writerStopped: true,
        });
      }
      await j.compactRun(runId);

      const jCold = new FileTransactionalJournal({ rootDir: jDir });
      expect((await jCold.scanRunnable(Date.now())).runIds).toContain(runId);
      const engCold = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "done" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: jCold,
        defaultTools: [jobTool],
        autoResumeParked: false,
      });
      const term = await (await engCold.resume(runId)).waitForTerminal();
      expect(term.status).toBe("completed");
      expect(term.settlements[0]?.status).toBe("ok");
      expect((await jCold.getCommandReceipt(runId, cmdId))?.receipt.status).toBe("consumed");
    }

    // Part C: Direct JournalPort.append notification_consumed without `slot` for literal `'["approval","42"]'`
    // bare job consumes ONLY the bare job slot (never approval `'42'`), and explicit `slot: extjob_keyed`
    // without duplicating `payload.callKey` never triggers false `ambiguousAtArrival`.
    {
      const jDir = path.join(tmpDir, "journal-notif-part-c");
      const j = new FileTransactionalJournal({ rootDir: jDir });
      await j.openRun({
        runId: "run-part-c",
        inputId: "in-part-c",
        payloadDigest: "dig-part-c",
        writerEpoch: 1,
      });
      const literalBareJobId = '["approval","42"]';
      const s0 = (await j.snapshot("run-part-c"))!;
      await j.append("run-part-c", s0.version, s0.writerEpoch, [
        {
          kind: "buffered_notification",
          requestId: "42",
          slot: { kind: "approval", requestId: "42" },
          commandId: "cmd-appr-42",
          payload: { notificationKind: "approval_decision", approvalRequestId: "42", approved: true },
        },
        {
          kind: "buffered_notification",
          requestId: literalBareJobId,
          commandId: "cmd-bare-lit",
          payload: {
            jobId: literalBareJobId,
            outcome: { kind: "completed", content: "bare-lit-ok", isError: false },
            writerStopped: true,
          },
        },
        {
          kind: "dispatch_intent",
          callKey: "att-1:c0",
          toolName: "job_x",
          effectIdempotencyKey: "k0",
          argsDigest: "d0",
          jobId: "shared-job",
          targetResources: ["res:0"],
          conflictDomain: "dom-c",
          effectOutcome: "pending",
          writerLiveness: "alive",
        },
        {
          kind: "dispatch_intent",
          callKey: "att-1:c1",
          toolName: "job_x",
          effectIdempotencyKey: "k1",
          argsDigest: "d1",
          jobId: "shared-job",
          targetResources: ["res:1"],
          conflictDomain: "dom-c",
          effectOutcome: "pending",
          writerLiveness: "alive",
        },
      ]);
      const s1 = (await j.snapshot("run-part-c"))!;
      await j.append("run-part-c", s1.version, s1.writerEpoch, [
        {
          kind: "notification_consumed",
          requestId: literalBareJobId,
        },
        {
          kind: "buffered_notification",
          requestId: "shared-job",
          slot: { kind: "extjob_keyed", callKey: "att-1:c0", jobId: "shared-job" },
          commandId: "cmd-keyed-slot",
          payload: {
            notificationKind: "external_job_result",
            jobId: "shared-job",
            outcome: { kind: "completed", content: "keyed-ok", isError: false },
            writerStopped: true,
          },
        },
      ]);
      const bufAfter = await j.getBufferedNotifications("run-part-c");
      expect(bufAfter["42"]?.payload["approved"]).toBe(true);
      expect(bufAfter[literalBareJobId]).toBeUndefined();
      expect(bufAfter["shared-job"]?.payload["ambiguousAtArrival"]).toBeUndefined();
    }
  }, 30_000);

  // ─── 78. R18 #5 (P1): Cutpoint 2 Approval Recovery + Same-ID Job, Dual-Backend `commandId` Binding & Lossless `getBufferedNotifications` ───

  it("R18 #5 P1: keeps typed approval slot on Cutpoint 2 crash recovery so subsequent same-ID job '42' completes, binds JournalPort.append notification_consumed by commandId across File & Memory backends, and disambiguates getBufferedNotifications losslessly", async () => {
    const distEngineUrl = pathToFileURL(path.resolve(__dirname, "../../dist/durable.js")).href;

    // 78A: Real child OS process SIGKILL after approved tool '42' started (before settlement) ->
    //      new engine reconciles approval '42' -> next turn parks external job '42' ->
    //      submit external_job_result('42') -> compactRun -> cold scanRunnable & resume MUST complete with `consumed`!
    {
      const jDir = path.join(tmpDir, "journal-r18-5-cutpoint2-same-id");
      const markerFile = path.join(tmpDir, "r18-5-approval-42-done.txt");
      const runId = "run-r18-5-same-id-42";

      const crashScript = path.join(tmpDir, "r18-5-child-crash.mjs");
      await fs.writeFile(
        crashScript,
        [
          "import * as fs from 'node:fs/promises';",
          `import { createAgentEngine, FileTransactionalJournal } from ${JSON.stringify(distEngineUrl)};`,
          `const j = new FileTransactionalJournal({ rootDir: ${JSON.stringify(jDir)} });`,
          "const apprTool = {",
          "  name: 'approved_write',",
          "  description: 'write requiring approval 42',",
          "  effectClass: 'external',",
          "  conflictDomain: 'dom-appr-42',",
          "  resolveResources: () => ['res:appr-42'],",
          "  schema: { type: 'object', properties: { v: { type: 'string' } }, required: ['v'] },",
          "  async execute() {",
          `    await fs.writeFile(${JSON.stringify(markerFile)}, 'committed', 'utf8');`,
          "    await new Promise(() => {});",
          "    return { kind: 'completed', content: 'unreachable', isError: false };",
          "  },",
          "};",
          "const policyGate = {",
          "  authorize(ctx) {",
          "    if (ctx.toolName === 'approved_write') {",
          "      return {",
          "        decision: 'require_approval',",
          "        policyRev: 'p1',",
          "        ticket: {",
          "          requestId: '42',",
          "          policyRev: 'p1',",
          "          toolName: 'approved_write',",
          "          targetResources: ctx.targetResources,",
          "          effectClass: 'external',",
          "          argsDigest: ctx.argsDigest,",
          "          deadlineMs: Date.now() + 60_000,",
          "          requiresCrossRestartDurability: true,",
          "        },",
          "      };",
          "    }",
          "    return { decision: 'allow', policyRev: 'p1' };",
          "  },",
          "  reauthorizeOnAcquire: () => ({ decision: 'allow', policyRev: 'p1' }),",
          "};",
          "const modelPort = {",
          "  canContinue: () => true,",
          "  async *stream() {",
          "    yield { type: 'turn_start', frameSeq: 1 };",
          "    yield { type: 'tool_call_start', frameSeq: 2, sourceIndex: 0, providerCallId: 'c-appr', name: 'approved_write' };",
          "    yield { type: 'tool_call_delta', frameSeq: 3, sourceIndex: 0, providerCallId: 'c-appr', argsFragment: JSON.stringify({ v: 'ok' }) };",
          "    yield { type: 'tool_call_end', frameSeq: 4, sourceIndex: 0, providerCallId: 'c-appr' };",
          "    yield { type: 'turn_end', frameSeq: 5, stopReason: 'tool_use' };",
          "  },",
          "};",
          "const eng = createAgentEngine({ modelPort, journal: j, defaultTools: [apprTool], defaultGovernance: { policyGate }, autoResumeParked: false });",
          `await eng.open(${JSON.stringify(runId)}, { target: { provider: 'mock', endpoint: 'https://mock.local', authDomain: 'default', protocol: 'openai-responses', model: 'm1' }, input: 'go', maxOutputTokens: 64, tools: [apprTool], governance: { policyGate } }, 'in-42');`,
          `for (let i = 0; i < 120; i++) { if ((await j.snapshot(${JSON.stringify(runId)}))?.parked && eng.getActiveDriverCount() === 0) break; await new Promise((r) => setTimeout(r, 15)); }`,
          `await eng.submit(${JSON.stringify(runId)}, 'cmd-appr-42', { type: 'approval_decision', requestId: '42', approved: true });`,
          `await eng.resume(${JSON.stringify(runId)});`,
          "setInterval(() => {}, 1000);",
        ].join("\n"),
        "utf8",
      );

      let crashStderr = "";
      let childExitedEarly: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      const proc = spawn(process.execPath, [crashScript], {
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
      });
      proc.stderr?.on("data", (chunk) => {
        crashStderr += String(chunk);
      });
      const procExitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          proc.on("error", reject);
          proc.on("exit", (code, signal) => {
            childExitedEarly = { code, signal };
            resolve({ code, signal });
          });
        },
      );
      try {
        for (let i = 0; i < 200; i++) {
          const exists = await fs
            .access(markerFile)
            .then(() => true)
            .catch(() => false);
          if (exists) break;
          if (childExitedEarly) {
            throw new Error(
              `78A child exited before writing markerFile (code=${childExitedEarly.code}, signal=${childExitedEarly.signal}): ${crashStderr}`,
            );
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(await fs.readFile(markerFile, "utf8")).toBe("committed");
        proc.kill("SIGKILL");
        const crashExit = await procExitPromise;
        expect(crashExit.code !== 0 || crashExit.signal === "SIGKILL").toBe(true);
      } finally {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGKILL");
        }
      }

      // Step 2: Recovery engine reconciles completed `approved_write` (approval '42') and next model turn starts job '42'!
      const apprToolRec: EngineToolSpec = {
        name: "approved_write",
        description: "write requiring approval 42",
        effectClass: "external",
        conflictDomain: "dom-appr-42",
        resolveResources: () => ["res:appr-42"],
        schema: { type: "object", properties: { v: { type: "string" } }, required: ["v"] },
        async execute() {
          throw new Error("must NOT re-execute already-committed approved_write");
        },
        async reconcile() {
          const exists = await fs
            .access(markerFile)
            .then(() => true)
            .catch(() => false);
          return exists
            ? {
                state: "committed" as const,
                writerStopped: true,
                outcome: { kind: "completed" as const, content: "reconciled-appr-ok", isError: false },
              }
            : { state: "not_started" as const, writerStopped: true };
        },
      };
      let acceptedCallKey: string | undefined;
      const bgJobTool: EngineToolSpec = {
        name: "bg_job",
        description: "external job with jobId 42",
        effectClass: "external",
        conflictDomain: "dom-r18-job",
        resolveResources: () => ["res:job-42"],
        executionMode: "background_job",
        schema: { type: "object", properties: {} },
        async execute(_args, ctx) {
          acceptedCallKey = ctx.callKey;
          return {
            kind: "accepted",
            jobId: "42",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:job-42"],
            deadlineMs: Date.now() + 60_000,
          };
        },
      };
      const allowAllGate: PolicyGate = {
        authorize: () => ({ decision: "allow", policyRev: "p1" }),
        reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
      };

      const jMid = new FileTransactionalJournal({ rootDir: jDir });
      const engMid = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: "c-job-42",
              name: "bg_job",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "c-job-42",
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: "c-job-42",
            } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
        ]).port,
        journal: jMid,
        defaultTools: [apprToolRec, bgJobTool],
        defaultGovernance: { policyGate: allowAllGate },
        autoResumeParked: false,
      });
      await engMid.resume(runId);
      for (let i = 0; i < 80; i++) {
        if ((await jMid.snapshot(runId))?.parked && engMid.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect((await jMid.snapshot(runId))?.parked).toBe(true);

      // The recovered write did not prove absence of a job. Only the accepted call can
      // disambiguate this receipt, even though the approval also used the string "42".
      expect(acceptedCallKey).toBeTruthy();
      expect((await jMid.getCommandReceipt(runId, "cmd-appr-42"))?.receipt.status).toBe("consumed");
      await engMid.submit(runId, "bare-job-42", {
        type: "external_job_result", jobId: "42",
        outcome: { kind: "completed", content: "ambiguous" }, writerStopped: true,
      });
      expect((await jMid.scanRunnable(Date.now())).runIds).not.toContain(runId);
      expect((await jMid.getCommandReceipt(runId, "bare-job-42"))?.receipt.status).toBe("accepted_in_run");
      await engMid.submit(runId, "cmd-job-42", {
        type: "external_job_result",
        jobId: "42",
        callKey: acceptedCallKey,
        outcome: { kind: "completed", content: "job-42-ok", isError: false },
        writerStopped: true,
      });
      await jMid.compactRun(runId);

      // Step 3: Cold open -> scanRunnable MUST find runId, resume MUST complete with both settlements ok & receipt consumed!
      const jCold = new FileTransactionalJournal({ rootDir: jDir });
      expect((await jCold.scanRunnable(Date.now())).runIds).toContain(runId);
      const engCold = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "all-done" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: jCold,
        defaultTools: [apprToolRec, bgJobTool],
        defaultGovernance: { policyGate: allowAllGate },
        autoResumeParked: false,
      });
      const term = await (await engCold.resume(runId)).waitForTerminal();
      expect(term.status).toBe("completed");
      expect(term.settlements.filter((s) => s.status === "ok")).toHaveLength(2);
      expect((await jCold.getCommandReceipt(runId, "cmd-job-42"))?.receipt.status).toBe("consumed");
      expect(term.settlements[1]).toMatchObject({ callKey: acceptedCallKey, content: [{ text: "job-42-ok" }] });
      expect((await jCold.getCommandReceipt(runId, "bare-job-42"))?.receipt.status).toBe("sealed_unconsumed");
    }

    // 78B: Dual-backend (FileTransactionalJournal + MemoryJournal) direct `JournalPort.append`:
    //      (1) approval '42' (cmd-app) + job '42' (cmd-job) buffered -> `notification_consumed` with
    //          `commandId: 'cmd-app'` (omitting `slot`) removes ONLY approval '42', advances ONLY `cmd-app`,
    //          leaves job '42' buffered & `cmd-job` as `accepted_in_run`;
    //      (2) approval '42' (cmd-app) + literal job `'["approval","42"]'` (cmd-job) buffered ->
    //          repeating bare `notification_consumed` twice (with OR without `commandId`) NEVER deletes approval '42';
    //      (3) `getBufferedNotifications` exposes all 3 coexisting entries without diagnostic key overwrite!
    for (const backend of ["file", "memory"] as const) {
      const j =
        backend === "file"
          ? new FileTransactionalJournal({ rootDir: path.join(tmpDir, "journal-r18-5-direct-file") })
          : new MemoryJournal();

      // (1) commandId-bound consumption without `slot`
      const r1 = `run-cmdbind-${backend}`;
      await j.openRun({ runId: r1, inputId: "in1", payloadDigest: "d1", writerEpoch: 1 });
      const s10 = (await j.snapshot(r1))!;
      await j.append(r1, s10.version, s10.writerEpoch, [
        {
          kind: "buffered_notification",
          requestId: "42",
          slot: { kind: "approval", requestId: "42" },
          commandId: "cmd-app",
          payload: { notificationKind: "approval_decision", approvalRequestId: "42", approved: true },
        },
        {
          kind: "command_receipt",
          commandId: "cmd-app",
          digest: "d-app",
          receipt: { runId: r1, commandId: "cmd-app", status: "accepted_in_run" },
        },
        {
          kind: "buffered_notification",
          requestId: "42",
          slot: { kind: "extjob_bare", jobId: "42" },
          commandId: "cmd-job",
          payload: {
            notificationKind: "external_job_result",
            jobId: "42",
            outcome: { kind: "completed", content: "job-ok", isError: false },
            writerStopped: true,
          },
        },
        {
          kind: "command_receipt",
          commandId: "cmd-job",
          digest: "d-job",
          receipt: { runId: r1, commandId: "cmd-job", status: "accepted_in_run" },
        },
      ]);
      const s11 = (await j.snapshot(r1))!;
      await j.append(r1, s11.version, s11.writerEpoch, [
        { kind: "notification_consumed", requestId: "42", commandId: "cmd-app" },
      ]);
      const s12 = (await j.snapshot(r1))!;
      expect(Object.keys(s12.bufferedNotifications ?? {})).toEqual(['["extjob_bare","42"]']);
      expect(s12.notificationSlotByCommandId?.["cmd-app"]).toBe('["approval","42"]');
      expect(s12.notificationSlotByCommandId?.["cmd-job"]).toBe('["extjob_bare","42"]');
      if (j instanceof FileTransactionalJournal) {
        expect((await j.getCommandReceipt(r1, "cmd-app"))?.receipt.status).toBe("consumed");
        expect((await j.getCommandReceipt(r1, "cmd-job"))?.receipt.status).toBe("accepted_in_run");
      }

      // (1b) Unmatched `commandId` omitting `slot` MUST NOT clobber job '42' owned by `cmd-job`!
      await j.append(r1, s12.version, s12.writerEpoch, [
        { kind: "notification_consumed", requestId: "42", commandId: "cmd-other" },
      ]);
      const s13 = (await j.snapshot(r1))!;
      expect(Object.keys(s13.bufferedNotifications ?? {})).toEqual(['["extjob_bare","42"]']);
      if (j instanceof FileTransactionalJournal) {
        expect((await j.getCommandReceipt(r1, "cmd-job"))?.receipt.status).toBe("accepted_in_run");
      }

      // (1c) File backend: after `compactRun` prunes approval '42' (`cmd-app`), a duplicate bare
      //      `notification_consumed` carrying `cmd-app` MUST NOT clobber buffered job '42' (`cmd-job`),
      //      in EITHER `snapshot` OR cold `reconstructRunState` (`resume`)!
      if (j instanceof FileTransactionalJournal) {
        const rPostComp = "run-r18-5-post-compact-dup-cmd";
        const jPcDir = path.join(tmpDir, "journal-r18-5-post-compact-dup-cmd");
        const jPc = new FileTransactionalJournal({ rootDir: jPcDir });
        const bg42Tool: EngineToolSpec = {
          name: "bg_42",
          description: "background job 42",
          effectClass: "external",
          conflictDomain: "dom-pc-42",
          resolveResources: () => ["res:pc-42"],
          executionMode: "background_job",
          schema: { type: "object", properties: {} },
          async execute(_args, ctx) {
            return {
              kind: "accepted",
              jobId: "42",
              ownerEpoch: ctx.writerEpoch,
              targetResources: ["res:pc-42"],
              deadlineMs: Date.now() + 60_000,
            };
          },
        };
        const engPc1 = createAgentEngine({
          modelPort: makeScriptedModelPort([
            async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "c-pc-42",
                name: "bg_42",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "c-pc-42",
                argsFragment: "{}",
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "c-pc-42",
              } as const;
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
            },
          ]).port,
          journal: jPc,
          defaultTools: [bg42Tool],
          autoResumeParked: false,
        });
        await engPc1.open(
          rPostComp,
          { target: TEST_TARGET, input: "go", maxOutputTokens: 64, tools: [bg42Tool] },
          "in-pc",
        );
        for (let i = 0; i < 80; i++) {
          if ((await jPc.snapshot(rPostComp))?.parked && engPc1.getActiveDriverCount!() === 0) {
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        // Buffer & consume approval '42' (`cmd-app-pc`), buffer job '42' (`cmd-job-pc`), compact, then append duplicate bare `cmd-app-pc` + unmatched `cmd-stranger`!
        const spc0 = (await jPc.snapshot(rPostComp))!;
        await jPc.append(rPostComp, spc0.version, spc0.writerEpoch, [
          {
            kind: "buffered_notification",
            requestId: "42",
            slot: { kind: "approval", requestId: "42" },
            commandId: "cmd-app-pc",
            payload: { notificationKind: "approval_decision", approvalRequestId: "42", approved: true },
          },
          {
            kind: "notification_consumed",
            requestId: "42",
            commandId: "cmd-app-pc",
          },
        ]);
        await engPc1.submit(rPostComp, "cmd-job-pc", {
          type: "external_job_result",
          jobId: "42",
          outcome: { kind: "completed", content: "pc-job-42-ok", isError: false },
          writerStopped: true,
        });
        await jPc.compactRun(rPostComp);
        const spc1 = (await jPc.snapshot(rPostComp))!;
        await jPc.append(rPostComp, spc1.version, spc1.writerEpoch, [
          { kind: "notification_consumed", requestId: "42", commandId: "cmd-app-pc" },
          { kind: "notification_consumed", requestId: "42", commandId: "cmd-stranger" },
        ]);
        const jPcCold = new FileTransactionalJournal({ rootDir: jPcDir });
        expect((await jPcCold.scanRunnable(Date.now())).runIds).toContain(rPostComp);
        const engPcCold = createAgentEngine({
          modelPort: makeScriptedModelPort([
            async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "pc-done" } as const;
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
            },
          ]).port,
          journal: jPcCold,
          defaultTools: [bg42Tool],
          autoResumeParked: false,
        });
        const pcTerm = await (await engPcCold.resume(rPostComp)).waitForTerminal();
        expect(pcTerm.status).toBe("completed");
        expect(pcTerm.settlements.filter((s) => s.status === "ok")).toHaveLength(1);
        expect((await jPcCold.getCommandReceipt(rPostComp, "cmd-job-pc"))?.receipt.status).toBe(
          "consumed",
        );
      }

      // (2) repeated bare consumption of literal `'["approval","42"]'` NEVER deletes approval '42'
      const r2 = `run-repeat-${backend}`;
      const literalJobId = '["approval","42"]';
      await j.openRun({ runId: r2, inputId: "in2", payloadDigest: "d2", writerEpoch: 1 });
      const s20 = (await j.snapshot(r2))!;
      await j.append(r2, s20.version, s20.writerEpoch, [
        {
          kind: "buffered_notification",
          requestId: "42",
          slot: { kind: "approval", requestId: "42" },
          commandId: "cmd-app2",
          payload: { notificationKind: "approval_decision", approvalRequestId: "42", approved: true },
        },
        {
          kind: "command_receipt",
          commandId: "cmd-app2",
          digest: "d-app2",
          receipt: { runId: r2, commandId: "cmd-app2", status: "accepted_in_run" },
        },
        {
          kind: "buffered_notification",
          requestId: literalJobId,
          commandId: "cmd-job2",
          payload: {
            notificationKind: "external_job_result",
            jobId: literalJobId,
            outcome: { kind: "completed", content: "lit-ok", isError: false },
            writerStopped: true,
          },
        },
        {
          kind: "command_receipt",
          commandId: "cmd-job2",
          digest: "d-job2",
          receipt: { runId: r2, commandId: "cmd-job2", status: "accepted_in_run" },
        },
      ]);
      const s21 = (await j.snapshot(r2))!;
      await j.append(r2, s21.version, s21.writerEpoch, [
        { kind: "notification_consumed", requestId: literalJobId, commandId: "cmd-job2" },
      ]);
      const s22 = (await j.snapshot(r2))!;
      // Repeat with same commandId AND again without commandId: approval '42' MUST remain untouched!
      await j.append(r2, s22.version, s22.writerEpoch, [
        { kind: "notification_consumed", requestId: literalJobId, commandId: "cmd-job2" },
        { kind: "notification_consumed", requestId: literalJobId },
      ]);
      const s23 = (await j.snapshot(r2))!;
      expect(Object.keys(s23.bufferedNotifications ?? {})).toEqual(['["approval","42"]']);
      if (j instanceof FileTransactionalJournal) {
        expect((await j.getCommandReceipt(r2, "cmd-app2"))?.receipt.status).toBe("accepted_in_run");
        expect((await j.getCommandReceipt(r2, "cmd-job2"))?.receipt.status).toBe("consumed");
      }

      // (3) FileTransactionalJournal diagnostic `getBufferedNotifications`: 3 coexisting entries -> 3 distinct keys!
      if (j instanceof FileTransactionalJournal) {
        const r3 = "run-diag-3-keys";
        await j.openRun({ runId: r3, inputId: "in3", payloadDigest: "d3", writerEpoch: 1 });
        const s30 = (await j.snapshot(r3))!;
        await j.append(r3, s30.version, s30.writerEpoch, [
          {
            kind: "buffered_notification",
            requestId: "42",
            slot: { kind: "approval", requestId: "42" },
            commandId: "c1",
            payload: { notificationKind: "approval_decision", approvalRequestId: "42", approved: true },
          },
          {
            kind: "buffered_notification",
            requestId: "42",
            slot: { kind: "extjob_bare", jobId: "42" },
            commandId: "c2",
            payload: { notificationKind: "external_job_result", jobId: "42", outcome: { kind: "completed", content: "j42", isError: false } },
          },
          {
            kind: "buffered_notification",
            requestId: literalJobId,
            slot: { kind: "extjob_bare", jobId: literalJobId },
            commandId: "c3",
            payload: { notificationKind: "external_job_result", jobId: literalJobId, outcome: { kind: "completed", content: "jlit", isError: false } },
          },
        ]);
        const s31 = (await j.snapshot(r3))!;
        const diag = await j.getBufferedNotifications(r3);
        expect(Object.keys(s31.bufferedNotifications ?? {})).toHaveLength(3);
        expect(Object.keys(diag)).toHaveLength(3);
      }
    }
  }, 45_000);

  // ─── 79. R18 #4B (P2): Reclaim Stale `retiredTxIds` Across Crash Window After `.commit.json` Unlink ───

  it("R18 #4B P2: prunes stale retiredTxIds from tx-ledger.json across repeated crash windows between marker unlink and ledger rewrite (0 -> 0 -> 0)", async () => {
    const jDir = path.join(tmpDir, "journal-r18-4b-retired-prune");
    const txDir = path.join(jDir, "tx");
    const ledgerPath = path.join(jDir, "tx-ledger.json");

    for (let round = 1; round <= 2; round++) {
      const parentId = `p-ret-${round}`;
      const childId = `c-ret-${round}`;
      const transferId = `tx-ret-${round}`;
      const j = new FileTransactionalJournal({ rootDir: jDir });
      await j.openRun({ runId: parentId, inputId: `in-p-${round}`, payloadDigest: `dp-${round}`, writerEpoch: 1 });
      await j.openRun({ runId: childId, inputId: `in-c-${round}`, payloadDigest: `dc-${round}`, writerEpoch: 1 });
      const pSnap = (await j.snapshot(parentId))!;
      const cSnap = (await j.snapshot(childId))!;

      // Inject persistent EBUSY on `.commit.json` unlink during multi-run commit so txId enters `retiredTxIds`!
      fsFaultHooks.unlink = async (actual, targetPath) => {
        if (String(targetPath).endsWith(".commit.json")) {
          const err = new Error("EBUSY marker") as NodeJS.ErrnoException;
          err.code = "EBUSY";
          throw err;
        }
        return actual(targetPath);
      };
      try {
        await j.commitMultiRun([
          {
            runId: parentId,
            expectedVersion: pSnap.version,
            writerEpoch: pSnap.writerEpoch,
            entries: [
              {
                kind: "fact",
                event: {
                  channel: "fact",
                  runId: parentId,
                  seq: 1,
                  type: "subrun_detached_from_parent",
                  childRunId: childId,
                  transferId,
                  version: pSnap.version + 1,
                },
              },
            ],
          },
          {
            runId: childId,
            expectedVersion: cSnap.version,
            writerEpoch: cSnap.writerEpoch,
            entries: [
              {
                kind: "fact",
                event: {
                  channel: "fact",
                  runId: childId,
                  seq: 1,
                  type: "subrun_promoted_to_background",
                  parentRunId: parentId,
                  transferId,
                  controllerId: "ctrl-bg",
                  version: cSnap.version + 1,
                },
              },
            ],
          },
        ]);
      } finally {
        fsFaultHooks.unlink = undefined;
      }

      const ledgerAfterEbusy = JSON.parse(await fs.readFile(ledgerPath, "utf8")) as {
        retiredTxIds: string[];
      };
      expect(ledgerAfterEbusy.retiredTxIds).toHaveLength(1);
      const markerFiles = (await fs.readdir(txDir)).filter((f) => f.endsWith(".commit.json"));
      expect(markerFiles).toHaveLength(1);

      // Simulate crash RIGHT AFTER `.commit.json` was unlinked and BEFORE `tx-ledger.json` was updated!
      await fs.unlink(path.join(txDir, markerFiles[0]!));

      // Cold reopen + compactRun MUST immediately reclaim the stale retiredTxId back to 0!
      const jCold = new FileTransactionalJournal({ rootDir: jDir });
      const pAfter = await jCold.snapshot(parentId);
      const cAfter = await jCold.snapshot(childId);
      expect(pAfter?.version).toBe(pSnap.version + 1);
      expect(cAfter?.version).toBe(cSnap.version + 1);
      await jCold.compactRun(parentId);
      await jCold.compactRun(childId);

      const ledgerAfterCold = JSON.parse(await fs.readFile(ledgerPath, "utf8")) as {
        retiredTxIds: string[];
      };
      expect(ledgerAfterCold.retiredTxIds).toHaveLength(0);
      expect((await fs.readdir(txDir)).filter((f) => f.endsWith(".commit.json"))).toHaveLength(0);
    }
  }, 30_000);

  // ─── 81. R19 #5 (P1): Same-Slot Duplicate Command Receipt Consistency, Early Hot Approval Durable Consumption & Bare Cross-Slot Ambiguity Rejection ───

  it("R19 #5 P1: keeps consumed command receipt consistent on same-slot concurrent/pre-recovery duplicate commands, persists early hot approval consumption, and rejects ambiguous bare notification_consumed across categories", async () => {
    // 81A: Public open -> submit(x) -> resume with duplicate submit(y) (1) in the consumption commit
    //      window AND (2) before recovery starts, across approval_decision, bare job, and keyed job!
    for (const mode of ["approval", "bare_job", "keyed_job"] as const) {
      for (const timing of ["in_commit_window", "before_recovery"] as const) {
        if (mode === "keyed_job" && timing === "before_recovery") continue;
        const jDir = path.join(tmpDir, `journal-r19-5-${mode}-${timing}`);
        const runId = `run-r19-5-${mode}-${timing}`;
        let execCount = 0;

        const apprTool: EngineToolSpec = {
          name: "dup_appr_tool",
          description: "tool requiring approval",
          effectClass: "external",
          conflictDomain: "dom-dup-appr",
          resolveResources: () => ["res:dup-appr"],
          schema: { type: "object", properties: {} },
          async execute() {
            execCount += 1;
            return { kind: "completed", content: `exec-${execCount}`, isError: false };
          },
        };
        const bgTool: EngineToolSpec = {
          name: "dup_bg_tool",
          description: "background job tool",
          effectClass: "external",
          conflictDomain: "dom-dup-bg",
          resolveResources: () => ["res:dup-bg"],
          executionMode: "background_job",
          schema: { type: "object", properties: {} },
          async execute(_args, ctx) {
            execCount += 1;
            return {
              kind: "accepted",
              jobId: "job-77",
              ownerEpoch: ctx.writerEpoch,
              targetResources: ["res:dup-bg"],
              deadlineMs: Date.now() + 60_000,
            };
          },
        };
        const policyGate: PolicyGate = {
          authorize(ctx) {
            if (ctx.toolName === "dup_appr_tool") {
              return {
                decision: "require_approval",
                policyRev: "p1",
                ticket: {
                  requestId: "appr-77",
                  policyRev: "p1",
                  toolName: "dup_appr_tool",
                  targetResources: ctx.targetResources,
                  effectClass: "external",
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

        const activeTool = mode === "approval" ? apprTool : bgTool;
        const jBase = new FileTransactionalJournal({ rootDir: jDir });
        const eng1 = createAgentEngine({
          modelPort: makeScriptedModelPort([
            async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "c-dup-1",
                name: activeTool.name,
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "c-dup-1",
                argsFragment: "{}",
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "c-dup-1",
              } as const;
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
            },
          ]).port,
          journal: jBase,
          defaultTools: [activeTool],
          defaultGovernance: { policyGate },
          autoResumeParked: false,
        });
        await eng1.open(
          runId,
          {
            target: TEST_TARGET,
            input: "go",
            maxOutputTokens: 64,
            tools: [activeTool],
            governance: { policyGate },
          },
          "in-dup",
        );
        for (let i = 0; i < 80; i++) {
          if ((await jBase.snapshot(runId))?.parked && eng1.getActiveDriverCount!() === 0) break;
          await new Promise((r) => setTimeout(r, 15));
        }
        const parkedSnap = (await jBase.snapshot(runId))!;
        expect(parkedSnap.parked).toBe(true);
        const keyedCallKey =
          mode === "keyed_job"
            ? (await jBase.read(runId, 0))
                .map((r) => r.entry)
                .find((e) => e.kind === "dispatch_intent")?.callKey
            : undefined;
        const notifCmd: EngineCommand =
          mode === "approval"
            ? { type: "approval_decision", requestId: "appr-77", approved: true }
            : {
                type: "external_job_result",
                jobId: "job-77",
                ...(keyedCallKey ? { callKey: keyedCallKey } : {}),
                outcome: { kind: "completed", content: "job-77-ok", isError: false },
                writerStopped: true,
              };

        await eng1.submit(runId, "cmd-x", notifCmd);
        const engPeer = createAgentEngine({
          modelPort: makeScriptedModelPort([]).port,
          journal: new FileTransactionalJournal({ rootDir: jDir }),
          defaultTools: [activeTool],
          defaultGovernance: { policyGate },
          autoResumeParked: false,
        });
        if (timing === "before_recovery") {
          await engPeer.submit(runId, "cmd-y", notifCmd);
        }

        // For `in_commit_window`: intercept the recovery journal's append right when it commits
        // `notification_consumed(commandId: "cmd-x")` and inject `engPeer.submit(runId, "cmd-y")` FIRST!
        let injectedY = false;
        const jRecBase = new FileTransactionalJournal({ rootDir: jDir });
        const jRec: JournalPort =
          timing === "in_commit_window"
            ? new Proxy(jRecBase, {
                get(target, prop, receiver) {
                  if (prop === "append") {
                    return async (
                      rId: string,
                      expVer: number,
                      ep: number,
                      entries: readonly JournalRecord["entry"][],
                    ) => {
                      if (
                        !injectedY &&
                        rId === runId &&
                        entries.some((e) => e.kind === "notification_consumed" && e.commandId === "cmd-x")
                      ) {
                        injectedY = true;
                        await engPeer.submit(runId, "cmd-y", notifCmd);
                      }
                      return target.append(rId, expVer, ep, entries);
                    };
                  }
                  const v = Reflect.get(target, prop, receiver);
                  return typeof v === "function" ? v.bind(target) : v;
                },
              })
            : jRecBase;

        const engRec = createAgentEngine({
          modelPort: makeScriptedModelPort([
            async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "finished" } as const;
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
            },
          ]).port,
          journal: jRec,
          defaultTools: [activeTool],
          defaultGovernance: { policyGate },
          autoResumeParked: false,
        });
        const term = await (await engRec.resume(runId)).waitForTerminal();
        expect(term.status).toBe("completed");
        expect(term.settlements.filter((s) => s.status === "ok")).toHaveLength(1);
        expect(execCount).toBe(1);
        if (timing === "in_commit_window") {
          expect(injectedY).toBe(true);
        }

        const jCold = new FileTransactionalJournal({ rootDir: jDir });
        const finalSnap = (await jCold.snapshot(runId))!;
        expect(Object.keys(finalSnap.bufferedNotifications ?? {})).toHaveLength(0);
        expect((await jCold.getCommandReceipt(runId, "cmd-x"))?.receipt.status).toBe("consumed");
        expect((await jCold.getCommandReceipt(runId, "cmd-y"))?.receipt.status).toBe(
          "sealed_unconsumed",
        );

        // Cold re-query via public submit(cmd-x) MUST return `consumed` (NOT `accepted_in_run`)!
        const engCold = createAgentEngine({
          modelPort: makeScriptedModelPort([]).port,
          journal: jCold,
          autoResumeParked: false,
        });
        expect((await engCold.submit(runId, "cmd-x", notifCmd)).status).toBe("consumed");
        expect((await engCold.submit(runId, "cmd-y", notifCmd)).status).toBe("sealed_unconsumed");
      }
    }

    // 81A-iii: Early-arrival hot approval_decision submitted BEFORE waitForApprovalDecision
    //          MUST persist `notification_consumed` so durable receipt becomes `consumed`!
    {
      const jDir = path.join(tmpDir, "journal-r19-5-hot-early-appr");
      const j = new FileTransactionalJournal({ rootDir: jDir });
      let releaseStream!: () => void;
      const streamGate = new Promise<void>((r) => {
        releaseStream = r;
      });
      let streamStarted!: () => void;
      const streamStartedP = new Promise<void>((r) => {
        streamStarted = r;
      });
      const hotTool: EngineToolSpec = {
        name: "hot_appr_tool",
        description: "hot approval tool",
        effectClass: "stateful_local",
        conflictDomain: "dom-hot-appr",
        schema: { type: "object", properties: {} },
        async execute() {
          return { kind: "completed", content: "hot-ok", isError: false };
        },
      };
      const hotGate: PolicyGate = {
        authorize(ctx) {
          if (ctx.toolName === "hot_appr_tool") {
            return {
              decision: "require_approval",
              policyRev: "p1",
              ticket: {
                requestId: "req-hot-early",
                policyRev: "p1",
                toolName: "hot_appr_tool",
                targetResources: ctx.targetResources,
                effectClass: "stateful_local",
                argsDigest: ctx.argsDigest,
                deadlineMs: Date.now() + 60_000,
                requiresCrossRestartDurability: false,
              },
            };
          }
          return { decision: "allow", policyRev: "p1" };
        },
        reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
      };
      const eng = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            streamStarted();
            await streamGate;
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: "c-hot",
              name: "hot_appr_tool",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "c-hot",
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: "c-hot",
            } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "hot-done" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: j,
        autoResumeParked: false,
      });
      const h = await eng.open(
        "run-hot-early",
        { target: TEST_TARGET, input: "go", tools: [hotTool], governance: { policyGate: hotGate } },
        "in-hot",
      );
      await streamStartedP;
      await eng.submit("run-hot-early", "cmd-early-hot", {
        type: "approval_decision",
        requestId: "req-hot-early",
        approved: true,
      });
      releaseStream();
      const term = await h.waitForTerminal();
      expect(term.status).toBe("completed");
      expect((await j.getCommandReceipt("run-hot-early", "cmd-early-hot"))?.receipt.status).toBe(
        "consumed",
      );
    }

    // 81B: Dual-backend (File + Memory) direct `JournalPort.append`:
    //      (1) Same-slot `buffered(S, x)` + `buffered(S, y)` + `notification_consumed(slot: S, commandId: x)`
    //          AND symmetrical `notification_consumed(slot: S, commandId: y)` preserve 3-way consistency;
    //      (2) Bare `notification_consumed(requestId: "42")` omitting BOTH `slot` and `commandId`
    //          NEVER drifts to `extjob_bare` on replay and throws explicit ambiguity error once
    //          a second category for `"42"` exists (without mutating version, deleting job, or advancing receipt)!
    for (const backend of ["file", "memory"] as const) {
      const j =
        backend === "file"
          ? new FileTransactionalJournal({ rootDir: path.join(tmpDir, "journal-r19-5-direct-file") })
          : new MemoryJournal();
      const slotAppr: NotificationSlotTarget = { kind: "approval", requestId: "42" };

      // (1a) buffered(S, x) + buffered(S, y) -> consume(S, x) => x consumed & buffer empty
      const r1a = `r19-5-same-slot-x-${backend}`;
      await j.openRun({ runId: r1a, inputId: "in1", payloadDigest: "d1", writerEpoch: 1 });
      const s1a0 = (await j.snapshot(r1a))!;
      await j.append(r1a, s1a0.version, s1a0.writerEpoch, [
        {
          kind: "buffered_notification",
          requestId: "42",
          slot: slotAppr,
          commandId: "cmd-x",
          payload: { notificationKind: "approval_decision", approvalRequestId: "42", approved: true },
        },
        {
          kind: "command_receipt",
          commandId: "cmd-x",
          digest: "dx",
          receipt: { runId: r1a, commandId: "cmd-x", status: "accepted_in_run" },
        },
        {
          kind: "buffered_notification",
          requestId: "42",
          slot: slotAppr,
          commandId: "cmd-y",
          payload: { notificationKind: "approval_decision", approvalRequestId: "42", approved: true },
        },
        {
          kind: "command_receipt",
          commandId: "cmd-y",
          digest: "dy",
          receipt: { runId: r1a, commandId: "cmd-y", status: "accepted_in_run" },
        },
      ]);
      const s1a1 = (await j.snapshot(r1a))!;
      await j.append(r1a, s1a1.version, s1a1.writerEpoch, [
        { kind: "notification_consumed", requestId: "42", slot: slotAppr, commandId: "cmd-x" },
      ]);
      const s1a2 = (await j.snapshot(r1a))!;
      expect(Object.keys(s1a2.bufferedNotifications ?? {})).toHaveLength(0);
      if (j instanceof FileTransactionalJournal) {
        expect((await j.getCommandReceipt(r1a, "cmd-x"))?.receipt.status).toBe("consumed");
        expect((await j.getCommandReceipt(r1a, "cmd-y"))?.receipt.status).toBe("accepted_in_run");
      }

      // (1b) buffered(S, x) + buffered(S, y) -> consume(S, y) => y consumed, x stays buffered (no silent deletion)
      const r1b = `r19-5-same-slot-y-${backend}`;
      await j.openRun({ runId: r1b, inputId: "in1b", payloadDigest: "d1b", writerEpoch: 1 });
      const s1b0 = (await j.snapshot(r1b))!;
      await j.append(r1b, s1b0.version, s1b0.writerEpoch, [
        {
          kind: "buffered_notification",
          requestId: "42",
          slot: slotAppr,
          commandId: "cmd-x",
          payload: { notificationKind: "approval_decision", approvalRequestId: "42", approved: true },
        },
        {
          kind: "command_receipt",
          commandId: "cmd-x",
          digest: "dx",
          receipt: { runId: r1b, commandId: "cmd-x", status: "accepted_in_run" },
        },
        {
          kind: "buffered_notification",
          requestId: "42",
          slot: slotAppr,
          commandId: "cmd-y",
          payload: { notificationKind: "approval_decision", approvalRequestId: "42", approved: true },
        },
        {
          kind: "command_receipt",
          commandId: "cmd-y",
          digest: "dy",
          receipt: { runId: r1b, commandId: "cmd-y", status: "accepted_in_run" },
        },
      ]);
      const s1b1 = (await j.snapshot(r1b))!;
      await j.append(r1b, s1b1.version, s1b1.writerEpoch, [
        { kind: "notification_consumed", requestId: "42", slot: slotAppr, commandId: "cmd-y" },
      ]);
      const s1b2 = (await j.snapshot(r1b))!;
      expect(s1b2.bufferedNotifications?.['["approval","42"]']?.commandId).toBe("cmd-x");
      if (j instanceof FileTransactionalJournal) {
        expect((await j.getCommandReceipt(r1b, "cmd-y"))?.receipt.status).toBe("consumed");
        expect((await j.getCommandReceipt(r1b, "cmd-x"))?.receipt.status).toBe("accepted_in_run");
      }

      // (2) Bare notification_consumed omitting BOTH slot and commandId across approval -> replay -> new job '42'
      const r2 = `r19-5-bare-ambig-${backend}`;
      await j.openRun({ runId: r2, inputId: "in2", payloadDigest: "d2", writerEpoch: 1 });
      const s20 = (await j.snapshot(r2))!;
      await j.append(r2, s20.version, s20.writerEpoch, [
        {
          kind: "buffered_notification",
          requestId: "42",
          slot: slotAppr,
          commandId: "cmd-app",
          payload: { notificationKind: "approval_decision", approvalRequestId: "42", approved: true },
        },
        {
          kind: "command_receipt",
          commandId: "cmd-app",
          digest: "dapp",
          receipt: { runId: r2, commandId: "cmd-app", status: "accepted_in_run" },
        },
      ]);
      const s21 = (await j.snapshot(r2))!;
      await j.append(r2, s21.version, s21.writerEpoch, [
        { kind: "notification_consumed", requestId: "42" },
      ]);
      // Immediate idempotent replay while only approval '42' exists -> stays on approval '42', does NOT pre-poison extjob_bare('42')!
      const s22 = (await j.snapshot(r2))!;
      await j.append(r2, s22.version, s22.writerEpoch, [
        { kind: "notification_consumed", requestId: "42" },
      ]);
      const s23 = (await j.snapshot(r2))!;
      await j.append(r2, s23.version, s23.writerEpoch, [
        {
          kind: "buffered_notification",
          requestId: "42",
          slot: { kind: "extjob_bare", jobId: "42" },
          commandId: "cmd-job",
          payload: {
            notificationKind: "external_job_result",
            jobId: "42",
            outcome: { kind: "completed", content: "j42-ok", isError: false },
            writerStopped: true,
          },
        },
        {
          kind: "command_receipt",
          commandId: "cmd-job",
          digest: "djob",
          receipt: { runId: r2, commandId: "cmd-job", status: "accepted_in_run" },
        },
      ]);
      const s24 = (await j.snapshot(r2))!;
      expect(Object.keys(s24.bufferedNotifications ?? {})).toEqual(['["extjob_bare","42"]']);

      // Repeating bare notification_consumed("42") NOW MUST fail with ambiguity error without deleting job '42' or bumping version!
      await expect(
        j.append(r2, s24.version, s24.writerEpoch, [
          { kind: "notification_consumed", requestId: "42" },
        ]),
      ).rejects.toThrow(/Ambiguous bare notification_consumed/);
      const s25 = (await j.snapshot(r2))!;
      expect(s25.version).toBe(s24.version);
      expect(Object.keys(s25.bufferedNotifications ?? {})).toEqual(['["extjob_bare","42"]']);
      if (j instanceof FileTransactionalJournal) {
        expect((await j.getCommandReceipt(r2, "cmd-job"))?.receipt.status).toBe("accepted_in_run");
      }

      // (2b) Simultaneous active approval '42' + job '42' also rejects bare notification_consumed("42") atomically!
      const r2b = `r19-5-bare-simul-${backend}`;
      await j.openRun({ runId: r2b, inputId: "in2b", payloadDigest: "d2b", writerEpoch: 1 });
      const s2b0 = (await j.snapshot(r2b))!;
      await j.append(r2b, s2b0.version, s2b0.writerEpoch, [
        {
          kind: "buffered_notification",
          requestId: "42",
          slot: slotAppr,
          commandId: "cmd-a",
          payload: { notificationKind: "approval_decision", approvalRequestId: "42", approved: true },
        },
        {
          kind: "buffered_notification",
          requestId: "42",
          slot: { kind: "extjob_bare", jobId: "42" },
          commandId: "cmd-j",
          payload: {
            notificationKind: "external_job_result",
            jobId: "42",
            outcome: { kind: "completed", content: "j", isError: false },
          },
        },
      ]);
      const s2b1 = (await j.snapshot(r2b))!;
      await expect(
        j.append(r2b, s2b1.version, s2b1.writerEpoch, [
          { kind: "notification_consumed", requestId: "42" },
        ]),
      ).rejects.toThrow(/Ambiguous bare notification_consumed/);
      const s2b2 = (await j.snapshot(r2b))!;
      expect(s2b2.version).toBe(s2b1.version);
      expect(Object.keys(s2b2.bufferedNotifications ?? {}).sort()).toEqual([
        '["approval","42"]',
        '["extjob_bare","42"]',
      ]);
    }
  }, 60_000);

  // ─── 83. R20 #5 (P1): Hot/Cold Receipt Parity on Single-Command Runs, Pre-Write Failure Early Approval & Historical Bare Consumption Replay ───

  it("R20 #5 P1: keeps hot and cold submit() receipts identical for consumed recovery commands and failed early-approval writes, and replays historically unambiguous bare consumptions consistently across full, partial, and complete compaction", async () => {
    // 83A-i: Same-engine submit(x) -> resume -> completed -> BOTH hot eng.submit(x) and cold engCold.submit(x)
    //        MUST return `consumed` across approval, bare job, keyed job, and append_input!
    for (const mode of ["approval", "bare_job", "keyed_job", "append_input"] as const) {
      const jDir = path.join(tmpDir, `journal-r20-5-parity-${mode}`);
      const runId = `run-r20-5-parity-${mode}`;
      const j = new FileTransactionalJournal({ rootDir: jDir });
      let stepCall = 0;

      const apprTool: EngineToolSpec = {
        name: "p5_appr_tool",
        description: "approval tool",
        effectClass: "external",
        conflictDomain: "dom-p5-appr",
        resolveResources: () => ["res:p5-appr"],
        schema: { type: "object", properties: {} },
        async execute() {
          return { kind: "completed", content: "appr-exec-ok", isError: false };
        },
      };
      const bgTool: EngineToolSpec = {
        name: "p5_bg_tool",
        description: "bg job tool",
        effectClass: "external",
        conflictDomain: "dom-p5-bg",
        resolveResources: () => ["res:p5-bg"],
        executionMode: "background_job",
        schema: { type: "object", properties: {} },
        async execute(_args, ctx) {
          return {
            kind: "accepted",
            jobId: "job-r20-42",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:p5-bg"],
            deadlineMs: Date.now() + 60_000,
          };
        },
      };
      const policyGate: PolicyGate = {
        authorize(ctx) {
          if (ctx.toolName === "p5_appr_tool") {
            return {
              decision: "require_approval",
              policyRev: "p1",
              ticket: {
                requestId: "appr-r20-42",
                policyRev: "p1",
                toolName: "p5_appr_tool",
                targetResources: ctx.targetResources,
                effectClass: "external",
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

      const activeTools = mode === "approval" ? [apprTool] : [bgTool];
      const eng = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            stepCall += 1;
            yield { type: "turn_start", frameSeq: 1 } as const;
            const tName = mode === "approval" ? "p5_appr_tool" : "p5_bg_tool";
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: "c-p5",
              name: tName,
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "c-p5",
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: "c-p5",
            } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
          async function* () {
            stepCall += 1;
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: `done-${stepCall}` } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
          ...(mode === "append_input"
            ? [
                async function* () {
                  stepCall += 1;
                  yield { type: "turn_start", frameSeq: 1 } as const;
                  yield { type: "text_delta", frameSeq: 2, text: `done-after-input-${stepCall}` } as const;
                  yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
                },
              ]
            : []),
        ]).port,
        journal: j,
        defaultTools: activeTools,
        defaultGovernance: { policyGate },
        autoResumeParked: false,
      });
      await eng.open(
        runId,
        {
          target: TEST_TARGET,
          input: "go",
          maxOutputTokens: 64,
          tools: activeTools,
          governance: { policyGate },
        },
        "in-init",
      );
      for (let i = 0; i < 80; i++) {
        if ((await j.snapshot(runId))?.parked && eng.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }

      const keyedCallKey =
        mode === "keyed_job"
          ? (await j.read(runId, 0))
              .map((r) => r.entry)
              .find((e) => e.kind === "dispatch_intent")?.callKey
          : undefined;
      const wakeCmd: EngineCommand | undefined =
        mode === "append_input"
          ? {
              type: "external_job_result",
              jobId: "job-r20-42",
              outcome: { kind: "completed", content: "job-done", isError: false },
              writerStopped: true,
            }
          : undefined;
      const cmdX: EngineCommand =
        mode === "approval"
          ? { type: "approval_decision", requestId: "appr-r20-42", approved: true }
          : mode === "append_input"
            ? {
                type: "append_input",
                parts: [{ type: "text", text: "hello" }],
              }
            : {
                type: "external_job_result",
                jobId: "job-r20-42",
                ...(keyedCallKey ? { callKey: keyedCallKey } : {}),
                outcome: { kind: "completed", content: "job-done", isError: false },
                writerStopped: true,
              };

      const initRec = await eng.submit(runId, "cmd-single-x", cmdX);
      expect(initRec.status).toBe("accepted_in_run");
      if (wakeCmd) {
        const wakeInitRec = await eng.submit(runId, "cmd-wake-job", wakeCmd);
        expect(wakeInitRec.status).toBe("accepted_in_run");
      }

      const hRes = await eng.resume(runId);
      const term = await hRes.waitForTerminal();
      expect(term.status).toBe("completed");

      const hotRec = await eng.submit(runId, "cmd-single-x", cmdX);
      const engCold = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        autoResumeParked: false,
      });
      const coldRec = await engCold.submit(runId, "cmd-single-x", cmdX);
      expect(coldRec.status).toBe("consumed");
      expect(hotRec.status).toBe("consumed");
      if (wakeCmd) {
        const hotWakeRec = await eng.submit(runId, "cmd-wake-job", wakeCmd);
        const coldWakeRec = await engCold.submit(runId, "cmd-wake-job", wakeCmd);
        expect(hotWakeRec.status).toBe("consumed");
        expect(coldWakeRec.status).toBe("consumed");
      }
    }

    // 83A-ii: Early approval on a file journal and active shared-memory waiter: the first consumption write fails before commit.
    //         business exec count MUST be 0, disk has no consumed fact, and BOTH hot & cold submit(x) after seal match!
    for (const branch of ["tryConsumeBufferedApproval", "waiter_wakeup"] as const) {
      const jDir = path.join(tmpDir, `journal-r20-5-fail-early-${branch}`);
      const runId = `run-r20-5-fail-${branch}`;
      const jBase = branch === "waiter_wakeup" ? new MemoryJournal() : new FileTransactionalJournal({ rootDir: jDir });
      let failedConsumeOnce = false;
      const jFault = new Proxy(jBase, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              if (
                !failedConsumeOnce &&
                rId === runId &&
                entries.some((e) => e.kind === "notification_consumed" && e.commandId === "cmd-early-fail")
              ) {
                failedConsumeOnce = true;
                throw Object.assign(new Error("EIO: injected journal append failure"), { code: "EIO" });
              }
              return target.append(rId, expVer, ep, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      let execCount = 0;
      let releaseStream!: () => void;
      const streamGate = new Promise<void>((r) => {
        releaseStream = r;
      });
      let markStreamStarted!: () => void;
      const streamStarted = new Promise<void>((r) => {
        markStreamStarted = r;
      });
      const earlyTool: EngineToolSpec = {
        name: "early_fail_tool",
        description: "early fail test tool",
        effectClass: "stateful_local",
        conflictDomain: "dom-early-fail",
        schema: { type: "object", properties: {} },
        async execute() {
          execCount += 1;
          return { kind: "completed", content: "executed", isError: false };
        },
      };
      const gate: PolicyGate = {
        authorize(ctx) {
          if (ctx.toolName === "early_fail_tool") {
            return {
              decision: "require_approval",
              policyRev: "p1",
              ticket: {
                requestId: "req-early-fail",
                policyRev: "p1",
                toolName: "early_fail_tool",
                targetResources: ctx.targetResources,
                effectClass: "stateful_local",
                argsDigest: ctx.argsDigest,
                deadlineMs: Date.now() + 60_000,
                requiresCrossRestartDurability: false,
              },
            };
          }
          return { decision: "allow", policyRev: "p1" };
        },
        reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
      };

      const eng = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            markStreamStarted();
            await streamGate;
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: "c-ef",
              name: "early_fail_tool",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "c-ef",
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: "c-ef",
            } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
        ]).port,
        journal: jFault,
        autoResumeParked: false,
      });

      const h = await eng.open(
        runId,
        {
          target: TEST_TARGET,
          input: "go",
          maxOutputTokens: 64,
          tools: [earlyTool],
          governance: { policyGate: gate },
        },
        "in-ef",
      );
      await streamStarted;
      const cmdEarly: EngineCommand = {
        type: "approval_decision",
        requestId: "req-early-fail",
        approved: true,
      };
      if (branch === "tryConsumeBufferedApproval") {
        const accRec = await eng.submit(runId, "cmd-early-fail", cmdEarly);
        expect(accRec.status).toBe("accepted_in_run");
        releaseStream();

        const term = await h.waitForTerminal();
        expect(failedConsumeOnce).toBe(true);
        expect(term.status).toBe("failed");
        expect(execCount).toBe(0);
        const diskConsumed = (await jBase.read(runId, 0)).filter(
          (r) => r.entry.kind === "notification_consumed" && r.entry.commandId === "cmd-early-fail",
        );
        expect(diskConsumed).toHaveLength(0);

        const hotAfter = await eng.submit(runId, "cmd-early-fail", cmdEarly);
        const engCold = createAgentEngine({
          modelPort: makeScriptedModelPort([]).port,
          journal: new FileTransactionalJournal({ rootDir: jDir }),
          autoResumeParked: false,
        });
        const coldAfter = await engCold.submit(runId, "cmd-early-fail", cmdEarly);
        expect(coldAfter.status).toBe("sealed_unconsumed");
        expect(hotAfter.status).toBe("sealed_unconsumed");
      } else {
        releaseStream();
        for (let i = 0; i < 80; i++) {
          const recs = await jBase.read(runId, 0);
          if (recs.some((r) => r.entry.kind === "fact" && r.entry.event.type === "run_parked")) {
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        await new Promise((r) => setTimeout(r, 20));
        await expect(eng.submit(runId, "cmd-early-fail", cmdEarly)).rejects.toThrow("EIO");
        expect(failedConsumeOnce).toBe(true);
        expect(execCount).toBe(0);
        expect((await jBase.read(runId)).some(row => row.entry.kind === "command_receipt" && row.entry.commandId === "cmd-early-fail")).toBe(false);

        await eng.submit(runId, "cmd-cancel-ef", { type: "cancel", reason: "done" });
        const term = await h.waitForTerminal();
        expect(term.status).toBe("cancelled");
        expect(execCount).toBe(0);

        const hotAfter = await eng.submit(runId, "cmd-early-fail", cmdEarly);
        const engCold = createAgentEngine({
          modelPort: makeScriptedModelPort([]).port,
          journal: jBase,
          autoResumeParked: false,
        });
        const coldAfter = await engCold.submit(runId, "cmd-early-fail", cmdEarly);
        expect(coldAfter.status).toBe("run_closed");
        expect(hotAfter.status).toBe("run_closed");
      }
    }

    // 83B: Historically unambiguous bare `notification_consumed("42")` when only approval `'42'` was
    //      buffered, followed LATER by job `'42'` arrival: MUST complete cleanly and mark job `'42'`
    //      `consumed` across ALL THREE compaction boundaries (uncompacted, partial through approval
    //      buffer version, and full compaction)!
    for (const compactBoundary of ["uncompacted", "partial_at_approval_buf", "full"] as const) {
      const jDir = path.join(tmpDir, `journal-r20-5-history-${compactBoundary}`);
      const runId = `run-r20-5-hist-${compactBoundary}`;
      const j = new FileTransactionalJournal({ rootDir: jDir });
      const bgJobTool: EngineToolSpec = {
        name: "hist_bare_job_tool",
        description: "hist job tool",
        effectClass: "external",
        conflictDomain: "dom-hist-42",
        resolveResources: () => ["res:hist-42"],
        executionMode: "background_job",
        schema: { type: "object", properties: {} },
        async execute(_args, ctx) {
          return {
            kind: "accepted",
            jobId: "42",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:hist-42"],
            deadlineMs: Date.now() + 60_000,
          };
        },
      };
      const eng1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: "c-h42",
              name: "hist_bare_job_tool",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "c-h42",
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: "c-h42",
            } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
        ]).port,
        journal: j,
        defaultTools: [bgJobTool],
        autoResumeParked: false,
      });
      await eng1.open(
        runId,
        { target: TEST_TARGET, input: "go", maxOutputTokens: 64, tools: [bgJobTool] },
        "in-h42",
      );
      for (let i = 0; i < 80; i++) {
        if ((await j.snapshot(runId))?.parked && eng1.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }

      // Step 1: Buffer approval '42' BEFORE job '42' notification arrives, then bare-consume it via JournalPort.append!
      const sBeforeAppr = (await j.snapshot(runId))!;
      const { version: apprBufVersion } = await j.append(
        runId,
        sBeforeAppr.version,
        sBeforeAppr.writerEpoch,
        [
          {
            kind: "buffered_notification",
            requestId: "42",
            slot: { kind: "approval", requestId: "42" },
            commandId: "cmd-hist-app",
            payload: { notificationKind: "approval_decision", approvalRequestId: "42", approved: true },
          },
          {
            kind: "command_receipt",
            commandId: "cmd-hist-app",
            digest: "d-hist-app",
            receipt: { runId, commandId: "cmd-hist-app", status: "accepted_in_run" },
          },
        ],
      );
      const { version: afterBareConsumeVersion } = await j.append(
        runId,
        apprBufVersion,
        sBeforeAppr.writerEpoch,
        [{ kind: "notification_consumed", requestId: "42" }],
      );
      expect(
        (await j.getCommandReceipt(runId, "cmd-hist-app"))?.receipt.status,
      ).toBe("consumed");

      // Step 2: Later submit job '42' completion notification via public submit().
      const jobCmd: EngineCommand = {
        type: "external_job_result",
        jobId: "42",
        outcome: { kind: "completed", content: "job-42-ok", isError: false },
        writerStopped: true,
      };
      const jobAcc = await eng1.submit(runId, "cmd-hist-job", jobCmd);
      expect(jobAcc.status).toBe("accepted_in_run");

      if (compactBoundary === "partial_at_approval_buf") {
        await j.compactRun(runId, apprBufVersion);
      } else if (compactBoundary === "full") {
        const sLatest = (await j.snapshot(runId))!;
        await j.compactRun(runId, Math.max(afterBareConsumeVersion, sLatest.version));
      }

      // Cold engine resumes & completes cleanly on ALL 3 compaction boundaries!
      const engCold = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "hist-ok" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        defaultTools: [bgJobTool],
        autoResumeParked: false,
      });
      const scan = await engCold.scanRunnable();
      expect(scan.runIds).toContain(runId);

      const term = await (await engCold.resume(runId)).waitForTerminal();
      expect(term.status).toBe("completed");
      expect((await engCold.submit(runId, "cmd-hist-job", jobCmd)).status).toBe("consumed");
    }
  }, 60_000);

  // ─── 85. R21 #5 (P1): Preserving Settled Results (incl. writeReceipt), Business Errors, Accepted Jobs & run_tool_batch Settlements Across Pre-Action / Park EIO ───

  it("R21 #5 P1: preserves completed settlements (incl. writeReceipt), business errors, unconfirmed effects, accepted background jobs, and run_tool_batch settlements across sibling pre-action EIO & run_parked failures", async () => {
    // 85A: Two disjoint top-level calls: Slot 0 executes one of 3 behaviors (before/after Slot 1 fault),
    //      while Slot 1 or Slot 0 triggers a single EIO on `notification_consumed`, `approval_requested`,
    //      `parkDurableRunAndReleaseStack` (`park_durable`), or waiter-mode `run_parked`.
    const scenarios = [
      { id: "write-before", slot0Mode: "write_ok" as const, finishBeforeSlot1Fault: true, faultKind: "notification_consumed" as const },
      { id: "write-after", slot0Mode: "write_ok" as const, finishBeforeSlot1Fault: false, faultKind: "notification_consumed" as const },
      { id: "write-park-eio", slot0Mode: "write_ok" as const, finishBeforeSlot1Fault: true, faultKind: "park_durable" as const },
      { id: "job-consumed-eio", slot0Mode: "accepted_job" as const, finishBeforeSlot1Fault: true, faultKind: "notification_consumed" as const },
      { id: "job-appr-req-eio", slot0Mode: "accepted_job" as const, finishBeforeSlot1Fault: false, faultKind: "approval_requested" as const },
      { id: "job-park-eio", slot0Mode: "accepted_job" as const, finishBeforeSlot1Fault: true, faultKind: "park_durable" as const },
      { id: "job-waiter-park-eio", slot0Mode: "accepted_job" as const, finishBeforeSlot1Fault: true, faultKind: "run_parked_waiter" as const },
      { id: "write-waiter-park-eio", slot0Mode: "write_ok" as const, finishBeforeSlot1Fault: true, faultKind: "run_parked_waiter" as const },
      { id: "biz-err-eio", slot0Mode: "biz_err" as const, finishBeforeSlot1Fault: true, faultKind: "notification_consumed" as const },
    ];

    for (const sc of scenarios) {
      const jDir = path.join(tmpDir, `journal-r21-5-${sc.id}`);
      const runId = `run-r21-5-${sc.id}`;
      const effectFile = path.join(tmpDir, `effect-${sc.id}.txt`);
      const jBase = new FileTransactionalJournal({ rootDir: jDir });
      let injectedOnce = false;

      const jFault = new Proxy(jBase, {
        get(target, prop, receiver) {
          if (sc.faultKind === "run_parked_waiter" && prop === "claimRun") {
            return undefined;
          }
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              const hit =
                rId === runId &&
                !injectedOnce &&
                ((sc.faultKind === "notification_consumed" &&
                  entries.some((e) => e.kind === "notification_consumed")) ||
                  (sc.faultKind === "approval_requested" &&
                    entries.some((e) => e.kind === "fact" && e.event.type === "approval_requested")) ||
                  (sc.faultKind === "park_durable" &&
                    entries.some((e) => e.kind === "fact" && e.event.type === "run_parked")) ||
                  (sc.faultKind === "run_parked_waiter" &&
                    entries.some(
                      (e) =>
                        e.kind === "fact" &&
                        e.event.type === "run_parked" &&
                        e.event.reason === "awaiting_approval",
                    )));
              if (hit) {
                injectedOnce = true;
                setTimeout(() => markSlot1Faulted(), 15);
                throw Object.assign(new Error(`EIO: single injected ${sc.faultKind} failure`), { code: "EIO" });
              }
              return target.append(rId, expVer, ep, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });

      let slot0ExecCount = 0;
      let slot1ExecCount = 0;
      let markSlot0Started!: () => void;
      const slot0Started = new Promise<void>((r) => {
        markSlot0Started = r;
      });
      let markSlot0Done!: () => void;
      const slot0Done = new Promise<void>((r) => {
        markSlot0Done = r;
      });
      let markSlot1Faulted!: () => void;
      const slot1Faulted = new Promise<void>((r) => {
        markSlot1Faulted = r;
      });

      const tool0: EngineToolSpec = {
        name: "r21_slot0_tool",
        description: "slot 0 tool",
        effectClass: "stateful_local",
        conflictDomain: "dom-r21-0",
        resolveResources: () => [sc.slot0Mode === "accepted_job" ? `job:task-1:${sc.id}` : `file:${effectFile}`],
        ...(sc.slot0Mode === "accepted_job" ? { executionMode: "background_job" as const } : {}),
        schema: { type: "object", properties: {} },
        async execute(_args, ctx) {
          slot0ExecCount += 1;
          markSlot0Started();
          if (!sc.finishBeforeSlot1Fault) {
            await slot1Faulted;
          }
          try {
            if (sc.slot0Mode === "write_ok") {
              await fs.writeFile(effectFile, "written-once", "utf8");
              return {
                kind: "completed",
                content: "wrote-file-ok",
                isError: false,
                writeReceipt: { target: effectFile, committed: true },
              };
            }
            if (sc.slot0Mode === "accepted_job") {
              return {
                kind: "accepted",
                jobId: "task-1",
                ownerEpoch: ctx.writerEpoch,
                targetResources: [`job:task-1:${sc.id}`],
                deadlineMs: Date.now() + 60_000,
              };
            }
            return { kind: "completed", content: "explicit-biz-err", isError: true };
          } finally {
            markSlot0Done();
          }
        },
      };

      const tool1: EngineToolSpec = {
        name: "r21_slot1_appr",
        description: "slot 1 appr tool",
        effectClass: "stateful_local",
        conflictDomain: "dom-r21-1",
        resolveResources: () => [`res:slot1:${sc.id}`],
        schema: { type: "object", properties: {} },
        async execute() {
          slot1ExecCount += 1;
          return { kind: "completed", content: "slot1-should-never-run", isError: false };
        },
      };

      const gate: PolicyGate = {
        async authorize(ctx) {
          if (ctx.toolName === "r21_slot1_appr") {
            if (sc.finishBeforeSlot1Fault) {
              await slot0Done;
            } else {
              await slot0Started;
            }
            return {
              decision: "require_approval",
              policyRev: "p1",
              ticket: {
                requestId: `req-r21-${sc.id}`,
                policyRev: "p1",
                toolName: "r21_slot1_appr",
                targetResources: ctx.targetResources,
                effectClass: "stateful_local",
                argsDigest: ctx.argsDigest,
                deadlineMs: Date.now() + 60_000,
                requiresCrossRestartDurability: sc.faultKind === "park_durable",
              },
            };
          }
          return { decision: "allow", policyRev: "p1" };
        },
        reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
      };

      let releaseStream!: () => void;
      const streamGate = new Promise<void>((r) => {
        releaseStream = r;
      });
      let markStreamStarted!: () => void;
      const streamStarted = new Promise<void>((r) => {
        markStreamStarted = r;
      });
      const eng = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            markStreamStarted();
            await streamGate;
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "cs0", name: "r21_slot0_tool" } as const;
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "cs0", argsFragment: "{}" } as const;
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "cs0" } as const;
            yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "cs1", name: "r21_slot1_appr" } as const;
            yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "cs1", argsFragment: "{}" } as const;
            yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "cs1" } as const;
            yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" } as const;
          },
        ]).port,
        journal: jFault,
        autoResumeParked: false,
      });

      const h = await eng.open(
        runId,
        { target: TEST_TARGET, input: "go", maxOutputTokens: 64, tools: [tool0, tool1], governance: { policyGate: gate } },
        `in-${sc.id}`,
      );
      await streamStarted;
      if (sc.faultKind === "notification_consumed") {
        const cmdRes = await eng.submit(runId, `cmd-appr-${sc.id}`, {
          type: "approval_decision",
          requestId: `req-r21-${sc.id}`,
          approved: true,
        });
        expect(cmdRes.status).toBe("accepted_in_run");
      }
      releaseStream();

      const term = await h.waitForTerminal();
      expect(injectedOnce).toBe(true);
      expect(slot0ExecCount).toBe(1);
      expect(slot1ExecCount).toBe(0);
      expect(term.settlements).toHaveLength(2);

      const recs = await jBase.read(runId, 0);
      const settledFacts = recs.filter((r) => r.entry.kind === "fact" && r.entry.event.type === "tool_settled");
      expect(settledFacts).toHaveLength(2);

      if (sc.slot0Mode === "write_ok") {
        expect(await fs.readFile(effectFile, "utf8")).toBe("written-once");
        expect(term.status).toBe("failed");
        expect(term.settlements[0]).toMatchObject({
          toolName: "r21_slot0_tool",
          status: "ok",
          writeReceipt: { target: effectFile, committed: true },
        });
      } else if (sc.slot0Mode === "accepted_job") {
        expect(term.status).toBe("uncertain");
        expect(term.unconfirmedEffects).toHaveLength(1);
        expect(term.unconfirmedEffects[0]?.toolName).toBe("r21_slot0_tool");
        expect(term.settlements[0]).toMatchObject({ toolName: "r21_slot0_tool", status: "uncertain" });
        // Active-writer lock index retains live lock on cold check until proof arrives!
        const activeSnap = await jBase.listUnverifiedWritersInDomain("dom-r21-0");
        expect(activeSnap.some((w) => w.jobId === "task-1")).toBe(true);
      } else {
        expect(term.status).toBe("failed");
        expect(term.settlements[0]).toMatchObject({ toolName: "r21_slot0_tool", status: "error", isError: true });
      }
      expect(term.settlements[1]).toMatchObject({
        toolName: "r21_slot1_appr",
        status: "error",
        notStartedReason: "dispatch_failed",
      });

      // After compaction, cold resume preserves exact terminal & settlements!
      await jBase.compactRun(runId);
      const engCold = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        defaultTools: [tool0, tool1],
        autoResumeParked: false,
      });
      const termCold = await (await engCold.resume(runId)).waitForTerminal();
      expect(termCold.status).toBe(term.status);
      expect(termCold.settlements).toHaveLength(2);
      expect(termCold.unconfirmedEffects).toHaveLength(term.unconfirmedEffects.length);
    }

    // 85B: `run_tool_batch` wrapper settlement preservation when nested Call 1 succeeds and nested Call 2 hits pre-action EIO!
    {
      const jDir = path.join(tmpDir, "journal-r21-5-batch");
      const runId = "run-r21-5-batch";
      const batchEffect = path.join(tmpDir, "effect-batch.txt");
      const jBase = new FileTransactionalJournal({ rootDir: jDir });
      let injectedBatchEio = false;
      const jFault = new Proxy(jBase, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              if (
                rId === runId &&
                !injectedBatchEio &&
                entries.some((e) => e.kind === "notification_consumed")
              ) {
                injectedBatchEio = true;
                throw Object.assign(new Error("EIO: batch nested consume failure"), { code: "EIO" });
              }
              return target.append(rId, expVer, ep, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });

      let batchWriteCount = 0;
      let batchApprExecCount = 0;
      const nWrite: EngineToolSpec = {
        name: "r21_n_write",
        description: "nested write",
        effectClass: "stateful_local",
        conflictDomain: "dom-nb-w",
        schema: { type: "object", properties: {} },
        async execute() {
          batchWriteCount += 1;
          await fs.writeFile(batchEffect, "batch-wrote", "utf8");
          return {
            kind: "completed",
            content: "nwrite-ok",
            isError: false,
            writeReceipt: { target: batchEffect, committed: true },
          };
        },
      };
      const nAppr: EngineToolSpec = {
        name: "r21_n_appr",
        description: "nested appr",
        effectClass: "stateful_local",
        conflictDomain: "dom-nb-a",
        schema: { type: "object", properties: {} },
        async execute() {
          batchApprExecCount += 1;
          return { kind: "completed", content: "nappr-never", isError: false };
        },
      };
      const batchGate: PolicyGate = {
        authorize(ctx) {
          if (ctx.toolName === "r21_n_appr") {
            return {
              decision: "require_approval",
              policyRev: "p1",
              ticket: {
                requestId: "req-r21-batch-2",
                policyRev: "p1",
                toolName: "r21_n_appr",
                targetResources: ctx.targetResources,
                effectClass: "stateful_local",
                argsDigest: ctx.argsDigest,
                deadlineMs: Date.now() + 60_000,
                requiresCrossRestartDurability: false,
              },
            };
          }
          return { decision: "allow", policyRev: "p1" };
        },
        reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
      };

      let releaseStream!: () => void;
      const streamGate = new Promise<void>((r) => {
        releaseStream = r;
      });
      let markStarted!: () => void;
      const started = new Promise<void>((r) => {
        markStarted = r;
      });
      const eng = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            markStarted();
            await streamGate;
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "cb1", name: "run_tool_batch" } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "cb1",
              argsFragment: JSON.stringify({
                calls: [
                  { name: "r21_n_write", args: {} },
                  { name: "r21_n_appr", args: {} },
                ],
              }),
            } as const;
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "cb1" } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
        ]).port,
        journal: jFault,
        autoResumeParked: false,
      });
      const h = await eng.open(
        runId,
        {
          target: TEST_TARGET,
          input: "batch",
          maxOutputTokens: 64,
          tools: [nWrite, nAppr],
          governance: { policyGate: batchGate },
          toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: batchGate }),
        },
        "in-r21-batch",
      );
      await started;
      await eng.submit(runId, "cmd-batch-appr", {
        type: "approval_decision",
        requestId: "req-r21-batch-2",
        approved: true,
      });
      releaseStream();

      const term = await h.waitForTerminal();
      expect(injectedBatchEio).toBe(true);
      expect(batchWriteCount).toBe(1);
      expect(batchApprExecCount).toBe(0);
      expect(term.status).toBe("failed");
      expect(term.settlements).toHaveLength(1);
      expect(term.settlements[0]).toMatchObject({ toolName: "run_tool_batch", status: "error", isError: true });
      const nestedSettledFacts = (await jBase.read(runId, 0)).filter(
        (r) => r.entry.kind === "fact" && r.entry.event.type === "tool_settled",
      );
      expect(nestedSettledFacts.length).toBeGreaterThanOrEqual(2);
    }
  }, 60_000);

  // R22: live recovery, re-parking, single-count usage and conditional-claim handoff.
  const usage17 = {
    uncachedInputTokens: 10,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalInputTokens: 10,
    outputTokens: 7,
    authoritative: true,
  } as const;

  it("R22 #5 P1: preserves live recovery progress across B dispatch_intent, turn_settled, and re-park EIOs, counts token usage once (17)", async () => {
    const sumTokens = (u: { readonly totalInputTokens: number; readonly outputTokens: number }): number =>
      u.totalInputTokens + u.outputTokens;

    // 87A-Row1: Parked step with approved `toolA` (executes cleanly, producing writeReceipt OR Accepted("job-a"))
    //           + approved `toolB` whose `dispatch_intent` throws EIO -> terminal preserves `toolA` result/unconfirmed
    //           AND `writer_state_update`, settles `toolB` as `dispatch_failed`, and counts `usage` ONCE (`17`)!
    for (const aKind of ["write_receipt", "accepted_job"] as const) {
      const jDir = path.join(tmpDir, `journal-r22-5-row1-${aKind}`);
      const jBase = new FileTransactionalJournal({ rootDir: jDir });
      const runId = `run-r22-5-row1-${aKind}`;
      let bCalls = 0;
      let aCalls = 0;
      const toolA: EngineToolSpec = {
        name: "row1_tool_a",
        description: "A",
        effectClass: "stateful_local",
        conflictDomain: "dom-a",
        resolveResources: () => ["res:a"],
        ...(aKind === "accepted_job" ? { executionMode: "background_job" as const } : {}),
        schema: { type: "object", properties: {} },
        async execute(_args, ctx) {
          aCalls += 1;
          if (aKind === "write_receipt") {
            return {
              kind: "completed",
              content: "a-wrote",
              isError: false,
              writeReceipt: { target: "res:a", committed: true },
            };
          }
          return {
            kind: "accepted",
            jobId: "job-row1-a",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:a"],
            deadlineMs: Date.now() + 60_000,
          };
        },
      };
      const toolB: EngineToolSpec = {
        name: "row1_tool_b",
        description: "B",
        effectClass: "stateful_local",
        conflictDomain: "dom-b",
        resolveResources: () => ["res:b"],
        schema: { type: "object", properties: {} },
        async execute() {
          bCalls += 1;
          return "b-ok";
        },
      };

      let reqCounter = 0;
      const dynamicGate: PolicyGate = {
        authorize(ctx) {
          reqCounter += 1;
          return {
            decision: "require_approval",
            policyRev: "p1",
            ticket: {
              requestId: `req-r1-${aKind}-${reqCounter}`,
              policyRev: "p1",
              toolName: ctx.toolName,
              targetResources: ctx.targetResources,
              effectClass: ctx.effectClass,
              argsDigest: ctx.argsDigest,
              deadlineMs: Date.now() + 60_000,
              requiresCrossRestartDurability: false,
            },
          };
        },
        reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
      };

      const eng1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "pc-a",
                name: "row1_tool_a",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "pc-a",
                argsFragment: "{}",
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "pc-a",
              } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 5,
                sourceIndex: 1,
                providerCallId: "pc-b",
                name: "row1_tool_b",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 6,
                sourceIndex: 1,
                providerCallId: "pc-b",
                argsFragment: "{}",
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 7,
                sourceIndex: 1,
                providerCallId: "pc-b",
              } as const;
              yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use", usage: usage17 } as const;
            })(),
        ]).port,
        journal: jBase,
        autoResumeParked: false,
      });

      await eng1.open(
        runId,
        {
          target: TEST_TARGET,
          input: "go",
          maxOutputTokens: 64,
          tools: [toolA, toolB],
          governance: { policyGate: dynamicGate },
        },
        "in-1",
      );
      for (let i = 0; i < 120; i++) {
        if ((await jBase.snapshot(runId))?.parked && eng1.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect((await jBase.snapshot(runId))?.parked).toBe(true);

      // Inject single EIO on B's recovery `dispatch_intent`!
      let injectedBEio = false;
      const jFault = new Proxy(jBase, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              if (
                rId === runId &&
                !injectedBEio &&
                entries.some((e) => e.kind === "dispatch_intent" && e.toolName === "row1_tool_b")
              ) {
                injectedBEio = true;
                throw Object.assign(new Error("EIO on B recovery dispatch_intent"), { code: "EIO" });
              }
              return target.append(rId, expVer, ep, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const eng2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: jFault,
        defaultTools: [toolA, toolB],
        autoResumeParked: false,
      });
      await eng2.submit(runId, "cmd-app-1", {
        type: "approval_decision",
        requestId: `req-r1-${aKind}-1`,
        approved: true,
      });
      await eng2.submit(runId, "cmd-app-2", {
        type: "approval_decision",
        requestId: `req-r1-${aKind}-2`,
        approved: true,
      });
      const h2 = await eng2.resume(runId, { governance: { policyGate: dynamicGate } });
      const term = await h2.waitForTerminal();

      expect(injectedBEio).toBe(true);
      expect(aCalls).toBe(1);
      expect(bCalls).toBe(0);
      expect(sumTokens(term.usage)).toBe(17);

      const sA = term.settlements.find((s) => s.toolName === "row1_tool_a");
      const sB = term.settlements.find((s) => s.toolName === "row1_tool_b");
      expect(sB).toMatchObject({ status: "error", notStartedReason: "dispatch_failed" });
      const writerA = (await jBase.snapshot(runId, { checkpoint: true }))!.checkpoint!.intentStates[sA!.callKey];
      if (aKind === "write_receipt") {
        expect(term.status).toBe("failed");
        expect(sA).toMatchObject({
          status: "ok",
          writeReceipt: { target: "res:a", committed: true },
        });
        expect(writerA).toMatchObject({
          effectOutcome: "committed",
          writerLiveness: "terminated_verified",
        });
      } else {
        expect(term.status).toBe("uncertain");
        expect(sA).toMatchObject({ status: "uncertain", isError: true });
        expect(term.unconfirmedEffects.some((u) => u.toolName === "row1_tool_a")).toBe(true);
        expect(writerA).toMatchObject({
          effectOutcome: "uncertain",
          jobId: "job-row1-a",
        });
      }
    }

    // 87A-Row2: Parked external job resolves on cold resume (`turn_settled`) whose FINAL commit hits single EIO ->
    //           NO duplicate `assistant_turn` or opposite dual settlements, NO false `unconfirmedEffects`, usage = 17!
    {
      const jDir = path.join(tmpDir, "journal-r22-5-row2");
      const jBase = new FileTransactionalJournal({ rootDir: jDir });
      const runId = "run-r22-5-row2";
      const jobTool: EngineToolSpec = {
        name: "row2_job",
        description: "job",
        effectClass: "stateful_local",
        conflictDomain: "dom-r2",
        resolveResources: () => ["res:r2"],
        executionMode: "background_job",
        schema: { type: "object", properties: {} },
        async execute(_args, ctx) {
          return {
            kind: "accepted",
            jobId: "job-r2-ok",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:r2"],
            deadlineMs: Date.now() + 60_000,
          };
        },
      };
      const eng1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "pc-r2",
                name: "row2_job",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "pc-r2",
                argsFragment: "{}",
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "pc-r2",
              } as const;
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", usage: usage17 } as const;
            })(),
        ]).port,
        journal: jBase,
        autoResumeParked: false,
      });
      await eng1.open(
        runId,
        {
          target: TEST_TARGET,
          input: "go",
          maxOutputTokens: 64,
          tools: [jobTool],
        },
        "in-r2",
      );
      for (let i = 0; i < 120; i++) {
        if ((await jBase.snapshot(runId))?.parked && eng1.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect((await jBase.snapshot(runId))?.parked).toBe(true);

      let injectedSettledEio = false;
      const jFault = new Proxy(jBase, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              const isSettledBatch =
                rId === runId &&
                entries.some(
                  (e) => e.kind === "canonical" && e.item.kind === "tool_settlement",
                ) &&
                !entries.some((e) => e.kind === "fact" && e.event.type === "run_terminal");
              if (isSettledBatch && !injectedSettledEio) {
                injectedSettledEio = true;
                throw Object.assign(new Error("EIO on recovery turn_settled"), { code: "EIO" });
              }
              return target.append(rId, expVer, ep, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const eng2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: jFault,
        defaultTools: [jobTool],
        autoResumeParked: false,
      });
      await eng2.submit(runId, "cmd-r2-ok", {
        type: "external_job_result",
        jobId: "job-r2-ok",
        outcome: { kind: "completed", content: "job-done-cleanly", isError: false },
      });
      const h2 = await eng2.resume(runId);
      const term = await h2.waitForTerminal();

      expect(injectedSettledEio).toBe(true);
      expect(term.status).toBe("failed");
      expect(term.settlements).toHaveLength(1);
      expect(term.settlements[0]).toMatchObject({ toolName: "row2_job", status: "ok" });
      expect(term.unconfirmedEffects).toHaveLength(0);
      expect(sumTokens(term.usage)).toBe(17);

      const snap = await jBase.snapshot(runId);
      const turns = snap?.items.filter((i) => i.kind === "assistant_turn") ?? [];
      const setts = snap?.items.filter((i) => i.kind === "tool_settlement") ?? [];
      expect(turns).toHaveLength(1);
      expect(setts).toHaveLength(1);
      expect(sumTokens(snap!.terminal!.usage)).toBe(17);
    }

    // 87A-Row3: Two parked jobs (A & B); A receives `late_reconciliation_receipt(writerStopped: true)`
    //           via command `cmd-rec-r3-a`, B remains pending -> re-park hits EIO -> MUST merge
    //           `extraEntries` so A's lock & writerState are `terminated_verified`, `cmd-rec-r3-a` is `consumed`
    //           (NEVER `sealed_unconsumed`), B is `uncertain`, and usage = 17!
    {
      const jDir = path.join(tmpDir, "journal-r22-5-row3");
      const jBase = new FileTransactionalJournal({ rootDir: jDir });
      const lockCoord = new ResourceLockCoordinator();
      const runId = "run-r22-5-row3";
      const jobA: EngineToolSpec = {
        name: "row3_job_a",
        description: "A",
        effectClass: "stateful_local",
        conflictDomain: "dom-r3-a",
        resolveResources: () => ["res:r3:a"],
        executionMode: "background_job",
        schema: { type: "object", properties: {} },
        async execute(_args, ctx) {
          return {
            kind: "accepted",
            jobId: "job-r3-a",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:r3:a"],
            deadlineMs: Date.now() + 60_000,
          };
        },
      };
      const jobB: EngineToolSpec = {
        name: "row3_job_b",
        description: "B",
        effectClass: "stateful_local",
        conflictDomain: "dom-r3-b",
        resolveResources: () => ["res:r3:b"],
        executionMode: "background_job",
        schema: { type: "object", properties: {} },
        async execute(_args, ctx) {
          return {
            kind: "accepted",
            jobId: "job-r3-b",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:r3:b"],
            deadlineMs: Date.now() + 60_000,
          };
        },
      };
      const eng1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "pc-3a",
                name: "row3_job_a",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "pc-3a",
                argsFragment: "{}",
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "pc-3a",
              } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 5,
                sourceIndex: 1,
                providerCallId: "pc-3b",
                name: "row3_job_b",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 6,
                sourceIndex: 1,
                providerCallId: "pc-3b",
                argsFragment: "{}",
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 7,
                sourceIndex: 1,
                providerCallId: "pc-3b",
              } as const;
              yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use", usage: usage17 } as const;
            })(),
        ]).port,
        journal: jBase,
        lockCoordinator: lockCoord,
        autoResumeParked: false,
      });
      await eng1.open(
        runId,
        {
          target: TEST_TARGET,
          input: "go",
          maxOutputTokens: 64,
          tools: [jobA, jobB],
        },
        "in-r3",
      );
      for (let i = 0; i < 120; i++) {
        if ((await jBase.snapshot(runId))?.parked && eng1.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect((await jBase.snapshot(runId))?.parked).toBe(true);

      let injectedReparkEio = false;
      const jFault = new Proxy(jBase, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              const isRepark =
                rId === runId && entries.some((e) => e.kind === "parked_state" && e.state !== null);
              if (isRepark && !injectedReparkEio) {
                injectedReparkEio = true;
                throw Object.assign(new Error("EIO on recovery re-park"), { code: "EIO" });
              }
              return target.append(rId, expVer, ep, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const eng2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: jFault,
        lockCoordinator: lockCoord,
        defaultTools: [jobA, jobB],
        autoResumeParked: false,
      });
      const recCmdRow3: EngineCommand = {
        type: "external_job_result",
        jobId: "job-r3-a",
        outcome: { kind: "completed", content: "a-done", isError: false },
        writerStopped: true,
      };
      const ackRec = await eng2.submit(runId, "cmd-rec-r3-a", recCmdRow3);
      expect(ackRec.status).toBe("accepted_in_run");
      const h2 = await eng2.resume(runId);
      const term = await h2.waitForTerminal();

      expect(injectedReparkEio).toBe(true);
      expect(term.status).toBe("uncertain");
      expect(sumTokens(term.usage)).toBe(17);

      const sA = term.settlements.find((s) => s.toolName === "row3_job_a");
      const entriesRow3 = (await jBase.read(runId, 0)).map((r) => r.entry);
      expect((await jBase.snapshot(runId, { checkpoint: true }))!.checkpoint!.intentStates[sA!.callKey])
        .toMatchObject({ writerLiveness: "terminated_verified" });
      expect(
        entriesRow3.some(
          (e) => e.kind === "notification_consumed" && e.commandId === "cmd-rec-r3-a",
        ),
      ).toBe(true);
      const replayRec = await eng2.submit(runId, "cmd-rec-r3-a", recCmdRow3);
      expect(replayRec.status).toBe("consumed");
      const engColdCheck = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: jBase,
        autoResumeParked: false,
      });
      const coldReplayRec = await engColdCheck.submit(runId, "cmd-rec-r3-a", recCmdRow3);
      expect(coldReplayRec.status).toBe("consumed");
    }

    // 87B-Usage-FatalDispatch: Single step with usage17 + fatalDispatchError -> usage = 17 (NOT 34)!
    {
      const jDir = path.join(tmpDir, "journal-r22-5-usage-fatal");
      const jBase = new FileTransactionalJournal({ rootDir: jDir });
      const runId = "run-r22-5-usage-fatal";
      let injectedIntentEio = false;
      const jFault = new Proxy(jBase, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              if (
                rId === runId &&
                !injectedIntentEio &&
                entries.some((e) => e.kind === "dispatch_intent")
              ) {
                injectedIntentEio = true;
                throw Object.assign(new Error("EIO on step dispatch_intent"), { code: "EIO" });
              }
              return target.append(rId, expVer, ep, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const dummyTool: EngineToolSpec = {
        name: "usage_tool",
        description: "u",
        effectClass: "stateful_local",
        schema: { type: "object", properties: {} },
        async execute() {
          return "ok";
        },
      };
      const eng = createAgentEngine({
        modelPort: makeScriptedModelPort([
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "pc-u",
                name: "usage_tool",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "pc-u",
                argsFragment: "{}",
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "pc-u",
              } as const;
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", usage: usage17 } as const;
            })(),
        ]).port,
        journal: jFault,
        autoResumeParked: false,
      });
      const h = await eng.open(
        runId,
        {
          target: TEST_TARGET,
          input: "u",
          maxOutputTokens: 64,
          tools: [dummyTool],
        },
        "in-u-fatal",
      );
      const term = await h.waitForTerminal();
      expect(injectedIntentEio).toBe(true);
      expect(sumTokens(term.usage)).toBe(17);
      const snap = await jBase.snapshot(runId);
      expect(sumTokens(snap!.terminal!.usage)).toBe(17);
    }

  }, 60_000);

    // 87B-Waiter: Durable paths using conditional writer claims:
    //   (1) Top-level accepted_job + park-commit EIO -> single `uncertain` settlement + `unconfirmedEffects`, no `"ok"`!
    //   (2) Nested `run_tool_batch([peer_ok, waiter_job])` + park-commit EIO -> `run_tool_batch` wrapper AND
    //       `batchResults` JSON AND nested `fact:tool_settled` are ALL single `"uncertain"` (never `"ok"`), while
    //       healthy peer stays `"ok"`;
    //   (3) Nested `run_tool_batch([waiter_job])` + checkpoint EIO with a pending or deferred sibling -> single `"uncertain"`
    //       nested `tool_settled` fact (no prior `"ok"`) & `"uncertain"` wrapper/JSON;
    //   (4) Healthy multi-step non-`claimRun` waiter control -> completes after the actual job result!
  it.each([
      "top_commit_eio",
      "nested_commit_eio",
      "nested_plus_sibling_eio",
      "healthy_multi_step",
  ] as const)("R22 #5 conditional-claim handoff: %s", async (wMode) => {
      const jDir = path.join(tmpDir, `journal-r22-5-waiter-${wMode}`);
      const jBase = new FileTransactionalJournal({ rootDir: jDir });
      const runId = `run-r22-5-waiter-${wMode}`;
      let injectedFault = false;
      let markNestedJobAccepted!: () => void;
      const nestedJobAccepted = new Promise<void>((r) => {
        markNestedJobAccepted = r;
      });
      const jWaiter = new Proxy(jBase, {
        get(target, prop, receiver) {
          if (prop === "claimRun") return undefined;
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              if (rId === runId && !injectedFault) {
                const hit =
                  ((wMode === "top_commit_eio" || wMode === "nested_commit_eio") &&
                    entries.some(e => e.kind === "parked_state" && (e.state?.pendingExternalJobs.length ?? 0) > 0)) ||
                  (wMode === "nested_plus_sibling_eio" && entries.some(e => e.kind === "parked_state" &&
                    (e.state?.pendingExternalJobs.length ?? 0) > 0 &&
                    ((e.state?.deferredCalls?.length ?? 0) > 0 || (e.state?.pendingApprovals.length ?? 0) > 0)));
                if (hit) {
                  injectedFault = true;
                  throw Object.assign(new Error(`EIO for ${wMode}`), { code: "EIO" });
                }
              }
              return target.append(rId, expVer, ep, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });

      const wJobTool: EngineToolSpec = {
        name: "w_job_tool",
        description: "waiter bg job",
        effectClass: "stateful_local",
        conflictDomain: "dom-w",
        resolveResources: () => [`res:w:${wMode}`],
        executionMode: "background_job",
        schema: { type: "object", properties: {} },
        async execute(_args, ctx) {
          try {
            return {
              kind: "accepted",
              jobId: `job-${wMode}`,
              ownerEpoch: ctx.writerEpoch,
              targetResources: [`res:w:${wMode}`],
              deadlineMs: Date.now() + 60_000,
            };
          } finally {
            setTimeout(() => markNestedJobAccepted(), 20);
          }
        },
      };
      const wPeerOk: EngineToolSpec = {
        name: "w_peer_ok",
        description: "ok peer",
        effectClass: "pure_read",
        conflictDomain: "dom-w-peer",
        resolveResources: () => [`res:w:peer:${wMode}`],
        schema: { type: "object", properties: {} },
        async execute() {
          return "peer-clean";
        },
      };
      const wSibling: EngineToolSpec = {
        name: "w_sibling",
        description: "sibling",
        effectClass: "stateful_local",
        conflictDomain: "dom-w-sib",
        resolveResources: () => [`res:w:sib:${wMode}`],
        schema: { type: "object", properties: {} },
        async execute() {
          return "sib-ok";
        },
      };

      const tools =
        wMode === "top_commit_eio"
          ? [wJobTool]
          : wMode === "nested_plus_sibling_eio"
            ? [wJobTool, wSibling]
            : [wJobTool, wPeerOk];
      const baseGate = new DefaultPolicyGate({
        allowedTools: [...tools.map((t) => t.name), "run_tool_batch"],
      });
      const gate: PolicyGate =
        wMode === "nested_plus_sibling_eio"
          ? {
              async authorize(ctx) {
                if (ctx.toolName === "w_sibling") {
                  await nestedJobAccepted;
                  return {
                    decision: "require_approval",
                    policyRev: "p1",
                    ticket: {
                      requestId: `req-wsib-${wMode}`,
                      policyRev: "p1",
                      toolName: "w_sibling",
                      targetResources: ctx.targetResources,
                      effectClass: ctx.effectClass,
                      argsDigest: ctx.argsDigest,
                      deadlineMs: Date.now() + 60_000,
                      requiresCrossRestartDurability: false,
                    },
                  };
                }
                return baseGate.authorize(ctx);
              },
              reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
            }
          : baseGate;
      const useBatch = wMode !== "top_commit_eio";
      const eng = createAgentEngine({
        modelPort: makeScriptedModelPort([
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              if (wMode === "top_commit_eio") {
                yield {
                  type: "tool_call_start",
                  frameSeq: 2,
                  sourceIndex: 0,
                  providerCallId: "pc-top",
                  name: "w_job_tool",
                } as const;
                yield {
                  type: "tool_call_delta",
                  frameSeq: 3,
                  sourceIndex: 0,
                  providerCallId: "pc-top",
                  argsFragment: "{}",
                } as const;
                yield {
                  type: "tool_call_end",
                  frameSeq: 4,
                  sourceIndex: 0,
                  providerCallId: "pc-top",
                } as const;
              } else {
                const calls =
                  wMode === "nested_commit_eio"
                    ? [
                        { name: "w_peer_ok", args: {} },
                        { name: "w_job_tool", args: {} },
                      ]
                    : [{ name: "w_job_tool", args: {} }];
                yield {
                  type: "tool_call_start",
                  frameSeq: 2,
                  sourceIndex: 0,
                  providerCallId: "pc-batch",
                  name: "run_tool_batch",
                } as const;
                yield {
                  type: "tool_call_delta",
                  frameSeq: 3,
                  sourceIndex: 0,
                  providerCallId: "pc-batch",
                  argsFragment: JSON.stringify({ calls }),
                } as const;
                yield {
                  type: "tool_call_end",
                  frameSeq: 4,
                  sourceIndex: 0,
                  providerCallId: "pc-batch",
                } as const;
                if (wMode === "nested_plus_sibling_eio") {
                  yield {
                    type: "tool_call_start",
                    frameSeq: 5,
                    sourceIndex: 1,
                    providerCallId: "pc-sib",
                    name: "w_sibling",
                  } as const;
                  yield {
                    type: "tool_call_delta",
                    frameSeq: 6,
                    sourceIndex: 1,
                    providerCallId: "pc-sib",
                    argsFragment: "{}",
                  } as const;
                  yield {
                    type: "tool_call_end",
                    frameSeq: 7,
                    sourceIndex: 1,
                    providerCallId: "pc-sib",
                  } as const;
                }
              }
              yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use", usage: usage17 } as const;
            })(),
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "healthy-step2" } as const;
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
            })(),
        ]).port,
        journal: jWaiter,
        autoResumeParked: false,
      });

      const h = await eng.open(
        runId,
        {
          target: TEST_TARGET,
          input: "waiter",
          maxOutputTokens: 64,
          tools,
          governance: { policyGate: gate },
          ...(useBatch
            ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) }
            : {}),
        },
        `in-waiter-${wMode}`,
      );
      if (wMode === "healthy_multi_step") {
        await finishParkedJobs(eng, jBase, runId, [`job-${wMode}`], {
          tools, governance: { policyGate: gate }, toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }),
        });
      }
      const term = await h.waitForTerminal();
      const recs = await jBase.read(runId, 0);
      const settledFacts = recs
        .map((r) => r.entry)
        .filter(
          (
            e,
          ): e is Extract<JournalRecord["entry"], { readonly kind: "fact" }> & {
            readonly event: Extract<FactEvent, { readonly type: "tool_settled" }>;
          } => e.kind === "fact" && e.event.type === "tool_settled",
        );

      if (wMode === "healthy_multi_step") {
        expect(injectedFault).toBe(false);
        expect(term.status).toBe("completed");
        expect(term.finalOutputText).toBe("healthy-step2");
        expect(term.unconfirmedEffects).toHaveLength(0);
        expect(term.settlements[0]).toMatchObject({ toolName: "run_tool_batch", status: "ok" });
        const nestedFacts = settledFacts.filter(
          (f) => f.event.settlement.toolName === "w_job_tool",
        );
        expect(nestedFacts).toHaveLength(1);
        expect(nestedFacts[0]!.event.settlement.status).toBe("ok");
      } else {
        expect(injectedFault).toBe(true);
        expect(term.status).toBe("uncertain");
        expect(term.unconfirmedEffects.some((u) => u.toolName === "w_job_tool")).toBe(true);
        if (wMode === "top_commit_eio") {
          expect(term.settlements).toHaveLength(1);
          expect(term.settlements[0]).toMatchObject({ toolName: "w_job_tool", status: "uncertain" });
          const topFacts = settledFacts.filter(
            (f) => f.event.settlement.toolName === "w_job_tool",
          );
          expect(topFacts).toHaveLength(1);
          expect(topFacts[0]!.event.settlement.status).toBe("uncertain");
        } else {
          const batchS = term.settlements.find((s) => s.toolName === "run_tool_batch");
          expect(batchS).toMatchObject({ status: "uncertain", isError: true });
          const parsedBatch = JSON.parse(
            (batchS!.content[0] as { readonly text: string }).text,
          ) as {
            readonly results: readonly { readonly name: string; readonly status: string }[];
            readonly batchResults?: unknown;
          };
          expect("batchResults" in parsedBatch).toBe(false);
          const items = parsedBatch.results;
          expect(items.length).toBeGreaterThan(0);
          expect(items.find((r) => r.name === "w_job_tool")?.status).toBe("uncertain");
          if (wMode === "nested_commit_eio") {
            expect(items.find((r) => r.name === "w_peer_ok")?.status).toBe("ok");
          }
          const nestedFacts = settledFacts.filter(
            (f) => f.event.settlement.toolName === "w_job_tool",
          );
          expect(nestedFacts).toHaveLength(1);
          expect(nestedFacts[0]!.event.settlement.status).toBe("uncertain");
        }
      }
  }, 60_000);

  // ─── Test 89: R23 #5 P1 — Same-tool batch index isolation, `:nested:` runId, nested recovery cutpoints & waiter seq rebase ───

  it("R23 #5 P1: preserves per-item status on same-tool batch & `:nested:` runId, keeps nested recovery progress on resolveResources/reconcile faults, and rebases waiter terminal seqs on concurrent submit", async () => {
    // 89A-1: Ordered batches retain completed A, but never start A after an uncertain B.
    // Direct calls in a single turn can already be in flight when B settles.
    for (const order of ["a_then_b", "b_then_a", "b_a_in_flight"] as const) {
      const concurrent = order === "b_a_in_flight";
      const started: string[] = [];
      let markAStarted!: () => void;
      let finishA!: () => void;
      const aStarted = new Promise<void>(resolve => { markAStarted = resolve; });
      const aHeld = new Promise<void>(resolve => { finishA = resolve; });
      const jDir = path.join(tmpDir, `journal-r23-5-sametool-${order}`);
      const fxDir = path.join(tmpDir, `fx-r23-5-sametool-${order}`);
      await fs.mkdir(fxDir, { recursive: true });
      const j = new FileTransactionalJournal({ rootDir: jDir });
      const runId = `run-r23-5-sametool-${order}`;
      const dupTool: EngineToolSpec = {
        name: "dup_writer",
        description: "same tool called twice",
        effectClass: "stateful_local",
        conflictDomain: "dom-dup",
        resolveResources: (args) => [`res:dup:${String(args["target"])}`],
        schema: {
          type: "object",
          properties: { target: { type: "string" } },
          required: ["target"],
        },
        async execute(args) {
          const target = String(args["target"]);
          started.push(target);
          if (target === "A") {
            if (concurrent) {
              markAStarted();
              await aHeld;
            }
            const p = path.join(fxDir, "A.txt");
            await fs.writeFile(p, "a-real-effect", "utf8");
            return {
              kind: "completed",
              content: "a-finished",
              isError: false,
              writeReceipt: { target: "res:dup:A", committed: true },
            };
          }
          if (concurrent) await aStarted;
          throw new Error("b-effect-unconfirmed-boom");
        },
      };
      const gate = new DefaultPolicyGate({ allowedTools: ["dup_writer", "run_tool_batch"] });
      const calls =
        order === "a_then_b"
          ? [
              { name: "dup_writer", args: { target: "A" } },
              { name: "dup_writer", args: { target: "B" } },
            ]
          : [
              { name: "dup_writer", args: { target: "B" } },
              { name: "dup_writer", args: { target: "A" } },
            ];
      const eng = createAgentEngine({
        modelPort: makeScriptedModelPort([
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              const turn = concurrent ? calls : [{ name: "run_tool_batch", args: { calls } }];
              let frameSeq = 2;
              for (const [sourceIndex, call] of turn.entries()) {
                const id = { sourceIndex, providerCallId: concurrent ? `pc-dup-${sourceIndex}` : "pc-dup" };
                yield { type: "tool_call_start", frameSeq: frameSeq++, ...id, name: call.name } as const;
                yield { type: "tool_call_delta", frameSeq: frameSeq++, ...id, argsFragment: JSON.stringify(call.args) } as const;
                yield { type: "tool_call_end", frameSeq: frameSeq++, ...id } as const;
              }
              yield { type: "turn_end", frameSeq, stopReason: "tool_use" } as const;
            })(),
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "after-batch" } as const;
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
            })(),
        ]).port,
        journal: j,
        autoResumeParked: false,
      });
      const h = await eng.open(
        runId,
        {
          target: TEST_TARGET,
          input: "dup",
          maxOutputTokens: 64,
          tools: [dupTool],
          governance: { policyGate: gate },
          ...(!concurrent ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) } : {}),
        },
        `in-dup-${order}`,
      );
      if (concurrent) {
        try {
          await vi.waitFor(async () => {
            expect((await j.read(runId, 0)).some(({ entry }) =>
              entry.kind === "writer_state_update" && entry.effectOutcome === "uncertain" &&
              entry.settledSnapshot?.providerCallId === "pc-dup-0",
            )).toBe(true);
          }, { timeout: 5_000 });
        } finally {
          markAStarted();
          finishA();
        }
      }
      const term = await h.waitForTerminal();
      if (order === "b_then_a") {
        expect(started).toEqual(["B"]);
        expect(await fs.readdir(fxDir)).toEqual([]);
      } else {
        expect([...started].sort()).toEqual(["A", "B"]);
        expect(await fs.readFile(path.join(fxDir, "A.txt"), "utf8")).toBe("a-real-effect");
      }
      expect(term.status).toBe("uncertain");
      expect(term.unconfirmedEffects).toHaveLength(1);
      expect(term.unconfirmedEffects[0]?.targetResources).toEqual(["res:dup:B"]);

      const hot = (await j.snapshot(runId))!;
      await j.compactRun(runId);
      const cold = (await new FileTransactionalJournal({ rootDir: jDir }).snapshot(runId))!;
      const idxA = order === "a_then_b" ? 0 : 1;
      const idxB = 1 - idxA;
      for (const snapshot of [hot, cold]) {
        expect(snapshot.terminal).toEqual(term);
        const settlements = snapshot.terminal!.settlements;
        const leaves = concurrent ? settlements : snapshot.facts.flatMap(f =>
          f.type === "tool_settled" && f.settlement.nested ? [f.settlement] : [],
        );
        expect(leaves).toHaveLength(2);
        expect(leaves[idxB]).toMatchObject({
          toolName: "dup_writer", status: "uncertain", callKey: term.unconfirmedEffects[0]!.callKey,
          ...(concurrent ? { providerCallId: "pc-dup-0" } : { nested: { index: idxB } }),
        });
        expect(leaves[idxB]?.writeReceipt).toBeUndefined();
        expect(leaves[idxB]?.content[0]).toMatchObject({ text: expect.stringContaining("b-effect-unconfirmed-boom") });
        if (order === "b_then_a") {
          expect(leaves[idxA]).toMatchObject({
            nested: { index: idxA }, status: "cancelled", notStartedReason: "predecessor_uncertain",
          });
          expect(leaves[idxA]?.writeReceipt).toBeUndefined();
        } else {
          expect(leaves[idxA]).toMatchObject({
            toolName: "dup_writer", status: "ok", content: [{ type: "text", text: "a-finished" }],
            writeReceipt: { target: "res:dup:A", committed: true },
            ...(concurrent ? { providerCallId: "pc-dup-1" } : { nested: { index: idxA } }),
          });
        }
        if (concurrent) continue;
        expect(settlements).toHaveLength(1);
        const batchSett = settlements[0]!;
        expect(batchSett).toMatchObject({ toolName: "run_tool_batch", status: "uncertain", isError: true });
        const parsed = JSON.parse((batchSett.content[0] as { readonly text: string }).text) as {
          readonly results: readonly { readonly name: string; readonly status: string; readonly output: string }[];
          readonly batchResults?: unknown;
        };
        expect("batchResults" in parsed).toBe(false);
        const items = parsed.results;
        expect(items).toHaveLength(2);
        if (order === "b_then_a") {
          expect(items[idxA]).toMatchObject({
            name: "dup_writer", status: "cancelled", notStartedReason: "predecessor_uncertain",
          });
        } else {
          expect(items[idxA]).toEqual({ name: "dup_writer", status: "ok", output: "a-finished" });
        }
        expect(items[idxB]?.name).toBe("dup_writer");
        expect(items[idxB]?.status).toBe("uncertain");
        expect(items[idxB]?.output).toContain("b-effect-unconfirmed-boom");
      }
    }

    // 89A-2: Waiter mode (no `claimRun`) with `runId = "tree:nested:child"` + step-commit EIO:
    //        - Top-level job: MUST emit exactly ONE `tool_settlement` & ONE `tool_settled` fact (no duplicate from `:nested:` runId)!
    //        - Nested `run_tool_batch` calling SAME tool twice (`[ok_complete, accepted_job]`): MUST upgrade wrapper
    //          to `"uncertain"` while keeping item 0 `"ok"` and ONLY upgrading item 1 to `"uncertain"`!
    for (const waiterCase of ["top_level", "nested_same_tool"] as const) {
      const jDir = path.join(tmpDir, `journal-r23-5-nested-runid-${waiterCase}`);
      const jBase = new FileTransactionalJournal({ rootDir: jDir });
      const runId = "tree:nested:child";
      let injectedStepEio = false;
      const jWaiter = new Proxy(jBase, {
        get(target, prop, receiver) {
          if (prop === "claimRun") return undefined;
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              if (
                rId === runId &&
                !injectedStepEio &&
                entries.some(e => e.kind === "parked_state" && (e.state?.pendingExternalJobs.length ?? 0) > 0)
              ) {
                injectedStepEio = true;
                throw Object.assign(new Error(`EIO waiter ${waiterCase}`), { code: "EIO" });
              }
              return target.append(rId, expVer, ep, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const dualModeTool: EngineToolSpec = {
        name: "same_waiter_tool",
        description: "completed or accepted_job by arg",
        effectClass: "stateful_local",
        conflictDomain: "dom-sw",
        resolveResources: (args) => [`res:sw:${String(args["slot"] ?? "top")}`],
        executionMode: "background_job",
        schema: {
          type: "object",
          properties: { slot: { type: "string" } },
        },
        async execute(args, ctx) {
          if (args["slot"] === "sync_ok") {
            return { kind: "completed", content: "sync-item0-ok", isError: false };
          }
          return {
            kind: "accepted",
            jobId: `job-${waiterCase}`,
            ownerEpoch: ctx.writerEpoch,
            targetResources: [`res:sw:${String(args["slot"] ?? "top")}`],
            deadlineMs: Date.now() + 60_000,
          };
        },
      };
      const gate = new DefaultPolicyGate({ allowedTools: ["same_waiter_tool", "run_tool_batch"] });
      const eng = createAgentEngine({
        modelPort: makeScriptedModelPort([
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              if (waiterCase === "top_level") {
                yield {
                  type: "tool_call_start",
                  frameSeq: 2,
                  sourceIndex: 0,
                  providerCallId: "pc-sw-top",
                  name: "same_waiter_tool",
                } as const;
                yield {
                  type: "tool_call_delta",
                  frameSeq: 3,
                  sourceIndex: 0,
                  providerCallId: "pc-sw-top",
                  argsFragment: JSON.stringify({ slot: "top" }),
                } as const;
                yield {
                  type: "tool_call_end",
                  frameSeq: 4,
                  sourceIndex: 0,
                  providerCallId: "pc-sw-top",
                } as const;
              } else {
                yield {
                  type: "tool_call_start",
                  frameSeq: 2,
                  sourceIndex: 0,
                  providerCallId: "pc-sw-batch",
                  name: "run_tool_batch",
                } as const;
                yield {
                  type: "tool_call_delta",
                  frameSeq: 3,
                  sourceIndex: 0,
                  providerCallId: "pc-sw-batch",
                  argsFragment: JSON.stringify({
                    calls: [
                      { name: "same_waiter_tool", args: { slot: "sync_ok" } },
                      { name: "same_waiter_tool", args: { slot: "bg_job" } },
                    ],
                  }),
                } as const;
                yield {
                  type: "tool_call_end",
                  frameSeq: 4,
                  sourceIndex: 0,
                  providerCallId: "pc-sw-batch",
                } as const;
              }
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
            })(),
        ]).port,
        journal: jWaiter,
        autoResumeParked: false,
      });
      const h = await eng.open(
        runId,
        {
          target: TEST_TARGET,
          input: "go",
          maxOutputTokens: 64,
          tools: [dualModeTool],
          governance: { policyGate: gate },
          ...(waiterCase === "nested_same_tool"
            ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) }
            : {}),
        },
        `in-sw-${waiterCase}`,
      );
      const term = await h.waitForTerminal();
      expect(injectedStepEio).toBe(true);
      expect(term.status).toBe("uncertain");
      const recs = await jBase.read(runId, 0);
      const settledFacts = recs
        .map((r) => r.entry)
        .filter(
          (
            e,
          ): e is Extract<JournalRecord["entry"], { readonly kind: "fact" }> & {
            readonly event: Extract<FactEvent, { readonly type: "tool_settled" }>;
          } => e.kind === "fact" && e.event.type === "tool_settled",
        );

      if (waiterCase === "top_level") {
        expect(term.settlements).toHaveLength(1);
        expect(term.settlements[0]).toMatchObject({
          toolName: "same_waiter_tool",
          status: "uncertain",
        });
        expect(settledFacts.filter((f) => f.event.settlement.toolName === "same_waiter_tool")).toHaveLength(1);
      } else {
        expect(term.settlements).toHaveLength(1);
        const batchS = term.settlements[0]!;
        expect(batchS).toMatchObject({
          toolName: "run_tool_batch",
          status: "uncertain",
          isError: true,
        });
        const parsed = JSON.parse((batchS.content[0] as { readonly text: string }).text) as {
          readonly results: readonly { readonly name: string; readonly status: string; readonly output: string }[];
          readonly batchResults?: unknown;
        };
        expect("batchResults" in parsed).toBe(false);
        const items = parsed.results;
        expect(items).toHaveLength(2);
        expect(items[0]).toEqual({
          name: "same_waiter_tool",
          status: "ok",
          output: "sync-item0-ok",
        });
        expect(items[1]?.name).toBe("same_waiter_tool");
        expect(items[1]?.status).toBe("uncertain");
      }
    }

    // 89B-1: Nested recovery Cutpoint 1 — parked nested approval A approved & writes real file, next item B's
    //        `resolveResources` throws I/O error -> MUST preserve `assistant_turn` + 1 `run_tool_batch` settlement
    //        (`[A ok, B error(dispatch_failed)]`) + 1 `tool_settled` fact in hot & cold compacted snapshots!
    {
      const jDir = path.join(tmpDir, "journal-r23-5-nested-res-eio");
      const fxDir = path.join(tmpDir, "fx-r23-5-nested-res-eio");
      await fs.mkdir(fxDir, { recursive: true });
      const j = new FileTransactionalJournal({ rootDir: jDir });
      const runId = "run-r23-5-nested-res-eio";
      let throwBResolve = false;
      const nestToolA: EngineToolSpec = {
        name: "nest_res_a",
        description: "A",
        effectClass: "stateful_local",
        conflictDomain: "dom-nra",
        resolveResources: () => ["res:nra"],
        schema: { type: "object", properties: {} },
        async execute() {
          await fs.writeFile(path.join(fxDir, "a.txt"), "committed-a", "utf8");
          return {
            kind: "completed",
            content: "a-wrote",
            isError: false,
            writeReceipt: { target: "res:nra", committed: true },
          };
        },
      };
      const nestToolB: EngineToolSpec = {
        name: "nest_res_b",
        description: "B",
        effectClass: "stateful_local",
        conflictDomain: "dom-nrb",
        async resolveResources() {
          if (throwBResolve) {
            throw Object.assign(new Error("EIO in B resolveResources"), { code: "EIO" });
          }
          return ["res:nrb"];
        },
        schema: { type: "object", properties: {} },
        async execute() {
          await fs.writeFile(path.join(fxDir, "b.txt"), "committed-b", "utf8");
          return "b-wrote";
        },
      };
      let requireApprovalForA = true;
      const gate: PolicyGate = {
        async authorize(ctx) {
          if (ctx.toolName === "nest_res_a" && requireApprovalForA) {
            return {
              decision: "require_approval",
              policyRev: "p1",
              ticket: {
                requestId: "req-nest-res-a",
                policyRev: "p1",
                toolName: "nest_res_a",
                targetResources: ctx.targetResources,
                effectClass: ctx.effectClass,
                argsDigest: ctx.argsDigest,
                deadlineMs: Date.now() + 60_000,
              },
            };
          }
          return { decision: "allow", policyRev: "p1" };
        },
        reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
      };
      const eng1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "pc-nrb",
                name: "run_tool_batch",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "pc-nrb",
                argsFragment: JSON.stringify({
                  calls: [
                    { name: "nest_res_a", args: {} },
                    { name: "nest_res_b", args: {} },
                  ],
                }),
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "pc-nrb",
              } as const;
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
            })(),
        ]).port,
        journal: j,
        autoResumeParked: false,
      });
      await eng1.open(
        runId,
        {
          target: TEST_TARGET,
          input: "go",
          maxOutputTokens: 64,
          tools: [nestToolA, nestToolB],
          governance: { policyGate: gate },
          toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }),
        },
        "in-nrb",
      );
      for (let i = 0; i < 120; i++) {
        if ((await j.snapshot(runId))?.parked && eng1.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect((await j.snapshot(runId))?.parked).toBe(true);

      requireApprovalForA = false;
      throwBResolve = true;
      const eng2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: j,
        defaultTools: [nestToolA, nestToolB],
        autoResumeParked: false,
      });
      await eng2.submit(runId, "cmd-approve-nra", {
        type: "approval_decision",
        requestId: "req-nest-res-a",
        approved: true,
      });
      const h2 = await eng2.resume(runId, {
        governance: { policyGate: gate },
        toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }),
      });
      const term = await h2.waitForTerminal();
      expect(await fs.readFile(path.join(fxDir, "a.txt"), "utf8")).toBe("committed-a");
      await expect(fs.access(path.join(fxDir, "b.txt"))).rejects.toThrow();
      expect(term.status).toBe("failed");
      expect(term.unconfirmedEffects).toHaveLength(0);
      expect(term.settlements).toHaveLength(1);
      expect(term.settlements[0]).toMatchObject({ toolName: "run_tool_batch", status: "error" });

      await j.compactRun(runId);
      const coldSnap = await j.snapshot(runId);
      const coldSetts = coldSnap!.items.filter((i) => i.kind === "tool_settlement");
      const coldSettFacts = coldSnap!.facts.filter((f) => f.type === "tool_settled");
      expect(coldSetts).toHaveLength(1);
      expect(coldSettFacts).toHaveLength(3);
      expect(
        coldSettFacts.map((f) => ({
          toolName: f.settlement.toolName,
          status: f.settlement.status,
        })),
      ).toEqual([
        { toolName: "nest_res_a", status: "ok" },
        { toolName: "nest_res_b", status: "error" },
        { toolName: "run_tool_batch", status: "error" },
      ]);
      const parsed = JSON.parse(
        (coldSetts[0]!.content[0] as { readonly text: string }).text,
      ) as {
        readonly results: readonly {
          readonly name: string;
          readonly status: string;
          readonly output: string;
          readonly notStartedReason?: string;
        }[];
        readonly batchResults?: unknown;
      };
      expect("batchResults" in parsed).toBe(false);
      expect(parsed.results).toEqual([
        { name: "nest_res_a", status: "ok", output: "a-wrote" },
        {
          name: "nest_res_b",
          status: "error",
          output: "EIO in B resolveResources",
          notStartedReason: "dispatch_failed",
        },
      ]);
    }

    // 89B-2: Nested recovery Cutpoint 2 — parked nested approval A progressed to `dispatch_intent` and wrote file
    //        before crash; new engine reconciles A read-only as `committed` (0 re-run!) and advances to B:
    //        - Fault mode (`b_dispatch_eio`): B's `dispatch_intent` throws EIO -> MUST NOT overwrite A to `uncertain`,
    //          MUST leave `unconfirmedEffects` empty and `rwa` writer index clean (`terminated_verified`), with
    //          batchResults `[A ok, B error]`;
    //        - Control mode (`healthy`): B executes cleanly -> completes with `[A ok, B ok]`!
    for (const recMode of ["b_dispatch_eio", "healthy"] as const) {
      const jDir = path.join(tmpDir, `journal-r23-5-nested-rec-${recMode}`);
      const fxDir = path.join(tmpDir, `fx-r23-5-nested-rec-${recMode}`);
      await fs.mkdir(fxDir, { recursive: true });
      const jBase = new FileTransactionalJournal({ rootDir: jDir });
      const runId = `run-r23-5-nested-rec-${recMode}`;
      let aExecRuns = 0;
      let bExecRuns = 0;
      let crashDuringA = false;
      let releaseACrashHold!: () => void;
      const aCrashHold = new Promise<void>((r) => {
        releaseACrashHold = r;
      });
      let markAWroteDisk!: () => void;
      const aWroteDisk = new Promise<void>((r) => {
        markAWroteDisk = r;
      });

      const recToolA: EngineToolSpec = {
        name: "nest_rec_a",
        description: "reconcilable A",
        effectClass: "stateful_local",
        conflictDomain: "dom-nreca",
        resolveResources: () => ["res:nreca"],
        schema: { type: "object", properties: {} },
        async execute() {
          aExecRuns += 1;
          await fs.writeFile(path.join(fxDir, "a.txt"), "a-disk-ok", "utf8");
          if (crashDuringA) {
            markAWroteDisk();
            await aCrashHold;
          }
          return "a-live-ok";
        },
        async reconcile() {
          const content = await fs.readFile(path.join(fxDir, "a.txt"), "utf8").catch(() => null);
          if (content === "a-disk-ok") {
            return {
              state: "committed" as const,
              writerStopped: true,
              outcome: {
                kind: "completed" as const,
                content: "a-reconciled-ok",
                isError: false,
                writeReceipt: { target: "res:nreca", committed: true },
              },
            };
          }
          return { state: "not_started" as const, writerStopped: true };
        },
      };
      const recToolB: EngineToolSpec = {
        name: "nest_rec_b",
        description: "B",
        effectClass: "stateful_local",
        conflictDomain: "dom-nrecb",
        resolveResources: () => ["res:nrecb"],
        schema: { type: "object", properties: {} },
        async execute() {
          bExecRuns += 1;
          await fs.writeFile(path.join(fxDir, "b.txt"), "b-disk-ok", "utf8");
          return "b-live-ok";
        },
      };
      let gateRequireApp = true;
      const gate: PolicyGate = {
        async authorize(ctx) {
          if (ctx.toolName === "nest_rec_a" && gateRequireApp) {
            return {
              decision: "require_approval",
              policyRev: "p1",
              ticket: {
                requestId: `req-nrec-${recMode}`,
                policyRev: "p1",
                toolName: "nest_rec_a",
                targetResources: ctx.targetResources,
                effectClass: ctx.effectClass,
                argsDigest: ctx.argsDigest,
                deadlineMs: Date.now() + 60_000,
              },
            };
          }
          return { decision: "allow", policyRev: "p1" };
        },
        reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
      };

      // Step 1: Park on nested approval A
      const eng1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "pc-nrec",
                name: "run_tool_batch",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "pc-nrec",
                argsFragment: JSON.stringify({
                  calls: [
                    { name: "nest_rec_a", args: {} },
                    { name: "nest_rec_b", args: {} },
                  ],
                }),
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "pc-nrec",
              } as const;
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
            })(),
        ]).port,
        journal: jBase,
        autoResumeParked: false,
      });
      await eng1.open(
        runId,
        {
          target: TEST_TARGET,
          input: "go",
          maxOutputTokens: 64,
          tools: [recToolA, recToolB],
          governance: { policyGate: gate },
          toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }),
        },
        `in-nrec-${recMode}`,
      );
      for (let i = 0; i < 120; i++) {
        if ((await jBase.snapshot(runId))?.parked && eng1.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }

      // Step 2: Engine 2 approves A, writes `dispatch_intent` + disk file `a.txt`, then loses epoch (simulating process exit before receipt)
      gateRequireApp = false;
      crashDuringA = true;
      const engCrash = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: jBase,
        defaultTools: [recToolA, recToolB],
        autoResumeParked: false,
      });
      await engCrash.submit(runId, `cmd-nrec-${recMode}`, {
        type: "approval_decision",
        requestId: `req-nrec-${recMode}`,
        approved: true,
      });
      const hCrash = await engCrash.resume(runId, {
        governance: { policyGate: gate },
        toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }),
      });
      await aWroteDisk;
      expect(aExecRuns).toBe(1);

      // Step 3: Fresh Engine 3 steals claimRun epoch, reconciles A read-only as `committed`, then runs B!
      crashDuringA = false;
      let injectedBIntentEio = false;
      const jStep3 = new Proxy(jBase, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              if (
                recMode === "b_dispatch_eio" &&
                rId === runId &&
                !injectedBIntentEio &&
                entries.some((e) => e.kind === "dispatch_intent" && e.toolName === "nest_rec_b")
              ) {
                injectedBIntentEio = true;
                throw Object.assign(new Error("EIO on B nested dispatch_intent"), { code: "EIO" });
              }
              return target.append(rId, expVer, ep, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const eng3 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "done-after-rec" } as const;
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
            })(),
        ]).port,
        journal: jStep3,
        defaultTools: [recToolA, recToolB],
        autoResumeParked: false,
      });
      const h3 = await eng3.resume(runId, {
        governance: { policyGate: gate },
        toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }),
      });
      releaseACrashHold();
      await hCrash.waitForTerminal().catch(() => undefined);
      const term3 = await h3.waitForTerminal();

      expect(aExecRuns).toBe(1);
      // A later delta may prove absence of a background job without repeating the outcome.
      const before = await jBase.snapshot(runId, { checkpoint: true });
      await jBase.compactRun(runId);
      const coldSnap3 = await jBase.snapshot(runId, { checkpoint: true });
      const writer = Object.values(before!.checkpoint!.intentStates).filter(state =>
        state.nested?.parentCallKey === term3.settlements[0]!.callKey && state.nested.index === 0);
      expect(writer).toMatchObject([{
        toolName: "nest_rec_a", effectOutcome: "committed", writerLiveness: "terminated_verified",
        settledSnapshot: { status: "ok", writeReceipt: { target: "res:nreca", committed: true } },
      }]);
      expect(coldSnap3!.checkpoint!.intentStates[writer[0]!.callKey]).toEqual(writer[0]);

      if (recMode === "b_dispatch_eio") {
        expect(injectedBIntentEio).toBe(true);
        expect(bExecRuns).toBe(0);
        expect(term3.status).toBe("failed");
        expect(term3.unconfirmedEffects).toHaveLength(0);
        expect(coldSnap3!.terminal!.unconfirmedEffects).toHaveLength(0);
        expect(term3.settlements).toHaveLength(1);
        expect(term3.settlements[0]).toMatchObject({ toolName: "run_tool_batch", status: "error" });
        const parsed = JSON.parse(
          (term3.settlements[0]!.content[0] as { readonly text: string }).text,
        ) as {
          readonly results: readonly { readonly name: string; readonly status: string; readonly output: string }[];
          readonly batchResults?: unknown;
        };
        expect("batchResults" in parsed).toBe(false);
        expect(parsed.results[0]).toEqual({
          name: "nest_rec_a",
          status: "ok",
          output: "a-reconciled-ok",
        });
        expect(parsed.results[1]).toMatchObject({
          name: "nest_rec_b",
          status: "error",
        });
        expect(await jBase.listUnverifiedWritersInDomain("dom-nreca")).toHaveLength(0);
      } else {
        expect(bExecRuns).toBe(1);
        expect(term3.status).toBe("completed");
        expect(term3.finalOutputText).toBe("done-after-rec");
        expect(term3.unconfirmedEffects).toHaveLength(0);
        const parsed = JSON.parse(
          (term3.settlements[0]!.content[0] as { readonly text: string }).text,
        ) as {
          readonly results: readonly { readonly name: string; readonly status: string; readonly output: string }[];
          readonly batchResults?: unknown;
        };
        expect("batchResults" in parsed).toBe(false);
        expect(parsed.results).toEqual([
          { name: "nest_rec_a", status: "ok", output: "a-reconciled-ok" },
          { name: "nest_rec_b", status: "ok", output: "b-live-ok" },
        ]);
      }
    }

    // 89B-3: Prior nested item A (`:nested:0`, without `reconcile()`) completes in Step 1 before B (`:nested:1`)
    //        parks on approval -> cold resume approves B (both editedArgs `resolveResources` EIO AND healthy):
    //        A MUST already be recognized in `settledCallKeys` (0 re-reconcile, 0 spurious top-level `:nested:0`
    //        `uncertain` settlement, 0 `unconfirmedEffects`)!
    for (const priorMode of ["edited_resolve_eio", "healthy"] as const) {
      const jDir = path.join(tmpDir, `journal-r23-5-prior-nested-${priorMode}`);
      const j = new FileTransactionalJournal({ rootDir: jDir });
      const runId = `run-r23-5-prior-nested-${priorMode}`;
      const priorA: EngineToolSpec = {
        name: "prior_nest_a",
        description: "completed prior nested writer without reconcile()",
        effectClass: "stateful_local",
        conflictDomain: "dom-pna",
        resolveResources: () => ["res:pna"],
        schema: { type: "object", properties: {} },
        async execute() {
          return "a-prior-done";
        },
      };
      const parkedB: EngineToolSpec = {
        name: "parked_nest_b",
        description: "parked nested item",
        effectClass: "stateful_local",
        conflictDomain: "dom-pnb",
        async resolveResources(args) {
          if (args["bad"] === "1") {
            throw Object.assign(new Error("EIO in edited B resolveResources"), { code: "EIO" });
          }
          return ["res:pnb"];
        },
        schema: { type: "object", properties: { bad: { type: "string" } } },
        async execute() {
          return "b-after-park-done";
        },
      };
      let parkBNow = true;
      const gate: PolicyGate = {
        async authorize(ctx) {
          if (ctx.toolName === "parked_nest_b" && parkBNow) {
            return {
              decision: "require_approval",
              policyRev: "p1",
              ticket: {
                requestId: `req-pnb-${priorMode}`,
                policyRev: "p1",
                toolName: "parked_nest_b",
                targetResources: ctx.targetResources,
                effectClass: ctx.effectClass,
                argsDigest: ctx.argsDigest,
                deadlineMs: Date.now() + 60_000,
              },
            };
          }
          return { decision: "allow", policyRev: "p1" };
        },
        reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
      };
      const eng1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "pc-pn",
                name: "run_tool_batch",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "pc-pn",
                argsFragment: JSON.stringify({
                  calls: [
                    { name: "prior_nest_a", args: {} },
                    { name: "parked_nest_b", args: {} },
                  ],
                }),
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "pc-pn",
              } as const;
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
            })(),
        ]).port,
        journal: j,
        autoResumeParked: false,
      });
      await eng1.open(
        runId,
        {
          target: TEST_TARGET,
          input: "go",
          maxOutputTokens: 64,
          tools: [priorA, parkedB],
          governance: { policyGate: gate },
          toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }),
        },
        `in-pn-${priorMode}`,
      );
      for (let i = 0; i < 100; i++) {
        if ((await j.snapshot(runId))?.parked && eng1.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      parkBNow = false;
      const eng2 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "pn-complete" } as const;
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
            })(),
        ]).port,
        journal: j,
        defaultTools: [priorA, parkedB],
        autoResumeParked: false,
      });
      await eng2.submit(runId, `cmd-pnb-${priorMode}`, {
        type: "approval_decision",
        requestId: `req-pnb-${priorMode}`,
        approved: true,
        ...(priorMode === "edited_resolve_eio" ? { editedArgs: { bad: "1" } } : {}),
      });
      const h2 = await eng2.resume(runId, {
        governance: { policyGate: gate },
        toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }),
      });
      const term = await h2.waitForTerminal();
      expect(term.unconfirmedEffects).toHaveLength(0);
      expect(term.settlements).toHaveLength(1);
      expect(term.settlements[0]?.toolName).toBe("run_tool_batch");
      const parsed = JSON.parse(
        (term.settlements[0]!.content[0] as { readonly text: string }).text,
      ) as {
        readonly results: readonly {
          readonly name: string;
          readonly status: string;
          readonly output: string;
          readonly notStartedReason?: string;
        }[];
        readonly batchResults?: unknown;
      };
      expect("batchResults" in parsed).toBe(false);
      if (priorMode === "edited_resolve_eio") {
        expect(term.status).toBe("failed");
        expect(parsed.results).toEqual([
          { name: "prior_nest_a", status: "ok", output: "a-prior-done" },
          {
            name: "parked_nest_b",
            status: "error",
            output: "EIO in edited B resolveResources",
            notStartedReason: "dispatch_failed",
          },
        ]);
      } else {
        expect(term.status).toBe("completed");
        expect(term.finalOutputText).toBe("pn-complete");
        expect(parsed.results).toEqual([
          { name: "prior_nest_a", status: "ok", output: "a-prior-done" },
          { name: "parked_nest_b", status: "ok", output: "b-after-park-done" },
        ]);
      }
    }

    // 89C: Waiter mode (no `claimRun`) real job results racing with 3 concurrent external `append_input`
    //      submits on another engine:
    // Terminal rows must use the rebased canonical sequence. An earlier completion
    // event identifies the same call and content, not a future canonical cursor.
    {
      const jDir = path.join(tmpDir, "journal-r23-5-waiter-rebase");
      const jBase = new FileTransactionalJournal({ rootDir: jDir });
      const runId = "run-r23-5-waiter-rebase";
      let injectedConcurrentInputs = false;
      const engPeer = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: jBase,
        autoResumeParked: false,
      });
      const jWaiter = new Proxy(jBase, {
        get(target, prop, receiver) {
          if (prop === "claimRun") return undefined;
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              if (
                rId === runId &&
                !injectedConcurrentInputs &&
                entries.some((e) => e.kind === "canonical" && e.item.kind === "tool_settlement") &&
                !entries.some((e) => e.kind === "fact" && e.event.type === "run_terminal")
              ) {
                injectedConcurrentInputs = true;
                for (let k = 1; k <= 3; k++) {
                  const ack = await engPeer.submit(runId, `cmd-ext-in-${k}`, {
                    type: "append_input",
                    parts: [{ type: "text", text: `ext-${k}` }],
                  });
                  expect(ack.status).toBe("accepted_in_run");
                }
              }
              return target.append(rId, expVer, ep, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const wTool1: EngineToolSpec = {
        name: "rebase_job_1",
        description: "j1",
        effectClass: "stateful_local",
        conflictDomain: "dom-rj1",
        resolveResources: () => ["res:rj1"],
        executionMode: "background_job",
        schema: { type: "object", properties: {} },
        async execute(_args, ctx) {
          return {
            kind: "accepted",
            jobId: "rj-1",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:rj1"],
            deadlineMs: Date.now() + 60_000,
          };
        },
      };
      const wTool2: EngineToolSpec = {
        name: "rebase_job_2",
        description: "j2",
        effectClass: "stateful_local",
        conflictDomain: "dom-rj2",
        resolveResources: () => ["res:rj2"],
        executionMode: "background_job",
        schema: { type: "object", properties: {} },
        async execute(_args, ctx) {
          return {
            kind: "accepted",
            jobId: "rj-2",
            ownerEpoch: ctx.writerEpoch,
            targetResources: ["res:rj2"],
            deadlineMs: Date.now() + 60_000,
          };
        },
      };
      const eng = createAgentEngine({
        modelPort: makeScriptedModelPort([
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "pc-rj1",
                name: "rebase_job_1",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "pc-rj1",
                argsFragment: "{}",
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "pc-rj1",
              } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 5,
                sourceIndex: 1,
                providerCallId: "pc-rj2",
                name: "rebase_job_2",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 6,
                sourceIndex: 1,
                providerCallId: "pc-rj2",
                argsFragment: "{}",
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 7,
                sourceIndex: 1,
                providerCallId: "pc-rj2",
              } as const;
              yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" } as const;
            })(),
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "step2" } as const;
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
            })(),
          () =>
            (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "rebase-done" } as const;
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
            })(),
        ]).port,
        journal: jWaiter,
        autoResumeParked: false,
      });
      const h = await eng.open(
        runId,
        {
          target: TEST_TARGET,
          input: "start",
          maxOutputTokens: 64,
          tools: [wTool1, wTool2],
        },
        "in-rebase",
      );
      await finishParkedJobs(eng, jBase, runId, ["rj-1", "rj-2"], { tools: [wTool1, wTool2] });
      const term = await h.waitForTerminal();
      expect(injectedConcurrentInputs).toBe(true);
      expect(term.status).toBe("completed");

      await jBase.compactRun(runId);
      const coldSnap = await jBase.snapshot(runId);
      const canonicalSetts = coldSnap!.items.filter((i) => i.kind === "tool_settlement");
      const completed = coldSnap!.facts.filter(f => f.type === "tool_settled");
      const canonicalSeqs = canonicalSetts.map(s => s.seq);
      expect(canonicalSeqs).toHaveLength(2);
      expect(canonicalSeqs[0]).toBeLessThan(canonicalSeqs[1]!);
      expect(completed).toHaveLength(2);
      expect(completed[0]!.seq).toBeLessThan(completed[1]!.seq);
      expect(completed.map(f => f.settlement.callKey)).toEqual(canonicalSetts.map(s => s.callKey));
      for (const { settlement, seq } of completed) {
        const canonical = canonicalSetts.find(s => s.callKey === settlement.callKey)!;
        expect(settlement.seq).toBe(seq);
        expect({ ...settlement, seq: canonical.seq }).toEqual(canonical);
      }
      const replay = await new FileTransactionalJournal({ rootDir: jDir }).snapshot(runId);
      expect(replay!.facts.filter(f => f.type === "tool_settled")).toEqual(completed);
      expect(term.settlements.map((s) => s.seq)).toEqual(canonicalSeqs);
      expect(coldSnap!.terminal!.settlements.map((s) => s.seq)).toEqual(canonicalSeqs);
    }
  }, 60_000);

  // ─── 91. R24 #5 (P1): Real Child-Process SIGKILL Recovery of Settled Uncertain Liabilities & Orphan Batch Wrappers ───

  it("R24 #5 P1: preserves unconfirmed liabilities, model (tool_call, tool_result) pairs, writeReceipts, and single-wrapper settlements across all 4 SIGKILL cutpoints (with & without compactRun) and parked-prefix history", async () => {
    const distEngineUrl = pathToFileURL(path.resolve(__dirname, "../../dist/durable.js")).href;
    const distStrategiesUrl = pathToFileURL(path.resolve(__dirname, "../../dist/strategies.js")).href;
    const workerScript = path.join(tmpDir, "r24-5-sigkill-worker.mjs");

    await fs.writeFile(
      workerScript,
      [
        'import * as fs from "node:fs/promises";',
        `import { createAgentEngine, DefaultPolicyGate, FileTransactionalJournal } from ${JSON.stringify(distEngineUrl)};`,
        `import { createCodeModeOrchestrationStrategy } from ${JSON.stringify(distStrategiesUrl)};`,
        "const cfg = JSON.parse(process.argv[2]);",
        "class SignalJournal extends FileTransactionalJournal {",
        "  async append(runId, expectedVersion, writerEpoch, entries) {",
        // The uncertain writer and completion fact now commit together. Stop on both sides of that commit.
        '    const writer = entries.find((e) => e.kind === "writer_state_update" && e.effectOutcome === "uncertain");',
        '    if (writer && cfg.cutpoint === "pos1_writer_uncertain") {',
        '      await fs.writeFile(cfg.readyFlag, "READY", "utf8");',
        '      await new Promise((r) => setTimeout(r, 60_000));',
        "    }",
        "    const res = await super.append(runId, expectedVersion, writerEpoch, entries);",
        "    let hit = false;",
        '    if (cfg.cutpoint === "pos1_writer_recorded") {',
        '      hit = writer && entries.some((e) => e.kind === "fact" && e.event.type === "tool_settled" && e.event.settlement.callKey === writer.callKey);',
        '    } else if (cfg.cutpoint === "pos2_nested_leaf_settled") {',
        '      hit = entries.some((e) => e.kind === "fact" && e.event.type === "tool_settled" && e.event.settlement.callKey.includes(":nested:0")) && !entries.some((e) => e.kind === "canonical" && e.item.kind === "tool_settlement");',
        '    } else if (cfg.cutpoint === "pos3_wrapper_committed" || cfg.cutpoint === "pos4_top_committed") {',
        '      hit = entries.some((e) => e.kind === "canonical" && e.item.kind === "tool_settlement");',
        "    }",
        "    if (hit) {",
        '      await fs.writeFile(cfg.readyFlag, "READY", "utf8");',
        "      await new Promise((r) => setTimeout(r, 60_000));",
        "    }",
        "    return res;",
        "  }",
        "}",
        "const journal = new SignalJournal({ rootDir: cfg.jDir });",
        'const gate = new DefaultPolicyGate({ allowedTools: ["synth_mut", "run_tool_batch"] });',
        "const synthMut = {",
        '  name: "synth_mut",',
        '  schema: { type: "object", properties: { tag: { type: "string" } } },',
        '  effectClass: "external",',
        '  conflictDomain: "dom-r24-5",',
        '  resolveResources: () => ["res:r24-5"],',
        "  async execute(args) {",
        '    await fs.appendFile(cfg.effectFile, `${args.tag ?? "ONCE"}\\n`, "utf8");',
        '    if (cfg.outcomeMode === "ok_receipt") {',
        '      return { kind: "completed", content: "wrote-ok", isError: false, writeReceipt: { receiptId: "rcpt-r24-5", committed: true } };',
        "    }",
        "    let keepAlive;",
        "    const bg = new Promise((r) => { keepAlive = r; });",
        "    void keepAlive;",
        "    const err = new Error(\"lost transport confirmation after append\");",
        "    Object.defineProperty(err, \"onExecOutcome\", { value: bg });",
        "    Object.defineProperty(err, \"isStillRunning\", { value: () => true });",
        '    if (cfg.useTimeoutAbort === true) {',
        "      await new Promise((r) => setTimeout(r, 500));",
        "    }",
        "    throw err;",
        "  },",
        "  ...(cfg.outcomeMode === \"ok_receipt\"",
        "    ? {}",
        "    : { async reconcile() { return { state: \"unknown\", writerStopped: false }; } }),",
        "};",
        "const modelPort = {",
        "  canContinue: () => true,",
        "  stream() {",
        "    return (async function* () {",
        '      yield { type: "turn_start", frameSeq: 1 };',
        "      if (cfg.nested) {",
        '        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "b_r24", name: "run_tool_batch" };',
        '        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "b_r24", argsFragment: JSON.stringify({ calls: [{ name: "synth_mut", args: { tag: "ONCE" } }] }) };',
        '        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "b_r24" };',
        "      } else {",
        '        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "t_r24", name: "synth_mut" };',
        '        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "t_r24", argsFragment: JSON.stringify({ tag: "ONCE" }) };',
        '        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "t_r24" };',
        "      }",
        '      yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };',
        "    })();",
        "  },",
        "};",
        "const engine = createAgentEngine({",
        "  modelPort,",
        "  journal,",
        "  defaultTools: [synthMut],",
        "  defaultGovernance: { policyGate: gate },",
        "  autoResumeParked: false,",
        "});",
        "await engine.open(cfg.runId, {",
        '  target: { provider: "mock", endpoint: "https://mock.local", authDomain: "default", protocol: "openai-responses", model: "mock-1" },',
        '  input: "user-prompt-r24",',
        "  tools: [{ ...synthMut, ...(cfg.outcomeMode === \"uncertain\" ? { timeoutMs: 25 } : {}) }],",
        "  governance: { policyGate: gate },",
        "  ...(cfg.nested ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) } : {}),",
        '}, "in-r24-5");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8",
    );

    const cases: ReadonlyArray<{
      readonly id: string;
      readonly cutpoint:
        | "pos1_writer_uncertain"
        | "pos1_writer_recorded"
        | "pos2_nested_leaf_settled"
        | "pos3_wrapper_committed"
        | "pos4_top_committed";
      readonly nested: boolean;
      readonly outcomeMode: "uncertain" | "ok_receipt";
      readonly compactBeforeResume: boolean;
      readonly expectModelStep2: boolean;
    }> = [
      {
        id: "pos1-top-uncertain",
        cutpoint: "pos1_writer_uncertain",
        nested: false,
        outcomeMode: "uncertain",
        compactBeforeResume: false,
        expectModelStep2: true,
      },
      {
        id: "pos1-nested-uncertain",
        cutpoint: "pos1_writer_uncertain",
        nested: true,
        outcomeMode: "uncertain",
        compactBeforeResume: false,
        expectModelStep2: true,
      },
      {
        id: "pos1-top-recorded",
        cutpoint: "pos1_writer_recorded",
        nested: false,
        outcomeMode: "uncertain",
        compactBeforeResume: false,
        expectModelStep2: true,
      },
      {
        id: "pos2-nested-uncertain-raw",
        cutpoint: "pos2_nested_leaf_settled",
        nested: true,
        outcomeMode: "uncertain",
        compactBeforeResume: false,
        expectModelStep2: true,
      },
      {
        id: "pos2-nested-uncertain-compacted",
        cutpoint: "pos2_nested_leaf_settled",
        nested: true,
        outcomeMode: "uncertain",
        compactBeforeResume: true,
        expectModelStep2: true,
      },
      {
        id: "pos2-nested-ok-receipt-raw",
        cutpoint: "pos2_nested_leaf_settled",
        nested: true,
        outcomeMode: "ok_receipt",
        compactBeforeResume: false,
        expectModelStep2: true,
      },
      {
        id: "pos2-nested-ok-receipt-compacted",
        cutpoint: "pos2_nested_leaf_settled",
        nested: true,
        outcomeMode: "ok_receipt",
        compactBeforeResume: true,
        expectModelStep2: true,
      },
      {
        id: "pos3-wrapper-uncertain-raw",
        cutpoint: "pos3_wrapper_committed",
        nested: true,
        outcomeMode: "uncertain",
        compactBeforeResume: false,
        expectModelStep2: true,
      },
      {
        id: "pos3-wrapper-uncertain-compacted",
        cutpoint: "pos3_wrapper_committed",
        nested: true,
        outcomeMode: "uncertain",
        compactBeforeResume: true,
        expectModelStep2: true,
      },
      {
        id: "pos4-top-uncertain-raw",
        cutpoint: "pos4_top_committed",
        nested: false,
        outcomeMode: "uncertain",
        compactBeforeResume: false,
        expectModelStep2: true,
      },
      {
        id: "pos4-top-uncertain-compacted",
        cutpoint: "pos4_top_committed",
        nested: false,
        outcomeMode: "uncertain",
        compactBeforeResume: true,
        expectModelStep2: true,
      },
    ];

    for (const c of cases) {
      const jDir = path.join(tmpDir, `j-r24-5-${c.id}`);
      const effectFile = path.join(tmpDir, `fx-r24-5-${c.id}.txt`);
      const readyFlag = path.join(tmpDir, `ready-r24-5-${c.id}.flag`);
      const runId = `run-${c.id}`;

      const child = spawn(
        process.execPath,
        [
          workerScript,
          JSON.stringify({
            jDir,
            effectFile,
            readyFlag,
            runId,
            cutpoint: c.cutpoint,
            nested: c.nested,
            outcomeMode: c.outcomeMode,
            useTimeoutAbort: c.outcomeMode === "uncertain",
          }),
        ],
        { stdio: "ignore", windowsHide: true },
      );

      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          if ((await fs.readFile(readyFlag, "utf8")) === "READY") break;
        } catch {
          // poll
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(await fs.readFile(readyFlag, "utf8")).toBe("READY");
      if (child.exitCode === null && child.signalCode === null) {
        const exitP = new Promise<void>((r) => child.once("exit", () => r()));
        child.kill("SIGKILL");
        await exitP;
      }
      expect(await fs.readFile(effectFile, "utf8")).toBe("ONCE\n");

      const coldJournal = new FileTransactionalJournal({ rootDir: jDir });
      if (c.cutpoint === "pos1_writer_uncertain" || c.cutpoint === "pos1_writer_recorded") {
        const before = await coldJournal.snapshot(runId);
        expect(before!.facts.filter(f => f.type === "tool_settled"))
          .toHaveLength(c.cutpoint === "pos1_writer_recorded" ? 1 : 0);
      }
      if (c.compactBeforeResume) {
        await coldJournal.compactRun(runId);
      }

      let resumeExecCount = 0;
      let resumeReconcileCount = 0;
      const seenStep2Messages: Array<Parameters<ModelPort["stream"]>[0]["messages"]> = [];
      const resumeTool: EngineToolSpec = {
        name: "synth_mut",
        schema: { type: "object", properties: { tag: { type: "string" } } },
        effectClass: "external",
        conflictDomain: "dom-r24-5",
        resolveResources: () => ["res:r24-5"],
        async execute() {
          resumeExecCount += 1;
          await fs.appendFile(effectFile, "UNEXPECTED-RERUN\n", "utf8");
          return "unexpected";
        },
        async reconcile() {
          resumeReconcileCount += 1;
          return { state: "unknown", writerStopped: false };
        },
      };
      const resumeGate = new DefaultPolicyGate({ allowedTools: ["synth_mut", "run_tool_batch"] });
      const resumeEngine = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          async *stream(req) {
            seenStep2Messages.push(req.messages);
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: `done-${c.id}` } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        },
        journal: coldJournal,
        defaultTools: [resumeTool],
        defaultGovernance: { policyGate: resumeGate },
        autoResumeParked: false,
      });

      const handle = await resumeEngine.resume(runId, {
        tools: [resumeTool],
        governance: { policyGate: resumeGate },
        ...(c.nested
          ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: resumeGate }) }
          : {}),
      });
      const term = await handle.waitForTerminal();

      // Effect file MUST only ever have been written once!
      expect(await fs.readFile(effectFile, "utf8")).toBe("ONCE\n");
      expect(resumeExecCount).toBe(0);
      if (c.cutpoint === "pos1_writer_uncertain") {
        expect(resumeReconcileCount).toBe(1);
      } else {
        expect(resumeReconcileCount).toBe(0);
      }

      if (c.expectModelStep2) {
        expect(seenStep2Messages).toHaveLength(1);
        const msgs = seenStep2Messages[0]!;
        const hasCall = msgs.some(
          (m) =>
            m.role === "assistant" &&
            m.blocks.some(
              (b) =>
                b.type === "tool_call" &&
                b.name === (c.nested ? "run_tool_batch" : "synth_mut"),
            ),
        );
        const hasResult = msgs.some((m) =>
          m.blocks.some((b) => b.type === "tool_result"),
        );
        expect(hasCall).toBe(true);
        expect(hasResult).toBe(true);
      }

      const activeWriters = await coldJournal.listUnverifiedWritersInDomain("dom-r24-5");
      const coldSnap = await coldJournal.snapshot(runId);
      const expectedToolName = c.nested ? "run_tool_batch" : "synth_mut";

      expect(term.settlements).toHaveLength(1);
      expect(term.settlements[0]?.toolName).toBe(expectedToolName);
      expect(
        coldSnap!.items.filter((i) => i.kind === "tool_settlement"),
      ).toHaveLength(1);

      if (c.outcomeMode === "ok_receipt") {
        expect(term.status).toBe("completed");
        expect(term.settlements[0]?.status).toBe("ok");
        expect(term.unconfirmedEffects).toHaveLength(0);
        expect(activeWriters).toHaveLength(0);
        const parsed = JSON.parse(
          (term.settlements[0]!.content[0] as { readonly text: string }).text,
        ) as {
          readonly results: readonly { readonly name: string; readonly status: string; readonly output: string }[];
        };
        expect(parsed.results).toEqual([{ name: "synth_mut", status: "ok", output: "wrote-ok" }]);
        const leafFact = coldSnap!.facts.find(
          (f): f is Extract<FactEvent, { readonly type: "tool_settled" }> =>
            f.type === "tool_settled" && f.settlement.callKey.includes(":nested:0"),
        );
        expect(leafFact?.settlement.writeReceipt).toEqual({
          receiptId: "rcpt-r24-5",
          committed: true,
        });
      } else {
        expect(term.status).toBe("uncertain");
        expect(term.settlements[0]?.status).toBe("uncertain");
        expect(term.unconfirmedEffects).toHaveLength(1);
        expect(term.unconfirmedEffects[0]?.toolName).toBe("synth_mut");
        expect(coldSnap!.terminal?.status).toBe("uncertain");
        expect(coldSnap!.terminal?.unconfirmedEffects).toHaveLength(1);
        expect(activeWriters).toHaveLength(1);
        if (c.nested) {
          const settledFacts = coldSnap!.facts.filter((f) => f.type === "tool_settled");
          expect(settledFacts).toHaveLength(2);
        }
      }
    }

    // 91B: Only a disjoint read can reach approval after the uncertain leaf.
    // Keep the original write as the control and resume the read after compaction.
    for (const effectClass of ["stateful_local", "pure_read"] as const) {
      const read = effectClass === "pure_read";
      const runId = "run-parked-prefix-unc";
      const jDir = path.join(tmpDir, `j-r24-5-parked-prefix-unc-${effectClass}`);
      const fxFile = path.join(tmpDir, `fx-r24-5-parked-prefix-${effectClass}.txt`);
      const journal = new FileTransactionalJournal({ rootDir: jDir });
      const locks = new ResourceLockCoordinator();
      let approvals = 0;
      let secondStarts = 0;
      const gate: PolicyGate = {
        async authorize(ctx) {
          if (ctx.toolName === "leaf_appr") {
            approvals++;
            return {
              decision: "require_approval",
              policyRev: "p1",
              ticket: {
                requestId: "req-parked-unc-1",
                policyRev: "p1",
                toolName: "leaf_appr",
                targetResources: ctx.targetResources,
                effectClass: ctx.effectClass,
                argsDigest: ctx.argsDigest,
                deadlineMs: Date.now() + 60_000,
              },
            };
          }
          return { decision: "allow", policyRev: "p1" };
        },
        async reauthorizeOnAcquire() {
          return { decision: "allow", policyRev: "p1" };
        },
      };
      // Keep the real writer live across compaction and recovery, independent
      // of how long file transactions take on this machine.
      let finishWriter!: () => void;
      const writerHeld = new Promise<void>(resolve => { finishWriter = resolve; });
      onTestFinished(() => finishWriter());
      const leafUnc: EngineToolSpec = {
        name: "leaf_unc",
        schema: { type: "object", properties: {} },
        effectClass: "external",
        conflictDomain: "dom-parked-unc",
        resolveResources: () => ["res:parked-unc"],
        timeoutMs: 25,
        async execute() {
          await fs.appendFile(fxFile, "ONCE-PARKED\n", "utf8");
          await writerHeld;
          return "completed after timeout";
        },
      };
      const leafAppr: EngineToolSpec = {
        name: "leaf_appr",
        schema: { type: "object", properties: {} },
        effectClass,
        conflictDomain: "dom-parked-appr",
        resolveResources: () => ["res:parked-appr"],
        async execute() {
          secondStarts++;
          return "appr-ran";
        },
      };
      const firstModel = makeScriptedModelPort([
        async function* () {
          const id = { sourceIndex: 0, providerCallId: "bp_unc" };
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "tool_call_start", frameSeq: 2, ...id, name: "run_tool_batch" } as const;
          yield {
            type: "tool_call_delta",
            frameSeq: 3,
            ...id,
            argsFragment: JSON.stringify({
              calls: [
                { name: "leaf_unc", args: {} },
                { name: "leaf_appr", args: {} },
              ],
            }),
          } as const;
          yield { type: "tool_call_end", frameSeq: 4, ...id } as const;
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
        },
      ]);
      const eng1 = createAgentEngine({
        modelPort: firstModel.port,
        journal,
        lockCoordinator: locks,
        defaultTools: [leafUnc, leafAppr],
        defaultGovernance: { policyGate: gate },
        autoResumeParked: false,
      });
      let handle = await eng1.open(
        runId,
        {
          target: TEST_TARGET,
          input: "parked-prefix",
          tools: [leafUnc, leafAppr],
          governance: { policyGate: gate },
          toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }),
        },
        "in-ppu",
      );
      await vi.waitFor(async () => {
        const state = await journal.snapshot(runId);
        expect(state?.parked || state?.closed).toBe(true);
        expect(eng1.getActiveDriverCount!()).toBe(0);
      }, { timeout: 5_000 });
      expect(approvals).toBe(read ? 1 : 0);
      expect((await journal.snapshot(runId))?.parked).toBe(read);
      expect(locks.activeHoldCount).toBe(1);
      await journal.compactRun(runId);
      const coldJ = new FileTransactionalJournal({ rootDir: jDir });
      const resumedModel = makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "after-parked-unc" } as const;
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
        },
      ]);
      if (read) {
        expect(firstModel.requests).toHaveLength(1);
        expect(await coldJ.getParkedState(runId)).toMatchObject({
          pendingApprovals: [{
            toolName: "leaf_appr", effectClass, targetResources: ["res:parked-appr"],
            ticket: { requestId: "req-parked-unc-1" },
            nestedBatchContinuation: { priorResults: [{ name: "leaf_unc", status: "uncertain" }] },
          }],
          unconfirmedEffects: [{ toolName: "leaf_unc" }],
        });
        const allowGate = new DefaultPolicyGate({
          allowedTools: ["leaf_unc", "leaf_appr", "run_tool_batch"],
        });
        const eng2 = createAgentEngine({
          modelPort: resumedModel.port,
          journal: coldJ,
          lockCoordinator: locks,
          defaultTools: [leafUnc, leafAppr],
          defaultGovernance: { policyGate: allowGate },
          autoResumeParked: false,
        });
        await eng2.submit(runId, "cmd-deny-ppu", {
          type: "approval_decision",
          requestId: "req-parked-unc-1",
          approved: false,
          reason: "do not proceed after uncertain",
        });
        handle = await eng2.resume(runId, {
          tools: [leafUnc, leafAppr],
          governance: { policyGate: allowGate },
          toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: allowGate }),
        });
      }
      const term2 = await handle.waitForTerminal();
      expect(secondStarts).toBe(0);
      expect(await fs.readFile(fxFile, "utf8")).toBe("ONCE-PARKED\n");
      expect(term2.status).toBe("uncertain");
      expect(term2.settlements).toHaveLength(1);
      const wrapper = term2.settlements[0]!;
      expect(wrapper).toMatchObject({ toolName: "run_tool_batch", status: "uncertain", isError: true });
      const second = read ? { status: "denied", notStartedReason: "approval_denied" }
        : { status: "cancelled", notStartedReason: "predecessor_uncertain" };
      expect(JSON.parse((wrapper.content[0] as { text: string }).text)).toMatchObject({
        results: [{ name: "leaf_unc", status: "uncertain" }, { name: "leaf_appr", ...second }],
      });
      expect(term2.unconfirmedEffects).toHaveLength(1);
      expect(term2.unconfirmedEffects[0]?.toolName).toBe("leaf_unc");
      const callKey = term2.unconfirmedEffects[0]!.callKey;
      const snapshot = (await coldJ.snapshot(runId))!;
      const settled = snapshot.facts.flatMap(f => f.type === "tool_settled" ? [f.settlement] : []);
      expect(settled).toHaveLength(3);
      expect(settled.filter(s => s.nested)).toMatchObject([
        { toolName: "leaf_unc", callKey, nested: { parentCallKey: wrapper.callKey, index: 0 }, status: "uncertain" },
        { toolName: "leaf_appr", nested: { parentCallKey: wrapper.callKey, index: 1 }, ...second },
      ]);
      expect(snapshot.items.filter(item => item.kind === "tool_settlement")).toEqual([wrapper]);
      if (read) {
        expect((await coldJ.getCommandReceipt(runId, "cmd-deny-ppu"))?.receipt.status).toBe("consumed");
        expect(resumedModel.requests).toHaveLength(1);
      }
      const request = read ? resumedModel.requests[0]! : firstModel.requests[1]!;
      const blocks = request.messages.flatMap(m => m.blocks);
      const calls = blocks.filter(b => b.type === "tool_call");
      expect(calls).toMatchObject([{ name: "run_tool_batch", callKey: wrapper.callKey }]);
      expect(blocks.filter(b => b.type === "tool_result")).toMatchObject([{
        toolName: "run_tool_batch", toolCallId: calls[0]!.providerCallId, content: wrapper.content, isError: true,
      }]);
      expect(await coldJ.listUnverifiedWritersInDomain("dom-parked-unc")).toMatchObject([
        { callKey, targetResources: ["res:parked-unc"] },
      ]);
      const contender = { keys: ["res:parked-unc"], mode: "write" } as const;
      const early = locks.tryLocal(contender);
      early?.release();
      expect(early).toBeUndefined();
      finishWriter();
      await vi.waitFor(async () => {
        expect(await coldJ.listUnverifiedWritersInDomain("dom-parked-unc")).toHaveLength(0);
        expect(locks.activeHoldCount).toBe(0);
      }, { timeout: 5_000 });
      const afterStop = locks.tryLocal(contender);
      afterStop?.release();
      expect(afterStop).toBeDefined();
      expect((await coldJ.snapshot(runId))?.terminal).toEqual(term2);
      expect(await fs.readFile(fxFile, "utf8")).toBe("ONCE-PARKED\n");
    }
  }, 60_000);

  // ─── 92. R26 Comprehensive Root-Cause & Real Child-Process SIGKILL Recovery Suite ───

  it("R26: closes pre-dispatch/mid-batch SIGKILL windows (incl. double SIGKILL, external pre-settle, pure-text & invalid JSON), persists terminateAfterCall, enforces frozen stepToolSnapshots, unifies step/usage across orphan re-park, emits parked leaf facts, and isolates ordinary 'run_tool_batch' tools", async () => {
    const distEngineUrl = pathToFileURL(path.resolve(__dirname, "../../dist/durable.js")).href;
    const distStrategiesUrl = pathToFileURL(path.resolve(__dirname, "../../dist/strategies.js")).href;
    const workerScript = path.join(tmpDir, "r26-sigkill-worker.mjs");

    await fs.writeFile(
      workerScript,
      [
        'import * as fs from "node:fs/promises";',
        `import { createAgentEngine, DefaultPolicyGate, FileTransactionalJournal } from ${JSON.stringify(distEngineUrl)};`,
        `import { createCodeModeOrchestrationStrategy } from ${JSON.stringify(distStrategiesUrl)};`,
        "const cfg = JSON.parse(process.argv[2]);",
        "class R26SignalJournal extends FileTransactionalJournal {",
        "  async append(runId, expectedVersion, writerEpoch, entries) {",
        "    const res = await super.append(runId, expectedVersion, writerEpoch, entries);",
        "    let hit = false;",
        '    if (cfg.cutpoint === "after_budget_settled_before_a") {',
        '      hit = entries.some((e) => e.kind === "budget_intent" && e.status === "settled");',
        '    } else if (cfg.cutpoint === "after_in_flight_unlocked") {',
        '      hit = entries.some((e) => e.kind === "in_flight_turn" && e.state !== null && e.state.mutationsUnlocked === true);',
        '    } else if (cfg.cutpoint === "after_a_settled_before_b") {',
        '      hit = entries.some((e) => e.kind === "fact" && e.event.type === "tool_settled" && (e.event.settlement.toolName === "tool_a" || e.event.settlement.callKey.includes(":nested:0"))) && !entries.some((e) => e.kind === "canonical" && e.item.kind === "tool_settlement");',
        '    } else if (cfg.cutpoint === "after_a_writer_update") {',
        '      hit = entries.some((e) => e.kind === "writer_state_update" && (e.effectOutcome === "failed" || e.effectOutcome === "uncertain"));',
        '    } else if (cfg.cutpoint === "after_turn_committed_before_terminal") {',
        '      hit = entries.some((e) => e.kind === "canonical" && e.item.kind === "tool_settlement");',
        '    } else if (cfg.cutpoint === "during_ordinary_batch_name") {',
        '      hit = entries.some((e) => e.kind === "dispatch_intent" && e.toolName === "run_tool_batch");',
        "    }",
        "    if (hit) {",
        '      await fs.writeFile(cfg.readyFlag, "READY", "utf8");',
        "      await new Promise((r) => setTimeout(r, 60_000));",
        "    }",
        "    return res;",
        "  }",
        "}",
        "const journal = new R26SignalJournal({ rootDir: cfg.jDir });",
        "const makeReconcilableWriter = (name, tag, opts = {}) => ({",
        "  name,",
        '  version: opts.version ?? "1",',
        '  schema: { type: "object", properties: { v: { type: "string" } } },',
        '  effectClass: "stateful_local",',
        '  conflictDomain: "dom-r26-shared",',
        '  resolveResources: () => ["res:r26-shared"],',
        "  async execute() {",
        "    if (opts.businessErr) {",
        "      return { kind: \"completed\", content: opts.businessErr, isError: true };",
        "    }",
        "    if (opts.throwErr) {",
        "      throw new Error(opts.throwErr);",
        "    }",
        "    await fs.appendFile(cfg.effectFile, `${tag}\\n`, \"utf8\");",
        "    if (opts.hangDuringExec) {",
        '      await fs.writeFile(cfg.readyFlag, "READY", "utf8");',
        "      await new Promise((r) => setTimeout(r, 60_000));",
        "    }",
        "    return { kind: \"completed\", content: `${tag}-ok`, isError: false, writeReceipt: { target: `res:${name}`, committed: true } };",
        "  },",
        "  async reconcile() {",
        '    const txt = await fs.readFile(cfg.effectFile, "utf8").catch(() => "");',
        "    if (txt.split(/\\r?\\n/).includes(tag)) {",
        "      return { state: \"committed\", writerStopped: true, outcome: { kind: \"completed\", content: `${tag}-reconciled`, isError: false, writeReceipt: { target: `res:${name}`, committed: true } } };",
        "    }",
        '    return { state: "not_started", writerStopped: true };',
        "  },",
        "});",
        "const toolA = makeReconcilableWriter(\"tool_a\", \"A\", { businessErr: cfg.aBusinessErr, throwErr: cfg.aThrowErr, hangDuringExec: cfg.hangDuringA });",
        "const toolB = makeReconcilableWriter(\"tool_b\", \"B\", { hangDuringExec: cfg.hangDuringB });",
        "const ordinarySameName = {",
        '  name: "run_tool_batch",',
        '  schema: { type: "object", properties: {} },',
        '  effectClass: "stateful_local",',
        '  conflictDomain: "dom-ordinary-rtb",',
        '  resolveResources: () => ["res:ordinary-rtb"],',
        "  async execute() {",
        '    await fs.appendFile(cfg.effectFile, "ORDINARY_RTB\\n", "utf8");',
        '    await fs.writeFile(cfg.readyFlag, "READY", "utf8");',
        "    await new Promise((r) => setTimeout(r, 60_000));",
        '    return "unreachable";',
        "  },",
        "  async reconcile() {",
        '    return { state: "unknown", writerStopped: false };',
        "  },",
        "};",
        "const tools = cfg.mode === \"ordinary_rtb\" ? [ordinarySameName] : [toolA, toolB];",
        "const gate = cfg.terminateOnA",
        "  ? {",
        "      async authorize(ctx) {",
        '        if (ctx.toolName === "tool_a") {',
        '          return { decision: "allow", policyRev: "p1", terminateAfterCall: true };',
        "        }",
        '        return { decision: "allow", policyRev: "p1" };',
        "      },",
        "      async reauthorizeOnAcquire(ctx) {",
        '        if (ctx.toolName === "tool_a") {',
        '          return { decision: "allow", policyRev: "p1", terminateAfterCall: true };',
        "        }",
        '        return { decision: "allow", policyRev: "p1" };',
        "      },",
        "    }",
        '  : new DefaultPolicyGate({ allowedTools: [...tools.map((t) => t.name), "run_tool_batch"] });',
        "const usage17 = { uncachedInputTokens: 17, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalInputTokens: 17, authoritative: true };",
        "const modelPort = {",
        "  canContinue: () => true,",
        "  countInputTokensUpperBound: () => 17,",
        "  stream() {",
        "    return (async function* () {",
        '      yield { type: "turn_start", frameSeq: 1 };',
        '      if (cfg.mode === "ordinary_rtb") {',
        '        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ord_1", name: "run_tool_batch" };',
        '        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ord_1", argsFragment: "{}" };',
        '        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ord_1" };',
        '        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", usage: usage17 };',
        '      } else if (cfg.mode === "pure_text") {',
        '        yield { type: "text_delta", frameSeq: 2, text: "pure-text-survived-sigkill" };',
        '        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", usage: usage17 };',
        "      } else if (cfg.nested) {",
        '        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "nb_1", name: "run_tool_batch" };',
        '        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "nb_1", argsFragment: JSON.stringify({ calls: [{ name: "tool_a", args: {} }, { name: "tool_b", args: {} }] }) };',
        '        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "nb_1" };',
        '        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", usage: usage17 };',
        "      } else {",
        '        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "ta_1", name: "tool_a" };',
        '        yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "ta_1", argsFragment: cfg.rawArgsA ?? "{}" };',
        '        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "ta_1" };',
        "        if (!cfg.singleCallOnly) {",
        '          yield { type: "tool_call_start", frameSeq: 5, sourceIndex: 1, providerCallId: "tb_1", name: "tool_b" };',
        '          yield { type: "tool_call_delta", frameSeq: 6, sourceIndex: 1, providerCallId: "tb_1", argsFragment: "{}" };',
        '          yield { type: "tool_call_end", frameSeq: 7, sourceIndex: 1, providerCallId: "tb_1" };',
        "        }",
        '        yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use", usage: usage17 };',
        "      }",
        "    })();",
        "  },",
        "};",
        "const engine = createAgentEngine({",
        "  modelPort,",
        "  journal,",
        "  defaultTools: tools,",
        "  defaultGovernance: { policyGate: gate },",
        "  autoResumeParked: false,",
        "});",
        "if (cfg.resumeExisting) {",
        "  await engine.resume(cfg.runId, {",
        "    tools,",
        "    governance: { policyGate: gate },",
        "    ...(cfg.nested ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) } : {}),",
        "  });",
        "} else {",
        "  await engine.open(cfg.runId, {",
        '    target: { provider: "mock", endpoint: "https://mock.local", authDomain: "default", protocol: "openai-responses", model: "mock-1" },',
        '    input: "r26-input",',
        "    maxOutputTokens: 0,",
        "    tools,",
        "    governance: { policyGate: gate },",
        "    ...(cfg.nested ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate }) } : {}),",
        '  }, "in-r26");',
        "}",
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8",
    );

    const runAndKillWorker = async (workerCfg: Record<string, unknown>, readyFlag: string) => {
      const child = spawn(process.execPath, [workerScript, JSON.stringify(workerCfg)], {
        stdio: "ignore",
        windowsHide: true,
      });
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          if ((await fs.readFile(readyFlag, "utf8")) === "READY") break;
        } catch {
          // poll
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(await fs.readFile(readyFlag, "utf8")).toBe("READY");
      if (child.exitCode === null && child.signalCode === null) {
        const exitP = new Promise<void>((r) => child.once("exit", () => r()));
        child.kill("SIGKILL");
        await exitP;
      }
    };

    const makeHostTools = (effectFile: string) => {
      const makeWriter = (name: string, tag: string): EngineToolSpec => ({
        name,
        version: "1",
        schema: { type: "object", properties: { v: { type: "string" } } },
        effectClass: "stateful_local",
        conflictDomain: "dom-r26-shared",
        resolveResources: () => ["res:r26-shared"],
        async execute() {
          await fs.appendFile(effectFile, `${tag}\n`, "utf8");
          return {
            kind: "completed" as const,
            content: `${tag}-host-ok`,
            isError: false,
            writeReceipt: { target: `res:${name}`, committed: true },
          };
        },
        async reconcile() {
          const txt = await fs.readFile(effectFile, "utf8").catch(() => "");
          if (txt.split(/\r?\n/).includes(tag)) {
            return {
              state: "committed" as const,
              writerStopped: true,
              outcome: {
                kind: "completed" as const,
                content: `${tag}-reconciled`,
                isError: false,
                writeReceipt: { target: `res:${name}`, committed: true },
              },
            };
          }
          return { state: "not_started" as const, writerStopped: true };
        },
      });
      return [makeWriter("tool_a", "A"), makeWriter("tool_b", "B")] as const;
    };

    // ── 92A-1: Window A — SIGKILL immediately after budget_intent(settled) BEFORE dispatch_intent(A) (raw & compacted) ──
    for (const compactBeforeResume of [false, true]) {
      const tag = compactBeforeResume ? "compacted" : "raw";
      const jDir = path.join(tmpDir, `j-r26-92a1-${tag}`);
      const fxFile = path.join(tmpDir, `fx-r26-92a1-${tag}.txt`);
      const readyFlag = path.join(tmpDir, `ready-r26-92a1-${tag}.flag`);
      const runId = `run-r26-92a1-${tag}`;

      await runAndKillWorker(
        {
          jDir,
          effectFile: fxFile,
          readyFlag,
          runId,
          cutpoint: "after_budget_settled_before_a",
        },
        readyFlag,
      );
      await expect(fs.access(fxFile)).rejects.toThrow();

      const coldJ = new FileTransactionalJournal({ rootDir: jDir });
      if (compactBeforeResume) {
        await coldJ.compactRun(runId);
      }
      const tools = makeHostTools(fxFile);
      const { port, requests } = makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "step2-done" } as const;
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
        },
      ]);
      const eng = createAgentEngine({
        modelPort: port,
        journal: coldJ,
        defaultTools: [...tools],
        autoResumeParked: false,
      });
      const term = await (await eng.resume(runId, { tools: [...tools] })).waitForTerminal();
      expect(term.status).toBe("completed");
      expect(await fs.readFile(fxFile, "utf8")).toBe("A\nB\n");
      expect(term.usage.totalInputTokens).toBe(17);
      expect(requests).toHaveLength(1);
      const toolResultsSeen = requests[0]!.messages
        .flatMap((m) => m.blocks)
        .filter((b) => b.type === "tool_result");
      expect(toolResultsSeen).toHaveLength(2);
    }

    // ── 92A-2: Pure-text in_flight_turn SIGKILL before assistant_turn seals with ZERO extra model calls ──
    {
      const jDir = path.join(tmpDir, "j-r26-92a2-puretext");
      const fxFile = path.join(tmpDir, "fx-r26-92a2.txt");
      const readyFlag = path.join(tmpDir, "ready-r26-92a2.flag");
      const runId = "run-r26-92a2";
      await runAndKillWorker(
        {
          jDir,
          effectFile: fxFile,
          readyFlag,
          runId,
          mode: "pure_text",
          cutpoint: "after_budget_settled_before_a",
        },
        readyFlag,
      );
      const coldJ = new FileTransactionalJournal({ rootDir: jDir });
      const { port, requests } = makeScriptedModelPort([]);
      const eng = createAgentEngine({ modelPort: port, journal: coldJ, autoResumeParked: false });
      const term = await (await eng.resume(runId)).waitForTerminal();
      expect(term.status).toBe("completed");
      expect(term.finalOutputText).toBe("pure-text-survived-sigkill");
      expect(term.usage.totalInputTokens).toBe(17);
      expect(requests).toHaveLength(0);
    }

    // ── 92A-3: Malformed raw JSON args ("{broken") on optional-only schema preserved via invalidCallErrors ──
    {
      const jDir = path.join(tmpDir, "j-r26-92a3-invalidjson");
      const fxFile = path.join(tmpDir, "fx-r26-92a3.txt");
      const readyFlag = path.join(tmpDir, "ready-r26-92a3.flag");
      const runId = "run-r26-92a3";
      await runAndKillWorker(
        {
          jDir,
          effectFile: fxFile,
          readyFlag,
          runId,
          rawArgsA: "{broken",
          singleCallOnly: true,
          cutpoint: "after_in_flight_unlocked",
        },
        readyFlag,
      );
      const coldJ = new FileTransactionalJournal({ rootDir: jDir });
      const tools = makeHostTools(fxFile);
      const { port } = makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "recovered-from-invalid-json" } as const;
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
        },
      ]);
      const eng = createAgentEngine({
        modelPort: port,
        journal: coldJ,
        defaultTools: [...tools],
        autoResumeParked: false,
      });
      const term = await (await eng.resume(runId, { tools: [...tools] })).waitForTerminal();
      expect(term.status).toBe("completed");
      await expect(fs.access(fxFile)).rejects.toThrow();
      expect(term.settlements).toHaveLength(1);
      expect(term.settlements[0]).toMatchObject({
        toolName: "tool_a",
        status: "error",
        isError: true,
      });
      expect(JSON.stringify(term.settlements[0]?.content)).toMatch(/JSON|Invalid/i);
    }

    // ── 92A-4: External BudgetLease crash right after pre-settle in_flight_turn(mutationsUnlocked: false) ──
    for (const hardOverrun of [false, true]) {
      const jDir = path.join(tmpDir, `j-r26-92a4-ext-${hardOverrun ? "over" : "ok"}`);
      const fxFile = path.join(tmpDir, `fx-r26-92a4-${hardOverrun ? "over" : "ok"}.txt`);
      const runId = `run-r26-92a4-${hardOverrun ? "over" : "ok"}`;
      const cap = hardOverrun ? 10 : 100;
      let reservedTok = 0;
      let settledTok = 0;
      let hangSettleFirstTime = true;
      let markSettleReached!: () => void;
      const settleReached = new Promise<void>((r) => {
        markSettleReached = r;
      });
      let releaseHungSettle!: () => void;
      const settleHangGate = new Promise<void>((r) => {
        releaseHungSettle = r;
      });
      const extLease: BudgetLease = {
        reserve(req) {
          reservedTok = req.estimatedInputTokens + req.effectiveMaxOutputTokens;
          return { granted: true, reservedTokens: reservedTok };
        },
        async settle(inp) {
          if (hangSettleFirstTime) {
            hangSettleFirstTime = false;
            markSettleReached();
            await settleHangGate;
            return;
          }
          reservedTok = 0;
          settledTok += inp.usage?.totalInputTokens ?? 0;
        },
        releaseUndelivered() {
          reservedTok = 0;
        },
        snapshot() {
          return {
            hardBudget: true,
            maxTotalTokens: cap,
            consumedTokens: settledTok,
            reservedPendingTokens: reservedTok,
            consumedCostMicros: 0,
            reservedPendingCostMicros: 0,
          };
        },
      };
      const tools = makeHostTools(fxFile);
      const j1 = new FileTransactionalJournal({ rootDir: jDir });
      const eng1 = createAgentEngine({
        modelPort: {
          canContinue: () => true,
          countInputTokensUpperBound: () => 5,
          stream() {
            return (async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "e1", name: "tool_a" } as const;
              yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "e1", argsFragment: "{}" } as const;
              yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "e1" } as const;
              yield {
                type: "turn_end",
                frameSeq: 5,
                stopReason: "tool_use",
                usage: {
                  uncachedInputTokens: 17,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                  totalInputTokens: 17,
                  authoritative: true,
                },
              } as const;
            })();
          },
        },
        journal: j1,
        defaultTools: [...tools],
        autoResumeParked: false,
      });
      const h1 = await eng1.open(
        runId,
        {
          target: TEST_TARGET,
          input: "ext-pre-settle",
          maxOutputTokens: 0,
          tools: [...tools],
          governance: { budgetLease: extLease },
        },
        "in-ext-ps",
      );
      await settleReached;
      const snapMid = await j1.snapshot(runId);
      expect(snapMid?.inFlightTurn?.mutationsUnlocked).toBe(false);

      const j2 = new FileTransactionalJournal({ rootDir: jDir });
      const { port: port2, requests: reqs2 } = makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "ext-ok" } as const;
          yield {
            type: "turn_end",
            frameSeq: 3,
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
        },
      ], 5); // Same synthetic meter as the original writer, including after takeover.
      const eng2 = createAgentEngine({
        modelPort: port2,
        journal: j2,
        defaultTools: [...tools],
        defaultGovernance: { budgetLease: extLease },
        autoResumeParked: false,
      });
      const term2 = await (
        await eng2.resume(runId, { tools: [...tools], governance: { budgetLease: extLease } })
      ).waitForTerminal();
      releaseHungSettle();
      await h1.waitForTerminal().catch(() => undefined);
      expect(settledTok).toBe(17);
      if (hardOverrun) {
        expect(term2.status).toBe("limit_exceeded");
        expect(reqs2).toHaveLength(0);
        await expect(fs.access(fxFile)).rejects.toThrow();
        expect(term2.settlements[0]?.notStartedReason).toBe("budget_exceeded");
      } else {
        expect(term2.status).toBe("completed");
        expect(reqs2).toHaveLength(1);
        expect(await fs.readFile(fxFile, "utf8")).toBe("A\n");
      }
    }

    // ── 92B: Window B + Double SIGKILL ([A, B] killed mid-A, resumed & killed mid-B, resumed to completion) + Policy Revoke on B ──
    {
      const jDir = path.join(tmpDir, "j-r26-92b-double-sigkill");
      const fxFile = path.join(tmpDir, "fx-r26-92b.txt");
      const flag1 = path.join(tmpDir, "ready-r26-92b-1.flag");
      const flag2 = path.join(tmpDir, "ready-r26-92b-2.flag");
      const runId = "run-r26-92b";

      // SIGKILL #1: during A (after A wrote "A\n", before B started)
      await runAndKillWorker(
        { jDir, effectFile: fxFile, readyFlag: flag1, runId, hangDuringA: true },
        flag1,
      );
      expect(await fs.readFile(fxFile, "utf8")).toBe("A\n");

      // SIGKILL #2: child #2 resumes, reconciles A (0 re-writes), starts B, writes "B\n", and is SIGKILLed mid-B!
      await runAndKillWorker(
        {
          jDir,
          effectFile: fxFile,
          readyFlag: flag2,
          runId,
          resumeExisting: true,
          hangDuringB: true,
        },
        flag2,
      );
      expect(await fs.readFile(fxFile, "utf8")).toBe("A\nB\n");

      // Engine #3 resumes, reconciles B (0 re-writes), pairs both tool results, charges 17 once, and completes!
      const coldJ = new FileTransactionalJournal({ rootDir: jDir });
      const tools = makeHostTools(fxFile);
      const { port, requests } = makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "double-sigkill-done" } as const;
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
        },
      ]);
      const eng3 = createAgentEngine({
        modelPort: port,
        journal: coldJ,
        defaultTools: [...tools],
        autoResumeParked: false,
      });
      const term = await (await eng3.resume(runId, { tools: [...tools] })).waitForTerminal();
      expect(term.status).toBe("completed");
      expect(await fs.readFile(fxFile, "utf8")).toBe("A\nB\n");
      expect(term.usage.totalInputTokens).toBe(17);
      expect(requests).toHaveLength(1);
      expect(term.settlements.map((s) => `${s.toolName}:${s.status}`)).toEqual([
        "tool_a:ok",
        "tool_b:ok",
      ]);

      // Window B policy revocation check: kill mid-A, then deny tool_b on resume -> A ok, B denied (0 B writes)!
      const jRevDir = path.join(tmpDir, "j-r26-92b-revoke");
      const fxRev = path.join(tmpDir, "fx-r26-92b-revoke.txt");
      const flagRev = path.join(tmpDir, "ready-r26-92b-rev.flag");
      await runAndKillWorker(
        { jDir: jRevDir, effectFile: fxRev, readyFlag: flagRev, runId: "run-r26-92b-rev", hangDuringA: true },
        flagRev,
      );
      const revTools = makeHostTools(fxRev);
      const denyBGate = new DefaultPolicyGate({ allowedTools: ["tool_a"] });
      const engRev = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "rev-done" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: new FileTransactionalJournal({ rootDir: jRevDir }),
        defaultTools: [...revTools],
        defaultGovernance: { policyGate: denyBGate },
        autoResumeParked: false,
      });
      const termRev = await (
        await engRev.resume("run-r26-92b-rev", {
          tools: [...revTools],
          governance: { policyGate: denyBGate },
        })
      ).waitForTerminal();
      expect(termRev.status).toBe("completed");
      expect(await fs.readFile(fxRev, "utf8")).toBe("A\n");
      expect(termRev.settlements.map((s) => `${s.toolName}:${s.status}`)).toEqual([
        "tool_a:ok",
        "tool_b:denied",
      ]);
    }

    // ── 92C: R25 P1-1 — terminateAfterCall across top-level, nested batch, business error, thrown uncertain, and post-commit pre-seal SIGKILL (ZERO extra model calls) ──
    const termCases: ReadonlyArray<{
      readonly id: string;
      readonly nested: boolean;
      readonly cutpoint: string;
      readonly hangDuringA?: boolean;
      readonly aBusinessErr?: string;
      readonly aThrowErr?: string;
      readonly expectedStatus: "completed" | "failed" | "uncertain";
    }> = [
      { id: "top-mid-a", nested: false, cutpoint: "none", hangDuringA: true, expectedStatus: "completed" },
      { id: "top-a-business-err", nested: false, cutpoint: "after_a_writer_update", aBusinessErr: "boom-a", expectedStatus: "failed" },
      { id: "top-a-thrown-unc", nested: false, cutpoint: "after_a_writer_update", aThrowErr: "boom-unc", expectedStatus: "uncertain" },
      { id: "nested-after-a", nested: true, cutpoint: "after_a_settled_before_b", expectedStatus: "completed" },
      { id: "top-post-commit-pre-seal", nested: false, cutpoint: "after_turn_committed_before_terminal", expectedStatus: "completed" },
    ];
    for (const tc of termCases) {
      const jDir = path.join(tmpDir, `j-r26-92c-${tc.id}`);
      const fxFile = path.join(tmpDir, `fx-r26-92c-${tc.id}.txt`);
      const readyFlag = path.join(tmpDir, `ready-r26-92c-${tc.id}.flag`);
      const runId = `run-r26-92c-${tc.id}`;

      await runAndKillWorker(
        {
          jDir,
          effectFile: fxFile,
          readyFlag,
          runId,
          nested: tc.nested,
          terminateOnA: true,
          cutpoint: tc.cutpoint,
          ...(tc.hangDuringA ? { hangDuringA: true } : {}),
          ...(tc.aBusinessErr !== undefined ? { aBusinessErr: tc.aBusinessErr } : {}),
          ...(tc.aThrowErr !== undefined ? { aThrowErr: tc.aThrowErr } : {}),
        },
        readyFlag,
      );

      const coldJ = new FileTransactionalJournal({ rootDir: jDir });
      const tools = makeHostTools(fxFile);
      const termGate: PolicyGate = {
        authorize: (ctx) => ({
          decision: "allow",
          policyRev: "p1",
          ...(ctx.toolName === "tool_a" ? { terminateAfterCall: true } : {}),
        }),
        reauthorizeOnAcquire: (ctx) => ({
          decision: "allow",
          policyRev: "p1",
          ...(ctx.toolName === "tool_a" ? { terminateAfterCall: true } : {}),
        }),
      };
      const { port, requests } = makeScriptedModelPort([]);
      const eng = createAgentEngine({
        modelPort: port,
        journal: coldJ,
        defaultTools: [...tools],
        defaultGovernance: { policyGate: termGate },
        autoResumeParked: false,
      });
      const term = await (
        await eng.resume(runId, {
          tools: [...tools],
          governance: { policyGate: termGate },
          ...(tc.nested
            ? { toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: termGate }) }
            : {}),
        })
      ).waitForTerminal();

      expect(requests).toHaveLength(0);
      expect(term.status).toBe(tc.expectedStatus);
      if (!tc.aBusinessErr && !tc.aThrowErr) {
        expect(await fs.readFile(fxFile, "utf8")).toBe("A\n");
      } else {
        await expect(fs.access(fxFile)).rejects.toThrow();
      }
      if (tc.nested) {
        const parsed = JSON.parse(
          (term.settlements[0]!.content[0] as { readonly text: string }).text,
        ) as { readonly results: readonly { readonly name: string; readonly status: string; readonly notStartedReason?: string }[] };
        expect(parsed.results[0]).toMatchObject({ name: "tool_a", status: "ok" });
        expect(parsed.results[1]).toMatchObject({
          name: "tool_b",
          status: "cancelled",
          notStartedReason: "terminated_by_peer_call",
        });
      } else if (!tc.id.includes("post-commit")) {
        const bSett = term.settlements.find((s) => s.toolName === "tool_b");
        expect(bSett).toMatchObject({
          status: "cancelled",
          notStartedReason: "terminated_by_peer_call",
          isError: false,
        });
      } else {
        const bSett = term.settlements.find((s) => s.toolName === "tool_b");
        expect(bSett).toMatchObject({
          status: "cancelled",
          notStartedReason: "terminated_by_peer_call",
          isError: false,
        });
      }
    }

    // ── 92D: R25 P1-2 — Frozen stepToolSnapshots block tool version/schema drift (incl. version "1" -> undefined & live updateToolCatalog) ──
    for (const driftMode of ["v1_to_v2", "v1_to_undefined", "schema_drift"] as const) {
      const jDir = path.join(tmpDir, `j-r26-92d-${driftMode}`);
      const fxFile = path.join(tmpDir, `fx-r26-92d-${driftMode}.txt`);
      const j1 = new FileTransactionalJournal({ rootDir: jDir });
      const runId = `run-r26-92d-${driftMode}`;

      const apprA: EngineToolSpec = {
        name: "appr_a",
        version: "1",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "dom-92d-a",
        resolveResources: () => ["res:92d-a"],
        async execute() {
          await fs.appendFile(fxFile, "APPR_A\n", "utf8");
          return "a-ok";
        },
      };
      const leafBV1: EngineToolSpec = {
        name: "leaf_b",
        version: "1",
        schema: { type: "object", properties: { x: { type: "string" } } },
        effectClass: "stateful_local",
        conflictDomain: "dom-92d-b",
        resolveResources: () => ["res:92d-b"],
        async execute() {
          await fs.appendFile(fxFile, "UNEXPECTED_B\n", "utf8");
          return "b-ok";
        },
      };
      let parkA = true;
      const gate92D: PolicyGate = {
        authorize: (ctx) =>
          ctx.toolName === "appr_a" && parkA
            ? {
                decision: "require_approval",
                policyRev: "p1",
                ticket: {
                  requestId: `req-92d-${driftMode}`,
                  policyRev: "p1",
                  toolName: "appr_a",
                  targetResources: ctx.targetResources,
                  effectClass: ctx.effectClass,
                  argsDigest: ctx.argsDigest,
                  deadlineMs: Date.now() + 60_000,
                },
              }
            : { decision: "allow", policyRev: "p1" },
        reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
      };

      const eng1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "d1", name: "run_tool_batch" } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "d1",
              argsFragment: JSON.stringify({
                calls: [
                  { name: "appr_a", args: {} },
                  { name: "leaf_b", args: { x: "hi" } },
                ],
              }),
            } as const;
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "d1" } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
        ]).port,
        journal: j1,
        defaultTools: [apprA, leafBV1],
        autoResumeParked: false,
      });
      await eng1.open(
        runId,
        {
          target: TEST_TARGET,
          input: "drift-check",
          tools: [apprA, leafBV1],
          governance: { policyGate: gate92D },
          toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate92D }),
        },
        `in-92d-${driftMode}`,
      );
      for (let i = 0; i < 80; i++) {
        if ((await j1.snapshot(runId))?.parked && eng1.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }

      parkA = false;
      const leafBDrifted: EngineToolSpec = {
        name: "leaf_b",
        ...(driftMode === "v1_to_v2"
          ? { version: "2" }
          : driftMode === "v1_to_undefined"
            ? {}
            : { version: "1" }),
        schema:
          driftMode === "schema_drift"
            ? { type: "object", properties: { x: { type: "string" }, extra: { type: "number" } } }
            : { type: "object", properties: { x: { type: "string" } } },
        effectClass: "stateful_local",
        conflictDomain: "dom-92d-b",
        resolveResources: () => ["res:92d-b"],
        async execute() {
          await fs.appendFile(fxFile, "UNEXPECTED_B\n", "utf8");
          return "b-ok";
        },
      };
      const j2 = new FileTransactionalJournal({ rootDir: jDir });
      const eng2 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "drift-handled" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: j2,
        defaultTools: [apprA, leafBDrifted],
        autoResumeParked: false,
      });
      await eng2.submit(runId, `cmd-92d-${driftMode}`, {
        type: "approval_decision",
        requestId: `req-92d-${driftMode}`,
        approved: true,
      });
      const term = await (
        await eng2.resume(runId, {
          tools: [apprA, leafBDrifted],
          governance: { policyGate: gate92D },
          toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate92D }),
        })
      ).waitForTerminal();

      expect(term.status).toBe("completed");
      expect(await fs.readFile(fxFile, "utf8")).toBe("APPR_A\n");
      const parsed = JSON.parse(
        (term.settlements[0]!.content[0] as { readonly text: string }).text,
      ) as { readonly results: readonly { readonly name: string; readonly status: string; readonly notStartedReason?: string }[] };
      expect(parsed.results[1]).toMatchObject({
        name: "leaf_b",
        status: "denied",
        notStartedReason: "tool_changed",
      });
    }

    // Live nested run_tool_batch mid-step updateToolCatalog check: leaf 0 updates leaf 1's version -> leaf 1 denied `tool_changed`!
    {
      let liveEngRef!: ReturnType<typeof createAgentEngine>;
      let leaf1Execs = 0;
      const mutatorLeaf0: EngineToolSpec = {
        name: "mut_catalog_0",
        version: "1",
        schema: { type: "object", properties: {} },
        effectClass: "pure_read",
        conflictDomain: "ro",
        async execute() {
          liveEngRef.updateToolCatalog!(
            "run-r26-92d-live",
            [
              mutatorLeaf0,
              {
                name: "target_leaf_1",
                version: "2",
                schema: { type: "object", properties: {} },
                effectClass: "stateful_local",
                conflictDomain: "dom-92d-live",
                resolveResources: () => ["res:92d-live"],
                async execute() {
                  leaf1Execs += 1;
                  return "unexpected";
                },
              },
            ],
            "cat-rev-2",
          );
          return "mutated";
        },
      };
      const targetLeaf1V1: EngineToolSpec = {
        name: "target_leaf_1",
        version: "1",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "dom-92d-live",
        resolveResources: () => ["res:92d-live"],
        async execute() {
          leaf1Execs += 1;
          return "unexpected";
        },
      };
      const liveGate = new DefaultPolicyGate({
        allowedTools: ["mut_catalog_0", "target_leaf_1", "run_tool_batch"],
      });
      liveEngRef = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "lv1", name: "run_tool_batch" } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "lv1",
              argsFragment: JSON.stringify({
                calls: [
                  { name: "mut_catalog_0", args: {} },
                  { name: "target_leaf_1", args: {} },
                ],
              }),
            } as const;
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "lv1" } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "live-drift-blocked" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: new MemoryJournal(),
        defaultTools: [mutatorLeaf0, targetLeaf1V1],
        defaultGovernance: { policyGate: liveGate },
      });
      const liveTerm = await (
        await liveEngRef.open(
          "run-r26-92d-live",
          {
            target: TEST_TARGET,
            input: "live-drift",
            tools: [mutatorLeaf0, targetLeaf1V1],
            governance: { policyGate: liveGate },
            toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: liveGate }),
          },
          "in-92d-live",
        )
      ).waitForTerminal();
      expect(liveTerm.status).toBe("completed");
      expect(leaf1Execs).toBe(0);
      const liveParsed = JSON.parse(
        (liveTerm.settlements[0]!.content[0] as { readonly text: string }).text,
      ) as { readonly results: readonly { readonly name: string; readonly status: string; readonly notStartedReason?: string }[] };
      expect(liveParsed.results[1]).toMatchObject({
        name: "target_leaf_1",
        status: "denied",
        notStartedReason: "tool_changed",
      });
    }

    // ── 92E: R25 P1-3 & P2 — Orphan Step 2 re-parks at step=2 (next step is convergence step 3 with toolChoice:"none") & preserves totalUsage=34 ──
    {
      const jDir = path.join(tmpDir, "j-r26-92e-step-usage");
      const fxFile = path.join(tmpDir, "fx-r26-92e.txt");
      const j1 = new FileTransactionalJournal({ rootDir: jDir });
      const runId = "run-r26-92e";
      let crashBeforeParkState = true;
      let markHitParkState!: () => void;
      const hitParkState = new Promise<void>((r) => {
        markHitParkState = r;
      });
      let releaseParkHang!: () => void;
      const parkHangGate = new Promise<void>((r) => {
        releaseParkHang = r;
      });
      const jCrashPark = new Proxy(j1, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              if (crashBeforeParkState && entries.some((e) => e.kind === "parked_state" && e.state !== null)) {
                crashBeforeParkState = false;
                markHitParkState();
                await parkHangGate;
              }
              return target.append(rId, expVer, ep, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });

      const roStep1: EngineToolSpec = {
        name: "ro_step1",
        schema: { type: "object", properties: {} },
        effectClass: "pure_read",
        conflictDomain: "ro",
        execute: async () => "ro-1",
      };
      const extJobStep2: EngineToolSpec = {
        name: "ext_job_step2",
        schema: { type: "object", properties: {} },
        effectClass: "external",
        conflictDomain: "dom-92e-job",
        executionMode: "background_job",
        resolveResources: () => ["res:92e-job"],
        execute: async (_args, ctx) => ({
          kind: "accepted" as const,
          jobId: "job-92e",
          ownerEpoch: ctx.writerEpoch,
          targetResources: ["res:92e-job"],
          deadlineMs: Date.now() + 60_000,
          finalCommitEpochFenced: true,
        }),
        reconcile: async () => ({
          state: "running" as const,
          jobId: "job-92e",
          writerStopped: false,
        }),
      };
      const writeStep3Blocked: EngineToolSpec = {
        name: "write_step3",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "dom-92e-w3",
        resolveResources: () => ["res:92e-w3"],
        async execute() {
          await fs.appendFile(fxFile, "ILLEGAL_CONVERGENCE_WRITE\n", "utf8");
          return "bad";
        },
      };
      const usage17 = {
        uncachedInputTokens: 17,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        totalInputTokens: 17,
        authoritative: true,
      } as const;

      const eng1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "s1", name: "ro_step1" } as const;
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "s1", argsFragment: "{}" } as const;
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "s1" } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", usage: usage17 } as const;
          },
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "s2", name: "ext_job_step2" } as const;
            yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "s2", argsFragment: "{}" } as const;
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "s2" } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use", usage: usage17 } as const;
          },
        ]).port,
        journal: jCrashPark,
        defaultTools: [roStep1, extJobStep2, writeStep3Blocked],
        autoResumeParked: false,
      });
      const h1 = await eng1.open(
        runId,
        {
          target: TEST_TARGET,
          input: "maxSteps-2-check",
          maxOutputTokens: 0,
          limits: { maxSteps: 2 },
          tools: [roStep1, extJobStep2, writeStep3Blocked],
        },
        "in-92e",
      );
      void h1.waitForTerminal().catch(() => undefined);
      await hitParkState;

      // Cold resume #1 reconstructs orphan Step 2 and re-parks (`still_parked`): step MUST be 2 (NOT 1)!
      const j2 = new FileTransactionalJournal({ rootDir: jDir });
      const eng2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: j2,
        defaultTools: [roStep1, extJobStep2, writeStep3Blocked],
        autoResumeParked: false,
      });
      await eng2.resume(runId, { tools: [roStep1, extJobStep2, writeStep3Blocked] });
      releaseParkHang();
      for (let i = 0; i < 80; i++) {
        if ((await j2.snapshot(runId))?.parked && eng2.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const parked = await j2.getParkedState(runId);
      expect(parked?.step).toBe(2);

      // Deliver job receipt & wake: Step 3 MUST be convergence step (`toolChoice === "none"`, 0 writes) & totalInputTokens === 34!
      await eng2.submit(runId, "cmd-92e-job", {
        type: "external_job_result",
        jobId: "job-92e",
        outcome: { kind: "completed", content: "job-ok", isError: false },
        writerStopped: true,
      });
      const { port: port3, requests: reqs3 } = makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          // Attempt an illegal write during convergence step -> MUST be blocked with 0 writes!
          yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "s3w", name: "write_step3" } as const;
          yield { type: "tool_call_delta", frameSeq: 3, sourceIndex: 0, providerCallId: "s3w", argsFragment: "{}" } as const;
          yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "s3w" } as const;
          yield { type: "text_delta", frameSeq: 5, text: "converged-summary" } as const;
          yield { type: "turn_end", frameSeq: 6, stopReason: "end_turn" } as const;
        },
      ]);
      const eng3 = createAgentEngine({
        modelPort: port3,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        defaultTools: [roStep1, extJobStep2, writeStep3Blocked],
        autoResumeParked: false,
      });
      const term3 = await (
        await eng3.resume(runId, { tools: [roStep1, extJobStep2, writeStep3Blocked] })
      ).waitForTerminal();
      expect(reqs3).toHaveLength(1);
      expect(reqs3[0]?.toolChoice).toBe("none");
      await expect(fs.access(fxFile)).rejects.toThrow();
      expect(term3.usage.totalInputTokens).toBe(34);
    }

    // ── 92F: R25 P1-4 — Parked run_tool_batch continuation emits per-leaf fact:tool_settled + writeReceipt & never re-marks leaf uncertain on post-commit crash ──
    {
      const jDir = path.join(tmpDir, "j-r26-92f-parked-leaf-facts");
      const j1 = new FileTransactionalJournal({ rootDir: jDir });
      const runId = "run-r26-92f";

      const apprLeafA: EngineToolSpec = {
        name: "appr_leaf_a",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "dom-92f-a",
        resolveResources: () => ["res:92f-a"],
        async execute() {
          return {
            kind: "completed" as const,
            content: "leaf-a-wrote",
            isError: false,
            writeReceipt: { target: "res:92f-a", receiptId: "rcpt-92f-a", committed: true },
          };
        },
      };
      // Deliberately NO reconcile() on leafB so re-reconciling it on second resume would mark it `uncertain`!
      const leafBNoReconcile: EngineToolSpec = {
        name: "leaf_b_norec",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "dom-92f-b",
        resolveResources: () => ["res:92f-b"],
        async execute() {
          return {
            kind: "completed" as const,
            content: "leaf-b-wrote",
            isError: false,
            writeReceipt: { target: "res:92f-b", receiptId: "rcpt-92f-b", committed: true },
          };
        },
      };
      let park92F = true;
      const gate92F: PolicyGate = {
        authorize: (ctx) =>
          ctx.toolName === "appr_leaf_a" && park92F
            ? {
                decision: "require_approval",
                policyRev: "p1",
                ticket: {
                  requestId: "req-92f",
                  policyRev: "p1",
                  toolName: "appr_leaf_a",
                  targetResources: ctx.targetResources,
                  effectClass: ctx.effectClass,
                  argsDigest: ctx.argsDigest,
                  deadlineMs: Date.now() + 60_000,
                },
              }
            : { decision: "allow", policyRev: "p1" },
        reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
      };

      const eng1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "f1", name: "run_tool_batch" } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "f1",
              argsFragment: JSON.stringify({
                calls: [
                  { name: "appr_leaf_a", args: {} },
                  { name: "leaf_b_norec", args: {} },
                ],
              }),
            } as const;
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "f1" } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
        ]).port,
        journal: j1,
        defaultTools: [apprLeafA, leafBNoReconcile],
        autoResumeParked: false,
      });
      await eng1.open(
        runId,
        {
          target: TEST_TARGET,
          input: "park-leaf-facts",
          tools: [apprLeafA, leafBNoReconcile],
          governance: { policyGate: gate92F },
          toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate92F }),
        },
        "in-92f",
      );
      for (let i = 0; i < 80; i++) {
        if ((await j1.snapshot(runId))?.parked && eng1.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }

      // Resume #1 approves appr_leaf_a, commits wrapper settlement, and crashes BEFORE Step 2!
      park92F = false;
      const j2Base = new FileTransactionalJournal({ rootDir: jDir });
      let crashedAfterWrapperCommit = false;
      let markHitWrapperCommit!: () => void;
      const hitWrapperCommit = new Promise<void>((r) => {
        markHitWrapperCommit = r;
      });
      let releaseWrapperCommitHang!: () => void;
      const wrapperCommitHangGate = new Promise<void>((r) => {
        releaseWrapperCommitHang = r;
      });
      const j2CrashAfterCommit = new Proxy(j2Base, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              const res = await target.append(rId, expVer, ep, entries);
              if (
                !crashedAfterWrapperCommit &&
                entries.some((e) => e.kind === "canonical" && e.item.kind === "tool_settlement")
              ) {
                crashedAfterWrapperCommit = true;
                markHitWrapperCommit();
                await wrapperCommitHangGate;
              }
              return res;
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const eng2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: j2CrashAfterCommit,
        defaultTools: [apprLeafA, leafBNoReconcile],
        autoResumeParked: false,
      });
      await eng2.submit(runId, "cmd-92f", {
        type: "approval_decision",
        requestId: "req-92f",
        approved: true,
      });
      const h2 = await eng2.resume(runId, {
        tools: [apprLeafA, leafBNoReconcile],
        governance: { policyGate: gate92F },
        toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate92F }),
      });
      void h2.waitForTerminal().catch(() => undefined);
      await hitWrapperCommit;
      expect(crashedAfterWrapperCommit).toBe(true);

      // Resume #2 (cold, after compactRun!) MUST keep both leaf writeReceipts and complete WITHOUT uncertain!
      const j3 = new FileTransactionalJournal({ rootDir: jDir });
      const preCompactSnap = (await j3.snapshot(runId))!;
      const leafSettledFacts = preCompactSnap.facts.filter(
        (f): f is Extract<FactEvent, { readonly type: "tool_settled" }> =>
          f.type === "tool_settled" &&
          (f.settlement.callKey.includes(":nested:") || f.settlement.callKey.includes(":item:")),
      );
      expect(leafSettledFacts).toHaveLength(2);
      expect(leafSettledFacts.map((f) => f.settlement.writeReceipt)).toEqual([
        { target: "res:92f-a", receiptId: "rcpt-92f-a", committed: true },
        { target: "res:92f-b", receiptId: "rcpt-92f-b", committed: true },
      ]);
      await j3.compactRun(runId);

      const eng3 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "92f-clean" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: j3,
        defaultTools: [apprLeafA, leafBNoReconcile],
        autoResumeParked: false,
      });
      const term3 = await (
        await eng3.resume(runId, {
          tools: [apprLeafA, leafBNoReconcile],
          governance: { policyGate: gate92F },
          toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate92F }),
        })
      ).waitForTerminal();
      releaseWrapperCommitHang();
      expect(term3.status).toBe("completed");
      expect(term3.unconfirmedEffects).toHaveLength(0);
    }

    // ── 92F-2: R26 mid-recovery double-crash — Parked [appr_leaf_a(no reconcile), leaf_b] crashing mid-leaf_b preserves appr_leaf_a output & writeReceipt ──
    {
      const jDir = path.join(tmpDir, "j-r26-92f2-mid-leafb");
      const j1 = new FileTransactionalJournal({ rootDir: jDir });
      const runId = "run-r26-92f2";
      let leafAExecCount = 0;
      let markLeafBStarted!: () => void;
      const leafBStarted = new Promise<void>((r) => {
        markLeafBStarted = r;
      });
      let releaseLeafBHang!: () => void;
      const leafBHang = new Promise<void>((r) => {
        releaseLeafBHang = r;
      });

      const apprLeafANoRec: EngineToolSpec = {
        name: "appr_leaf_a_norec",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "dom-92f2-a",
        resolveResources: () => ["res:92f2-a"],
        async execute() {
          leafAExecCount += 1;
          return {
            kind: "completed" as const,
            content: "leaf-a-exact-out",
            isError: false,
            writeReceipt: { target: "res:92f2-a", receiptId: "rcpt-92f2-a", committed: true },
          };
        },
      };
      let hangLeafB = true;
      const leafBMidCrash: EngineToolSpec = {
        name: "leaf_b_midcrash",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "dom-92f2-b",
        resolveResources: () => ["res:92f2-b"],
        async execute() {
          if (hangLeafB) {
            markLeafBStarted();
            await leafBHang;
          }
          return "b-done";
        },
        async reconcile() {
          return { state: "unknown", writerStopped: true };
        },
      };
      let park92F2 = true;
      const gate92F2: PolicyGate = {
        authorize: (ctx) =>
          ctx.toolName === "appr_leaf_a_norec" && park92F2
            ? {
                decision: "require_approval",
                policyRev: "p1",
                ticket: {
                  requestId: "req-92f2",
                  policyRev: "p1",
                  toolName: "appr_leaf_a_norec",
                  targetResources: ctx.targetResources,
                  effectClass: ctx.effectClass,
                  argsDigest: ctx.argsDigest,
                  deadlineMs: Date.now() + 60_000,
                },
              }
            : { decision: "allow", policyRev: "p1" },
        reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
      };

      const eng1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "f2", name: "run_tool_batch" } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "f2",
              argsFragment: JSON.stringify({
                calls: [
                  { name: "appr_leaf_a_norec", args: {} },
                  { name: "leaf_b_midcrash", args: {} },
                ],
              }),
            } as const;
            yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "f2" } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
        ]).port,
        journal: j1,
        defaultTools: [apprLeafANoRec, leafBMidCrash],
        autoResumeParked: false,
      });
      await eng1.open(
        runId,
        {
          target: TEST_TARGET,
          input: "park-mid-leafb",
          tools: [apprLeafANoRec, leafBMidCrash],
          governance: { policyGate: gate92F2 },
          toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate92F2 }),
        },
        "in-92f2",
      );
      for (let i = 0; i < 80; i++) {
        if ((await j1.snapshot(runId))?.parked && eng1.getActiveDriverCount!() === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }

      park92F2 = false;
      const eng2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir }),
        defaultTools: [apprLeafANoRec, leafBMidCrash],
        autoResumeParked: false,
      });
      await eng2.submit(runId, "cmd-92f2", {
        type: "approval_decision",
        requestId: "req-92f2",
        approved: true,
      });
      const h2 = await eng2.resume(runId, {
        tools: [apprLeafANoRec, leafBMidCrash],
        governance: { policyGate: gate92F2 },
        toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate92F2 }),
      });
      void h2.waitForTerminal().catch(() => undefined);
      await leafBStarted;
      expect(leafAExecCount).toBe(1);

      // Cold resume #2 steals epoch mid-leaf_b: appr_leaf_a_norec MUST NOT re-run, MUST NOT become uncertain, and MUST keep exact output + writeReceipt!
      hangLeafB = false;
      const j3 = new FileTransactionalJournal({ rootDir: jDir });
      const eng3 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "92f2-done" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: j3,
        defaultTools: [apprLeafANoRec, leafBMidCrash],
        autoResumeParked: false,
      });
      const term3 = await (
        await eng3.resume(runId, {
          tools: [apprLeafANoRec, leafBMidCrash],
          governance: { policyGate: gate92F2 },
          toolVisibilityStrategy: createCodeModeOrchestrationStrategy({ policyGate: gate92F2 }),
        })
      ).waitForTerminal();
      releaseLeafBHang();
      expect(leafAExecCount).toBe(1);
      expect(term3.status).toBe("uncertain");
      expect(term3.unconfirmedEffects.map((u) => u.toolName)).toEqual(["leaf_b_midcrash"]);
      const parsedWrapper = JSON.parse(
        (term3.settlements[0]!.content[0] as { readonly text: string }).text,
      ) as { readonly results: readonly { readonly name: string; readonly status: string; readonly output: string }[] };
      expect(parsedWrapper.results[0]).toEqual({
        name: "appr_leaf_a_norec",
        status: "ok",
        output: "leaf-a-exact-out",
      });
      expect(parsedWrapper.results[1]?.status).toBe("uncertain");
    }

    // ── 92G: R25 P1-5 — Ordinary user-registered stateful_local tool named "run_tool_batch" (no CodeMode) seals uncertain ──
    {
      const jDir = path.join(tmpDir, "j-r26-92g-ordinary-rtb");
      const fxFile = path.join(tmpDir, "fx-r26-92g.txt");
      const readyFlag = path.join(tmpDir, "ready-r26-92g.flag");
      const runId = "run-r26-92g";

      await runAndKillWorker(
        {
          jDir,
          effectFile: fxFile,
          readyFlag,
          runId,
          mode: "ordinary_rtb",
        },
        readyFlag,
      );
      expect(await fs.readFile(fxFile, "utf8")).toBe("ORDINARY_RTB\n");

      const ordinaryTool: EngineToolSpec = {
        name: "run_tool_batch",
        schema: { type: "object", properties: {} },
        effectClass: "stateful_local",
        conflictDomain: "dom-ordinary-rtb",
        resolveResources: () => ["res:ordinary-rtb"],
        async execute() {
          return "unexpected";
        },
        async reconcile() {
          return { state: "unknown", writerStopped: false };
        },
      };
      const coldJ = new FileTransactionalJournal({ rootDir: jDir });
      const eng = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: coldJ,
        defaultTools: [ordinaryTool],
        autoResumeParked: false,
      });
      const term = await (await eng.resume(runId, { tools: [ordinaryTool] })).waitForTerminal();
      expect(term.status).toBe("uncertain");
      expect(term.unconfirmedEffects).toHaveLength(1);
      expect(term.unconfirmedEffects[0]?.toolName).toBe("run_tool_batch");
    }
  }, 60_000);

  it("R27: closes strategy meta-tool outer admission & catalog freeze, default-lease detach ownership, pre-settle anchors, failure pairing & leaf writeReceipt preservation, and natural end_turn / empty-text recovery", async () => {
    // Model the fixture's known input ceiling so the hard budget permits
    // reaching the payment cuts, including the second tool continuation.
    const metered = (turns: Parameters<typeof makeScriptedModelPort>[0]): ModelPort =>
      makeScriptedModelPort(turns, 18).port;
    const mkControlledTools = (effectFile: string) => {
      const toolA: EngineToolSpec = {
        name: "A",
        description: "Write tool a alpha",
        schema: { type: "object", properties: {}, additionalProperties: false },
        effectClass: "stateful_local",
        conflictDomain: "dom-r27-a",
        resolveResources: () => ["res:r27-a"],
        async execute() {
          await fs.appendFile(effectFile, "a", "utf8");
          return {
            kind: "completed",
            content: "wrote-a",
            writeReceipt: { target: "res:r27-a", committed: true },
          };
        },
      };
      const toolB: EngineToolSpec = {
        name: "B",
        description: "Write tool b beta",
        schema: { type: "object", properties: {}, additionalProperties: false },
        effectClass: "stateful_local",
        conflictDomain: "dom-r27-b",
        resolveResources: () => ["res:r27-b"],
        async execute() {
          await fs.appendFile(effectFile, "b", "utf8");
          return {
            kind: "completed",
            content: "wrote-b",
            writeReceipt: { target: "res:r27-b", committed: true },
          };
        },
      };
      return { toolA, toolB };
    };

    // Helper: pause & steal epoch right after `budget_intent(settled)` (before first `dispatch_intent`)
    const crashAfterSettledBudgetBeforeDispatch = async (opts: {
      readonly jDir: string;
      readonly runId: string;
      readonly tools: readonly EngineToolSpec[];
      readonly policyGate?: PolicyGate;
      readonly strategy: ReturnType<typeof createCodeModeOrchestrationStrategy>;
      readonly toolCallName: string;
      readonly rawArgsJson: string;
    }) => {
      const baseJ = new FileTransactionalJournal({ rootDir: opts.jDir });
      let markSettled!: () => void;
      const settledBarrier = new Promise<void>((r) => {
        markSettled = r;
      });
      let releaseHold!: () => void;
      const holdAfterSettled = new Promise<void>((r) => {
        releaseHold = r;
      });
      let pausedOnce = false;
      const proxyJ = new Proxy(baseJ, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              const res = await target.append(rId, expVer, ep, entries);
              if (
                !pausedOnce &&
                rId === opts.runId &&
                entries.some((e) => e.kind === "budget_intent" && e.status === "settled")
              ) {
                pausedOnce = true;
                markSettled();
                await holdAfterSettled;
              }
              return res;
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const eng1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: "pc-g1",
              name: opts.toolCallName,
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "pc-g1",
              argsFragment: opts.rawArgsJson,
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: "pc-g1",
            } as const;
            yield {
              type: "turn_end",
              frameSeq: 5,
              stopReason: "tool_use",
              usage: {
                totalInputTokens: 10,
                uncachedInputTokens: 10,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 7,
                authoritative: true,
              },
            } as const;
          },
        ]).port,
        journal: proxyJ,
        autoResumeParked: false,
      });
      const h1 = await eng1.open(
        opts.runId,
        {
          target: TEST_TARGET,
          input: "go",
          maxOutputTokens: 32,
          tools: opts.tools,
          ...(opts.policyGate ? { governance: { policyGate: opts.policyGate } } : {}),
          toolVisibilityStrategy: opts.strategy,
        },
        `in-${opts.runId}`,
      );
      await settledBarrier;
      await baseJ.compactRun(opts.runId);
      return {
        baseJ,
        cleanupOldWriter: async () => {
          releaseHold();
          await h1.waitForTerminal().catch(() => undefined);
        },
      };
    };

    // ── Group 1 (P0): Outer policy deny, outer invalid extra arg, tool_search normal + invalid calls, and cold-added B ──
    {
      // 1.1: A, B allowed, `run_tool_batch` NOT allowed -> cold resume MUST deny with 0 writes!
      const fx1 = path.join(tmpDir, "fx-r27-g1-1.txt");
      const { toolA, toolB } = mkControlledTools(fx1);
      const gateNoBatch = new DefaultPolicyGate({ allowedTools: ["A", "B"] });
      const strat1 = createCodeModeOrchestrationStrategy({ policyGate: gateNoBatch });
      const c1 = await crashAfterSettledBudgetBeforeDispatch({
        jDir: path.join(tmpDir, "j-r27-g1-1"),
        runId: "run-r27-g1-1",
        tools: [toolA, toolB],
        policyGate: gateNoBatch,
        strategy: strat1,
        toolCallName: "run_tool_batch",
        rawArgsJson: JSON.stringify({
          calls: [
            { name: "A", args: {} },
            { name: "B", args: {} },
          ],
        }),
      });
      const engCold1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "after-deny" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: new FileTransactionalJournal({ rootDir: path.join(tmpDir, "j-r27-g1-1") }),
        defaultTools: [toolA, toolB],
      });
      const hCold1 = await engCold1.resume("run-r27-g1-1", {
        governance: { policyGate: gateNoBatch },
        toolVisibilityStrategy: strat1,
      });
      await c1.cleanupOldWriter();
      const term1 = await hCold1.waitForTerminal();
      await expect(fs.access(fx1)).rejects.toThrow();
      expect(term1.settlements).toHaveLength(1);
      expect(term1.settlements[0]).toMatchObject({
        toolName: "run_tool_batch",
        status: "denied",
        notStartedReason: "policy_denied",
      });

      // 1.2: `run_tool_batch` allowed, but extra schema-forbidden field -> error, 0 writes!
      const fx2 = path.join(tmpDir, "fx-r27-g1-2.txt");
      const tools2 = mkControlledTools(fx2);
      const gateWithBatch = new DefaultPolicyGate({ allowedTools: ["A", "B", "run_tool_batch"] });
      const strat2 = createCodeModeOrchestrationStrategy({ policyGate: gateWithBatch });
      const c2 = await crashAfterSettledBudgetBeforeDispatch({
        jDir: path.join(tmpDir, "j-r27-g1-2"),
        runId: "run-r27-g1-2",
        tools: [tools2.toolA, tools2.toolB],
        policyGate: gateWithBatch,
        strategy: strat2,
        toolCallName: "run_tool_batch",
        rawArgsJson: JSON.stringify({
          calls: [
            { name: "A", args: {} },
            { name: "B", args: {} },
          ],
          extra: 123,
        }),
      });
      const engCold2 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "after-schema-err" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: new FileTransactionalJournal({ rootDir: path.join(tmpDir, "j-r27-g1-2") }),
        defaultTools: [tools2.toolA, tools2.toolB],
      });
      const hCold2 = await engCold2.resume("run-r27-g1-2", {
        governance: { policyGate: gateWithBatch },
        toolVisibilityStrategy: strat2,
      });
      await c2.cleanupOldWriter();
      const term2 = await hCold2.waitForTerminal();
      await expect(fs.access(fx2)).rejects.toThrow();
      expect(term2.settlements[0]).toMatchObject({
        toolName: "run_tool_batch",
        status: "error",
        isError: true,
      });

      // 1.3 & 1.4: On-demand `tool_search` (NO batch strategy): normal `{query:"a"}` discovers A; invalid `{query:"a", calls:[A,B]}` rejects with 0 writes!
      const fx3 = path.join(tmpDir, "fx-r27-g1-3.txt");
      const tools3 = mkControlledTools(fx3);
      const dummyC: EngineToolSpec = {
        name: "C",
        description: "Filler tool gamma",
        schema: { type: "object", properties: {} },
        effectClass: "pure_read",
        execute: async () => "c",
      };
      const searchStrat = createOnDemandToolSearchStrategy({ directExposureThreshold: 1 });
      const c3 = await crashAfterSettledBudgetBeforeDispatch({
        jDir: path.join(tmpDir, "j-r27-g1-3"),
        runId: "run-r27-g1-3",
        tools: [tools3.toolA, tools3.toolB, dummyC],
        strategy: searchStrat,
        toolCallName: "tool_search",
        rawArgsJson: JSON.stringify({ query: "alpha" }),
      });
      const step2Model = makeScriptedModelPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "search-done" } as const;
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
        },
      ]);
      const engCold3 = createAgentEngine({
        modelPort: step2Model.port,
        journal: new FileTransactionalJournal({ rootDir: path.join(tmpDir, "j-r27-g1-3") }),
        defaultTools: [tools3.toolA, tools3.toolB, dummyC],
      });
      const hCold3 = await engCold3.resume("run-r27-g1-3", {
        toolVisibilityStrategy: searchStrat,
      });
      await c3.cleanupOldWriter();
      const term3 = await hCold3.waitForTerminal();
      expect(term3.settlements[0]?.toolName).toBe("tool_search");
      expect(term3.settlements[0]?.status).toBe("ok");
      const parsedSearch = JSON.parse(
        (term3.settlements[0]!.content[0] as { readonly text: string }).text,
      ) as { readonly discoveredTools?: readonly string[]; readonly results?: unknown };
      expect(parsedSearch.discoveredTools).toContain("A");
      expect(parsedSearch.results).toBeUndefined();
      expect(step2Model.requests[0]?.tools?.map((t) => t.name)).toContain("A");

      const fx4 = path.join(tmpDir, "fx-r27-g1-4.txt");
      const tools4 = mkControlledTools(fx4);
      const c4 = await crashAfterSettledBudgetBeforeDispatch({
        jDir: path.join(tmpDir, "j-r27-g1-4"),
        runId: "run-r27-g1-4",
        tools: [tools4.toolA, tools4.toolB, dummyC],
        strategy: searchStrat,
        toolCallName: "tool_search",
        rawArgsJson: JSON.stringify({
          query: "alpha",
          calls: [
            { name: "A", args: {} },
            { name: "B", args: {} },
          ],
        }),
      });
      const engCold4 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "bad-search-done" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: new FileTransactionalJournal({ rootDir: path.join(tmpDir, "j-r27-g1-4") }),
        defaultTools: [tools4.toolA, tools4.toolB, dummyC],
      });
      const hCold4 = await engCold4.resume("run-r27-g1-4", {
        toolVisibilityStrategy: searchStrat,
      });
      await c4.cleanupOldWriter();
      const term4 = await hCold4.waitForTerminal();
      await expect(fs.access(fx4)).rejects.toThrow();
      expect(term4.settlements[0]).toMatchObject({
        toolName: "tool_search",
        status: "error",
        isError: true,
      });

      // 1.5: B absent from Step 1 catalog, newly registered only on cold resume -> only `a` written, B is error!
      const fx5 = path.join(tmpDir, "fx-r27-g1-5.txt");
      const tools5 = mkControlledTools(fx5);
      const gateAllowAll = new DefaultPolicyGate({ allowedTools: ["A", "B", "run_tool_batch"] });
      const strat5 = createCodeModeOrchestrationStrategy({ policyGate: gateAllowAll });
      const c5 = await crashAfterSettledBudgetBeforeDispatch({
        jDir: path.join(tmpDir, "j-r27-g1-5"),
        runId: "run-r27-g1-5",
        tools: [tools5.toolA],
        policyGate: gateAllowAll,
        strategy: strat5,
        toolCallName: "run_tool_batch",
        rawArgsJson: JSON.stringify({
          calls: [
            { name: "A", args: {} },
            { name: "B", args: {} },
          ],
        }),
      });
      const engCold5 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "after-cold-b" } as const;
            yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: new FileTransactionalJournal({ rootDir: path.join(tmpDir, "j-r27-g1-5") }),
        defaultTools: [tools5.toolA, tools5.toolB],
      });
      const hCold5 = await engCold5.resume("run-r27-g1-5", {
        tools: [tools5.toolA, tools5.toolB],
        governance: { policyGate: gateAllowAll },
        toolVisibilityStrategy: strat5,
      });
      await c5.cleanupOldWriter();
      const term5 = await hCold5.waitForTerminal();
      expect(await fs.readFile(fx5, "utf8")).toBe("a");
      const parsed5 = JSON.parse(
        (term5.settlements[0]!.content[0] as { readonly text: string }).text,
      ) as { readonly results: readonly { readonly name: string; readonly status: string }[] };
      expect(parsed5.results).toMatchObject([
        { name: "A", status: "ok" },
        { name: "B", status: "error" },
      ]);
    }

    // ── Group 2 (P0): Cross-instance detachSubRun ignores unrelated default leases (external & built-in) on first commit & idempotent re-query ──
    {
      for (const mode of ["unrelated_external", "unrelated_builtin", "requery_unrelated"] as const) {
        const jDir = path.join(tmpDir, `j-r27-g2-${mode}`);
        const j1 = new FileTransactionalJournal({ rootDir: jDir });
        let releaseStreamHold!: () => void;
        const streamHold = new Promise<void>((r) => {
          releaseStreamHold = r;
        });
        let streamEntered = 0;
        let markBothEntered!: () => void;
        const bothEntered = new Promise<void>((r) => {
          markBothEntered = r;
        });
        const origRoot = new HierarchicalBudgetLease({
          leaseId: "original",
          hardBudget: true,
          maxTotalTokens: 500,
        });
        const engOwner = createAgentEngine({
          modelPort: {
            canContinue: () => false,
            countInputTokensUpperBound: () => 0,
            async *stream() {
              streamEntered += 1;
              if (streamEntered >= 2) markBothEntered();
              yield { type: "turn_start", frameSeq: 1 } as const;
              await streamHold;
              yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
            },
          },
          journal: j1,
        });
        const pId = `p-g2-${mode}`;
        const cId = `c-g2-${mode}`;
        const hP = await engOwner.open(
          pId,
          {
            target: TEST_TARGET,
            input: "parent",
            maxOutputTokens: 0,
            governance: { budgetLease: origRoot },
            limits: { maxSubRunDepth: 3, maxActiveSubRuns: 4 },
          },
          `in-${pId}`,
        );
        const hC = await engOwner.spawnSubRun!(
          pId,
          { runId: cId, input: "child", budgetSlice: { maxTotalTokens: 100 } },
          `in-${cId}`,
        );
        await bothEntered;

        const j2 = new FileTransactionalJournal({ rootDir: jDir });
        if (mode === "unrelated_external") {
          let extCalls = 0;
          const unrelatedExt: BudgetLease = {
            reserve: async () => {
              extCalls += 1;
              return { granted: true, reservedTokens: 0 };
            },
            settle: async () => {
              extCalls += 1;
            },
            releaseUndelivered: async () => {
              extCalls += 1;
            },
            snapshot: () => ({
              hardBudget: true,
              maxTotalTokens: 10,
              consumedTokens: 0,
              reservedPendingTokens: 0,
              consumedCostMicros: 0,
              reservedPendingCostMicros: 0,
            }),
          };
          const engOther = createAgentEngine({
            modelPort: makeScriptedModelPort([]).port,
            journal: j2,
            defaultGovernance: { budgetLease: unrelatedExt },
          });
          const rec = await engOther.detachSubRun!({
            transferId: `tr-${mode}`,
            parentRunId: pId,
            childRunId: cId,
            controllerId: "ctrl-g2",
            backgroundLimits: { maxTotalTokens: 60 },
          });
          expect(rec.detached).toBe(true);
          expect(rec.transferredTokens).toBe(60);
          expect(extCalls).toBe(0);
        } else if (mode === "unrelated_builtin") {
          const unrelatedSmall = new HierarchicalBudgetLease({
            leaseId: "unrelated",
            hardBudget: true,
            maxTotalTokens: 10,
          });
          const engOther = createAgentEngine({
            modelPort: makeScriptedModelPort([]).port,
            journal: j2,
            defaultGovernance: { budgetLease: unrelatedSmall },
          });
          const rec = await engOther.detachSubRun!({
            transferId: `tr-${mode}`,
            parentRunId: pId,
            childRunId: cId,
            controllerId: "ctrl-g2",
            backgroundLimits: { maxTotalTokens: 60 },
          });
          expect(rec.detached).toBe(true);
          expect(rec.transferredTokens).toBe(60);
          const checkUnrelated = await unrelatedSmall.reserve({
            runId: "other-run",
            attemptId: "other-att",
            estimatedInputTokens: 1,
            effectiveMaxOutputTokens: 0,
            pricingKnown: false,
          });
          expect(checkUnrelated.granted).toBe(true);
        } else {
          const engPlain = createAgentEngine({
            modelPort: makeScriptedModelPort([]).port,
            journal: j2,
          });
          const firstRec = await engPlain.detachSubRun!({
            transferId: `tr-${mode}`,
            parentRunId: pId,
            childRunId: cId,
            controllerId: "ctrl-g2",
            backgroundLimits: { maxTotalTokens: 60 },
          });
          expect(firstRec.transferredTokens).toBe(60);
          await expect(
            engPlain.detachSubRun!({
              transferId: `tr-${mode}`,
              parentRunId: pId,
              childRunId: cId,
              controllerId: "ctrl-g2",
              backgroundLimits: { maxTotalTokens: 50 },
            }),
          ).rejects.toThrow(IdempotencyConflictError);

          const unrelatedRequery = new HierarchicalBudgetLease({
            leaseId: "unrelated",
            hardBudget: true,
            maxTotalTokens: 10,
          });
          const engRequery = createAgentEngine({
            modelPort: makeScriptedModelPort([]).port,
            journal: new FileTransactionalJournal({ rootDir: jDir }),
            defaultGovernance: { budgetLease: unrelatedRequery },
          });
          const retryRec = await engRequery.detachSubRun!({
            transferId: `tr-${mode}`,
            parentRunId: pId,
            childRunId: cId,
            controllerId: "ctrl-g2",
            backgroundLimits: { maxTotalTokens: 60 },
          });
          expect(retryRec.transferredTokens).toBe(60);
          const checkUnrelated = await unrelatedRequery.reserve({
            runId: "other-run-2",
            attemptId: "other-att-2",
            estimatedInputTokens: 1,
            effectiveMaxOutputTokens: 0,
            pricingKnown: false,
          });
          expect(checkUnrelated.granted).toBe(true);
        }

        releaseStreamHold();
        await Promise.allSettled([hP.waitForTerminal(), hC.waitForTerminal()]);
      }
    }

    // ── Group 3 (P1): Built-in shared root crash after settleSharedRootBudget, external non-auth conservative exceed, and settle throw preserving usage/output ──
    {
      // 3.1: Crash after the joint root settlement and turn checkpoint, before the run records its payment receipt.
      const jDir31 = path.join(tmpDir, "j-r27-g3-1");
      const fx31 = path.join(tmpDir, "fx-r27-g3-1.txt");
      const tools31 = mkControlledTools(fx31);
      const baseJ31 = new FileTransactionalJournal({ rootDir: jDir31 });
      let markRootSettled!: () => void;
      const rootSettled = new Promise<void>((r) => {
        markRootSettled = r;
      });
      let releaseRootHold!: () => void;
      const rootHold = new Promise<void>((r) => {
        releaseRootHold = r;
      });
      const proxyJ31 = new Proxy(baseJ31, {
        get(target, prop, receiver) {
          if (prop === "commitMultiRun") {
            return async (ops: Parameters<FileTransactionalJournal["commitMultiRun"]>[0]) => {
              await target.commitMultiRun(ops);
              const turn = ops.find(op => op.runId === "run-r27-g3-1")?.entries.find(e => e.kind === "in_flight_turn");
              const id = turn?.state?.attemptId;
              if (id && ops.some(op =>
                typeof op.runId === "object" && op.runId.coordinationId === "__coord__:root:root" &&
                op.entries.some(e => e.kind === "coordination_state" &&
                  (e.doc.attempts as Record<string, { status?: string }> | undefined)?.[id]?.status === "settled"))) {
                markRootSettled();
                await rootHold;
              }
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const sharedRoot31 = new HierarchicalBudgetLease({
        leaseId: "root",
        hardBudget: true,
        maxTotalTokens: 1000,
      });
      const eng31a = createAgentEngine({
        modelPort: {
          canContinue: () => false,
          countInputTokensUpperBound: () => 20,
          async *stream() {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: "pc-a",
              name: "A",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "pc-a",
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: "pc-a",
            } as const;
            yield {
              type: "tool_call_start",
              frameSeq: 5,
              sourceIndex: 1,
              providerCallId: "pc-b",
              name: "B",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 6,
              sourceIndex: 1,
              providerCallId: "pc-b",
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 7,
              sourceIndex: 1,
              providerCallId: "pc-b",
            } as const;
            yield {
              type: "turn_end",
              frameSeq: 8,
              stopReason: "tool_use",
              usage: {
                totalInputTokens: 10,
                uncachedInputTokens: 10,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 7,
                authoritative: true,
              },
            } as const;
          },
        },
        journal: proxyJ31,
        autoResumeParked: false,
      });
      const h31a = await eng31a.open(
        "run-r27-g3-1",
        {
          target: TEST_TARGET,
          input: "go",
          maxOutputTokens: 32,
          tools: [tools31.toolA, tools31.toolB],
          governance: { budgetLease: sharedRoot31 },
        },
        "in-g3-1",
      );
      await rootSettled;
      await baseJ31.compactRun("run-r27-g3-1");

      let coldStep2Calls = 0;
      const eng31b = createAgentEngine({
        modelPort: {
          canContinue: () => false,
          countInputTokensUpperBound: () => 20,
          async *stream() {
            coldStep2Calls += 1;
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
          },
        },
        journal: new FileTransactionalJournal({ rootDir: jDir31 }),
        defaultTools: [tools31.toolA, tools31.toolB],
      });
      const h31b = await eng31b.resume("run-r27-g3-1", {
        tools: [tools31.toolA, tools31.toolB],
      });
      releaseRootHold();
      await h31a.waitForTerminal().catch(() => undefined);
      const term31 = await h31b.waitForTerminal();
      expect(await fs.readFile(fx31, "utf8")).toBe("ab");
      expect(coldStep2Calls).toBe(1);
      expect(term31.status).toBe("completed");
      expect(term31.usage.totalInputTokens + term31.usage.outputTokens).toBe(17);

      // 3.2: External budget, non-authoritative usage, killed after pre-settle `in_flight_turn` before `settle` -> conservative settle hits 501/500 -> limit_exceeded, 0 writes!
      const jDir32 = path.join(tmpDir, "j-r27-g3-2");
      const fx32 = path.join(tmpDir, "fx-r27-g3-2.txt");
      const tools32 = mkControlledTools(fx32);
      const baseJ32 = new FileTransactionalJournal({ rootDir: jDir32 });
      let markPreAnchor!: () => void;
      const preAnchorWritten = new Promise<void>((r) => {
        markPreAnchor = r;
      });
      let releasePreAnchor!: () => void;
      const holdPreAnchor = new Promise<void>((r) => {
        releasePreAnchor = r;
      });
      let paused32 = false;
      const proxyJ32 = new Proxy(baseJ32, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              const res = await target.append(rId, expVer, ep, entries);
              if (
                !paused32 &&
                rId === "run-r27-g3-2" &&
                entries.some(
                  (e) => e.kind === "in_flight_turn" && e.state?.mutationsUnlocked === false,
                )
              ) {
                paused32 = true;
                markPreAnchor();
                await holdPreAnchor;
                throw new Error("simulated process exit after pre-settle in_flight_turn");
              }
              return res;
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      let settledOnExt32 = 0;
      let missingUsageFlags32: boolean[] = [];
      const extLease32: BudgetLease = {
        reserve: async () => ({ granted: true, reservedTokens: 50 }),
        settle: async (inp) => {
          settledOnExt32 += 1;
          missingUsageFlags32.push(Boolean(inp.terminalUsageMissing));
        },
        releaseUndelivered: async () => undefined,
        snapshot: () => ({
          hardBudget: true,
          maxTotalTokens: 500,
          consumedTokens: settledOnExt32 > 0 ? 501 : 0,
          reservedPendingTokens: 0,
          consumedCostMicros: 0,
          reservedPendingCostMicros: 0,
        }),
      };
      const eng32a = createAgentEngine({
        modelPort: metered([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: "pc-32a",
              name: "A",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "pc-32a",
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: "pc-32a",
            } as const;
            yield {
              type: "turn_end",
              frameSeq: 5,
              stopReason: "tool_use",
              usage: {
                totalInputTokens: 10,
                uncachedInputTokens: 10,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 7,
                authoritative: false,
              },
            } as const;
          },
        ]),
        journal: proxyJ32,
      });
      const h32a = await eng32a.open(
        "run-r27-g3-2",
        {
          target: TEST_TARGET,
          input: "go",
          maxOutputTokens: 32,
          tools: [tools32.toolA, tools32.toolB],
          governance: { budgetLease: extLease32 },
        },
        "in-g3-2",
      );
      await preAnchorWritten;
      expect(settledOnExt32).toBe(0);

      const eng32b = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir32 }),
        defaultTools: [tools32.toolA, tools32.toolB],
      });
      const h32b = await eng32b.resume("run-r27-g3-2", {
        tools: [tools32.toolA, tools32.toolB],
        governance: { budgetLease: extLease32 },
      });
      releasePreAnchor();
      await h32a.waitForTerminal().catch(() => undefined);
      const term32 = await h32b.waitForTerminal();
      await expect(fs.access(fx32)).rejects.toThrow();
      expect(settledOnExt32).toBe(1);
      expect(missingUsageFlags32).toEqual([true]);
      expect(term32.status).toBe("limit_exceeded");

      // 3.3: External `budgetLease.settle` throws after receiving authoritative 17 -> preserves reserved responsibility + usage 17 + closed output!
      const jDir33 = path.join(tmpDir, "j-r27-g3-3");
      const j33 = new FileTransactionalJournal({ rootDir: jDir33 });
      const bills: string[] = [];
      const throwingExtLease: BudgetLease = {
        authorityId: "r27-payment",
        reserve: async () => ({ granted: true, reservedTokens: 50 }),
        settle: async bill => {
          bills.push(bill.attemptId);
          if (bills.length === 1) throw new Error("remote settle ack lost");
        },
        releaseUndelivered: async () => undefined,
        snapshot: () => ({
          hardBudget: true,
          maxTotalTokens: 500,
          consumedTokens: 0,
          reservedPendingTokens: 50,
          consumedCostMicros: 0,
          reservedPendingCostMicros: 0,
        }),
      };
      const eng33 = createAgentEngine({
        modelPort: metered([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "closed-answer" } as const;
            yield {
              type: "turn_end",
              frameSeq: 3,
              stopReason: "end_turn",
              usage: {
                totalInputTokens: 10,
                uncachedInputTokens: 10,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 7,
                authoritative: true,
              },
            } as const;
          },
        ]),
        journal: j33,
      });
      const term33 = await (
        await eng33.open(
          "run-r27-g3-3",
          {
            target: TEST_TARGET,
            input: "go",
            maxOutputTokens: 32,
            governance: { budgetLease: throwingExtLease },
          },
          "in-g3-3",
        )
      ).waitForTerminal();
      expect(term33.status).toBe("failed");
      expect(term33.finalOutputText).toBe("closed-answer");
      expect(term33.usage.totalInputTokens + term33.usage.outputTokens).toBe(17);
      await j33.compactRun("run-r27-g3-3");
      const snap33 = await j33.snapshot("run-r27-g3-3");
      // The billed amount replaces the estimate even while the external receipt is missing.
      const debt = Object.values(snap33!.budgetIntents ?? {})[0]!;
      expect(debt).toMatchObject({
        status: "reserved", estimatedInputTokens: 50, reservedTokens: 17, actualTokens: 17, paymentPending: true,
        paymentBasis: { usage: { totalInputTokens: 10, outputTokens: 7, authoritative: true }, terminalUsageMissing: false },
      });
      expect(snap33!.items.some((i) => i.kind === "assistant_turn")).toBe(true);
      expect(bills).toEqual([debt.attemptId]);
      for (let i = 0; i < 2; i++) {
        const peer = createAgentEngine({ journal: new FileTransactionalJournal({ rootDir: jDir33 }),
          modelPort: makeScriptedModelPort([]).port });
        const handle = await peer.resume("run-r27-g3-3", { governance: { budgetLease: throwingExtLease } });
        expect(await handle.waitForTerminal()).toEqual(term33);
        const paid = (await j33.snapshot("run-r27-g3-3"))!.budgetIntents![debt.attemptId]!;
        expect(paid.paymentPending).toBeUndefined();
        expect(paid).toMatchObject({ status: "settled", actualTokens: 17 });
        expect(bills).toEqual([debt.attemptId, debt.attemptId]);
      }
    }

    // ── Group 4 (P1): Cold-resume failure pairing on A+B (`A` EIO, `B` EIO, `B` resolveResources throw) & parked batch leaf writeReceipt preservation ──
    {
      for (const failKind of ["a_eio", "b_eio", "b_resolve"] as const) {
        const jDir4 = path.join(tmpDir, `j-r27-g4-${failKind}`);
        const fx4 = path.join(tmpDir, `fx-r27-g4-${failKind}.txt`);
        let throwBRes = false;
        const toolA4: EngineToolSpec = {
          name: "A",
          schema: { type: "object", properties: {} },
          effectClass: "stateful_local",
          conflictDomain: "d4a",
          resolveResources: () => ["res:4a"],
          async execute() {
            await fs.appendFile(fx4, "a", "utf8");
            return "ok-a";
          },
        };
        const toolB4: EngineToolSpec = {
          name: "B",
          schema: { type: "object", properties: {} },
          effectClass: "stateful_local",
          conflictDomain: "d4b",
          resolveResources: () => {
            if (throwBRes) throw new Error("B resolveResources boom");
            return ["res:4b"];
          },
          async execute() {
            await fs.appendFile(fx4, "b", "utf8");
            return "ok-b";
          },
        };
        const baseJ4 = new FileTransactionalJournal({ rootDir: jDir4 });
        let markUnlocked4!: () => void;
        const unlocked4 = new Promise<void>((r) => {
          markUnlocked4 = r;
        });
        let releaseHold4!: () => void;
        const hold4 = new Promise<void>((r) => {
          releaseHold4 = r;
        });
        let paused4 = false;
        const proxyJ4a = new Proxy(baseJ4, {
          get(target, prop, receiver) {
            if (prop === "append") {
              return async (
                rId: string,
                expVer: number,
                ep: number,
                entries: readonly JournalRecord["entry"][],
              ) => {
                const res = await target.append(rId, expVer, ep, entries);
                if (
                  !paused4 &&
                  rId === `run-g4-${failKind}` &&
                  entries.some(
                    (e) => e.kind === "in_flight_turn" && e.state?.mutationsUnlocked === true,
                  )
                ) {
                  paused4 = true;
                  markUnlocked4();
                  await hold4;
                }
                return res;
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
        const eng4a = createAgentEngine({
          modelPort: makeScriptedModelPort([
            async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "pc4a",
                name: "A",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "pc4a",
                argsFragment: "{}",
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "pc4a",
              } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 5,
                sourceIndex: 1,
                providerCallId: "pc4b",
                name: "B",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 6,
                sourceIndex: 1,
                providerCallId: "pc4b",
                argsFragment: "{}",
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 7,
                sourceIndex: 1,
                providerCallId: "pc4b",
              } as const;
              yield { type: "turn_end", frameSeq: 8, stopReason: "tool_use" } as const;
            },
          ]).port,
          journal: proxyJ4a,
        });
        const h4a = await eng4a.open(
          `run-g4-${failKind}`,
          { target: TEST_TARGET, input: "go", maxOutputTokens: 32, tools: [toolA4, toolB4] },
          `in-g4-${failKind}`,
        );
        await unlocked4;

        throwBRes = failKind === "b_resolve";
        const coldBaseJ4 = new FileTransactionalJournal({ rootDir: jDir4 });
        let injectedOnce4 = false;
        const proxyColdJ4 = new Proxy(coldBaseJ4, {
          get(target, prop, receiver) {
            if (prop === "append") {
              return async (
                rId: string,
                expVer: number,
                ep: number,
                entries: readonly JournalRecord["entry"][],
              ) => {
                if (
                  !injectedOnce4 &&
                  ((failKind === "a_eio" &&
                    entries.some((e) => e.kind === "dispatch_intent" && e.toolName === "A")) ||
                    (failKind === "b_eio" &&
                      entries.some((e) => e.kind === "dispatch_intent" && e.toolName === "B")))
                ) {
                  injectedOnce4 = true;
                  throw new Error(`injected-${failKind}`);
                }
                return target.append(rId, expVer, ep, entries);
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
        const eng4b = createAgentEngine({
          modelPort: makeScriptedModelPort([]).port,
          journal: proxyColdJ4,
          defaultTools: [toolA4, toolB4],
        });
        const h4b = await eng4b.resume(`run-g4-${failKind}`, { tools: [toolA4, toolB4] });
        releaseHold4();
        await h4a.waitForTerminal().catch(() => undefined);
        const term4 = await h4b.waitForTerminal();
        expect(term4.status).toBe("failed");
        await coldBaseJ4.compactRun(`run-g4-${failKind}`);
        const snap4 = await coldBaseJ4.snapshot(`run-g4-${failKind}`);
        const setts4 = snap4!.items.filter((i) => i.kind === "tool_settlement");
        expect(setts4).toHaveLength(2);
        if (failKind === "a_eio") {
          await expect(fs.access(fx4)).rejects.toThrow();
          expect(setts4.map((s) => ({ name: s.toolName, status: s.status }))).toEqual([
            { name: "A", status: "error" },
            { name: "B", status: "cancelled" },
          ]);
        } else {
          expect(await fs.readFile(fx4, "utf8")).toBe("a");
          expect(setts4.map((s) => ({ name: s.toolName, status: s.status }))).toEqual([
            { name: "A", status: "ok" },
            { name: "B", status: "error" },
          ]);
        }
      }

      // 4B: Parked batch approval on A -> cold approve A (returns writeReceipt) -> B dispatch_intent first write fails -> A's tool_settled + writeReceipt preserved!
      const jDir4b = path.join(tmpDir, "j-r27-g4-batch-receipt");
      const fx4b = path.join(tmpDir, "fx-r27-g4-batch.txt");
      const tools4b = mkControlledTools(fx4b);
      let reqApp4b = true;
      const gate4b: PolicyGate = {
        async authorize(ctx) {
          if (ctx.toolName === "A" && reqApp4b) {
            return {
              decision: "require_approval",
              policyRev: "p1",
              ticket: {
                requestId: "req-4b-a",
                toolName: "A",
                targetResources: ctx.targetResources,
                effectClass: ctx.effectClass,
                argsDigest: ctx.argsDigest,
                deadlineMs: Date.now() + 60_000,
              },
            };
          }
          return { decision: "allow", policyRev: "p1" };
        },
        reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
      };
      const baseJ4b = new FileTransactionalJournal({ rootDir: jDir4b });
      const strat4b = createCodeModeOrchestrationStrategy({ policyGate: gate4b });
      const eng4b1 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: "pc-4b",
              name: "run_tool_batch",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "pc-4b",
              argsFragment: JSON.stringify({
                calls: [
                  { name: "A", args: {} },
                  { name: "B", args: {} },
                ],
              }),
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: "pc-4b",
            } as const;
            yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
          },
        ]).port,
        journal: baseJ4b,
        autoResumeParked: false,
      });
      await eng4b1.open(
        "run-g4-batch-receipt",
        {
          target: TEST_TARGET,
          input: "go",
          maxOutputTokens: 32,
          tools: [tools4b.toolA, tools4b.toolB],
          governance: { policyGate: gate4b },
          toolVisibilityStrategy: strat4b,
        },
        "in-g4-batch",
      );
      for (let i = 0; i < 120; i++) {
        if ((await baseJ4b.snapshot("run-g4-batch-receipt"))?.parked && eng4b1.getActiveDriverCount!() === 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      reqApp4b = false;
      const coldJ4b = new FileTransactionalJournal({ rootDir: jDir4b });
      let failBOnce4b = true;
      const proxyColdJ4b = new Proxy(coldJ4b, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              if (
                failBOnce4b &&
                entries.some((e) => e.kind === "dispatch_intent" && e.toolName === "B")
              ) {
                failBOnce4b = false;
                throw new Error("B dispatch_intent EIO");
              }
              return target.append(rId, expVer, ep, entries);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const eng4b2 = createAgentEngine({
        modelPort: makeScriptedModelPort([]).port,
        journal: proxyColdJ4b,
        defaultTools: [tools4b.toolA, tools4b.toolB],
        autoResumeParked: false,
      });
      await eng4b2.submit("run-g4-batch-receipt", "cmd-4b-a", {
        type: "approval_decision",
        requestId: "req-4b-a",
        approved: true,
      });
      const term4b = await (
        await eng4b2.resume("run-g4-batch-receipt", {
          governance: { policyGate: gate4b },
          toolVisibilityStrategy: strat4b,
        })
      ).waitForTerminal();
      expect(term4b.status).toBe("failed");
      expect(await fs.readFile(fx4b, "utf8")).toBe("a");
      await coldJ4b.compactRun("run-g4-batch-receipt");
      const snap4b = await coldJ4b.snapshot("run-g4-batch-receipt");
      const toolSettledFacts = snap4b!.facts.filter(
        (f): f is Extract<FactEvent, { readonly type: "tool_settled" }> => f.type === "tool_settled",
      );
      expect(toolSettledFacts).toHaveLength(3);
      expect(toolSettledFacts[0]?.settlement).toMatchObject({
        toolName: "A",
        status: "ok",
        writeReceipt: { target: "res:r27-a", committed: true },
      });
      expect(toolSettledFacts[1]?.settlement).toMatchObject({
        toolName: "B",
        status: "error",
        notStartedReason: "dispatch_failed",
      });
      expect(toolSettledFacts[2]?.settlement).toMatchObject({
        toolName: "run_tool_batch",
        status: "error",
      });
    }

    // ── Group 5 (P1): Natural `end_turn` crash between `assistant_turn` and `run_terminal` (with & without queued input), and empty-text turn vs `afterTextOnlyTurn` ──
    {
      for (const withPendingInput of [false, true] as const) {
        const jDir5a = path.join(tmpDir, `j-r27-g5a-${String(withPendingInput)}`);
        const baseJ5a = new FileTransactionalJournal({ rootDir: jDir5a });
        let markTurnCommitted!: () => void;
        const turnCommitted = new Promise<void>((r) => {
          markTurnCommitted = r;
        });
        let releaseHold5a!: () => void;
        const hold5a = new Promise<void>((r) => {
          releaseHold5a = r;
        });
        let paused5a = false;
        const proxyJ5a = new Proxy(baseJ5a, {
          get(target, prop, receiver) {
            if (prop === "append") {
              return async (
                rId: string,
                expVer: number,
                ep: number,
                entries: readonly JournalRecord["entry"][],
              ) => {
                const res = await target.append(rId, expVer, ep, entries);
                if (
                  !paused5a &&
                  entries.some((e) => e.kind === "canonical" && e.item.kind === "assistant_turn")
                ) {
                  paused5a = true;
                  markTurnCommitted();
                  await hold5a;
                }
                return res;
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
        const runId5a = `run-g5a-${String(withPendingInput)}`;
        const eng5a1 = createAgentEngine({
          modelPort: makeScriptedModelPort([
            async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "final" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: 10,
                  uncachedInputTokens: 10,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 7,
                  authoritative: true,
                },
              } as const;
            },
          ]).port,
          journal: proxyJ5a,
        });
        const h5a1 = await eng5a1.open(
          runId5a,
          { target: TEST_TARGET, input: "hello", maxOutputTokens: 32 },
          `in-${runId5a}`,
        );
        await turnCommitted;
        const coldJ5a = new FileTransactionalJournal({ rootDir: jDir5a });
        if (withPendingInput) {
          const submitter = createAgentEngine({
            modelPort: makeScriptedModelPort([]).port,
            journal: coldJ5a,
            autoResumeParked: false,
          });
          await submitter.submit(runId5a, "cmd-followup-5a", {
            type: "append_input",
            parts: [{ type: "text", text: "follow-up" }],
          });
        }
        await coldJ5a.compactRun(runId5a);

        let coldModelCalls = 0;
        const eng5a2 = createAgentEngine({
          modelPort: makeScriptedModelPort([
            async function* () {
              coldModelCalls += 1;
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "replacement" } as const;
              yield {
                type: "turn_end",
                frameSeq: 3,
                stopReason: "end_turn",
                usage: {
                  totalInputTokens: 3,
                  uncachedInputTokens: 3,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 3,
                  authoritative: true,
                },
              } as const;
            },
          ]).port,
          journal: new FileTransactionalJournal({ rootDir: jDir5a }),
        });
        const h5a2 = await eng5a2.resume(runId5a);
        releaseHold5a();
        await h5a1.waitForTerminal().catch(() => undefined);
        const term5a = await h5a2.waitForTerminal();
        if (!withPendingInput) {
          expect(coldModelCalls).toBe(0);
          expect(term5a.finalOutputText).toBe("final");
          expect(term5a.usage.totalInputTokens + term5a.usage.outputTokens).toBe(17);
        } else {
          expect(coldModelCalls).toBe(1);
          expect(term5a.finalOutputText).toBe("replacement");
          expect(term5a.usage.totalInputTokens + term5a.usage.outputTokens).toBe(23);
        }
      }

      // 5B: Step 1 outputs text "alpha" + tool A; Step 2 is empty-text natural end_turn with external budget -> killed after Step 2 budget settle -> cold resume MUST NOT feed "alpha" to `afterTextOnlyTurn`!
      const jDir5b = path.join(tmpDir, "j-r27-g5b");
      const fx5b = path.join(tmpDir, "fx-r27-g5b.txt");
      const tools5b = mkControlledTools(fx5b);
      const baseJ5b = new FileTransactionalJournal({ rootDir: jDir5b });
      let step2Settled!: () => void;
      const waitStep2Settled = new Promise<void>((r) => {
        step2Settled = r;
      });
      let release5b!: () => void;
      const hold5b = new Promise<void>((r) => {
        release5b = r;
      });
      let settledCount5b = 0;
      const proxyJ5b = new Proxy(baseJ5b, {
        get(target, prop, receiver) {
          if (prop === "append") {
            return async (
              rId: string,
              expVer: number,
              ep: number,
              entries: readonly JournalRecord["entry"][],
            ) => {
              const res = await target.append(rId, expVer, ep, entries);
              if (entries.some((e) => e.kind === "budget_intent" && e.status === "settled")) {
                settledCount5b += 1;
                if (settledCount5b === 2) {
                  step2Settled();
                  await hold5b;
                }
              }
              return res;
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const extLease5b: BudgetLease = {
        reserve: async () => ({ granted: true, reservedTokens: 30 }),
        settle: async () => undefined,
        releaseUndelivered: async () => undefined,
        snapshot: () => ({
          hardBudget: true,
          maxTotalTokens: 1000,
          consumedTokens: 0,
          reservedPendingTokens: 0,
          consumedCostMicros: 0,
          reservedPendingCostMicros: 0,
        }),
      };
      const repairTransform = {
        id: "r27-repair-5b",
        afterTextOnlyTurn: async ({ text }: { readonly text: string }) =>
          text === "alpha" ? [{ name: "B", args: {} }] : undefined,
      };
      const eng5b1 = createAgentEngine({
        modelPort: metered([
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "text_delta", frameSeq: 2, text: "alpha" } as const;
            yield {
              type: "tool_call_start",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: "pc5b-a",
              name: "A",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: "pc5b-a",
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 5,
              sourceIndex: 0,
              providerCallId: "pc5b-a",
            } as const;
            yield {
              type: "turn_end",
              frameSeq: 6,
              stopReason: "tool_use",
              usage: {
                totalInputTokens: 5,
                uncachedInputTokens: 5,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 5,
                authoritative: true,
              },
            } as const;
          },
          async function* () {
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield {
              type: "turn_end",
              frameSeq: 2,
              stopReason: "end_turn",
              usage: {
                totalInputTokens: 4,
                uncachedInputTokens: 4,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 3,
                authoritative: true,
              },
            } as const;
          },
        ]),
        journal: proxyJ5b,
      });
      const h5b1 = await eng5b1.open(
        "run-g5b",
        {
          target: TEST_TARGET,
          input: "go",
          maxOutputTokens: 32,
          tools: [tools5b.toolA, tools5b.toolB],
          governance: { budgetLease: extLease5b },
          contextTransform: repairTransform,
        },
        "in-g5b",
      );
      await waitStep2Settled;

      let extraStep3Calls = 0;
      const eng5b2 = createAgentEngine({
        modelPort: makeScriptedModelPort([
          async function* () {
            extraStep3Calls += 1;
            yield { type: "turn_start", frameSeq: 1 } as const;
            yield { type: "turn_end", frameSeq: 2, stopReason: "end_turn" } as const;
          },
        ]).port,
        journal: new FileTransactionalJournal({ rootDir: jDir5b }),
        defaultTools: [tools5b.toolA, tools5b.toolB],
      });
      const h5b2 = await eng5b2.resume("run-g5b", {
        tools: [tools5b.toolA, tools5b.toolB],
        governance: { budgetLease: extLease5b },
        contextTransform: repairTransform,
      });
      release5b();
      await h5b1.waitForTerminal().catch(() => undefined);
      const term5b = await h5b2.waitForTerminal();
      expect(await fs.readFile(fx5b, "utf8")).toBe("a");
      expect(extraStep3Calls).toBe(0);
      expect(term5b.status).toBe("completed");
      // The first turn's draft is preserved in history, never substituted for the empty closing reply.
      const replies = (await baseJ5b.snapshot("run-g5b"))!.items.filter(item => item.kind === "assistant_turn");
      expect(replies).toHaveLength(2);
      expect(replies[0]!.blocks).toContainEqual(expect.objectContaining({ type: "text", text: "alpha" }));
      expect(replies[1]!.blocks.some(block => block.type === "text" && block.text.length > 0)).toBe(false);
      expect(term5b.finalOutputText).toBe("");
    }
  }, 60_000);

  it("R28: historical pure_read liability, approved batch admission, same-root sibling scope isolation, live hard-budget gate, outer wrapper crash/terminate continuity, and double-crash settle failure persistence", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "zx-u2-r28-"));
    const waitForCondition = async (
      fn: () => Promise<boolean>,
      timeoutMs = 5_000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error("Timed out waiting for condition");
    };
    const allowAllAB = new DefaultPolicyGate({
      allowedTools: ["run_tool_batch", "A", "B"],
    });

    try {
      const mkWriterTools = (fxPath: string) => {
        const toolA: EngineToolSpec = {
          name: "A",
          version: "1.0.0",
          effectClass: "stateful_local",
          conflictDomain: "dom-a",
          schema: { type: "object", properties: {}, additionalProperties: false },
          resolveResources: () => ["file:dom-a"],
          execute: async () => {
            await fs.appendFile(fxPath, "a", "utf8");
            return "ok-a";
          },
        };
        const toolB: EngineToolSpec = {
          name: "B",
          version: "1.0.0",
          effectClass: "stateful_local",
          conflictDomain: "dom-b",
          schema: { type: "object", properties: {}, additionalProperties: false },
          resolveResources: () => ["file:dom-b"],
          execute: async () => {
            await fs.appendFile(fxPath, "b", "utf8");
            return "ok-b";
          },
        };
        return { toolA, toolB };
      };

      const mkUsage = (inp: number, out: number) => ({
        totalInputTokens: inp,
        uncachedInputTokens: inp,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: out,
        authoritative: true,
      });

      const mkTwoCallStream = (batchMode: boolean, callPrefix: string) =>
        async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          if (batchMode) {
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: `${callPrefix}-batch`,
              name: "run_tool_batch",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: `${callPrefix}-batch`,
              argsFragment: JSON.stringify({
                calls: [
                  { name: "A", args: {} },
                  { name: "B", args: {} },
                ],
              }),
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: `${callPrefix}-batch`,
            } as const;
            yield {
              type: "turn_end",
              frameSeq: 5,
              stopReason: "tool_use",
              usage: mkUsage(10, 7),
            } as const;
          } else {
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: `${callPrefix}-a`,
              name: "A",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 3,
              sourceIndex: 0,
              providerCallId: `${callPrefix}-a`,
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 4,
              sourceIndex: 0,
              providerCallId: `${callPrefix}-a`,
            } as const;
            yield {
              type: "tool_call_start",
              frameSeq: 5,
              sourceIndex: 1,
              providerCallId: `${callPrefix}-b`,
              name: "B",
            } as const;
            yield {
              type: "tool_call_delta",
              frameSeq: 6,
              sourceIndex: 1,
              providerCallId: `${callPrefix}-b`,
              argsFragment: "{}",
            } as const;
            yield {
              type: "tool_call_end",
              frameSeq: 7,
              sourceIndex: 1,
              providerCallId: `${callPrefix}-b`,
            } as const;
            yield {
              type: "turn_end",
              frameSeq: 8,
              stopReason: "tool_use",
              usage: mkUsage(10, 7),
            } as const;
          }
        };

      const mkDoneStream = (text: string, onCall?: () => void) =>
        async function* () {
          onCall?.();
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text } as const;
          yield {
            type: "turn_end",
            frameSeq: 3,
            stopReason: "end_turn",
            usage: mkUsage(4, 3),
          } as const;
        };

      // ── Group 1: Historical stateful_local write + cancel + cold restart with v2 pure_read MUST keep uncertain & writer lock 1 -> 1 ──
      for (const batchMode of [false, true]) {
        const jDir = path.join(tmpDir, `g1-${batchMode ? "batch" : "top"}`);
        const fx = path.join(tmpDir, `g1-${batchMode ? "batch" : "top"}.txt`);
        const runId = `r28-g1-${batchMode ? "batch" : "top"}`;
        let wroteA!: () => void;
        const waitWroteA = new Promise<void>((r) => {
          wroteA = r;
        });
        let releaseHang!: () => void;
        const hangA = new Promise<void>((r) => {
          releaseHang = r;
        });
        const toolAv1: EngineToolSpec = {
          name: "A",
          version: "1.0.0",
          effectClass: "stateful_local",
          conflictDomain: "dom-a",
          schema: { type: "object", properties: {}, additionalProperties: false },
          resolveResources: () => ["file:dom-a"],
          reconcile: async () => ({ state: "unknown", writerStopped: false }),
          execute: async () => {
            await fs.appendFile(fx, "a", "utf8");
            wroteA();
            await hangA;
            return "late-a";
          },
        };
        const toolB: EngineToolSpec = {
          ...mkWriterTools(fx).toolB,
          conflictDomain: "dom-a",
          resolveResources: () => ["file:dom-a"],
        };
        const strat = batchMode
          ? createCodeModeOrchestrationStrategy({
              policyGate: allowAllAB,
              maxNestedCallsPerBatch: 2,
            })
          : undefined;
        const j1 = new FileTransactionalJournal({ rootDir: jDir });
        const eng1 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkTwoCallStream(batchMode, "g1")]).port,
          journal: j1,
          autoResumeParked: false,
        });
        const h1 = await eng1.open(
          runId,
          {
            target: TEST_TARGET,
            input: "go",
            maxOutputTokens: 32,
            tools: [toolAv1, toolB],
            governance: { policyGate: allowAllAB },
            ...(strat ? { toolVisibilityStrategy: strat } : {}),
          },
          `in-${runId}`,
        );
        await waitWroteA;
        const preWriters = await j1.listUnverifiedWritersInDomain("dom-a");
        expect(preWriters.length).toBe(1);

        const cancelSubmitter = createAgentEngine({
          modelPort: makeScriptedModelPort([]).port,
          journal: new FileTransactionalJournal({ rootDir: jDir }),
          autoResumeParked: false,
        });
        const cRec = await cancelSubmitter.submit(runId, `cmd-cancel-${runId}`, {
          type: "cancel",
          reason: "user cancel",
        });
        expect(["accepted_in_run", "consumed"]).toContain(cRec.status);

        const toolAv2PureRead: EngineToolSpec = {
          name: "A",
          version: "2.0.0",
          effectClass: "pure_read",
          conflictDomain: "dom-a",
          schema: { type: "object", properties: {}, additionalProperties: false },
          resolveResources: () => ["file:dom-a"],
          reconcile: async () => ({ state: "unknown", writerStopped: false }),
          execute: async () => "pure-read-v2",
        };
        const j2 = new FileTransactionalJournal({ rootDir: jDir });
        const eng2 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkDoneStream("never")]).port,
          journal: j2,
        });
        const h2 = await eng2.resume(runId, {
          tools: [toolAv2PureRead, toolB],
          governance: { policyGate: allowAllAB },
          ...(strat ? { toolVisibilityStrategy: strat } : {}),
        });
        const term2 = await h2.waitForTerminal();
        const j3 = new FileTransactionalJournal({ rootDir: jDir });
        // The original writer is still live. A replacement declaration and
        // compaction cannot certify its retirement. Its later return can.
        try {
          expect(await fs.readFile(fx, "utf8")).toBe("a");
          expect(term2.status).toBe("uncertain");
          expect(term2.cancelAccepted).toBe(true);
          expect(term2.unconfirmedEffects.length).toBe(1);
          expect(term2.unconfirmedEffects[0]?.toolName).toBe("A");
          const postWriters = await j2.listUnverifiedWritersInDomain("dom-a");
          expect(postWriters.length).toBe(1);

          await j2.compactRun(runId);
          const snapAfterCompact = await j3.snapshot(runId);
          expect(snapAfterCompact?.terminal?.status).toBe("uncertain");
          expect(snapAfterCompact?.terminal?.cancelAccepted).toBe(true);
          expect(snapAfterCompact?.terminal?.unconfirmedEffects.length).toBe(1);
          expect((await j3.listUnverifiedWritersInDomain("dom-a")).length).toBe(1);
        } finally {
          releaseHang();
          await h1.waitForTerminal().catch(() => undefined);
        }
        await waitForCondition(async () => (await j3.listUnverifiedWritersInDomain("dom-a")).length === 0);
        expect((await j3.snapshot(runId))?.terminal).toEqual(term2);
      }

      // ── Group 2: Approved outer `run_tool_batch` & ordinary calls MUST enforce frozen schema & stateless PolicyGate.authorize ──
      for (const mode of ["schema_shrink", "policy_deny_wrapper", "control_ok"] as const) {
        const jDir = path.join(tmpDir, `g2-${mode}`);
        const fx = path.join(tmpDir, `g2-${mode}.txt`);
        const runId = `r28-g2-${mode}`;
        const { toolA, toolB } = mkWriterTools(fx);
        let reqId = "";
        const p1Stateless: PolicyGate = {
          policyRev: () => "p1",
          authorize: (ctx) => {
            if (ctx.toolName === "run_tool_batch") {
              reqId = `apr-${runId}`;
              return {
                decision: "require_approval",
                policyRev: "p1",
                ticket: {
                  requestId: reqId,
                  subject: "user",
                  toolName: ctx.toolName,
                  effectClass: ctx.effectClass,
                  targetResources: ctx.targetResources,
                  argsDigest: ctx.argsDigest,
                  deadlineMs: Date.now() + 60_000,
                },
              };
            }
            return { decision: "allow", policyRev: "p1" };
          },
        };
        const p2DenyStateless: PolicyGate = {
          policyRev: () => "p2",
          authorize: (ctx) => {
            if (ctx.toolName === "run_tool_batch") {
              return { decision: "deny", reason: "wrapper forbidden under p2", policyRev: "p2" };
            }
            return { decision: "allow", policyRev: "p2" };
          },
        };
        const j1 = new FileTransactionalJournal({ rootDir: jDir });
        const eng1 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkTwoCallStream(true, `g2-${mode}`)]).port,
          journal: j1,
          autoResumeParked: false,
        });
        await eng1.open(
          runId,
          {
            target: TEST_TARGET,
            input: "go",
            maxOutputTokens: 32,
            tools: [toolA, toolB],
            governance: { policyGate: p1Stateless },
            toolVisibilityStrategy: createCodeModeOrchestrationStrategy({
              policyGate: p1Stateless,
              maxNestedCallsPerBatch: 2,
            }),
          },
          `in-${runId}`,
        );
        await waitForCondition(async () => (await j1.snapshot(runId))?.parked === true, 5_000);

        const j2 = new FileTransactionalJournal({ rootDir: jDir });
        const resumeGate = mode === "policy_deny_wrapper" ? p2DenyStateless : p1Stateless;
        const eng2 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkDoneStream("done")]).port,
          journal: j2,
          autoResumeParked: false,
        });
        const appRec = await eng2.submit(runId, `cmd-app-${runId}`, {
          type: "approval_decision",
          requestId: reqId,
          approved: true,
        });
        expect(appRec.status).toBe("accepted_in_run");

        const h2 = await eng2.resume(runId, {
          tools: [toolA, toolB],
          governance: { policyGate: resumeGate },
          toolVisibilityStrategy: createCodeModeOrchestrationStrategy({
            policyGate: resumeGate,
            maxNestedCallsPerBatch: mode === "schema_shrink" ? 1 : 2,
          }),
        });
        const term2 = await h2.waitForTerminal();
        const written = await fs.readFile(fx, "utf8").catch(() => "");
        const postAppRec = await j2.getCommandReceipt?.(runId, `cmd-app-${runId}`);
        expect(postAppRec?.receipt.status).toBe("consumed");
        if (mode === "control_ok") {
          expect(written).toBe("ab");
          expect(term2.settlements[0]?.status).toBe("ok");
        } else {
          expect(written).toBe("");
          expect(term2.settlements[0]?.status).toBe("denied");
          expect(term2.settlements[0]?.notStartedReason).toBe(
            mode === "schema_shrink" ? "tool_changed" : "policy_denied_on_acquire",
          );
        }
      }

      // 2C: Ordinary parked approval with stateless PolicyGate (no reauthorizeOnAcquire) switching p1 -> p2 deny
      {
        const jDir = path.join(tmpDir, "g2-ordinary-deny");
        const fx = path.join(tmpDir, "g2-ordinary-deny.txt");
        const runId = "r28-g2-ord";
        const { toolA } = mkWriterTools(fx);
        const p1Ord: PolicyGate = {
          policyRev: () => "p1",
          authorize: (ctx) => ({
            decision: "require_approval",
            policyRev: "p1",
            ticket: {
              requestId: "apr-ord-a",
              subject: "user",
              toolName: ctx.toolName,
              effectClass: ctx.effectClass,
              targetResources: ctx.targetResources,
              argsDigest: ctx.argsDigest,
              deadlineMs: Date.now() + 60_000,
            },
          }),
        };
        const p2OrdDeny: PolicyGate = {
          policyRev: () => "p2",
          authorize: () => ({ decision: "deny", reason: "denied by p2", policyRev: "p2" }),
        };
        const j1 = new FileTransactionalJournal({ rootDir: jDir });
        const eng1 = createAgentEngine({
          modelPort: makeScriptedModelPort([
            async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "ord-a",
                name: "A",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "ord-a",
                argsFragment: "{}",
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "ord-a",
              } as const;
              yield {
                type: "turn_end",
                frameSeq: 5,
                stopReason: "tool_use",
                usage: mkUsage(5, 5),
              } as const;
            },
          ]).port,
          journal: j1,
          autoResumeParked: false,
        });
        await eng1.open(
          runId,
          {
            target: TEST_TARGET,
            input: "go",
            maxOutputTokens: 32,
            tools: [toolA],
            governance: { policyGate: p1Ord },
          },
          "in-ord",
        );
        await waitForCondition(async () => (await j1.snapshot(runId))?.parked === true, 5_000);
        const j2 = new FileTransactionalJournal({ rootDir: jDir });
        const eng2 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkDoneStream("done")]).port,
          journal: j2,
          autoResumeParked: false,
        });
        await eng2.submit(runId, "cmd-app-ord", {
          type: "approval_decision",
          requestId: "apr-ord-a",
          approved: true,
        });
        const h2 = await eng2.resume(runId, {
          tools: [toolA],
          governance: { policyGate: p2OrdDeny },
        });
        const term2 = await h2.waitForTerminal();
        expect(await fs.readFile(fx, "utf8").catch(() => "")).toBe("");
        expect(term2.settlements[0]?.status).toBe("denied");
        expect(term2.settlements[0]?.notStartedReason).toBe("policy_denied_on_acquire");
      }

      // ── Group 3A: Same-root sibling budget scope isolation (first detach, re-query, and cold resume) ──
      {
        const jDir = path.join(tmpDir, "g3a-detach");
        const j1 = new FileTransactionalJournal({ rootDir: jDir });
        const orig = new HierarchicalBudgetLease({
          leaseId: "original",
          maxTotalTokens: 500,
          hardBudget: true,
        });
        const sibling = orig.deriveChildLease({ childRunId: "sibling", maxTotalTokens: 10 });
        const parkedTool: EngineToolSpec = {
          name: "PWAIT",
          effectClass: "stateful_local",
          conflictDomain: "pwait",
          schema: { type: "object", properties: {}, additionalProperties: false },
          execute: async () => "ok",
        };
        const parkGate = new DefaultPolicyGate({
          allowedTools: ["PWAIT"],
          approvalRequiredTools: ["PWAIT"],
        });
        let releaseParentStream!: () => void;
        const holdParentStream = new Promise<void>((r) => {
          releaseParentStream = r;
        });
        let parentStreamStarted!: () => void;
        const waitParentStreamStarted = new Promise<void>((r) => {
          parentStreamStarted = r;
        });
        const mkParkStream = (callId: string, waitBeforeEnd?: Promise<void>) =>
          async function* () {
            if (waitBeforeEnd) parentStreamStarted();
            yield { type: "turn_start", frameSeq: 1 } as const;
            if (waitBeforeEnd) await waitBeforeEnd;
            yield {
              type: "tool_call_start",
              frameSeq: 2,
              sourceIndex: 0,
              providerCallId: callId,
              name: "PWAIT",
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
            yield {
              type: "turn_end",
              frameSeq: 5,
              stopReason: "tool_use",
              usage: mkUsage(10, 7),
            } as const;
          };

        const eng1Model = makeScriptedModelPort([
          mkParkStream("p-call", holdParentStream),
          mkParkStream("c-call"),
        ]).port;
        const eng1 = createAgentEngine({
          modelPort: { ...eng1Model, countInputTokensUpperBound: () => 10 },
          journal: j1,
          autoResumeParked: false,
        });
        await eng1.open(
          "run-p-3a",
          {
            target: TEST_TARGET,
            input: "p",
            maxOutputTokens: 32,
            tools: [parkedTool],
            governance: { policyGate: parkGate, budgetLease: orig },
          },
          "in-p-3a",
        );
        await waitParentStreamStarted;

        await eng1.spawnSubRun!(
          "run-p-3a",
          {
            runId: "run-c-3a",
            input: "c",
            contextMode: "isolated",
            budgetSlice: { maxTotalTokens: 100 },
          },
          "in-c-3a",
        );
        releaseParentStream();
        await waitForCondition(async () => (await j1.snapshot("run-p-3a"))?.parked === true, 5_000);
        await waitForCondition(async () => (await j1.snapshot("run-c-3a"))?.parked === true, 5_000);

        const eng2 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkDoneStream("p-done")]).port,
          journal: new FileTransactionalJournal({ rootDir: jDir }),
          defaultGovernance: { budgetLease: sibling },
          autoResumeParked: false,
        });
        const det1 = await eng2.detachSubRun!({
          transferId: "tx-3a-1",
          parentRunId: "run-p-3a",
          childRunId: "run-c-3a",
          controllerId: "bg-ctrl",
          backgroundLimits: { maxTotalTokens: 60 },
        });
        expect(det1.detached).toBe(true);
        expect(det1.transferredTokens).toBe(60);
        expect(orig.getTransferredOutTotals().tokens).toBe(60);
        expect(sibling.getTransferredOutTotals().tokens).toBe(0);
        const sibRes1 = sibling.reserve({
          runId: "sibling",
          attemptId: "sib-probe-1",
          estimatedInputTokens: 1,
          effectiveMaxOutputTokens: 0,
          pricingKnown: true,
        });
        expect(sibRes1.granted).toBe(true);
        sibling.releaseUndelivered("sib-probe-1");

        const origCold = new HierarchicalBudgetLease({
          leaseId: "original",
          maxTotalTokens: 500,
          hardBudget: true,
        });
        const siblingCold = origCold.deriveChildLease({ childRunId: "sibling", maxTotalTokens: 10 });
        const eng3 = createAgentEngine({
          modelPort: {
            ...makeScriptedModelPort([mkDoneStream("p-after-resume")]).port,
            countInputTokensUpperBound: () => 10,
          },
          journal: new FileTransactionalJournal({ rootDir: jDir }),
          defaultGovernance: { budgetLease: siblingCold },
          autoResumeParked: false,
        });
        const detRequery = await eng3.detachSubRun!({
          transferId: "tx-3a-1",
          parentRunId: "run-p-3a",
          childRunId: "run-c-3a",
          controllerId: "bg-ctrl",
          backgroundLimits: { maxTotalTokens: 60 },
        });
        expect(detRequery.detached).toBe(true);
        expect(detRequery.transferredTokens).toBe(60);
        expect(origCold.getTransferredOutTotals().tokens).toBe(60);
        expect(siblingCold.getTransferredOutTotals().tokens).toBe(0);
        const sibRes2 = siblingCold.reserve({
          runId: "sibling",
          attemptId: "sib-probe-2",
          estimatedInputTokens: 1,
          effectiveMaxOutputTokens: 0,
          pricingKnown: true,
        });
        expect(sibRes2.granted).toBe(true);
        siblingCold.releaseUndelivered("sib-probe-2");

        const pSnap = await new FileTransactionalJournal({ rootDir: jDir }).snapshot("run-p-3a");
        const pReqId = (
          pSnap?.facts.find((f) => f.type === "approval_requested") as
            | Extract<FactEvent, { type: "approval_requested" }>
            | undefined
        )?.ticket.requestId;
        expect(pReqId).toBeTruthy();
        await eng3.submit("run-p-3a", "cmd-app-p-3a", {
          type: "approval_decision",
          requestId: pReqId!,
          approved: true,
        });
        const hP3 = await eng3.resume("run-p-3a", {
          tools: [parkedTool],
          governance: { policyGate: parkGate },
        });
        const termP3 = await hP3.waitForTerminal();
        expect(termP3.status).toBe("completed");
        expect(siblingCold.snapshot().consumedTokens).toBe(0);
        expect(origCold.snapshot().consumedTokens).toBeGreaterThanOrEqual(17);
        const sibRes3 = siblingCold.reserve({
          runId: "sibling",
          attemptId: "sib-probe-3",
          estimatedInputTokens: 1,
          effectiveMaxOutputTokens: 0,
          pricingKnown: true,
        });
        expect(sibRes3.granted).toBe(true);
        siblingCold.releaseUndelivered("sib-probe-3");
      }

      // ── Group 3B: Stale mutationsUnlocked:true & parked outer approval MUST block writes when external budget reports 501/500 ──
      for (const mode of [
        "in_flight_unlocked_ord",
        "in_flight_unlocked_batch",
        "parked_batch_approval",
        "control_ok",
      ] as const) {
        const jDir = path.join(tmpDir, `g3b-${mode}`);
        const fx = path.join(tmpDir, `g3b-${mode}.txt`);
        const runId = `r28-g3b-${mode}`;
        const { toolA, toolB } = mkWriterTools(fx);
        const isBatch = mode !== "in_flight_unlocked_ord";
        let consumedNow = 0;
        const extBudget: BudgetLease = {
          reserve: async () => ({ granted: true, reservedTokens: 40 }),
          settle: async () => {
            consumedNow += 17;
          },
          releaseUndelivered: async () => undefined,
          snapshot: () => ({
            hardBudget: true,
            maxTotalTokens: 500,
            consumedTokens: consumedNow,
            reservedPendingTokens: 0,
            consumedCostMicros: 0,
            reservedPendingCostMicros: 0,
          }),
        };

        if (mode === "parked_batch_approval") {
          const j1 = new FileTransactionalJournal({ rootDir: jDir });
          const gatePark = new DefaultPolicyGate({
            allowedTools: ["run_tool_batch", "A", "B"],
            approvalRequiredTools: ["run_tool_batch"],
          });
          const stratPark = createCodeModeOrchestrationStrategy({
            policyGate: gatePark,
            maxNestedCallsPerBatch: 2,
          });
          const eng1 = createAgentEngine({
            modelPort: makeScriptedModelPort([mkTwoCallStream(true, "g3b-park")], 10).port,
            journal: j1,
            autoResumeParked: false,
          });
          await eng1.open(
            runId,
            {
              target: TEST_TARGET,
              input: "go",
              maxOutputTokens: 30,
              tools: [toolA, toolB],
              governance: { policyGate: gatePark, budgetLease: extBudget },
              toolVisibilityStrategy: stratPark,
            },
            `in-${runId}`,
          );
          await waitForCondition(async () => (await j1.snapshot(runId))?.parked === true, 5_000);
          const snapPark = await j1.snapshot(runId);
          const parkReqId = (
            snapPark?.facts.find((f) => f.type === "approval_requested") as
              | Extract<FactEvent, { type: "approval_requested" }>
              | undefined
          )?.ticket.requestId;
          consumedNow = 501;
          const j2 = new FileTransactionalJournal({ rootDir: jDir });
          const eng2 = createAgentEngine({
            modelPort: makeScriptedModelPort([mkDoneStream("never")], 10).port,
            journal: j2,
            autoResumeParked: false,
          });
          await eng2.submit(runId, `cmd-app-${runId}`, {
            type: "approval_decision",
            requestId: parkReqId!,
            approved: true,
          });
          const h2 = await eng2.resume(runId, {
            tools: [toolA, toolB],
            governance: { policyGate: gatePark, budgetLease: extBudget },
            toolVisibilityStrategy: stratPark,
          });
          const term2 = await h2.waitForTerminal();
          expect(await fs.readFile(fx, "utf8").catch(() => "")).toBe("");
          expect(term2.status).toBe("limit_exceeded");
          expect(term2.error?.code).toBe("budget_exceeded");
          expect(term2.settlements[0]?.notStartedReason).toBe("budget_exceeded");
        } else {
          const strat = isBatch
            ? createCodeModeOrchestrationStrategy({
                policyGate: allowAllAB,
                maxNestedCallsPerBatch: 2,
              })
            : undefined;
          const baseJ = new FileTransactionalJournal({ rootDir: jDir });
          let hitUnlocked!: () => void;
          const waitUnlocked = new Promise<void>((r) => {
            hitUnlocked = r;
          });
          let releaseHold!: () => void;
          const holdUnlocked = new Promise<void>((r) => {
            releaseHold = r;
          });
          const proxyJ = new Proxy(baseJ, {
            get(target, prop, receiver) {
              if (prop === "append") {
                return async (
                  rId: string,
                  expVer: number,
                  ep: number,
                  entries: readonly JournalRecord["entry"][],
                ) => {
                  const res = await target.append(rId, expVer, ep, entries);
                  if (
                    entries.some(
                      (e) =>
                        e.kind === "in_flight_turn" &&
                        e.state !== null &&
                        e.state.mutationsUnlocked === true,
                    )
                  ) {
                    hitUnlocked();
                    await holdUnlocked;
                  }
                  return res;
                };
              }
              const v = Reflect.get(target, prop, receiver);
              return typeof v === "function" ? v.bind(target) : v;
            },
          });
          const eng1 = createAgentEngine({
            modelPort: makeScriptedModelPort([mkTwoCallStream(isBatch, `g3b-${mode}`)], 10).port,
            journal: proxyJ,
            autoResumeParked: false,
          });
          const h1 = await eng1.open(
            runId,
            {
              target: TEST_TARGET,
              input: "go",
              maxOutputTokens: 30,
              tools: [toolA, toolB],
              governance: { policyGate: allowAllAB, budgetLease: extBudget },
              ...(strat ? { toolVisibilityStrategy: strat } : {}),
            },
            `in-${runId}`,
          );
          await untilCut(waitUnlocked, h1);

          if (mode !== "control_ok") {
            consumedNow = 501;
          }
          const eng2 = createAgentEngine({
            modelPort: makeScriptedModelPort([mkDoneStream("done")], 10).port,
            journal: new FileTransactionalJournal({ rootDir: jDir }),
          });
          const h2 = await eng2.resume(runId, {
            tools: [toolA, toolB],
            governance: { policyGate: allowAllAB, budgetLease: extBudget },
            ...(strat ? { toolVisibilityStrategy: strat } : {}),
          });
          releaseHold();
          await h1.waitForTerminal().catch(() => undefined);
          const term2 = await h2.waitForTerminal();
          const written = await fs.readFile(fx, "utf8").catch(() => "");
          if (mode === "control_ok") {
            expect(written).toBe("ab");
            expect(term2.status).toBe("completed");
          } else {
            expect(written).toBe("");
            expect(term2.status).toBe("limit_exceeded");
            expect(term2.error?.code).toBe("budget_exceeded");
            expect(term2.settlements.every((s) => s.notStartedReason === "budget_exceeded")).toBe(
              true,
            );
          }
        }
      }

      // ── Group 4A & 4B: Approved outer batch crash after outer intent / Leaf A, AND outer terminateAfterCall across crashes & nested park ──
      for (const cutpoint of [
        "approved_after_outer_intent",
        "approved_after_leaf_a",
        "term_after_outer_intent",
        "term_after_leaf_a",
        "term_with_nested_a_park",
      ] as const) {
        const jDir = path.join(tmpDir, `g4-${cutpoint}`);
        const fx = path.join(tmpDir, `g4-${cutpoint}.txt`);
        const runId = `r28-g4-${cutpoint}`;
        const { toolA, toolB } = mkWriterTools(fx);
        const isApprovedOuter = cutpoint.startsWith("approved_");
        const isTermOuter = cutpoint.startsWith("term_");
        const gateG4: PolicyGate = {
          policyRev: () => "g4",
          authorize: (ctx) => {
            if (isApprovedOuter && ctx.toolName === "run_tool_batch") {
              return {
                decision: "require_approval",
                policyRev: "g4",
                ticket: {
                  requestId: `apr-${runId}`,
                  subject: "user",
                  toolName: ctx.toolName,
                  effectClass: ctx.effectClass,
                  targetResources: ctx.targetResources,
                  argsDigest: ctx.argsDigest,
                  deadlineMs: Date.now() + 60_000,
                },
              };
            }
            if (isTermOuter && ctx.toolName === "run_tool_batch") {
              return { decision: "allow", policyRev: "g4", terminateAfterCall: true };
            }
            if (cutpoint === "term_with_nested_a_park" && ctx.toolName === "A") {
              return {
                decision: "require_approval",
                policyRev: "g4",
                ticket: {
                  requestId: `apr-nested-a-${runId}`,
                  subject: "user",
                  toolName: ctx.toolName,
                  effectClass: ctx.effectClass,
                  targetResources: ctx.targetResources,
                  argsDigest: ctx.argsDigest,
                  deadlineMs: Date.now() + 60_000,
                },
              };
            }
            return { decision: "allow", policyRev: "g4" };
          },
          reauthorizeOnAcquire: (ctx) => {
            if (isTermOuter && ctx.toolName === "run_tool_batch") {
              return { decision: "allow", policyRev: "g4", terminateAfterCall: true };
            }
            return { decision: "allow", policyRev: "g4" };
          },
        };
        const stratG4 = createCodeModeOrchestrationStrategy({
          policyGate: gateG4,
          maxNestedCallsPerBatch: 2,
        });

        if (cutpoint === "term_with_nested_a_park") {
          const j1 = new FileTransactionalJournal({ rootDir: jDir });
          const eng1 = createAgentEngine({
            modelPort: makeScriptedModelPort([mkTwoCallStream(true, runId)]).port,
            journal: j1,
            autoResumeParked: false,
          });
          await eng1.open(
            runId,
            {
              target: TEST_TARGET,
              input: "go",
              maxOutputTokens: 32,
              tools: [toolA, toolB],
              governance: { policyGate: gateG4 },
              toolVisibilityStrategy: stratG4,
            },
            `in-${runId}`,
          );
          await waitForCondition(async () => (await j1.snapshot(runId))?.parked === true, 5_000);
          let step2Calls = 0;
          const j2 = new FileTransactionalJournal({ rootDir: jDir });
          const eng2 = createAgentEngine({
            modelPort: makeScriptedModelPort([mkDoneStream("bad-step-2", () => (step2Calls += 1))])
              .port,
            journal: j2,
            autoResumeParked: false,
          });
          await eng2.submit(runId, `cmd-app-nested-${runId}`, {
            type: "approval_decision",
            requestId: `apr-nested-a-${runId}`,
            approved: true,
          });
          const h2 = await eng2.resume(runId, {
            tools: [toolA, toolB],
            governance: { policyGate: gateG4 },
            toolVisibilityStrategy: stratG4,
          });
          const term2 = await h2.waitForTerminal();
          expect(await fs.readFile(fx, "utf8")).toBe("ab");
          expect(step2Calls).toBe(0);
          expect(term2.status).toBe("completed");
          expect(term2.settlements.length).toBe(1);
          expect(term2.settlements[0]?.toolName).toBe("run_tool_batch");
          expect(term2.settlements[0]?.triggeredTerminateAfterCall).toBe(true);
          continue;
        }

        const mkHoldProxy = (
          baseJ: FileTransactionalJournal,
          matchFn: (entries: readonly JournalRecord["entry"][]) => boolean,
        ) => {
          let onHit!: () => void;
          const waitHit = new Promise<void>((r) => {
            onHit = r;
          });
          let release!: () => void;
          const hold = new Promise<void>((r) => {
            release = r;
          });
          let triggered = false;
          const proxy = new Proxy(baseJ, {
            get(target, prop, receiver) {
              if (prop === "append") {
                return async (
                  rId: string,
                  expVer: number,
                  ep: number,
                  entries: readonly JournalRecord["entry"][],
                ) => {
                  const res = await target.append(rId, expVer, ep, entries);
                  if (!triggered && matchFn(entries)) {
                    triggered = true;
                    onHit();
                    await hold;
                  }
                  return res;
                };
              }
              const v = Reflect.get(target, prop, receiver);
              return typeof v === "function" ? v.bind(target) : v;
            },
          });
          return { proxy, waitHit, release };
        };

        const wantOuter = cutpoint.endsWith("after_outer_intent");
        const matchEntry = (entries: readonly JournalRecord["entry"][]) =>
          wantOuter
            ? entries.some((e) => e.kind === "dispatch_intent" && e.isMetaWrapper === true)
            : entries.some(
                (e) =>
                  e.kind === "writer_state_update" &&
                  e.effectOutcome === "committed" &&
                  (e.callKey.endsWith(":nested:0") || e.callKey.endsWith(":item:0")),
              );

        if (isApprovedOuter) {
          const jPark = new FileTransactionalJournal({ rootDir: jDir });
          const engPark = createAgentEngine({
            modelPort: makeScriptedModelPort([mkTwoCallStream(true, runId)]).port,
            journal: jPark,
            autoResumeParked: false,
          });
          await engPark.open(
            runId,
            {
              target: TEST_TARGET,
              input: "go",
              maxOutputTokens: 32,
              tools: [toolA, toolB],
              governance: { policyGate: gateG4 },
              toolVisibilityStrategy: stratG4,
            },
            `in-${runId}`,
          );
          await waitForCondition(async () => (await jPark.snapshot(runId))?.parked === true, 5_000);

          const baseJCrash = new FileTransactionalJournal({ rootDir: jDir });
          const { proxy, waitHit, release } = mkHoldProxy(baseJCrash, matchEntry);
          const engMid = createAgentEngine({
            modelPort: makeScriptedModelPort([mkDoneStream("mid")]).port,
            journal: proxy,
            autoResumeParked: false,
          });
          await engMid.submit(runId, `cmd-app-${runId}`, {
            type: "approval_decision",
            requestId: `apr-${runId}`,
            approved: true,
          });
          const hMid = await engMid.resume(runId, {
            tools: [toolA, toolB],
            governance: { policyGate: gateG4 },
            toolVisibilityStrategy: stratG4,
          });
          await waitHit;

          if (!wantOuter) {
            await new FileTransactionalJournal({ rootDir: jDir }).compactRun(runId);
          }
          let step2Calls = 0;
          const jFinal = new FileTransactionalJournal({ rootDir: jDir });
          const engFinal = createAgentEngine({
            modelPort: makeScriptedModelPort([mkDoneStream("done", () => (step2Calls += 1))]).port,
            journal: jFinal,
          });
          const hFinal = await engFinal.resume(runId, {
            tools: [toolA, toolB],
            governance: { policyGate: gateG4 },
            toolVisibilityStrategy: stratG4,
          });
          release();
          await hMid.waitForTerminal().catch(() => undefined);
          const termFinal = await hFinal.waitForTerminal();
          expect(await fs.readFile(fx, "utf8")).toBe("ab");
          expect(step2Calls).toBe(1);
          expect(termFinal.status).toBe("completed");
          expect(termFinal.settlements.length).toBe(1);
          expect(termFinal.settlements[0]?.toolName).toBe("run_tool_batch");
          expect(termFinal.settlements[0]?.status).toBe("ok");
          const finalSnap = await jFinal.snapshot(runId);
          const settledFactTools = (finalSnap?.facts ?? [])
            .filter(
              (f): f is Extract<FactEvent, { type: "tool_settled" }> => f.type === "tool_settled",
            )
            .map((f) => f.settlement.toolName);
          expect(settledFactTools).toEqual(["A", "B", "run_tool_batch"]);
        } else {
          const baseJCrash = new FileTransactionalJournal({ rootDir: jDir });
          const { proxy, waitHit, release } = mkHoldProxy(baseJCrash, matchEntry);
          const eng1 = createAgentEngine({
            modelPort: makeScriptedModelPort([mkTwoCallStream(true, runId)]).port,
            journal: proxy,
            autoResumeParked: false,
          });
          const h1 = await eng1.open(
            runId,
            {
              target: TEST_TARGET,
              input: "go",
              maxOutputTokens: 32,
              tools: [toolA, toolB],
              governance: { policyGate: gateG4 },
              toolVisibilityStrategy: stratG4,
            },
            `in-${runId}`,
          );
          await waitHit;

          let step2Calls = 0;
          const eng2 = createAgentEngine({
            modelPort: makeScriptedModelPort([mkDoneStream("bad-step-2", () => (step2Calls += 1))])
              .port,
            journal: new FileTransactionalJournal({ rootDir: jDir }),
          });
          // Reattach the live policy without reissuing the original intent's terminateAfterCall.
          const resumeGate: PolicyGate = {
            policyRev: () => allowAllAB.policyRev(),
            authorize: (ctx) => allowAllAB.authorize(ctx),
            reauthorizeOnAcquire: (ctx) => allowAllAB.reauthorizeOnAcquire(ctx),
          };
          const h2 = await eng2.resume(runId, {
            tools: [toolA, toolB],
            governance: { policyGate: resumeGate },
            toolVisibilityStrategy: createCodeModeOrchestrationStrategy({
              policyGate: resumeGate,
              maxNestedCallsPerBatch: 2,
            }),
          });
          release();
          await h1.waitForTerminal().catch(() => undefined);
          const term2 = await h2.waitForTerminal();
          expect(await fs.readFile(fx, "utf8")).toBe("ab");
          expect(step2Calls).toBe(0);
          expect(term2.status).toBe("completed");
          expect(term2.settlements.length).toBe(1);
          expect(term2.settlements[0]?.toolName).toBe("run_tool_batch");
          expect(term2.settlements[0]?.triggeredTerminateAfterCall).toBe(true);
        }
      }

      // ── Group 5: External settle throw on cold resume (5A) AND double-crash after failure turn before run_terminal (5B) ──
      {
        const jDir = path.join(tmpDir, "g5a-cold-settle-throw");
        const fx = path.join(tmpDir, "g5a.txt");
        const runId = "r28-g5a";
        const { toolA, toolB } = mkWriterTools(fx);
        const baseJ = new FileTransactionalJournal({ rootDir: jDir });
        let hitPreSettle!: (id: string) => void;
        const waitPreSettle = new Promise<string>((r) => {
          hitPreSettle = r;
        });
        let releaseHold!: () => void;
        const holdPreSettle = new Promise<void>((r) => {
          releaseHold = r;
        });
        // Observe the actual external contact, after the joint checkpoint and before acknowledgement.
        const calls: string[] = [];
        let seenUsageOnSettle = 0;
        const throwingExtBudget: BudgetLease = {
          reserve: async () => ({ granted: true, reservedTokens: 40 }),
          settle: async (inp) => {
            calls.push(inp.attemptId);
            if (calls.length === 1) {
              hitPreSettle(inp.attemptId);
              await holdPreSettle;
            }
            if (inp.usage) {
              seenUsageOnSettle = inp.usage.totalInputTokens + inp.usage.outputTokens;
            }
            throw new Error("external settle ack lost");
          },
          releaseUndelivered: async () => undefined,
          snapshot: () => ({
            hardBudget: true,
            maxTotalTokens: 500,
            consumedTokens: 0,
            reservedPendingTokens: 40,
            consumedCostMicros: 0,
            reservedPendingCostMicros: 0,
          }),
        };
        const eng1 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkTwoCallStream(false, "g5a")], 10).port,
          journal: baseJ,
          autoResumeParked: false,
        });
        const h1 = await eng1.open(
          runId,
          {
            target: TEST_TARGET,
            input: "go",
            maxOutputTokens: 30,
            tools: [toolA, toolB],
            governance: { policyGate: allowAllAB, budgetLease: throwingExtBudget },
          },
          "in-g5a",
        );
        const attemptId = await untilCut(waitPreSettle, h1);
        const pending = await baseJ.snapshot(runId);
        expect(pending?.inFlightTurn).toMatchObject({
          attemptId, stopReason: "tool_use", budgetSettled: false, mutationsUnlocked: false,
        });
        expect(pending?.inFlightTurn?.assistantBlocks.map(b => b.type)).toEqual(["tool_call", "tool_call"]);
        expect(pending?.budgetIntents?.[attemptId]?.paymentPending).toBe(true);

        const j2 = new FileTransactionalJournal({ rootDir: jDir });
        const eng2 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkDoneStream("never")], 10).port,
          journal: j2,
        });
        const h2 = await eng2.resume(runId, {
          tools: [toolA, toolB],
          governance: { policyGate: allowAllAB, budgetLease: throwingExtBudget },
        });
        releaseHold();
        await h1.waitForTerminal().catch(() => undefined);
        const term2 = await h2.waitForTerminal();
        expect(seenUsageOnSettle).toBe(17);
        expect(term2.status).toBe("failed");
        expect(term2.usage.totalInputTokens + term2.usage.outputTokens).toBe(17);
        expect(await fs.readFile(fx, "utf8").catch(() => "")).toBe("");

        await j2.compactRun(runId);
        const j3 = new FileTransactionalJournal({ rootDir: jDir });
        const snap3 = await j3.snapshot(runId);
        const assistantTurns = (snap3?.items ?? []).filter((i) => i.kind === "assistant_turn");
        const settledItems = (snap3?.items ?? []).filter((i) => i.kind === "tool_settlement");
        expect(assistantTurns.length).toBe(1);
        expect(settledItems.length).toBe(2);
        expect(
          settledItems.every(
            (s) => s.status === "cancelled" && s.notStartedReason === "dispatch_failed",
          ),
        ).toBe(true);
        expect(calls).toEqual([attemptId, attemptId]);
        const bi = snap3?.budgetIntents?.[attemptId];
        expect(bi?.paymentPending).toBe(true);
        expect(bi?.status).toBe("reserved");
        expect(bi?.actualTokens).toBe(17);
      }

      for (const batchMode of [false, true]) {
        const jDir = path.join(tmpDir, `g5b-${batchMode ? "batch" : "ord"}`);
        const fx = path.join(tmpDir, `g5b-${batchMode ? "batch" : "ord"}.txt`);
        const runId = `r28-g5b-${batchMode ? "batch" : "ord"}`;
        const { toolA, toolB } = mkWriterTools(fx);
        const strat = batchMode
          ? createCodeModeOrchestrationStrategy({
              policyGate: allowAllAB,
              maxNestedCallsPerBatch: 2,
            })
          : undefined;
        const baseJ = new FileTransactionalJournal({ rootDir: jDir });
        let hitFailTurn!: () => void;
        const waitFailTurn = new Promise<void>((r) => {
          hitFailTurn = r;
        });
        let releaseHold!: () => void;
        const holdFailTurn = new Promise<void>((r) => {
          releaseHold = r;
        });
        const proxyJ = new Proxy(baseJ, {
          get(target, prop, receiver) {
            if (prop === "append") {
              return async (
                rId: string,
                expVer: number,
                ep: number,
                entries: readonly JournalRecord["entry"][],
              ) => {
                const res = await target.append(rId, expVer, ep, entries);
                if (entries.some((e) => e.kind === "canonical" && e.item.kind === "assistant_turn")) {
                  hitFailTurn();
                  await holdFailTurn;
                }
                return res;
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
        const throwingExtBudget: BudgetLease = {
          reserve: async () => ({ granted: true, reservedTokens: 40 }),
          settle: async () => {
            throw new Error("live settle ack lost");
          },
          releaseUndelivered: async () => undefined,
          snapshot: () => ({
            hardBudget: true,
            maxTotalTokens: 500,
            consumedTokens: 0,
            reservedPendingTokens: 40,
            consumedCostMicros: 0,
            reservedPendingCostMicros: 0,
          }),
        };
        const eng1 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkTwoCallStream(batchMode, runId)], 10).port,
          journal: proxyJ,
          autoResumeParked: false,
        });
        const h1 = await eng1.open(
          runId,
          {
            target: TEST_TARGET,
            input: "go",
            maxOutputTokens: 30,
            tools: [toolA, toolB],
            governance: { policyGate: allowAllAB, budgetLease: throwingExtBudget },
            ...(strat ? { toolVisibilityStrategy: strat } : {}),
          },
          `in-${runId}`,
        );
        await untilCut(waitFailTurn, h1);

        const jCold = new FileTransactionalJournal({ rootDir: jDir });
        const submitter = createAgentEngine({
          modelPort: makeScriptedModelPort([]).port,
          journal: jCold,
          autoResumeParked: false,
        });
        await submitter.submit(runId, `cmd-late-in-${runId}`, {
          type: "append_input",
          parts: [{ type: "text", text: "should remain unconsumed" }],
        });
        await jCold.compactRun(runId);

        let step2Calls = 0;
        const eng2 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkDoneStream("bad-step-2", () => (step2Calls += 1))])
            .port,
          journal: new FileTransactionalJournal({ rootDir: jDir }),
        });
        const h2 = await eng2.resume(runId, {
          tools: [toolA, toolB],
          governance: { policyGate: allowAllAB, budgetLease: throwingExtBudget },
          ...(strat ? { toolVisibilityStrategy: strat } : {}),
        });
        releaseHold();
        await h1.waitForTerminal().catch(() => undefined);
        const term2 = await h2.waitForTerminal();
        expect(step2Calls).toBe(0);
        expect(term2.status).toBe("failed");
        expect(term2.usage.totalInputTokens + term2.usage.outputTokens).toBe(17);
        expect(term2.unconsumedInputs.map((u) => u.commandId)).toEqual([`cmd-late-in-${runId}`]);
        expect(await fs.readFile(fx, "utf8").catch(() => "")).toBe("");
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  describe("R29: enforces single-owner post-approval ticket coverage & CAS preconditions, live/post-commit hard budget gates, and end-to-end terminateAfterCall across edited-args, replay, and Accepted(jobId)", () => {
    const USAGE_17 = {
      uncachedInputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 7,
      totalInputTokens: 10,
      authoritative: true,
    } as const;

    const mkTwoCallTurn = (batchMode: boolean, idSuffix: string) =>
      async function* () {
        yield { type: "turn_start", frameSeq: 1 } as const;
        if (batchMode) {
          yield {
            type: "tool_call_start",
            frameSeq: 2,
            sourceIndex: 0,
            providerCallId: `batch-${idSuffix}`,
            name: "run_tool_batch",
          } as const;
          yield {
            type: "tool_call_delta",
            frameSeq: 3,
            sourceIndex: 0,
            providerCallId: `batch-${idSuffix}`,
            argsFragment: JSON.stringify({
              calls: [
                { name: "tool_a", args: { v: "a" } },
                { name: "tool_b", args: { v: "b" } },
              ],
            }),
          } as const;
          yield {
            type: "tool_call_end",
            frameSeq: 4,
            sourceIndex: 0,
            providerCallId: `batch-${idSuffix}`,
          } as const;
        } else {
          yield {
            type: "tool_call_start",
            frameSeq: 2,
            sourceIndex: 0,
            providerCallId: `ca-${idSuffix}`,
            name: "tool_a",
          } as const;
          yield {
            type: "tool_call_delta",
            frameSeq: 3,
            sourceIndex: 0,
            providerCallId: `ca-${idSuffix}`,
            argsFragment: JSON.stringify({ v: "a" }),
          } as const;
          yield {
            type: "tool_call_end",
            frameSeq: 4,
            sourceIndex: 0,
            providerCallId: `ca-${idSuffix}`,
          } as const;
          yield {
            type: "tool_call_start",
            frameSeq: 5,
            sourceIndex: 1,
            providerCallId: `cb-${idSuffix}`,
            name: "tool_b",
          } as const;
          yield {
            type: "tool_call_delta",
            frameSeq: 6,
            sourceIndex: 1,
            providerCallId: `cb-${idSuffix}`,
            argsFragment: JSON.stringify({ v: "b" }),
          } as const;
          yield {
            type: "tool_call_end",
            frameSeq: 7,
            sourceIndex: 1,
            providerCallId: `cb-${idSuffix}`,
          } as const;
        }
        yield {
          type: "turn_end",
          frameSeq: 8,
          stopReason: "tool_use",
          usage: USAGE_17,
        } as const;
      };

    const mkDoneTurn = (label: string, onStep2?: () => void) =>
      async function* () {
        onStep2?.();
        yield { type: "turn_start", frameSeq: 1 } as const;
        yield { type: "text_delta", frameSeq: 2, text: label } as const;
        yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn", usage: USAGE_17 } as const;
      };

    const mkABTools = (
      fxFile: string,
      opts?: {
        readonly observeOverBudget?: () => boolean;
        readonly supportsCas?: boolean;
        readonly inspectVersion?: () => Promise<string | undefined> | string | undefined;
        readonly reconcileA?: EngineToolSpec["reconcile"];
        readonly executeAOverride?: EngineToolSpec["execute"];
      },
    ): readonly [EngineToolSpec, EngineToolSpec] => {
      const schema = {
        type: "object" as const,
        properties: { v: { type: "string" as const } },
        required: ["v"],
        additionalProperties: false,
      };
      const mkWriter = (
        name: "tool_a" | "tool_b",
        extra?: {
          readonly reconcile?: EngineToolSpec["reconcile"];
          readonly executeOverride?: EngineToolSpec["execute"];
        },
      ): EngineToolSpec => ({
        name,
        version: "1.0.0",
        schema,
        effectClass: "stateful_local",
        conflictDomain: "r29-fx",
        ...(opts?.supportsCas ? { supportsCasPrecondition: true } : {}),
        ...(opts?.inspectVersion ? { inspectResourceVersion: opts.inspectVersion } : {}),
        resolveResources: () => [`file:${fxFile}`],
        ...(extra?.reconcile ? { reconcile: extra.reconcile } : {}),
        execute:
          extra?.executeOverride ??
          (async (args) => {
            const raw = String(args["v"]);
            const ch = opts?.observeOverBudget?.() ? raw.toUpperCase() : raw;
            await fs.appendFile(fxFile, ch, "utf8");
            return {
              kind: "completed",
              content: `wrote:${ch}`,
              isError: false,
              writeReceipt: { committed: true, target: fxFile },
            };
          }),
      });
      return [
        mkWriter("tool_a", {
          reconcile: opts?.reconcileA,
          executeOverride: opts?.executeAOverride,
        }),
        mkWriter("tool_b"),
      ];
    };

    const waitParked = async (
      eng: ReturnType<typeof createAgentEngine>,
      h: Awaited<ReturnType<ReturnType<typeof createAgentEngine>["open"]>>,
    ) => {
      if ((await h.getSnapshot())?.parked === true) return;
      await Promise.race([
        (async () => {
          for await (const ev of eng.observe(h, 0)) {
            if (ev.event.channel === "fact" && ev.event.type === "run_parked") {
              return;
            }
          }
          throw new Error(`Run ${h.runId} ended without a parking fact`);
        })(),
        (async () => {
          for (let i = 0; i < 200; i++) {
            if ((await h.getSnapshot())?.parked === true) return;
            await new Promise((r) => setTimeout(r, 10));
          }
          throw new Error(`Run ${h.runId} did not park within timeout`);
        })(),
      ]);
    };

    it("approval coverage and CAS", async () => {
      // ─── 1. P0-1: Stateless PolicyGate (only `authorize`) ticket coverage & CAS precondition ───
      // 1A. Positive control: fresh ticket with new requestId & identical constraints executes `ab`.
      {
        const fx = path.join(tmpDir, "fx-p01-pos.txt");
        const [toolA, toolB] = mkABTools(fx);
        let phase: "p1" | "p2" = "p1";
        const gate: PolicyGate = {
          authorize: (ctx) => {
            if (ctx.toolName === "tool_a") {
              return {
                decision: "require_approval",
                policyRev: phase,
                ticket: {
                  requestId: phase === "p1" ? "old-req" : "fresh-req-same-subject",
                  subject: "first-approver",
                  toolName: ctx.toolName,
                  toolVersion: ctx.toolVersion,
                  targetResources: ctx.targetResources,
                  effectClass: ctx.effectClass,
                  argsDigest: ctx.argsDigest,
                  deadlineMs: Date.now() + 60_000,
                  requiresCrossRestartDurability: false,
                },
              };
            }
            return { decision: "allow", policyRev: phase };
          },
        };
        const eng = createAgentEngine({
          modelPort: makeScriptedModelPort([mkTwoCallTurn(false, "p01-pos"), mkDoneTurn("done")])
            .port,
          journal: new MemoryJournal(),
        });
        const h = await eng.open(
          "r29-p01-pos",
          { target: TEST_TARGET, input: "go", tools: [toolA, toolB], governance: { policyGate: gate } },
          "in-p01-pos",
        );
        await waitParked(eng, h);
        phase = "p2";
        await eng.submit("r29-p01-pos", "cmd-p01-pos", {
          type: "approval_decision",
          requestId: "old-req",
          approved: true,
        });
        const term = await h.waitForTerminal();
        expect(term.status).toBe("completed");
        expect(await fs.readFile(fx, "utf8")).toBe("ab");
      }

      // 1B. Subject changed (`first-approver -> second-approver`) across MemoryJournal & FileTransactionalJournal,
      //     covering ordinary A, nested batch A, and outer `run_tool_batch` wrapper -> 0 writes!
      for (const durable of [false, true] as const) {
        for (const targetPos of ["ordinary", "batch_leaf", "outer_wrapper"] as const) {
          const tag = `${durable ? "file" : "mem"}-${targetPos}`;
          const fx = path.join(tmpDir, `fx-p01-subj-${tag}.txt`);
          const jDir = path.join(tmpDir, `j-p01-subj-${tag}`);
          const [toolA, toolB] = mkABTools(fx);
          let phase: "p1" | "p2" = "p1";
          const parkTarget = targetPos === "outer_wrapper" ? "run_tool_batch" : "tool_a";
          const gate: PolicyGate = {
            authorize: (ctx) => {
              if (ctx.toolName === parkTarget) {
                return {
                  decision: "require_approval",
                  policyRev: phase,
                  ticket: {
                    requestId: phase === "p1" ? `old-${tag}` : `fresh-${tag}`,
                    subject: phase === "p1" ? "first-approver" : "second-approver",
                    toolName: ctx.toolName,
                    toolVersion: ctx.toolVersion,
                    targetResources: ctx.targetResources,
                    effectClass: ctx.effectClass,
                    argsDigest: ctx.argsDigest,
                    deadlineMs: Date.now() + 60_000,
                    requiresCrossRestartDurability: durable,
                  },
                };
              }
              return { decision: "allow", policyRev: phase };
            },
          };
          const batchMode = targetPos !== "ordinary";
          const strat = batchMode
            ? createCodeModeOrchestrationStrategy({ policyGate: gate })
            : undefined;
          if (!durable) {
            const eng = createAgentEngine({
              modelPort: makeScriptedModelPort([mkTwoCallTurn(batchMode, tag), mkDoneTurn("done")])
                .port,
              journal: new MemoryJournal(),
            });
            const h = await eng.open(
              `r29-subj-${tag}`,
              {
                target: TEST_TARGET,
                input: "go",
                tools: [toolA, toolB],
                governance: { policyGate: gate },
                ...(strat ? { toolVisibilityStrategy: strat } : {}),
              },
              `in-${tag}`,
            );
            await waitParked(eng, h);
            phase = "p2";
            await eng.submit(`r29-subj-${tag}`, `cmd-${tag}`, {
              type: "approval_decision",
              requestId: `old-${tag}`,
              approved: true,
            });
            await h.waitForTerminal();
          } else {
            const eng1 = createAgentEngine({
              modelPort: makeScriptedModelPort([mkTwoCallTurn(batchMode, tag)]).port,
              journal: new FileTransactionalJournal({ rootDir: jDir }),
              autoResumeParked: false,
            });
            const h1 = await eng1.open(
              `r29-subj-${tag}`,
              {
                target: TEST_TARGET,
                input: "go",
                tools: [toolA, toolB],
                governance: { policyGate: gate },
                ...(strat ? { toolVisibilityStrategy: strat } : {}),
              },
              `in-${tag}`,
            );
            await waitParked(eng1, h1);
            await eng1.submit(`r29-subj-${tag}`, `cmd-${tag}`, {
              type: "approval_decision",
              requestId: `old-${tag}`,
              approved: true,
            });
            phase = "p2";
            const eng2 = createAgentEngine({
              modelPort: makeScriptedModelPort([mkDoneTurn("done")]).port,
              journal: new FileTransactionalJournal({ rootDir: jDir }),
            });
            const h2 = await eng2.resume(`r29-subj-${tag}`, {
              tools: [toolA, toolB],
              governance: { policyGate: gate },
              ...(strat ? { toolVisibilityStrategy: strat } : {}),
            });
            await h2.waitForTerminal();
          }
          expect(await fs.readFile(fx, "utf8").catch(() => "")).toBe(
            targetPos === "outer_wrapper" ? "" : "b",
          );
        }
      }

      // 1C. Same subject, `p2` adds `expectedResourceVersion="must-check-r2"` without CAS capability
      //     (ordinary A & outer wrapper, with journal compaction) -> 0 writes & receipt consumed!
      for (const outerWrapper of [false, true] as const) {
        const tag = outerWrapper ? "wrap" : "ord";
        const fx = path.join(tmpDir, `fx-p01-ver-${tag}.txt`);
        const jDir = path.join(tmpDir, `j-p01-ver-${tag}`);
        const [toolA, toolB] = mkABTools(fx, { supportsCas: false });
        let phase: "p1" | "p2" = "p1";
        const parkTarget = outerWrapper ? "run_tool_batch" : "tool_a";
        const gate: PolicyGate = {
          authorize: (ctx) => {
            if (ctx.toolName === parkTarget) {
              return {
                decision: "require_approval",
                policyRev: phase,
                ticket: {
                  requestId: `old-ver-${tag}`,
                  subject: "first-approver",
                  toolName: ctx.toolName,
                  toolVersion: ctx.toolVersion,
                  targetResources: ctx.targetResources,
                  effectClass: ctx.effectClass,
                  ...(phase === "p2" ? { expectedResourceVersion: "must-check-r2" } : {}),
                  argsDigest: ctx.argsDigest,
                  deadlineMs: Date.now() + 60_000,
                  requiresCrossRestartDurability: true,
                },
              };
            }
            return { decision: "allow", policyRev: phase };
          },
        };
        const strat = outerWrapper
          ? createCodeModeOrchestrationStrategy({ policyGate: gate })
          : undefined;
        const j1 = new FileTransactionalJournal({ rootDir: jDir });
        const eng1 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkTwoCallTurn(outerWrapper, tag)]).port,
          journal: j1,
          autoResumeParked: false,
        });
        const h1 = await eng1.open(
          `r29-ver-${tag}`,
          {
            target: TEST_TARGET,
            input: "go",
            tools: [toolA, toolB],
            governance: { policyGate: gate },
            ...(strat ? { toolVisibilityStrategy: strat } : {}),
          },
          `in-ver-${tag}`,
        );
        await waitParked(eng1, h1);
        await eng1.submit(`r29-ver-${tag}`, `cmd-ver-${tag}`, {
          type: "approval_decision",
          requestId: `old-ver-${tag}`,
          approved: true,
        });
        await j1.compactRun(`r29-ver-${tag}`);
        phase = "p2";
        const j2 = new FileTransactionalJournal({ rootDir: jDir });
        const eng2 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkDoneTurn("after-refusal")]).port,
          journal: j2,
        });
        const h2 = await eng2.resume(`r29-ver-${tag}`, {
          tools: [toolA, toolB],
          governance: { policyGate: gate },
          ...(strat ? { toolVisibilityStrategy: strat } : {}),
        });
        await h2.waitForTerminal();
        await j2.compactRun(`r29-ver-${tag}`);
        expect(await fs.readFile(fx, "utf8").catch(() => "")).toBe(outerWrapper ? "" : "b");
      }

    }, 60_000);

    it("hard budget at dispatch", async () => {
      // ─── 2. P0-2: Hard budget flip across live MemoryJournal wait & cold post-commitDispatchIntent window ───
      const mkFlipBudget = () => {
        let exceeded = false;
        const lease: BudgetLease = {
          reserve: async () =>
            exceeded
              ? { granted: false, reason: "budget_exceeded", reservedTokens: 0 }
              : { granted: true, reservedTokens: 40 },
          settle: async () => undefined,
          releaseUndelivered: async () => undefined,
          snapshot: () => ({
            hardBudget: true,
            maxTotalTokens: 500,
            consumedTokens: exceeded ? 501 : 17,
            reservedPendingTokens: 0,
            consumedCostMicros: 0,
            reservedPendingCostMicros: 0,
          }),
        };
        return {
          lease,
          isExceeded: () => exceeded,
          flip: () => {
            exceeded = true;
          },
        };
      };

      // 2A. Live MemoryJournal approval wait (ordinary, batch_leaf, outer_wrapper) -> 0 writes, limit_exceeded!
      for (const targetPos of ["ordinary", "batch_leaf", "outer_wrapper"] as const) {
        const fx = path.join(tmpDir, `fx-p02-mem-${targetPos}.txt`);
        const budget = mkFlipBudget();
        const [toolA, toolB] = mkABTools(fx, { observeOverBudget: budget.isExceeded });
        const parkTarget = targetPos === "outer_wrapper" ? "run_tool_batch" : "tool_a";
        const gate: PolicyGate = {
          authorize: (ctx) =>
            ctx.toolName === parkTarget
              ? {
                  decision: "require_approval",
                  policyRev: "p1",
                  ticket: {
                    requestId: `req-mem-${targetPos}`,
                    toolName: ctx.toolName,
                    targetResources: ctx.targetResources,
                    effectClass: ctx.effectClass,
                    argsDigest: ctx.argsDigest,
                    deadlineMs: Date.now() + 60_000,
                    requiresCrossRestartDurability: false,
                  },
                }
              : { decision: "allow", policyRev: "p1" },
        };
        const batchMode = targetPos !== "ordinary";
        const strat = batchMode
          ? createCodeModeOrchestrationStrategy({ policyGate: gate })
          : undefined;
        let step2Calls = 0;
        const eng = createAgentEngine({
          modelPort: makeScriptedModelPort([
            mkTwoCallTurn(batchMode, `mem-${targetPos}`),
            mkDoneTurn("bad-step2", () => (step2Calls += 1)),
          ], 10).port,
          journal: new MemoryJournal(),
        });
        const h = await eng.open(
          `r29-p02-mem-${targetPos}`,
          {
            target: TEST_TARGET, maxOutputTokens: 30,
            input: "go",
            tools: [toolA, toolB],
            governance: { policyGate: gate, budgetLease: budget.lease },
            ...(strat ? { toolVisibilityStrategy: strat } : {}),
          },
          `in-mem-${targetPos}`,
        );
        await waitParked(eng, h);
        const before = await h.getSnapshot();
        expect(before?.facts.some(f => f.type === "approval_requested")).toBe(true);
        expect(before?.facts.some(f => f.type === "run_parked")).toBe(true);
        expect(before?.terminal).toBeUndefined();
        budget.flip();
        await eng.submit(`r29-p02-mem-${targetPos}`, `cmd-mem-${targetPos}`, {
          type: "approval_decision",
          requestId: `req-mem-${targetPos}`,
          approved: true,
        });
        const term = await h.waitForTerminal();
        expect(term.status).toBe("limit_exceeded");
        expect(step2Calls).toBe(0);
        expect(await fs.readFile(fx, "utf8").catch(() => "")).toBe("");
      }

      // 2B. Cold recovery: budget flips right AFTER `dispatch_intent` append on A (`""`) and on B (`"a"`, never `"aB"`),
      //     covering both top-level and nested batch B!
      for (const { flipTarget, batchMode, expectedFile } of [
        { flipTarget: "tool_a", batchMode: false, expectedFile: "" },
        { flipTarget: "tool_b", batchMode: false, expectedFile: "a" },
        { flipTarget: "tool_b", batchMode: true, expectedFile: "a" },
      ] as const) {
        const tag = `${batchMode ? "batch" : "ord"}-${flipTarget}`;
        const fx = path.join(tmpDir, `fx-p02-cold-${tag}.txt`);
        const jDir = path.join(tmpDir, `j-p02-cold-${tag}`);
        const budget = mkFlipBudget();
        const [toolA, toolB] = mkABTools(fx, { observeOverBudget: budget.isExceeded });
        const allowGate: PolicyGate = {
          authorize: () => ({ decision: "allow", policyRev: "p1" }),
        };
        const strat = batchMode
          ? createCodeModeOrchestrationStrategy({ policyGate: allowGate })
          : undefined;

        let crashHit!: () => void;
        const waitCrash = new Promise<void>((r) => {
          crashHit = r;
        });
        let unblockCrash!: () => void;
        const holdCrash = new Promise<void>((r) => {
          unblockCrash = r;
        });
        const j1Base = new FileTransactionalJournal({ rootDir: jDir });
        const j1Proxy = new Proxy(j1Base, {
          get(target, prop, receiver) {
            if (prop === "append") {
              return async (
                rId: string,
                expVer: number,
                ep: number,
                entries: readonly JournalRecord["entry"][],
              ) => {
                const res = await target.append(rId, expVer, ep, entries);
                if (
                  entries.some(
                    (e) => e.kind === "in_flight_turn" && e.state?.mutationsUnlocked === true,
                  )
                ) {
                  crashHit();
                  await holdCrash;
                }
                return res;
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
        const eng1 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkTwoCallTurn(batchMode, tag)], 10).port,
          journal: j1Proxy,
          autoResumeParked: false,
        });
        const h1 = await eng1.open(
          `r29-p02-cold-${tag}`,
          {
            target: TEST_TARGET, maxOutputTokens: 30,
            input: "go",
            tools: [toolA, toolB],
            governance: { policyGate: allowGate, budgetLease: budget.lease },
            ...(strat ? { toolVisibilityStrategy: strat } : {}),
          },
          `in-cold-${tag}`,
        );
        await untilCut(waitCrash, h1);

        const j2Base = new FileTransactionalJournal({ rootDir: jDir });
        const j2Proxy = new Proxy(j2Base, {
          get(target, prop, receiver) {
            if (prop === "append") {
              return async (
                rId: string,
                expVer: number,
                ep: number,
                entries: readonly JournalRecord["entry"][],
              ) => {
                const res = await target.append(rId, expVer, ep, entries);
                if (
                  entries.some(
                    (e) => e.kind === "dispatch_intent" && e.toolName === flipTarget,
                  )
                ) {
                  budget.flip();
                }
                return res;
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
        const eng2 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkDoneTurn("bad-step2")], 10).port,
          journal: j2Proxy,
        });
        const h2 = await eng2.resume(`r29-p02-cold-${tag}`, {
          tools: [toolA, toolB],
          governance: { policyGate: allowGate, budgetLease: budget.lease },
          ...(strat ? { toolVisibilityStrategy: strat } : {}),
        });
        unblockCrash();
        await h1.waitForTerminal().catch(() => undefined);
        const term2 = await h2.waitForTerminal();
        await j2Base.compactRun(`r29-p02-cold-${tag}`);
        expect(budget.isExceeded()).toBe(true);
        expect(term2.status).toBe("limit_exceeded");
        expect(await fs.readFile(fx, "utf8").catch(() => "")).toBe(expectedFile);
      }

    }, 60_000);

    it("termination after real execution and replay", async () => {
      // ─── 3. P1-3: `terminateAfterCall` across edited-args, Cutpoint 2 replay, and Accepted(job-a) ───
      // 3A. Live MemoryJournal edited-args (`authorize` returns allow+terminateAfterCall, `reauthorizeOnAcquire` returns plain allow)
      for (const batchMode of [false, true] as const) {
        const tag = batchMode ? "batch" : "ord";
        const fx = path.join(tmpDir, `fx-p13-edit-${tag}.txt`);
        const [toolA, toolB] = mkABTools(fx);
        const gate: PolicyGate = {
          authorize: (ctx) => {
            if (ctx.toolName === "tool_a") {
              if (ctx.args["v"] === "a-edited") {
                return { decision: "allow", policyRev: "p1", terminateAfterCall: true };
              }
              return {
                decision: "require_approval",
                policyRev: "p1",
                ticket: {
                  requestId: `req-edit-${tag}`,
                  toolName: ctx.toolName,
                  targetResources: ctx.targetResources,
                  effectClass: ctx.effectClass,
                  argsDigest: ctx.argsDigest,
                  deadlineMs: Date.now() + 60_000,
                  requiresCrossRestartDurability: false,
                },
              };
            }
            return { decision: "allow", policyRev: "p1" };
          },
          reauthorizeOnAcquire: () => ({ decision: "allow", policyRev: "p1" }),
        };
        const strat = batchMode
          ? createCodeModeOrchestrationStrategy({ policyGate: gate })
          : undefined;
        let step2Calls = 0;
        const eng = createAgentEngine({
          modelPort: makeScriptedModelPort([
            mkTwoCallTurn(batchMode, `edit-${tag}`),
            mkDoneTurn("bad-step2", () => (step2Calls += 1)),
          ]).port,
          journal: new MemoryJournal(),
        });
        const h = await eng.open(
          `r29-edit-${tag}`,
          {
            target: TEST_TARGET,
            input: "go",
            tools: [toolA, toolB],
            governance: { policyGate: gate },
            ...(strat ? { toolVisibilityStrategy: strat } : {}),
          },
          `in-edit-${tag}`,
        );
        await waitParked(eng, h);
        await eng.submit(`r29-edit-${tag}`, `cmd-edit-${tag}`, {
          type: "approval_decision",
          requestId: `req-edit-${tag}`,
          approved: true,
          editedArgs: { v: "a-edited" },
        });
        const term = await h.waitForTerminal();
        expect(term.status).toBe("completed");
        expect(step2Calls).toBe(0);
        expect(await fs.readFile(fx, "utf8")).toBe("a-edited");
      }

      // 3B. Cutpoint 2 replay (`not_started` + `writerStopped: true`) newly binds `terminateAfterCall: true` on recovery
      for (const batchMode of [false, true] as const) {
        const tag = batchMode ? "batch" : "ord";
        const fx = path.join(tmpDir, `fx-p13-cp2-${tag}.txt`);
        const jDir = path.join(tmpDir, `j-p13-cp2-${tag}`);
        let blockFirstExec = true;
        let hitFirstIntent!: () => void;
        const waitFirstIntent = new Promise<void>((r) => {
          hitFirstIntent = r;
        });
        let releaseFirstExec!: () => void;
        const holdFirstExec = new Promise<void>((r) => {
          releaseFirstExec = r;
        });
        const [toolA, toolB] = mkABTools(fx, {
          reconcileA: async () => ({ state: "not_started", writerStopped: true }),
          executeAOverride: async (args) => {
            if (blockFirstExec) {
              hitFirstIntent();
              await holdFirstExec;
              const err = new Error("old writer aborted before effect") as Error & {
                effectNotStarted: boolean;
                writerStopped: boolean;
              };
              err.effectNotStarted = true;
              err.writerStopped = true;
              throw err;
            }
            await fs.appendFile(fx, String(args["v"]), "utf8");
            return { kind: "completed", content: "wrote:a", isError: false };
          },
        });
        const gate1: PolicyGate = {
          authorize: () => ({ decision: "allow", policyRev: "p1" }),
        };
        const strat1 = batchMode
          ? createCodeModeOrchestrationStrategy({ policyGate: gate1 })
          : undefined;
        const eng1 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkTwoCallTurn(batchMode, `cp2-${tag}`)]).port,
          journal: new FileTransactionalJournal({ rootDir: jDir }),
          autoResumeParked: false,
        });
        const h1 = await eng1.open(
          `r29-cp2-${tag}`,
          {
            target: TEST_TARGET,
            input: "go",
            tools: [toolA, toolB],
            governance: { policyGate: gate1 },
            ...(strat1 ? { toolVisibilityStrategy: strat1 } : {}),
          },
          `in-cp2-${tag}`,
        );
        await waitFirstIntent;
        blockFirstExec = false;

        const gate2: PolicyGate = {
          authorize: () => ({ decision: "allow", policyRev: "p2" }),
          reauthorizeOnAcquire: (ctx) => ({
            decision: "allow",
            policyRev: "p2",
            ...(ctx.toolName === "tool_a" ? { terminateAfterCall: true } : {}),
          }),
        };
        const strat2 = batchMode
          ? createCodeModeOrchestrationStrategy({ policyGate: gate2 })
          : undefined;
        let step2Calls = 0;
        const eng2 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkDoneTurn("bad-step2", () => (step2Calls += 1))])
            .port,
          journal: new FileTransactionalJournal({ rootDir: jDir }),
        });
        const h2 = await eng2.resume(`r29-cp2-${tag}`, {
          tools: [toolA, toolB],
          governance: { policyGate: gate2 },
          ...(strat2 ? { toolVisibilityStrategy: strat2 } : {}),
        });
        releaseFirstExec();
        await h1.waitForTerminal().catch(() => undefined);
        const term2 = await h2.waitForTerminal();
        expect(term2.status).toBe("completed");
        expect(step2Calls).toBe(0);
        expect(await fs.readFile(fx, "utf8")).toBe("a");
      }

      // 3C. `Accepted(job-a)` with leaf `terminateAfterCall: true` (notification ok, reconcile ok, notification error -> failed)
      //     vs positive control with ONLY outer `run_tool_batch` bound (`ab` completes, then 0 Step 2 calls)!
      for (const c of [
        { name: "ord-notif-ok", batch: false, outerOnly: false, viaReconcile: false, err: false },
        { name: "batch-notif-ok", batch: true, outerOnly: false, viaReconcile: false, err: false },
        { name: "ord-reconcile-ok", batch: false, outerOnly: false, viaReconcile: true, err: false },
        { name: "ord-notif-err", batch: false, outerOnly: false, viaReconcile: false, err: true },
        { name: "batch-notif-err", batch: true, outerOnly: false, viaReconcile: false, err: true },
        { name: "outer-only-pos", batch: true, outerOnly: true, viaReconcile: false, err: false },
      ] as const) {
        const fx = path.join(tmpDir, `fx-p13-job-${c.name}.txt`);
        const jDir = path.join(tmpDir, `j-p13-job-${c.name}`);
        let acceptedCallKey = "";
        const [toolA, toolB] = mkABTools(fx, {
          reconcileA: c.viaReconcile
            ? async () => {
                await fs.appendFile(fx, "a", "utf8");
                return {
                  state: "committed",
                  writerStopped: true,
                  outcome: { kind: "completed", content: "job-a-reconciled", isError: false },
                };
              }
            : undefined,
          executeAOverride: async (_args, ctx) => {
            acceptedCallKey = ctx.callKey;
            return {
              kind: "accepted",
              jobId: `job-${c.name}`,
              ownerEpoch: ctx.writerEpoch,
              targetResources: [`file:${fx}`],
              deadlineMs: Date.now() + 60_000,
              finalCommitEpochFenced: true,
            };
          },
        });
        const gate: PolicyGate = {
          authorize: (ctx) => ({
            decision: "allow",
            policyRev: "p1",
            ...(c.outerOnly
              ? ctx.toolName === "run_tool_batch"
                ? { terminateAfterCall: true }
                : {}
              : ctx.toolName === "tool_a"
                ? { terminateAfterCall: true }
                : {}),
          }),
        };
        const strat = c.batch
          ? createCodeModeOrchestrationStrategy({ policyGate: gate })
          : undefined;
        const j1 = new FileTransactionalJournal({ rootDir: jDir });
        const eng1 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkTwoCallTurn(c.batch, c.name)]).port,
          journal: j1,
          autoResumeParked: false,
        });
        const runId = `r29-job-${c.name}`;
        const h1 = await eng1.open(
          runId,
          {
            target: TEST_TARGET,
            input: "go",
            tools: [toolA, toolB],
            governance: { policyGate: gate },
            ...(strat ? { toolVisibilityStrategy: strat } : {}),
          },
          `in-${c.name}`,
        );
        await waitParked(eng1, h1);
        if (!c.viaReconcile) {
          if (!c.err) {
            await fs.appendFile(fx, "a", "utf8");
          }
          await eng1.submit(runId, `cmd-job-${c.name}`, {
            type: "external_job_result",
            callKey: acceptedCallKey,
            jobId: `job-${c.name}`,
            writerStopped: true,
            outcome: {
              kind: "completed",
              content: c.err ? "job-a-business-error" : "job-a-ok",
              isError: c.err,
            },
          });
        }
        await j1.compactRun(runId);

        let step2Calls = 0;
        const eng2 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkDoneTurn("bad-step2", () => (step2Calls += 1))])
            .port,
          journal: new FileTransactionalJournal({ rootDir: jDir }),
        });
        const h2 = await eng2.resume(runId, {
          tools: [toolA, toolB],
          governance: { policyGate: gate },
          ...(strat ? { toolVisibilityStrategy: strat } : {}),
        });
        const term2 = await h2.waitForTerminal();
        expect(step2Calls).toBe(0);
        expect(term2.status).toBe(c.err ? "failed" : "completed");
        expect(await fs.readFile(fx, "utf8").catch(() => "")).toBe(
          c.outerOnly ? "ab" : c.err ? "" : "a",
        );
      }

    }, 60_000);

    it("post-lock policy and ticket validity", async () => {
      // ─── 4. R30: Post-lock required `authorize` re-check, live/cold approval deadline validity across async handoffs, and `terminateAfterCall` across `park_approval` ───
      // 4A. Stateless PolicyGate (only `authorize`, no `reauthorizeOnAcquire`) flips allow -> deny while ResourceLockCoordinator holds lock (ordinary & batch leaf).
      for (const batchMode of [false, true] as const) {
        const tag = batchMode ? "batch-leaf" : "ordinary";
        const fx = path.join(tmpDir, `fx-r30-lock-${tag}.txt`);
        const [toolA, toolB] = mkABTools(fx);
        const locks = new ResourceLockCoordinator();
        const held = await locks.acquire([`file:${fx}`], "write");
        let policyChanged = false;
        let authorizeACalls = 0;
        let signalFirstAuth!: () => void;
        const firstAuthSeen = new Promise<void>((r) => {
          signalFirstAuth = r;
        });
        const gate: PolicyGate = {
          authorize: (ctx) => {
            if (ctx.toolName === "tool_a") {
              authorizeACalls += 1;
              signalFirstAuth();
              return policyChanged
                ? { decision: "deny", reason: "permission_updated", policyRev: "p2" }
                : { decision: "allow", policyRev: "p1" };
            }
            return { decision: "allow", policyRev: "p1" };
          },
        };
        const strat = batchMode
          ? createCodeModeOrchestrationStrategy({ policyGate: gate })
          : undefined;
        const eng = createAgentEngine({
          modelPort: makeScriptedModelPort([mkTwoCallTurn(batchMode, `lock-${tag}`), mkDoneTurn("done")])
            .port,
          lockCoordinator: locks,
        });
        const h = await eng.open(
          `r30-lock-${tag}`,
          {
            target: TEST_TARGET,
            input: "go",
            tools: [toolA, toolB],
            governance: { policyGate: gate },
            ...(strat ? { toolVisibilityStrategy: strat } : {}),
          },
          `in-lock-${tag}`,
        );
        await firstAuthSeen;
        policyChanged = true;
        held.release();
        const term = await h.waitForTerminal();
        expect(term.status).toBe("completed");
        expect(authorizeACalls).toBeGreaterThanOrEqual(2);
        expect(await fs.readFile(fx, "utf8").catch(() => "")).toBe("b");
      }

      // 4B. Approval ticket deadline validity across async `authorize` wait and `dispatch_intent` commit (live & cold; ordinary, batch leaf, outer wrapper; identical, tightened, and extended fresh deadlines) vs unexpired controls.
      const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
      for (const c of [
        { name: "unexpired-ctrl", durable: false, batch: false, outer: false, waitStage: "none", rel: "same" },
        { name: "live-commit-ord", durable: false, batch: false, outer: false, waitStage: "commit", rel: "same" },
        { name: "cold-commit-ord", durable: true, batch: false, outer: false, waitStage: "commit", rel: "same" },
        { name: "live-commit-leaf", durable: false, batch: true, outer: false, waitStage: "commit", rel: "same" },
        { name: "live-commit-outer", durable: false, batch: true, outer: true, waitStage: "commit", rel: "same" },
        { name: "cold-commit-outer", durable: true, batch: true, outer: true, waitStage: "commit", rel: "same" },
        { name: "cold-policy-ord", durable: true, batch: false, outer: false, waitStage: "policy", rel: "same" },
        { name: "cold-policy-leaf", durable: true, batch: true, outer: false, waitStage: "policy", rel: "same" },
        { name: "cold-policy-outer", durable: true, batch: true, outer: true, waitStage: "policy", rel: "same" },
        { name: "short-unexpired-ctrl", durable: false, batch: false, outer: false, waitStage: "none", rel: "shorter" },
        { name: "short-live-ord", durable: false, batch: false, outer: false, waitStage: "commit", rel: "shorter" },
        { name: "short-cold-ord", durable: true, batch: false, outer: false, waitStage: "commit", rel: "shorter" },
        { name: "short-live-leaf", durable: false, batch: true, outer: false, waitStage: "commit", rel: "shorter" },
        { name: "short-cold-leaf", durable: true, batch: true, outer: false, waitStage: "commit", rel: "shorter" },
        { name: "short-live-outer", durable: false, batch: true, outer: true, waitStage: "commit", rel: "shorter" },
        { name: "short-cold-outer", durable: true, batch: true, outer: true, waitStage: "commit", rel: "shorter" },
        { name: "longer-fresh-orig-exp", durable: false, batch: false, outer: false, waitStage: "commit", rel: "longer" },
      ] as const) {
        const fx = path.join(tmpDir, `fx-r30-exp-${c.name}.txt`);
        const jDir = path.join(tmpDir, `j-r30-exp-${c.name}`);
        const [toolA, toolB] = mkABTools(fx);
        const focusTool = c.outer ? "run_tool_batch" : "tool_a";
        let phase = 0;
        let issuedDeadline = 0;
        let activeDeadline = 0;
        let dispatchDelays = 0;
        const gate: PolicyGate = {
          authorize: async (ctx) => {
            if (ctx.toolName !== focusTool) return { decision: "allow", policyRev: "p1" };
            if (phase === 0) {
              issuedDeadline =
                Date.now() + (c.rel === "shorter" || c.waitStage === "none" ? 30_000 : 800);
              activeDeadline = issuedDeadline;
            } else {
              if (c.rel === "shorter") {
                activeDeadline = Date.now() + (c.waitStage === "none" ? 5_000 : 350);
              } else if (c.rel === "longer") {
                activeDeadline = Date.now() + 30_000;
              }
              if (c.waitStage === "policy") {
                await sleepMs(Math.max(1, activeDeadline - Date.now() + 30));
              }
            }
            return {
              decision: "require_approval",
              policyRev: "p1",
              ticket: {
                requestId: phase === 0 ? "old" : "fresh",
                subject: "first",
                toolName: ctx.toolName,
                toolVersion: ctx.toolVersion,
                targetResources: ctx.targetResources,
                effectClass: ctx.effectClass,
                argsDigest: ctx.argsDigest,
                deadlineMs: activeDeadline,
                requiresCrossRestartDurability: false,
              },
            };
          },
        };
        const wrapAppendDelay = <T extends JournalPort>(base: T): T =>
          new Proxy(base, {
            get(target, prop) {
              if (prop === "append") {
                return async (...args: Parameters<JournalPort["append"]>) => {
                  const res = await target.append(...args);
                  const entries = args[3];
                  if (
                    c.waitStage === "commit" &&
                    dispatchDelays === 0 &&
                    entries.some((e) => e.kind === "dispatch_intent" && e.toolName === focusTool)
                  ) {
                    dispatchDelays += 1;
                    const targetBoundary = c.rel === "longer" ? issuedDeadline : activeDeadline;
                    await sleepMs(Math.max(1, targetBoundary - Date.now() + 30));
                  }
                  return res;
                };
              }
              const val = Reflect.get(target, prop, target);
              return typeof val === "function" ? val.bind(target) : val;
            },
          });
        const strat = c.batch
          ? createCodeModeOrchestrationStrategy({ policyGate: gate })
          : undefined;
        const base1: JournalPort = c.durable
          ? new FileTransactionalJournal({ rootDir: jDir })
          : new MemoryJournal();
        const eng1 = createAgentEngine({
          modelPort: makeScriptedModelPort([
            mkTwoCallTurn(c.batch, `exp-${c.name}`),
            mkDoneTurn("done-1"),
          ]).port,
          journal: wrapAppendDelay(base1),
          autoResumeParked: false,
        });
        const runId = `r30-exp-${c.name}`;
        const h1 = await eng1.open(
          runId,
          {
            target: TEST_TARGET,
            input: "go",
            tools: [toolA, toolB],
            governance: { policyGate: gate },
            ...(strat ? { toolVisibilityStrategy: strat } : {}),
          },
          `in-${c.name}`,
        );
        await waitParked(eng1, h1);
        phase = 1;
        await eng1.submit(runId, `cmd-exp-${c.name}`, {
          type: "approval_decision",
          requestId: "old",
          approved: true,
        });
        const term = c.durable
          ? await (
              await createAgentEngine({
                modelPort: makeScriptedModelPort([mkDoneTurn("done-2")]).port,
                journal: wrapAppendDelay(new FileTransactionalJournal({ rootDir: jDir })),
              }).resume(runId, {
                tools: [toolA, toolB],
                governance: { policyGate: gate },
                ...(strat ? { toolVisibilityStrategy: strat } : {}),
              })
            ).waitForTerminal()
          : await h1.waitForTerminal();
        expect(term.status).toBe("completed");
        expect(await fs.readFile(fx, "utf8").catch(() => "")).toBe(
          c.waitStage === "none" ? "ab" : c.outer ? "" : "b",
        );
      }

    }, 60_000);

    it("writer takeover and reapproval", async () => {
      // 4C. Cold recovery newly binds `terminateAfterCall: true` on `authorize` while `reauthorizeOnAcquire` parks for approval -> preserved across approval, `compactRun`, and subsequent plain-`allow` resume (ordinary, batch leaf, outer wrapper) vs unbound control.
      for (const c of [
        { name: "ord-bound", batch: false, outer: false, bind: true },
        { name: "leaf-bound", batch: true, outer: false, bind: true },
        { name: "outer-bound", batch: true, outer: true, bind: true },
        { name: "ord-control", batch: false, outer: false, bind: false },
      ] as const) {
        const fx = path.join(tmpDir, `fx-r30-reapp-${c.name}.txt`);
        const jDir = path.join(tmpDir, `j-r30-reapp-${c.name}`);
        const [toolA, toolB] = mkABTools(fx);
        const focusTool = c.outer ? "run_tool_batch" : "tool_a";
        let cutOnce = false;
        let hitCut!: () => void;
        let releaseOld!: () => void;
        const reachedCut = new Promise<void>((r) => {
          hitCut = r;
        });
        const holdOld = new Promise<void>((r) => {
          releaseOld = r;
        });
        const j1Base = new FileTransactionalJournal({ rootDir: jDir });
        const j1 = new Proxy(j1Base, {
          get(target, prop) {
            if (prop === "append") {
              return async (...args: Parameters<JournalPort["append"]>) => {
                const res = await target.append(...args);
                if (
                  !cutOnce &&
                  args[3].some(
                    (e) =>
                      e.kind === "in_flight_turn" && e.state?.mutationsUnlocked === true,
                  )
                ) {
                  cutOnce = true;
                  hitCut();
                  await holdOld;
                }
                return res;
              };
            }
            const val = Reflect.get(target, prop, target);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
        const allowGate: PolicyGate = {
          authorize: () => ({ decision: "allow", policyRev: "p1" }),
        };
        const eng1 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkTwoCallTurn(c.batch, `reapp-${c.name}`)]).port,
          journal: j1,
          autoResumeParked: false,
        });
        const runId = `r30-reapp-${c.name}`;
        const h1 = await eng1.open(
          runId,
          {
            target: TEST_TARGET,
            input: "go",
            tools: [toolA, toolB],
            governance: { policyGate: allowGate },
            ...(c.batch
              ? {
                  toolVisibilityStrategy: createCodeModeOrchestrationStrategy({
                    policyGate: allowGate,
                  }),
                }
              : {}),
          },
          `in-${c.name}`,
        );
        await reachedCut;

        const resumeGate: PolicyGate = {
          authorize: (ctx) => ({
            decision: "allow",
            policyRev: "p2",
            ...(c.bind && ctx.toolName === focusTool ? { terminateAfterCall: true } : {}),
          }),
          reauthorizeOnAcquire: (ctx) =>
            ctx.toolName === focusTool && !ctx.approvedRequestId
              ? {
                  decision: "require_approval",
                  policyRev: "p2",
                  ticket: {
                    requestId: `again-${c.name}`,
                    subject: "first",
                    toolName: ctx.toolName,
                    toolVersion: ctx.toolVersion,
                    targetResources: ctx.targetResources,
                    effectClass: ctx.effectClass,
                    argsDigest: ctx.argsDigest,
                    deadlineMs: Date.now() + 60_000,
                    requiresCrossRestartDurability: false,
                  },
                }
              : { decision: "allow", policyRev: "p2" },
        };
        const resumeOpts = {
          tools: [toolA, toolB],
          governance: { policyGate: resumeGate },
          ...(c.batch
            ? {
                toolVisibilityStrategy: createCodeModeOrchestrationStrategy({
                  policyGate: resumeGate,
                }),
              }
            : {}),
        };
        let postResumeRequests = 0;
        const j2 = new FileTransactionalJournal({ rootDir: jDir });
        const eng2 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkDoneTurn("done-2", () => (postResumeRequests += 1))])
            .port,
          journal: j2,
          autoResumeParked: false,
        });
        const h2 = await eng2.resume(runId, resumeOpts);
        await waitParked(eng2, h2);
        releaseOld();
        // The old handle follows this same run. Its terminal needs the approval below.
        const original = h1.waitForTerminal();
        await eng2.submit(runId, `cmd-reapp-${c.name}`, {
          type: "approval_decision",
          requestId: `again-${c.name}`,
          approved: true,
        });
        await j2.compactRun(runId);

        const eng3 = createAgentEngine({
          modelPort: makeScriptedModelPort([mkDoneTurn("done-3", () => (postResumeRequests += 1))])
            .port,
          journal: new FileTransactionalJournal({ rootDir: jDir }),
        });
        const h3 = await eng3.resume(runId, resumeOpts);
        const term3 = await h3.waitForTerminal();
        expect(await original).toEqual(term3);
        expect(term3.status).toBe("completed");
        expect(postResumeRequests).toBe(c.bind ? 0 : 1);
        expect(await fs.readFile(fx, "utf8").catch(() => "")).toBe(
          c.bind ? (c.outer ? "ab" : "a") : "ab",
        );
      }
    }, 60_000);
  });
});
