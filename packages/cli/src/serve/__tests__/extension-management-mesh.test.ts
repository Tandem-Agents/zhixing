import { describe, expect, it } from "vitest";
import { createTempDir } from "@zhixing-ai/test-utils";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { FileArtifactStore, FileAuthorityCommitLog } from "@zhixing-ai/core/authority";
import { createExtensionArtifactReceiver } from "../extension-artifact-receiver-infrastructure.js";
import { ExtensionApplication, extensionPublicSnapshot } from "@zhixing-ai/core/extensions/application";
import { ExtensionArtifacts } from "@zhixing-ai/core/extensions/artifacts";
import { ExtensionCandidates } from "@zhixing-ai/core/extensions/candidate";
import { ExtensionOnboarding } from "@zhixing-ai/core/extensions/onboarding";
import type { ExtensionCandidate } from "@zhixing-ai/core/extensions/contracts";
import type { MeshServiceDefinition, MeshServiceRegistry } from "@zhixing-ai/mesh/service-registry";
import type { MeshServiceClient } from "@zhixing-ai/mesh";
import { createMeshExtensionManagement, registerExtensionManagementMesh } from "../extension-management-mesh.js";

async function fixture() {
  const root = await createTempDir("extension-mesh");
  const artifacts = new FileArtifactStore(join(root, "artifacts"));
  const application = new ExtensionApplication({ log: () => new FileAuthorityCommitLog(join(root, "authority"), artifacts), assertOwner() {} });
  const archive = new ExtensionCandidates(join(root, "candidates"));
  const manager = new ExtensionOnboarding(application, new ExtensionArtifacts(join(root, "code")), archive, {
    validate() {}, configuration: async () => undefined, discard: async () => {}, changed: async () => {}, notify: async () => {}, isActive: () => true,
  });
  let service!: MeshServiceDefinition;
  let loseReply = false;
  const registry = { register: (_id: string, value: MeshServiceDefinition) => { service = value; return () => {}; } } as MeshServiceRegistry;
  const register = () => registerExtensionManagementMesh({ registry, artifacts,
    receiver: createExtensionArtifactReceiver({ artifacts, home: root }),
    authorizePeer: id => id === "executor", management: {
      snapshot: async () => ({ snapshot: extensionPublicSnapshot(await application.list()), targetDeviceId: "anchor" }),
      invoke: async request => {
        const snapshot = extensionPublicSnapshot(await manager.manage(request));
        if (loseReply) throw Error("lost result");
        return { snapshot, targetDeviceId: "anchor" };
      },
    },
  });
  register();
  let calls = 0; let failAfter = Infinity; let largest = 0; const offsets: number[] = [];
  const client = { request: async (_id: string, payload: Uint8Array) => {
    largest = Math.max(largest, payload.byteLength);
    if (payload.byteLength > 1024 * 1024) throw new Error("Mesh payload limit");
    if (++calls === failAfter) throw new Error("connection lost");
    const wire = JSON.parse(Buffer.from(payload).toString());
    if (wire.step === "append") offsets.push(wire.offset);
    return service.handler(payload, { peer: { deviceId: "executor" } } as never, new AbortController().signal);
  } } as unknown as MeshServiceClient;
  const remote = createMeshExtensionManagement(() => client);
  const code = `/*${"x".repeat(2 * 1024 * 1024)}*/ export const fixture = true;`;
  const candidate: ExtensionCandidate = { code, manifest: { id: "fixture", version: "1.0.0", digest: createHash("sha256").update(code).digest("hex"),
    runtime: "node24", entry: "adapter.mjs", protocol: 1, type: "fixture", contract: 1, declaration: {} },
    provenance: { url: "https://example.com/official", kind: "authored", revision: "v1" }, sources: { "adapter.mjs": code }, build: "Node 24" };
  await remote.invoke({ action: "prepare", id: "op", instanceId: "app", source: { conversationId: "scene", request: "接入" } });
  return { remote, application, archive, candidate, offsets, register, service: () => service,
    failManagementReply: () => { loseReply = true; },
    failIn: (n: number) => { failAfter = calls + n; }, largest: () => largest };
}

