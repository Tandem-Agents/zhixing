import type { DeviceRole, SecretStorePort } from "@zhixing-ai/core/contracts";
import { observeLogPhase, type LogRecordPort } from "@zhixing-ai/core/logging";
import { AUTHORITY_LOG_SOURCE } from "@zhixing-ai/core/authority";
import type { CredentialStoreCoordinator } from "@zhixing-ai/providers";
import { CONFIGURATION_LOG_SOURCE, runtimeConfigurationObservation } from "@zhixing-ai/providers/configuration";
import { isLocalOnlyTopology } from "@zhixing-ai/mesh/bootstrap";
import type { ServeOptions } from "./command.js";
import type { StartupCheckResult } from "../startup.js";
import {
  acquireExecutorLocalWorkspaceOwner,
  defineLocalWorkspaceAssemblyIdentity,
} from "../runtime/local-workspace-bootstrap.js";
import {
  createDeviceCapacityRuntime,
  type DeviceCapacityRuntime,
} from "./device-capacity-runtime.js";
import {
  prepareMeshRuntimeBootstrap,
  type ExecutorRemovalRetrievalBootstrap,
  type MeshRuntimeBootstrap,
} from "./mesh-runtime-bootstrap.js";
import type { runRecoveryRootEstablishmentTopology } from "./recovery-root-establishment-runtime.js";
import type { runExecutorRemovalRetrieval } from "./device-removal-retrieval.js";
import { createRecoveryRootPairedCheckpointCommandReceiverInfrastructure } from "./paired-checkpoint-incoming-infrastructure.js";
import {
  createPlannedAnchorTransferStagingInfrastructure,
} from "./planned-anchor-transfer-staging-infrastructure.js";
import type { PlannedAnchorTransferStagingArea } from "./planned-anchor-transfer.js";
import {
  createDisasterRecoveryStagingInfrastructure,
} from "./disaster-recovery-staging-infrastructure.js";
import type { DisasterRecoveryStagingArea } from "./disaster-recovery-staging.js";
import {
  planServeTopology,
  type AnchorServeBootstrapContext,
  type ExecutorRoleModule,
  type ExecutorServeBootstrapContext,
  type ServeBootstrapContext,
  type ServeRoleConfiguration,
  type ServeTopologyPlan,
} from "./role-topology.js";
import type { HostProcessMode } from "./self-exec.js";
import { DeviceRestrictedError, deviceRestrictionHostStartTime, publishDeviceRestriction, watchRestrictedHostStop, type DeviceRestriction } from "./device-restriction.js";
import { resolveProcessStartTime } from "@zhixing-ai/server/client";
import {
  projectRuntimeConfiguration,
  type RuntimeConfigurationProjections,
} from "../runtime/runtime-configuration-projections.js";
import {
  createHostKernelToolImplementation,
  type HostKernelToolImplementationFactory,
} from "../runtime/kernel-tool-implementation.js";

type ReadyStartup = Extract<StartupCheckResult, { readonly kind: "ready" }>;
type TrustedHomeBootstrap = Extract<MeshRuntimeBootstrap, { readonly mode: "trusted-home" }>;
type LocalWorkspaceOwner = Awaited<
  ReturnType<typeof acquireExecutorLocalWorkspaceOwner>
>;

interface AnchorRoleModule<Options> {
  readonly runServeCommand: (
    options: Options,
    bootstrap: AnchorServeBootstrapContext,
    executor: ExecutorRoleModule | undefined,
    plan: ServeTopologyPlan,
  ) => Promise<void>;
}

interface ExecutorRoleRuntimeModule<Options> {
  readonly runExecutorRole: (
    options: Options,
    bootstrap: ExecutorServeBootstrapContext,
    executor?: ExecutorRoleModule,
  ) => Promise<void>;
}

export interface PersistentApplicationHostInput<Options> {
  readonly zhixingHome: string;
  readonly processMode: HostProcessMode;
  readonly options: Options;
  readonly startup: ReadyStartup;
  readonly secretStore: SecretStorePort & CredentialStoreCoordinator;
  readonly onRecoveryRootRequired: () => void;
  readonly deviceCapacity?: DeviceCapacityRuntime;
  readonly logRecords?: LogRecordPort;
  readonly bindLogs?: import("@zhixing-ai/core/logging").BindLogSource;
}

