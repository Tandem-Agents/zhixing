import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileArtifactSpillStore,
  FileTransactionalJournal,
  ResourceLockCoordinator,
  StaleWriterEpochError,
  createAgentEngine,
  type ModelPort,
  type ModelStreamFrame,
  type ModelTargetDescriptor,
  type PolicyGate,
} from "@zhixing-ai/agent-engine/durable";
import { createBashTool } from "../bash.js";
import { createEditTool } from "../edit.js";
import {
  ABSENT_FILE_VERSION,
  CasGuaranteeUnsupportedError,
  FileSharingViolationError,
  PostCommitReceiptPersistenceError,
  PreCommitReceiptUnavailableError,
  computeFileResourceVersion,
  reconcileDurableWriteReceipt,
  resolveCasTargetAndLockPaths,
  writeFileWithCas,
} from "../file-cas.js";
import { adaptToolDefinitionToEngineSpec, createBuiltinToolPort } from "../tool-port.js";
import { createSkillMaterializeTool } from "../skill-v2.js";
import { createWriteTool } from "../write.js";

const TEST_TARGET: ModelTargetDescriptor = {
  provider: "mock",
  endpoint: "https://mock.local",
  authDomain: "default",
  protocol: "openai-responses",
  model: "mock-1",
};

function makeScriptedPort(
  turns: readonly (() => AsyncIterable<ModelStreamFrame>)[],
): ModelPort {
  let idx = 0;
  return {
    canContinue: () => true,
    stream() {
      const fn = turns[idx++];
      if (!fn) {
        return (async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield { type: "text_delta", frameSeq: 2, text: "done" } as const;
          yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
        })();
      }
      return fn();
    },
  };
}

