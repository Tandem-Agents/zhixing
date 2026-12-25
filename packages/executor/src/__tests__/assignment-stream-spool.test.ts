import path from "node:path";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import {
  FileArtifactStore,
  FileAuthorityCommitLog,
} from "@zhixing-ai/core/authority";
import type {
  ExecutionRef,
  StreamConsumerAuth,
  StreamSubscribe,
} from "@zhixing-ai/core/contracts";
import {
  StreamFrameVerifier,
  prepareInteractionDisplay,
  byteDigest,
  canonicalize,
  streamLogicalFrameDigest,
} from "@zhixing-ai/core/protocol";
import {
  createDefaultDeviceCapacityPolicy,
  DefaultDeviceCapacityArbiter,
  DefaultStorageMaintenanceGovernor,
  emptyDeviceCapacityBudget,
  isHoldingMaintenanceExclusion,
  runHoldingMaintenanceExclusion,
  StorageMaintenanceAdmissionError,
  type DeviceCapacityAdmission,
  type DeviceCapacityDimension,
  type StorageMaintenanceGovernorPort,
  type StorageMaintenanceRequest,
} from "@zhixing-ai/core/resources";
import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  AssignmentStreamSpool,
  AssignmentStreamWriter,
  StreamConsumerDegradedError,
  StreamReclaimedError,
  StreamSpoolCapacityError,
} from "../assignment-stream-spool.js";

const ref: ExecutionRef = {
  execution: "conversation",
  runId: "run-fixed",
  conversationId: "conversation-fixed",
  ownerEpoch: 0,
};
const jobRef: ExecutionRef = {
  execution: "job",
  jobRunId: "jobrun-fixed",
  taskId: "task-fixed",
  anchorEpoch: 1,
};

const surface: StreamConsumerAuth = {
  kind: "surface-ticket",
  ticketId: "ticket-fixed",
};
const ownerRelay: StreamConsumerAuth = {
  kind: "owner-relay",
  authority: {
    execution: "job",
    taskId: jobRef.taskId,
    anchorEpoch: jobRef.anchorEpoch,
  },
  controlLeaseId: "lease-fixed",
};
const SURFACE_EXPIRY = "2026-07-24T00:00:00.000Z";
const DURABLE_IO_TEST_TIMEOUT_MS = 30_000;
const DURABLE_DISCOVERY_TEST_TIMEOUT_MS = 60_000;

function trackTestSpoolResources(): {
  readonly spool: <T extends AssignmentStreamSpool>(spool: T) => T;
  readonly log: <T extends FileAuthorityCommitLog>(log: T) => T;
} {
  const spools = new Set<AssignmentStreamSpool>();
  const logs = new Set<FileAuthorityCommitLog>();
  return {
    spool<T extends AssignmentStreamSpool>(spool: T): T {
      if (!spools.has(spool)) {
        spools.add(spool);
        onTestFinished(async () => {
          const settled = await Promise.allSettled([
            spool.closeAssignmentScan(),
            spool.stopStorageMaintenance(),
          ]);
          const failure = settled.find((result) => result.status === "rejected");
          if (failure?.status === "rejected") throw failure.reason;
        });
      }
      return spool;
    },
    log<T extends FileAuthorityCommitLog>(log: T): T {
      if (!logs.has(log)) {
        logs.add(log);
        onTestFinished(() => log.stopStorageMaintenance());
      }
      return log;
    },
  };
}