export interface PersistentApplicationHostDependencies<Options> {
  readonly createToolImplementation: HostKernelToolImplementationFactory;
  readonly createDeviceCapacity: (temporaryRoot: string) => DeviceCapacityRuntime;
  readonly prepareMesh: typeof prepareMeshRuntimeBootstrap;
  readonly createPlannedAnchorTransferStaging:
    typeof createPlannedAnchorTransferStagingInfrastructure;
  readonly createDisasterRecoveryStaging:
    typeof createDisasterRecoveryStagingInfrastructure;
  readonly createRecoveryRootPairedCheckpointReceiver:
    typeof createRecoveryRootPairedCheckpointCommandReceiverInfrastructure;
  readonly runRecoveryRoot: typeof runRecoveryRootEstablishmentTopology;
  readonly runRemovalRetrieval: typeof runExecutorRemovalRetrieval;
  /** 设备受限状态的呈现标记：拉起方据此如实显示，不等成泛化的启动超时；不注入时不写。 */
  readonly publishDeviceRestriction?: (zhixingHome: string, restriction: DeviceRestriction | undefined) => Promise<void>;
  /** 受限长等待的停止信号（zz stop 的协作请求与进程信号）；不注入时只响应进程信号。 */
  readonly watchRestrictedStop?: (zhixingHome: string) => { readonly signal: AbortSignal; dispose(): void | Promise<void> };
  readonly acquireLocalWorkspaceOwner: typeof acquireExecutorLocalWorkspaceOwner;
  readonly defineLocalWorkspaceIdentity: typeof defineLocalWorkspaceAssemblyIdentity;
  readonly importAnchorRole: () => Promise<AnchorRoleModule<Options>>;
  readonly importExecutorRole: () => Promise<ExecutorRoleRuntimeModule<Options>>;
  readonly importExecutorModule: () => Promise<ExecutorRoleModule>;
}

interface OwnedResource {
  released: boolean;
  readonly release: () => Promise<void>;
}

/**
 * Owns the outer lifecycle shared by every persistent role topology.
 * Role roots remain opaque components until later A1 work packages.
 */
export class PersistentApplicationHost<Options> {
  readonly descriptor: Readonly<{
    readonly zhixingHome: string;
    readonly processMode: HostProcessMode;
  }>;
  readonly #input: Readonly<PersistentApplicationHostInput<Options>>;
  readonly #dependencies: PersistentApplicationHostDependencies<Options>;
  readonly #configuration: RuntimeConfigurationProjections;
  #mesh: (OwnedResource & { readonly value: MeshRuntimeBootstrap | ExecutorRemovalRetrievalBootstrap }) | undefined;
  #plannedAnchorTransferStaging:
    | (OwnedResource & { readonly value: PlannedAnchorTransferStagingArea })
    | undefined;
  #disasterRecoveryStaging:
    | (OwnedResource & { readonly value: DisasterRecoveryStagingArea })
    | undefined;
  #ownedCapacity: DeviceCapacityRuntime | undefined;
  #localWorkspaceOwner:
    | (OwnedResource & { readonly value: Exclude<LocalWorkspaceOwner, undefined> })
    | undefined;
  #running = false;

