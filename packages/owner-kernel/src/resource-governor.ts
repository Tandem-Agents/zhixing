import { assertAssignmentUsageEvidence, assertAssignmentTerminalEvidence } from "./conversation-resource-witness.js";
import { verifyProtocolStep } from "@zhixing-ai/core/protocol";
import {
  GovernorStateRequired,
  ResourceGovernorIndexStore,
  consumedUsageBlock,
  governorRetentionCutoff,
  liveGovernorReservations,
  readCapabilityActivation,
  registerResourceCapabilityActivations,
  requireGovernorRecordNeeds,
  requireGovernorSettlementNeeds,
  type GovernorDecision,
  type GovernorSession,
} from "@zhixing-ai/core/authority";
import type {
  AdmissionClass,
  AssignmentReservationRequest,
  AssignmentResourceLease,
  AuthorityCapability,
  AuthorityCallContext,
  AuthorityPortMethodId,
  ChildResourceLease,
  GovernorRecord,
  ImmediateRootResourceLease,
  ImmediateRootReservationInspection,
  ImmediateRootWorkload,
  LogicalRecord,
  ReservationOrigin,
  ResourceLease,
  RootResourceWorkload,
  ResourceReservationPort,
  ResourceUsageIntake,
  SystemJobReservationRequest,
  SystemJobReservationOrigin,
  SystemJobResourceLease,
  UsageReport,
} from "@zhixing-ai/core/contracts";
import { ImmediateRootReplayTerminalError } from "@zhixing-ai/core/contracts";
import type { AuthorityCommitLog } from "@zhixing-ai/core/authority";
import { observeLogPhase, type LogRecordPort } from "@zhixing-ai/core/logging";
import { SerialTaskQueue } from "@zhixing-ai/core/persistence";
import {
  applyGovernorRecord,
  acceptedRemoteIntervalRemainingMs,
  assertAcceptedResourceCapabilityBinding,
  assertActivatedResourceCapability,
  assertBudgetWithinBudget,
  assertResourceAdmissionRequest,
  assertImmediateRootResourceBinding,
  assertAssignmentReservationRequest,
  assertSystemJobReservationRequest,
  canonicalize,
  cloneGovernorProjection,
  conservativeUsageConsumptionRecords,
  hasActiveRootForWorkload,
  RESOURCE_LEASE_MAX_TTL_MS,
  isBusinessOwnedResourceReservation,
  protocolDigest,
  queuedTerminalDequeueRecord,
  ResourceAdmissionDeferredError,
  resourceBudgetUsage,
  rootResourceWorkloadKey,
  selectFairReservation,
  validateReservationOrigin,
  validateReservableResourceLease,
  validateGovernorRecord,
  validateSystemJobReservationOrigin,
  validateUsageReport,
  waitForResourceAdmissionCandidate,
  type GovernorProjection,
  type ProtocolSignatureVerifier,
  type ProtocolSigner,
} from "@zhixing-ai/core/protocol";
import type { SystemJobResourceCoordinator } from "./job-journal/contracts.js";

const GOVERNOR_STREAM = "governor";
const DEFAULT_LEASE_TTL_MS = 15 * 60_000;
const MAX_LEASE_TTL_MS = RESOURCE_LEASE_MAX_TTL_MS;
const DEFAULT_CANDIDATE_TTL_MS = 5_000;
const MAX_CANDIDATE_TTL_MS = 60_000;

const sharedGovernorOperations = new WeakMap<AuthorityCommitLog, SerialTaskQueue>();

export interface ResourceAuthorityGuard {
  assert(
    principal: AuthorityCallContext["principal"],
    method: AuthorityPortMethodId,
  ): void;
}

export interface AnchorResourceGovernorOptions {
  readonly log: AuthorityCommitLog;
  readonly signer: ProtocolSigner;
  readonly verifier: ProtocolSignatureVerifier;
  readonly guard: ResourceAuthorityGuard;
  readonly anchorEpoch: number;
  readonly localExecutorId: string;
  readonly reporterKeyFor: (executorId: string) => string | undefined;
  readonly leaseTtlMs?: number;
  readonly candidateTtlMs?: number;
  readonly clock?: () => string;
  readonly monotonicClock?: () => number;
  /** 阶段事件的记录端口（与启动阶段同一端口，日志库接收阶段事件）：候选等待与协调各记一个日志阶段，其间的授权工作汇总据此按来源分开（只观测）。 */
  readonly records?: LogRecordPort;
}

/** 需按租约与主体授权的资源动作；结算并释放同时要求其中两项。 */
type AuthorizedResourceMethod =
  | "reservation.acquireChild"
  | "reservation.reserveUsage"
  | "reservation.consume"
  | "reservation.settle"
  | "reservation.release";

type RootResourceCandidate =
  | AssignmentResourceLease
  | SystemJobResourceLease
  | ImmediateRootResourceLease;

interface CandidateOccupancy {
  readonly lease: RootResourceCandidate;
  readonly expiresAt: number;
}

export interface CoordinationOptions {
  readonly readOnly?: true;
  readonly prepare?: readonly { readonly reservationId: string; readonly workload: RootResourceWorkload }[];
  /** 发起这次协调的子系统固定标签（只观测，记在协调阶段上）。 */
  readonly caller?: string;
}

export interface AssignmentResourceCoordinator {
  /** Read-only callbacks may inspect/validate facts, but must not append authority records.
   * prepare：发起协调的真实命令给出本次所指的预留与工作负载，协调前一次装齐其判定必读键；只是准备，不作授权或不存在证明。 */
  coordinate<T>(operation: () => Promise<T>, options?: CoordinationOptions): Promise<T>;
  prepareQueuedTerminal(input: {
    readonly workload: RootResourceWorkload;
    readonly reason: Extract<GovernorRecord, { t: "dequeue" }>["reason"];
  }): readonly LogicalRecord<GovernorRecord>[];
  prepareActivation(
    lease: AssignmentResourceLease,
  ): readonly LogicalRecord<GovernorRecord>[];
  prepareTerminal(input: {
    readonly lease: AssignmentResourceLease;
    readonly mode: "settle-release" | "release" | "reclaim";
  }): readonly LogicalRecord<GovernorRecord>[];
  assertUsageFinal(input: {
    readonly reservationId: string;
    readonly assignmentId: string;
    readonly executorId: string;
    readonly usageFinal: {
      readonly reportDigest: string;
      readonly upToUsageSeq: number;
    };
  }): void;
  assertActivationRecords(input: {
    readonly lease: AssignmentResourceLease;
    readonly records: readonly LogicalRecord<unknown>[];
    readonly acceptedAt?: string;
  }): void;
  assertTerminalRecords(input: {
    readonly reservationId: string;
    readonly mode: "settle-release" | "release" | "reclaim";
    readonly records: readonly LogicalRecord<unknown>[];
  }): void;
}

