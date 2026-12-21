import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  createAgentEngine,
  MemoryJournal,
  ResourceLockCoordinator,
  resourceKeySetsOverlap,
  type ArtifactSpillPort,
  type ArtifactSpillRef,
} from "@zhixing-ai/agent-engine";
import { FileArtifactSpillStore } from "@zhixing-ai/agent-engine/durable";
import { createTempDir } from "@zhixing-ai/test-utils";
import { beforeEach, describe, expect, it } from "vitest";
import { createBashTool } from "../bash.js";
import { createEditTool } from "../edit.js";
import { resolveCanonicalFileResourceKeys, resolvePathArgResourceKeys } from "../file-identity.js";
import { createGlobTool } from "../glob.js";
import { createGrepTool } from "../grep.js";
import { createReadTool } from "../read.js";
import { createSkillAdmitTool, createSkillReadTool, createSkillSaveTool } from "../skill.js";
import { BoundedStreamCollector, finalizeToolOutputWithReceipt } from "../streaming-output.js";
import { createBuiltinToolPort } from "../tool-port.js";
import { createWebFetchTool } from "../web-fetch.js";
import { createWriteTool } from "../write.js";

describe("tools-builtin file identity, bounded streaming, spill/receipt orthogonality & effect classes", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await createTempDir("tools-builtin-v2");
  });

  it("consumes a local non-file permit before yielding and uses the verifier for fenced dispatch", async () => {
    let starts = 0;
    const task = {
      name: "fixture", description: "record a start", inputSchema: { type: "object" as const, properties: {} },
      effectClass: "stateful_local" as const,
      async call() { starts++; return { content: "ok" }; },
    };
    const context = { runId: "r", writerEpoch: 1, callKey: "call", dispatchPermit: "permit",
      effectIdempotencyKey: "key", abortSignal: new AbortController().signal };
    const [local] = createBuiltinToolPort([task], { workingDirectory: tmpDir });
    const first = local!.execute({}, context);
    await expect(local!.execute({}, { ...context })).rejects.toMatchObject({ effectNotStarted: true });
    await first;
    expect(starts).toBe(1);
    let checks = 0;
    const [fenced] = createBuiltinToolPort([task], {
      workingDirectory: tmpDir,
      fenceVerifier: {
        async verify<T>(request: { readonly consumePermit?: boolean }) {
          expect(request.consumePermit).toBe(true);
          if (++checks > 1) throw new Error("already consumed");
          return undefined as T;
        },
      },
    });
    await fenced!.execute({}, context);
    await expect(fenced!.execute({}, { ...context, abortSignal: new AbortController().signal }))
      .rejects.toMatchObject({ effectNotStarted: true });
    expect([starts, checks]).toEqual([2, 2]);
  });

  it.each(["writeSpill", "finish"])("keeps a committed receipt while %s is unresponsive", async mode => {
    let release!: () => void, entered!: () => void, writes = 0;
    const pending = new Promise<void>(r => { release = r; });
    const spilling = new Promise<void>(r => { entered = r; });
    const hang = async (): Promise<never> => {
      entered();
      await pending;
      throw new Error("Storage ended after the run");
    };
    const spillPort: ArtifactSpillPort = {
      writeSpill: hang,
      ...(mode === "finish" ? { openSpillStream: () => ({ write() {}, finish: hang }) } : {}),
      readPage: async () => new Uint8Array(),
    };
    const locks = new ResourceLockCoordinator();
    const journal = new MemoryJournal();
    const tools = createBuiltinToolPort([{
      name: "store_report", description: "Write the report",
      inputSchema: { type: "object" }, effectClass: "stateful_local", conflictDomain: "report",
      async call() {
        writes++;
        return { content: writes === 1 ? "x".repeat(8192) : "next", writeReceipt: { committed: true, target: "report" } };
      },
    }], { workingDirectory: tmpDir, defaultMaxOutputBytes: 256 });
    const seen = new Set<string>();
    const e = createAgentEngine({ journal, lockCoordinator: locks, spillPort, modelPort: {
      canContinue: () => false,
      async *stream(req) {
        if (seen.has(req.runId)) {
          yield { type: "text_delta", text: "ok" };
          yield { type: "turn_end", stopReason: "end_turn" };
          return;
        }
        seen.add(req.runId);
        const call = { sourceIndex: 0, providerCallId: "tool" };
        yield { type: "tool_call_start", name: "store_report", ...call };
        yield { type: "tool_call_delta", ...call, argsFragment: "{}" };
        yield { type: "tool_call_end", ...call };
        yield { type: "turn_end", stopReason: "tool_use" };
      },
    } });
    const spec = { tools, input: "write", target: {
      provider: "local", endpoint: "fixture", authDomain: "test", protocol: "openai-responses", model: "m",
    } };
    const h = await e.open("first",spec,"input");
    try {
      await spilling;
      const records = await journal.read("first", 0);
      const saved = records.map(r => r.entry).find(entry =>
        entry.kind === "writer_state_update" && entry.settledSnapshot?.writeReceipt?.committed);
      expect(saved).toMatchObject({ writerLiveness: "terminated_verified",
        settledSnapshot: { status: "ok", outputTruncated: true, writeReceipt: { committed: true } } });
      expect(locks.activeHoldCount).toBe(0);
      const peer = await (await e.open("next", spec, "input")).waitForTerminal();
      expect(peer.status).toBe("completed");
      expect((await e.submit(h,"stop",{ type:"cancel" })).status).toBe("consumed");
      const result = await h.waitForTerminal();
      expect(result.status).toBe("cancelled");
      expect(result.settlements).toMatchObject([{ writeReceipt: { committed:true }, outputTruncated:true }]);
      expect(writes).toBe(2);
    } finally { release(); }
  });

  it("maps hardlinks and relative/absolute paths to overlapping canonical resource keys", async () => {
    const original = path.join(tmpDir, "real.txt");
    const hardlink = path.join(tmpDir, "hardlink.txt");
    await fs.writeFile(original, "hello world", "utf8");
    await fs.link(original, hardlink);

    const keysOrig = await resolveCanonicalFileResourceKeys("real.txt", tmpDir);
    const keysAbs = await resolveCanonicalFileResourceKeys(original, tmpDir);
    const keysHard = await resolveCanonicalFileResourceKeys("hardlink.txt", tmpDir);

    expect(keysOrig).toEqual(keysAbs);
    expect(keysOrig.some((k) => k.startsWith("fs:id:"))).toBe(true);
    expect(keysHard.some((k) => k.startsWith("fs:id:"))).toBe(true);
    expect(resourceKeySetsOverlap(keysOrig, keysHard)).toBe(true);

    // Verify ResourceLockCoordinator serializes a write on hardlink against a read on original!
    const locks = new ResourceLockCoordinator();
    const events: string[] = [];
    const writeLease = await locks.acquire(keysHard, "write");
    events.push("write-locked");
    const readWaiter = locks.acquire(keysOrig, "read").then((lease) => {
      events.push("read-locked");
      lease.release();
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(["write-locked"]);
    writeLease.release();
    await readWaiter;
    expect(events).toEqual(["write-locked", "read-locked"]);
  });

  it("anchors not-yet-created (ENOENT) paths to nearest existing ancestor directory inode", async () => {
    const keysRel = await resolveCanonicalFileResourceKeys("sub/deep/new-file.txt", tmpDir);
    const keysAbs = await resolveCanonicalFileResourceKeys(
      path.join(tmpDir, "sub", "deep", "new-file.txt"),
      tmpDir,
    );
    expect(keysRel).toEqual(keysAbs);
    expect(keysRel.some((k) => k.startsWith("fs:entry:"))).toBe(true);
    expect(resourceKeySetsOverlap(keysRel, keysAbs)).toBe(true);
  });

  it("streams multi-megabyte chunks with bounded inline memory, exact SHA-256, UTF-8 safety, and spill ref", async () => {
    const spilledPayloads = new Map<string, Uint8Array>();
    const spillPort: ArtifactSpillPort = {
      async writeSpill(input): Promise<ArtifactSpillRef> {
        const merged = Buffer.concat(input.chunks.map((c) => Buffer.from(c)));
        const spillId = `spill_${spilledPayloads.size + 1}`;
        spilledPayloads.set(spillId, merged);
        return {
          spillId,
          sha256: input.sha256,
          totalBytes: input.totalBytes,
          inlineBytes: Math.min(input.totalBytes, 4096),
        };
      },
      async readPage(spillId, offset, limit): Promise<Uint8Array> {
        const buf = spilledPayloads.get(spillId) ?? new Uint8Array();
        return buf.subarray(offset, offset + limit);
      },
    };

    const collector = new BoundedStreamCollector({
      maxInlineBytes: 1024,
      spillPort,
    });
    const expectedHasher = crypto.createHash("sha256");
    // Multi-byte CJK + ASCII chunks totaling > 2 MiB
    const chunk = Buffer.from("知行运行核心测试-".repeat(4096), "utf8");
    for (let i = 0; i < 24; i++) {
      expect(collector.push(chunk)).toBe(true);
      expectedHasher.update(chunk);
    }
    const res = await collector.finalize();
    expect(res.outputTruncated).toBe(true);
    expect(res.totalBytes).toBe(chunk.length * 24);
    expect(res.inlineBytes).toBeLessThanOrEqual(1024);
    expect(res.sha256).toBe(expectedHasher.digest("hex"));
    expect(res.text.includes("\uFFFD")).toBe(false);
    expect(res.spillRef?.sha256).toBe(res.sha256);
    expect(res.spillRef?.totalBytes).toBe(res.totalBytes);

    // Orthogonality: committed writeReceipt + outputTruncated MUST stay isError: false!
    const finalized = finalizeToolOutputWithReceipt({
      content: res.text,
      isError: false,
      writeReceipt: {
        committed: true,
        target: path.join(tmpDir, "out.log"),
        effectIdempotencyKey: "ik-1",
      },
      outputTruncated: true,
      spillRef: res.spillRef,
    });
    expect(finalized.isError).toBe(false);
    expect(finalized.writeReceipt?.committed).toBe(true);
    expect(finalized.outputTruncated).toBe(true);
    expect(finalized.spillRef?.spillId).toBe(res.spillRef?.spillId);
  });

  it.each(["x".repeat(49991), "x".repeat(50996), "\n".repeat(32000), "t\n".repeat(11000)].map(
    body => ({ size: Buffer.byteLength(body) + 4, body: body + "TAIL" }),
  ))("preserves the original file prefix and tail through numbered display ($size bytes)", async ({ body, size }) => {
    const [read] = createBuiltinToolPort([createReadTool()], { workingDirectory: tmpDir });
    const spillPort = new FileArtifactSpillStore({ rootDir: path.join(tmpDir, "output") });
    await fs.writeFile(path.join(tmpDir, "file"), body);
    const output = await read!.execute({ path: "file" }, {
      runId: "r", callKey: "call", dispatchPermit: "p", writerEpoch: 1, effectIdempotencyKey: "r:call",
      abortSignal: new AbortController().signal, spillPort, deferOutput: true,
    });
    if (typeof output === "string" || output.kind !== "completed") throw Error("missing read output");
    expect(output.totalOutputBytes).toBe(size);
    expect(String(output.content).length).toBeLessThanOrEqual(50000);
    if (size === 49995) {
      expect(String(output.content).endsWith("TAIL")).toBe(true);
      expect(output.spillRef).toBeUndefined();
      return;
    }
    const ref = output.spillRef!;
    expect(output.outputTruncated).toBe(true);
    expect(ref.totalBytes).toBe(size);
    expect(ref.inlineBytes).toBeGreaterThan(0);
    expect(ref.inlineBytes).toBeLessThan(size);
    const raw = await spillPort.readPage(ref.spillId, 0, size);
    expect(Buffer.from(raw).toString()).toBe(body);
    expect(ref.sha256).toBe(crypto.createHash("sha256").update(body).digest("hex"));
  });

  it("reads large files via bounded streaming without full-file heap load", async () => {
    const bigFile = path.join(tmpDir, "big.log");
    const line = `${"a".repeat(200)}\n`;
    await fs.writeFile(bigFile, line.repeat(15_000), "utf8"); // ~3 MiB

    const readTool = createReadTool();
    const boundedRes = await readTool.call({ path: "big.log" }, { workingDirectory: tmpDir });
    expect(boundedRes.isError).toBeUndefined();
    expect(boundedRes.content).toContain("[output_truncated:");
    expect(boundedRes.content.length).toBeLessThan(65_000);

    const slicedRes = await readTool.call(
      { path: "big.log", offset: 100, limit: 3 },
      { workingDirectory: tmpDir },
    );
    expect(slicedRes.isError).toBeUndefined();
    expect(slicedRes.content).toContain("100|");
    expect(slicedRes.content).toContain("102|");
    expect(slicedRes.content).not.toContain("103|");
  });

  it("declares accurate effectClass and conflictDomain metadata and adapts tools via createBuiltinToolPort", async () => {
    const read = createReadTool();
    const glob = createGlobTool();
    const grep = createGrepTool();
    const write = createWriteTool();
    const edit = createEditTool();
    const webFetch = createWebFetchTool();
    const bash = createBashTool();
    const load = async () => { throw Error("unexpected catalog read"); };
    const skillReadNormal = createSkillReadTool({ load });
    const skillReadSys = createSkillReadTool({ load }, { systemOnly: true });

    expect(read.effectClass).toBe("pure_read");
    expect(glob.effectClass).toBe("pure_read");
    expect(grep.effectClass).toBe("pure_read");
    expect(write.effectClass).toBe("stateful_local");
    expect(edit.effectClass).toBe("stateful_local");
    expect(webFetch.effectClass).toBe("external");
    expect(webFetch.conflictDomain).toBe("network-fetch");
    expect(bash.effectClass).toBe("external");
    expect(bash.conflictDomain).toBe("*");
    expect(skillReadNormal.effectClass).toBe("stateful_local");
    expect(skillReadSys.effectClass).toBe("pure_read");

    const specs = createBuiltinToolPort([read, write, webFetch], { workingDirectory: tmpDir });
    const writeSpec = specs.find((s) => s.name === "write")!;
    const out = await writeSpec.execute(
      { path: "created.txt", content: "hello" },
      {
        runId: "r1",
        callKey: "c1",
        writerEpoch: 1,
        dispatchPermit: "p1",
        effectIdempotencyKey: "ik-create",
        abortSignal: new AbortController().signal,
      },
    );
    expect(typeof out !== "string" && out.kind === "completed").toBe(true);
    if (typeof out !== "string" && out.kind === "completed") {
      expect(out.isError).toBe(false);
      expect(out.writeReceipt?.committed).toBe(true);
      expect(out.writeReceipt?.effectIdempotencyKey).toBe("ik-create");
    }
  });

  it("R1-#8: propagates structured outputTruncated on 120KB single-line read, refuses dishonest partial writeSpill, and streams full bytes via openSpillStream", async () => {
    // 1. Real read on 120,000-byte single-line file via createBuiltinToolPort -> structured outputTruncated === true!
    const longLinePath = path.join(tmpDir, "single-line-120k.txt");
    await fs.writeFile(longLinePath, "X".repeat(120_000), "utf8");
    const [readSpec] = createBuiltinToolPort([createReadTool()], { workingDirectory: tmpDir });
    const readOut = await readSpec!.execute(
      { path: "single-line-120k.txt" },
      {
        runId: "r-read",
        callKey: "ck-read",
        writerEpoch: 1,
        dispatchPermit: "p1",
        effectIdempotencyKey: "ik-read",
        abortSignal: new AbortController().signal,
      },
    );
    expect(typeof readOut !== "string" && readOut.kind === "completed").toBe(true);
    if (typeof readOut !== "string" && readOut.kind === "completed") {
      expect(readOut.isError).toBe(false);
      expect(readOut.outputTruncated).toBe(true);
      expect(String(readOut.content)).toContain("[output_truncated:");
    }

    // 2. BoundedStreamCollector without openSpillStream + tight maxSpillCaptureBytes MUST NOT emit dishonest partial spillRef!
    let writeSpillCalls = 0;
    const legacySpillPort: ArtifactSpillPort = {
      async writeSpill(input) {
        writeSpillCalls += 1;
        return { spillId: "bad", sha256: input.sha256, totalBytes: input.totalBytes, inlineBytes: 8 };
      },
      async readPage() {
        return new Uint8Array();
      },
    };
    const tightCollector = new BoundedStreamCollector({
      maxInlineBytes: 8,
      maxSpillCaptureBytes: 16,
      spillPort: legacySpillPort,
    });
    tightCollector.push(Buffer.from("0123456789abcdef0123456789abcdef", "utf8")); // 32 bytes > 16 cap!
    const tightRes = await tightCollector.finalize();
    expect(writeSpillCalls).toBe(0);
    expect(tightRes.outputTruncated).toBe(true);
    expect(tightRes.spillRef).toBeUndefined();
    expect(tightRes.spillIncomplete).toBe(true);

    // 3. Streaming openSpillStream delivers 100% of bytes (> 5 MiB) without any 4 MiB ceiling and verifies head/tail readPage!
    const streamFile = path.join(tmpDir, "spilled.bin");
    const streamSpillPort: ArtifactSpillPort = {
      async writeSpill() {
        throw new Error("should use openSpillStream");
      },
      async openSpillStream() {
        const fh = await fs.open(streamFile, "w");
        let written = 0;
        return {
          async write(chunk) {
            await fh.write(chunk);
            written += chunk.byteLength;
          },
          async finish(meta) {
            await fh.close();
            if (written !== meta.totalBytes) {
              throw new Error(`Incomplete stream spill: wrote ${written}, expected ${meta.totalBytes}`);
            }
            return {
              spillId: streamFile,
              sha256: meta.sha256,
              totalBytes: meta.totalBytes,
              inlineBytes: meta.inlineBytes,
            };
          },
        };
      },
      async readPage(spillId, offset, limit) {
        const fh = await fs.open(spillId, "r");
        try {
          const buf = Buffer.alloc(limit);
          const { bytesRead } = await fh.read(buf, 0, limit, offset);
          return new Uint8Array(buf.subarray(0, bytesRead));
        } finally {
          await fh.close();
        }
      },
    };
    const streamCollector = new BoundedStreamCollector({
      maxInlineBytes: 1024,
      spillPort: streamSpillPort,
    });
    const headMarker = Buffer.from("HEAD_MARKER_0000");
    const tailMarker = Buffer.from("TAIL_MARKER_9999");
    const bodyChunk = Buffer.alloc(512 * 1024, 0x61); // 512 KiB
    const hasher = crypto.createHash("sha256");
    await streamCollector.pushAsync(headMarker);
    hasher.update(headMarker);
    for (let i = 0; i < 12; i++) {
      await streamCollector.pushAsync(bodyChunk); // 6 MiB > old 4 MiB cap!
      hasher.update(bodyChunk);
    }
    await streamCollector.pushAsync(tailMarker);
    hasher.update(tailMarker);
    const streamRes = await streamCollector.finalize();
    const expectedTotal = headMarker.length + 12 * bodyChunk.length + tailMarker.length;
    expect(streamRes.totalBytes).toBe(expectedTotal);
    expect(streamRes.sha256).toBe(hasher.digest("hex"));
    expect(streamRes.spillRef?.totalBytes).toBe(expectedTotal);
    expect(streamRes.spillIncomplete).toBeUndefined();
    const readHead = Buffer.from(await streamSpillPort.readPage(streamRes.spillRef!.spillId, 0, headMarker.length));
    const readTail = Buffer.from(
      await streamSpillPort.readPage(
        streamRes.spillRef!.spillId,
        expectedTotal - tailMarker.length,
        tailMarker.length,
      ),
    );
    expect(readHead.toString("utf8")).toBe("HEAD_MARKER_0000");
    expect(readTail.toString("utf8")).toBe("TAIL_MARKER_9999");
  });

  it("retains the returned effect identity when adapting a tool receipt", async () => {
    const [tool] = createBuiltinToolPort([{
      name: "save", description: "save", inputSchema: { type: "object", properties: {} }, effectClass: "external",
      async call() { return { content: "saved", writeReceipt: { committed: true, target: "A", effectIdempotencyKey: "other" } }; },
    }], { workingDirectory: tmpDir });
    expect(await tool!.execute({}, { runId: "r", callKey: "call", writerEpoch: 1, dispatchPermit: "permit",
      effectIdempotencyKey: "current", abortSignal: new AbortController().signal }))
      .toMatchObject({ writeReceipt: { effectIdempotencyKey: "other" } });
  });

  it("R2-#8: spillPort failure ('storage full') never erases committed writeReceipt or turns a committed write into status:'error'", async () => {
    let commitCount = 0;
    const hugeOutput = "COMMITTED_BODY_".repeat(500); // > 1024 inline limit
    const expectedSha = crypto.createHash("sha256").update(hugeOutput, "utf8").digest("hex");
    const customWriteTool = {
      name: "commit_and_log",
      description: "Commits state then returns a verbose log exceeding inline cap",
      inputSchema: { type: "object" as const, properties: { target: { type: "string" as const } }, required: ["target"] },
      effectClass: "stateful_local" as const,
      conflictDomain: "fs",
      async call(input: Record<string, unknown>) {
        commitCount += 1;
        return {
          content: hugeOutput,
          isError: false,
          writeReceipt: {
            committed: true,
            target: String(input["target"]),
          },
        };
      },
    };

    const [adapted] = createBuiltinToolPort([customWriteTool], {
      workingDirectory: tmpDir,
      defaultMaxOutputBytes: 256,
    });

    // Case 1: streaming openSpillStream().finish() throws "storage full"
    const failingStreamSpillPort: ArtifactSpillPort = {
      async writeSpill() {
        throw new Error("should not call writeSpill");
      },
      async openSpillStream() {
        return {
          async write() {},
          async abort() {},
          async finish() {
            throw new Error("storage full");
          },
        };
      },
      async readPage() {
        return new Uint8Array();
      },
    };
    const outStream = await adapted!.execute(
      { target: "file-a" },
      {
        runId: "r2-8-stream",
        callKey: "ck-1",
        writerEpoch: 1,
        dispatchPermit: "dp-1",
        effectIdempotencyKey: "ik-1",
        abortSignal: new AbortController().signal,
        spillPort: failingStreamSpillPort,
      },
    );
    expect(typeof outStream !== "string" && outStream.kind === "completed").toBe(true);
    if (typeof outStream !== "string" && outStream.kind === "completed") {
      expect(outStream.isError).toBe(false);
      expect(outStream.writeReceipt?.committed).toBe(true);
      expect(outStream.writeReceipt?.target).toBe("file-a");
      expect(outStream.outputTruncated).toBe(true);
      expect(outStream.outputSha256).toBe(expectedSha);
      expect(outStream.totalOutputBytes).toBe(Buffer.byteLength(hugeOutput, "utf8"));
      expect(outStream.spillRef).toBeUndefined();
      expect(outStream.spillStatus).toBe("spill_failed");
      expect(outStream.spillError).toContain("storage full");
    }

    // Case 2: non-streaming writeSpill() throws "storage full"
    const failingBatchSpillPort: ArtifactSpillPort = {
      async writeSpill() {
        throw new Error("storage full");
      },
      async readPage() {
        return new Uint8Array();
      },
    };
    const outBatch = await adapted!.execute(
      { target: "file-b" },
      {
        runId: "r2-8-batch",
        callKey: "ck-2",
        writerEpoch: 1,
        dispatchPermit: "dp-2",
        effectIdempotencyKey: "ik-2",
        abortSignal: new AbortController().signal,
        spillPort: failingBatchSpillPort,
      },
    );
    expect(typeof outBatch !== "string" && outBatch.kind === "completed").toBe(true);
    if (typeof outBatch !== "string" && outBatch.kind === "completed") {
      expect(outBatch.isError).toBe(false);
      expect(outBatch.writeReceipt?.committed).toBe(true);
      expect(outBatch.writeReceipt?.target).toBe("file-b");
      expect(outBatch.outputTruncated).toBe(true);
      expect(outBatch.outputSha256).toBe(expectedSha);
      expect(outBatch.spillRef).toBeUndefined();
      expect(outBatch.spillStatus).toBe("spill_failed");
      expect(outBatch.spillError).toContain("storage full");
    }
    expect(commitCount).toBe(2);
  });

  it("R3-#7: createBuiltinToolPort([createReadTool()]) reconciles outputSha256 & totalOutputBytes to the exact same byte sequence across same-prefix/different-tail 120KB files and segmented reads", async () => {
    const sharedPrefix = "P".repeat(119_990);
    const bodyA = `${sharedPrefix}TAIL_ALPHA`;
    const bodyB = `${sharedPrefix}TAIL_BRAVO`;
    expect(Buffer.byteLength(bodyA, "utf8")).toBe(120_000);
    expect(Buffer.byteLength(bodyB, "utf8")).toBe(120_000);
    await fs.writeFile(path.join(tmpDir, "same-prefix-a.txt"), bodyA, "utf8");
    await fs.writeFile(path.join(tmpDir, "same-prefix-b.txt"), bodyB, "utf8");

    const shaA = crypto.createHash("sha256").update(bodyA, "utf8").digest("hex");
    const shaB = crypto.createHash("sha256").update(bodyB, "utf8").digest("hex");
    expect(shaA).not.toBe(shaB);

    const [readSpec] = createBuiltinToolPort([createReadTool()], { workingDirectory: tmpDir });
    const execCtx = {
      runId: "r3-7",
      callKey: "ck-1",
      writerEpoch: 1,
      dispatchPermit: "dp-1",
      effectIdempotencyKey: "ik-1",
      abortSignal: new AbortController().signal,
    };

    // 1. Full read of 120,000-byte single-line files A & B -> outputSha256 & totalOutputBytes match raw files!
    const outA = await readSpec!.execute({ path: "same-prefix-a.txt" }, execCtx);
    const outB = await readSpec!.execute({ path: "same-prefix-b.txt" }, execCtx);
    expect(typeof outA !== "string" && outA.kind === "completed").toBe(true);
    expect(typeof outB !== "string" && outB.kind === "completed").toBe(true);
    if (typeof outA !== "string" && outA.kind === "completed" && typeof outB !== "string" && outB.kind === "completed") {
      expect(outA.outputTruncated).toBe(true);
      expect(outA.totalOutputBytes).toBe(120_000);
      expect(outA.outputSha256).toBe(shaA);
      expect(outB.outputTruncated).toBe(true);
      expect(outB.totalOutputBytes).toBe(120_000);
      expect(outB.outputSha256).toBe(shaB);
      expect(outA.outputSha256).not.toBe(outB.outputSha256);
    }

    // 2. Segmented read on multi-line file -> non-truncated slice reconciles to view bytes (NEVER stat.size!),
    //    and truncated single-line slice reconciles to exact raw bytes of that requested line!
    const multiA = `header-line\n${bodyA}\nfooter-A`;
    const multiB = `header-line\n${bodyB}\nfooter-B`;
    await fs.writeFile(path.join(tmpDir, "multi-a.txt"), multiA, "utf8");
    await fs.writeFile(path.join(tmpDir, "multi-b.txt"), multiB, "utf8");

    const headSeg = await readSpec!.execute({ path: "multi-a.txt", offset: 1, limit: 1 }, execCtx);
    expect(typeof headSeg !== "string" && headSeg.kind === "completed").toBe(true);
    if (typeof headSeg !== "string" && headSeg.kind === "completed") {
      expect(headSeg.outputTruncated).toBeUndefined();
      const viewText = String(headSeg.content);
      expect(headSeg.totalOutputBytes).toBe(Buffer.byteLength(viewText, "utf8"));
      expect(headSeg.outputSha256).toBe(crypto.createHash("sha256").update(viewText, "utf8").digest("hex"));
      expect(headSeg.totalOutputBytes).not.toBe(Buffer.byteLength(multiA, "utf8"));
    }

    const tailSegA = await readSpec!.execute({ path: "multi-a.txt", offset: 3, limit: 1 }, execCtx);
    const tailSegB = await readSpec!.execute({ path: "multi-b.txt", offset: 3, limit: 1 }, execCtx);
    if (typeof tailSegA !== "string" && tailSegA.kind === "completed" && typeof tailSegB !== "string" && tailSegB.kind === "completed") {
      expect(tailSegA.outputSha256).not.toBe(tailSegB.outputSha256);
      expect(tailSegA.totalOutputBytes).toBe(Buffer.byteLength(String(tailSegA.content), "utf8"));
    }

    // Truncated segmented read of line 2 (120,000 bytes) reconciles to exact raw line 2 bytes!
    const midSegA = await readSpec!.execute({ path: "multi-a.txt", offset: 2, limit: 1 }, execCtx);
    const midSegB = await readSpec!.execute({ path: "multi-b.txt", offset: 2, limit: 1 }, execCtx);
    if (typeof midSegA !== "string" && midSegA.kind === "completed" && typeof midSegB !== "string" && midSegB.kind === "completed") {
      expect(midSegA.outputTruncated).toBe(true);
      expect(midSegA.totalOutputBytes).toBe(120_000);
      expect(midSegA.outputSha256).toBe(shaA);
      expect(midSegB.totalOutputBytes).toBe(120_000);
      expect(midSegB.outputSha256).toBe(shaB);
    }
  });

  it("R4-#4: createBuiltinToolPort([createReadTool()]) spills exact raw source bytes (not truncated line-numbered view) for both 120KB multi-line and short-body line-number-expanded files", async () => {
    const spilledPayloads = new Map<string, Uint8Array>();
    const makeMemorySpillPort = (): ArtifactSpillPort => ({
      async writeSpill(input): Promise<ArtifactSpillRef> {
        const merged = Buffer.concat(input.chunks.map((c) => Buffer.from(c)));
        const spillId = `mem-spill-${spilledPayloads.size + 1}`;
        spilledPayloads.set(spillId, merged);
        return {
          spillId,
          sha256: input.sha256,
          totalBytes: input.totalBytes,
          inlineBytes: Math.min(input.totalBytes, 4096),
        };
      },
      async openSpillStream() {
        const chunks: Buffer[] = [];
        return {
          write(chunk) {
            chunks.push(Buffer.from(chunk));
          },
          async finish(meta) {
            const merged = Buffer.concat(chunks);
            const spillId = `stream-spill-${spilledPayloads.size + 1}`;
            spilledPayloads.set(spillId, merged);
            return {
              spillId,
              sha256: meta.sha256,
              totalBytes: meta.totalBytes,
              inlineBytes: meta.inlineBytes,
            };
          },
        };
      },
      async readPage(spillId, offset, limit) {
        const buf = spilledPayloads.get(spillId) ?? new Uint8Array();
        return buf.subarray(offset, offset + limit);
      },
    });

    const spillPort = makeMemorySpillPort();
    const [readSpec] = createBuiltinToolPort([createReadTool()], { workingDirectory: tmpDir });

    // Case 1: 120,011-byte multi-line file (truncated inside readBoundedLines AND line-numbered > 200KB!)
    const tailMarker1 = "RAW_MULTILINE_TAIL_MARKER_999";
    const bodyLines1: string[] = [];
    let len1 = 0;
    const targetPrefix1 = 120_011 - Buffer.byteLength(tailMarker1, "utf8");
    while (len1 + 4 <= targetPrefix1) {
      bodyLines1.push("abc");
      len1 += 4;
    }
    const pad1 = "z".repeat(Math.max(0, targetPrefix1 - len1));
    const rawMulti120k = `${bodyLines1.join("\n")}${bodyLines1.length > 0 ? "\n" : ""}${pad1}${tailMarker1}`;
    expect(Buffer.byteLength(rawMulti120k, "utf8")).toBe(120_011);
    const shaMulti120k = crypto.createHash("sha256").update(rawMulti120k, "utf8").digest("hex");
    await fs.writeFile(path.join(tmpDir, "multi-120011.txt"), rawMulti120k, "utf8");

    const outMulti = await readSpec!.execute(
      { path: "multi-120011.txt" },
      {
        runId: "r4-4-multi",
        callKey: "ck-m1",
        writerEpoch: 1,
        dispatchPermit: "dp-m1",
        effectIdempotencyKey: "ik-m1",
        abortSignal: new AbortController().signal,
        spillPort,
      },
    );
    expect(typeof outMulti !== "string" && outMulti.kind === "completed").toBe(true);
    if (typeof outMulti !== "string" && outMulti.kind === "completed") {
      expect(outMulti.isError).toBe(false);
      expect(outMulti.outputTruncated).toBe(true);
      expect(outMulti.totalOutputBytes).toBe(120_011);
      expect(outMulti.outputSha256).toBe(shaMulti120k);
      expect(outMulti.spillStatus).toBe("spilled");
      expect(outMulti.spillRef?.totalBytes).toBe(120_011);
      expect(outMulti.spillRef?.sha256).toBe(shaMulti120k);
      const readAll = Buffer.from(
        await spillPort.readPage(outMulti.spillRef!.spillId, 0, outMulti.spillRef!.totalBytes),
      );
      expect(readAll.length).toBe(120_011);
      expect(crypto.createHash("sha256").update(readAll).digest("hex")).toBe(shaMulti120k);
      expect(readAll.toString("utf8").endsWith(tailMarker1)).toBe(true);
    }

    // Case 2: Short-body multi-line file (< 52,048 raw chars so readBoundedLines does NOT truncate,
    //         yet 32,000 line numbers expand formatted display > 200,000 byte inline cap!)
    const tailMarker2 = "SHORT_BODY_LINE_NUMBER_OVERHEAD_TAIL";
    const shortRaw = `${"\n".repeat(32_000)}${tailMarker2}`;
    const shortRawBytes = Buffer.byteLength(shortRaw, "utf8");
    expect(shortRawBytes).toBeLessThan(50_000);
    const shortRawSha = crypto.createHash("sha256").update(shortRaw, "utf8").digest("hex");
    await fs.writeFile(path.join(tmpDir, "short-many-lines.txt"), shortRaw, "utf8");

    const outShort = await readSpec!.execute(
      { path: "short-many-lines.txt" },
      {
        runId: "r4-4-short",
        callKey: "ck-m2",
        writerEpoch: 1,
        dispatchPermit: "dp-m2",
        effectIdempotencyKey: "ik-m2",
        abortSignal: new AbortController().signal,
        spillPort,
      },
    );
    expect(typeof outShort !== "string" && outShort.kind === "completed").toBe(true);
    if (typeof outShort !== "string" && outShort.kind === "completed") {
      expect(outShort.isError).toBe(false);
      expect(outShort.outputTruncated).toBe(true);
      expect(outShort.totalOutputBytes).toBe(shortRawBytes);
      expect(outShort.outputSha256).toBe(shortRawSha);
      expect(outShort.spillStatus).toBe("spilled");
      expect(outShort.spillRef?.totalBytes).toBe(shortRawBytes);
      expect(outShort.spillRef?.sha256).toBe(shortRawSha);
      const readShortAll = Buffer.from(
        await spillPort.readPage(outShort.spillRef!.spillId, 0, outShort.spillRef!.totalBytes),
      );
      expect(readShortAll.length).toBe(shortRawBytes);
      expect(crypto.createHash("sha256").update(readShortAll).digest("hex")).toBe(shortRawSha);
      expect(readShortAll.toString("utf8").endsWith(tailMarker2)).toBe(true);
    }

    // Case 3: Single-line 120KB read with spillPort -> exact raw bytes spilled; spill failure keeps isError: false!
    const single120k = `${"S".repeat(119_980)}SINGLE_TAIL_12345678`;
    const singleSha = crypto.createHash("sha256").update(single120k, "utf8").digest("hex");
    await fs.writeFile(path.join(tmpDir, "single-120k-spill.txt"), single120k, "utf8");
    const outSingle = await readSpec!.execute(
      { path: "single-120k-spill.txt" },
      {
        runId: "r4-4-single",
        callKey: "ck-m3",
        writerEpoch: 1,
        dispatchPermit: "dp-m3",
        effectIdempotencyKey: "ik-m3",
        abortSignal: new AbortController().signal,
        spillPort,
      },
    );
    expect(typeof outSingle !== "string" && outSingle.kind === "completed").toBe(true);
    if (typeof outSingle !== "string" && outSingle.kind === "completed") {
      expect(outSingle.spillStatus).toBe("spilled");
      expect(outSingle.spillRef?.sha256).toBe(singleSha);
      expect(outSingle.spillRef?.totalBytes).toBe(120_000);
      const tailSlice = Buffer.from(
        await spillPort.readPage(outSingle.spillRef!.spillId, 119_980, 20),
      );
      expect(tailSlice.toString("utf8")).toBe("SINGLE_TAIL_12345678");
    }

    // Case 4: Custom pre-truncated tool without raw spill NEVER gets a dishonest display-view spillRef!
    const preTruncTool = {
      name: "pre_trunc_tool",
      description: "Pre-truncated tool without raw spill",
      inputSchema: { type: "object" as const, properties: {} },
      effectClass: "pure_read" as const,
      async call() {
        return {
          content: "TRUNCATED_VIEW_".repeat(100),
          outputTruncated: true,
          outputSha256: "a".repeat(64),
          totalOutputBytes: 999_999,
        };
      },
    };
    const [preTruncSpec] = createBuiltinToolPort([preTruncTool], {
      workingDirectory: tmpDir,
      defaultMaxOutputBytes: 256,
    });
    const outPreTrunc = await preTruncSpec!.execute(
      {},
      {
        runId: "r4-4-pretrunc",
        callKey: "ck-pt",
        writerEpoch: 1,
        dispatchPermit: "dp-pt",
        effectIdempotencyKey: "ik-pt",
        abortSignal: new AbortController().signal,
        spillPort,
      },
    );
    expect(typeof outPreTrunc !== "string" && outPreTrunc.kind === "completed").toBe(true);
    if (typeof outPreTrunc !== "string" && outPreTrunc.kind === "completed") {
      expect(outPreTrunc.outputTruncated).toBe(true);
      expect(outPreTrunc.outputSha256).toBe("a".repeat(64));
      expect(outPreTrunc.totalOutputBytes).toBe(999_999);
      expect(outPreTrunc.spillRef).toBeUndefined();
      expect(outPreTrunc.spillStatus).toBe("spill_incomplete");
    }
  });

  it("R6-#4: readTool enforces pre-allocation byte ceiling on non-streaming and growing/mutating files AND coalesces slices per 64 KiB chunk", async () => {
    // Part A: Non-streaming writeSpill-only port with small maxSpillCaptureBytes (4096) on stable 60,000-byte file -> spill_incomplete with 0 writeSpill calls!
    const stable60k = "A".repeat(60_000);
    await fs.writeFile(path.join(tmpDir, "stable-60k.txt"), stable60k, "utf8");
    let writeSpillCallsA = 0;
    const nonStreamingPortA = {
      async writeSpill(input: { readonly chunks: readonly Uint8Array[]; readonly totalBytes: number; readonly sha256: string }) {
        writeSpillCallsA += 1;
        return { spillId: "should-not-happen", sha256: input.sha256, totalBytes: input.totalBytes, inlineBytes: 0 };
      },
      async readPage() {
        return new Uint8Array();
      },
    };
    const [cappedReadSpec] = createBuiltinToolPort([createReadTool()], {
      workingDirectory: tmpDir,
      maxSpillCaptureBytes: 4096,
    });
    const outCapped = await cappedReadSpec!.execute(
      { path: "stable-60k.txt" },
      {
        runId: "r6-4-cap",
        callKey: "ck-cap",
        writerEpoch: 1,
        dispatchPermit: "dp-cap",
        effectIdempotencyKey: "ik-cap",
        abortSignal: new AbortController().signal,
        spillPort: nonStreamingPortA,
      },
    );
    expect(typeof outCapped !== "string" && outCapped.kind === "completed").toBe(true);
    if (typeof outCapped !== "string" && outCapped.kind === "completed") {
      expect(outCapped.isError).toBe(false);
      expect(outCapped.spillStatus).toBe("spill_incomplete");
      expect(outCapped.spillRef).toBeUndefined();
      expect(writeSpillCallsA).toBe(0);
    }

    // Part B: Per-64KiB chunk coalescing on segmented read of 32,000 empty lines -> writeSpill receives <= 2 coalesced chunks (NOT 32,000 tiny Uint8Arrays)!
    const manyNewlines = `${"\n".repeat(32_000)}END`;
    await fs.writeFile(path.join(tmpDir, "coalesce-32k.txt"), manyNewlines, "utf8");
    let observedBatchChunkCount = -1;
    const coalescingBatchPort = {
      async writeSpill(input: { readonly chunks: readonly Uint8Array[]; readonly totalBytes: number; readonly sha256: string }) {
        observedBatchChunkCount = input.chunks.length;
        return { spillId: "spill-coalesced", sha256: input.sha256, totalBytes: input.totalBytes, inlineBytes: 0 };
      },
      async readPage() {
        return new Uint8Array();
      },
    };
    const [readSpecNormal] = createBuiltinToolPort([createReadTool()], {
      workingDirectory: tmpDir,
      defaultMaxOutputBytes: 200_000,
    });
    const outCoalesced = await readSpecNormal!.execute(
      { path: "coalesce-32k.txt", offset: 1, limit: 32_000 },
      {
        runId: "r6-4-coalesce",
        callKey: "ck-coal",
        writerEpoch: 1,
        dispatchPermit: "dp-coal",
        effectIdempotencyKey: "ik-coal",
        abortSignal: new AbortController().signal,
        spillPort: coalescingBatchPort,
      },
    );
    expect(typeof outCoalesced !== "string" && outCoalesced.kind === "completed").toBe(true);
    if (typeof outCoalesced !== "string" && outCoalesced.kind === "completed") {
      expect(outCoalesced.spillStatus).toBe("spilled");
      expect(observedBatchChunkCount).toBeGreaterThan(0);
      expect(observedBatchChunkCount).toBeLessThanOrEqual(2);
    }

    // Part C: Mid-read file growth between Pass 1 and Pass 2 -> MUST stop BEFORE writing past expectedBytes, abort writer, and return spill_failed!
    const growPath = path.join(tmpDir, "grow-during-spill.txt");
    const initial70k = `${"G".repeat(69_990)}\nTAIL_GROW`;
    const initial70kBytes = Buffer.byteLength(initial70k, "utf8");
    await fs.writeFile(growPath, initial70k, "utf8");
    let streamBytesWritten = 0;
    let streamAborted = false;
    const growDetectingSpillPort = {
      async writeSpill() {
        throw new Error("should use openSpillStream");
      },
      async openSpillStream() {
        // Deterministically grow file by 200 KiB right between Pass 1 and Pass 2!
        await fs.appendFile(growPath, "X".repeat(200 * 1024), "utf8");
        return {
          write(chunk: Uint8Array) {
            streamBytesWritten += chunk.byteLength;
          },
          abort() {
            streamAborted = true;
          },
          async finish(meta: { readonly totalBytes: number; readonly sha256: string; readonly inlineBytes: number }) {
            return { spillId: "bad", sha256: meta.sha256, totalBytes: meta.totalBytes, inlineBytes: meta.inlineBytes };
          },
        };
      },
      async readPage() {
        return new Uint8Array();
      },
    };
    const outGrow = await readSpecNormal!.execute(
      { path: "grow-during-spill.txt" },
      {
        runId: "r6-4-grow",
        callKey: "ck-grow",
        writerEpoch: 1,
        dispatchPermit: "dp-grow",
        effectIdempotencyKey: "ik-grow",
        abortSignal: new AbortController().signal,
        spillPort: growDetectingSpillPort,
      },
    );
    expect(typeof outGrow !== "string" && outGrow.kind === "completed").toBe(true);
    if (typeof outGrow !== "string" && outGrow.kind === "completed") {
      expect(outGrow.isError).toBe(false);
      expect(outGrow.spillStatus).toBe("spill_failed");
      expect(outGrow.spillRef).toBeUndefined();
      expect(streamAborted).toBe(true);
      expect(streamBytesWritten).toBeLessThanOrEqual(initial70kBytes);
    }

    // Part D: Equal-length content rewrite & shrink between Pass 1 and Pass 2 -> spill_failed + abort!
    const rewritePath = path.join(tmpDir, "rewrite-during-spill.txt");
    const orig80k = "R".repeat(80_000);
    await fs.writeFile(rewritePath, orig80k, "utf8");
    let rewriteAborted = false;
    const rewriteSpillPort = {
      async writeSpill() {
        throw new Error("should use openSpillStream");
      },
      async openSpillStream() {
        await fs.writeFile(rewritePath, "Q".repeat(80_000), "utf8");
        return {
          write() {},
          abort() {
            rewriteAborted = true;
          },
          async finish(meta: { readonly totalBytes: number; readonly sha256: string; readonly inlineBytes: number }) {
            return { spillId: "bad-rw", sha256: meta.sha256, totalBytes: meta.totalBytes, inlineBytes: meta.inlineBytes };
          },
        };
      },
      async readPage() {
        return new Uint8Array();
      },
    };
    const outRewrite = await readSpecNormal!.execute(
      { path: "rewrite-during-spill.txt" },
      {
        runId: "r6-4-rewrite",
        callKey: "ck-rw",
        writerEpoch: 1,
        dispatchPermit: "dp-rw",
        effectIdempotencyKey: "ik-rw",
        abortSignal: new AbortController().signal,
        spillPort: rewriteSpillPort,
      },
    );
    expect(typeof outRewrite !== "string" && outRewrite.kind === "completed").toBe(true);
    if (typeof outRewrite !== "string" && outRewrite.kind === "completed") {
      expect(outRewrite.spillStatus).toBe("spill_failed");
      expect(outRewrite.spillRef).toBeUndefined();
      expect(rewriteAborted).toBe(true);
    }
  });

  it("R12-#3: emits canonical domain:<domain>:* wildcards and preserves non-workspace conflictDomain locks alongside file path keys (e.g. skill_admit vs skill_save)", async () => {
    const targetFile = path.join(tmpDir, "target.txt");
    await fs.writeFile(targetFile, "hello", "utf8");
    const fileKeys = await resolveCanonicalFileResourceKeys("target.txt", tmpDir);

    // 1. Missing path fallback MUST emit canonical `domain:workspace:*` and overlap concrete `fs:` file keys!
    const fallbackKeys = await resolvePathArgResourceKeys({}, tmpDir);
    expect(fallbackKeys).toEqual(["domain:workspace:*"]);
    expect(resourceKeySetsOverlap(fallbackKeys, fileKeys)).toBe(true);

    // 2. Real `glob` / `write` adapted via `createBuiltinToolPort`: pathless fallback overlaps file write lock!
    const [globSpec, writeSpec] = createBuiltinToolPort([createGlobTool(), createWriteTool()], {
      workingDirectory: tmpDir,
    });
    const globFallbackKeys = globSpec!.resolveResources
      ? await globSpec!.resolveResources({})
      : [`domain:${globSpec!.conflictDomain ?? "*"}:*`];
    const writeFileKeys = await writeSpec!.resolveResources!({ path: "target.txt" });
    expect(resourceKeySetsOverlap(globFallbackKeys, writeFileKeys)).toBe(true);

    const locks = new ResourceLockCoordinator();
    const order: string[] = [];
    const writeLease = await locks.acquire(writeFileKeys, "write");
    order.push("write-acquired");
    const globWait = locks.acquire(globFallbackKeys, "read").then((lease) => {
      order.push("glob-acquired");
      lease.release();
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(["write-acquired"]);
    writeLease.release();
    await globWait;
    expect(order).toEqual(["write-acquired", "glob-acquired"]);

    // 3. `skill_admit` (`conflictDomain: "skill-catalog"` + `filePathArgumentKeys: ["path"]`) MUST lock BOTH
    //    the source file (`fs:...`) AND `domain:skill-catalog:*` so it serializes against `skill_save`!
    const unexpected = async () => { throw Error("unexpected catalog write"); };
    const skillAdmit = createSkillAdmitTool({ admit: unexpected }, "main");
    const skillSave = createSkillSaveTool({ save: unexpected }, "main");
    const [admitSpec, saveSpec] = createBuiltinToolPort([skillAdmit, skillSave], {
      workingDirectory: tmpDir,
    });
    const admitKeys = await admitSpec!.resolveResources!({ path: "target.txt" });
    const saveKeys = saveSpec!.resolveResources
      ? await saveSpec!.resolveResources({})
      : [`domain:${saveSpec!.conflictDomain ?? "*"}:*`];

    expect(admitKeys).toContain("domain:skill-catalog:*");
    expect(admitKeys.some((k) => k.startsWith("fs:"))).toBe(true);
    expect(resourceKeySetsOverlap(admitKeys, fileKeys)).toBe(true);
    expect(resourceKeySetsOverlap(admitKeys, saveKeys)).toBe(true);

    // Also verify missing-path `skill_admit` falls back to canonical `domain:skill-catalog:*`!
    const admitMissingPathKeys = await admitSpec!.resolveResources!({});
    expect(admitMissingPathKeys).toEqual(["domain:skill-catalog:*"]);
    expect(resourceKeySetsOverlap(admitMissingPathKeys, saveKeys)).toBe(true);
  });
});