describe("Unit 2 Local Effect Leaves: File CAS, Durable Receipts, Fence Verification & Process Tree Isolation", () => {
  let tmpDir: string;
  let receiptDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "zx-u2-tools-"));
    receiptDir = path.join(tmpDir, ".receipts");
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it.each([false, true])("binds the exported file independently of its package, changed=%s", async changed => {
    if (process.platform !== "win32") return;
    const file = path.join(tmpDir, "document.txt");
    const alias = path.join(tmpDir, "original.txt");
    await fs.writeFile(file, "original");
    await fs.link(file, alias);
    const original = await computeFileResourceVersion(file);
    const journal = new FileTransactionalJournal({ rootDir: path.join(tmpDir, "journal") });
    const load = vi.fn(async () => ({ resource: "text", packageVersion: "package-v1", content: "export" }));
    const tool = createSkillMaterializeTool({ readMaterializeResource: load } as never);
    const tools = createBuiltinToolPort([tool], {
      workingDirectory: tmpDir, durableReceiptDir: receiptDir, fenceVerifier: journal.createFenceVerifier(),
    });
    const modelPort = makeScriptedPort([async function* () {
      const id = { sourceIndex: 0, providerCallId: "export" };
      yield { type: "tool_call_start", ...id, name: tool.name };
      yield { type: "tool_call_delta", ...id, argsFragment: JSON.stringify({
        id: "user:sample", resource: "text", expectedVersion: "package-v1", path: " document.txt ", overwrite: true,
      }) };
      yield { type: "tool_call_end", ...id };
      yield { type: "turn_end", stopReason: "tool_use" };
    }]);
    const policyGate: PolicyGate = { authorize: c => ({ decision: "require_approval", policyRev: "1",
      ticket: { ...c, requestId: "export", deadlineMs: Date.now() + 30000 } }) };
    const engine = createAgentEngine({ journal, modelPort });
    const handle = await engine.open("r", { target: TEST_TARGET, input: "export", tools, governance: { policyGate } }, "i");
    await vi.waitFor(async () => expect((await journal.getParkedState("r"))?.pendingApprovals[0]?.ticket.expectedResourceVersion)
      .toBe(original), { timeout: 5000 });
    if (changed) await fs.writeFile(file, "external");
    await engine.submit("r", "reply", { type: "approval_decision", requestId: "export", approved: true });
    const end = await handle.waitForTerminal();
    expect(await fs.readFile(file, "utf8")).toBe(changed ? "external" : "export");
    expect(await fs.readFile(alias, "utf8")).toBe(changed ? "external" : "original");
    expect(load).toHaveBeenCalledTimes(changed ? 0 : 1);
    expect((await journal.read("r")).filter(row => row.entry.kind === "dispatch_intent")).toHaveLength(changed ? 0 : 1);
    if (!changed) {
      expect(end.settlements[0]!.writeReceipt?.resourceVersionAfter).toBe(await computeFileResourceVersion(file));
      expect((await tools[0]!.reconcile!(end.settlements[0]!.callKey)).state).toBe("committed");
    }
  }, 20000);

  it("refuses write & edit with 0 overwrite when external writer changes file version before CAS commit", async () => {
    const targetFile = path.join(tmpDir, "memo.txt");
    await fs.writeFile(targetFile, "v1-initial", "utf8");
    const v1 = await computeFileResourceVersion(targetFile);

    // External non-managed process modifies file before write/edit executes.
    await fs.writeFile(targetFile, "v2-external-change", "utf8");

    const writeTool = createWriteTool();
    const writeRes = await writeTool.call(
      { path: "memo.txt", content: "v3-stale-agent-write" },
      { workingDirectory: tmpDir, expectedResourceVersion: v1 },
    );
    expect(writeRes.isError).toBe(true);
    expect(writeRes.content).toContain("CAS version mismatch");
    expect(writeRes.writeReceipt?.committed).toBe(false);
    expect(await fs.readFile(targetFile, "utf8")).toBe("v2-external-change");

    const editTool = createEditTool();
    const editRes = await editTool.call(
      { path: "memo.txt", old_string: "v2-external", new_string: "v3-stale-edit" },
      { workingDirectory: tmpDir, expectedResourceVersion: v1 },
    );
    expect(editRes.isError).toBe(true);
    expect(editRes.content).toContain("CAS version mismatch");
    expect(editRes.writeReceipt?.committed).toBe(false);
    expect(await fs.readFile(targetFile, "utf8")).toBe("v2-external-change");
  });

  it("consumes a local edit permit once and leaves no parent on refused version", async () => {
    const [edit, write] = createBuiltinToolPort([createEditTool(), createWriteTool()], { workingDirectory: tmpDir });
    const ctx = { runId: "r", writerEpoch: 1, abortSignal: new AbortController().signal,
      callKey: "c", effectIdempotencyKey: "eff", dispatchPermit: "p" };
    const file = path.join(tmpDir, "single.txt");
    await fs.writeFile(file, "a");
    const args = { path: "single.txt", old_string: "a", new_string: "aa", replace_all: true };
    const derived = { ...ctx, abortSignal: AbortSignal.any([ctx.abortSignal]) };
    const two = await Promise.allSettled([edit!.execute(args, ctx), edit!.execute(args, derived)]);
    expect(two.map(r => r.status)).toEqual(["fulfilled", "rejected"]);
    for (const abortSignal of [ctx.abortSignal, derived.abortSignal, new AbortController().signal]) {
      await expect(edit!.execute(args, { ...ctx, abortSignal })).rejects.toThrow(/reused/);
      await expect(write!.execute({ path: "single.txt", content: "wrong" },
        { ...ctx, callKey: "different", abortSignal })).rejects.toThrow(/reused/);
    }
    expect(await fs.readFile(file, "utf8")).toBe("aa");
    const refused = await write!.execute({ path: "missing/target", content: "never",
      expectedResourceVersion: "sha256:" + "0".repeat(64) }, { ...ctx, dispatchPermit: "second" });
    expect(refused).toMatchObject({ isError: true, writeReceipt: { committed: false } });
    await expect(fs.access(path.join(tmpDir, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("persists durable write receipts for read-only reconcile & idempotent replay, and enforces writerEpoch + single-use dispatchPermit + non-CAS refusal at ToolPort", async () => {
    const journalDir = path.join(tmpDir, ".journal");
    const journal = new FileTransactionalJournal({ rootDir: journalDir });
    await journal.openRun({
      runId: "r-fence",
      inputId: "in-1",
      payloadDigest: "d1",
      writerEpoch: 1,
    });
    await journal.append("r-fence", 0, 1, [
      {
        kind: "dispatch_intent",
        callKey: "call-1",
        providerCallId: "p-call-1",
        sourceIndex: 0,
        toolName: "write",
        effectClass: "stateful_local",
        effectIdempotencyKey: "r-fence:call-1",
        argsDigest: "d-call-1",
        args: { path: "doc.txt", content: "first-write" },
        dispatchPermit: "permit-1",
        targetResources: [`file:${path.join(tmpDir, "doc.txt")}`],
        conflictDomain: "workspace",
        effectOutcome: "pending",
        writerLiveness: "alive",
      },
    ]);

    const [writeSpec, bashSpec] = createBuiltinToolPort([createWriteTool(), createBashTool()], {
      workingDirectory: tmpDir,
      durableReceiptDir: receiptDir,
      fenceVerifier: journal.createFenceVerifier(),
    });
    expect(writeSpec!.supportsCasPrecondition).toBe(true);
    // Local file receipts live outside the target inode, so blind missing-key replay is NEVER enabled.
    expect(writeSpec!.supportsIdempotentReplay).toBeUndefined();
    expect(bashSpec!.supportsCasPrecondition).toBeUndefined();

    // 1. Valid epoch 1 write succeeds and persists durable receipt for reconcile.
    const out1 = await writeSpec!.execute(
      { path: "doc.txt", content: "first-write" },
      {
        runId: "r-fence",
        callKey: "call-1",
        writerEpoch: 1,
        dispatchPermit: "permit-1",
        effectIdempotencyKey: "r-fence:call-1",
        abortSignal: new AbortController().signal,
      },
    );
    expect(typeof out1 !== "string" && out1.kind === "completed" && !out1.isError).toBe(true);
    expect(await fs.readFile(path.join(tmpDir, "doc.txt"), "utf8")).toBe("first-write");

    const rec = await writeSpec!.reconcile!("call-1");
    expect(rec.state).toBe("committed");
    expect(rec.writerStopped).toBe(true);
    expect(rec.finalCommitEpochFenced).toBeUndefined();

    // 2. Reused dispatchPermit rejected BEFORE touching disk — even across a BRAND NEW journal + ToolPort instance!
    const freshJournal = new FileTransactionalJournal({ rootDir: journalDir });
    const [freshWriteSpec] = createBuiltinToolPort([createWriteTool()], {
      workingDirectory: tmpDir,
      durableReceiptDir: receiptDir,
      fenceVerifier: freshJournal.createFenceVerifier(),
    });
    await expect(
      freshWriteSpec!.execute(
        { path: "doc.txt", content: "duplicate-permit-write" },
        {
          runId: "r-fence",
          callKey: "call-2",
          writerEpoch: 1,
          dispatchPermit: "permit-1",
          effectIdempotencyKey: "r-fence:call-2",
          abortSignal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow(/dispatchPermit|consumed/u);
    expect(await fs.readFile(path.join(tmpDir, "doc.txt"), "utf8")).toBe("first-write");

    // 3. Advance epoch to 2 -> stale epoch 1 write rejected with 0 overwrite!
    await journal.claimRun("r-fence", 2);
    await expect(
      writeSpec!.execute(
        { path: "doc.txt", content: "stale-epoch-write" },
        {
          runId: "r-fence",
          callKey: "call-3",
          writerEpoch: 1,
          dispatchPermit: "permit-3",
          effectIdempotencyKey: "r-fence:call-3",
          abortSignal: new AbortController().signal,
        },
      ),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof Error &&
        (err instanceof StaleWriterEpochError || err.message.includes("Stale writerEpoch"))
      );
    });
    expect(await fs.readFile(path.join(tmpDir, "doc.txt"), "utf8")).toBe("first-write");

    // 4. Strong-precondition write on non-CAS tool (`bash`) refused before execution!
    const bashRefusal = await bashSpec!.execute(
      { command: "echo SHOULD_NOT_RUN > escaped.txt" },
      {
        runId: "r-fence",
        callKey: "call-4",
        writerEpoch: 2,
        dispatchPermit: "permit-4",
        effectIdempotencyKey: "r-fence:call-4",
        expectedResourceVersion: "sha256:abc",
        abortSignal: new AbortController().signal,
      },
    );
    expect(typeof bashRefusal !== "string" && bashRefusal.kind === "completed").toBe(true);
    if (typeof bashRefusal !== "string" && bashRefusal.kind === "completed") {
      expect(bashRefusal.isError).toBe(true);
      expect(String(bashRefusal.content)).toContain("does not support expectedResourceVersion CAS");
    }
    await expect(fs.access(path.join(tmpDir, "escaped.txt"))).rejects.toThrow();
  });

  it("isolates conflict domain lock & seals uncertain when bash fails 3-proof process tree verification inside AgentEngine", async () => {
    const sharedLocks = new ResourceLockCoordinator();
    const unverifiedBash = adaptToolDefinitionToEngineSpec(
      createBashTool({
        overrideExitProofForTest: (proof) => ({
          ...proof,
          descendantsExited: false,
          writerStopped: false,
        }),
      }),
      { workingDirectory: tmpDir },
    );

    const cmd = process.platform === "win32" ? "ping -n 20 127.0.0.1" : "sleep 20";
    const port = makeScriptedPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield {
          type: "tool_call_start",
          frameSeq: 2,
          sourceIndex: 0,
          providerCallId: "b1",
          name: "bash",
        };
        yield {
          type: "tool_call_delta",
          frameSeq: 3,
          sourceIndex: 0,
          providerCallId: "b1",
          argsFragment: JSON.stringify({ command: cmd, timeout: 250 }),
        };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "b1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
    ]);

    const engine = createAgentEngine({ modelPort: port, lockCoordinator: sharedLocks });
    const term = await engine.run({
      target: TEST_TARGET,
      input: "run slow command",
      tools: [unverifiedBash],
    });

    expect(term.status).toBe("uncertain");
    expect(term.unconfirmedEffects.length).toBe(1);
    expect(sharedLocks.activeHoldCount).toBeGreaterThan(0);

    // Submitting verified writer_termination_proof releases the isolated lock immediately!
    const callKey = term.unconfirmedEffects[0]!.callKey;
    await engine.submit(term.runId, "proof-1", {
      type: "writer_termination_proof",
      callKey,
      evidence: "operator verified process tree gone",
    });
    expect(sharedLocks.activeHoldCount).toBe(0);
  }, 15_000);

  it("defends mid-staging external unmanaged writer races (both existing-file kernel CAS and absent O_CREAT|O_EXCL), enforces trusted context.expectedResourceVersion, and refuses unguarded targets pre-effect", async () => {
    // 1. Mid-staging external writer modifies existing target AFTER pre-check and BEFORE final commit!
    const raceFile = path.join(tmpDir, "race.txt");
    await fs.writeFile(raceFile, "v1-before-race", "utf8");
    const v1 = await computeFileResourceVersion(raceFile);

    const raceRes = await writeFileWithCas({
      filePath: raceFile,
      content: "agent-stale-overwrite",
      expectedResourceVersion: v1,
      durableReceiptDir: receiptDir,
      onBeforeFinalCommitForTest: async () => {
        // Unmanaged external process writes new content right before kernel commit!
        await fs.writeFile(raceFile, "v2-unmanaged-external-winner", "utf8");
      },
    });
    expect(raceRes.ok).toBe(false);
    if (!raceRes.ok) {
      expect(raceRes.reason).toBe("cas_version_mismatch");
    }
    expect(await fs.readFile(raceFile, "utf8")).toBe("v2-unmanaged-external-winner");

    // 2. Atomic `absent` create (`O_CREAT|O_EXCL`): external writer creates file mid-flight -> refused with 0 clobber!
    const absentFile = path.join(tmpDir, "fresh-create.txt");
    const absentRaceRes = await writeFileWithCas({
      filePath: absentFile,
      content: "agent-create",
      expectedResourceVersion: ABSENT_FILE_VERSION,
      durableReceiptDir: receiptDir,
      onBeforeFinalCommitForTest: async () => {
        await fs.writeFile(absentFile, "external-created-first", "utf8");
      },
    });
    expect(absentRaceRes.ok).toBe(false);
    expect(await fs.readFile(absentFile, "utf8")).toBe("external-created-first");

    // 3. Trusted `context.expectedResourceVersion` strictly overrides forged `input.expectedResourceVersion`!
    const trustedFile = path.join(tmpDir, "trusted.txt");
    await fs.writeFile(trustedFile, "v2-live", "utf8");
    const v2Live = await computeFileResourceVersion(trustedFile);
    const writeTool = createWriteTool();
    const forgedWriteRes = await writeTool.call(
      {
        path: "trusted.txt",
        content: "forged-bypass",
        expectedResourceVersion: v2Live,
      },
      {
        workingDirectory: tmpDir,
        expectedResourceVersion: "sha256:stale-context-bound-version",
      },
    );
    expect(forgedWriteRes.isError).toBe(true);
    expect(forgedWriteRes.writeReceipt?.committed).toBe(false);
    expect(await fs.readFile(trustedFile, "utf8")).toBe("v2-live");

    const editTool = createEditTool();
    const forgedEditRes = await editTool.call(
      {
        path: "trusted.txt",
        old_string: "v2-live",
        new_string: "forged-edit",
        expectedResourceVersion: v2Live,
      },
      {
        workingDirectory: tmpDir,
        expectedResourceVersion: "sha256:stale-context-bound-version",
      },
    );
    expect(forgedEditRes.isError).toBe(true);
    expect(forgedEditRes.writeReceipt?.committed).toBe(false);
    expect(await fs.readFile(trustedFile, "utf8")).toBe("v2-live");

    // 4. Unguarded target (`unmanagedWriterProtection: "none"` or `supportsCasForTarget: () => false`) refused pre-effect!
    const [unguardedWriteSpec] = createBuiltinToolPort([createWriteTool()], {
      workingDirectory: tmpDir,
      unmanagedWriterProtection: "none",
    });
    expect(unguardedWriteSpec!.supportsCasPrecondition).toBeUndefined();
    const unguardedRes = await unguardedWriteSpec!.execute(
      { path: "trusted.txt", content: "should-not-write" },
      {
        runId: "r-unguarded",
        callKey: "c-unguarded",
        writerEpoch: 1,
        dispatchPermit: "p-unguarded",
        effectIdempotencyKey: "r-unguarded:c-unguarded",
        expectedResourceVersion: v2Live,
        abortSignal: new AbortController().signal,
      },
    );
    expect(typeof unguardedRes !== "string" && unguardedRes.kind === "completed" && unguardedRes.isError).toBe(true);
    expect(await fs.readFile(trustedFile, "utf8")).toBe("v2-live");
  });

  it("refuses pre-effect when receipt dir is unwritable, and settles honest uncertain (never generic error) when receipt persistence fails AFTER target mutation", async () => {
    // 1. Pre-write unwritable receipt path (file blocking receiptDir) -> refuses BEFORE mutating target!
    const blockedReceiptPath = path.join(tmpDir, "not-a-directory-blocker");
    await fs.writeFile(blockedReceiptPath, "blocking-file", "utf8");
    const preCheckFile = path.join(tmpDir, "untouched.txt");
    await fs.writeFile(preCheckFile, "original-bytes", "utf8");

    await expect(
      writeFileWithCas({
        filePath: preCheckFile,
        content: "must-not-mutate",
        durableReceiptDir: blockedReceiptPath,
        effectIdempotencyKey: "k-pre-unwritable",
      }),
    ).rejects.toBeInstanceOf(PreCommitReceiptUnavailableError);
    expect(await fs.readFile(preCheckFile, "utf8")).toBe("original-bytes");

    // 2. Post-mutation receipt failure -> target HAS new content AND throws PostCommitReceiptPersistenceError (effectFailedCleanly=false)!
    const postFailFile = path.join(tmpDir, "post-fail.txt");
    await fs.writeFile(postFailFile, "before-post-fail", "utf8");
    const postReceiptDir = path.join(tmpDir, "post-receipts");
    await expect(
      writeFileWithCas({
        filePath: postFailFile,
        content: "after-post-fail",
        durableReceiptDir: postReceiptDir,
        effectIdempotencyKey: "k-post-fail",
        onAfterTargetMutationBeforeReceiptForTest: async () => {
          // Remove receipt dir and put a blocking file in its place so final receipt rename fails AFTER target mutation!
          await fs.rm(postReceiptDir, { recursive: true, force: true });
          await fs.writeFile(postReceiptDir, "blocked-after-mutation", "utf8");
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof PostCommitReceiptPersistenceError &&
        err.effectFailedCleanly === false &&
        err.writerStopped === true
      );
    });
    expect(await fs.readFile(postFailFile, "utf8")).toBe("after-post-fail");

    // 3. Natural-exit bash (`exit 0`) with `descendantsExited: false` settles `uncertain` in AgentEngine & retains lock!
    const sharedLocks = new ResourceLockCoordinator();
    const unverifiedNaturalBash = adaptToolDefinitionToEngineSpec(
      createBashTool({
        overrideExitProofForTest: (proof) => ({
          ...proof,
          descendantsExited: false,
          writerStopped: false,
        }),
      }),
      { workingDirectory: tmpDir },
    );
    const naturalPort = makeScriptedPort([
      async function* () {
        yield { type: "turn_start", frameSeq: 1 };
        yield { type: "tool_call_start", frameSeq: 2, sourceIndex: 0, providerCallId: "bn1", name: "bash" };
        yield {
          type: "tool_call_delta",
          frameSeq: 3,
          sourceIndex: 0,
          providerCallId: "bn1",
          argsFragment: JSON.stringify({ command: process.platform === "win32" ? "cmd /c echo hi" : "echo hi" }),
        };
        yield { type: "tool_call_end", frameSeq: 4, sourceIndex: 0, providerCallId: "bn1" };
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" };
      },
    ]);
    const naturalEngine = createAgentEngine({ modelPort: naturalPort, lockCoordinator: sharedLocks });
    const naturalTerm = await naturalEngine.run({
      target: TEST_TARGET,
      input: "run quick echo",
      tools: [unverifiedNaturalBash],
    });
    expect(naturalTerm.status).toBe("uncertain");
    expect(naturalTerm.unconfirmedEffects).toHaveLength(1);
    expect(sharedLocks.activeHoldCount).toBeGreaterThan(0);
    await naturalEngine.submit(naturalTerm.runId, "proof-nat-1", {
      type: "writer_termination_proof",
      callKey: naturalTerm.unconfirmedEffects[0]!.callKey,
      evidence: "descendants verified stopped",
    });
    expect(sharedLocks.activeHoldCount).toBe(0);
  }, 15_000);

  it("R2 #3: never infers committed/writerStopped from .pending.json + identical bytes, fails closed on missing run/intent/permit, preserves .pending.json on partial mutation, and preserves ordinary POSIX edit while refusing explicit strong CAS on POSIX", async () => {
    // 1. Target ALREADY contains the exact same bytes; writeFileWithCas pauses after `.pending.json`
    //    and BEFORE commit -> read-only `reconcileDurableWriteReceipt` MUST return `unknown` / `writerStopped: false`!
    const sameFile = path.join(tmpDir, "same-bytes.txt");
    await fs.writeFile(sameFile, "identical-content", "utf8");
    const sameReceiptDir = path.join(tmpDir, "same-receipts");

    let reachedBeforeCommit!: () => void;
    const beforeCommitHit = new Promise<void>((r) => {
      reachedBeforeCommit = r;
    });
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((r) => {
      releaseCommit = r;
    });

    const inFlightWrite = writeFileWithCas({
      filePath: sameFile,
      content: "identical-content",
      callKey: "same-call-1",
      effectIdempotencyKey: "same-key-1",
      durableReceiptDir: sameReceiptDir,
      onBeforeFinalCommitForTest: async () => {
        reachedBeforeCommit();
        await commitGate;
      },
    });
    await beforeCommitHit;

    const midRec = await reconcileDurableWriteReceipt(sameReceiptDir, "same-key-1");
    expect(midRec.state).toBe("unknown");
    expect(midRec.writerStopped).toBe(false);

    releaseCommit();
    const finished = await inFlightWrite;
    expect(finished.ok).toBe(true);
    const postRec = await reconcileDurableWriteReceipt(sameReceiptDir, "same-key-1");
    expect(postRec.state).toBe("committed");
    expect(postRec.writerStopped).toBe(true);

    // 2. `createFenceVerifier` fails closed on missing run, missing `dispatch_intent`, and mismatched permit,
    //    and excludes writer changes until the submitted target commit drains.
    const fenceJournal = new FileTransactionalJournal({ rootDir: path.join(tmpDir, "j-fence-strict") });
    const fence = fenceJournal.createFenceVerifier();
    await expect(
      fence.verify({ runId: "missing-run", callKey: "c0", writerEpoch: 1, dispatchPermit: "p0" }),
    ).rejects.toBeInstanceOf(StaleWriterEpochError);

    await fenceJournal.openRun({ runId: "r-strict", inputId: "i1", payloadDigest: "d1", writerEpoch: 1 });
    await expect(
      fence.verify({ runId: "r-strict", callKey: "missing-intent", writerEpoch: 1, dispatchPermit: "p1" }),
    ).rejects.toBeInstanceOf(StaleWriterEpochError);

    await fenceJournal.append("r-strict", 0, 1, [
      {
        kind: "dispatch_intent",
        callKey: "c-bound",
        providerCallId: "pc-1",
        sourceIndex: 0,
        toolName: "write",
        effectClass: "stateful_local",
        effectIdempotencyKey: "r-strict:c-bound",
        argsDigest: "da",
        args: {},
        dispatchPermit: "p-real",
        targetResources: [`file:${sameFile}`],
        conflictDomain: "workspace",
        effectOutcome: "pending",
        writerLiveness: "alive",
      },
    ]);
    await expect(
      fence.verify({ runId: "r-strict", callKey: "c-bound", writerEpoch: 1, dispatchPermit: "p-wrong" }),
    ).rejects.toBeInstanceOf(StaleWriterEpochError);

    // Execute under fence: concurrent `claimRun` epoch bump MUST serialize behind `executeUnderFence`!
    let insideFence = false;
    let claimResolvedWhileInside = false;
    let releaseFenceWork!: () => void;
    const fenceWorkGate = new Promise<void>((r) => {
      releaseFenceWork = r;
    });
    let fenceWorkEntered!: () => void;
    const fenceEnteredP = new Promise<void>((r) => {
      fenceWorkEntered = r;
    });
    const fencedP = fence.verify({
      runId: "r-strict",
      callKey: "c-bound",
      writerEpoch: 1,
      dispatchPermit: "p-real",
      consumePermit: true,
      executeUnderFence: async () => {
        insideFence = true;
        fenceWorkEntered();
        await fenceWorkGate;
        insideFence = false;
        return "committed-under-fence";
      },
    });
    await fenceEnteredP;
    const bumpP = fenceJournal.claimRun("r-strict", 2).then((r) => {
      if (insideFence) claimResolvedWhileInside = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(claimResolvedWhileInside).toBe(false);
    releaseFenceWork();
    expect(await fencedP).toBe("committed-under-fence");
    expect((await bumpP).writerEpoch).toBe(2);
    expect(claimResolvedWhileInside).toBe(false);

    // 3. Unfinished `.pending.json` after post-mutation failure NEVER auto-upgrades to `committed` on retry!
    const partialFile = path.join(tmpDir, "partial.txt");
    await fs.writeFile(partialFile, "before-partial", "utf8");
    const partialReceiptDir = path.join(tmpDir, "partial-receipts");
    await expect(
      writeFileWithCas({
        filePath: partialFile,
        content: "after-partial",
        effectIdempotencyKey: "k-partial",
        durableReceiptDir: partialReceiptDir,
        onAfterTargetMutationBeforeReceiptForTest: async () => {
          throw new Error("injected-post-mutation-crash");
        },
      }),
    ).rejects.toBeInstanceOf(PostCommitReceiptPersistenceError);
    // `.pending.json` retained -> reconcile stays `unknown`, retry throws `PostCommitReceiptPersistenceError`!
    const partialRec = await reconcileDurableWriteReceipt(partialReceiptDir, "k-partial");
    expect(partialRec.state).toBe("unknown");
    expect(partialRec.writerStopped).toBe(false);
    await expect(
      writeFileWithCas({
        filePath: partialFile,
        content: "after-partial",
        effectIdempotencyKey: "k-partial",
        durableReceiptDir: partialReceiptDir,
      }),
    ).rejects.toBeInstanceOf(PostCommitReceiptPersistenceError);

    // 4. Simulated POSIX (`platformOverrideForTest: "linux"`): ordinary non-preconditioned edit
    //    (`requireStrongCasGuarantee: false`) succeeds while explicit strong CAS (`requireStrongCasGuarantee: true`) fails closed!
    const posixFile = path.join(tmpDir, "posix-edit.txt");
    await fs.writeFile(posixFile, "hello world", "utf8");
    const posixV1 = await computeFileResourceVersion(posixFile);
    await expect(
      writeFileWithCas({
        filePath: posixFile,
        content: "explicit-strong-cas",
        expectedResourceVersion: posixV1,
        requireStrongCasGuarantee: true,
        platformOverrideForTest: "linux",
      }),
    ).rejects.toBeInstanceOf(CasGuaranteeUnsupportedError);
    const ordinaryPosixEdit = await writeFileWithCas({
      filePath: posixFile,
      content: "hello posix",
      expectedResourceVersion: posixV1,
      requireStrongCasGuarantee: false,
      platformOverrideForTest: "linux",
    });
    expect(ordinaryPosixEdit.ok).toBe(true);
    expect(await fs.readFile(posixFile, "utf8")).toBe("hello posix");
  }, 15_000);

  it("R3 #3: retains .pending.json and settles uncertain when Win32 native CAS result file read fails after write, enforces callKey+dispatchPermit on createFenceVerifier, and respects auxPid liveness on lockfiles", async () => {
    // 1. Strict `createFenceVerifier`: missing `callKey` or `dispatchPermit` MUST fail closed whenever
    //    `consumePermit: true` or `executeUnderFence` is requested!
    const jStrict = new FileTransactionalJournal({ rootDir: path.join(tmpDir, "j-r3-fence") });
    await jStrict.openRun({ runId: "r-f", inputId: "i1", payloadDigest: "d1", writerEpoch: 1 });
    await jStrict.append("r-f", 0, 1, [
      {
        kind: "dispatch_intent",
        callKey: "c1",
        providerCallId: "p1",
        sourceIndex: 0,
        toolName: "write",
        effectClass: "stateful_local",
        effectIdempotencyKey: "r-f:c1",
        argsDigest: "da",
        args: {},
        dispatchPermit: "perm-1",
        targetResources: ["file:x"],
        conflictDomain: "workspace",
        effectOutcome: "pending",
        writerLiveness: "alive",
      },
    ]);
    const strictFence = jStrict.createFenceVerifier();
    await expect(
      strictFence.verify({
        runId: "r-f",
        writerEpoch: 1,
        dispatchPermit: "perm-1",
        consumePermit: true,
      }),
    ).rejects.toBeInstanceOf(StaleWriterEpochError);
    await expect(
      strictFence.verify({
        runId: "r-f",
        callKey: "c1",
        writerEpoch: 1,
        executeUnderFence: async () => "should-never-run",
      }),
    ).rejects.toBeInstanceOf(StaleWriterEpochError);

    // 2. Lockfile with dead primary PID + LIVE native helper `auxPid` MUST NOT be prematurely reclaimed!
    const auxLockDir = path.join(tmpDir, "j-r3-auxpid");
    await fs.mkdir(auxLockDir, { recursive: true });
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    expect(typeof sleeper.pid).toBe("number");
    const journalLockPath = path.join(auxLockDir, "journal.lock");
    await fs.writeFile(
      journalLockPath,
      JSON.stringify({
        pid: 99_999_999,
        auxPid: sleeper.pid,
        token: "99999999:dead-node-live-helper",
        createdAtMs: Date.now() - 10_000,
      }),
      "utf8",
    );
    const auxJournal = new FileTransactionalJournal({
      rootDir: auxLockDir,
      lockAcquireTimeoutMs: 250,
    });
    await expect(
      auxJournal.openRun({ runId: "r-aux", inputId: "i1", payloadDigest: "d1", writerEpoch: 1 }),
    ).rejects.toThrow(/Timed out/);

    const sleeperExit = new Promise<void>((r) => sleeper.once("exit", () => r()));
    sleeper.kill("SIGKILL");
    await sleeperExit;

    // Once native helper `auxPid` actually exits, journal lock reclaims cleanly!
    const reopened = await auxJournal.openRun({
      runId: "r-aux",
      inputId: "i1",
      payloadDigest: "d1",
      writerEpoch: 1,
    });
    expect(reopened.created).toBe(true);

    // 3. Windows public `write` tool via AgentEngine: target mutates `"old"` -> `"new"`, then reading
    //    the Win32 native CAS helper result file encounters an I/O error -> disk is `"new"`, `.pending.json`
    //    MUST stay in receipt dir, engine MUST settle `uncertain`, and retrying same effectKey MUST NOT replay!
    if (process.platform === "win32") {
      const targetFile = path.join(tmpDir, "r3-win-cas-result-io.txt");
      const receiptDir = path.join(tmpDir, "r3-win-receipts");
      const jDir = path.join(tmpDir, "j-r3-win-cas");
      await fs.writeFile(targetFile, "old", "utf8");
      const vOld = await computeFileResourceVersion(targetFile);

      const origReadFile = fs.readFile.bind(fs);
      let failResultReadOnce = true;
      const readSpy = vi.spyOn(fs, "readFile").mockImplementation(((...args: Parameters<typeof fs.readFile>) => {
        const p = String(args[0]);
        if (failResultReadOnce && p.includes("zhixing-cas-res-")) {
          failResultReadOnce = false;
          const ioErr = Object.assign(new Error("EIO: injected result-file read failure"), {
            code: "EIO",
          });
          return Promise.reject(ioErr);
        }
        return origReadFile(...args);
      }) as typeof fs.readFile);

      try {
        const journal = new FileTransactionalJournal({ rootDir: jDir });
        const adaptedTools = createBuiltinToolPort([createWriteTool()], {
          workingDirectory: tmpDir,
          durableReceiptDir: receiptDir,
          fenceVerifier: journal.createFenceVerifier(),
        });
        const engine = createAgentEngine({
          modelPort: makeScriptedPort([
            async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield {
                type: "tool_call_start",
                frameSeq: 2,
                sourceIndex: 0,
                providerCallId: "w-io-1",
                name: "write",
              } as const;
              yield {
                type: "tool_call_delta",
                frameSeq: 3,
                sourceIndex: 0,
                providerCallId: "w-io-1",
                argsFragment: JSON.stringify({
                  path: targetFile,
                  content: "new",
                  expectedResourceVersion: vOld,
                }),
              } as const;
              yield {
                type: "tool_call_end",
                frameSeq: 4,
                sourceIndex: 0,
                providerCallId: "w-io-1",
              } as const;
              yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
            },
            async function* () {
              yield { type: "turn_start", frameSeq: 1 } as const;
              yield { type: "text_delta", frameSeq: 2, text: "handled uncertain" } as const;
              yield { type: "turn_end", frameSeq: 3, stopReason: "end_turn" } as const;
            },
          ]),
          journal,
          defaultTools: adaptedTools,
        });

        const term = await (
          await engine.open(
            "run-r3-win-res-io",
            {
              target: TEST_TARGET,
              input: "overwrite old to new",
              tools: adaptedTools,
            },
            "in-r3-wio",
          )
        ).waitForTerminal();

        expect(failResultReadOnce).toBe(false);
        expect(await fs.readFile(targetFile, "utf8")).toBe("new");
        expect(term.status).toBe("uncertain");
        expect(term.unconfirmedEffects.length).toBeGreaterThanOrEqual(1);
        const receiptFiles = await fs.readdir(receiptDir);
        expect(receiptFiles.some((f) => f.endsWith(".pending.json"))).toBe(true);
        expect(receiptFiles.some((f) => f.endsWith(".receipt.json"))).toBe(false);

        const effectKey = term.unconfirmedEffects[0]!.effectIdempotencyKey;
        const rec = await reconcileDurableWriteReceipt(receiptDir, effectKey);
        expect(rec.state).toBe("unknown");
        // Retrying with the exact same effectIdempotencyKey MUST refuse blind replay!
        await expect(
          writeFileWithCas({
            filePath: targetFile,
            content: "should-not-overwrite",
            effectIdempotencyKey: effectKey,
            durableReceiptDir: receiptDir,
          }),
        ).rejects.toBeInstanceOf(PostCommitReceiptPersistenceError);
        expect(await fs.readFile(targetFile, "utf8")).toBe("new");
      } finally {
        readSpy.mockRestore();
      }
    }
  }, 20_000);

  it("R4 #3: keeps the final write protected while late-exiting auxPid lives and reclaims immediately after exit", async () => {
    const jDir = path.join(tmpDir, "j-r4-late-aux-exit");
    const jPrimary = new FileTransactionalJournal({ rootDir: jDir, lockAcquireTimeoutMs: 250 });
    await jPrimary.openRun({ runId: "r-late-aux", inputId: "i1", payloadDigest: "d1", writerEpoch: 1 });
    await jPrimary.append("r-late-aux", 0, 1, [
      {
        kind: "dispatch_intent",
        callKey: "c-aux",
        providerCallId: "pa1",
        sourceIndex: 0,
        toolName: "write",
        effectClass: "stateful_local",
        effectIdempotencyKey: "r-late-aux:c-aux",
        argsDigest: "da",
        args: {},
        dispatchPermit: "perm-aux-1",
        targetResources: ["file:aux"],
        conflictDomain: "workspace",
        effectOutcome: "pending",
        writerLiveness: "alive",
      },
    ]);

    // Spawn an auxiliary child process that stays alive AFTER `executeUnderFence` returns!
    const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    expect(typeof helper.pid).toBe("number");
    const helperExitP = new Promise<void>((resolve) => helper.once("exit", () => resolve()));

    try {
      const fence = jPrimary.createFenceVerifier();
      await fence.verify({
        runId: "r-late-aux",
        callKey: "c-aux",
        writerEpoch: 1,
        dispatchPermit: "perm-aux-1",
        consumePermit: true,
        executeUnderFence: async (ctx) => {
          await ctx.setLockAuxPid?.(helper.pid);
          // Return from critical section while `helper` is STILL alive!
        },
      });

      const locks = (await fs.readdir(path.join(jDir, "final"), { recursive: true })).filter(p => p.endsWith(".lock"));
      expect(locks).toHaveLength(1);
      const finalLock = path.join(jDir, "final", locks[0]!);
      // While the helper is alive a snapshot of this run must time out.
      const jReader = new FileTransactionalJournal({ rootDir: jDir, lockAcquireTimeoutMs: 180 });
      await expect(jReader.snapshot("r-late-aux")).rejects.toThrow(/Timed out/);

      // Now let `helper` exit while THIS host process keeps running (no lockfile tampering!).
      helper.kill("SIGTERM");
      await helperExitP;

      // Immediately after `helper` exits, the SAME host process MUST acquire the lock & read cleanly!
      const snapAfterAuxExit = await jReader.snapshot("r-late-aux");
      expect(snapAfterAuxExit?.runId).toBe("r-late-aux");
      await expect(fs.access(finalLock)).rejects.toThrow();
      await expect(fs.access(path.join(jDir, "journal.lock"))).rejects.toThrow();
    } finally {
      if (helper.exitCode === null && helper.signalCode === null) {
        helper.kill("SIGKILL");
        await helperExitP;
      }
    }
  }, 15_000);

  // ─── 9. R5 #3 (P1): Unified `.reclaim` Mutex Prevents Background Reaper From Removing Successor's Lock ───

  it("R5 #3: keeps the successor target lock intact across background auxPid reaper ticks", async () => {
    const jDir = path.join(tmpDir, "journal-r5-reaper-race");
    const jPrimary = new FileTransactionalJournal({ rootDir: jDir, lockAcquireTimeoutMs: 2_000 });
    await jPrimary.openRun({
      runId: "r-reap-race",
      inputId: "in-rr",
      payloadDigest: "d-rr",
      writerEpoch: 1,
    });
    await jPrimary.append("r-reap-race", 0, 1, [
      {
        kind: "dispatch_intent",
        callKey: "c-rr-1",
        toolName: "write",
        effectIdempotencyKey: "ek-rr-1",
        argsDigest: "a-rr-1",
        args: {},
        dispatchPermit: "perm-rr-1",
        targetResources: ["file:rr"],
        conflictDomain: "workspace",
        effectOutcome: "pending",
        writerLiveness: "alive",
      },
      {
        kind: "dispatch_intent",
        callKey: "c-rr-2",
        toolName: "write",
        effectIdempotencyKey: "ek-rr-2",
        argsDigest: "a-rr-2",
        args: {},
        dispatchPermit: "perm-rr-2",
        targetResources: ["file:rr"],
        conflictDomain: "workspace",
        effectOutcome: "pending",
        writerLiveness: "alive",
      },
    ]);

    const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const helperExitP = new Promise<void>((resolve) => helper.once("exit", () => resolve()));

    try {
      const fence1 = jPrimary.createFenceVerifier();
      await fence1.verify({
        runId: "r-reap-race",
        callKey: "c-rr-1",
        writerEpoch: 1,
        dispatchPermit: "perm-rr-1",
        consumePermit: true,
        executeUnderFence: async (ctx) => {
          await ctx.setLockAuxPid?.(helper.pid);
        },
      });

      const locks = (await fs.readdir(path.join(jDir, "final"), { recursive: true })).filter(p => p.endsWith(".lock"));
      expect(locks).toHaveLength(1);
      const lockPath = path.join(jDir, "final", locks[0]!);
      const oldToken = (JSON.parse(await fs.readFile(lockPath, "utf8")) as { token: string }).token;

      // Kill helper so predecessor's 25ms background reaper races with successor's `.reclaim` acquisition!
      helper.kill("SIGTERM");
      await helperExitP;

      const jSuccessor = new FileTransactionalJournal({ rootDir: jDir, lockAcquireTimeoutMs: 2_000 });
      const engineDistUrl = pathToFileURL(
        path.resolve(__dirname, "../../../agent-engine/dist/durable.js"),
      ).href;
      const contenderScriptPath = path.join(tmpDir, "r5-third-contender.mjs");
      await fs.writeFile(
        contenderScriptPath,
        [
          `import { FileTransactionalJournal } from ${JSON.stringify(engineDistUrl)};`,
          `const j = new FileTransactionalJournal({ rootDir: ${JSON.stringify(jDir)}, lockAcquireTimeoutMs: 120 });`,
          'try { await j.snapshot("r-reap-race"); process.exit(0); } catch (e) { console.error(String(e?.message ?? e)); process.exit(2); }',
        ].join("\n"),
        "utf8",
      );

      const fence2 = jSuccessor.createFenceVerifier();
      await fence2.verify({
        runId: "r-reap-race",
        callKey: "c-rr-2",
        writerEpoch: 1,
        dispatchPermit: "perm-rr-2",
        consumePermit: true,
        executeUnderFence: async () => {
          const successorToken = (
            JSON.parse(await fs.readFile(lockPath, "utf8")) as { token: string }
          ).token;
          expect(successorToken).not.toBe(oldToken);
          // Hold critical section across 5+ background reaper intervals (150ms) and verify
          // predecessor's reaper NEVER removes or renames successor's lockfile!
          await new Promise((r) => setTimeout(r, 150));
          const tokenAfterReaperTicks = (
            JSON.parse(await fs.readFile(lockPath, "utf8")) as { token: string }
          ).token;
          expect(tokenAfterReaperTicks).toBe(successorToken);
          // An external third OS process MUST still time out while successor holds its lock!
          const thirdRes = await new Promise<{ readonly code: number | null; readonly stderr: string }>(
            (resolve) => {
              const child = spawn(process.execPath, [contenderScriptPath], {
                stdio: ["ignore", "pipe", "pipe"],
                windowsHide: true,
              });
              let stderr = "";
              child.stderr.on("data", (d: Buffer) => {
                stderr += d.toString("utf8");
              });
              child.once("exit", (code) => resolve({ code, stderr }));
            },
          );
          expect(thirdRes.code).toBe(2);
          expect(thirdRes.stderr).toMatch(/Timed out/);
        },
      });

      // The same physical lock is gone after the successor exits.
      await expect(fs.access(lockPath)).rejects.toThrow();
    } finally {
      if (helper.exitCode === null && helper.signalCode === null) {
        helper.kill("SIGKILL");
        await helperExitP;
      }
    }
  }, 15_000);

  // ─── 10. R6 #3 (P1): Recoverable Single & Burst EIO on Normal Lock Release Never Strands Live Host ───

  it("R6 #3: recovers cleanly when normal journal.lock or file-cas lock release hits a single or multi-attempt EIO on fs.rename without leaving a permanent live-PID lock", async () => {
    const req = createRequire(import.meta.url);
    const cjsFsPromises = req("node:fs/promises") as typeof import("node:fs/promises");
    const origRename = cjsFsPromises.rename;

    for (const failBudget of [1, 6]) {
      const jDir = path.join(tmpDir, `journal-r6-release-eio-${failBudget}`);
      const j = new FileTransactionalJournal({ rootDir: jDir, lockAcquireTimeoutMs: 150 });
      await j.openRun({
        runId: "r-r6-eio",
        inputId: "in-eio",
        payloadDigest: "d-eio",
        writerEpoch: 1,
      });

      let remainingFailures = failBudget;
      cjsFsPromises.rename = ((
        src: Parameters<typeof fs.rename>[0],
        dst: Parameters<typeof fs.rename>[1],
      ) => {
        const srcStr = String(src);
        const dstStr = String(dst);
        if (
          remainingFailures > 0 &&
          srcStr.endsWith("journal.lock") &&
          dstStr.includes(".rel-")
        ) {
          remainingFailures -= 1;
          const err = Object.assign(new Error("EIO: injected transient release failure"), {
            code: "EIO",
          });
          return Promise.reject(err);
        }
        return origRename(src, dst);
      }) as typeof fs.rename;
      syncBuiltinESMExports();

      try {
        const snap1 = await j.snapshot("r-r6-eio");
        expect(snap1?.runId).toBe("r-r6-eio");
        expect(remainingFailures).toBe(0);
      } finally {
        cjsFsPromises.rename = origRename;
        syncBuiltinESMExports();
      }

      // Same host, 150ms lock timeout: next TWO snapshots MUST succeed cleanly without timing out!
      const snap2 = await j.snapshot("r-r6-eio");
      expect(snap2?.runId).toBe("r-r6-eio");
      const snap3 = await j.snapshot("r-r6-eio");
      expect(snap3?.runId).toBe("r-r6-eio");

      // And `journal.lock` MUST be absent once released!
      await expect(fs.access(path.join(jDir, "journal.lock"))).rejects.toThrow();
    }

    // Also verify `file-cas.ts` normal CAS lock release recovers identically from injected EIO!
    const casTarget = path.join(tmpDir, "cas-r6-release-eio.txt");
    await fs.writeFile(casTarget, "v0", "utf8");
    const v0 = await computeFileResourceVersion(casTarget);
    let casEioRemaining = 1;
    cjsFsPromises.rename = ((
      src: Parameters<typeof fs.rename>[0],
      dst: Parameters<typeof fs.rename>[1],
    ) => {
      const srcStr = String(src);
      const dstStr = String(dst);
      if (
        casEioRemaining > 0 &&
        srcStr.includes(".zhixing-cas-") &&
        srcStr.endsWith(".lock") &&
        dstStr.includes(".rel-")
      ) {
        casEioRemaining -= 1;
        const err = Object.assign(new Error("EIO: injected CAS lock release failure"), {
          code: "EIO",
        });
        return Promise.reject(err);
      }
      return origRename(src, dst);
    }) as typeof fs.rename;
    syncBuiltinESMExports();

    try {
      const res1 = await writeFileWithCas({
        filePath: casTarget,
        content: "v1",
        expectedResourceVersion: v0,
      });
      expect(res1.ok).toBe(true);
      expect(casEioRemaining).toBe(0);
    } finally {
      cjsFsPromises.rename = origRename;
      syncBuiltinESMExports();
    }
    const v1 = await computeFileResourceVersion(casTarget);
    const res2 = await writeFileWithCas({
      filePath: casTarget,
      content: "v2",
      expectedResourceVersion: v1,
    });
    expect(res2.ok).toBe(true);
    expect(await fs.readFile(casTarget, "utf8")).toBe("v2");
  }, 15_000);

  // ─── 11. Gate C [BUG-4]: POSIX & Windows Approval Round-Trips + Pre-Dispatch CAS Capability Refusal ───

  it("Gate C [BUG-4]: completes real createBuiltinToolPort approval round-trips on existing/absent files across POSIX and Windows, and denies unsupported explicit strong CAS pre-dispatch with 0 dispatch_intent records", async () => {
    const mkToolCallTurn = (
      callId: string,
      toolName: "write" | "edit",
      args: Record<string, unknown>,
    ) =>
      async function* () {
        yield { type: "turn_start", frameSeq: 1 } as const;
        yield {
          type: "tool_call_start",
          frameSeq: 2,
          sourceIndex: 0,
          providerCallId: callId,
          name: toolName,
        } as const;
        yield {
          type: "tool_call_delta",
          frameSeq: 3,
          sourceIndex: 0,
          providerCallId: callId,
          argsFragment: JSON.stringify(args),
        } as const;
        yield {
          type: "tool_call_end",
          frameSeq: 4,
          sourceIndex: 0,
          providerCallId: callId,
        } as const;
        yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
      };

    const waitRunParked = async (
      h: Awaited<ReturnType<ReturnType<typeof createAgentEngine>["open"]>>,
    ): Promise<void> => {
      for (let i = 0; i < 200; i++) {
        if ((await h.getSnapshot())?.parked === true) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Run ${h.runId} did not park`);
    };

    const mkApprovalGate = (reqId: string, explicitExpectedVersion?: string): PolicyGate => ({
      authorize: (ctx) => ({
        decision: "require_approval",
        policyRev: "p-bug4",
        ticket: {
          requestId: reqId,
          toolName: ctx.toolName,
          toolVersion: ctx.toolVersion,
          targetResources: ctx.targetResources,
          effectClass: ctx.effectClass,
          argsDigest: ctx.argsDigest,
          ...(explicitExpectedVersion !== undefined
            ? { expectedResourceVersion: explicitExpectedVersion }
            : {}),
          deadlineMs: Date.now() + 60_000,
          requiresCrossRestartDurability: true,
        },
      }),
    });

    // 1. Simulated POSIX (`platformOverrideForTest: "linux"`, default `"os_mandatory_or_absent"`):
    //    ordinary human-approved `edit` on an EXISTING file MUST NOT self-bind a doomed token and MUST succeed!
    {
      const posixExisting = path.join(tmpDir, "bug4-posix-existing.txt");
      await fs.writeFile(posixExisting, "alpha beta", "utf8");
      const jPosix = new FileTransactionalJournal({ rootDir: path.join(tmpDir, "j-bug4-posix-ok") });
      const posixTools = createBuiltinToolPort([createWriteTool(), createEditTool()], {
        workingDirectory: tmpDir,
        durableReceiptDir: path.join(tmpDir, "rec-bug4-posix-ok"),
        platformOverrideForTest: "linux",
      });
      const eng = createAgentEngine({
        modelPort: makeScriptedPort([
          mkToolCallTurn("c-pe-1", "edit", {
            path: "bug4-posix-existing.txt",
            old_string: "beta",
            new_string: "gamma",
          }),
        ]),
        journal: jPosix,
      });
      const h = await eng.open(
        "r-bug4-posix-ok",
        {
          target: TEST_TARGET,
          input: "edit file on posix",
          tools: posixTools,
          governance: { policyGate: mkApprovalGate("req-posix-ok") },
        },
        "in-posix-ok",
      );
      await waitRunParked(h);
      await eng.submit("r-bug4-posix-ok", "cmd-posix-ok", {
        type: "approval_decision",
        requestId: "req-posix-ok",
        approved: true,
      });
      const term = await h.waitForTerminal();
      expect(term.status).toBe("completed");
      expect(await fs.readFile(posixExisting, "utf8")).toBe("alpha gamma");
    }

    // 2. Simulated POSIX absent file: auto-binds `"absent"`, and if externally created while parked,
    //    denies PRE-DISPATCH with `resource_version_changed` and 0 `dispatch_intent` records!
    {
      const posixAbsent = path.join(tmpDir, "bug4-posix-absent.txt");
      const jPosixAbs = new FileTransactionalJournal({
        rootDir: path.join(tmpDir, "j-bug4-posix-abs"),
      });
      const posixTools = createBuiltinToolPort([createWriteTool()], {
        workingDirectory: tmpDir,
        platformOverrideForTest: "linux",
      });
      const eng = createAgentEngine({
        modelPort: makeScriptedPort([
          mkToolCallTurn("c-pa-1", "write", {
            path: "bug4-posix-absent.txt",
            content: "agent-new-file",
          }),
        ]),
        journal: jPosixAbs,
      });
      const h = await eng.open(
        "r-bug4-posix-abs",
        {
          target: TEST_TARGET,
          input: "create file on posix",
          tools: posixTools,
          governance: { policyGate: mkApprovalGate("req-posix-abs") },
        },
        "in-posix-abs",
      );
      await waitRunParked(h);
      // External writer creates the file during approval wait!
      await fs.writeFile(posixAbsent, "external-created-during-approval", "utf8");
      await eng.submit("r-bug4-posix-abs", "cmd-posix-abs", {
        type: "approval_decision",
        requestId: "req-posix-abs",
        approved: true,
      });
      const term = await h.waitForTerminal();
      expect(term.status).toBe("completed");
      expect(await fs.readFile(posixAbsent, "utf8")).toBe("external-created-during-approval");
      const records = await jPosixAbs.read("r-bug4-posix-abs", 1);
      expect(records.filter((r) => r.entry.kind === "dispatch_intent")).toHaveLength(0);
      const snap = await jPosixAbs.snapshot("r-bug4-posix-abs");
      const settlement = snap?.items.find((i) => i.kind === "tool_settlement");
      expect(settlement?.kind === "tool_settlement" && settlement.status).toBe("denied");
      expect(
        settlement?.kind === "tool_settlement" &&
          ["resource_identity_changed", "resource_version_changed"].includes(
            settlement.notStartedReason ?? "",
          ),
      ).toBe(true);
    }

    // 2b. Simulated POSIX `"exclusive_managed_scope"` existing file modified in-place while parked:
    //     denies PRE-DISPATCH with `resource_version_changed` and 0 `dispatch_intent` records!
    {
      const posixManagedDrift = path.join(tmpDir, "bug4-posix-managed-drift.txt");
      await fs.writeFile(posixManagedDrift, "v1-managed", "utf8");
      const jManagedDrift = new FileTransactionalJournal({
        rootDir: path.join(tmpDir, "j-bug4-posix-managed-drift"),
      });
      const managedTools = createBuiltinToolPort([createEditTool()], {
        workingDirectory: tmpDir,
        platformOverrideForTest: "linux",
        unmanagedWriterProtection: "exclusive_managed_scope",
      });
      const eng = createAgentEngine({
        modelPort: makeScriptedPort([
          mkToolCallTurn("c-pmd-1", "edit", {
            path: "bug4-posix-managed-drift.txt",
            old_string: "v1-managed",
            new_string: "v2-agent",
          }),
        ]),
        journal: jManagedDrift,
      });
      const h = await eng.open(
        "r-bug4-posix-managed-drift",
        {
          target: TEST_TARGET,
          input: "edit managed file on posix",
          tools: managedTools,
          governance: { policyGate: mkApprovalGate("req-posix-managed-drift") },
        },
        "in-posix-managed-drift",
      );
      await waitRunParked(h);
      await fs.writeFile(posixManagedDrift, "v1b-external-edit", "utf8");
      await eng.submit("r-bug4-posix-managed-drift", "cmd-posix-managed-drift", {
        type: "approval_decision",
        requestId: "req-posix-managed-drift",
        approved: true,
      });
      const term = await h.waitForTerminal();
      expect(term.status).toBe("completed");
      expect(await fs.readFile(posixManagedDrift, "utf8")).toBe("v1b-external-edit");
      const records = await jManagedDrift.read("r-bug4-posix-managed-drift", 1);
      expect(records.filter((r) => r.entry.kind === "dispatch_intent")).toHaveLength(0);
      const snap = await jManagedDrift.snapshot("r-bug4-posix-managed-drift");
      const settlement = snap?.items.find((i) => i.kind === "tool_settlement");
      expect(settlement?.kind === "tool_settlement" && settlement.status).toBe("denied");
      expect(settlement?.kind === "tool_settlement" && settlement.notStartedReason).toBe(
        "resource_version_changed",
      );
    }

    // 3. Simulated POSIX explicit strong CAS on existing file (both via `args.expectedResourceVersion`
    //    and via `ticket.expectedResourceVersion`): MUST refuse PRE-DISPATCH with
    //    `status: "denied"`, `notStartedReason: "cas_precondition_unsupported"`, and 0 `dispatch_intent`!
    {
      const posixExplicit = path.join(tmpDir, "bug4-posix-explicit.txt");
      await fs.writeFile(posixExplicit, "v1-content", "utf8");
      const v1 = await computeFileResourceVersion(posixExplicit);

      for (const mode of ["via_args", "via_ticket"] as const) {
        const runId = `r-bug4-posix-unsupported-${mode}`;
        const jUnsupported = new FileTransactionalJournal({
          rootDir: path.join(tmpDir, `j-bug4-${mode}`),
        });
        const posixTools = createBuiltinToolPort([createWriteTool()], {
          workingDirectory: tmpDir,
          platformOverrideForTest: "linux",
        });
        const eng = createAgentEngine({
          modelPort: makeScriptedPort([
            mkToolCallTurn(`c-${mode}`, "write", {
              path: "bug4-posix-explicit.txt",
              content: "must-not-write",
              ...(mode === "via_args" ? { expectedResourceVersion: v1 } : {}),
            }),
          ]),
          journal: jUnsupported,
        });
        const h = await eng.open(
          runId,
          {
            target: TEST_TARGET,
            input: "strong cas on posix existing",
            tools: posixTools,
            ...(mode === "via_ticket"
              ? { governance: { policyGate: mkApprovalGate(`req-${mode}`, v1) } }
              : {}),
          },
          `in-${mode}`,
        );
        if (mode === "via_ticket") {
          await waitRunParked(h);
          await eng.submit(runId, `cmd-${mode}`, {
            type: "approval_decision",
            requestId: `req-${mode}`,
            approved: true,
          });
        }
        const term = await h.waitForTerminal();
        expect(term.status).toBe("completed");
        expect(await fs.readFile(posixExplicit, "utf8")).toBe("v1-content");
        const records = await jUnsupported.read(runId, 1);
        expect(records.filter((r) => r.entry.kind === "dispatch_intent")).toHaveLength(0);
        const snap = await jUnsupported.snapshot(runId);
        const settlement = snap?.items.find((i) => i.kind === "tool_settlement");
        expect(settlement?.kind === "tool_settlement" && settlement.status).toBe("denied");
        expect(settlement?.kind === "tool_settlement" && settlement.notStartedReason).toBe(
          "cas_precondition_unsupported",
        );
      }
    }

    // 4. Windows (native `win32`) OR POSIX `"exclusive_managed_scope"` existing-file approval round-trip:
    //    auto-binds `sha256:...`, succeeds when unchanged, and denies pre-dispatch on external modification!
    {
      const winOrManagedTarget = path.join(tmpDir, "bug4-strong-scope.txt");
      await fs.writeFile(winOrManagedTarget, "line-one", "utf8");
      const jStrong = new FileTransactionalJournal({ rootDir: path.join(tmpDir, "j-bug4-strong") });
      const strongTools = createBuiltinToolPort([createEditTool()], {
        workingDirectory: tmpDir,
        ...(process.platform === "win32"
          ? {}
          : { unmanagedWriterProtection: "exclusive_managed_scope" }),
      });
      const eng = createAgentEngine({
        modelPort: makeScriptedPort([
          mkToolCallTurn("c-str-1", "edit", {
            path: "bug4-strong-scope.txt",
            old_string: "line-one",
            new_string: "line-two",
          }),
        ]),
        journal: jStrong,
      });
      const h = await eng.open(
        "r-bug4-strong",
        {
          target: TEST_TARGET,
          input: "edit under strong cas",
          tools: strongTools,
          governance: { policyGate: mkApprovalGate("req-strong-ok") },
        },
        "in-strong-ok",
      );
      await waitRunParked(h);
      await eng.submit("r-bug4-strong", "cmd-strong-ok", {
        type: "approval_decision",
        requestId: "req-strong-ok",
        approved: true,
      });
      const term = await h.waitForTerminal();
      expect(term.status).toBe("completed");
      expect(await fs.readFile(winOrManagedTarget, "utf8")).toBe("line-two");
    }
  }, 20_000);

  // ─── 12. Gate C [BUG-6] & [BUG-7.2]: 0-Byte Lock Recovery, Win32 Sharing Violation, Hardlink/Symlink Locks, Corrupt Receipt & Bash SpillPort ───

  it("Gate C [BUG-6] & [BUG-7.2]: recovers 0-byte orphan CAS lock immediately, distinguishes Win32 sharing violation from version mismatch, locks hardlinks/symlinks by real identity, degrades corrupt receipts cleanly, and spills >256KB bash output", async () => {
    // 1. [BUG-6.1]: 0-byte orphan `.zhixing-cas-*.lock` recovers immediately (< 1.5s, never 30s deadlock)!
    const zeroLockTarget = path.join(tmpDir, "bug6-zero-byte-lock.txt");
    await fs.writeFile(zeroLockTarget, "before-orphan", "utf8");
    const vBeforeOrphan = await computeFileResourceVersion(zeroLockTarget);
    const { lockPaths } = await resolveCasTargetAndLockPaths(zeroLockTarget);
    expect(lockPaths.length).toBeGreaterThan(0);
    await fs.mkdir(path.dirname(lockPaths[0]!), { recursive: true });
    await fs.writeFile(lockPaths[0]!, "", "utf8");
    expect((await fs.stat(lockPaths[0]!)).size).toBe(0);

    const t0 = Date.now();
    const zeroLockRes = await writeFileWithCas({
      filePath: zeroLockTarget,
      content: "recovered-fast",
      expectedResourceVersion: vBeforeOrphan,
    });
    const elapsedMs = Date.now() - t0;
    expect(zeroLockRes.ok).toBe(true);
    expect(elapsedMs).toBeLessThan(1_500);
    expect(await fs.readFile(zeroLockTarget, "utf8")).toBe("recovered-fast");

    // 2. [BUG-6.2]: Win32 exclusive `FileShare.None` handle throws `FileSharingViolationError`
    //    (pre-effect clean failure) — NEVER misreported as `cas_version_mismatch` with `expected === actual`!
    if (process.platform === "win32") {
      const lockedTarget = path.join(tmpDir, "bug6-win32-share-locked.txt");
      await fs.writeFile(lockedTarget, "held-by-external-handle", "utf8");
      const vHeld = await computeFileResourceVersion(lockedTarget);

      const psHolder = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$f = [System.IO.File]::Open(${JSON.stringify(lockedTarget)}, 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('READY'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null; $f.Close()`,
        ],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
      const holderExitP = new Promise<void>((r) => psHolder.once("exit", () => r()));
      try {
        await new Promise<void>((resolve, reject) => {
          let out = "";
          psHolder.stdout.on("data", (chunk: Buffer) => {
            out += chunk.toString("utf8");
            if (out.includes("READY")) resolve();
          });
          psHolder.once("error", reject);
          psHolder.once("exit", (code) => {
            if (!out.includes("READY")) reject(new Error(`PowerShell holder exited early: ${code}`));
          });
        });

        await expect(
          writeFileWithCas({
            filePath: lockedTarget,
            content: "should-not-mutate",
            expectedResourceVersion: vHeld,
          }),
        ).rejects.toSatisfy((err: unknown) => {
          return (
            err instanceof FileSharingViolationError &&
            err.effectNotStarted === true &&
            err.effectFailedCleanly === true &&
            err.writerStopped === true
          );
        });
      } finally {
        psHolder.stdin.end("\n");
        await holderExitP;
      }
      expect(await fs.readFile(lockedTarget, "utf8")).toBe("held-by-external-handle");
    }

    // 3. [BUG-6.3]: Hardlink aliases share `(dev, ino)` CAS lock path, and symlink write preserves symlink!
    const hardA = path.join(tmpDir, "bug6-hard-a.txt");
    const hardB = path.join(tmpDir, "bug6-hard-b.txt");
    await fs.writeFile(hardA, "shared-inode-v0", "utf8");
    await fs.link(hardA, hardB);
    const resolvedA = await resolveCasTargetAndLockPaths(hardA);
    const resolvedB = await resolveCasTargetAndLockPaths(hardB);
    const sharedLocks = resolvedA.lockPaths.filter((p) => resolvedB.lockPaths.includes(p));
    expect(sharedLocks.length).toBeGreaterThanOrEqual(1);

    const vInode0 = await computeFileResourceVersion(hardA);
    const [resHardA, resHardB] = await Promise.all([
      writeFileWithCas({
        filePath: hardA,
        content: "via-hard-a",
        expectedResourceVersion: vInode0,
      }),
      writeFileWithCas({
        filePath: hardB,
        content: "via-hard-b",
        expectedResourceVersion: vInode0,
      }),
    ]);
    expect([resHardA.ok, resHardB.ok].filter(Boolean)).toHaveLength(1);

    const symReal = path.join(tmpDir, "bug6-sym-real.txt");
    const symAlias = path.join(tmpDir, "bug6-sym-alias.txt");
    await fs.writeFile(symReal, "sym-v0", "utf8");
    let symlinkCreated = false;
    try {
      await fs.symlink(symReal, symAlias, "file");
      symlinkCreated = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
    }
    if (symlinkCreated) {
      const symRes = await writeFileWithCas({
        filePath: symAlias,
        content: "sym-v1-penetrated",
        platformOverrideForTest: "linux",
      });
      expect(symRes.ok).toBe(true);
      expect((await fs.lstat(symAlias)).isSymbolicLink()).toBe(true);
      expect(await fs.readFile(symReal, "utf8")).toBe("sym-v1-penetrated");
    }

    // 4. [BUG-6.4]: Corrupt `.receipt.json` safely degrades to `{ state: "unknown", writerStopped: false }`!
    const corruptReceiptDir = path.join(tmpDir, "bug6-corrupt-receipts");
    const receiptTarget = path.join(tmpDir, "bug6-receipt-target.txt");
    const committedOk = await writeFileWithCas({
      filePath: receiptTarget,
      content: "ok-before-corrupt",
      effectIdempotencyKey: "k-bug6-corrupt",
      durableReceiptDir: corruptReceiptDir,
    });
    expect(committedOk.ok).toBe(true);
    const receiptFiles = (await fs.readdir(corruptReceiptDir)).filter((f) =>
      f.endsWith(".receipt.json"),
    );
    expect(receiptFiles).toHaveLength(1);
    const receiptFile = path.join(corruptReceiptDir, receiptFiles[0]!);
    const originalReceipt = JSON.parse(await fs.readFile(receiptFile, "utf8"));
    for (const row of [{...originalReceipt,effectIdempotencyKey:"different-operation"}, {...originalReceipt,resourceVersionAfter:""}, {schemaVersion:1,committed:true}]) {
      await fs.writeFile(receiptFile, JSON.stringify(row));
      expect(await reconcileDurableWriteReceipt(corruptReceiptDir,"k-bug6-corrupt")).toEqual({state:"unknown",writerStopped:false});
      await expect(writeFileWithCas({filePath:receiptTarget,content:"another value",effectIdempotencyKey:"k-bug6-corrupt",durableReceiptDir:corruptReceiptDir})).rejects.toMatchObject({writerStopped:false});
      expect(await fs.readFile(receiptTarget,"utf8")).toBe("ok-before-corrupt");
    }
    await fs.writeFile(receiptFile, "{corrupt-truncated-json", "utf8");
    const degraded = await reconcileDurableWriteReceipt(corruptReceiptDir, "k-bug6-corrupt");
    expect(degraded).toEqual({ state: "unknown", writerStopped: false });

    // 5. [BUG-7.2]: `createBashTool()` wired via `createBuiltinToolPort` + `FileArtifactSpillStore`
    //    spills >256KB stdout cleanly (`spillStatus: "spilled"`, verified 300KB payload)!
    const spillStore = new FileArtifactSpillStore({ rootDir: path.join(tmpDir, "bug7-spills") });
    const bashTools = createBuiltinToolPort([createBashTool()], {
      workingDirectory: tmpDir,
    });
    const bashJournal = new FileTransactionalJournal({ rootDir: path.join(tmpDir, "j-bug7-bash") });
    const bashEngine = createAgentEngine({
      modelPort: makeScriptedPort([
        async function* () {
          yield { type: "turn_start", frameSeq: 1 } as const;
          yield {
            type: "tool_call_start",
            frameSeq: 2,
            sourceIndex: 0,
            providerCallId: "b-big",
            name: "bash",
          } as const;
          yield {
            type: "tool_call_delta",
            frameSeq: 3,
            sourceIndex: 0,
            providerCallId: "b-big",
            argsFragment: JSON.stringify({
              command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('Z'.repeat(300000))"`,
            }),
          } as const;
          yield {
            type: "tool_call_end",
            frameSeq: 4,
            sourceIndex: 0,
            providerCallId: "b-big",
          } as const;
          yield { type: "turn_end", frameSeq: 5, stopReason: "tool_use" } as const;
        },
      ]),
      journal: bashJournal,
      spillPort: spillStore,
    });
    const bashTerm = await (
      await bashEngine.open(
        "r-bug7-spill",
        { target: TEST_TARGET, input: "emit 300KB", tools: bashTools },
        "in-bug7-spill",
      )
    ).waitForTerminal();
    expect(bashTerm.status).toBe("completed");
    const bashSnap = await bashJournal.snapshot("r-bug7-spill");
    const bashSettlement = bashSnap?.items.find((i) => i.kind === "tool_settlement");
    expect(bashSettlement?.kind === "tool_settlement" && bashSettlement.spillStatus).toBe("spilled");
    if (bashSettlement?.kind === "tool_settlement" && bashSettlement.spillRef) {
      const spilledBytes = await spillStore.readPage(
        bashSettlement.spillRef.spillId,
        0,
        bashSettlement.spillRef.totalBytes + 1024,
      );
      expect(spilledBytes.byteLength).toBe(300_000);
    } else {
      expect.unreachable("Expected spilled settlement with spillRef");
    }
  }, 25_000);
});