/** Durable anchor-domain governor shared by every in-process workload entry. */
export class AnchorResourceGovernor
  implements
    ResourceReservationPort,
    ResourceUsageIntake,
    AssignmentResourceCoordinator,
    SystemJobResourceCoordinator
{
  readonly #signer: ProtocolSigner;
  readonly #verifier: ProtocolSignatureVerifier;
  readonly #guard: ResourceAuthorityGuard;
  readonly #anchorEpoch: number;
  readonly #localExecutorId: string;
  readonly #reporterKeyFor: AnchorResourceGovernorOptions["reporterKeyFor"];
  readonly #leaseTtlMs: number;
  readonly #candidateTtlMs: number;
  readonly #clock: () => string;
  readonly #monotonicClock: () => number;
  readonly #records: LogRecordPort | undefined;
  readonly #operations: SerialTaskQueue;
  readonly #candidates = new Map<AdmissionClass, CandidateOccupancy>();
  /** 同一任务的并发重试共享申请资格，最后一个等待者离开才撤销。 */
  readonly #candidateWaiters = new Map<string, number>();
  readonly #leaseDeadlines = new Map<string, {
    readonly digest: string;
    readonly deadline: number;
  }>();
  readonly #capabilityDeadlines = new Map<string, {
    readonly identity: string;
    readonly deadline: number;
    readonly rootReservationId: string;
  }>();
  /** 按键持久投影；每次协调或调控操作开始时取新会话，只装入所需的键。 */
  readonly #store: ResourceGovernorIndexStore;
  readonly #activations;
  #session: GovernorSession | undefined;
  #retention: Promise<void> | undefined;

  constructor(options: AnchorResourceGovernorOptions) {
    this.#signer = options.signer;
    this.#verifier = options.verifier;
    this.#guard = options.guard;
    this.#anchorEpoch = requirePositive(options.anchorEpoch, "Resource governor anchor epoch");
    this.#localExecutorId = requireIdentifier(options.localExecutorId, "Resource governor executorId");
    this.#reporterKeyFor = options.reporterKeyFor;
    this.#leaseTtlMs = requirePositive(
      options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
      "Resource lease TTL",
    );
    if (this.#leaseTtlMs > MAX_LEASE_TTL_MS) {
      throw new TypeError("Resource lease TTL exceeds its protocol maximum");
    }
    this.#candidateTtlMs = requirePositive(
      options.candidateTtlMs ?? DEFAULT_CANDIDATE_TTL_MS,
      "Resource candidate TTL",
    );
    if (this.#candidateTtlMs > MAX_CANDIDATE_TTL_MS) {
      throw new TypeError("Resource candidate TTL exceeds its protocol maximum");
    }
    this.#clock = options.clock ?? (() => new Date().toISOString());
    this.#monotonicClock = options.monotonicClock ?? (() => performance.now());
    this.#records = options.records;
    const shared = sharedGovernorOperations.get(options.log) ?? new SerialTaskQueue();
    sharedGovernorOperations.set(options.log, shared);
    this.#operations = shared;
    this.#store = new ResourceGovernorIndexStore(options.log, options.verifier, MAX_LEASE_TTL_MS, this.#clock);
    this.#activations = registerResourceCapabilityActivations(options.log);
  }

  async coordinate<T>(operation: () => Promise<T>, options?: CoordinationOptions): Promise<T> {
    // 整次协调记一个阶段；只有真发生缺键重做的轮次另记子阶段（只观测）
    // 发起方由调用点给出固定标签（只观测）：区分共享协调入口上是哪个子系统发起的
    return observeLogPhase(this.#records, "resource-governor.coordinate", () => this.#coordinate(operation, options),
      { caller: options?.caller ?? "unknown" });
  }

  async #coordinate<T>(operation: () => Promise<T>, options?: CoordinationOptions): Promise<T> {
    return this.#operations.run(async () => {
      await this.#refreshSession();
      // 真实命令给出的预留身份：首次判定前一次装齐，免得整笔协调事务逐轮读到未装入再重做
      // 提示只是准备：形状不合或装入失败都不影响本次操作，判定照原路径补齐缺键
      for (const { reservationId, workload } of options?.prepare ?? []) {
        try { await this.#session!.prepareReservation(reservationId, rootResourceWorkloadKey(workload)); }
        catch { /* 回到原缺键路径 */ }
      }
      try {
        // 协调期内的同步判断缺键时抛出待装入：装入本会话后重做（日志层已在锁外重做的不会到这里）
        for (let rounds = 0; ; rounds++) {
          try {
            return await (rounds === 0 ? operation() : observeLogPhase(this.#records, "resource-governor.coordinate-redo", operation));
          } catch (error) {
            if (!(error instanceof GovernorStateRequired) || !error.prepareOutside || rounds >= 64) throw error;
            await error.prepareOutside();
          }
        }
      } finally {
        if (!options?.readOnly) await this.#refreshSession();
        await this.#pruneCandidatesResolved();
      }
    });
  }

  async enqueueRoot(
    reservationId: string,
    workload: RootResourceWorkload,
    origin: ReservationOrigin,
    ctx: AuthorityCallContext,
  ): Promise<void> {
    requireIdentifier(reservationId, "Queued reservationId");
    validateReservationOrigin(origin);
    this.#guard.assert(ctx.principal, "reservation.enqueueRoot");
    assertResourceAdmissionRequest(workload);
    requireIdentifier(ctx.requestId, "Reservation requestId");
    deadlineFromContext(ctx, this.#clock(), this.#monotonicClock());
    await this.#enqueue(reservationId, workload, origin.admissionClass);
  }

  /**
   * control 立即授予：排队与可立即授予时的预留在同一次决定里形成。
   * 与等待候选一样先登记本预留为等待者；在同一事务的隔离草稿上以原归约追加排队记录，再以原公平选择判定。
   * 选中自己且签发与接受校验通过，就把排队与预留写在同一帧并返回租约。否则只写排队，返回 undefined，
   * 由调用方照原路径等待候选；签发失败时原路径会重做并按原规则出队。
   * 出队墓碑、既有排队与既有预留都按 #enqueue 的原规则处理，并交回原路径。草稿不发布，候选登记不变。
   */
  async #enqueueImmediateRoot(
    reservationId: string,
    workload: RootResourceWorkload,
    admissionClass: AdmissionClass,
    ctx: AuthorityCallContext,
    create: () => ImmediateRootResourceLease,
  ): Promise<ImmediateRootResourceLease | undefined> {
    // 与等待候选同一截止判定：已到截止就不立即授予，只排队，由原路径按原规则出队并报过期
    const deadline = deadlineFromContext(ctx, this.#clock(), this.#monotonicClock());
    this.#candidateWaiters.set(reservationId, (this.#candidateWaiters.get(reservationId) ?? 0) + 1);
    try {
      return await this.#transact<ImmediateRootResourceLease | undefined>((state) => {
        const dequeued = state.dequeued.get(rootResourceWorkloadKey(workload));
        if (dequeued !== undefined) {
          throw new ImmediateRootReplayTerminalError({
            kind: "dequeued",
            reason: dequeued,
          });
        }
        const existing = state.queued.get(reservationId);
        if (existing !== undefined) {
          if (
            existing !== admissionClass ||
            canonicalize(state.queuedWorkloads.get(reservationId)) !== canonicalize(workload)
          ) {
            throw new TypeError("Queued reservation changed admission contract");
          }
          return { kind: "return", value: undefined };
        }
        if (state.reservations.has(reservationId)) {
          return { kind: "return", value: undefined };
        }
        const queued = governorRecord({
          t: "queued",
          reservationId,
          admissionClass,
          workload,
        });
        if (deadline - this.#monotonicClock() <= 0) {
          return { kind: "append", entries: [queued], value: undefined };
        }
        requireGovernorRecordNeeds(state, [queued]);
        const draft = applyGovernorRecord(cloneGovernorProjection(state), queued.body, this.#verifier);
        const selected = selectFairReservation(
          draft,
          new Set(this.#candidates.keys()),
          new Set(this.#candidateWaiters.keys()),
        );
        if (
          selected?.reservationId !== reservationId ||
          selected.admissionClass !== admissionClass
        ) {
          return { kind: "append", entries: [queued], value: undefined };
        }
        let lease: ImmediateRootResourceLease;
        try {
          lease = create();
          this.#validateLeaseAcceptance(lease, this.#clock());
        } catch {
          return { kind: "append", entries: [queued], value: undefined };
        }
        return {
          kind: "append",
          entries: [queued, governorRecord({ t: "reserve", lease })],
          value: lease,
        };
      });
    } finally {
      const remaining = (this.#candidateWaiters.get(reservationId) ?? 1) - 1;
      if (remaining > 0) this.#candidateWaiters.set(reservationId, remaining);
      else this.#candidateWaiters.delete(reservationId);
    }
  }

  async #enqueue(
    reservationId: string,
    workload: RootResourceWorkload,
    admissionClass: AdmissionClass,
  ): Promise<void> {
    await this.#transact<void>((state) => {
      const dequeued = state.dequeued.get(rootResourceWorkloadKey(workload));
      if (dequeued !== undefined) {
        throw new ImmediateRootReplayTerminalError({
          kind: "dequeued",
          reason: dequeued,
        });
      }
      const existing = state.queued.get(reservationId);
      if (existing !== undefined) {
        if (
          existing !== admissionClass ||
          canonicalize(state.queuedWorkloads.get(reservationId)) !== canonicalize(workload)
        ) {
          throw new TypeError("Queued reservation changed admission contract");
        }
        return { kind: "return", value: undefined };
      }
      if (state.reservations.has(reservationId)) {
        return { kind: "return", value: undefined };
      }
      return {
        kind: "append",
        entries: [governorRecord({
          t: "queued",
          reservationId,
          admissionClass,
          workload,
        })],
        value: undefined,
      };
    });
  }

  async prepareAssignmentRoot<E extends "conversation" | "job">(
    request: AssignmentReservationRequest<E>,
    origin: ReservationOrigin,
    ctx: AuthorityCallContext,
  ): Promise<AssignmentResourceLease<E>> {
    validateReservationOrigin(origin);
    this.#guard.assert(ctx.principal, "reservation.prepareAssignmentRoot");
    assertAssignmentReservationRequest(request);
    requireIdentifier(ctx.requestId, "Reservation requestId");
    deadlineFromContext(ctx, this.#clock(), this.#monotonicClock());
    const reservationId = assignmentReservationId(request.assignmentId);
    return this.#waitForCandidate(reservationId, ctx, () =>
      this.#prepareCandidate(
        reservationId,
        origin.admissionClass,
        (lease) =>
          canonicalize({
            workload: lease.workload,
            scopeBinding: lease.scopeBinding,
            audience: lease.audience,
            budget: lease.budget,
            activation: "activation" in lease ? lease.activation : undefined,
          }) === canonicalize({
            workload: request.workload,
            scopeBinding: request.scopeBinding,
            audience: { executorId: request.executorId },
            budget: request.budget,
            activation: { kind: "assignment", assignmentId: request.assignmentId },
          }),
        () => this.#signLease({
          reservationId,
          admissionClass: origin.admissionClass,
          workload: request.workload,
          scopeBinding: request.scopeBinding,
          audience: { executorId: request.executorId },
          budget: request.budget,
          domain: { kind: "anchor", anchorEpoch: this.#anchorEpoch },
          delegation: {
            executorId: request.executorId,
            maxDepth: 1,
            maxBudget: request.budget,
          },
          activation: { kind: "assignment", assignmentId: request.assignmentId },
        }) as AssignmentResourceLease<E>,
      )
    );
  }

  async prepareSystemJobRoot(
    request: SystemJobReservationRequest,
    origin: SystemJobReservationOrigin,
    ctx: AuthorityCallContext,
  ): Promise<SystemJobResourceLease> {
    const validatedOrigin = validateSystemJobReservationOrigin(origin);
    this.#guard.assert(ctx.principal, "reservation.prepareSystemJobRoot");
    assertSystemJobReservationRequest(request);
    requireIdentifier(ctx.requestId, "Reservation requestId");
    deadlineFromContext(ctx, this.#clock(), this.#monotonicClock());
    const reservationId = systemReservationId(request.workload.id, request.workload.attempt);
    return this.#waitForCandidate(reservationId, ctx, () =>
      this.#prepareCandidate(
        reservationId,
        validatedOrigin.admissionClass,
        (lease) =>
          lease.workload.kind === "job" &&
          canonicalize({
            workload: lease.workload,
            scopeBinding: lease.scopeBinding,
            audience: lease.audience,
            budget: lease.budget,
            activation: "activation" in lease ? lease.activation : undefined,
          }) === canonicalize({
            workload: request.workload,
            scopeBinding: request.scopeBinding,
            audience: { executorId: this.#localExecutorId },
            budget: request.budget,
            activation: { kind: "system-job", jobRunId: request.workload.id },
          }),
        () => this.#signLease({
          reservationId,
          admissionClass: validatedOrigin.admissionClass,
          workload: request.workload,
          scopeBinding: request.scopeBinding,
          audience: { executorId: this.#localExecutorId },
          budget: request.budget,
          domain: { kind: "anchor", anchorEpoch: this.#anchorEpoch },
          activation: { kind: "system-job", jobRunId: request.workload.id },
        }) as SystemJobResourceLease,
      )
    );
  }

  async acquireRoot(
    workload: ImmediateRootWorkload,
    budget: ResourceLease["budget"],
    origin: ReservationOrigin,
    ctx: AuthorityCallContext,
    audience: { readonly executorId: string } = {
      executorId: this.#localExecutorId,
    },
    scopeBinding: ResourceLease["scopeBinding"] = {
      kind: "control",
      subject: workload.id,
    },
    delegation?: ResourceLease["delegation"],
  ): Promise<ImmediateRootResourceLease> {
    const validatedOrigin = validateReservationOrigin(origin);
    this.#guard.assert(ctx.principal, "reservation.acquireRoot");
    assertResourceAdmissionRequest(workload, budget);
    requireIdentifier(ctx.requestId, "Reservation requestId");
    assertImmediateRootResourceBinding(audience, scopeBinding, budget, delegation);
    deadlineFromContext(ctx, this.#clock(), this.#monotonicClock());
    const reservationId = immediateReservationId(workload);
    const matches = (candidate: ImmediateRootResourceLease) =>
      canonicalize({
        workload: candidate.workload,
        scopeBinding: candidate.scopeBinding,
        audience: candidate.audience,
        budget: candidate.budget,
        delegation: candidate.delegation ?? null,
      }) === canonicalize({
        workload,
        scopeBinding,
        audience,
        budget,
        delegation: delegation ?? null,
      });
    const create = () => this.#signLease({
      reservationId,
      admissionClass: validatedOrigin.admissionClass,
      workload,
      scopeBinding,
      audience,
      budget,
      ...(delegation === undefined ? {} : { delegation }),
      domain: { kind: "anchor", anchorEpoch: this.#anchorEpoch },
    }) as ImmediateRootResourceLease;
    // 可立即授予时，排队与预留在同一次决定里同帧形成；否则只排队，下面照原路径等待候选
    const immediate = await this.#enqueueImmediateRoot(reservationId, workload, validatedOrigin.admissionClass, ctx, create);
    if (immediate) return immediate;
    try {
      return await this.#waitForCandidate(
        reservationId,
        ctx,
        () => this.#acquireImmediateRoot(
            reservationId,
            validatedOrigin.admissionClass,
            matches,
            create,
          ),
      );
    } catch (error) {
      if (error instanceof ImmediateRootReplayTerminalError) throw error;
      if (error instanceof ResourceAdmissionDeferredError) {
        await this.#dequeue(workload, "expired");
        throw new ResourceAdmissionExpiredError(reservationId);
      }
      // control 根无业务终态记录承接队列项——签发/事务失败也必须精确出队，防止队首污染
      await this.#dequeue(workload, "failed");
      throw error;
    }
  }

  async inspectImmediateRoot(
    workload: ImmediateRootWorkload,
  ): Promise<ImmediateRootReservationInspection> {
    assertResourceAdmissionRequest(workload);
    return this.#read((state): ImmediateRootReservationInspection => {
      const reservationId = immediateReservationId(workload);
      const reservation = state.reservations.get(reservationId);
      if (reservation) {
        if (
          reservation.depth !== 0 ||
          reservation.lease.workload.kind !== "control" ||
          canonicalize(reservation.lease.workload) !== canonicalize(workload)
        ) {
          throw new TypeError("Immediate resource inspection found a conflicting root");
        }
        return {
          kind: "reservation",
          state: reservation.state,
          lease: structuredClone(reservation.lease as ImmediateRootResourceLease),
        };
      }
      if (state.queued.has(reservationId)) {
        return { kind: "queued", reservationId };
      }
      const dequeued = state.dequeued.get(rootResourceWorkloadKey(workload));
      return dequeued === undefined
        ? { kind: "absent" }
        : { kind: "dequeued", reason: dequeued };
    });
  }

  async acquireChild(
    parent: ResourceLease,
    workload: ChildResourceLease["workload"],
    budget: ResourceLease["budget"],
    ctx: AuthorityCallContext,
  ): Promise<ChildResourceLease> {
    const validatedParent = (await verifyProtocolStep(() => validateReservableResourceLease(parent, this.#verifier)));
    assertBudgetWithinBudget(budget, validatedParent.budget);
    const reservationId = childReservationId(parent.reservationId, workload);
    return this.#withAuthorizedResourceCall(
      validatedParent,
      ctx,
      "reservation.acquireChild",
      (state) => {
        const current = state.reservations.get(validatedParent.reservationId);
        if (
          !current ||
          canonicalize(current.lease) !== canonicalize(validatedParent)
        ) {
          throw new TypeError("Parent resource lease differs from its durable activation");
        }
        const existing = state.reservations.get(reservationId);
        if (existing) {
          if (
            existing.lease.parentId !== validatedParent.reservationId ||
            canonicalize(existing.lease.workload) !== canonicalize(workload) ||
            canonicalize(existing.lease.budget) !== canonicalize(budget)
          ) {
            throw new TypeError("Child resource reservation conflicts with its durable lease");
          }
          return { kind: "return", value: existing.lease as ChildResourceLease };
        }
        if (current.state !== "active") {
          throw new TypeError("Parent resource lease is not durably active");
        }
        const root = state.reservations.get(current.rootReservationId);
        if (!root || root.depth !== 0) {
          throw new TypeError("Parent resource lease has no durable root");
        }
        const executorId = root.lease.domain.kind === "anchor"
          ? root.lease.delegation?.executorId
          : root.lease.audience.executorId;
        if (!executorId) {
          throw new TypeError("Resource root does not authorize child issuance");
        }
        if (root.lease.delegation) {
          assertBudgetWithinBudget(
            budget,
            root.lease.delegation.maxBudget,
            "Delegated child budget",
          );
        }
        const lease = this.#signLease({
          reservationId,
          parentId: validatedParent.reservationId,
          parentDigest: validatedParent.digest,
          admissionClass: validatedParent.admissionClass,
          workload,
          scopeBinding: validatedParent.scopeBinding,
          audience: { executorId },
          budget,
          domain: validatedParent.domain,
          expiry: validatedParent.expiry,
        }) as ChildResourceLease;
        return {
          kind: "append",
          entries: [governorRecord({ t: "reserve", lease })],
          value: lease,
        };
      },
    );
  }

  async consume(
    lease: ResourceLease,
    usage: {
      usageId: string;
      modelUsage?: import("@zhixing-ai/core/types").TokenUsage;
      tokens?: number;
      calls?: number;
      costMinor?: number;
    },
    ctx: AuthorityCallContext,
  ): Promise<void> {
    const validated = (await verifyProtocolStep(() => validateReservableResourceLease(lease, this.#verifier)));
    requireIdentifier(usage.usageId, "Resource usageId");
    resourceBudgetUsage(usage);
    await this.#withAuthorizedResourceCall<void>(
      validated,
      ctx,
      "reservation.consume",
      (state) => {
      const reservation = state.reservations.get(validated.reservationId);
      if (!reservation || canonicalize(reservation.lease) !== canonicalize(validated)) {
        throw new TypeError("Resource lease differs from its durable activation");
      }
      const existing = state.usages.get(usage.usageId);
      if (existing) {
        const normalized = resourceBudgetUsage(usage);
        if (
          existing.reservationId !== validated.reservationId ||
          canonicalize(existing.usage) !== canonicalize(normalized)
        ) {
          throw new TypeError("Resource usage id was reused with different content");
        }
        return { kind: "return", value: undefined };
      }
      if (reservation.state !== "active") {
        throw new TypeError("Resource lease is not durably active");
      }
      const usageSeq = state.nextUsageSeqByRoot.get(reservation.rootReservationId) ?? 1;
      return {
        kind: "append",
        entries: [governorRecord({
          t: "consume",
          ...(usage.modelUsage && (usage.tokens ?? 0) > (state.usageReservations.get(usage.usageId)?.usage.tokens ?? Infinity)
            && { modelUsage: usage.modelUsage }),
          usageSeq,
          rootReservationId: reservation.rootReservationId,
          reservationId: validated.reservationId,
          usageId: usage.usageId,
          ...(usage.tokens === undefined ? {} : { tokens: usage.tokens }),
          ...(usage.calls === undefined ? {} : { calls: usage.calls }),
          ...(usage.costMinor === undefined ? {} : { costMinor: usage.costMinor }),
        })],
        value: undefined,
      };
      },
    );
  }

  async reserveUsage(
    lease: ResourceLease,
    usage: {
      usageId: string;
      tokens?: number;
      calls?: number;
      costMinor?: number;
    },
    ctx: AuthorityCallContext,
  ): Promise<void> {
    const validated = (await verifyProtocolStep(() => validateReservableResourceLease(lease, this.#verifier)));
    const normalized = resourceBudgetUsage(usage);
    requireIdentifier(usage.usageId, "Reserved resource usageId");
    await this.#withAuthorizedResourceCall<void>(
      validated,
      ctx,
      "reservation.reserveUsage",
      (state) => {
        const reservation = state.reservations.get(validated.reservationId);
        if (!reservation || canonicalize(reservation.lease) !== canonicalize(validated)) {
          throw new TypeError("Resource lease differs from its durable activation");
        }
        const existing = state.usageReservations.get(usage.usageId);
        if (existing) {
          if (
            existing.rootReservationId !== reservation.rootReservationId ||
            existing.reservationId !== validated.reservationId ||
            canonicalize(existing.usage) !== canonicalize(normalized)
          ) {
            throw new TypeError("Resource usage reservation id was reused with different content");
          }
          return { kind: "return", value: undefined };
        }
        if (reservation.state !== "active") {
          throw new TypeError("Resource lease is not durably active");
        }
        return {
          kind: "append",
          entries: [governorRecord({
            t: "usage-reserved",
            rootReservationId: reservation.rootReservationId,
            reservationId: validated.reservationId,
            usageId: usage.usageId,
            ...(usage.tokens === undefined ? {} : { tokens: usage.tokens }),
            ...(usage.calls === undefined ? {} : { calls: usage.calls }),
            ...(usage.costMinor === undefined ? {} : { costMinor: usage.costMinor }),
          })],
          value: undefined,
        };
      },
    );
  }

  async settle(lease: ResourceLease, ctx: AuthorityCallContext): Promise<void> {
    const validated = (await verifyProtocolStep(() => validateReservableResourceLease(lease, this.#verifier)));
    await this.#withAuthorizedResourceCall(
      validated,
      ctx,
      "reservation.settle",
      (state) => terminalDecision(state, validated, "settle"),
    );
  }

  async release(lease: ResourceLease, ctx: AuthorityCallContext): Promise<void> {
    const validated = (await verifyProtocolStep(() => validateReservableResourceLease(lease, this.#verifier)));
    await this.#withAuthorizedResourceCall(
      validated,
      ctx,
      "reservation.release",
      (state) => terminalDecision(state, validated, "release"),
    );
  }

  /**
   * 结算并释放：同一次决定里的两项终态写在同一帧，需同时具备结算与释放两项授权。
   * 两项判定都在同一状态上求得——释放允许从 active 或 settled 进入，故与先结算、再释放的两次提交逐一对应：
   * active 时两者都写，已结算只补释放，已释放直接返回，冲突或租约不匹配与单独结算一样拒绝。
   */
  async settleAndRelease(lease: ResourceLease, ctx: AuthorityCallContext): Promise<void> {
    const validated = (await verifyProtocolStep(() => validateReservableResourceLease(lease, this.#verifier)));
    await this.#withAuthorizedResourceCall(
      validated,
      ctx,
      ["reservation.settle", "reservation.release"],
      (state) => {
        const settle = terminalDecision(state, validated, "settle");
        const release = terminalDecision(state, validated, "release");
        if (settle.kind === "return" && release.kind === "return") return settle;
        return {
          kind: "append",
          entries: [
            ...(settle.kind === "append" ? settle.entries : []),
            ...(release.kind === "append" ? release.entries : []),
          ],
          value: undefined,
        };
      },
    );
  }

  async reclaim(lease: ResourceLease): Promise<void> {
    await this.#terminal(lease, "reclaim");
  }

  async reclaimExpired(): Promise<number> {
    canonicalTime(this.#clock(), "Anchor resource reclaim time");
    const reclaimed = await this.#transact<number>((state) => {
      const expiring = liveGovernorReservations(state)
        .filter((reservation) =>
          (reservation.state === "active" || reservation.state === "settled") &&
          !isBusinessOwnedResourceReservation(state, reservation) &&
          this.#leaseIsExpired(state, reservation.lease));
      const expiringIds = new Set(
        expiring.map((reservation) => reservation.lease.reservationId),
      );
      const expiringRoots = new Set(
        expiring
          .filter((reservation) => reservation.depth === 0)
          .map((reservation) => reservation.rootReservationId),
      );
      const entries = conservativeUsageConsumptionRecords(state, {
        rootReservationIds: expiringRoots,
        reservationIds: expiringIds,
      })
        .map(governorRecord);
      for (const reservation of expiring.sort((left, right) => right.depth - left.depth)) {
        entries.push(governorRecord({
          t: reservation.state === "settled" ? "release" : "reclaim",
          reservationId: reservation.lease.reservationId,
        }));
      }
      return entries.length === 0
        ? { kind: "return", value: 0 }
        : { kind: "append", entries, value: expiring.length };
    });
    this.#maintainRetention();
    return reclaimed;
  }

  /** 保留期外的终态行物理清理：一次至多一步、有界，不阻塞调用方；失败保留进度，下次续做。 */
  #maintainRetention(): void {
    if (this.#retention) return;
    this.#retention = this.#store.maintainRetention()
      .then(() => undefined, () => undefined)
      .finally(() => { this.#retention = undefined; });
  }

  async submitUsageReport(
    report: UsageReport,
    ctx: AuthorityCallContext,
  ): Promise<{ ackedThroughSeq: number }> {
    this.#guard.assert(ctx.principal, "governor.submitUsageReport");
    if (ctx.principal.kind !== "usage-reporter") {
      throw new TypeError("Usage report requires a usage-reporter principal");
    }
    const validated = (await verifyProtocolStep(() => validateUsageReport(report, this.#verifier)));
    if (
      validated.reporterId !== ctx.principal.executorId ||
      validated.signature.keyId !== this.#reporterKeyFor(validated.reporterId)
    ) {
      throw new TypeError("Usage report does not bind the authenticated reporter");
    }
    return this.#transact((state) => {
      const root = state.reservations.get(validated.rootReservationId);
      if (!root || root.rootReservationId !== validated.rootReservationId) {
        throw new TypeError("Usage report root is not active in this governor");
      }
      if (
        root.lease.audience.executorId !== validated.reporterId ||
        (root.lease.delegation !== undefined &&
          root.lease.delegation.executorId !== validated.reporterId)
      ) {
        throw new TypeError("Usage report root belongs to another executor");
      }
      assertUsageReportWorkload(root.lease, validated);
      const expected = state.nextUsageSeqByRoot.get(validated.rootReservationId) ?? 1;
      if (validated.fromUsageSeq > expected) {
        throw new TypeError("Usage report contains a sequence gap");
      }
      const entries: LogicalRecord<GovernorRecord>[] = [];
      for (const usage of validated.usages) {
        if (usage.usageSeq < expected) {
          const existing = state.usages.get(usage.usageId);
          const normalized = resourceBudgetUsage(usage);
          if (
            !existing ||
            existing.rootReservationId !== validated.rootReservationId ||
            existing.reservationId !== usage.reservationId ||
            existing.usageSeq !== usage.usageSeq ||
            canonicalize(existing.usage) !== canonicalize(normalized)
          ) {
            throw new TypeError("Usage report overlaps a different durable usage");
          }
          continue;
        }
        const reservation = state.reservations.get(usage.reservationId);
        if (reservation !== undefined && (
          reservation.rootReservationId !== validated.rootReservationId ||
          reservation.lease.audience.executorId !== validated.reporterId
        )) {
          throw new TypeError("Usage report entry belongs to another reservation domain");
        }
        if (
          reservation === undefined &&
          root.lease.delegation?.executorId !== validated.reporterId
        ) {
          throw new TypeError("Usage report entry is outside the delegated resource domain");
        }
        entries.push(governorRecord({
          t: "usage-reserved",
          rootReservationId: validated.rootReservationId,
          reservationId: usage.reservationId,
          usageId: usage.usageId,
          ...(usage.tokens === undefined ? {} : { tokens: usage.tokens }),
          ...(usage.calls === undefined ? {} : { calls: usage.calls }),
          ...(usage.costMinor === undefined ? {} : { costMinor: usage.costMinor }),
        }), governorRecord({
          t: "consume",
          usageSeq: usage.usageSeq,
          rootReservationId: validated.rootReservationId,
          reservationId: usage.reservationId,
          usageId: usage.usageId,
          ...(usage.tokens === undefined ? {} : { tokens: usage.tokens }),
          ...(usage.calls === undefined ? {} : { calls: usage.calls }),
          ...(usage.costMinor === undefined ? {} : { costMinor: usage.costMinor }),
        }));
      }
      if (
        entries.length > 0 &&
        (root.state !== "active" || this.#leaseIsExpired(state, root.lease))
      ) {
        throw new TypeError("Usage report cannot extend an inactive or expired resource root");
      }
      return entries.length === 0
        ? { kind: "return", value: { ackedThroughSeq: expected - 1 } }
        : {
            kind: "append",
            entries,
            value: { ackedThroughSeq: validated.toUsageSeq },
          };
    });
  }

  prepareActivation(
    lease: AssignmentResourceLease,
  ): readonly LogicalRecord<GovernorRecord>[] {
    const validated = validateReservableResourceLease(lease, this.#verifier);
    this.#validateLeaseAcceptance(validated, this.#clock());
    this.#assertCurrentCandidate(validated);
    const records = [governorRecord({ t: "reserve", lease: validated })];
    this.#preflight(records);
    return records;
  }

  prepareQueuedTerminal(input: {
    readonly workload: RootResourceWorkload;
    readonly reason: Extract<GovernorRecord, { t: "dequeue" }>["reason"];
  }): readonly LogicalRecord<GovernorRecord>[] {
    const records = [queuedTerminalDequeueRecord(input.workload, input.reason)];
    this.#preflight(records);
    return records;
  }

  prepareTerminal(input: {
    readonly lease: AssignmentResourceLease;
    readonly mode: "settle-release" | "release" | "reclaim";
  }): readonly LogicalRecord<GovernorRecord>[] {
    const records = terminalRecords(input.lease.reservationId, input.mode);
    this.#preflight(records);
    return records;
  }

  assertUsageFinal(input: {
    readonly reservationId: string;
    readonly assignmentId: string;
    readonly executorId: string;
    readonly usageFinal: {
      readonly reportDigest: string;
      readonly upToUsageSeq: number;
    };
  }): void{
    const state = this.#currentState();
    const watermark = (state.nextUsageSeqByRoot.get(input.reservationId) ?? 1) - 1;
    // 用量终证之后紧接同根终结：两者的确切依赖一次报全，只重做一次
    requireGovernorSettlementNeeds(state, input.reservationId, usageBlockStart(watermark), watermark);
    assertAssignmentUsageEvidence({ root: state.reservations.get(input.reservationId), watermark,
      block: () => usageReportEntriesAtWatermark(state, input.reservationId, watermark),
    }, input, this.#verifier);
  }

  async prepare(input: {
    readonly taskId: string;
    readonly jobRunId: string;
    readonly anchorEpoch: number;
    readonly attempt: number;
  }): Promise<{
    readonly lease: SystemJobResourceLease;
    readonly records: readonly LogicalRecord<unknown>[];
  }> {
    if (input.anchorEpoch !== this.#anchorEpoch) {
      throw new TypeError("System job belongs to another anchor epoch");
    }
    const origin: SystemJobReservationOrigin = {
      admissionClass: "scheduler",
      entry: "schedule-trigger",
    };
    const ctx = internalHostContext("reservation.prepareSystemJobRoot", this.#clock());
    const reservationId = systemReservationId(input.jobRunId, input.attempt);
    const workload = { kind: "job", id: input.jobRunId, attempt: input.attempt } as const;
    await this.enqueueRoot(reservationId, workload, origin, ctx);
    const lease = await this.prepareSystemJobRoot({
      workload,
      scopeBinding: {
        kind: "job",
        taskId: input.taskId,
        anchorEpoch: input.anchorEpoch,
      },
      budget: { maxCalls: 1 },
    }, origin, ctx);
    const records = [governorRecord({ t: "reserve", lease })];
    await this.#preflightResolved(records);
    return { lease, records };
  }

  async recover(input: {
    readonly fence: import("@zhixing-ai/core/contracts").SystemJobFence;
  }): Promise<
    | { readonly kind: "reuse"; readonly lease: SystemJobResourceLease }
    | {
        readonly kind: "replace";
        readonly lease: SystemJobResourceLease;
        readonly records: readonly LogicalRecord<unknown>[];
      }
  > {
    const { lease, reuse } = await this.#read((state) => {
      const current = state.reservations.get(input.fence.reservationId);
      if (!current) throw new TypeError("System job fence has no resource reservation");
      const lease = current.lease as SystemJobResourceLease;
      if (current.state === "active" && !this.#leaseIsExpired(state, lease)) return { lease, reuse: true };
      if (current.state !== "active") {
        throw new TypeError("Running system job has a terminal resource reservation");
      }
      return { lease, reuse: false };
    });
    if (reuse) return { kind: "reuse", lease };
    const nextAttempt = input.fence.attempt + 1;
    const prepared = await this.prepare({
      taskId: input.fence.taskId,
      jobRunId: input.fence.jobRunId,
      anchorEpoch: input.fence.anchorEpoch,
      attempt: nextAttempt,
    });
    const preparedRecords = governorRecords(prepared.records, this.#verifier);
    if (preparedRecords.length !== prepared.records.length) {
      throw new TypeError("Prepared system job resources contain a foreign record");
    }
    const records: readonly LogicalRecord<GovernorRecord>[] = [
      governorRecord({ t: "reclaim", reservationId: lease.reservationId }),
      ...preparedRecords,
    ];
    await this.#preflightResolved(records);
    return {
      kind: "replace",
      lease: prepared.lease,
      records,
    };
  }

  terminal(input: {
    readonly lease: SystemJobResourceLease;
    readonly outcome: "committed" | "failed";
  }): readonly LogicalRecord<unknown>[] {
    void input.outcome;
    const records = terminalRecords(input.lease.reservationId, "settle-release");
    this.#preflight(records);
    return records;
  }

  assertActivationRecords(input: {
    readonly previousFence?: import("@zhixing-ai/core/contracts").SystemJobFence;
    readonly fence: import("@zhixing-ai/core/contracts").SystemJobFence;
    readonly records: readonly LogicalRecord<unknown>[];
  } | {
    readonly lease: AssignmentResourceLease;
    readonly records: readonly LogicalRecord<unknown>[];
    readonly acceptedAt?: string;
  }): void {
    if ("lease" in input) {
      const lease = validateReservableResourceLease(input.lease, this.#verifier);
      this.#validateLeaseAcceptance(lease, input.acceptedAt ?? this.#clock());
      assertExactGovernorRecords(
        input.records,
        [governorRecord({ t: "reserve", lease })],
        "Assignment resource activation",
        this.#verifier,
      );
      return;
    }
    const expected = governorRecords(input.records, this.#verifier);
    const reserve = expected.find(
      (record): record is LogicalRecord<Extract<GovernorRecord, { t: "reserve" }>> =>
        record.body.t === "reserve",
    );
    if (!reserve || reserve.body.lease.reservationId !== input.fence.reservationId) {
      throw new TypeError("System job activation lacks its exact reserve record");
    }
    const lease = validateReservableResourceLease(reserve.body.lease, this.#verifier);
    const required: LogicalRecord<GovernorRecord>[] = [];
    if (input.previousFence) {
      required.push(governorRecord({
        t: "reclaim",
        reservationId: input.previousFence.reservationId,
      }));
    }
    required.push(governorRecord({ t: "reserve", lease }));
    assertExactGovernorRecords(
      input.records,
      required,
      "System job resource activation",
      this.#verifier,
    );
  }

  preflightActivationRecords(input: {
    readonly previousFence?: import("@zhixing-ai/core/contracts").SystemJobFence;
    readonly fence: import("@zhixing-ai/core/contracts").SystemJobFence;
    readonly records: readonly LogicalRecord<unknown>[];
  }): void {
    this.assertActivationRecords(input);
    const records = governorRecords(input.records, this.#verifier);
    const reserve = records.find(
      (record): record is LogicalRecord<Extract<GovernorRecord, { t: "reserve" }>> =>
        record.body.t === "reserve",
    );
    if (!reserve) throw new TypeError("System job activation has no reserve record");
    this.#assertCurrentCandidate(
      validateReservableResourceLease(reserve.body.lease, this.#verifier),
    );
    this.#preflight(records);
  }

  preflightTerminalRecords(input: {
    readonly fence: import("@zhixing-ai/core/contracts").SystemJobFence;
    readonly outcome: "committed" | "failed";
    readonly records: readonly LogicalRecord<unknown>[];
  }): void {
    this.assertTerminalRecords(input);
    this.#preflight(governorRecords(input.records, this.#verifier));
  }

  assertTerminalRecords(input: {
    readonly fence: import("@zhixing-ai/core/contracts").SystemJobFence;
    readonly outcome: "committed" | "failed";
    readonly records: readonly LogicalRecord<unknown>[];
  } | {
    readonly reservationId: string;
    readonly mode: "settle-release" | "release" | "reclaim";
    readonly records: readonly LogicalRecord<unknown>[];
  }): void {
    if ("reservationId" in input) {
      assertAssignmentTerminalEvidence(input, this.#verifier);
      return;
    }
    void input.outcome;
    assertExactGovernorRecords(
      input.records,
      terminalRecords(input.fence.reservationId, "settle-release"),
      "System job resource terminal",
      this.#verifier,
    );
  }

  /** 整份逻辑状态（诊断与用例用）。 */
  async snapshot(): Promise<GovernorProjection> {
    return this.#store.snapshot();
  }

  /** 异步入口的预检：缺键在锁外装入后重做。 */
  async #preflightResolved(entries: readonly LogicalRecord<GovernorRecord>[]): Promise<void> {
    this.#session ??= await this.#store.session();
    await this.#session.resolve((state) => this.#preflight(entries, state));
  }

  #preflight(entries: readonly LogicalRecord<GovernorRecord>[], state: GovernorProjection = this.#currentState()): void {
    requireGovernorRecordNeeds(state, entries);
    let candidate = cloneGovernorProjection(state);
    for (const entry of entries) {
      if (entry.stream !== GOVERNOR_STREAM) {
        throw new TypeError("Anchor governor transaction contains a foreign stream");
      }
      candidate = applyGovernorRecord(candidate, entry.body, this.#verifier);
    }
  }

  async #acquireImmediateRoot(
    reservationId: string,
    admissionClass: AdmissionClass,
    matches: (lease: ImmediateRootResourceLease) => boolean,
    create: () => ImmediateRootResourceLease,
  ): Promise<ImmediateRootResourceLease> {
    return this.#transact<ImmediateRootResourceLease>((state) => {
      const existing = state.reservations.get(reservationId);
      if (existing) {
        if (
          existing.depth !== 0 ||
          existing.lease.admissionClass !== admissionClass ||
          existing.lease.workload.kind !== "control" ||
          !matches(existing.lease as ImmediateRootResourceLease)
        ) {
          throw new TypeError("Immediate resource retry changed its frozen request");
        }
        if (existing.state !== "active") {
          throw new ImmediateRootReplayTerminalError({
            kind: "reservation",
            state: existing.state,
            lease: structuredClone(existing.lease as ImmediateRootResourceLease),
          });
        }
        return { kind: "return", value: existing.lease as ImmediateRootResourceLease };
      }
      if (state.queued.get(reservationId) !== admissionClass) {
        throw new TypeError("Immediate resource root is not durably queued");
      }
      const selected = selectFairReservation(
        state,
        new Set(this.#candidates.keys()),
        new Set(this.#candidateWaiters.keys()),
      );
      if (
        selected?.reservationId !== reservationId ||
        selected.admissionClass !== admissionClass
      ) {
        throw new ResourceAdmissionPendingError(reservationId);
      }
      const lease = create();
      this.#validateLeaseAcceptance(lease, this.#clock());
      return {
        kind: "append",
        entries: [governorRecord({ t: "reserve", lease })],
        value: lease,
      };
    });
  }

  async #terminal(lease: ResourceLease, kind: "settle" | "release" | "reclaim"): Promise<void> {
    const validated = (await verifyProtocolStep(() => validateReservableResourceLease(lease, this.#verifier)));
    await this.#transact<void>((state) => {
      const current = state.reservations.get(validated.reservationId);
      if (!current || canonicalize(current.lease) !== canonicalize(validated)) {
        throw new TypeError("Resource terminal action has no matching durable lease");
      }
      const target = kind === "settle" ? "settled" : kind === "release" ? "released" : "reclaimed";
      if (current.state === target) return { kind: "return", value: undefined };
      return {
        kind: "append",
        entries: [governorRecord({ t: kind, reservationId: validated.reservationId })],
        value: undefined,
      };
    });
  }

  async #prepareCandidate<Lease extends RootResourceCandidate>(
    reservationId: string,
    admissionClass: AdmissionClass,
    matches: (lease: RootResourceCandidate) => boolean,
    create: () => Lease,
  ): Promise<Lease> {
    return this.#operations.run(async () => {
      await this.#refreshSession();
      await this.#pruneCandidatesResolved();
      const decision = await this.#session!.resolve((state) => {
        const active = state.reservations.get(reservationId);
        if (active) {
          if (
            active.depth !== 0 ||
            active.state !== "active" ||
            active.lease.admissionClass !== admissionClass ||
            !matches(active.lease as RootResourceCandidate)
          ) {
            throw new TypeError("Resource candidate retry changed its frozen request");
          }
          return { kind: "active" as const, lease: active.lease as Lease };
        }
        if (state.queued.get(reservationId) !== admissionClass) {
          throw new TypeError("Resource candidate is not durably queued");
        }
        const occupied = this.#candidates.get(admissionClass);
        if (occupied) return { kind: "occupied" as const, occupied };
        return { kind: "select" as const, selected: selectFairReservation(
          state,
          new Set(this.#candidates.keys()),
          new Set(this.#candidateWaiters.keys()),
        ) };
      });
      if (decision.kind === "active") return decision.lease;
      if (decision.kind === "occupied") {
        const occupied = decision.occupied;
        if (occupied.lease.reservationId !== reservationId) {
          throw new ResourceAdmissionPendingError(reservationId);
        }
        if (!matches(occupied.lease)) {
          throw new TypeError("Resource candidate retry changed its frozen request");
        }
        return occupied.lease as Lease;
      }
      const selected = decision.selected;
      if (
        selected?.reservationId !== reservationId ||
        selected.admissionClass !== admissionClass
      ) {
        throw new ResourceAdmissionPendingError(reservationId);
      }
      const lease = create();
      this.#candidates.set(admissionClass, {
        lease,
        expiresAt: this.#monotonicClock() + this.#candidateTtlMs,
      });
      return lease;
    });
  }

  async #waitForCandidate<Lease>(
    reservationId: string,
    ctx: AuthorityCallContext,
    attempt: () => Promise<Lease>,
  ): Promise<Lease> {
    this.#candidateWaiters.set(reservationId, (this.#candidateWaiters.get(reservationId) ?? 0) + 1);
    try {
      // 整次候选等待记一个阶段：等待期内每次尝试的授权工作都带它的引用，按来源分开（只观测）
      return await observeLogPhase(this.#records, "resource-governor.candidate-wait", () => waitForResourceAdmissionCandidate({
        attempt,
        isPending: (error) => error instanceof ResourceAdmissionPendingError,
        deadline: deadlineFromContext(
          ctx,
          this.#clock(),
          this.#monotonicClock(),
        ),
        monotonicClock: this.#monotonicClock,
        onDeadline: () => {
          throw new ResourceAdmissionDeferredError(reservationId);
        },
      }));
    } finally {
      const remaining = (this.#candidateWaiters.get(reservationId) ?? 1) - 1;
      if (remaining > 0) this.#candidateWaiters.set(reservationId, remaining);
      else this.#candidateWaiters.delete(reservationId);
    }
  }

  #assertCurrentCandidate(
    lease: ResourceLease,
    state: GovernorProjection = this.#currentState(),
  ): void {
    const previous = this.#candidates.get(lease.admissionClass);
    this.#pruneCandidates();
    if (state.queued.get(lease.reservationId) !== lease.admissionClass) {
      if (previous?.lease.reservationId === lease.reservationId && previous.lease.digest === lease.digest) {
        throw new ResourceCandidateStaleError(lease.reservationId, "dequeued");
      }
      throw new TypeError("Resource reservation is not queued in its admission class");
    }
    const candidate = this.#candidates.get(lease.admissionClass);
    if (
      !candidate ||
      candidate.lease.reservationId !== lease.reservationId ||
      candidate.lease.digest !== lease.digest
    ) {
      throw new ResourceCandidateStaleError(lease.reservationId,
        previous?.lease.digest === lease.digest && previous.expiresAt <= this.#monotonicClock()
          ? "expired" : candidate ? "replaced" : "unavailable");
    }
  }

  /** 按会话状态精确清理内存里的候选与期限；判定所需的键在锁外装入。 */
  async #pruneCandidatesResolved(): Promise<void> {
    const session = this.#session;
    if (!session) return;
    await session.resolve((state) => this.#pruneCandidates(state));
  }

  #pruneCandidates(resolved?: GovernorProjection): void {
    const state = this.#session?.state;
    const now = this.#monotonicClock();
    // 给了已装入的状态就按它精确判定（缺键抛出待装入）；否则只按已装入的键判定
    const queuedClass = (reservationId: string) => resolved
      ? { known: true, value: resolved.queued.get(reservationId) }
      : state?.peekQueued(reservationId);
    for (const [admissionClass, candidate] of this.#candidates) {
      const queued = queuedClass(candidate.lease.reservationId);
      if (candidate.expiresAt <= now || (queued?.known === true && queued.value !== admissionClass)) {
        this.#candidates.delete(admissionClass);
      }
    }
    const ended = (reservationId: string) => {
      const reservation = resolved
        ? { known: true, value: resolved.reservations.get(reservationId) }
        : state?.peekReservation(reservationId);
      return reservation?.known === true &&
        (!reservation.value || (reservation.value.state !== "active" && reservation.value.state !== "settled"));
    };
    for (const reservationId of this.#leaseDeadlines.keys()) {
      if (ended(reservationId)) this.#leaseDeadlines.delete(reservationId);
    }
    for (const [capId, deadline] of this.#capabilityDeadlines) {
      if (ended(deadline.rootReservationId)) this.#capabilityDeadlines.delete(capId);
    }
  }

  async #dequeue(
    workload: RootResourceWorkload,
    reason: Extract<GovernorRecord, { t: "dequeue" }>["reason"],
  ): Promise<void> {
    await this.#transact<void>((state) => {
      const workloadKey = rootResourceWorkloadKey(workload);
      if (hasActiveRootForWorkload(state, workloadKey)) {
        return { kind: "return", value: undefined };
      }
      const existing = state.dequeued.get(workloadKey);
      if (existing !== undefined) {
        if (existing !== reason) {
          throw new TypeError("Resource workload was dequeued for another reason");
        }
        return { kind: "return", value: undefined };
      }
      return {
        kind: "append",
        entries: [governorRecord({
          t: "dequeue",
          workload: structuredClone(workload),
          reason,
        })],
        value: undefined,
      };
    });
  }

  #signLease(input: Omit<ResourceLease, "digest" | "issuedAt" | "expiry" | "signature" | "v"> & {
    readonly expiry?: string;
    readonly activation?: unknown;
  }): ResourceLease {
    const issuedAt = canonicalTime(this.#clock(), "Resource lease issue time");
    const expiry = input.expiry ?? new Date(Date.parse(issuedAt) + this.#leaseTtlMs).toISOString();
    const payload = {
      v: 1 as const,
      ...input,
      issuedAt,
      expiry,
    };
    const withDigest = {
      ...payload,
      digest: protocolDigest("ResourceLease", 1, payload),
    };
    return {
      ...withDigest,
      signature: this.#signer.sign("ResourceLease", 1, withDigest),
    } as ResourceLease;
  }

  /** 取新会话后在锁外做只读判断，缺什么装什么。 */
  async #read<Value>(operation: (state: GovernorProjection) => Value): Promise<Value> {
    await this.#refreshSession();
    return this.#session!.resolve(operation);
  }

  /** 同步判断所用的当前会话状态；缺键时抛出可在锁外准备的待装入。 */
  #currentState(): GovernorProjection {
    this.#session ??= this.#store.sessionAt(governorRetentionCutoff(this.#clock()));
    return this.#session.state;
  }

  /** 没有新调控信封时沿用已装入的会话，否则取新会话。 */
  async #refreshSession(): Promise<void> {
    this.#session = await this.#store.refresh(this.#session);
  }

  async #withAuthorizedResourceCall<Value>(
    lease: ResourceLease,
    ctx: AuthorityCallContext,
    // 一次决定涉及多项资源动作时（如结算并释放），每一项都按原规则单独授权
    methodOrMethods: AuthorizedResourceMethod | readonly AuthorizedResourceMethod[],
    decide: (
      state: GovernorProjection,
    ) =>
      | { readonly kind: "return"; readonly value: Value }
      | {
          readonly kind: "append";
          readonly entries: readonly LogicalRecord<GovernorRecord>[];
          readonly value: Value;
        },
  ): Promise<Value> {
    const methods: readonly AuthorizedResourceMethod[] = typeof methodOrMethods === "string" ? [methodOrMethods] : methodOrMethods;
    return this.#operations.run(async () => {
      await this.#refreshSession();
      const session = this.#session!;
      for (const method of methods) this.#guard.assert(ctx.principal, method);
      const { reservation, root } = await session.resolve((state) => {
        const reservation = state.reservations.get(lease.reservationId);
        return { reservation, root: reservation && state.reservations.get(reservation.rootReservationId) };
      });
      const assignmentRoot = root &&
        "activation" in root.lease &&
        root.lease.activation.kind === "assignment";
      let activation:
        | {
            readonly acceptedCapIds: ReadonlySet<string>;
            readonly activeCapIds: ReadonlySet<string>;
            readonly acceptedAt: string;
          }
        | undefined;
      if (assignmentRoot && ctx.principal.kind !== "assignment") {
        throw new TypeError("Assignment resource calls require the activated assignment principal");
      }
      if (ctx.principal.kind === "assignment") {
        if (!reservation || !assignmentRoot) {
          throw new TypeError("Assignment resource call has no durable root activation");
        }
        activation = await this.#assignedCapabilityActivation(
          root.lease as AssignmentResourceLease,
        );
        const acceptedCapIds = activation.acceptedCapIds;
        for (const method of methods) {
          (await verifyProtocolStep(() => assertAcceptedResourceCapabilityBinding({
            context: ctx,
            method,
            rootLease: root.lease as AssignmentResourceLease,
            acceptedCapIds,
            verifier: this.#verifier,
          })));
        }
      }
      const preview = await session.resolve(decide);
      if (preview.kind === "return") return preview.value;
      await session.resolve((state) => this.#assertLeaseDeadline(state, lease, ctx.deadlineAt));
      if (ctx.principal.kind === "assignment") {
        if (!root || !activation) {
          throw new Error("Assignment resource root disappeared during authorization");
        }
        const rootLease = root.lease as AssignmentResourceLease;
        for (const method of methods) {
          (await verifyProtocolStep(() => assertActivatedResourceCapability({
            context: ctx,
            method,
            rootLease,
            activeCapIds: activation.activeCapIds,
            verifier: this.#verifier,
            now: activation.acceptedAt,
          })));
        }
        this.#assertCapabilityDeadline(
          ctx.principal.capability,
          activation.acceptedAt,
          rootLease.reservationId,
        );
      }
      return this.#transactUnlocked(decide);
    });
  }

  async #assignedCapabilityActivation(
    lease: AssignmentResourceLease,
  ): Promise<{
    readonly acceptedCapIds: ReadonlySet<string>;
    readonly activeCapIds: ReadonlySet<string>;
    readonly acceptedAt: string;
  }> {
    const assignmentId = lease.activation.assignmentId;
    const scope = lease.scopeBinding;
    const stream = scope.kind === "conversation"
      ? `run:${scope.conversationId}`
      : scope.kind === "job"
        ? `job:${scope.taskId}`
        : undefined;
    if (!stream) {
      throw new TypeError("Assignment resource root has an invalid authority scope");
    }
    // 按 (流, assignment, 执行方, 预留) 精确读取最后一次授予与其后的撤销，不读整条会话/作业流
    const activation = await readCapabilityActivation(this.#activations, {
      stream, assignmentId, executorId: lease.audience.executorId!, reservationId: lease.reservationId,
    });
    if (!activation) {
      throw new TypeError("Assignment resource capability has no durable assigned activation");
    }
    return {
      acceptedCapIds: new Set(activation.capIds),
      activeCapIds: new Set(activation.capIds.filter((capId) => !activation.revoked.has(capId))),
      acceptedAt: activation.acceptedAt,
    };
  }

  #assertCapabilityDeadline(
    capability: AuthorityCapability,
    acceptedAt: string,
    rootReservationId: string,
  ): void {
    const identity = canonicalize(capability);
    const existing = this.#capabilityDeadlines.get(capability.capId);
    if (existing?.identity === identity) {
      if (this.#monotonicClock() >= existing.deadline) {
        throw new TypeError("Assignment resource capability is expired");
      }
      return;
    }
    const now = Date.parse(canonicalTime(this.#clock(), "Resource capability local clock"));
    const accepted = Date.parse(
      canonicalTime(acceptedAt, "Resource capability acceptance time"),
    );
    if (now < accepted) {
      throw new TypeError("Resource capability clock precedes durable activation");
    }
    const validForMs = acceptedRemoteIntervalRemainingMs({
      issuedAt: capability.issuedAt,
      expiry: capability.expiry,
      acceptedAt,
      maxTtlMs: MAX_LEASE_TTL_MS,
    });
    const remaining = validForMs - (now - accepted);
    if (remaining <= 0) {
      throw new TypeError("Assignment resource capability is expired");
    }
    this.#capabilityDeadlines.set(capability.capId, {
      identity,
      deadline: this.#monotonicClock() + remaining,
      rootReservationId,
    });
  }

  #validateLeaseAcceptance(lease: ResourceLease, acceptedAt: string): number {
    return acceptedRemoteIntervalRemainingMs({
      issuedAt: lease.issuedAt,
      expiry: lease.expiry,
      acceptedAt,
      maxTtlMs: MAX_LEASE_TTL_MS,
    });
  }

  #rememberLeaseDeadline(state: GovernorProjection, lease: ResourceLease): void {
    const existing = this.#leaseDeadlines.get(lease.reservationId);
    if (existing?.digest === lease.digest) return;
    const acceptance = state.leaseAcceptances.get(lease.reservationId);
    if (!acceptance || acceptance.leaseDigest !== lease.digest) {
      throw new TypeError("Resource lease has no durable acceptance time");
    }
    const now = Date.parse(canonicalTime(this.#clock(), "Resource governor local clock"));
    const acceptedAt = Date.parse(
      canonicalTime(acceptance.acceptedAt, "Resource lease acceptance time"),
    );
    if (now < acceptedAt) {
      throw new TypeError("Resource governor clock precedes durable lease acceptance");
    }
    const remaining = acceptance.validForMs - (now - acceptedAt);
    if (remaining <= 0) {
      throw new TypeError("Resource lease expired after durable acceptance");
    }
    this.#leaseDeadlines.set(lease.reservationId, {
      digest: lease.digest,
      deadline: this.#monotonicClock() + remaining,
    });
  }

  #assertLeaseDeadline(
    state: GovernorProjection,
    lease: ResourceLease,
    callDeadlineAt: string,
  ): void {
    this.#rememberLeaseDeadline(state, lease);
    const accepted = this.#leaseDeadlines.get(lease.reservationId)!;
    if (accepted.digest !== lease.digest || this.#monotonicClock() >= accepted.deadline) {
      throw new TypeError("Resource lease is expired or replaced");
    }
    if (
      Date.parse(canonicalTime(callDeadlineAt, "Resource call deadline")) >
      Date.parse(canonicalTime(lease.expiry, "Resource lease expiry"))
    ) {
      throw new TypeError("Resource call deadline exceeds lease expiry");
    }
  }

  #leaseIsExpired(state: GovernorProjection, lease: ResourceLease): boolean {
    try {
      this.#rememberLeaseDeadline(state, lease);
    } catch (error) {
      // 缺键不是“已过期”：交给调用方装入后重做
      if (error instanceof GovernorStateRequired) throw error;
      return true;
    }
    return this.#monotonicClock() >= this.#leaseDeadlines.get(lease.reservationId)!.deadline;
  }

  async #transact<Value>(
    decide: (state: GovernorProjection) => GovernorDecision<Value>,
  ): Promise<Value> {
    return this.#operations.run(() => this.#transactUnlocked(decide));
  }

  /** 在按键持久投影事务里决定；追加的记录在同一事务里先按同一归约在工作集上验证。 */
  async #transactUnlocked<Value>(
    decide: (state: GovernorProjection) => GovernorDecision<Value>,
  ): Promise<Value> {
    this.#session ??= await this.#store.session();
    const value = await this.#store.transact(this.#session, decide);
    await this.#pruneCandidatesResolved();
    return value;
  }
}