  constructor(
    input: PersistentApplicationHostInput<Options>,
    dependencies: PersistentApplicationHostDependencies<Options>,
  ) {
    this.descriptor = Object.freeze({
      zhixingHome: input.zhixingHome,
      processMode: input.processMode,
    });
    this.#input = Object.freeze({ ...input });
    this.#dependencies = dependencies;
    this.#configuration = projectRuntimeConfiguration(
      input.startup.runtimeConfiguration,
    );
  }

  async run(): Promise<void> {
    if (this.#running) throw new Error("Persistent ApplicationHost can only run once");
    this.#running = true;
    this.#input.logRecords?.record({ event: "hostStarted" });

    let failed = false;
    let failure: unknown;
    try {
      await this.#runPersistentTopology();
    } catch (error) {
      failed = true;
      failure = error;
    }

    const cleanupFailures = await this.#releaseOuterResources();
    this.#input.logRecords?.record({ event: "hostStopped", result: failed || cleanupFailures.length ? "failure" : "success", data: { cleanupFailures: cleanupFailures.length } });
    if (failed) {
      if (cleanupFailures.length > 0) {
        throw new AggregateError(
          [failure, ...cleanupFailures],
          "Persistent ApplicationHost failed and outer cleanup also failed",
        );
      }
      throw failure;
    }
    if (cleanupFailures.length === 1) throw cleanupFailures[0];
    if (cleanupFailures.length > 1) {
      throw new AggregateError(
        cleanupFailures,
        "Persistent ApplicationHost outer cleanup failed",
      );
    }
  }

  async #runPersistentTopology(): Promise<void> {
    const deviceCapacity = this.#input.deviceCapacity ?? this.#dependencies.createDeviceCapacity(
      `${this.#input.zhixingHome}/distributed-runtime/capacity`,
    );
    if (!this.#input.deviceCapacity) this.#ownedCapacity = deviceCapacity;
    const plannedAnchorTransferStaging =
      this.#dependencies.createPlannedAnchorTransferStaging({
        zhixingHome: this.#input.zhixingHome,
        storageMaintenance: deviceCapacity.storage,
        records: this.#input.bindLogs?.(AUTHORITY_LOG_SOURCE, { scope: "storage" }),
      });
    this.#plannedAnchorTransferStaging = own(
      plannedAnchorTransferStaging,
      () => plannedAnchorTransferStaging.close(),
    );
    const disasterRecoveryStaging = this.#dependencies.createDisasterRecoveryStaging({
      zhixingHome: this.#input.zhixingHome,
      storageMaintenance: deviceCapacity.storage,
      records: this.#input.bindLogs?.(AUTHORITY_LOG_SOURCE, { scope: "storage" }),
    });
    this.#disasterRecoveryStaging = own(
      disasterRecoveryStaging,
      () => disasterRecoveryStaging.close(),
    );
    const publishRestriction = (restriction: DeviceRestriction | undefined) =>
      this.#dependencies.publishDeviceRestriction?.(this.#input.zhixingHome, restriction) ?? Promise.resolve();
    let prepared: MeshRuntimeBootstrap | ExecutorRemovalRetrievalBootstrap;
    try {
      prepared = await this.#prepareMesh(
        deviceCapacity,
        plannedAnchorTransferStaging,
        disasterRecoveryStaging,
      );
      if (prepared.mode === "removal-retrieval") {
        // 撤销阶段的本机移除只运行专用取回，不装配普通业务；完成后重新准备，落到既有退休路径。
        // 取回可能等很久（网络不可达时一直退避）：先发布受限状态，前台据此如实显示，不等成启动超时
        await publishRestriction({ kind: "removal-retrieving" });
        const stop = this.#watchRestrictedStop();
        let retrieval: Awaited<ReturnType<typeof runExecutorRemovalRetrieval>> | undefined;
        try {
          retrieval = await this.#dependencies.runRemovalRetrieval({
            mesh: prepared,
            secretStore: this.#input.secretStore,
            zhixingHome: this.#input.zhixingHome,
            storageGovernor: deviceCapacity.storage,
            signal: stop.signal,
          });
        } catch (error) {
          if (!stop.signal.aborted) throw error;
        } finally {
          await stop.dispose();
        }
        // 取回中被 zz stop 或进程信号停止：清掉提示，按正常停止收尾；取回进度已耐久，下次启动接着做
        if (stop.signal.aborted) {
          await publishRestriction(undefined).catch(() => undefined);
          return;
        }
        // 取回没有让本机终结：领域结论与按失联移出如实交给呈现，下次启动重新判断；不装配普通业务
        if (retrieval?.kind === "domain-state") {
          throw new DeviceRestrictedError({ kind: "removal-domain-state", state: retrieval.state },
            `The current duty device reports this removal as ${retrieval.state}`);
        }
        if (retrieval?.kind === "lost") {
          throw new DeviceRestrictedError({ kind: "removed-lost", cleanup: retrieval.cleanup },
            "The duty device removed this device as lost; local data was not cleaned by it");
        }
        await this.#releaseCurrentMesh();
        prepared = await this.#prepareMesh(
          deviceCapacity,
          plannedAnchorTransferStaging,
          disasterRecoveryStaging,
        );
      }
    } catch (error) {
      // 受限是设备领域的结果，不是普通启动失败：发布给前台呈现后按原失败路径结束
      if (error instanceof DeviceRestrictedError) await publishRestriction(error.restriction).catch(() => undefined);
      throw error;
    }
    if (prepared.mode === "removal-retrieval") {
      throw new Error("Device removal retrieval did not reach its local terminal");
    }
    // 本机不再受限：清掉此前的受限提示（只是呈现标记，清不掉不影响普通装配）
    await publishRestriction(undefined).catch(() => undefined);
    let mesh: MeshRuntimeBootstrap = prepared;

    if (requiresRecoveryRootEstablishment(mesh)) {
      this.#input.onRecoveryRootRequired();
      // 等已配对设备协助建根可能很久，期间还没有进程锁：先发布受限状态，前台据此如实显示、
      // 拉起方不再起第二个宿主、zz stop 能按标记里的进程身份找到它
      await publishRestriction({ kind: "recovery-root-pending" });
      const pairedCheckpointReceiver =
        this.#dependencies.createRecoveryRootPairedCheckpointReceiver({
          zhixingHome: this.#input.zhixingHome,
          trust: mesh.trust,
          deviceId: mesh.deviceKey.deviceId,
          bootstrapStore: mesh.bootstrapStore,
          storageMaintenance: deviceCapacity.storage,
        });
      const stop = this.#watchRestrictedStop();
      try {
        await this.#dependencies.runRecoveryRoot({
          mesh,
          secretStore: this.#input.secretStore,
          pairedCheckpointReceiver,
          signal: stop.signal,
        });
      } catch (error) {
        if (!stop.signal.aborted) throw error;
      } finally {
        await stop.dispose();
        // 离开等待（建根完成、被停止或失败）即清掉提示；清不掉不影响后续，存活核验会判它已失效
        await publishRestriction(undefined).catch(() => undefined);
      }
      // 等待中被停止：按正常停止收尾（外层释放资源），不当作启动失败
      if (stop.signal.aborted) return;
      await this.#releaseCurrentMesh();
      const reprepared = await this.#prepareMesh(
        deviceCapacity,
        plannedAnchorTransferStaging,
        disasterRecoveryStaging,
      );
      if (reprepared.mode === "removal-retrieval") {
        throw new Error("恢复根激活后未形成可运行的耐久信任状态");
      }
      mesh = reprepared;
      if (!hasEstablishedRecoveryRoot(mesh)) {
        throw new Error("恢复根激活后未形成可运行的耐久信任状态");
      }
    }

    const roles = Object.freeze([...mesh.roles]) as readonly DeviceRole[];
    const configuration = Object.freeze({ roles }) satisfies ServeRoleConfiguration;
    const plan = planServeTopology(configuration);
    const lease = await observeLogPhase(this.#input.logRecords, "workspace-owner-admission", () => this.#dependencies.acquireLocalWorkspaceOwner(
      this.#input.zhixingHome,
      roles,
    ), { waitFor: "local-workspace-owner" });
    if (lease) this.#ownLocalWorkspaceLease(lease);
    const localWorkspaceIdentity = this.#dependencies.defineLocalWorkspaceIdentity(
      roles,
      lease,
    );
    const bootstrap = Object.freeze({
      zhixingHome: this.#input.zhixingHome,
      mesh,
      bindLogs: this.#input.bindLogs ? ((source, access, refs = [], admission) => this.#input.bindLogs!(source, access, [{ kind: "device", id: mesh.deviceKey.deviceId }, ...refs], admission)) as import("@zhixing-ai/core/logging").BindLogSource : undefined,
      deviceCapacity,
      secretStore: this.#input.secretStore,
      modelConfiguration: this.#configuration.model,
      kernelEnvironmentConfiguration: this.#configuration.kernelEnvironment,
      advancementConfiguration: this.#configuration.advancement,
      mcpConfiguration: this.#configuration.mcp,
      authorityConfiguration: this.#configuration.authority,
      credentialGeneration: this.#input.startup.credentialGeneration,
      localWorkspaceIdentity,
      createToolImplementation: this.#dependencies.createToolImplementation,
    }) satisfies ServeBootstrapContext;

    bootstrap.bindLogs?.(CONFIGURATION_LOG_SOURCE, { scope: "storage" }).record(() => { const context = runtimeConfigurationObservation(this.#input.startup.runtimeConfiguration); return { event: "effective", result: "success", refs: [{ kind: "configuration", id: context.selectionDigest }], data: { mode: this.#input.processMode, roles, ...context } }; });
    await this.#runRoleComponents(plan, bootstrap);
  }

  async #runRoleComponents(
    plan: ServeTopologyPlan,
    bootstrap: ServeBootstrapContext,
  ): Promise<void> {
    if (plan.host === "disabled") return;

    if (plan.host === "anchor-host") {
      const [anchorRole, executor] = await Promise.all([
        observeLogPhase(this.#input.logRecords, "load-anchor-role", () => this.#dependencies.importAnchorRole()),
        plan.loadExecutor
          ? observeLogPhase(this.#input.logRecords, "load-executor-module", () => this.#dependencies.importExecutorModule())
          : Promise.resolve(undefined),
      ]);
      await anchorRole.runServeCommand(
        this.#input.options,
        Object.freeze({
          ...bootstrap,
          providerCredentials: this.#input.startup.providerCredentials,
          mcpCredentials: this.#input.startup.mcpCredentials,
          channelConfiguration: this.#configuration.channel,
          workspaceConfiguration: this.#configuration.workspace,
          credentialRotationConfiguration:
            this.#configuration.credentialRotation,
          channelCredentials: this.#input.startup.channelCredentials,
          credentialExposureCredentials:
            this.#input.startup.credentialExposureCredentials,
          credentialRotationCredentials:
            this.#input.startup.credentialRotationCredentials,
        }) satisfies AnchorServeBootstrapContext,
        executor,
        plan,
      );
      return;
    }

    const [executorRole, executor] = await Promise.all([
      observeLogPhase(this.#input.logRecords, "load-executor-role", () => this.#dependencies.importExecutorRole()),
      observeLogPhase(this.#input.logRecords, "load-executor-module", () => this.#dependencies.importExecutorModule()),
    ]);
    await executorRole.runExecutorRole(
      this.#input.options,
      Object.freeze({
        ...bootstrap,
        providerCredentials: this.#input.startup.providerCredentials,
        mcpCredentials: this.#input.startup.mcpCredentials,
        credentialExposureCredentials:
          this.#input.startup.credentialExposureCredentials,
      }) satisfies ExecutorServeBootstrapContext,
      executor,
    );
  }

  async #prepareMesh(
    deviceCapacity: DeviceCapacityRuntime,
    plannedAnchorTransferStaging: PlannedAnchorTransferStagingArea,
    disasterRecoveryStaging: DisasterRecoveryStagingArea,
  ): Promise<MeshRuntimeBootstrap | ExecutorRemovalRetrievalBootstrap> {
    const mesh = await observeLogPhase(this.#input.logRecords, "prepare-mesh", () => this.#dependencies.prepareMesh({
      records: this.#input.bindLogs?.(AUTHORITY_LOG_SOURCE, { scope: "storage" }),
      zhixingHome: this.#input.zhixingHome,
      secretStore: this.#input.secretStore,
      storageMaintenance: deviceCapacity.storage,
      deviceCapacity: deviceCapacity.arbiter,
      prepareRuntimeBeforeDomains: true,
      allowRemovalRetrieval: true,
      plannedAnchorTransferStaging,
      disasterRecoveryStaging,
      ...(this.#configuration.topology.mesh
        ? { configuration: this.#configuration.topology.mesh }
        : {}),
    }));

    this.#mesh = own(mesh, () => mesh.bootstrapStore.stopStorageMaintenance());
    return mesh;
  }

  #ownLocalWorkspaceLease(lease: Exclude<LocalWorkspaceOwner, undefined>): void {
    this.#localWorkspaceOwner = own(lease, () => lease.release());
  }

  #watchRestrictedStop(): { readonly signal: AbortSignal; dispose(): void | Promise<void> } {
    if (this.#dependencies.watchRestrictedStop) return this.#dependencies.watchRestrictedStop(this.#input.zhixingHome);
    // 测试与未注入的装配：只把进程中断、终止转成停止信号
    const controller = new AbortController();
    const stop = () => controller.abort(new Error("Restricted host stop requested"));
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return { signal: controller.signal, dispose: () => { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); } };
  }

  async #releaseCurrentMesh(): Promise<void> {
    const mesh = this.#mesh;
    this.#mesh = undefined;
    if (mesh) await releaseOnce(mesh);
  }

  async #releaseOuterResources(): Promise<unknown[]> {
    const failures: unknown[] = [];
    for (const release of [
      () => this.#releaseCurrentMesh(),
      async () => {
        const owner = this.#disasterRecoveryStaging;
        this.#disasterRecoveryStaging = undefined;
        if (owner) await releaseOnce(owner);
      },
      async () => {
        const owner = this.#plannedAnchorTransferStaging;
        this.#plannedAnchorTransferStaging = undefined;
        if (owner) await releaseOnce(owner);
      },
      async () => {
        const owner = this.#localWorkspaceOwner;
        this.#localWorkspaceOwner = undefined;
        if (owner) await releaseOnce(owner);
      },
      async () => {
        this.#ownedCapacity?.close();
        this.#ownedCapacity = undefined;
      },
    ]) {
      try {
        await release();
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }
}

