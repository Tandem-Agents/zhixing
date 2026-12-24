import { createHash } from "node:crypto";
import { access, copyFile, mkdir, readFile, rm, stat, truncate, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { FileArtifactStore, FileAuthorityCommitLog } from "@zhixing-ai/core/authority";
import type { ArtifactRef, DeviceIdentity } from "@zhixing-ai/core/contracts";
import { canonicalize } from "@zhixing-ai/core/protocol";
import { createTempDir } from "@zhixing-ai/test-utils";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDisasterRecoveryStagingInfrastructure } from
  "./disaster-recovery-staging-infrastructure.js";

const TRANSFER_ID = "xfer-01ARZ3NDEKTSV4RRFFQ69G5FAV";
const SECOND_TRANSFER_ID = "xfer-01ARZ3NDEKTSV4RRFFQ69G5FAW";
const identity = Object.freeze({
  deviceId: "device-target",
  publicKey: "device-public-key",
  displayName: "target",
  platform: "headless",
  enrolledAt: "2026-08-24T00:00:00.000Z",
}) as DeviceIdentity;

describe("disaster-recovery staging infrastructure", () => {
  it("projects one frozen physical boundary and resumes private and promotion bytes", async () => {
    const home = await createTempDir("disaster-recovery-staging-resume");
    const shared = new FileArtifactStore(path.join(home, "distributed-runtime", "artifacts"));
    const first = createDisasterRecoveryStagingInfrastructure({ zhixingHome: home });
    onTestFinished(() => first.close());
    const target = first.openTarget({ sharedArtifacts: shared });
    const session = await target.forTransfer({
      transferId: TRANSFER_ID,
      rootPublicKey: "recovery-root",
      identity,
    });

    expect(Object.keys(first)).toEqual([
      "openTarget",
      "preserveLiveRestorePoint",
      "cleanupPostInstall",
      "cleanupCurrentDevice",
      "close",
    ]);
    expect(Object.keys(target)).toEqual(["candidateFor", "forTransfer", "close"]);
    expect(Object.keys(session)).toEqual([
      "transferId",
      "artifacts",
      "journal",
      "privateImport",
      "promotion",
      "exists",
      "cleanupTransfer",
      "close",
    ]);
    expect(Object.keys(session.privateImport)).toEqual(["progress", "append"]);
    expect(Object.keys(session.promotion)).toEqual(["progress", "append"]);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(target)).toBe(true);
    expect(Object.isFrozen(session)).toBe(true);

    const bytes = Buffer.from("disaster recovery private artifact", "utf8");
    const ref = artifactRef(bytes);
    const prefix = bytes.subarray(0, 12);
    await expect(session.privateImport.append(ref, 0, prefix)).resolves.toEqual({
      receivedBytes: prefix.byteLength,
      complete: false,
    });
    await session.journal.states();
    await first.close();

    const restarted = createDisasterRecoveryStagingInfrastructure({ zhixingHome: home });
    onTestFinished(() => restarted.close());
    const restartedTarget = restarted.openTarget({ sharedArtifacts: shared });
    const resumed = await restartedTarget.forTransfer({
      transferId: TRANSFER_ID,
      rootPublicKey: "recovery-root",
      identity,
    });
    await expect(resumed.privateImport.progress(ref)).resolves.toEqual({
      receivedBytes: prefix.byteLength,
      complete: false,
    });
    await expect(
      resumed.privateImport.append(ref, prefix.byteLength, bytes.subarray(prefix.byteLength)),
    ).resolves.toEqual({ receivedBytes: bytes.byteLength, complete: true });
    await expect(resumed.artifacts.get(ref)).resolves.toEqual(bytes);
    await expect(resumed.promotion.append(ref, 0, bytes)).resolves.toEqual({
      receivedBytes: bytes.byteLength,
      complete: true,
    });
    await expect(shared.get(ref)).resolves.toEqual(bytes);

    await expect(restartedTarget.forTransfer({
      transferId: "../escape",
      rootPublicKey: "recovery-root",
      identity,
    })).rejects.toThrow("not safe for private storage");
    await expect(resumed.privateImport.progress({
      digest: `sha256:${"0".repeat(64)}`,
      bytes: 512 * 1024 * 1024 * 1024 + 1,
    })).rejects.toThrow("configured byte limit");
    const oversizedChunk = Buffer.alloc(1024 * 1024 + 1);
    await expect(
      resumed.privateImport.append(artifactRef(oversizedChunk), 0, oversizedChunk),
    ).rejects.toThrow("configured byte limit");
  });

  it("keeps replay journals for abort/post-install and removes the whole root for device cleanup", async () => {
    const home = await createTempDir("disaster-recovery-staging-cleanup");
    const shared = new FileArtifactStore(path.join(home, "distributed-runtime", "artifacts"));
    const staging = createDisasterRecoveryStagingInfrastructure({ zhixingHome: home });
    onTestFinished(() => staging.close());
    const target = staging.openTarget({ sharedArtifacts: shared });

    const aborted = await target.forTransfer({
      transferId: TRANSFER_ID,
      rootPublicKey: "recovery-root",
      identity,
    });
    await aborted.journal.states();
    await receiveOne(aborted.privateImport);
    await aborted.cleanupTransfer();
    await expect(access(transferRoot(home, TRANSFER_ID))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(journalRoot(home, TRANSFER_ID))).resolves.toBeUndefined();

    const installed = await target.forTransfer({
      transferId: SECOND_TRANSFER_ID,
      rootPublicKey: "recovery-root",
      identity,
    });
    await installed.journal.states();
    await receiveOne(installed.privateImport);
    await staging.cleanupPostInstall(SECOND_TRANSFER_ID);
    await expect(access(transferRoot(home, SECOND_TRANSFER_ID))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(access(journalRoot(home, SECOND_TRANSFER_ID))).resolves.toBeUndefined();

    await staging.cleanupCurrentDevice();
    await expect(access(stagingRoot(home))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cold-opens empty and populated legacy WALs with the owner's durable identity", async () => {
    const home = await createTempDir("disaster-recovery-legacy");
    const log = new FileAuthorityCommitLog(path.join(home, "authority"), new FileArtifactStore(path.join(home, "artifacts")));
    const staging = createDisasterRecoveryStagingInfrastructure({ zhixingHome: home });
    onTestFinished(async () => {
      await staging.close();
      await log.stopStorageMaintenance();
    });
    await mkdir(log.rootDir);
    await writeFile(log.logPath, Buffer.alloc(0), { flag: "wx" });
    for (const transferId of [TRANSFER_ID, SECOND_TRANSFER_ID]) {
      const expectedCheckpoint = await log.checkpoint();
      const input = { transferId, authorityLog: log, expectedCheckpoint };
      await staging.preserveLiveRestorePoint(input);
      const root = path.join(home, "recovery-restore-points", transferId);
      const identity = path.join(root, "authority.log.identity");
      const original = await readFile(log.identityPath);
      expect(await readFile(identity)).toEqual(original);
      await writeFile(identity, Buffer.alloc(original.length));
      await staging.preserveLiveRestorePoint(input);
      expect(await readFile(identity)).toEqual(original);
      const copy = new FileAuthorityCommitLog(root, new FileArtifactStore(path.join(root, "artifacts")), {
        readOnly: true, owner: false,
      });
      try {
        expect(await copy.checkpoint()).toEqual(expectedCheckpoint);
        expect(await copy.readAll()).toEqual(await log.readAll());
      } finally {
        await copy.stopStorageMaintenance();
      }
      if (!expectedCheckpoint.lsn) await log.append([{ stream: "control", body: { t: "legacy" } }]);
    }
  });

  it("aborts without restore-point.json on EIO or missing artifact and succeeds on retry with same transferId", async () => {
    const home = await createTempDir("disaster-recovery-restore-retry");
    const shared = new FileArtifactStore(path.join(home, "distributed-runtime", "artifacts"));
    const liveLog = new FileAuthorityCommitLog(
      path.join(home, "distributed-runtime", "authority"),
      shared,
      { clock: () => "2026-11-26T00:00:00.000Z" },
    );
    const staging = createDisasterRecoveryStagingInfrastructure({ zhixingHome: home });
    onTestFinished(async () => {
      await staging.close();
      await liveLog.stopStorageMaintenance();
    });

    const contentRef = await shared.put(Buffer.from("live-skill-doc", "utf8"));
    await liveLog.append([{
      stream: "control",
      body: { t: "skill-create-v2", skillId: "live-skill", contentRef },
    }]);

    const restoreDir = path.join(home, "recovery-restore-points", TRANSFER_ID);
    const restoreManifest = path.join(restoreDir, "restore-point.json");
    const liveCheckpoint = await liveLog.checkpoint();
    const input = { transferId: TRANSFER_ID, authorityLog: liveLog, expectedCheckpoint: liveCheckpoint };
    const preserve = () => staging.preserveLiveRestorePoint(input);

    // The old three-method adapter loses ownership of the WAL and must never publish.
    const projection = {
      checkpoint: liveLog.checkpoint.bind(liveLog),
      originCheckpoint: liveLog.originCheckpoint.bind(liveLog),
      rebuildProjection: liveLog.rebuildProjection.bind(liveLog),
    };
    await expect(staging.preserveLiveRestorePoint({ ...input, authorityLog: projection }))
      .rejects.toThrow("file authority log");
    await expect(stat(restoreManifest)).rejects.toMatchObject({ code: "ENOENT" });

    const fault = vi.spyOn(liveLog, "readAll").mockRejectedValueOnce(
      Object.assign(new Error("EIO: disk read failed"), { code: "EIO" }),
    );
    await expect(preserve()).rejects.toThrow("EIO");
    fault.mockRestore();
    await expect(stat(restoreManifest)).rejects.toMatchObject({ code: "ENOENT" });

    await unlink(shared.pathFor(contentRef));
    await expect(preserve()).rejects.toMatchObject({ code: "artifact-missing" });
    await expect(stat(restoreManifest)).rejects.toMatchObject({ code: "ENOENT" });
    await shared.put(Buffer.from("live-skill-doc", "utf8"));

    // Equal-LSN but wrong origin must fail the first cold check before publication.
    await expect(staging.preserveLiveRestorePoint({
      ...input, expectedCheckpoint: { ...liveCheckpoint, logId: "foreign" },
    })).rejects.toThrow("recoverability verification");
    await expect(stat(restoreManifest)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(path.join(home, "recovery-restore-points", `.${TRANSFER_ID}.pending`)))
      .rejects.toMatchObject({ code: "ENOENT" });
    await preserve();
    const saved = JSON.parse(await readFile(restoreManifest, "utf8")) as {
      v: number;
      checkpoint?: unknown;
      checkpointLsn: number;
      hasAuthorityIdentity?: boolean;
      artifacts: ArtifactRef[];
    };
    expect(saved.v).toBe(1);
    expect(saved.checkpointLsn).toBe(1);
    expect(canonicalize(saved.checkpoint)).toBe(canonicalize(liveCheckpoint));
    expect(saved.hasAuthorityIdentity).toBe(false);
    expect(saved.artifacts).toHaveLength(1);

    const restoreArtStore = new FileArtifactStore(path.join(restoreDir, "artifacts"));
    const artFile = restoreArtStore.pathFor(contentRef);
    const walFile = path.join(restoreDir, "authority.log");
    const originalWal = await readFile(liveLog.logPath);
    const envelopes = path.join(restoreDir, "authority-envelopes.json");
    await writeFile(artFile, Buffer.from("CORRUPTED_BYTE", "utf8"));
    await preserve();
    expect(await readFile(artFile, "utf8")).toBe("live-skill-doc");

    await unlink(envelopes);
    await preserve();
    expect(JSON.parse(await readFile(envelopes, "utf8"))).toEqual(await liveLog.readAll());

    // A pre-fix manifest can have a matching checkpoint and valid envelopes without any WAL.
    await unlink(walFile);
    await writeFile(restoreManifest, JSON.stringify({ ...saved, hasAuthorityLog: false, hasAuthorityWal: false }));
    await preserve();
    expect(await readFile(walFile)).toEqual(originalWal);
    const valid = JSON.parse(await readFile(restoreManifest, "utf8"));
    for (const change of [{ transferId: SECOND_TRANSFER_ID }, { hasAuthorityLog: false },
      { authorityLogFile: "another" }, { artifacts: [] }]) {
      await writeFile(restoreManifest, JSON.stringify({ ...valid, ...change }));
      await preserve();
      expect(JSON.parse(await readFile(restoreManifest, "utf8"))).toMatchObject({
        transferId: TRANSFER_ID, hasAuthorityLog: true, authorityLogFile: "authority.log", artifacts: [contentRef],
      });
    }

    // Same-LSN foreign WAL mismatch (different-test-fact, lsn === 1) -> detected via full checkpoint/replay & rebuilt
    const foreignDir = path.join(home, "foreign-wal");
    const foreignArt = new FileArtifactStore(path.join(home, "foreign-art"));
    const foreignLog = new FileAuthorityCommitLog(foreignDir, foreignArt, {
      clock: () => "2026-11-26T00:00:00.000Z",
    });
    try {
      await foreignLog.append([{ stream: "control", body: { t: "different-test-fact" } }]);
      expect((await foreignLog.checkpoint()).lsn).toBe(liveCheckpoint.lsn);
      expect(canonicalize(await foreignLog.checkpoint())).not.toBe(canonicalize(liveCheckpoint));
    } finally {
      await foreignLog.stopStorageMaintenance();
    }
    await copyFile(path.join(foreignDir, "authority.log"), path.join(restoreDir, "authority.log"));
    await preserve();

    expect(await readFile(walFile)).toEqual(originalWal);

    // Truncated authority.log -> detected via cold-open & rebuilt cleanly; companion .identity loss detected & rebuilt
    await truncate(path.join(restoreDir, "authority.log"), 8);
    await preserve();

    expect(await readFile(walFile)).toEqual(originalWal);
    await writeFile(liveLog.identityPath, Buffer.from("live-identity-companion", "utf8"));
    const liveWithIdCheckpoint = await liveLog.checkpoint();
    await preserve();
    expect(
      (JSON.parse(await readFile(restoreManifest, "utf8")) as { hasAuthorityIdentity?: boolean }).hasAuthorityIdentity,
    ).toBe(true);
    await unlink(path.join(restoreDir, "authority.log.identity"));
    await preserve();
    expect((await stat(path.join(restoreDir, "authority.log.identity"))).size).toBeGreaterThan(0);

    // Intact retry works without reading live artifacts; cold recovery survives removal of both sources.
    await unlink(shared.pathFor(contentRef));
    await preserve();
    await staging.close();
    await liveLog.stopStorageMaintenance();
    await rm(path.join(home, "distributed-runtime", "authority"), { recursive: true, force: true });
    await rm(path.join(home, "distributed-runtime", "artifacts"), { recursive: true, force: true });

    const isolatedArtifacts = new FileArtifactStore(path.join(restoreDir, "artifacts"));
    const probeLog = new FileAuthorityCommitLog(
      restoreDir,
      isolatedArtifacts,
      { readOnly: true, owner: false },
    );
    try {
      expect(canonicalize(await probeLog.checkpoint())).toBe(canonicalize(liveWithIdCheckpoint));
      const replayedBodies = await probeLog.rebuildProjection<Array<{ t?: string; skillId?: string; contentRef?: ArtifactRef }>>(
        [],
        (items, record) => [...items, record.body as { t?: string; skillId?: string; contentRef?: ArtifactRef }],
      );
      expect(replayedBodies).toHaveLength(1);
      expect(replayedBodies[0]?.t).toBe("skill-create-v2");
      const recoveredBytes = await isolatedArtifacts.get(replayedBodies[0]!.contentRef!);
      expect(Buffer.from(recoveredBytes).toString("utf8")).toBe("live-skill-doc");
    } finally {
      await probeLog.stopStorageMaintenance();
    }
  });
});

async function receiveOne(receiver: {
  append(ref: ArtifactRef, offset: number, bytes: Uint8Array): Promise<unknown>;
}): Promise<void> {
  const bytes = Buffer.from("cleanup payload", "utf8");
  await receiver.append(artifactRef(bytes), 0, bytes);
}

function artifactRef(bytes: Uint8Array): ArtifactRef {
  return {
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    bytes: bytes.byteLength,
  };
}

function stagingRoot(home: string): string {
  return path.join(home, "distributed-runtime", "disaster-recovery-staging");
}

function transferRoot(home: string, transferId: string): string {
  return path.join(stagingRoot(home), "transfers", transferId);
}

function journalRoot(home: string, transferId: string): string {
  return path.join(stagingRoot(home), "journals", transferId);
}