export class ResourceAdmissionPendingError extends Error {
  constructor(readonly reservationId: string) {
    super(`Resource reservation ${reservationId} is waiting for fair admission`);
    this.name = "ResourceAdmissionPendingError";
  }
}

/** An authenticated lease no longer owns the ephemeral fair-admission slot.
 * Re-derive through prepare; this does not authorize activation or extend TTL. */
export class ResourceCandidateStaleError extends Error {
  constructor(readonly reservationId: string,
    readonly reason: "expired" | "dequeued" | "replaced" | "unavailable") {
    super(`Resource activation candidate is ${reason}`);
    this.name = "ResourceCandidateStaleError";
  }
}

export class ResourceAdmissionExpiredError extends Error {
  constructor(readonly reservationId: string) {
    super(`Resource reservation ${reservationId} expired while waiting for admission`);
    this.name = "ResourceAdmissionExpiredError";
  }
}

export function assignmentReservationId(assignmentId: string): string {
  return `reservation:${requireIdentifier(assignmentId, "Assignment id")}`;
}

export function governorRecord(body: GovernorRecord): LogicalRecord<GovernorRecord> {
  return { stream: GOVERNOR_STREAM, body: structuredClone(body) };
}

function terminalDecision(
  state: GovernorProjection,
  lease: ResourceLease,
  kind: "settle" | "release",
):
  | { readonly kind: "return"; readonly value: undefined }
  | {
      readonly kind: "append";
      readonly entries: readonly LogicalRecord<GovernorRecord>[];
      readonly value: undefined;
    } {
  const current = state.reservations.get(lease.reservationId);
  if (!current || canonicalize(current.lease) !== canonicalize(lease)) {
    throw new TypeError("Resource terminal has no matching durable lease");
  }
  if (kind === "settle" && current.settled) {
    return { kind: "return", value: undefined };
  }
  if (kind === "release" && current.state === "released") {
    return { kind: "return", value: undefined };
  }
  if (
    (kind === "settle" && current.state !== "active") ||
    (kind === "release" && current.state !== "active" && current.state !== "settled")
  ) {
    throw new TypeError("Resource terminal conflicts with its durable state");
  }
  const conservativeUsage = kind === "settle"
    ? conservativeUsageConsumptionRecords(
        state,
        current.depth === 0
          ? { rootReservationIds: new Set([current.rootReservationId]) }
          : { reservationIds: new Set([lease.reservationId]) },
      )
    : [];
  return {
    kind: "append",
    entries: [
      ...conservativeUsage.map(governorRecord),
      governorRecord({ t: kind, reservationId: lease.reservationId }),
    ],
    value: undefined,
  };
}