export function createPersistentApplicationHost(
  input: PersistentApplicationHostInput<ServeOptions>,
): PersistentApplicationHost<ServeOptions> {
  return new PersistentApplicationHost(input, {
    createToolImplementation: createHostKernelToolImplementation,
    createDeviceCapacity: createDeviceCapacityRuntime,
    prepareMesh: prepareMeshRuntimeBootstrap,
    createPlannedAnchorTransferStaging:
      createPlannedAnchorTransferStagingInfrastructure,
    createDisasterRecoveryStaging:
      createDisasterRecoveryStagingInfrastructure,
    createRecoveryRootPairedCheckpointReceiver:
      createRecoveryRootPairedCheckpointCommandReceiverInfrastructure,
    runRecoveryRoot: async (options) => {
      const { runRecoveryRootEstablishmentTopology } = await import("./recovery-root-establishment-runtime.js");
      return runRecoveryRootEstablishmentTopology(options);
    },
    runRemovalRetrieval: async (options) => {
      const { runExecutorRemovalRetrieval } = await import("./device-removal-retrieval.js");
      return runExecutorRemovalRetrieval(options);
    },
    // 宿主自己的出生时间带非原生平台回退（与 PID 锁同源）
    publishDeviceRestriction: (zhixingHome, restriction) =>
      publishDeviceRestriction(zhixingHome, restriction, deviceRestrictionHostStartTime(resolveProcessStartTime)),
    watchRestrictedStop: (zhixingHome) =>
      watchRestrictedHostStop(zhixingHome, deviceRestrictionHostStartTime(resolveProcessStartTime)),
    acquireLocalWorkspaceOwner: acquireExecutorLocalWorkspaceOwner,
    defineLocalWorkspaceIdentity: defineLocalWorkspaceAssemblyIdentity,
    importAnchorRole: () => import("./command.js"),
    importExecutorRole: () => import("./executor-role-runtime.js"),
    importExecutorModule: () => import("@zhixing-ai/executor"),
  });
}