describe(
  "AssignmentStreamSpool",
  { timeout: DURABLE_IO_TEST_TIMEOUT_MS },
  () => {
  it.each(['append', 'appendInteractionProjection'] as const)('protects an in-flight %s artifact from the first maintenance sweep', async method => {
    const fixture = await createFixture();
    const epoch = await qualifyAndConnect(fixture.spool, 'assignment-fixed', ref, surface, SURFACE_EXPIRY);
    let release!: () => void, wrote!: () => void, filename = '';
    const gate = new Promise<void>(resolve => { release = resolve; });
    const written = new Promise<void>(resolve => { wrote = resolve; });
    const put = FileArtifactStore.prototype.put;
    const spy = vi.spyOn(FileArtifactStore.prototype, 'put').mockImplementation(async function (this: FileArtifactStore, ...args: Parameters<typeof put>) {
      const result = await put.apply(this, args);
      if (this.rootDir.startsWith(fixture.spoolRoot) && !filename) {
        filename = this.pathFor(result); wrote(); await gate;
      }
      return result;
    });
    onTestFinished(() => { release(); spy.mockRestore(); });
    const pending = fixture.spool[method]({assignmentId:'assignment-fixed',ref,sourceId:'source-protected',
      payload:{kind:'agent-yield',yield:{type:'text_delta',text:'protected'.repeat(6000)}}});
    await written;
    await expect(fixture.spool.reclaimDue('assignment-fixed')).resolves.toBe(false);
    expect((await readFile(filename)).byteLength).toBeGreaterThan(32000);
    release(); await pending;
    await fixture.spool.reclaimDue('assignment-fixed');
    const frames = await fixture.spool.subscribe({request:subscribe(surface,0),streamEpoch:epoch,expiresAt:SURFACE_EXPIRY});
    expect(frames).toHaveLength(1);
    expect((await readFile(filename)).byteLength).toBeGreaterThan(32000);
  });
  it.each(["open", "append", "qualify", "restore", "outer-lock"] as const)(
    "resumes first %s after a late disk sample without advancing the stream twice", async cut => {
      const root = await createTempDir("first-stream-pressure");
      const artifacts = new FileArtifactStore(path.join(root, "artifacts"));
      let sampled = false;
      const capacity = new DefaultDeviceCapacityArbiter({
        policy: createDefaultDeviceCapacityPolicy(),
        probe: () => ({ cpuBusyRatio: 0, availableMemoryBytes: 2 ** 32, processRssBytes: 2 ** 20,
          ...(sampled ? { temporaryBytesAvailable: 2 ** 34 } : {}) }),
      });
      const governor = new DefaultStorageMaintenanceGovernor({ capacity });
      const storageMaintenance: StorageMaintenanceGovernorPort = {
        snapshot: () => governor.snapshot(),
        async acquire(request, signal) {
          const admission = await governor.acquire(request, signal);
          if (!sampled && request.kind === "projection-scrub") {
            expect(request.maxWaitMs).toBe(0);
            expect(isHoldingMaintenanceExclusion()).toBe(true);
            expect(admission).toMatchObject({ kind: "backpressured", blockedBy: "probe-unavailable" });
            sampled = true;
          }
          return admission;
        },
      };
      const spool = trackTestSpoolResources().spool(new AssignmentStreamSpool(path.join(root, "spool"), artifacts,
        { storageMaintenance, clock: () => "2026-07-23T00:00:00.000Z" }));
      const assignmentId = "child";
      const ticket = { consumer: surface, expiresAt: SURFACE_EXPIRY };
      if (cut === "outer-lock") {
        await expect(runHoldingMaintenanceExclusion(() => spool.open(assignmentId, ref)))
          .rejects.toMatchObject({ admission: { kind: "backpressured", blockedBy: "probe-unavailable" } });
      }
      if (cut === "open" || cut === "outer-lock") await spool.open(assignmentId, ref);
      if (cut === "append") await spool.append({ assignmentId, ref, payload: {
        kind: "agent-yield", yield: { type: "text_delta", text: "first" },
      } });
      if (cut === "qualify") await spool.qualifyConsumer({ assignmentId, ref, ...ticket });
      if (cut === "restore") {
        await spool.deferRecoveredConsumers({ assignmentId, ref, consumers: [ticket] });
        expect(sampled).toBe(false);
      }
      const state = await spool.snapshot(assignmentId);
      expect(sampled).toBe(true);
      expect(state.lastSeq).toBe(cut === "append" ? 1 : 0);
      expect(state.consumers).toHaveLength(cut === "qualify" || cut === "restore" ? 1 : 0);
      expect(capacity.snapshot()).toMatchObject({ occupancyInUse: { slots: 0 } });
      expect(capacity.snapshot().lastViolation).toBeUndefined();
    },
  );
  it('waits outside the queue and retries when a storage maintenance step is backpressured, committing the frame once', async () => {
    // Z104：投影落盘等维护步骤拿不到读写配额时以背压失败；生产者（运行）不应被判死，也不能重复提交
    const fixture = await createFixture();
    await fixture.spool.append({assignmentId:'assignment-fixed',ref,payload:{kind:'agent-yield',yield:{type:'text_delta',text:'first'}}});
    const put = FileArtifactStore.prototype.put;
    let rejected = 0;
    const spy = vi.spyOn(FileArtifactStore.prototype, 'put').mockImplementation(async function (this: FileArtifactStore, ...args: Parameters<typeof put>) {
      if (this.rootDir.startsWith(fixture.spoolRoot) && rejected === 0) {
        rejected++;
        throw new StorageMaintenanceAdmissionError({ kind: 'backpressured', blockedBy: 'readBytes', retryAfterMs: 5 }, 'projection-flush');
      }
      return put.apply(this, args);
    });
    onTestFinished(() => spy.mockRestore());
    const second = await fixture.spool.append({assignmentId:'assignment-fixed',ref,payload:{kind:'agent-yield',yield:{type:'text_delta',text:'second'}}});
    expect(rejected).toBe(1);
    expect(second.seq).toBe(2);
    const epoch = await qualifyAndConnect(fixture.spool, 'assignment-fixed', ref, surface, SURFACE_EXPIRY);
    const frames = await fixture.spool.subscribe({request:subscribe(surface,0),streamEpoch:epoch,expiresAt:SURFACE_EXPIRY});
    expect(frames.map(frame => frame.seq)).toEqual([1, 2]);
  });
  it('ends a persistent maintenance backpressure wait: after the no-progress window, on cancellation, and when the spool stops', async () => {
    // 退出边界：持续拒绝不能永久占住生产者；三种退路都交回背压错误且不提交帧
    const persistent = async (setup: (fixture: Awaited<ReturnType<typeof createFixture>>, abort: AbortController) => void, windowMs = 60_000) => {
      const fixture = await createFixture(undefined, windowMs);
      await fixture.spool.append({assignmentId:'assignment-fixed',ref,payload:{kind:'agent-yield',yield:{type:'text_delta',text:'first'}}});
      const put = FileArtifactStore.prototype.put;
      const spy = vi.spyOn(FileArtifactStore.prototype, 'put').mockImplementation(async function (this: FileArtifactStore, ...args: Parameters<typeof put>) {
        if (this.rootDir.startsWith(fixture.spoolRoot)) throw new StorageMaintenanceAdmissionError({ kind: 'backpressured', blockedBy: 'readBytes', retryAfterMs: 5 }, 'projection-flush');
        return put.apply(this, args);
      });
      onTestFinished(() => spy.mockRestore());
      const abort = new AbortController();
      const pending = fixture.spool.append({assignmentId:'assignment-fixed',ref,signal:abort.signal,payload:{kind:'agent-yield',yield:{type:'text_delta',text:'second'}}});
      setup(fixture, abort);
      const started = Date.now();
      await expect(pending).rejects.toThrow();
      spy.mockRestore();
      const snapshot = await fixture.spool.snapshot('assignment-fixed');
      return { elapsed: Date.now() - started, lastSeq: snapshot.lastSeq };
    };
    const windowed = await persistent(() => {}, 50);
    expect(windowed.lastSeq).toBe(1);
    const cancelled = await persistent((_fixture, abort) => { setTimeout(() => abort.abort(new Error('run cancelled')), 30); });
    expect(cancelled.elapsed).toBeLessThan(5_000);
    expect(cancelled.lastSeq).toBe(1);
    const stopped = await persistent((fixture) => { setTimeout(() => void fixture.spool.stopStorageMaintenance(), 30); });
    expect(stopped.elapsed).toBeLessThan(5_000);
    expect(stopped.lastSeq).toBe(1);
  });
  it('protects prepared content across a capacity wait and releases it on cancellation', async () => {
    const fixture = await createFixture(64 * 1024);
    await fixture.spool.append({assignmentId:'assignment-fixed',ref,payload:{kind:'agent-yield',yield:{type:'text_delta',text:'a'.repeat(40000)}}});
    const before = await storedArtifactFiles(fixture.spoolRoot), abort = new AbortController();
    let filename = '', wrote!: () => void;
    const written = new Promise<void>(resolve => { wrote = resolve; });
    const put = FileArtifactStore.prototype.put;
    const spy = vi.spyOn(FileArtifactStore.prototype, 'put').mockImplementation(async function (this: FileArtifactStore, ...args: Parameters<typeof put>) {
      const result = await put.apply(this, args);
      if (this.rootDir.startsWith(fixture.spoolRoot) && !filename) { filename = this.pathFor(result); wrote(); }
      return result;
    });
    onTestFinished(() => { abort.abort(); spy.mockRestore(); });
    const pending = fixture.spool.append({assignmentId:'assignment-fixed',ref,signal:abort.signal,
      payload:{kind:'agent-yield',yield:{type:'text_delta',text:'b'.repeat(40000)}}});
    const rejected = expect(pending).rejects.toThrow('producer cancelled');
    await written;
    await fixture.spool.snapshot('assignment-fixed');
    await fixture.spool.reclaimDue('assignment-fixed');
    expect((await readFile(filename)).byteLength).toBeGreaterThan(32000);
    abort.abort(new Error('producer cancelled')); await rejected;
    expect(await storedArtifactFiles(fixture.spoolRoot)).toEqual(before);
  });
  it("restores qualified streams before sweeping orphan bytes and preserves committed frames during maintenance", async () => {
    const fixture = await createFixture();
    await fixture.spool.qualifyConsumer({ assignmentId: 'assignment-fixed', ref, consumer: surface, expiresAt: SURFACE_EXPIRY });
    const data = await fixture.spool.append({assignmentId:'assignment-fixed',ref,payload:{kind:'agent-yield',yield:{type:'text_delta',text:'retained'}}});
    const directory = path.join(fixture.spoolRoot,'assignments',byteDigest(Buffer.from('assignment-fixed')).slice(7),'frames');
    const orphan = Buffer.from('uncommitted bytes'), digest = byteDigest(orphan).slice(7);
    const prefix = path.join(directory,'sha256',digest.slice(0,2));
    await mkdir(prefix,{recursive:true}); const filename = path.join(prefix,digest); await writeFile(filename,orphan);
    const restarted = restartedSpool(fixture);
    await restarted.qualifyConsumer({assignmentId:'assignment-fixed',ref,consumer:surface,expiresAt:SURFACE_EXPIRY});
    expect(await readFile(filename)).toEqual(orphan);
    // Closing before the first sweep must not lose the durable obligation.
    await restarted.stopStorageMaintenance();
    const afterQuickRestart = restartedSpool(fixture);
    expect(await afterQuickRestart.reclaimDue('assignment-fixed')).toBe(false);
    await expect(readFile(filename)).rejects.toMatchObject({code:'ENOENT'});
    const epoch = await afterQuickRestart.beginConnection('assignment-fixed',ref,surface);
    const replay = await afterQuickRestart.subscribe({request:subscribe(surface,0),streamEpoch:epoch,expiresAt:SURFACE_EXPIRY});
    expect(replay.map(streamLogicalFrameDigest)).toEqual([streamLogicalFrameDigest(data)]);
  });
  it("fails closed on every class of malformed durable spool record", async () => {
    const invalidKind = await createFixture();
    await invalidKind.spool.open("assignment-fixed", ref);
    await rawSpoolLog(invalidKind, "assignment-fixed").append([
      {
        stream: "assignment:stream",
        body: {
          t: "consumer-qualified",
          key: "surface:ticket-fixed",
          kind: "future-consumer",
          expiresAt: SURFACE_EXPIRY,
        },
      },
    ]);
    await expect(
      restartedSpool(invalidKind).snapshot("assignment-fixed"),
    ).rejects.toThrow(/consumer kind is invalid/);

    const invalidScalar = await createFixture();
    await invalidScalar.spool.open("assignment-fixed", ref);
    await invalidScalar.spool.qualifyConsumer({
      assignmentId: "assignment-fixed",
      ref,
      consumer: surface,
      expiresAt: SURFACE_EXPIRY,
    });
    await rawSpoolLog(invalidScalar, "assignment-fixed").append([
      {
        stream: "assignment:stream",
        body: {
          t: "ack",
          key: "surface:ticket-fixed",
          ackSeq: "0",
        },
      },
    ]);
    await expect(
      restartedSpool(invalidScalar).snapshot("assignment-fixed"),
    ).rejects.toThrow(/non-negative safe integer/);

    const source = await createFixture();
    await source.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "interaction",
        event: {
          t: "requested",
          requestId: "request-fixed",
          toolName: "read",
          display: { title: "Read", lines: [] },
          issuedAt: "2026-07-23T00:00:00.000Z",
          ttlMs: 60_000,
          expiresAt: "2026-07-23T00:01:00.000Z",
        },
      },
    });
    const frameRecord = asRecord(
      (
        await rawSpoolLog(source, "assignment-fixed").readStream<unknown>(
          "assignment:stream",
        )
      ).find((entry) => asRecord(entry.body).t === "frame")!.body,
    );
    const invalidNested = await createFixture();
    await invalidNested.spool.open("assignment-fixed", ref);
    await rawSpoolLog(invalidNested, "assignment-fixed").append([
      {
        stream: "assignment:stream",
        body: {
          ...frameRecord,
          interaction: { t: "future", requestId: "request-fixed" },
        },
      },
    ]);
    await expect(
      restartedSpool(invalidNested).snapshot("assignment-fixed"),
    ).rejects.toThrow(/interaction kind is invalid/);

    const openedRecord = asRecord(
      (
        await rawSpoolLog(source, "assignment-fixed").readStream<unknown>(
          "assignment:stream",
        )
      )[0]!.body,
    );
    const invalidCheckpoint = await createFixture();
    await rawSpoolLog(invalidCheckpoint, "assignment-fixed").append([
      {
        stream: "assignment:stream",
        body: {
          ...openedRecord,
          verifier: {
            ...asRecord(openedRecord.verifier),
            head: `sha256:${"0".repeat(64)}`,
          },
        },
      },
    ]);
    await expect(
      restartedSpool(invalidCheckpoint).snapshot("assignment-fixed"),
    ).rejects.toThrow(/open checkpoint is inconsistent/);

    const prematureReclaim = await createFixture();
    await prematureReclaim.spool.open("assignment-fixed", ref);
    const final = await prematureReclaim.spool.finalize({
      assignmentId: "assignment-fixed",
      ref,
    });
    await prematureReclaim.spool.markTerminal("assignment-fixed", final.seq);
    await rawSpoolLog(prematureReclaim, "assignment-fixed").append([
      { stream: "assignment:stream", body: { t: "reclaimed" } },
    ]);
    await expect(
      restartedSpool(prematureReclaim).snapshot("assignment-fixed"),
    ).rejects.toThrow(/reclamation record is inconsistent/);

    const revokedConsumer = await createFixture();
    await revokedConsumer.spool.qualifyConsumer({
      assignmentId: "assignment-fixed",
      ref,
      consumer: surface,
      expiresAt: SURFACE_EXPIRY,
    });
    await revokedConsumer.spool.revokeConsumer({
      assignmentId: "assignment-fixed",
      consumer: surface,
    });
    await rawSpoolLog(revokedConsumer, "assignment-fixed").append([
      {
        stream: "assignment:stream",
        body: {
          t: "connection",
          key: "surface:ticket-fixed",
          streamEpoch: 1,
        },
      },
    ]);
    await expect(
      restartedSpool(revokedConsumer).snapshot("assignment-fixed"),
    ).rejects.toThrow(/unavailable consumer/);
  });

  it("treats durable reclamation as irreversible before the tombstone is written", async () => {
    const fixture = await createFixture();
    await fixture.spool.open("assignment-fixed", ref);
    const final = await fixture.spool.finalize({
      assignmentId: "assignment-fixed",
      ref,
    });
    await fixture.spool.markTerminal("assignment-fixed", final.seq);
    fixture.now = "2026-07-24T00:00:00.000Z";
    await rawSpoolLog(fixture, "assignment-fixed").append([
      { stream: "assignment:stream", body: { t: "reclaimed" } },
    ]);

    await expect(
      restartedSpool(fixture).snapshot("assignment-fixed"),
    ).rejects.toThrow(/permanently reclaimed/);

    await expect(restartedSpool(fixture).revokeConsumer({
      assignmentId: "assignment-fixed", consumer: surface,
    })).resolves.toBeUndefined();

    await rawSpoolLog(fixture, "assignment-fixed").append([
      {
        stream: "assignment:stream",
        body: {
          t: "consumer-qualified",
          key: "surface:new-ticket",
          kind: "surface-ticket",
          expiresAt: "2026-07-25T00:00:00.000Z",
        },
      },
    ]);
    await expect(
      restartedSpool(fixture).snapshot("assignment-fixed"),
    ).rejects.toThrow(/follows permanent reclamation/);
  });

  it("recovers the chain, replays after ACK loss and rewraps connection epochs", async () => {
    const fixture = await createFixture();
    await qualifyAndConnect(
      fixture.spool,
      "assignment-fixed",
      ref,
      surface,
      SURFACE_EXPIRY,
    );
    const data = await fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "hello" },
      },
    });
    const final = await fixture.spool.finalize({
      assignmentId: "assignment-fixed",
      ref,
    });

    const restarted = fixture.resources.spool(
      new AssignmentStreamSpool(
        fixture.spoolRoot,
        fixture.artifacts,
        { clock: fixture.clock },
      ),
    );
    const replayEpoch = await restarted.beginConnection(
      "assignment-fixed",
      ref,
      surface,
    );
    const firstReplay = await restarted.subscribe({
      request: subscribe(surface, 0),
      streamEpoch: replayEpoch,
      expiresAt: SURFACE_EXPIRY,
    });
    const secondReplay = await restarted.subscribe({
      request: subscribe(surface, 0),
      streamEpoch: replayEpoch,
      expiresAt: SURFACE_EXPIRY,
    });

    expect(firstReplay.map((frame) => frame.seq)).toEqual([1, 2]);
    expect(firstReplay.map((frame) => frame.streamEpoch)).toEqual([
      replayEpoch,
      replayEpoch,
    ]);
    expect(firstReplay.map(streamLogicalFrameDigest)).toEqual([
      streamLogicalFrameDigest(data),
      streamLogicalFrameDigest(final),
    ]);
    expect(secondReplay.map(streamLogicalFrameDigest)).toEqual(
      firstReplay.map(streamLogicalFrameDigest),
    );

    const verifier = new StreamFrameVerifier({
      assignmentId: "assignment-fixed",
      ref,
    });
    expect(firstReplay.map((frame) => verifier.accept(frame))).toEqual([
      "accepted",
      "accepted",
    ]);
  });

  it("keeps a qualified surface active until the ticket registry explicitly revokes it", async () => {
    const fixture = await createFixture();
    await fixture.spool.qualifyConsumer({
      assignmentId: "assignment-fixed",
      ref,
      consumer: surface,
      expiresAt: SURFACE_EXPIRY,
    });
    const data = await fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "hello" },
      },
    });
    const final = await fixture.spool.finalize({
      assignmentId: "assignment-fixed",
      ref,
    });

    fixture.now = "2026-07-25T00:00:00.000Z";
    const terminal = await fixture.spool.markTerminal(
      "assignment-fixed",
      final.seq,
    );
    expect(terminal.reclaimAfter).toBeUndefined();
    const epoch = await fixture.spool.beginConnection(
      "assignment-fixed",
      ref,
      surface,
    );
    await expect(
      fixture.spool.subscribe({
        request: subscribe(surface, 0),
        streamEpoch: epoch,
        expiresAt: SURFACE_EXPIRY,
      }),
    ).resolves.toMatchObject([{ seq: data.seq }, { seq: final.seq }]);
    await expect(
      fixture.spool.acknowledge(
        {
          v: 1,
          assignmentId: "assignment-fixed",
          consumer: surface,
          ackSeq: final.seq,
        },
        epoch,
      ),
    ).resolves.toMatchObject({
      prunedThrough: final.seq,
      reclaimAfter: expect.any(String),
    });

    await fixture.spool.revokeConsumer({
      assignmentId: "assignment-fixed",
      consumer: surface,
    });
    await expect(
      fixture.spool.beginConnection("assignment-fixed", ref, surface),
    ).rejects.toThrow("Stream consumer is not durably qualified");
  });

  it("serializes a live final and a simultaneous cancellation drain on the original stream", async () => {
    const fixture = await createFixture();
    const id = "assignment-fixed";
    const writer = await AssignmentStreamWriter.open(fixture.spool, id, ref);
    const resumed = await AssignmentStreamWriter.open(fixture.spool, id, ref);
    const meta = { lineage: "original" };
    await writer.appendYield({ type: "text_delta", text: "one" });
    const [first, other] = await Promise.all([writer.final(meta), resumed.final(meta)]);
    expect(other).toEqual(first);
    expect(first.finalSeq).toBe(2);
    await Promise.all([writer.markTerminal(meta), resumed.markTerminal(meta)]);
    await expect(fixture.spool.snapshot(id)).resolves.toMatchObject({ terminal: true, lastSeq: 2, finalSeq: 2 });
    await expect(resumed.final({ lineage: "different" })).rejects.toThrow(/conflicts/);
    await expect(writer.appendYield({ type: "text_delta", text: "late" })).rejects.toThrow(/after the provisional final/);
  });

  it("recovers the original sealing receipt even if the consumer already acknowledged and pruned the final", async () => {
    const fixture = await createFixture();
    const id = "assignment-fixed";
    const epoch = await qualifyAndConnect(fixture.spool, id, ref, surface, SURFACE_EXPIRY);
    const writer = await AssignmentStreamWriter.open(fixture.spool, id, ref);
    await writer.appendYield({ type: "text_delta", text: "hello" });
    const receipt = await writer.final();
    expect(receipt.finalSeq).toBe(2);
    await fixture.spool.subscribe({ request: subscribe(surface, 0), streamEpoch: epoch, expiresAt: SURFACE_EXPIRY });
    const saved = await fixture.spool.acknowledge({ v: 1, assignmentId: id, consumer: surface, ackSeq: 2 }, epoch);
    expect(saved).toMatchObject({ terminal: false, prunedThrough: 2, retainedBytes: 0 });
    const restarted = fixture.resources.spool(new AssignmentStreamSpool(
      fixture.spoolRoot, fixture.artifacts, { clock: fixture.clock },
    ));
    const attached = await AssignmentStreamWriter.open(restarted, id, ref);
    await expect(attached.final({ lineage: "different" })).rejects.toThrow(/conflicts/);
    await expect(attached.final()).resolves.toEqual(receipt);
    await expect(attached.markTerminal()).resolves.toMatchObject({ terminal: true, lastSeq: 2, retainedBytes: 0 });
  });

  it("persists cumulative ACK before reclamation and never resurrects reclaimed streams", async () => {
    const fixture = await createFixture();
    const epoch = await qualifyAndConnect(
      fixture.spool,
      "assignment-fixed",
      ref,
      surface,
      SURFACE_EXPIRY,
    );
    await fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "hello" },
      },
    });
    const final = await fixture.spool.finalize({
      assignmentId: "assignment-fixed",
      ref,
    });
    await fixture.spool.subscribe({
      request: subscribe(surface, 0),
      streamEpoch: epoch,
      expiresAt: SURFACE_EXPIRY,
    });
    await fixture.spool.markTerminal("assignment-fixed", final.seq);
    const acknowledged = await fixture.spool.acknowledge(
      {
        v: 1,
        assignmentId: "assignment-fixed",
        consumer: surface,
        ackSeq: final.seq,
      },
      epoch,
    );

    expect(acknowledged.prunedThrough).toBe(final.seq);
    expect(acknowledged.retainedBytes).toBe(0);
    expect(acknowledged.reclaimAfter).toBe("2026-07-24T00:00:00.000Z");

    const restarted = fixture.resources.spool(
      new AssignmentStreamSpool(
        fixture.spoolRoot,
        fixture.artifacts,
        { clock: fixture.clock },
      ),
    );
    await expect(restarted.snapshot("assignment-fixed")).resolves.toMatchObject({
      prunedThrough: final.seq,
      retainedBytes: 0,
    });
    fixture.now = "2026-07-24T00:00:00.000Z";
    await expect(
      restarted.reclaimDue("assignment-fixed"),
    ).resolves.toBe(true);
    await expect(
      restarted.open("assignment-fixed", ref),
    ).rejects.toBeInstanceOf(StreamReclaimedError);
  });

  it("discovers durable assignments through bounded governed pages", async () => {
    const fixture = await createFixture();
    const expected = Array.from(
      { length: 40 },
      (_, index) => `assignment-page-${index.toString().padStart(2, "0")}`,
    );
    for (const assignmentId of expected) {
      await fixture.spool.open(assignmentId, ref);
    }
    let physicalSteps = 0;
    const runPhysicalStep = async <T>(operation: () => Promise<T>): Promise<T> => {
      physicalSteps += 1;
      return operation();
    };

    const first = await fixture.spool.assignmentIdPage(32, runPhysicalStep);
    const second = await fixture.spool.assignmentIdPage(32, runPhysicalStep);

    expect(first).toHaveLength(32);
    expect(second).toHaveLength(8);
    expect(new Set([...first, ...second])).toEqual(new Set(expected));
    // 两个目录页 + 每个 assignment 的 sidecar 读取；单轮仍由 limit 固定上界。
    expect(physicalSteps).toBe(42);
    await fixture.spool.closeAssignmentScan();
  }, DURABLE_DISCOVERY_TEST_TIMEOUT_MS);

  it("backfills a bounded identity sidecar for a legacy spool directory", async () => {
    const fixture = await createFixture();
    const assignmentId = "assignment-legacy";
    await fixture.spool.open(assignmentId, ref);
    const assignmentDirectory = path.join(
      fixture.spoolRoot,
      "assignments",
      byteDigest(Buffer.from(assignmentId, "utf8")).slice("sha256:".length),
    );
    await rm(path.join(assignmentDirectory, "identity.json"));
    let physicalSteps = 0;

    await expect(
      fixture.spool.assignmentIdPage(1, async (operation) => {
        physicalSteps += 1;
        return operation();
      }),
    ).resolves.toEqual([assignmentId]);
    await expect(
      readFile(path.join(assignmentDirectory, "identity.json"), "utf8"),
    ).resolves.toContain(assignmentId);
    // 目录游标、sidecar 探测、日志 tail 与 sidecar 回填各自是独立物理步骤；
    // 日志格式恢复不再嵌套在目录发现 permit 内。
    expect(physicalSteps).toBe(4);
    await fixture.spool.closeAssignmentScan();
  });

  it("governs both internal log constructors without nesting the discovery step", async () => {
    const resources = trackTestSpoolResources();
    const root = await createTempDir("assignment-stream-spool-governor");
    const spoolRoot = path.join(root, "spool");
    const artifacts = new FileArtifactStore(path.join(root, "artifacts"));
    const assignmentId = "assignment-governed-log";
    const key = byteDigest(Buffer.from(assignmentId, "utf8")).slice(
      "sha256:".length,
    );
    const assignmentDirectory = path.join(spoolRoot, "assignments", key);
    const indexDirectory = path.join(assignmentDirectory, "index");
    await mkdir(indexDirectory, { recursive: true });
    await writeFile(path.join(indexDirectory, "authority.log"), Buffer.alloc(0));
    const governor = recordingStorageGovernor();
    const spool = resources.spool(
      new AssignmentStreamSpool(spoolRoot, artifacts, {
        clock: () => "2026-07-23T00:00:00.000Z",
        storageMaintenance: governor.port,
      }),
    );

    await spool.open(assignmentId, ref);
    expect(
      governor.requests.some(({ kind }) => kind === "log-migration"),
    ).toBe(true);

    await rm(path.join(assignmentDirectory, "identity.json"));
    await rm(path.join(indexDirectory, "authority.log.identity"));
    governor.requests.length = 0;
    let insideDiscoveryStep = false;
    const restarted = resources.spool(
      new AssignmentStreamSpool(spoolRoot, artifacts, {
        clock: () => "2026-07-23T00:00:00.000Z",
        storageMaintenance: governor.port,
      }),
    );
    await expect(
      restarted.assignmentIdPage(1, async (operation) => {
        expect(insideDiscoveryStep).toBe(false);
        insideDiscoveryStep = true;
        try {
          return await operation();
        } finally {
          insideDiscoveryStep = false;
        }
      }),
    ).resolves.toEqual([assignmentId]);
    expect(
      governor.requests.some(({ kind }) => kind === "log-migration"),
    ).toBe(true);
    expect(insideDiscoveryStep).toBe(false);
    await restarted.stopStorageMaintenance();
    await restarted.closeAssignmentScan();
  });

  it("degrades a slow surface without blocking a fast consumer", async () => {
    const fixture = await createFixture(1_500);
    const fast: StreamConsumerAuth = {
      kind: "surface-ticket",
      ticketId: "ticket-fast",
    };
    const slow: StreamConsumerAuth = {
      kind: "surface-ticket",
      ticketId: "ticket-slow",
    };
    const epoch = await qualifyAndConnect(
      fixture.spool,
      "assignment-fixed",
      ref,
      fast,
      SURFACE_EXPIRY,
    );

    const first = await fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "a".repeat(260) },
      },
    });
    await fixture.spool.subscribe({
      request: subscribe(fast, 0),
      streamEpoch: epoch,
      expiresAt: SURFACE_EXPIRY,
    });
    const slowEpoch = await qualifyAndConnect(
      fixture.spool,
      "assignment-fixed",
      ref,
      slow,
      SURFACE_EXPIRY,
    );
    await fixture.spool.subscribe({
      request: subscribe(slow, 0),
      streamEpoch: slowEpoch,
      expiresAt: SURFACE_EXPIRY,
    });
    await fixture.spool.acknowledge(
      {
        v: 1,
        assignmentId: "assignment-fixed",
        consumer: fast,
        ackSeq: first.seq,
      },
      epoch,
    );

    const second = await fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "b".repeat(260) },
      },
    });
    const fastFrames = await fixture.spool.subscribe({
      request: subscribe(fast, first.seq),
      streamEpoch: epoch,
      expiresAt: SURFACE_EXPIRY,
    });
    expect(fastFrames.map((frame) => frame.seq)).toEqual([second.seq]);
    await fixture.spool.acknowledge(
      {
        v: 1,
        assignmentId: "assignment-fixed",
        consumer: fast,
        ackSeq: second.seq,
      },
      epoch,
    );

    const snapshot = await fixture.spool.snapshot("assignment-fixed");
    expect(
      snapshot.consumers.find((consumer) => consumer.key === "surface:ticket-slow")
        ?.degraded,
    ).toBe(true);
    expect(snapshot.prunedThrough).toBe(second.seq);
    expect(snapshot.retainedBytes).toBe(0);
    await expect(
      fixture.spool.subscribe({
        request: subscribe(slow, 0),
        streamEpoch: slowEpoch,
        expiresAt: SURFACE_EXPIRY,
      }),
    ).rejects.toBeInstanceOf(StreamConsumerDegradedError);
  });

  it("releases backpressure after the only surface consumer is degraded", async () => {
    const fixture = await createFixture(1_500);
    const epoch = await qualifyAndConnect(
      fixture.spool,
      "assignment-fixed",
      ref,
      surface,
      SURFACE_EXPIRY,
    );
    await fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "a".repeat(260) },
      },
    });
    await fixture.spool.subscribe({
      request: subscribe(surface, 0),
      streamEpoch: epoch,
      expiresAt: SURFACE_EXPIRY,
    });
    await fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "b".repeat(260) },
      },
    });
    const third = await fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "c".repeat(260) },
      },
    });

    const snapshot = await fixture.spool.snapshot("assignment-fixed");
    expect(snapshot.consumers[0]?.degraded).toBe(true);
    expect(snapshot.prunedThrough).toBe(2);
    expect(snapshot.lastSeq).toBe(third.seq);
  });

  it("disarms pending reclamation when a new valid consumer subscribes", async () => {
    const fixture = await createFixture();
    await fixture.spool.open("assignment-fixed", ref);
    const final = await fixture.spool.finalize({
      assignmentId: "assignment-fixed",
      ref,
    });
    const armed = await fixture.spool.markTerminal(
      "assignment-fixed",
      final.seq,
    );
    expect(armed.reclaimAfter).toBeDefined();

    const epoch = await qualifyAndConnect(
      fixture.spool,
      "assignment-fixed",
      ref,
      surface,
      SURFACE_EXPIRY,
    );
    await fixture.spool.subscribe({
      request: subscribe(surface, 0),
      streamEpoch: epoch,
      expiresAt: SURFACE_EXPIRY,
    });
    expect(
      (await fixture.spool.snapshot("assignment-fixed")).reclaimAfter,
    ).toBeUndefined();
  });

  it("rejects one frame that can never fit instead of waiting forever", async () => {
    const fixture = await createFixture(256);
    await qualifyAndConnect(
      fixture.spool,
      "assignment-fixed",
      ref,
      surface,
      SURFACE_EXPIRY,
    );
    await expect(
      fixture.spool.append({
        assignmentId: "assignment-fixed",
        ref,
        payload: {
          kind: "agent-yield",
          yield: { type: "text_delta", text: "x".repeat(1_000) },
        },
      }),
    ).rejects.toBeInstanceOf(StreamSpoolCapacityError);
  });

  it("cancels a producer waiting on bounded spool capacity", async () => {
    const fixture = await createFixture(900);
    await fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "a".repeat(260) },
      },
    });
    const abort = new AbortController();
    const blocked = fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      signal: abort.signal,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "b".repeat(260) },
      },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    abort.abort(new Error("producer cancelled"));

    await expect(blocked).rejects.toThrow("producer cancelled");
    expect((await fixture.spool.snapshot("assignment-fixed")).lastSeq).toBe(1);
  });

  it.each(["empty", "requested", "undelivered"] as const)(
    "closes an unacknowledged job without consuming its retained output budget (%s)", async cut => {
      const fixture = await createFixture(700);
      const id = "assignment-fixed";
      const writer = await AssignmentStreamWriter.open(fixture.spool, id, jobRef);
      await qualifyAndConnect(fixture.spool, id, jobRef, ownerRelay);
      const { display } = await prepareInteractionDisplay({
        title: "Save?", lines: ["detail".repeat(cut === "undelivered" ? 2000 : 22)],
      }, fixture.artifacts);
      const request = { kind: "interaction", event: {
        t: "requested", requestId: "request-fixed", toolName: "save", display,
        issuedAt: "2026-07-23T00:00:00.000Z", ttlMs: 60000, expiresAt: "2026-07-23T00:01:00.000Z",
      } } as const;
      const finished = { kind: "interaction", event: {
        t: "finished", requestId: request.event.requestId, outcome: "cancelled",
      } } as const;
      let wrongSource = false;
      const reopen = () => fixture.resources.spool(new AssignmentStreamSpool(fixture.spoolRoot, fixture.artifacts, {
        clock: fixture.clock,
        async interactionStreamEvents(assignmentId) {
          expect(assignmentId).toBe(id);
          return [{ recordSeq: 3, payload: request }, { recordSeq: 5,
            payload: wrongSource ? { ...finished, event: { ...finished.event, outcome: "allowed" as const } } : finished }];
        },
      }));
      const first = cut === "requested" ? (await writer.appendInteractionProjection(request, {}, undefined, "interaction:3")).frame :
        await writer.appendYield({ type: "text_delta", text: "a".repeat(260) });
      const saved = await fixture.spool.snapshot(id);
      expect(saved.retainedBytes).toBeLessThanOrEqual(700);
      expect(saved.lastSeq).toBe(1);
      const frames = [first];
      const attached = await AssignmentStreamWriter.open(reopen(), id, jobRef);
      if (cut !== "empty") {
        const start = await attached.appendInteractionProjection(request, {}, undefined, "interaction:3");
        if (cut === "undelivered") frames.push(start.frame);
        else expect(start.frame).toEqual(first);
        const last = await attached.appendInteractionProjection(finished, {}, undefined, "interaction:5");
        frames.push(last.frame);
      }
      const [receipt, end] = await Promise.all([attached.final(), attached.markTerminal()]);
      expect(end).toMatchObject({
        terminal: true, lastSeq: frames.length + 1, finalSeq: frames.length + 1, prunedThrough: 0,
        consumers: [{ ackSeq: 0 }], reclaimAfter: expect.any(String),
      });
      expect(end.retainedBytes).toBe(saved.retainedBytes);
      const reopened = reopen();
      const again = await AssignmentStreamWriter.open(reopened, id, jobRef);
      expect(await again.final()).toEqual(receipt);
      const streamEpoch = await reopened.beginConnection(id, jobRef, ownerRelay);
      const read = () => reopened.subscribe({
        request: { v: 1, assignmentId: id, ref: jobRef, afterSeq: 0, consumer: ownerRelay }, streamEpoch,
      });
      if (cut !== "empty") {
        wrongSource = true;
        await expect(read()).rejects.toThrow(/differs from its committed source/);
        wrongSource = false;
      }
      const offered = await read();
      if (cut === "undelivered") {
        if (!("ref" in display)) throw Error("Missing externalized interaction");
        expect(await reopened.readRetainedArtifact(id, display.ref)).toEqual(await fixture.artifacts.get(display.ref));
      }
      expect(offered.slice(0, -1)).toEqual(frames.map(frame => ({ ...frame, streamEpoch })));
      expect(offered.at(-1)).toMatchObject({ seq: frames.length + 1, payload: { kind: "provisional-final", ...receipt } });
      const ack = await reopened.acknowledge({ v: 1, assignmentId: id, consumer: ownerRelay, ackSeq: receipt.finalSeq }, streamEpoch);
      expect(ack).toMatchObject({ retainedBytes: 0, prunedThrough: receipt.finalSeq });
      if ("ref" in display) {
        await expect(reopened.readRetainedArtifact(id, display.ref)).rejects.toThrow(/not retained/);
        expect(await fixture.artifacts.has(display.ref)).toBe(true);
      }
    }, 5000,
  );

  it.each(["stopped", "closed"] as const)("releases a capacity waiter when the stream is %s", async cut => {
    const fixture = await createFixture(700);
    const id = "assignment-fixed";
    const writer = await AssignmentStreamWriter.open(fixture.spool, id, jobRef);
    await writer.appendYield({ type: "text_delta", text: "a".repeat(260) });
    const controller = new AbortController();
    const before = await storedArtifactFiles(fixture.spoolRoot);
    const blocked = writer.appendYield({ type: "text_delta", text: "b".repeat(260) }, {}, controller.signal);
    const result = expect(blocked).rejects.toThrow(cut === "closed" ? /after the provisional final/ : /maintenance stopped/);
    try {
      await vi.waitFor(async () => expect((await storedArtifactFiles(fixture.spoolRoot)).length).toBeGreaterThan(before.length));
      if (cut === "closed") await writer.markTerminal();
      else await fixture.spool.stopStorageMaintenance();
      await result;
      expect((await fixture.spool.snapshot(id)).lastSeq).toBe(cut === "closed" ? 2 : 1);
    } finally { controller.abort(); }
  }, 5000);

  it("keeps the prefix intact when a final is cancelled before admission", async () => {
    const fixture = await createFixture(700);
    await fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "a".repeat(260) },
      },
    });
    const before = await storedArtifactFiles(fixture.spoolRoot);
    const abort = new AbortController();
    const blocked = fixture.spool.finalize({
      assignmentId: "assignment-fixed",
      ref,
      signal: abort.signal,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    abort.abort(new Error("final cancelled"));

    await expect(blocked).rejects.toThrow("final cancelled");
    expect(await storedArtifactFiles(fixture.spoolRoot)).toEqual(before);
  });

  it("externalizes a large item before enforcing the bounded transport envelope", async () => {
    const fixture = await createFixture();
    await qualifyAndConnect(
      fixture.spool,
      "assignment-fixed",
      ref,
      surface,
      SURFACE_EXPIRY,
    );
    const frame = await fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "x".repeat(600 * 1024) },
      },
    });
    expect(frame.payload.kind).toBe("agent-yield");
    if (frame.payload.kind !== "agent-yield") return;
    expect("ref" in frame.payload.yield).toBe(true);
  });

  it("validates producer semantics before creating durable artifacts", async () => {
    const fixture = await createFixture();
    await expect(
      fixture.spool.append({
        assignmentId: "assignment-fixed",
        ref,
        payload: {
          kind: "agent-yield",
          yield: { type: "text_delta", text: 42 },
        } as never,
      }),
    ).rejects.toThrow();

    expect((await fixture.spool.snapshot("assignment-fixed")).lastSeq).toBe(0);
    expect(
      await storedArtifactFiles(path.join(fixture.spoolRoot, "assignments")),
    ).toEqual([]);
  });

  it("does not let an artifact reference hide an invalid producer value", async () => {
    const resources = trackTestSpoolResources();
    const root = await createTempDir("assignment-stream-invalid-source");
    const bytes = Buffer.from(
      canonicalize({
        type: "text_delta",
        text: 42,
        padding: "x".repeat(40 * 1024),
      }),
      "utf8",
    );
    const artifacts = new FileArtifactStore(path.join(root, "artifacts"));
    const sourceRef = await artifacts.put(bytes);
    const spool = resources.spool(new AssignmentStreamSpool(path.join(root, "spool"), artifacts));

    await expect(
      spool.append({
        assignmentId: "assignment-fixed",
        ref,
        payload: {
          kind: "agent-yield",
          yield: { ref: sourceRef },
        },
      }),
    ).rejects.toThrow();
    expect((await spool.snapshot("assignment-fixed")).lastSeq).toBe(0);
  });

  it("owns copied content independently from its producer artifact store", async () => {
    const fixture = await createFixture();
    const epoch = await qualifyAndConnect(
      fixture.spool,
      "assignment-fixed",
      ref,
      surface,
      SURFACE_EXPIRY,
    );
    const yielded = {
      type: "text_delta" as const,
      text: "x".repeat(40 * 1024),
    };
    const sourceRef = await fixture.artifacts.put(
      Buffer.from(canonicalize(yielded), "utf8"),
    );
    const frame = await fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      sourceId: "yield-fixed",
      payload: { kind: "agent-yield", yield: { ref: sourceRef } },
    });
    await rm(fixture.artifacts.pathFor(sourceRef), { force: true });

    const replay = await fixture.spool.subscribe({
      request: subscribe(surface, 0),
      streamEpoch: epoch,
      expiresAt: SURFACE_EXPIRY,
    });
    expect(replay).toEqual([frame]);
    expect(
      Buffer.from(
        await fixture.spool.readRetainedArtifact(
          "assignment-fixed",
          sourceRef,
        ),
    ).toString("utf8"),
    ).toBe(canonicalize(yielded));
  });

  it("charges externalized content to capacity and cleans failed preparation", async () => {
    const fixture = await createFixture(32 * 1024);
    await expect(
      fixture.spool.append({
        assignmentId: "assignment-fixed",
        ref,
        payload: {
          kind: "agent-yield",
          yield: { type: "text_delta", text: "x".repeat(40 * 1024) },
        },
      }),
    ).rejects.toBeInstanceOf(StreamSpoolCapacityError);

    expect((await fixture.spool.snapshot("assignment-fixed")).retainedBytes).toBe(0);
    expect(
      await storedArtifactFiles(path.join(fixture.spoolRoot, "assignments")),
    ).toEqual([]);
  });

  it("redrives a committed physical deletion failure without restarting", async () => {
    const resources = trackTestSpoolResources();
    const root = await createTempDir("assignment-stream-delete-retry");
    const artifacts = new FileArtifactStore(path.join(root, "artifacts"));
    let failDeletion = true;
    const spool = resources.spool(
      new AssignmentStreamSpool(
        path.join(root, "spool"),
        artifacts,
        {
          removeRetiredArtifact: async (store, artifact) => {
            if (failDeletion) {
              failDeletion = false;
              throw new Error("temporary delete failure");
            }
            await rm(store.pathFor(artifact), { force: true });
          },
        },
      ),
    );
    const epoch = await qualifyAndConnect(
      spool,
      "assignment-fixed",
      ref,
      surface,
      SURFACE_EXPIRY,
    );
    const frame = await spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "hello" },
      },
    });
    await spool.subscribe({
      request: subscribe(surface, 0),
      streamEpoch: epoch,
      expiresAt: SURFACE_EXPIRY,
    });

    await expect(
      spool.acknowledge(
        {
          v: 1,
          assignmentId: "assignment-fixed",
          consumer: surface,
          ackSeq: frame.seq,
        },
        epoch,
      ),
    ).rejects.toThrow("temporary delete failure");
    await expect(spool.snapshot("assignment-fixed")).resolves.toMatchObject({
      prunedThrough: frame.seq,
      retainedBytes: 0,
    });
  });

  it("deduplicates stable producer identities even after frame reclamation", async () => {
    const fixture = await createFixture();
    const epoch = await qualifyAndConnect(
      fixture.spool,
      "assignment-fixed",
      ref,
      surface,
      SURFACE_EXPIRY,
    );
    const input = {
      assignmentId: "assignment-fixed",
      ref,
      sourceId: "event-fixed",
      payload: {
        kind: "agent-yield" as const,
        yield: { type: "text_delta" as const, text: "hello" },
      },
    };
    const first = await fixture.spool.append(input);
    expect(await fixture.spool.append(input)).toEqual(first);
    await fixture.spool.subscribe({
      request: subscribe(surface, 0),
      streamEpoch: epoch,
      expiresAt: SURFACE_EXPIRY,
    });
    await fixture.spool.acknowledge(
      {
        v: 1,
        assignmentId: "assignment-fixed",
        consumer: surface,
        ackSeq: first.seq,
      },
      epoch,
    );
    expect((await fixture.spool.snapshot("assignment-fixed")).prunedThrough).toBe(
      first.seq,
    );
    expect(await fixture.spool.append(input)).toEqual(first);
    await expect(
      fixture.spool.append({
        ...input,
        payload: {
          kind: "agent-yield",
          yield: { type: "text_delta", text: "different" },
        },
      }),
    ).rejects.toThrow(/conflicting logical content/);
  });

  it("fences reconnects per consumer and requires the matching ACK epoch", async () => {
    const fixture = await createFixture();
    const other: StreamConsumerAuth = {
      kind: "surface-ticket",
      ticketId: "ticket-other",
    };
    const firstEpoch = await qualifyAndConnect(
      fixture.spool,
      "assignment-fixed",
      ref,
      surface,
      SURFACE_EXPIRY,
    );
    const otherEpoch = await qualifyAndConnect(
      fixture.spool,
      "assignment-fixed",
      ref,
      other,
      SURFACE_EXPIRY,
    );
    const frame = await fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "hello" },
      },
    });
    const nextEpoch = await fixture.spool.beginConnection(
      "assignment-fixed",
      ref,
      surface,
    );

    await expect(
      fixture.spool.subscribe({
        request: subscribe(surface, 0),
        streamEpoch: firstEpoch,
        expiresAt: SURFACE_EXPIRY,
      }),
    ).rejects.toThrow(/fenced connection epoch/);
    await expect(
      fixture.spool.subscribe({
        request: subscribe(other, 0),
        streamEpoch: otherEpoch,
        expiresAt: SURFACE_EXPIRY,
      }),
    ).resolves.toHaveLength(1);
    await expect(
      fixture.spool.acknowledge(
        {
          v: 1,
          assignmentId: "assignment-fixed",
          consumer: surface,
          ackSeq: frame.seq,
        },
        firstEpoch,
      ),
    ).rejects.toThrow(/fenced connection epoch/);
    await fixture.spool.subscribe({
      request: subscribe(surface, 0),
      streamEpoch: nextEpoch,
      expiresAt: SURFACE_EXPIRY,
    });
    await expect(
      fixture.spool.acknowledge(
        {
          v: 1,
          assignmentId: "assignment-fixed",
          consumer: surface,
          ackSeq: frame.seq,
        },
        nextEpoch,
      ),
    ).resolves.toMatchObject({ lastSeq: frame.seq });
  });

  it("keeps qualified consumers in retention until revoke or expiry", async () => {
    const fixture = await createFixture();
    await fixture.spool.qualifyConsumer({
      assignmentId: "assignment-fixed",
      ref,
      consumer: surface,
      expiresAt: SURFACE_EXPIRY,
    });
    const frame = await fixture.spool.append({
      assignmentId: "assignment-fixed",
      ref,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "hello" },
      },
    });
    const final = await fixture.spool.finalize({
      assignmentId: "assignment-fixed",
      ref,
    });
    const terminal = await fixture.spool.markTerminal(
      "assignment-fixed",
      final.seq,
    );
    expect(terminal.prunedThrough).toBe(0);
    expect(terminal.reclaimAfter).toBeUndefined();

    const revoked = await fixture.spool.revokeConsumer({
      assignmentId: "assignment-fixed",
      consumer: surface,
    });
    expect(revoked?.prunedThrough).toBe(final.seq);
    expect(frame.seq).toBeLessThan(final.seq);
  });

  it("preserves job history until the required owner relay is qualified", async () => {
    const fixture = await createFixture();
    const surfaceEpoch = await qualifyAndConnect(
      fixture.spool,
      "assignment-job",
      jobRef,
      surface,
      SURFACE_EXPIRY,
    );
    const frame = await fixture.spool.append({
      assignmentId: "assignment-job",
      ref: jobRef,
      payload: {
        kind: "agent-yield",
        yield: { type: "text_delta", text: "job output" },
      },
    });
    await fixture.spool.subscribe({
      request: {
        v: 1,
        ref: jobRef,
        assignmentId: "assignment-job",
        consumer: surface,
        afterSeq: 0,
      },
      streamEpoch: surfaceEpoch,
      expiresAt: SURFACE_EXPIRY,
    });
    await fixture.spool.acknowledge(
      {
        v: 1,
        assignmentId: "assignment-job",
        consumer: surface,
        ackSeq: frame.seq,
      },
      surfaceEpoch,
    );
    expect(
      (await fixture.spool.snapshot("assignment-job")).prunedThrough,
    ).toBe(0);

    const relayEpoch = await qualifyAndConnect(
      fixture.spool,
      "assignment-job",
      jobRef,
      ownerRelay,
    );
    await expect(
      fixture.spool.subscribe({
        request: {
          v: 1,
          ref: jobRef,
          assignmentId: "assignment-job",
          consumer: ownerRelay,
          afterSeq: 0,
        },
        streamEpoch: relayEpoch,
      }),
    ).resolves.toEqual([frame]);
  });

  it("disarms the job fallback window when its owner relay appears", async () => {
    const fixture = await createFixture();
    await fixture.spool.open("assignment-job", jobRef);
    const final = await fixture.spool.finalize({
      assignmentId: "assignment-job",
      ref: jobRef,
    });
    expect(
      (
        await fixture.spool.markTerminal(
          "assignment-job",
          final.seq,
        )
      ).reclaimAfter,
    ).toBe("2026-07-24T00:00:00.000Z");

    await fixture.spool.qualifyConsumer({
      assignmentId: "assignment-job",
      ref: jobRef,
      consumer: ownerRelay,
    });
    const relayEpoch = await fixture.spool.beginConnection(
      "assignment-job",
      jobRef,
      ownerRelay,
    );
    expect(
      (await fixture.spool.snapshot("assignment-job")).reclaimAfter,
    ).toBeUndefined();
    await expect(
      fixture.spool.subscribe({
        request: {
          v: 1,
          ref: jobRef,
          assignmentId: "assignment-job",
          consumer: ownerRelay,
          afterSeq: 0,
        },
        streamEpoch: relayEpoch,
      }),
    ).resolves.toEqual([final]);
    expect(
      (await fixture.spool.snapshot("assignment-job")).reclaimAfter,
    ).toBeUndefined();

    expect(
      (
        await fixture.spool.acknowledge(
          {
            v: 1,
            assignmentId: "assignment-job",
            consumer: ownerRelay,
            ackSeq: final.seq,
          },
          relayEpoch,
        )
      ).reclaimAfter,
    ).toBe("2026-07-24T00:00:00.000Z");
  });

  it("stores oversized producer items as content-addressed references", async () => {
    const fixture = await createFixture();
    const writer = await AssignmentStreamWriter.open(
      fixture.spool,
      "assignment-fixed",
      ref,
    );
    const yielded = {
      type: "text_delta" as const,
      text: "x".repeat(40 * 1024),
    };
    const frame = await writer.appendYield(yielded);
    if (
      frame.payload.kind !== "agent-yield" ||
      !("ref" in frame.payload.yield)
    ) {
      throw new TypeError("Oversized stream item was not externalized");
    }
    const stored = JSON.parse(
      Buffer.from(
        await fixture.spool.readRetainedArtifact(
          "assignment-fixed",
          frame.payload.yield.ref,
        ),
      ).toString("utf8"),
    );
    expect(stored).toEqual(yielded);
    expect(
      await fixture.spool.retainedArtifactReferences("assignment-fixed"),
    ).toEqual([frame.payload.yield.ref]);
  });

  it("retains repeated identical oversized producer items across immediate and consumer-acked pruning", async () => {
    const fixture = await createFixture();
    const writer = await AssignmentStreamWriter.open(
      fixture.spool,
      "assignment-repeated-oversized",
      ref,
    );
    const yielded = {
      type: "text_delta" as const,
      text: "华".repeat(32_768),
    };
    const first = await writer.appendYield(yielded);
    const second = await writer.appendYield(yielded);
    const third = await writer.appendYield(yielded);
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(third.seq).toBe(3);
    await writer.finalize();

    const ackedWriter = await AssignmentStreamWriter.open(
      fixture.spool,
      "assignment-acked-oversized",
      ref,
    );
    const epoch = await qualifyAndConnect(
      fixture.spool,
      "assignment-acked-oversized",
      ref,
      surface,
      SURFACE_EXPIRY,
    );
    await ackedWriter.appendYield(yielded);
    await fixture.spool.subscribe({
      request: {
        v: 1,
        ref,
        assignmentId: "assignment-acked-oversized",
        afterSeq: 0,
        consumer: surface,
      },
      streamEpoch: epoch,
      expiresAt: SURFACE_EXPIRY,
    });
    await fixture.spool.acknowledge(
      {
        v: 1,
        assignmentId: "assignment-acked-oversized",
        ackSeq: 1,
        consumer: surface,
      },
      epoch,
    );
    const reappended = await ackedWriter.appendYield(yielded);
    expect(reappended.seq).toBe(2);
    const frames = await fixture.spool.subscribe({
      request: {
        v: 1,
        ref,
        assignmentId: "assignment-acked-oversized",
        afterSeq: 1,
        consumer: surface,
      },
      streamEpoch: epoch,
      expiresAt: SURFACE_EXPIRY,
    });
    expect(frames).toHaveLength(1);
  });

  it("starts the bounded job fallback window only after interactions are closed", async () => {
    const fixture = await createFixture();
    await qualifyAndConnect(
      fixture.spool,
      "assignment-job",
      jobRef,
      ownerRelay,
    );
    await fixture.spool.append({
      assignmentId: "assignment-job",
      ref: jobRef,
      payload: {
        kind: "interaction",
        event: {
          t: "requested",
          requestId: "request-fixed",
          toolName: "write",
          display: { title: "Approve", lines: ["write file"] },
          issuedAt: "2026-07-23T00:00:00.000Z",
          ttlMs: 60_000,
          expiresAt: "2026-07-23T00:01:00.000Z",
        },
      },
    });
    const final = await fixture.spool.finalize({
      assignmentId: "assignment-job",
      ref: jobRef,
    });
    expect(
      (
        await fixture.spool.markTerminal(
          "assignment-job",
          final.seq,
        )
      ).reclaimAfter,
    ).toBeUndefined();

    const closed = fixture.resources.spool(
      new AssignmentStreamSpool(
        path.join((await createTempDir("assignment-stream-spool-closed")), "spool"),
        fixture.artifacts,
        { clock: fixture.clock },
      ),
    );
    const closedEpoch = await qualifyAndConnect(
      closed,
      "assignment-job-closed",
      jobRef,
      ownerRelay,
    );
    await closed.append({
      assignmentId: "assignment-job-closed",
      ref: jobRef,
      payload: {
        kind: "interaction",
        event: {
          t: "requested",
          requestId: "request-fixed",
          toolName: "write",
          display: { title: "Approve", lines: ["write file"] },
          issuedAt: "2026-07-23T00:00:00.000Z",
          ttlMs: 60_000,
          expiresAt: "2026-07-23T00:01:00.000Z",
        },
      },
    });
    await closed.append({
      assignmentId: "assignment-job-closed",
      ref: jobRef,
      payload: {
        kind: "interaction",
        event: {
          t: "finished",
          requestId: "request-fixed",
          outcome: "expired",
        },
      },
    });
    const closedFinal = await closed.finalize({
      assignmentId: "assignment-job-closed",
      ref: jobRef,
    });
    await closed.subscribe({
      request: {
        v: 1,
        ref: jobRef,
        assignmentId: "assignment-job-closed",
        consumer: ownerRelay,
        afterSeq: 0,
      },
      streamEpoch: closedEpoch,
    });
    expect(
      (
        await closed.markTerminal(
          "assignment-job-closed",
          closedFinal.seq,
        )
      ).reclaimAfter,
    ).toBe("2026-07-24T00:00:00.000Z");
  });

  it("rejects frames that reference content absent from the source artifact store", async () => {
    const fixture = await createFixture();
    await qualifyAndConnect(
      fixture.spool,
      "assignment-fixed",
      ref,
      surface,
      SURFACE_EXPIRY,
    );
    await expect(
      fixture.spool.append({
        assignmentId: "assignment-fixed",
        ref,
        payload: {
          kind: "interaction",
          event: {
            t: "requested",
            requestId: "request-fixed",
            toolName: "write",
            display: {
              ref: {
                digest:
                  "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                bytes: 128,
              },
            },
            issuedAt: "2026-07-23T00:00:00.000Z",
            ttlMs: 60_000,
            expiresAt: "2026-07-23T00:01:00.000Z",
          },
        },
      }),
    ).rejects.toThrow(/Artifact is not present/);
  });
  },
);

