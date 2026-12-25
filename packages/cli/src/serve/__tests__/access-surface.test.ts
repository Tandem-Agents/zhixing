import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { PROFILES } from "../profile.js";

const read = (file: string) => readFile(new URL("../" + file, import.meta.url), "utf8");

describe("Host static construction graph", () => {
  it("connects all fourteen factories directly, before their consumers become reachable", async () => {
    const command = await read("command.ts");
    const calls = [
      "const { engineAuthority, createSessionHost } = bindSessionHost(zhixingHome);",
      "executor?.createExecutorRole({",
      "createAgentJobRuntimePort({",
      "prepareAuthorityServices({",
      "await observeLogPhase(startupRecords, \"create-conversation-services\", () => createConversationServices({",
      "const runtimeHost = createSessionHost({",
      "await createLocalConversationOwner({",
      "await createExecutorJobOwner({",
      "await observeLogPhase(startupRecords, \"start-asset-maintenance\", () => startAssetMaintenance({",
      "return observeLogPhase(startupRecords, \"prepare-mesh-runtime\", () => prepareMeshRuntime({",
      "await observeLogPhase(startupRecords, \"bind-advancement-evidence\", () => bindAdvancementEvidenceTopology({",
      "await observeLogPhase(startupRecords, \"prepare-channel\", () => prepareChannel({",
      "await observeLogPhase(startupRecords, \"create-lossless-data-plane\", () => createHostLosslessDataPlane({",
      "conversationLosslessDataPlane.assertComplete()",
      "await observeLogPhase(startupRecords, \"start-executor-jobs\", () => startExecutorJobOwner({",
      "await observeLogPhase(startupRecords, \"recover-channel-interactions\", () => recoverChannelInteractions({",
      "await observeLogPhase(startupRecords, \"prepare-delivery\", () => prepareDelivery({",
      "await observeLogPhase(startupRecords, \"activate-confirmation-bridge\", () => installConfirmationBridge({",
      "await observeLogPhase(startupRecords, \"start-conversation-recovery\", () => startConversationRecovery({",
    ];
    let previous = -1;
    for (const call of calls) {
      expect(command.split(call), call).toHaveLength(2);
      const position = command.indexOf(call);
      expect(position, call).toBeGreaterThan(previous);
      previous = position;
    }
    expect(command).toContain("const localExecutor = executor ?");
    expect(command.indexOf("await localExecutor?.owner.start("))
      .toBeGreaterThan(command.indexOf("communicationHandle.bind(routedCommunication)"));
    expect(command.indexOf("await localExecutor?.owner.start("))
      .toBeGreaterThan(command.indexOf("meshRuntime?.bindConversationCommunication("));
    expect(command).toContain("executorJobOwnerAssembly: localExecutor.jobs");
    expect(command).toContain("conversationProtocol: conversationServices.conversationProtocol");
    expect(command).toContain("channelCoordinator: losslessDataPlane.coordinator");
    expect(command).toContain("meshRuntimePreparation: preparedMeshRuntime");
    expect(command).toContain("channelChallengeAction: losslessDataPlane.onChallengeAction");
    expect(command.indexOf("beforeActivate: async (openingRunner) =>"))
      .toBeLessThan(command.indexOf("await observeLogPhase(startupRecords, \"activate-confirmation-bridge\", () => installConfirmationBridge({"));
    expect(command.indexOf("await observeLogPhase(startupRecords, \"start-conversation-recovery\", () => startConversationRecovery({"))
      .toBeLessThan(command.indexOf("startupRollback.commit()"));
  });

  it("builds local and executor sessions through one execution-bound host factory", async () => {
    const [anchor, executor, factory] = await Promise.all(
      [read("command.ts"), read("executor-role-runtime.ts"), read("session-host.ts")],
    );
    for (const role of [anchor, executor]) {
      expect(role).toMatch(/import \{[^}]*\bbindSessionHost\b[^}]*\} from "\.\/session-host\.js"/u);
      expect(role.match(/\bbindSessionHost\s*\(/gu)).toHaveLength(1);
      expect(role.match(/\bcreateSessionHost\s*\(/gu)).toHaveLength(1);
      expect(role).not.toMatch(/new\s+RuntimeHost\s*\(/u);
    }
    expect(factory.match(/new\s+RuntimeHost\s*\(/gu)).toHaveLength(1);
    expect(factory.match(/\bbindHostExecution\s*\(/gu)).toHaveLength(1);
    expect(factory).toContain("const execution = bindHostExecution(zhixingHome)");
    expect(factory).toMatch(/return new RuntimeHost\(\{\s*execution,/u);
    expect(factory).toContain("return { engineAuthority: execution.authority, createSessionHost }");
    expect(anchor).toMatch(/createExecutorRole\(\{\s*engineAuthority,/u);
    expect(anchor).toMatch(/createAgentJobRuntimePort\(\{\s*engineAuthority,/u);
    expect(executor).toContain("const { createSessionHost } = bindSessionHost(options.zhixingHome)");
    expect(executor).toContain("this.#host = createSessionHost(options)");
    const substrate = executor.indexOf("const runtime = new ExecutorRuntimeSubstrate({");
    expect(substrate).toBeGreaterThanOrEqual(0);
    for (const consumer of ["runtime.engineAuthority", "runtime.createConversationRuntime(", "runtime.createJobRuntime("]) {
      expect(executor.indexOf(consumer), consumer).toBeGreaterThan(substrate);
    }
    for (const method of ["createConversationRuntime", "createJobRuntime"]) {
      expect(anchor).toContain("runtimeHost." + method + "(");
      expect(executor).toContain("this.#host." + method + "(");
    }
  });

  it("counts the Host's peer mesh requests as this device's foreground, like RPC requests", async () => {
    const [command, factories, mesh] = await Promise.all([read("command.ts"), read("access-surfaces.ts"), read("mesh-runtime-assembly.ts")]);
    const segment = (source: string, start: string, end: string) => {
      const from = source.indexOf(start);
      expect(from, start).toBeGreaterThanOrEqual(0);
      return source.slice(from, source.indexOf(end, from));
    };
    expect(segment(command, "() => prepareMeshRuntime({", "}));"))
      .toContain("foregroundActivity: deviceCapacity.foreground,");
    expect(segment(factories, "const mesh = new MeshRuntimeAssembly({", "});"))
      .toContain("foreground: input.foregroundActivity");
    const construction = segment(mesh, "constructor(private readonly options: MeshRuntimeAssemblyOptions) {", "this.connections = options.connections;");
    expect(construction).toContain("this.services = new MeshServiceRegistry(foreground);");
    expect(construction).toContain("this.#terminalOnlyServices = new MeshServiceRegistry(foreground);");
  });

  it("uses finite readonly inputs and returns products rather than a writable service bus", async () => {
    const sources = await Promise.all(["command.ts", "access-surface.ts", "access-surfaces.ts"].map(read));
    for (const source of sources) {
      expect(source).not.toMatch(/\b(?:AssemblyContext|setupAssemblyUnits|createAssemblyUnits|OrderedAssemblyUnit)\b/u);
    }
    const factories = sources[2]!;
    expect(factories).not.toMatch(/\bctx\b/u);
    const inputs = [...factories.matchAll(/export interface \w+Input \{([\s\S]*?)\n\}/gu)];
    expect(inputs).toHaveLength(14);
    for (const [, body] of inputs) {
      for (const line of body!.split("\n").filter((line) => /^  \w/u.test(line))) {
        expect(line).toMatch(/^  readonly /u);
      }
    }
    expect(factories).toContain("return Object.freeze({");
    expect(factories).not.toMatch(/\binput\.\w+\s*(?:=(?!=)|\?\?=)/u);
  });

  it("lets the profile select adapters, never the core or recovery obligations", () => {
    expect(PROFILES.full.surfaces).toEqual([
      "mesh-control", "channel", "delivery", "confirmation-bridge",
    ]);
  });

  it("routes adopted local-* conversations on Anchor through owner-log context and commit projection rather than flat transcript storage", async () => {
    const factories = await read("access-surfaces.ts");
    expect(factories).toContain("if (isLocalConversationId(conversationId))");
    expect(factories).toContain('mode: "context"');
    expect(factories).toContain("buildStartupBootstrapPair(contextPage.text)");
    expect(factories).toContain('shardId: "owner-log"');
    expect(factories).toContain(
      "Local conversations persist turns only through the owner commit protocol",
    );
  });
});