// Multi-MiB durable prefix fsync is real I/O, not an in-memory transport mock.
describe("extension candidate mesh transport", { timeout: 20_000 }, () => {
  it("checks the original operation without driving management and never connects after transfer cancellation", async () => {
    const f = await fixture();
    const before = await f.application.operation("op");
    expect((await f.remote.snapshot!()).snapshot.operations).toMatchObject([{ id: "op", phase: "preparing" }]);
    expect(await f.application.operation("op")).toEqual(before);
    const signal = new AbortController();
    await expect(f.remote.invoke({ action: "connect", id: "op", expectedRevision: 1, candidate: f.candidate }, {
      abortSignal: signal.signal, atStart: async begin => { signal.abort(); return begin(); },
    })).rejects.toMatchObject({ effectNotStarted: true, writerStopped: true });
    expect(f.offsets.length).toBeGreaterThan(0);
    expect(await f.application.operation("op")).toEqual(before);
  });

  it("does not encode an exception after management entry as a pre-dispatch rejection", async () => {
    const f = await fixture();
    f.failManagementReply();
    await expect(f.remote.invoke({ action: "cancel", id: "op", expectedRevision: 1 }))
      .rejects.toThrow("操作结果尚未确认");
    expect((await f.application.operation("op"))?.phase).toBe("cancelled");
  });

  it("exports a pinned multi-MiB repair source through bounded response chunks", async () => {
    const f = await fixture();
    await f.archive.save(f.candidate);
    await f.application.cancel("op", 1);
    await f.application.adopt("installed", { manifest: f.candidate.manifest, configurationRevision: "configuration", projectionRevision: "local" });
    await f.remote.invoke({ action: "repair", id: "repair", instanceId: "installed", source: { conversationId: "scene", request: "修复" } });
    const exported = await f.remote.invoke({ action: "candidate", id: "repair" });
    expect(exported.snapshot.candidate).toEqual(f.candidate);
    expect(exported.targetDeviceId).toBe("anchor");
  });
  it("resumes a multi-MiB candidate after interrupted transfer without exceeding the Mesh envelope", async () => {
    const f = await fixture();
    const request = { action: "connect" as const, id: "op", expectedRevision: 1, candidate: f.candidate };
    f.failIn(4);
    await expect(f.remote.invoke(request)).rejects.toThrow("connection lost");
    expect((await f.application.operation("op"))?.phase).toBe("preparing");
    expect(f.offsets).toEqual([0, 256 * 1024]);
    f.register();
    const result = await f.remote.invoke(request);
    expect(f.offsets[2]).toBe(512 * 1024);
    expect(f.largest()).toBeLessThan(1024 * 1024);
    expect(result).toMatchObject({ targetDeviceId: "anchor", snapshot: { operations: [{ id: "op", phase: "configuration" }] } });
    expect((await f.archive.read(f.candidate.manifest.digest)).code).toBe(f.candidate.code);
    expect(f.service().authorize?.({ peer: { deviceId: "unknown" } } as never)).toBe(false);
  });

  it("cannot finish an interrupted candidate after durable cancellation", async () => {
    const f = await fixture();
    const request = { action: "connect" as const, id: "op", expectedRevision: 1, candidate: f.candidate };
    f.failIn(3);
    await expect(f.remote.invoke(request)).rejects.toThrow();
    await f.remote.invoke({ action: "cancel", id: "op", expectedRevision: 1 });
    f.register();
    await expect(f.remote.invoke(request)).rejects.toThrow("未接纳");
    expect((await f.application.list()).instances).toEqual([]);
    expect((await f.application.operation("op"))?.phase).toBe("cancelled");
  });
});