function subscribe(
  consumer: StreamConsumerAuth,
  afterSeq: number,
): StreamSubscribe {
  return {
    v: 1,
    ref,
    assignmentId: "assignment-fixed",
    consumer,
    afterSeq,
  };
}

async function qualifyAndConnect(
  spool: AssignmentStreamSpool,
  assignmentId: string,
  executionRef: ExecutionRef,
  consumer: StreamConsumerAuth,
  expiresAt?: string,
): Promise<number> {
  await spool.qualifyConsumer({
    assignmentId,
    ref: executionRef,
    consumer,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  });
  return spool.beginConnection(assignmentId, executionRef, consumer);
}

async function createFixture(capacityBytes?: number, maintenancePressureWindowMs?: number) {
  const resources = trackTestSpoolResources();
  const root = await createTempDir("assignment-stream-spool");
  const artifacts = new FileArtifactStore(path.join(root, "artifacts"));
  let now = "2026-07-23T00:00:00.000Z";
  const clock = () => now;
  const spoolRoot = path.join(root, "spool");
  const spool = resources.spool(
    new AssignmentStreamSpool(spoolRoot, artifacts, {
      clock,
      ...(capacityBytes === undefined ? {} : { capacityBytes }),
      ...(maintenancePressureWindowMs === undefined ? {} : { maintenancePressureWindowMs }),
    }),
  );
  return {
    artifacts,
    clock,
    spool,
    spoolRoot,
    resources,
    get now() {
      return now;
    },
    set now(value: string) {
      now = value;
    },
  };
}