function terminalRecords(
  reservationId: string,
  mode: "settle-release" | "release" | "reclaim",
): readonly LogicalRecord<GovernorRecord>[] {
  requireIdentifier(reservationId, "Terminal reservationId");
  if (mode === "settle-release") {
    return [
      governorRecord({ t: "settle", reservationId }),
      governorRecord({ t: "release", reservationId }),
    ];
  }
  return [governorRecord({ t: mode, reservationId })];
}

function assertExactGovernorRecords(
  records: readonly LogicalRecord<unknown>[],
  expected: readonly LogicalRecord<GovernorRecord>[],
  label: string,
  verifier: ProtocolSignatureVerifier,
): void {
  const actual = governorRecords(records, verifier);
  if (canonicalize(actual) !== canonicalize(expected)) {
    throw new TypeError(`${label} records are incomplete or conflicting`);
  }
}

function governorRecords(
  records: readonly LogicalRecord<unknown>[],
  verifier: ProtocolSignatureVerifier,
): LogicalRecord<GovernorRecord>[] {
  return records
    .filter((record) => record.stream === GOVERNOR_STREAM)
    .map((record) => ({
      ...record,
      body: validateGovernorRecord(record.body, verifier),
    }));
}

function assertUsageReportWorkload(
  lease: ResourceLease,
  report: UsageReport,
): void {
  if (report.workloadRef.kind === "assignment") {
    const activation = (lease as ResourceLease & {
      readonly activation?: { readonly kind: string; readonly assignmentId?: string };
    }).activation;
    if (
      activation?.kind !== "assignment" ||
      activation.assignmentId !== report.workloadRef.assignmentId
    ) {
      throw new TypeError("Usage report does not bind the activated assignment");
    }
    return;
  }
  if (
    lease.workload.kind !== "evidence" ||
    lease.workload.id !== report.workloadRef.requestId
  ) {
    throw new TypeError("Usage report does not bind the evidence workload");
  }
}