function own<T>(
  value: T,
  release: () => Promise<void>,
): OwnedResource & { readonly value: T } {
  return { value, release, released: false };
}

async function releaseOnce(resource: OwnedResource): Promise<void> {
  if (resource.released) return;
  resource.released = true;
  await resource.release();
}

/**
 * 缺恢复根时是否要先走受限的根建立通道（等已配对设备协助建根）。仅本机拓扑没有任何配对设备，
 * 这条通道永远等不到对端：它的根只能由本机交互设置建立，普通本机运行照常装配，依赖根的能力
 * （备份、灾备接管）各自按缺根处理。半边根（只有一把公钥）不是缺根，交给引导校验拒绝。
 */
function requiresRecoveryRootEstablishment(
  mesh: MeshRuntimeBootstrap,
): mesh is TrustedHomeBootstrap {
  return mesh.mode === "trusted-home" &&
    !mesh.trust.recoveryRootPublicKey &&
    !mesh.trust.recoveryBackupPublicKey &&
    !isLocalOnlyTopology({
      localDeviceId: mesh.deviceKey.deviceId,
      configuration: mesh.configuration,
      trust: mesh.trust,
    });
}

function hasEstablishedRecoveryRoot(mesh: MeshRuntimeBootstrap): boolean {
  return mesh.mode === "trusted-home" &&
    Boolean(mesh.trust.recoveryRootPublicKey) &&
    Boolean(mesh.trust.recoveryBackupPublicKey);
}