function restartedSpool(
  fixture: Awaited<ReturnType<typeof createFixture>>,
): AssignmentStreamSpool {
  return fixture.resources.spool(
    new AssignmentStreamSpool(
      fixture.spoolRoot,
      fixture.artifacts,
      { clock: fixture.clock },
    ),
  );
}

function rawSpoolLog(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  assignmentId: string,
): FileAuthorityCommitLog {
  const key = byteDigest(Buffer.from(assignmentId, "utf8")).slice(
    "sha256:".length,
  );
  const directory = path.join(
    fixture.spoolRoot,
    "assignments",
    key,
  );
  return fixture.resources.log(
    new FileAuthorityCommitLog(
      path.join(directory, "index"),
      new FileArtifactStore(path.join(directory, "frames")),
      { clock: fixture.clock },
    ),
  );
}

function recordingStorageGovernor(): {
  readonly port: StorageMaintenanceGovernorPort;
  readonly requests: StorageMaintenanceRequest[];
} {
  const requests: StorageMaintenanceRequest[] = [];
  const permit = {
    granted: {
      occupancy: {
        memoryReservationBytes: Number.MAX_SAFE_INTEGER,
        temporaryBytes: Number.MAX_SAFE_INTEGER,
        slots: 1,
      },
      quantum: {
        readBytes: Number.MAX_SAFE_INTEGER,
        writeBytes: Number.MAX_SAFE_INTEGER,
        ioOperations: Number.MAX_SAFE_INTEGER,
      },
    },
    tryBegin: () => ({
      claim: (_dimension: DeviceCapacityDimension, _amount: number) => undefined,
      complete: () => undefined,
    }),
    release: () => undefined,
  };
  return {
    requests,
    port: {
      acquire: async (request): Promise<DeviceCapacityAdmission> => {
        requests.push(request);
        return { kind: "granted", permit };
      },
      snapshot: () => ({
        queued: {}, inFlight: {}, estimatedDebt: emptyDeviceCapacityBudget(),
        capacity: {
          occupancyCapacity: permit.granted.occupancy, occupancyInUse: emptyDeviceCapacityBudget().occupancy,
          quantumAvailable: permit.granted.quantum, devicePressure: null, queued: {},
        },
      }),
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new TypeError("Expected a plain record");
  }
  return value as Record<string, unknown>;
}

async function storedArtifactFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(
      () => [],
    )) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(target);
      else if (/^[a-f0-9]{64}$/u.test(entry.name)) files.push(target);
    }
  };
  await walk(root);
  return files.sort();
}