/** 水位所在那一段（每段至多 256 条）的起始序号。 */
function usageBlockStart(watermark: number): number {
  return Math.floor((watermark - 1) / 256) * 256 + 1;
}

function usageReportEntriesAtWatermark(state: GovernorProjection, reservationId: string, watermark: number): UsageReport["usages"] {
  const fromUsageSeq = usageBlockStart(watermark);
  // 至多 256 条的一段，经按根与序号排序的索引读取
  const usages = consumedUsageBlock(state, reservationId, fromUsageSeq, watermark)
    .map(([usageId, entry]) => ({
      usageSeq: entry.usageSeq,
      reservationId: entry.reservationId,
      usageId,
      ...(entry.usage.tokens === 0 ? {} : { tokens: entry.usage.tokens }),
      ...(entry.usage.calls === 0 ? {} : { calls: entry.usage.calls }),
      ...(entry.usage.costMinor === 0 ? {} : { costMinor: entry.usage.costMinor }),
    }));
  return usages;
}

function childReservationId(
  parentId: string,
  workload: ChildResourceLease["workload"],
): string {
  return `reservation:${protocolDigest("ChildResourceReservation", 1, {
    parentId,
    workload,
  }).slice("sha256:".length)}`;
}

function immediateReservationId(workload: ImmediateRootWorkload): string {
  return `reservation:${protocolDigest("ImmediateResourceReservation", 1, workload).slice("sha256:".length)}`;
}

