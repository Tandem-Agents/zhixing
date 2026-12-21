import { describe, expect, it, vi } from "vitest";
import fs, { rm, readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createBuiltinToolPort } from "@zhixing-ai/tools-builtin";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FileAuthorityCommitLog, FileArtifactStore } from "@zhixing-ai/core/authority";
import { ExtensionApplication, EXTENSION_PRODUCT_API_EXACT_SET, extensionManage } from "@zhixing-ai/core/extensions/application";
import { ProductApiDispatcher } from "@zhixing-ai/core/product-api";
import { createExtensionTools } from "../extension-tools.js";
import { createExtensionContinuation } from "../extension-continuation.js";
import { runContextStorage } from "@zhixing-ai/orchestrator/runtime";
import type { ExtensionOperation } from "@zhixing-ai/core/extensions/contracts";
import { buildExtensionMethods } from "../../../../server/src/rpc/methods/extensions.js";
import { DurableConversationAdmissionRejectedError } from "@zhixing-ai/owner-kernel/run-turn";
import { createTempDir } from "@zhixing-ai/test-utils";

describe("extension product bindings", { timeout: 20_000 }, () => {
  it("keeps local configuration results pending until a real conversation can receive them", async () => {
    let target: string | undefined;
    const admit = vi.fn(async (_request: unknown) => ({ shouldEnqueue: false }));
    const continuation = createExtensionContinuation({ manager: { admitDurableTurn: admit } as never,
      communication: { invoke: vi.fn() }, deviceId: "device", fallbackConversation: async () => target });
    const operation: ExtensionOperation = { id: "local-verify", instanceId: "legacy", revision: 1, phase: "verifying" };
    await expect(continuation.notify(operation)).rejects.toThrow("结果入口");
    expect(admit).not.toHaveBeenCalled();
    target = "existing-conversation";
    const receipt = await continuation.notify(operation);
    expect(receipt).toMatchObject({ conversationId: target, kind: "turn" });
    expect(admit.mock.calls[0]?.[0]).toMatchObject({ conversationId: target, options: { turnContext: { turnId: "extension:local-verify:1" } } });
    expect((admit.mock.calls[0] as unknown[])[0]).not.toHaveProperty("source");
  });
  it("writes archived source to a new workspace file, without overwriting or exposing credentials", async () => {
    const root = await createTempDir("extension-source");
    const code = "export const version = 1;";
    const candidate = { manifest: { id: "fixture", version: "1.0.0", digest: createHash("sha256").update(code).digest("hex"),
      type: "channel", contract: 1, protocol: 1 as const, runtime: "node24" as const, entry: "adapter.mjs", declaration: {} }, code,
      provenance: { url: "https://example.com/official", revision: "v1", kind: "authored" as const }, sources: { "adapter.mjs": code }, build: "Node 24" };
    try {
      const tools = createExtensionTools({ invoke: async () => ({ snapshot: { instances: [], candidate }, targetDeviceId: "remote" }) });
      const source = tools.find(tool => tool.name === "extension_source")!;
      await runContextStorage.run({ conversationId: "scene", lineage: "main" } as never, async () => {
        expect((await source.call({ operationId: "repair", path: "candidate.json" }, { workingDirectory: root })).isError).not.toBe(true);
        expect(JSON.parse(await readFile(join(root, "candidate.json"), "utf8"))).toEqual(candidate);
        expect((await source.call({ operationId: "repair", path: "candidate.json" }, { workingDirectory: root })).isError).toBe(true);
        expect((await source.call({ operationId: "repair", path: "../escape.json" }, { workingDirectory: root })).isError).toBe(true);

        const initial = fs.open.bind(fs);
        const partial = join(root, "partial.json");
        const open = vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
          const handle = await initial(path, flags, mode);
          if (path === partial && flags === "wx") {
            vi.spyOn(handle, "writeFile").mockImplementation(async () => {
              await handle.write("{");
              throw Error("lost after create");
            });
          }
          return handle;
        });
        syncBuiltinESMExports();
        try {
          const [port] = createBuiltinToolPort([source], { workingDirectory: root, durableReceiptDir: join(root, "receipts") });
          const args = { operationId: "repair", path: "partial.json" };
          const ctx = { runId: "run", callKey: "partial", writerEpoch: 1, dispatchPermit: "partial-permit",
            effectIdempotencyKey: "partial-key", abortSignal: new AbortController().signal };
          await expect(port!.execute(args, ctx)).rejects.toMatchObject({ writerStopped: true, effectFailedCleanly: false });
          expect(await readFile(partial, "utf8")).toBe("{");
          expect(open).toHaveBeenCalledWith(partial, "wx", 0o600);
          const created = await port!.execute({ ...args, path: "other.json" }, {
            ...ctx, callKey: "created", effectIdempotencyKey: "new-key", dispatchPermit: "new-permit",
          });
          expect(created).toMatchObject({ writeReceipt: { committed: true } });
          expect(await port!.reconcile!("created")).toMatchObject({ state: "committed", writerStopped: true });
        } finally { open.mockRestore(); syncBuiltinESMExports(); }
        const [control, connect] = createExtensionTools({ invoke: async () => { throw Error("lost after acceptance"); } });
        const input = { operationId: "op", expectedRevision: 1, candidatePath: "candidate.json" };
        expect((await connect!.call({ ...input, digest: "wrong" }, { workingDirectory: root })).isError).toBe(true);
        expect(await connect!.call({ ...input, digest: candidate.manifest.digest }, { workingDirectory: root }))
          .toMatchObject({ isError: true, executionEvidence: { writerStopped: false, effectFailedCleanly: false } });
        expect(await control!.call({ action: "cancel", operationId: "op", expectedRevision: 1 }, { workingDirectory: root }))
          .toMatchObject({ isError: true, executionEvidence: { writerStopped: false, effectFailedCleanly: false } });
      });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("keeps maintenance notifications reachable outside the affected channel and retains a fallback receipt", async () => {
    const admitted: Array<{ conversationId: string; options: { turnContext: object } }> = [];
    const manager = { admitDurableTurn: async (request: { conversationId: string; options: { turnContext: object } }) => {
      admitted.push(request); if (request.conversationId === "deleted") throw new DurableConversationAdmissionRejectedError("conversation-not-found", "gone"); return { shouldEnqueue: false };
    }, findDurableRunByIngress: vi.fn(async () => ({ state: "failed" })) };
    const continuation = createExtensionContinuation({ manager: manager as never, communication: { invoke: vi.fn() }, deviceId: "device", fallbackConversation: async () => "default" });
    const operation: ExtensionOperation = { id: "repair", instanceId: "app", revision: 1, phase: "blocked", purpose: "repair",
      source: { conversationId: "app:group:fixture", request: "修复", returnAddress: { channel: "app", target: { channelId: "app", to: "owner" } } } };
    await continuation.notify(operation);
    expect(admitted.map(item => item.conversationId)).toEqual(["app:group:fixture", "default"]);
    expect(admitted[0]!.options.turnContext).toMatchObject({ emissionTarget: { channelId: "app", to: "owner" } });
    expect(admitted[1]!.options.turnContext).not.toHaveProperty("emissionTarget");
    const missing = { ...operation, phase: "preparing" as const, source: { conversationId: "deleted", request: "修复" } };
    const receipt = await continuation.notify(missing);
    expect(receipt).toMatchObject({ conversationId: "default", kind: "turn" });
    expect(await continuation.preparationClosed({ ...missing, continuation: receipt })).toBe(true);
    expect(manager.findDurableRunByIngress).toHaveBeenCalledWith("default", "extension:repair:1", "interactive");
  });
  it("hands an automatic repair confirmation to a reachable surface when the APP is dead", async () => {
    const admitted: Array<{ conversationId: string; options: { turnContext: Record<string, unknown> } }> = [];
    const manager = { admitDurableTurn: async (request: { conversationId: string; options: { turnContext: Record<string, unknown> } }) => {
      admitted.push(request); return { shouldEnqueue: false };
    }, findDurableRunByIngress: vi.fn(async () => ({ state: "failed" })) };
    const continuation = createExtensionContinuation({ manager: manager as never, communication: { invoke: vi.fn() }, deviceId: "device",
      fallbackConversation: async () => "default", isReturnAddressReachable: async () => false });
    const operation: ExtensionOperation = { id: "repair-dead", instanceId: "app", revision: 1, phase: "preparing", purpose: "repair",
      source: { conversationId: "app:group:fixture", request: "恢复 APP", returnAddress: { channel: "app", target: { channelId: "app", to: "owner" }, triggeredBy: "owner" } } };
    const receipt = await continuation.notify(operation);
    expect(receipt).toMatchObject({ conversationId: "default", kind: "turn" });
    expect(admitted).toHaveLength(1);
    expect(admitted[0]!.conversationId).toBe("default");
    expect(admitted[0]!.options.turnContext).toMatchObject({
      turnOrigin: {
        channel: "system",
        messageIdentity: {
          id: "extension:repair-dead:1",
          source: { kind: "system", subsystem: "extension-continuation" },
        },
      },
    });
    expect(admitted[0]!.options.turnContext).not.toHaveProperty("emissionTarget");
    expect((admitted[0]!.options.turnContext as { turnOrigin?: { target?: unknown } }).turnOrigin?.target).toBeUndefined();
  });
  it("admits the tool-generated operation identity through the real Authority application", async () => {
    const root = await createTempDir("extension-tool");
    try {
      const application = new ExtensionApplication({ log: () => new FileAuthorityCommitLog(join(root, "authority"), new FileArtifactStore(join(root, "facts"))), assertOwner() {} });
      await application.prepare("other", "other-app", { conversationId: "other-scene", request: "other-private-request" });
      const api = new ProductApiDispatcher(EXTENSION_PRODUCT_API_EXACT_SET, [application.contribution({
        changed: async () => {}, refresh: async id => (await application.get(id))!, applyConfiguration: async () => application.list(),
        manage: async request => {
          if (request.action === "prepare") await application.prepare(request.id, request.instanceId, request.source);
          else if (request.action !== "status") throw new Error("unexpected command");
          return application.list();
        },
      })]);
      const [tool] = createExtensionTools({ invoke: async request => ({ snapshot: (await api.command(extensionManage, request)).result, targetDeviceId: "local" }) });
      await runContextStorage.run({ conversationId: "scene", lineage: "main" } as never, async () => {
        const result = await tool!.call({ action: "prepare", instanceId: "my-app" }, { workingDirectory: root, turnId: "turn", toolCallId: "call", userIntent: "接入 APP",
          turnOrigin: { channel: "original", triggeredBy: "owner", target: { channelId: "original", to: "owner", threadId: undefined } } });
        expect(result.isError).not.toBe(true);
        const operations = JSON.parse(result.content).snapshot.operations;
        expect(operations).toHaveLength(2);
        expect(operations.find((operation: ExtensionOperation) => operation.instanceId === "my-app")).toMatchObject({ phase: "preparing" });
        for (const operation of operations) expect(operation).not.toHaveProperty("source");
        const status = await tool!.call({ action: "status" }, { workingDirectory: root });
        expect(status.isError).not.toBe(true);
        expect(status.content).not.toMatch(/other-private-request|接入 APP|other-scene/);
        expect((await application.list()).operations!.find(operation => operation.instanceId === "my-app")!.source).toEqual({
          conversationId: "scene", request: "接入 APP", returnAddress: { channel: "original", triggeredBy: "owner", target: { channelId: "original", to: "owner" } },
        });
      });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("uses trusted operation identity and original request in main, work and nested lineages", async () => {
    const invoke = vi.fn(async () => ({ snapshot: { instances: [] }, targetDeviceId: "target" }));
    const [tool, connect] = createExtensionTools({ invoke });
    expect(connect!.requiresExplicitConfirmation).toBe(true);
    for (const lineage of ["main", "work", "main/subtask"]) {
      await runContextStorage.run({ conversationId: "scene", lineage } as never, async () => {
        const result = await tool!.call({ action: "prepare", instanceId: "my-app" }, { workingDirectory: process.cwd(), turnId: "turn", toolCallId: "call",
          userIntent: "用户原始请求", turnOrigin: { channel: "rpc" } });
        expect(result.isError).not.toBe(true);
      });
    }
    expect(invoke).toHaveBeenCalledTimes(3);
    const requests = invoke.mock.calls.map(call => (call as unknown[])[0] as { id: string; source: { request: string; conversationId: string } });
    expect(new Set(requests.map(request => request.id)).size).toBe(3);
    expect(requests.every(request => request.source.request === "用户原始请求" && request.source.conversationId === "scene")).toBe(true);
  });

  it("rejects self-reported source, missing context and unconfirmed inline candidates", async () => {
    const invoke = vi.fn(); const tools = createExtensionTools({ invoke });
    expect((await tools[0]!.call({ action: "prepare", instanceId: "app", source: "forged" }, { workingDirectory: "." })).isError).toBe(true);
    expect((await tools[0]!.call({ action: "prepare", instanceId: "app" }, { workingDirectory: "." })).isError).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("retains original delivery origin, stable admission id and durable preparation receipt", async () => {
    const admit = vi.fn(async (_request: unknown) => ({ shouldEnqueue: true, onDeferred: deferred }));
    const deferred = vi.fn();
    const manager = { admitDurableTurn: admit, findDurableRunByIngress: vi.fn(async () => ({ state: "succeeded" })) };
    const continuation = createExtensionContinuation({ manager: manager as never, communication: { invoke: vi.fn() }, deviceId: "target" });
    const operation: ExtensionOperation = { id: "op", instanceId: "app", revision: 1, phase: "preparing", source: { conversationId: "workscene-fixture", request: "接入 APP",
      returnAddress: { channel: "original-app", target: { channelId: "original-app", to: "user" }, triggeredBy: "user" } } };
    const receipt = await continuation.notify(operation);
    expect(deferred).toHaveBeenCalledOnce();
    expect(admit.mock.calls[0]?.[0]).toMatchObject({ conversationId: "workscene-fixture", options: { turnContext: { turnId: "extension:op:1",
      emissionTarget: { channelId: "original-app", to: "user" } } } });
    expect(await continuation.preparationClosed({ ...operation, continuation: receipt })).toBe(true);
  });

  it("keeps account verification instructions off remote RPC and out of model management tools", async () => {
    const method = buildExtensionMethods().find(method => method.name === "extensions.local-setup")!;
    await expect(method.handler({}, { connection: { loopback: false }, server: {} } as never)).rejects.toThrow("目标设备");
    const tools = createExtensionTools({ invoke: vi.fn() });
    expect(tools.map(tool => tool.name)).toEqual(["extension", "extension_connect", "extension_source", "extension_validate"]);
    const validate = tools.find(tool => tool.name === "extension_validate")!;
    const root = await createTempDir("extension-validate");
    try {
      const code = 'import { createHash } from "node:crypto";\nexport const version = createHash("sha256").update("app").digest("hex");\n';
      const candidate = {
        manifest: {
          id: "app",
          version: "1.0.0",
          digest: createHash("sha256").update(code).digest("hex"),
          type: "channel" as const,
          contract: 1,
          protocol: 1 as const,
          runtime: "node24" as const,
          entry: "adapter.mjs",
          declaration: {
            label: "App",
            identityFields: ["accountId"],
            requiredFields: [{ id: "accountId", label: "Account", hint: "Account ID", example: "acc-1", sensitive: false }],
            capabilities: { chatTypes: ["dm" as const], media: false, edit: false, streaming: false },
          },
        },
        code,
        provenance: { url: "https://example.com/official", revision: "v1", kind: "authored" as const },
        sources: { "adapter.mjs": code },
        build: "Node 24",
      };
      await writeFile(join(root, "valid.json"), JSON.stringify(candidate), "utf8");
      const badCode = "const =";
      await writeFile(
        join(root, "bad.json"),
        JSON.stringify({
          ...candidate,
          manifest: { ...candidate.manifest, digest: createHash("sha256").update(badCode).digest("hex") },
          code: badCode,
          sources: { "adapter.mjs": badCode },
        }),
        "utf8",
      );
      await runContextStorage.run({ conversationId: "scene", lineage: "main", hasAuthorizedWorkspace: true } as never, async () => {
        const valid = await validate.call({ candidatePath: "valid.json" }, { workingDirectory: root });
        expect(valid.isError).not.toBe(true);
        expect(JSON.parse(valid.content)).toMatchObject({ valid: true, executed: false });
        const invalid = await validate.call({ candidatePath: "bad.json" }, { workingDirectory: root });
        expect(invalid.isError).toBe(true);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