it('recovers a same-assignment consumer batch with one verified read and durable per-consumer expiry', async () => {
  const fixture = await createFixture();
  const consumers = Array.from({ length: 32 }, (_, i) => ({ consumer: { kind: 'surface-ticket' as const, ticketId: 'batch-' + i }, expiresAt: SURFACE_EXPIRY }));
  await fixture.spool.qualifyConsumers({ assignmentId: 'assignment-fixed', ref, consumers });
  const spool = restartedSpool(fixture), read = vi.spyOn(FileAuthorityCommitLog.prototype, 'readProjection');
  try {
    const result = await spool.qualifyConsumers({ assignmentId: 'assignment-fixed', ref, consumers });
    expect(read).toHaveBeenCalledOnce(); expect(result.consumers).toHaveLength(32);
    expect(result.consumers.every(consumer => consumer.qualified && consumer.expiresAt === SURFACE_EXPIRY)).toBe(true);
    await expect(spool.qualifyConsumers({ assignmentId: 'assignment-fixed', ref: { ...ref, runId: 'different' }, consumers })).rejects.toThrow();
    await expect(spool.qualifyConsumers({ assignmentId: 'assignment-fixed', ref, consumers: [...consumers, consumers[0]!] })).rejects.toThrow(/bound/);
  } finally { read.mockRestore(); }
});