function systemReservationId(jobRunId: string, attempt: number): string {
  return `reservation:${protocolDigest("SystemJobResourceReservation", 1, {
    jobRunId,
    attempt,
  }).slice("sha256:".length)}`;
}

function internalHostContext(method: AuthorityPortMethodId, now: string): AuthorityCallContext {
  return {
    principal: { kind: "host", component: "resource-governor" },
    requestId: `resource:${protocolDigest("ResourceHostRequest", 1, { method, now }).slice(7)}`,
    deadlineAt: new Date(Date.parse(now) + 60_000).toISOString(),
  };
}

function canonicalTime(value: string, label: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== value) {
    throw new TypeError(`${label} must be a canonical ISO timestamp`);
  }
  return value;
}

function deadlineFromContext(
  ctx: AuthorityCallContext,
  now: string,
  monotonicNow: number,
): number {
  const nowAt = Date.parse(canonicalTime(now, "Resource admission time"));
  const deadlineAt = Date.parse(canonicalTime(ctx.deadlineAt, "Resource admission deadline"));
  return monotonicNow + Math.max(0, deadlineAt - nowAt);
}

function requirePositive(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) {
    throw new TypeError(`${label} must be a positive safe integer`);
  }
  return Number(value);
}

function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256 || /[\0\r\n]/u.test(value)) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}