it('registers cold ticket obligations without opening history, then restores before the first read', async () => {
  const fixture = await createFixture();
  const cold = restartedSpool(fixture);
  const read = vi.spyOn(FileAuthorityCommitLog.prototype, 'readProjection');
  try {
    await cold.deferRecoveredConsumers({ assignmentId: 'assignment-fixed', ref, consumers: [{ consumer: surface, expiresAt: SURFACE_EXPIRY }] });
    expect(read).not.toHaveBeenCalled();
    // Simulates a crash after the registry accepted the ticket, before the
    // spool consumer was qualified. The first operation creates its proof.
    expect((await cold.snapshot('assignment-fixed')).consumers).toEqual([expect.objectContaining({ qualified: true, expiresAt: SURFACE_EXPIRY })]);
    expect(read).toHaveBeenCalled();
  } finally { read.mockRestore(); }
});

it('revokes deferred obligations before materialization and retains a failed binding for retry', async () => {
  const fixture = await createFixture(); await fixture.spool.open('assignment-fixed', ref);
  const cold = restartedSpool(fixture);
  await cold.deferRecoveredConsumers({ assignmentId: 'assignment-fixed', ref, consumers: [{ consumer: surface, expiresAt: SURFACE_EXPIRY }] });
  await cold.revokeConsumer({ assignmentId: 'assignment-fixed', consumer: surface });
  expect((await cold.snapshot('assignment-fixed')).consumers).toHaveLength(0);
  await cold.deferRecoveredConsumers({ assignmentId: 'assignment-fixed', ref: { ...ref, runId: 'wrong-run' }, consumers: [{ consumer: surface, expiresAt: SURFACE_EXPIRY }] });
  await expect(cold.snapshot('assignment-fixed')).rejects.toThrow();
  await expect(cold.snapshot('assignment-fixed')).rejects.toThrow();
});

it('restores a deferred consumer before retention decisions can reclaim its unread final', async () => {
  const fixture = await createFixture();
  const final = await fixture.spool.finalize({ assignmentId: 'assignment-fixed', ref });
  await fixture.spool.markTerminal('assignment-fixed', final.seq);
  const cold = restartedSpool(fixture);
  await cold.deferRecoveredConsumers({ assignmentId: 'assignment-fixed', ref, consumers: [{ consumer: surface, expiresAt: '2026-07-30T00:00:00.000Z' }] });
  fixture.now = '2026-07-25T00:00:00.000Z';
  expect(await cold.reclaimDue('assignment-fixed')).toBe(false);
  const state = await cold.snapshot('assignment-fixed');
  expect(state.consumers[0]).toMatchObject({ qualified: true, ackSeq: 0 });
  expect(state.reclaimAfter).toBeUndefined();
});
