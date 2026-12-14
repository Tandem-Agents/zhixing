import type { ToolOutputRequest } from "@zhixing-ai/core/contracts";
import { readCommittedToolOutput } from "./committed-tool-output.js";
import type { IEventBus } from "@zhixing-ai/core";
import type { SchedulerFacade, SchedulerEventMap, SystemHandler } from "@zhixing-ai/core/scheduler";
import type { PermissionRule } from "@zhixing-ai/core/security";
import { jobRunTrustScopeInput, type ExecutionTrustScopeInput } from "@zhixing-ai/core/trust-administration";
import { LocalSchedulerFacade } from "@zhixing-ai/core/scheduler";
import {
  ScheduleApplicationService,
  ScheduleManagementApplicationService,
  ScheduleRuntimeApplicationService,
  type ScheduleApplication,
  type ScheduleManagementApplication,
  type ScheduleManagementRepository,
  type ScheduleManualExecutionPort,
  type ScheduleLifecycleMechanismPort,
  type ScheduleRuntimeProjectionPort,
} from "@zhixing-ai/core/scheduler/application";
import type {
  AuthorityCallContext,
  DataPlaneTicket,
  ExecutionRef,
  JobOccurrence,
  JobExecutionInstruction,
  OwnerControlGrant,
  RunExecutorPort,
  TaskDefinition,
} from "@zhixing-ai/core/contracts";
import {
  MAX_CONTROL_LEASE_TTL_MS,
  hasCurrentRuntime,
  dispatchEnvelopeDigest,
  ownerControlRequestDigest,
  protocolDigest,
} from "@zhixing-ai/core/protocol";
import {
  AnchorScheduler,
} from "@zhixing-ai/owner-kernel/scheduler-authority";
import {
  AnchorSchedulerGlobalStateAdapter,
  AnchorSchedulerProductPort,
} from "@zhixing-ai/owner-kernel/scheduler-global-state";
import { JobAssignmentAuthority } from "@zhixing-ai/owner-kernel/job-assignment-authority";
import { SchedulerJobCommitParticipant } from "@zhixing-ai/owner-kernel/scheduler-job-commit";
import {
  SchedulerConversationMutationPublisher,
} from "@zhixing-ai/owner-kernel/scheduler-conversation-publisher";
import {
  GlobalMutationCommitCoordinator,
  listCurrentScheduleTaskIds,
} from "@zhixing-ai/owner-kernel/global-mutation-commit-coordinator";
import { findJobTaskForRun, openJobTaskIds } from "@zhixing-ai/owner-kernel/job-run-state-index";
import { SchedulerUserNoticeJournal } from "@zhixing-ai/owner-kernel/scheduler-user-notices";
import {
  DeferredGlobalIntentAnchorReviewService,
} from "@zhixing-ai/owner-kernel/deferred-global-intent-review";
import { DeferredGlobalIntentRepository } from "@zhixing-ai/owner-kernel/deferred-global-intents";
import { assignmentReservationId } from "@zhixing-ai/owner-kernel/resource-governor";
import {
  InProcessJobDispatcher,
  JobJournal,
  registerJobJournalProjection,
  type JobIngressAuthorizer,
  type JobLifecycleEvent,
  type PendingJobDispatch,
  type SystemJobHandler,
  type JobTrustSedimentPort,
} from "@zhixing-ai/owner-kernel/job-assignment";
import {
  type AssignmentSubmissionAuthorizer,
  type InProcessDispatchContextFactory,
} from "@zhixing-ai/owner-kernel/conversation-assignment";
import { type ConfirmationHub } from "@zhixing-ai/owner-kernel/confirmation-hub";
import type { AuthorityRuntimeStack } from "../setup-delivery.js";
import type {
  JobRelayObligationDirectory,
  JobRelayOpening,
} from "./channel-interaction-coordinator.js";
import type { ConversationProtocolRuntime } from "./conversation-protocol-runtime.js";
import type { ExecutorJobOwner } from "./executor-job-owner.js";
import type { JobStatusDirectory } from "./job-status-directory.js";
import type { MeshRuntimeAssembly } from "./mesh-runtime-assembly.js";
import {
  ManualJobSurfaceLifecycle,
  type ManualJobSurfaceSession,
} from "./manual-job-surface-lifecycle.js";
import { SchedulerCapabilityGapError } from "./scheduler-capability-gap.js";
import {
  PostAdoptionReviewCoordinator,
  type PostAdoptionReviewPort,
} from "./post-adoption-review.js";
import {
  assignmentSubmissionContext,
  createAssignmentSubmissionAuthorizer,
} from "./assignment-worker-obligations.js";

const OWNER_CONTEXT_RENEWAL_MS = Math.floor(MAX_CONTROL_LEASE_TTL_MS / 3);
const TERMINAL_JOB_STATES = new Set([
  "committed",
  "cancelled",
  "failed",
  "expired",
  "missed",
] as const);

export interface AnchorSchedulerRuntimeOptions {
  readonly authority: AuthorityRuntimeStack;
  readonly protocol: ConversationProtocolRuntime;
  readonly localExecutor?: RunExecutorPort;
  readonly createLocalCancellationSubmission?: (
    journal: JobJournal,
  ) => {
    submitCancellation(
      assignmentId: string,
      ctx: AuthorityCallContext,
    ): Promise<boolean>;
  };
  readonly eventBus: IEventBus<SchedulerEventMap>;
  readonly jobStatus: JobStatusDirectory;
  readonly jobRelays: JobRelayObligationDirectory;
  readonly openManualJobSurface: (input: {
    readonly executorId: string;
    readonly assignmentId: string;
    readonly ref: Extract<ExecutionRef, { readonly execution: "job" }>;
    readonly ticket: DataPlaneTicket;
    readonly surfacePrincipal: string;
  }) => Promise<ManualJobSurfaceSession>;
  readonly localJobOwner?: ExecutorJobOwner;
  readonly mesh: MeshRuntimeAssembly | undefined;
  readonly capabilities: () => {
    readonly tools: readonly string[];
    readonly mcpServers: readonly string[];
  };
  readonly systemHandlers: ReadonlyMap<string, SystemHandler>;
  readonly systemTasks: NonNullable<
    import("@zhixing-ai/owner-kernel/scheduler-authority").AnchorSchedulerOptions["systemTasks"]
  >;
  readonly now?: () => Date;
  readonly onError?: (error: Error) => void;
  /** job 镜像里的信任沉淀交规则权威接纳；只在规则权威所在的锚点宿主装配。 */
  readonly trustSediments?: JobTrustSedimentPort;
  readonly trustRuleHits?: import("@zhixing-ai/owner-kernel/conversation-assignment").TrustRuleHitPort;
  /** job 派发冻结快照的规则：范围按 jobRunTrustScopeInput 推导，内置规则随签发的工具集合。 */
  readonly jobPermissionRules?: (input: {
    readonly scope: ExecutionTrustScopeInput;
    readonly tools: readonly string[];
  }) => readonly PermissionRule[];
}

/**
 * Concrete Schedule mechanism plus the physical Authority generation captured
 * when the Host constructed it. The generation never crosses the domain port.
 */
export interface AnchorScheduleLifecycleMechanism
  extends ScheduleLifecycleMechanismPort {
  readonly installedAnchorEpoch: number;
}

/**
 * Host-owned slot for the one concrete Anchor Schedule mechanism. Schedule
 * owns lifecycle semantics; this boundary alone compares physical generations
 * and keeps the exact installed instance aligned with those lifecycle calls.
 */
export class AnchorSchedulerHostLifecycle {
  #current: AnchorSchedulerRuntime | undefined;
  #product: AnchorSchedulerProductPort | undefined;
  #bindingRelease: (() => void) | undefined;
  #publicationRelease: (() => void) | undefined;
  #closed = false;
  #stopPromise: Promise<void> | undefined;
  readonly #postAdoptionReviewCoordinator: PostAdoptionReviewCoordinator;
  readonly application: ScheduleApplication;
  readonly management: ScheduleManagementApplication;
  readonly facade: SchedulerFacade;
  readonly postAdoptionReview: PostAdoptionReviewPort;

  constructor(input: Readonly<{
    confirmationHub: ConfirmationHub;
    workingDirectory: string;
  }>) {
    const runtimeProjection: ScheduleRuntimeProjectionPort = {
      snapshot: () => this.#requireProduct().snapshot(),
      onSignal: (handler) => this.#requireProduct().onSignal(handler),
    };
    Object.freeze(runtimeProjection);
    const runtimeApplication = new ScheduleRuntimeApplicationService(
      runtimeProjection,
    );
    this.application = new ScheduleApplicationService(runtimeApplication);
    const repository: ScheduleManagementRepository = {
      list: () => this.#requireProduct().list(),
      find: (taskId) => this.#requireProduct().find(taskId),
      commitCreate: (command) => this.#requireProduct().commitCreate(command),
      commitUpdate: (command) => this.#requireProduct().commitUpdate(command),
      commitDelete: (command) => this.#requireProduct().commitDelete(command),
    };
    Object.freeze(repository);
    const manualExecution: ScheduleManualExecutionPort = {
      run: (command) => this.#requireProduct().run(command),
      abort: (command) => this.#requireProduct().abort(command),
      verifyWriterStop: (command) => this.#requireProduct().verifyWriterStop(command),
    };
    Object.freeze(manualExecution);
    this.management = new ScheduleManagementApplicationService(
      repository,
      manualExecution,
    );
    this.facade = new LocalSchedulerFacade(this.management, this.application);
    this.#postAdoptionReviewCoordinator = new PostAdoptionReviewCoordinator({
      review: {
        list: (conversationId, context) =>
          this.#currentReview().list(conversationId, context),
        decide: (intentId, decision, context) =>
          this.#currentReview().decide(intentId, decision, context),
      },
      hub: input.confirmationHub,
      workingDirectory: input.workingDirectory,
    });
    this.postAdoptionReview = Object.freeze({
      reviewAfterAdoption: (conversationId: string) =>
        this.#postAdoptionReviewCoordinator.reviewAfterAdoption(conversationId),
      reviewForSurface: (
        request: Parameters<PostAdoptionReviewPort["reviewForSurface"]>[0],
      ) =>
        this.#postAdoptionReviewCoordinator.reviewForSurface(request),
    });
  }

  async installInitial(input: Readonly<{
    mechanism: AnchorSchedulerRuntime;
    prepare: (mechanism: AnchorSchedulerRuntime) => Promise<void>;
    bind: (mechanism: AnchorSchedulerRuntime) => () => void;
    publish: (
      mechanism: AnchorSchedulerRuntime,
      globalState: AnchorSchedulerGlobalStateAdapter,
    ) => () => void;
    activate: (mechanism: AnchorSchedulerRuntime) => void;
    resume: (mechanism: AnchorSchedulerRuntime) => Promise<void>;
  }>): Promise<void> {
    if (this.#closed) throw new Error("Anchor Schedule generation owner is closed");
    if (this.#current) {
      throw new Error("Anchor Schedule runtime generation is already installed");
    }
    let bindingRelease: (() => void) | undefined;
    let publicationRelease: (() => void) | undefined;
    let applicationInstalled = false;
    try {
      await input.prepare(input.mechanism);
      const productBoundary = input.mechanism.createProductBoundary();
      bindingRelease = input.bind(input.mechanism);
      this.application.install(input.mechanism);
      applicationInstalled = true;
      publicationRelease = input.publish(
        input.mechanism,
        productBoundary.globalState,
      );
      this.#bindingRelease = bindingRelease;
      this.#publicationRelease = publicationRelease;
      this.#product = productBoundary.product;
      this.#current = input.mechanism;
      input.activate(input.mechanism);
      await input.resume(input.mechanism);
    } catch (error) {
      if (this.#current === input.mechanism) {
        this.#current = undefined;
        this.#product = undefined;
        this.#bindingRelease = undefined;
        this.#publicationRelease = undefined;
      }
      publicationRelease?.();
      if (applicationInstalled) {
        this.application.release(input.mechanism);
      }
      bindingRelease?.();
      await stopFailedGeneration(input.mechanism, error);
    }
  }

  async readToolOutput(request: ToolOutputRequest) {
    const owner = this.#current;
    if (!owner || this.#closed) throw Error("作业所有者不可用");
    const result = await owner.readToolOutput(request);
    if (owner !== this.#current || this.#closed) throw Error("作业所有者已换代");
    return result;
  }

  /** 停机收束前兜底：执行端已到终态的指派在 owner 侧收尾，让其中继登记随退役解除。 */
  reconcileExecutionTerminals(): Promise<void> {
    return this.#current?.reconcileExecutionTerminals() ?? Promise.resolve();
  }

  stopAndRelease(): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise;
    this.#closed = true;
    this.#stopPromise = this.#stopAndReleaseOnce();
    return this.#stopPromise;
  }

  async recoverInstalledAuthority(input: {
    readonly currentAnchorEpoch: number;
    readonly create: () => Promise<AnchorSchedulerRuntime>;
    readonly prepare: (mechanism: AnchorSchedulerRuntime) => Promise<void>;
    readonly bind: (mechanism: AnchorSchedulerRuntime) => () => void;
    readonly publish: (
      mechanism: AnchorSchedulerRuntime,
      globalState: AnchorSchedulerGlobalStateAdapter,
    ) => () => void;
    readonly activate: (mechanism: AnchorSchedulerRuntime) => void;
    readonly resume: (mechanism: AnchorSchedulerRuntime) => Promise<void>;
  }): Promise<void> {
    if (this.#closed) throw new Error("Anchor Schedule generation owner is closed");
    const current = this.#current;
    if (!current) {
      throw new Error("Anchor Schedule runtime generation is unavailable");
    }
    if (current.installedAnchorEpoch === input.currentAnchorEpoch) {
      await this.application.recoverInstalledAuthority();
      return;
    }
    const currentBindingRelease = this.#bindingRelease;
    const currentPublicationRelease = this.#publicationRelease;
    const currentProduct = this.#product;
    if (!currentBindingRelease || !currentPublicationRelease || !currentProduct) {
      throw new Error("Anchor Schedule runtime generation ownership is incomplete");
    }

    const replacement = await input.create();
    if (replacement.installedAnchorEpoch !== input.currentAnchorEpoch) {
      await stopFailedGeneration(
        replacement,
        new Error("Anchor Schedule runtime generation does not match current Authority"),
      );
    }
    try {
      await input.prepare(replacement);
    } catch (error) {
      await stopFailedGeneration(replacement, error);
    }

    let replacementBindingRelease: (() => void) | undefined;
    let replacementPublicationRelease: (() => void) | undefined;
    let currentBindingReleased = false;
    let currentPublicationReleased = false;
    let applicationSwitched = false;
    try {
      const replacementProductBoundary = replacement.createProductBoundary();
      currentBindingRelease();
      currentBindingReleased = true;
      replacementBindingRelease = input.bind(replacement);

      this.application.release(current);
      try {
        this.application.install(replacement);
        applicationSwitched = true;
      } catch (error) {
        this.application.install(current);
        throw error;
      }

      currentPublicationRelease();
      currentPublicationReleased = true;
      replacementPublicationRelease = input.publish(
        replacement,
        replacementProductBoundary.globalState,
      );

      // Commit point: every fallible generation edge is complete. From here
      // the stable review port and Schedule application move together.
      this.#bindingRelease = replacementBindingRelease;
      this.#publicationRelease = replacementPublicationRelease;
      this.#product = replacementProductBoundary.product;
      this.#current = replacement;
      // Activation may synchronously start timer/recovery work. Every shared
      // consumer and stable product/review boundary therefore points at the
      // replacement before this call; async surface resume is a separate step.
      input.activate(replacement);
      await input.resume(replacement);
    } catch (error) {
      const rollbackFailures: unknown[] = [];
      if (this.#current === replacement) {
        this.#current = current;
        this.#product = currentProduct;
      }
      attemptGenerationRelease(replacementPublicationRelease, rollbackFailures);
      if (applicationSwitched) {
        try {
          this.application.release(replacement);
          this.application.install(current);
        } catch (rollbackError) {
          rollbackFailures.push(rollbackError);
        }
      }
      if (currentPublicationReleased) {
        try {
          const restoredProductBoundary = current.createProductBoundary();
          this.#publicationRelease = input.publish(
            current,
            restoredProductBoundary.globalState,
          );
          this.#product = restoredProductBoundary.product;
        } catch (rollbackError) {
          rollbackFailures.push(rollbackError);
        }
      }
      attemptGenerationRelease(replacementBindingRelease, rollbackFailures);
      if (currentBindingReleased) {
        try {
          this.#bindingRelease = input.bind(current);
        } catch (rollbackError) {
          rollbackFailures.push(rollbackError);
        }
      }
      try {
        await replacement.stop();
      } catch (rollbackError) {
        rollbackFailures.push(rollbackError);
      }
      throwGenerationTransitionFailure(error, rollbackFailures);
    }

    this.#postAdoptionReviewCoordinator.resetForInstalledGeneration();
    try {
      await current.stop();
    } catch (error) {
      throw error;
    }
  }

  #currentReview(): DeferredGlobalIntentAnchorReviewService {
    const current = this.#current;
    if (!current) {
      throw new Error("Post-adoption review generation is unavailable");
    }
    return current.deferredIntents;
  }

  #requireProduct(): AnchorSchedulerProductPort {
    const product = this.#product;
    if (!product) {
      throw new Error("Anchor Schedule product generation is unavailable");
    }
    return product;
  }

  async #stopAndReleaseOnce(): Promise<void> {
    this.#postAdoptionReviewCoordinator.close();
    const current = this.#current;
    await this.application.stop();
    if (!current) return;
    this.#publicationRelease?.();
    this.#publicationRelease = undefined;
    this.#bindingRelease?.();
    this.#bindingRelease = undefined;
    this.application.release(current);
    this.#product = undefined;
    this.#current = undefined;
  }
}

function attemptGenerationRelease(
  release: (() => void) | undefined,
  failures: unknown[],
): void {
  try {
    release?.();
  } catch (error) {
    failures.push(error);
  }
}

function throwGenerationTransitionFailure(
  cause: unknown,
  rollbackFailures: readonly unknown[],
): never {
  if (rollbackFailures.length === 0) throw cause;
  throw new AggregateError(
    [cause, ...rollbackFailures],
    "Anchor Schedule generation transition and rollback failed",
    { cause },
  );
}

async function stopFailedGeneration(
  mechanism: AnchorSchedulerRuntime,
  cause: unknown,
): Promise<never> {
  try {
    await mechanism.stop();
  } catch (cleanupError) {
    throw new AggregateError(
      [cause, cleanupError],
      "Anchor Schedule generation setup and cleanup failed",
      { cause },
    );
  }
  throw cause;
}

/**
 * Product composition for the anchor-owned scheduler and job authority.
 *
 * All execution and projection state comes from the assignment journal,
 * executor job owner and durable submission protocol.
 */
export class AnchorSchedulerRuntime implements AnchorScheduleLifecycleMechanism {
  readonly installedAnchorEpoch: number;
  readonly #scheduler: AnchorScheduler;
  readonly schedulerNotices: SchedulerUserNoticeJournal;
  readonly deferredIntents: DeferredGlobalIntentAnchorReviewService;
  readonly #options: AnchorSchedulerRuntimeOptions;
  readonly #issuer: JobAssignmentAuthority;
  readonly #commitParticipant: SchedulerJobCommitParticipant;
  readonly #mutationCoordinator: GlobalMutationCommitCoordinator;
  readonly #intentRepository: DeferredGlobalIntentRepository;
  readonly #journals = new Map<string, JobJournal>();
  readonly #ownerDisposers = new Map<string, () => void>();
  readonly #statusDisposers = new Map<string, () => void>();
  readonly #journalLifecycleDisposers = new Map<string, () => void>();
  readonly #mutationPublisher: SchedulerConversationMutationPublisher;
  #schedulerNoticeDisposer: (() => void) | undefined;
  #capabilityReadyDisposer: (() => void) | undefined;
  #executionTerminalDisposer: (() => void) | undefined;
  #mutationPublisherDisposer: (() => void) | undefined;
  #generationBound = false;
  readonly #dispatchers = new Map<string, InProcessJobDispatcher>();
  readonly #manualSurfaces: ManualJobSurfaceLifecycle;
  readonly #retirementTasks = new Map<string, Promise<void>>();
  readonly #clock: () => string;

  private constructor(options: AnchorSchedulerRuntimeOptions) {
    this.#options = options;
    this.installedAnchorEpoch = options.authority.anchorEpoch;
    this.#clock = () => (options.now?.() ?? new Date()).toISOString();
    this.#manualSurfaces = new ManualJobSurfaceLifecycle({
      ...(options.onError ? { onError: options.onError } : {}),
    });
    this.#issuer = new JobAssignmentAuthority({
      signer: options.authority.signer,
      verifier: options.authority.verifier,
      snapshotFor: (executorId) =>
        options.authority.executorCapabilities.snapshotFor(executorId),
      clock: this.#clock,
    });
    this.schedulerNotices = new SchedulerUserNoticeJournal({
      log: options.authority.authorityLog,
      delivery: options.authority.participant,
    });
    // 作业域持久投影与作业日志用同一组服务：启动列出任务前就要可读
    registerJobJournalProjection(options.authority.authorityLog, {
      anchorEpoch: options.authority.anchorEpoch,
      artifacts: options.authority.artifacts,
      verifier: options.authority.verifier,
      delivery: options.authority.participant,
      resources: options.authority.resourceGovernor,
      systemResources: options.authority.resourceGovernor,
      localExecutorId: options.authority.executorId,
    });
    this.#scheduler = new AnchorScheduler({
      anchorEpoch: options.authority.anchorEpoch,
      deviceId: options.authority.deviceId,
      admission: options.authority.controlAdmission,
      eventBus: options.eventBus,
      listTaskIds: () => this.#listTaskIds(),
      findTaskForRun: (jobRunId) => findJobTaskForRun(options.authority.authorityLog, jobRunId),
      journalFor: (taskId) => this.#journal(taskId),
      activateUserJob: (input) => this.#activate(input),
      recoverUserJobs: (journal, acceptedJobRunIds) =>
        this.#recoverJournal(journal, acceptedJobRunIds),
      cancelUserJob: (input) => this.#cancel(input),
      verifyWriterStop: async ({ taskId, assignmentId, executorId, requestId, proof }) => {
        const { executor, contexts } = this.#executionControl(assignmentId, executorId, taskId);
        if (!executor.verifyWriterStop) throw Error("目标执行端不支持作业证停");
        await executor.verifyWriterStop(assignmentId, proof,
          contexts.create(assignmentId, "executor.verifyWriterStop", { requestId, body: proof }));
      },
      systemTasks: options.systemTasks,
      schedulerNotices: this.schedulerNotices,
      ...(options.now ? { now: options.now } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
    });
    this.#mutationCoordinator = new GlobalMutationCommitCoordinator({
      log: options.authority.authorityLog,
      artifacts: options.authority.artifacts,
      participants: options.authority.globalMutationParticipants,
      refreshSchedule: (taskIds) => this.#scheduler.refreshCommittedDefinitions(taskIds),
      scheduleDefinitionFor: (taskId) => this.#scheduler.getDefinition(taskId),
    });
    const rubricGlobalState = options.authority.rubricGlobalState;
    if (!rubricGlobalState) {
      throw new Error("Anchor deferred intent review requires the rubric authority");
    }
    this.#intentRepository = new DeferredGlobalIntentRepository({
      log: options.authority.authorityLog,
      localDomainId: options.authority.localDomainId,
      ownerEpoch: options.authority.anchorEpoch,
      mode: "anchor",
      acceptsConversationId: () => true,
      conversationExists: (conversationId) => options.protocol.sessionExists(conversationId),
      isCurrentOwner: (conversationId) => options.protocol.sessionExists(conversationId),
      conversationAuthority: options.protocol.deferredIntentAuthority,
      clock: this.#clock,
    });
    this.deferredIntents = new DeferredGlobalIntentAnchorReviewService({
      repository: this.#intentRepository,
      admission: options.authority.controlAdmission,
      coordinator: this.#mutationCoordinator,
      rubrics: rubricGlobalState,
      anchorEpoch: options.authority.anchorEpoch,
      deviceId: options.authority.deviceId,
      isCurrentOwner: (conversationId) => options.protocol.sessionExists(conversationId),
      now: this.#clock,
    });
    this.#commitParticipant = new SchedulerJobCommitParticipant({
      coordinator: this.#mutationCoordinator,
      log: options.authority.authorityLog,
      artifacts: options.authority.artifacts,
      onFatal: (error) => {
        options.onError?.(error);
        void this.#scheduler.stop().catch((stopError) => {
          options.onError?.(
            stopError instanceof Error ? stopError : new Error(String(stopError)),
          );
        });
      },
    });
    this.#mutationPublisher = new SchedulerConversationMutationPublisher({
        anchorEpoch: options.authority.anchorEpoch,
        coordinator: this.#mutationCoordinator,
        sourceForAssignment: (assignmentId) => {
          const ingress = options.protocol.assignmentIngress(assignmentId);
          const origin =
            ingress.kind === "channel"
              ? ingress.replyTarget
              : ingress.turnOrigin?.target;
          return {
            ...(origin ? { origin: structuredClone(origin) } : {}),
            ...(ingress.kind === "channel"
              ? { interactionResponder: structuredClone(ingress.responder) }
              : {}),
            createdInTurn: ingress.ingressId,
          };
        },
      });
  }

  static async create(
    options: AnchorSchedulerRuntimeOptions,
  ): Promise<AnchorSchedulerRuntime> {
    const runtime = new AnchorSchedulerRuntime(options);
    await runtime.schedulerNotices.initializeLiveCursor();
    return runtime;
  }

  createProductBoundary(): {
    readonly globalState: AnchorSchedulerGlobalStateAdapter;
    readonly product: AnchorSchedulerProductPort;
  } {
    const globalState = new AnchorSchedulerGlobalStateAdapter(
      this.#scheduler,
      this.installedAnchorEpoch,
    );
    return Object.freeze({
      globalState,
      product: new AnchorSchedulerProductPort(
        this.#scheduler,
        globalState,
        this.installedAnchorEpoch,
        this.#options.eventBus,
      ),
    });
  }

  async start(): Promise<void> {
    await this.#intentRepository.recover();
    await this.#scheduler.prepare();
    await this.#mutationCoordinator.recoverDerivedState();
    await this.#commitParticipant.start();
  }

  /** Publishes generation-scoped shared bindings only after Host selection. */
  bindGeneration(): () => void {
    if (this.#generationBound) {
      throw new Error("Anchor Schedule generation is already bound");
    }
    try {
      this.#schedulerNoticeDisposer = this.#options.jobStatus.registerScheduler(
        this.schedulerNotices,
      );
      this.#capabilityReadyDisposer =
        this.#options.authority.executorCapabilities.onAccepted(
          () => this.#scheduler.wakeQueuedUserJobs(),
        );
      this.#executionTerminalDisposer =
        this.#options.localJobOwner?.observeExecutionTerminals(
          (assignmentId) => void this.#reconcileExecutionTerminal(assignmentId),
        );
      for (const [taskId, journal] of this.#journals) {
        this.#statusDisposers.set(
          taskId,
          this.#options.jobStatus.register(taskId, journal),
        );
      }
      this.#mutationPublisherDisposer =
        this.#options.protocol.bindMutationPublisher(this.#mutationPublisher);
      this.#generationBound = true;
    } catch (error) {
      this.#releaseGenerationBindings();
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#releaseGenerationBindings();
    };
  }

  async recoverInstalledAuthority(): Promise<void> {
    for (const dispatcher of this.#dispatchers.values()) {
      await dispatcher.stopRecoveryLoop();
    }
    for (const dispose of this.#ownerDisposers.values()) dispose();
    for (const dispose of this.#statusDisposers.values()) dispose();
    for (const dispose of this.#journalLifecycleDisposers.values()) dispose();
    this.#dispatchers.clear();
    this.#ownerDisposers.clear();
    this.#statusDisposers.clear();
    this.#journalLifecycleDisposers.clear();
    this.#journals.clear();
    await this.#intentRepository.recover();
    await this.#scheduler.recoverInstalledAuthority();
    await this.#mutationCoordinator.recoverDerivedState();
    await this.#commitParticipant.start();
  }

  activate(): void {
    this.#scheduler.activate();
  }

  closeAdmission(): void {
    this.#scheduler.closeAdmissionForLifecycle();
  }

  listAcceptedWork(): Promise<readonly { readonly id: string; readonly revision: string }[]> {
    return this.#scheduler.acceptedWorkItems();
  }

  listInProcessWork(): readonly string[] {
    return this.#scheduler.inProcessWork();
  }

  recoverAcceptedWork(
    frozen: readonly { readonly id: string; readonly revision: string }[],
  ): Promise<void> {
    return this.#scheduler.recoverAcceptedWorkForLifecycle(frozen);
  }

  pauseAndSettle(): Promise<void> {
    return this.#scheduler.pauseForAuthorityTransfer();
  }

  resumeAdmission(): void {
    this.#scheduler.resumeAfterAuthorityTransfer();
  }

  async stop(): Promise<void> {
    this.#capabilityReadyDisposer?.();
    this.#capabilityReadyDisposer = undefined;
    let stopFailure: unknown;
    try {
      await this.#scheduler.stop();
    } catch (error) {
      stopFailure = error;
    }
    try {
      await this.#commitParticipant.stop();
    } catch (error) {
      stopFailure ??= error;
    }
    await this.#manualSurfaces.stop();
    await Promise.allSettled(this.#retirementTasks.values());
    await Promise.all(
      [...this.#dispatchers.values()].map((dispatcher) =>
        dispatcher.stopRecoveryLoop(),
      ),
    );
    for (const dispose of this.#ownerDisposers.values()) dispose();
    for (const dispose of this.#statusDisposers.values()) dispose();
    for (const dispose of this.#journalLifecycleDisposers.values()) dispose();
    this.#ownerDisposers.clear();
    this.#statusDisposers.clear();
    this.#journalLifecycleDisposers.clear();
    this.#dispatchers.clear();
    this.#schedulerNoticeDisposer?.();
    this.#schedulerNoticeDisposer = undefined;
    this.#mutationPublisherDisposer?.();
    this.#mutationPublisherDisposer = undefined;
    this.#generationBound = false;
    if (stopFailure) throw stopFailure;
  }

  /** Called after the RPC server exists, so recovered manual surfaces can resume. */
  async resumeManualSurfaces(): Promise<void> {
    await this.#manualSurfaces.resume();
  }

  async #activate(input: {
    readonly journal: JobJournal;
    readonly definition: TaskDefinition & {
      readonly definition: Extract<TaskDefinition["definition"], { kind: "user" }>;
    };
    readonly occurrence: JobOccurrence;
  }): Promise<void> {
    const instruction: JobExecutionInstruction = {
      kind: "agent-turn",
      prompt: input.definition.definition.spec.action.prompt,
      ...(input.definition.definition.spec.action.model
        ? { model: input.definition.definition.spec.action.model }
        : {}),
      ...(input.definition.definition.spec.action.modelSelection
        ? { modelSelection: structuredClone(input.definition.definition.spec.action.modelSelection) }
        : {}),
      ...(input.definition.definition.spec.action.tools
        ? { tools: [...input.definition.definition.spec.action.tools] }
        : {}),
    };
    let prepared;
    try {
      const jobPermissionRules = this.#options.jobPermissionRules;
      prepared = await this.#options.authority.prepareJobAssignment({
        instruction,
        capabilities: this.#options.capabilities(),
        modelSelection: instruction.modelSelection ?? { mode: "follow-role", role: "main" },
        ...(instruction.modelSelection ? {} : { allowLegacyV1FollowRole: true }),
        ...(jobPermissionRules
          ? {
              permissionRulesFor: ({ environment, tools }) =>
                jobPermissionRules({ scope: jobRunTrustScopeInput(environment), tools }),
            }
          : {}),
        ...(await this.#remoteTargets()),
      });
    } catch (error) {
      if (error instanceof SchedulerCapabilityGapError) {
        const requestId = `scheduler-gap:${protocolDigest("SchedulerGapObservation", 1, {
          taskId: input.occurrence.taskId,
          jobRunId: input.occurrence.jobRunId,
          capabilityRevision: error.capabilityRevision,
          reason: error.message,
        })}`;
        await input.journal.noteCapabilityGap({
          jobRunId: input.occurrence.jobRunId,
          capabilityRevision: error.capabilityRevision,
          reason: error.message,
          context: {
            principal: { kind: "host", component: "anchor-scheduler" },
            requestId,
            deadlineAt: new Date(
              Date.parse(this.#clock()) + OWNER_CONTEXT_RENEWAL_MS,
            ).toISOString(),
          },
        });
      }
      throw error;
    }
    const attempt = await input.journal.nextAssignmentAttempt(input.occurrence.jobRunId);
    const assignmentId = `assignment:${protocolDigest("JobAssignmentIdentity", 1, {
      taskId: input.occurrence.taskId,
      jobRunId: input.occurrence.jobRunId,
      taskRevision: input.occurrence.taskRevision,
      attempt,
    })}`;
    const context = resourceContext(assignmentId, this.#clock());
    await this.#options.authority.resourceGovernor.enqueueRoot(
      assignmentReservationId(assignmentId),
      { kind: "job", id: input.occurrence.jobRunId, attempt },
      { admissionClass: "scheduler", entry: "schedule-trigger" },
      context,
    );
    const resourceLease =
      await this.#options.authority.resourceGovernor.prepareAssignmentRoot<"job">(
        {
          assignmentId,
          executorId: prepared.executorId,
          workload: { kind: "job", id: input.occurrence.jobRunId, attempt },
          scopeBinding: {
            kind: "job",
            taskId: input.occurrence.taskId,
            anchorEpoch: this.#options.authority.anchorEpoch,
          },
          budget: prepared.policy.budget,
        },
        { admissionClass: "scheduler", entry: "schedule-trigger" },
        context,
      );
    const unsigned = this.#issuer.issue({
      assignmentId,
      executorId: prepared.executorId,
      anchorEpoch: this.#options.authority.anchorEpoch,
      attempt,
      occurrence: input.occurrence,
      definition: input.definition,
      instruction,
      environment: prepared.environment,
      resourceLease,
      policy: prepared.policy,
    });
    const pending = await input.journal.assign({
      taskId: input.occurrence.taskId,
      jobRunId: input.occurrence.jobRunId,
      anchorEpoch: this.#options.authority.anchorEpoch,
      assignmentId,
      executorId: prepared.executorId,
      manifest: unsigned.manifest,
      materialize: () => unsigned,
    });
    await this.#driveAssignment(input.journal, pending, dispatcher => dispatcher.dispatchPending());
  }

  // The owner has already committed the assignment. Keep its existing driver
  // responsible for lost responses even when the first transport call throws.
  async #driveAssignment<T>(
    journal: JobJournal,
    pending: PendingJobDispatch,
    operation: (dispatcher: InProcessJobDispatcher) => Promise<T>,
  ): Promise<T> {
    await this.#rememberPending(journal, pending);
    const dispatcher = this.#dispatcher(journal, pending);
    const id = pending.assignmentId;
    try {
      return await operation(dispatcher);
    } finally {
      if (this.#dispatchers.get(id) === dispatcher && !this.#retirementTasks.has(id)) {
        dispatcher.startRecoveryLoop();
      }
    }
  }

  async #cancel(input: {
    readonly journal: JobJournal;
    readonly jobRunId: string;
    readonly requestId: string;
    readonly context: AuthorityCallContext;
  }) {
    const candidate = (await input.journal.assignmentsAwaitingRecovery()).find(
      (entry) => entry.dispatch.envelope.work.jobRunId === input.jobRunId,
    );
    if (!candidate) return input.journal.cancel(input);
    return this.#driveAssignment(input.journal, candidate.dispatch, async dispatcher => {
      const pending = (await input.journal.pendingCancellations()).find(
        item => item.assignmentId === candidate.assignmentId,
      );
      if (pending?.fence.requestId !== input.requestId) return dispatcher.cancel(input);
      await dispatcher.recoverCancellations();
      const state = await input.journal.currentState(input.jobRunId);
      return state === "cancel-requested"
        ? { state, assignmentId: candidate.assignmentId, fence: pending.fence } as const
        : { state: state ?? candidate.state };
    });
  }

  async #recoverJournal(
    journal: JobJournal,
    acceptedJobRunIds?: ReadonlySet<string>,
  ): Promise<void> {
    const candidates = await journal.assignmentsAwaitingRecovery();
    for (const candidate of candidates) {
      if (
        acceptedJobRunIds &&
        !acceptedJobRunIds.has(candidate.dispatch.envelope.work.jobRunId)
      ) {
        continue;
      }
      try {
        await this.#driveAssignment(journal, candidate.dispatch, async dispatcher => {
          await dispatcher.recoverCancellations();
          const results = await dispatcher.dispatchPending();
          if (results.some(result => !result.accepted)) return;
          if (!results.length && hasCurrentRuntime(candidate.dispatch.envelope) &&
              (candidate.state === "dispatched" || candidate.state === "running")) {
            await this.#registerManualSurface(journal, candidate.dispatch);
          }
          await dispatcher.reconcileExecutorTerminal(candidate.assignmentId);
        });
      } catch (error) {
        this.#options.onError?.(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }
  }

  async #rememberPending(
    journal: JobJournal,
    pending: PendingJobDispatch,
  ): Promise<void> {
    const { assignmentId, envelope, activation } = pending;
    if (this.#ownerDisposers.has(assignmentId)) return;
    const capability = envelope.capabilities[0];
    if (!capability) throw new Error("Job assignment has no authority capability");
    const route = await journal.interactionRoute(assignmentId);
    if (this.#ownerDisposers.has(assignmentId)) return;
    const authority = { capability, activation };
    if (route.kind === "surface-ticket") {
      this.#ownerDisposers.set(assignmentId,
        this.#options.jobRelays.registerSubmission(assignmentId, journal, authority));
    } else {
      const opening: JobRelayOpening = {
        assignmentId: pending.assignmentId,
        sourceRevision: dispatchEnvelopeDigest(pending.envelope),
        ref: {
          execution: "job",
          taskId: pending.envelope.work.taskId,
          jobRunId: pending.envelope.work.jobRunId,
          anchorEpoch: this.#options.authority.anchorEpoch,
        },
        executorId: pending.envelope.executorId,
        controlLeaseId: pending.envelope.controlLease.controlLeaseId,
        journal,
        answers: this.#answersFor(pending.envelope.executorId),
      };
      this.#ownerDisposers.set(
        pending.assignmentId,
        this.#options.jobRelays.register(opening, authority),
      );
    }
  }

  async #registerManualSurface(
    journal: JobJournal,
    pending: PendingJobDispatch,
  ): Promise<void> {
    const route = await journal.interactionRoute(pending.assignmentId);
    if (route.kind !== "surface-ticket") return;
    const state = await journal.currentState(pending.envelope.work.jobRunId);
    if (state && TERMINAL_JOB_STATES.has(state as never)) {
      await this.#manualSurfaces.markJobTerminal(
        pending.envelope.work.jobRunId,
      );
      return;
    }
    this.#manualSurfaces.register({
      assignmentId: pending.assignmentId,
      jobRunId: pending.envelope.work.jobRunId,
      open: () => this.#openManualSurface(journal, pending),
    });
  }

  async #openManualSurface(
    journal: JobJournal,
    pending: PendingJobDispatch,
  ): Promise<ManualJobSurfaceSession> {
    const route = await journal.interactionRoute(pending.assignmentId);
    if (route.kind !== "surface-ticket") {
      throw new Error("Manual job assignment no longer has a surface route");
    }
    const facts = await journal.dataPlaneTicketFacts();
    const revoked = new Set(facts.revokedTicketIds);
    const existing = facts.issued
      .filter(
        (ticket) =>
          ticket.assignmentId === pending.assignmentId &&
          ticket.kind === "run-interact" &&
          ticket.surfacePrincipal === route.ingress.surfacePrincipal &&
          !revoked.has(ticket.ticketId),
      )
      .sort((left, right) => left.issuedAt.localeCompare(right.issuedAt))
      .at(-1);
    const now = Date.parse(this.#clock());
    const ticket =
      existing && Date.parse(existing.expiry) > now
        ? existing
        : await journal.issueDataPlaneTicket({
            ticketId: `ticket:${protocolDigest(
              "ManualJobInteractionTicketIdentity",
              1,
              {
                assignmentId: pending.assignmentId,
                surfacePrincipal: route.ingress.surfacePrincipal,
                generation: facts.issued.filter(
                  (candidate) =>
                    candidate.assignmentId === pending.assignmentId &&
                    candidate.kind === "run-interact",
                ).length + 1,
              },
            )}`,
            assignmentId: pending.assignmentId,
            surfacePrincipal: route.ingress.surfacePrincipal,
            kind: "run-interact",
            ttlMs: 24 * 60 * 60 * 1_000,
            ...(existing ? { replacesTicketId: existing.ticketId } : {}),
          });
    return this.#options.openManualJobSurface({
      executorId: pending.envelope.executorId,
      assignmentId: pending.assignmentId,
      ref: {
        execution: "job",
        taskId: pending.envelope.work.taskId,
        jobRunId: pending.envelope.work.jobRunId,
        anchorEpoch: this.#options.authority.anchorEpoch,
      },
      ticket,
      surfacePrincipal: route.ingress.surfacePrincipal,
    });
  }

  async readToolOutput(request: ToolOutputRequest) {
    const ref = request.run;
    if (ref.execution !== "job" || !this.#generationBound ||
        ref.anchorEpoch !== this.#options.authority.anchorEpoch)
      throw Error("当前作业不在签发代际");
    const journal = this.#journals.get(ref.taskId);
    if (!journal) throw Error("找不到原作业");
    const { dispatch, outputs } = await journal.publishedOutput(ref.jobRunId);
    const result = await readCommittedToolOutput(request, outputs, dispatch, () => {
      if (!this.#generationBound) throw Error("作业控制已结束");
      return this.#executionControl(dispatch.assignmentId, dispatch.envelope.executorId, ref.taskId);
    });
    const current = await journal.taskDefinition();
    if (!this.#generationBound || !current || current.state === "deleted") throw Error("作业不再可读");
    return result;
  }

  #executionControl(assignmentId: string, executorId: string, taskId: string) {
    const local = executorId === this.#options.authority.executorId;
    const executor = local ? this.#options.localExecutor : this.#requiredMesh().jobExecutorFor(executorId);
    if (!executor) throw Error("Local executor role is not enabled on this device");
    const contexts = jobDispatchContexts({
      signer: this.#options.authority.signer,
      ownerDeviceId: this.#options.authority.deviceId,
      controlLease: () => this.#issuer.controlLeaseFor({
        assignmentId, taskId, anchorEpoch: this.#options.authority.anchorEpoch, at: this.#clock(),
      }),
    });
    return { local, executor, contexts };
  }

  #dispatcher(
    journal: JobJournal,
    pending: PendingJobDispatch,
  ): InProcessJobDispatcher {
    const key = pending.assignmentId;
    const current = this.#dispatchers.get(key);
    if (current) return current;
    const { local, executor, contexts } = this.#executionControl(key, pending.envelope.executorId, pending.envelope.work.taskId);
    const localCancellation =
      local && this.#options.createLocalCancellationSubmission
        ? this.#options.createLocalCancellationSubmission(journal)
        : undefined;
    const submissionContext = () =>
      assignmentSubmissionContext(
        pending.envelope,
        "Job assignment has no submission capability",
      );
    const dispatcher = new InProcessJobDispatcher({
      enabled: true,
      journal,
      executor,
      contexts,
      cancellationSubmission: {
        submitCancellation: async (assignmentId) => {
          if (assignmentId !== pending.assignmentId) {
            throw new Error(
              `Dispatcher cancellation targeted unexpected job assignment ${assignmentId}`,
            );
          }
          if (localCancellation) {
            return localCancellation.submitCancellation(
              assignmentId,
              submissionContext(),
            );
          }
          const snapshot = await executor.queryLedger(
            assignmentId,
            contexts.create(assignmentId, "executor.queryLedger", {
              requestId: `ledger:${assignmentId}:cancel-proof`,
              body: { range: null },
            }),
          );
          if (!("phase" in snapshot) || !snapshot.cancelProof) return false;
          await journal.submitCancelProof(
            assignmentId,
            snapshot.cancelProof,
            submissionContext(),
          );
          return true;
        },
      },
      bundleSubmission: {
        submitSealedBundle: async () => {
          throw new Error("Executor job owner retains sealed-bundle recovery");
        },
      },
      onDispatchAccepted: async (envelope) => {
        if (local) this.#requiredLocalOwner().accept(envelope);
        await this.#registerManualSurface(journal, pending);
      },
      ...(local && {
        onCancelAccepted: (assignmentId: string) => this.#requiredLocalOwner().cancelAccepted(assignmentId),
      }),
      onRecoveryError: (error) => this.#options.onError?.(error),
      terminalReconciliation: { assignmentId: pending.assignmentId },
    });
    this.#dispatchers.set(key, dispatcher);
    return dispatcher;
  }

  #answersFor(executorId: string) {
    return executorId === this.#options.authority.executorId
      ? this.#requiredLocalOwner()
      : this.#requiredMesh().jobInteractionForExecutor(executorId);
  }

  #requiredLocalOwner(): ExecutorJobOwner {
    if (!this.#options.localJobOwner) {
      throw new Error("Selected local executor has no job owner");
    }
    return this.#options.localJobOwner;
  }

  #requiredMesh(): MeshRuntimeAssembly {
    const mesh = this.#options.mesh;
    if (!mesh) throw new Error("Selected remote executor transport is unavailable");
    return mesh;
  }

  async #remoteTargets() {
    const mesh = this.#options.mesh;
    if (!mesh) return {};
    return { targets: await mesh.jobExecutionTargets() };
  }

  async #handleJobLifecycle(event: JobLifecycleEvent): Promise<void> {
    if (event.kind === "job-state-changed") {
      if (TERMINAL_JOB_STATES.has(event.state as never)) {
        await this.#manualSurfaces.markJobTerminal(event.ref.jobRunId);
      }
      return;
    }
    await this.#retireAssignment(
      event.assignmentId,
      event.ref.jobRunId,
    );
  }

  #retireAssignment(assignmentId: string, jobRunId: string): Promise<void> {
    const current = this.#retirementTasks.get(assignmentId);
    if (current) return current;
    let retirement!: Promise<void>;
    retirement = (async () => {
      await this.#manualSurfaces.retire(assignmentId, jobRunId);
      const dispatcher = this.#dispatchers.get(assignmentId);
      await dispatcher?.stopRecoveryLoop();
      this.#dispatchers.delete(assignmentId);
      const disposeOwner = this.#ownerDisposers.get(assignmentId);
      disposeOwner?.();
      this.#ownerDisposers.delete(assignmentId);
    })().finally(() => {
      if (this.#retirementTasks.get(assignmentId) === retirement) {
        this.#retirementTasks.delete(assignmentId);
      }
    });
    this.#retirementTasks.set(assignmentId, retirement);
    return retirement;
  }

  /** 某条 job 信任沉淀是否已随镜像被该任务日志接纳（重开核对待生效记录用）。 */
  trustSedimentMirrored(taskId: string, assignmentId: string, requestId: string): Promise<boolean> {
    return this.#journal(taskId).trustSedimentMirrored(assignmentId, requestId);
  }

  /** 某批 job 规则命中在该任务日志里的结论（重开核对待计数命中用）。 */
  trustRuleHitBatchState(
    taskId: string,
    assignmentId: string,
    batchDigest: string,
  ): Promise<import("@zhixing-ai/owner-kernel/conversation-assignment").TrustRuleHitBatchState> {
    return this.#journal(taskId).trustRuleHitBatchState(assignmentId, batchDigest);
  }

  #journal(taskId: string): JobJournal {
    let journal = this.#journals.get(taskId);
    if (journal) return journal;
    journal = new JobJournal({
      taskId,
      anchorEpoch: this.#options.authority.anchorEpoch,
      log: this.#options.authority.authorityLog,
      artifacts: this.#options.authority.artifacts,
      signer: this.#options.authority.signer,
      verifier: this.#options.authority.verifier,
      snapshotFor: (executorId) =>
        this.#options.authority.executorCapabilities.snapshotFor(executorId),
      submission: submissionAuthorizer(
        this.#options.jobRelays,
        this.#options.authority.verifier,
      ),
      ingress: schedulerIngressAuthorizer(),
      delivery: this.#options.authority.participant,
      commitParticipant: this.#commitParticipant,
      resources: this.#options.authority.resourceGovernor,
      systemResources: this.#options.authority.resourceGovernor,
      systemHandlers: adaptSystemHandlers(this.#options.systemHandlers),
      schedulerFailureThreshold: 5,
      schedulerNotices: this.schedulerNotices,
      localExecutorId: this.#options.authority.executorId,
      clock: this.#clock,
      ...(this.#options.trustSediments ? { trustSediments: this.#options.trustSediments } : {}),
      ...(this.#options.trustRuleHits ? { trustRuleHits: this.#options.trustRuleHits } : {}),
    });
    this.#journals.set(taskId, journal);
    this.#journalLifecycleDisposers.set(
      taskId,
      journal.onLifecycle((event) => {
        void this.#handleJobLifecycle(event).catch((error) => {
          this.#options.onError?.(
            error instanceof Error ? error : new Error(String(error)),
          );
        });
      }),
    );
    if (this.#generationBound) {
      this.#statusDisposers.set(
        taskId,
        this.#options.jobStatus.register(taskId, journal),
      );
    }
    return journal;
  }

  #releaseGenerationBindings(): void {
    this.#mutationPublisherDisposer?.();
    this.#mutationPublisherDisposer = undefined;
    for (const dispose of this.#statusDisposers.values()) dispose();
    this.#statusDisposers.clear();
    this.#capabilityReadyDisposer?.();
    this.#capabilityReadyDisposer = undefined;
    this.#executionTerminalDisposer?.();
    this.#executionTerminalDisposer = undefined;
    this.#schedulerNoticeDisposer?.();
    this.#schedulerNoticeDisposer = undefined;
    this.#generationBound = false;
  }

  /**
   * 停机收束前的兜底对账：遍历仍在路由的指派（与中继登记同一集合，随退役移除），
   * 执行端已到终态的在 owner 侧收尾，随后既有退役逻辑解除中继登记。
   * 本机终态事件或启动恢复漏掉的都在这里补齐。
   */
  async reconcileExecutionTerminals(): Promise<void> {
    for (const assignmentId of [...this.#dispatchers.keys()]) {
      await this.#reconcileExecutionTerminal(assignmentId);
    }
    // 终态提交时生命周期事件已排进微任务，退役任务此刻已登记；等它解除中继再读回
    await Promise.allSettled([...this.#retirementTasks.values()]);
  }

  async #reconcileExecutionTerminal(assignmentId: string): Promise<void> {
    const dispatcher = this.#dispatchers.get(assignmentId);
    if (!dispatcher) return;
    try {
      await dispatcher.recoverCancellations();
      await dispatcher.reconcileExecutorTerminal(assignmentId);
    } catch (error) {
      this.#options.onError?.(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  /** 启动要恢复的任务：当前定义目录 ∪ 作业域持久投影里仍有未完义务的任务，不读全部历史任务。 */
  async #listTaskIds(): Promise<readonly string[]> {
    const log = this.#options.authority.authorityLog;
    const [current, open] = await Promise.all([
      listCurrentScheduleTaskIds(log, this.#options.authority.artifacts),
      openJobTaskIds(log),
    ]);
    return [...new Set([...current, ...open])].sort();
  }
}

function adaptSystemHandlers(
  handlers: ReadonlyMap<string, SystemHandler>,
): ReadonlyMap<import("@zhixing-ai/core/contracts").SystemHandlerId, SystemJobHandler> {
  return new Map(
    [...handlers].map(([id, handler]) => [
      id as import("@zhixing-ai/core/contracts").SystemHandlerId,
      async ({ params }) => {
        const result = await handler(
          params && typeof params === "object" && !Array.isArray(params)
            ? (params as Record<string, unknown>)
            : undefined,
        );
        if (result.status !== "ok") {
          throw new Error(result.summary ?? `System job ${id} failed`);
        }
        return result.summary ? { summary: result.summary } : {};
      },
    ]),
  );
}

function submissionAuthorizer(
  jobRelays: JobRelayObligationDirectory,
  verifier: AnchorSchedulerRuntimeOptions["authority"]["verifier"],
): AssignmentSubmissionAuthorizer {
  return createAssignmentSubmissionAuthorizer({
    executorIdFor: assignmentId => jobRelays.authorityFor(assignmentId)?.capability.executorId,
    verifier,
    missingPrincipalMessage: "Job submission requires an assignment capability",
    unauthorizedMessage: "Assignment capability does not authorize this job submission",
  });
}

function schedulerIngressAuthorizer(): JobIngressAuthorizer {
  return {
    authorize(context, action, definition) {
      if (action.startsWith("system-") && context.principal.kind !== "host") {
        throw new Error("Only the anchor host may control system jobs");
      }
      if (
        action.startsWith("user-") &&
        context.principal.kind !== "host" &&
        context.principal.kind !== "surface"
      ) {
        throw new Error("User jobs require an authenticated host or surface");
      }
      if (
        action.startsWith("system-") !==
        (definition.definition.kind === "system")
      ) {
        throw new Error("Job control action does not match the task domain");
      }
    },
  };
}

function jobDispatchContexts(input: {
  readonly signer: AnchorSchedulerRuntimeOptions["authority"]["signer"];
  readonly ownerDeviceId: string;
  readonly controlLease: () => import("@zhixing-ai/core/contracts").ControlLease;
}): InProcessDispatchContextFactory {
  return {
    create(assignmentId, method, request) {
      const controlLease = input.controlLease();
      const scope = controlLease.authority;
      const now = Date.now();
      const issuedAt = new Date(now).toISOString();
      const expiry = controlLease.expiry;
      const requestDigest = ownerControlRequestDigest({
        method,
        assignmentId,
        authority: scope,
        requestId: request.requestId,
        body: request.body,
      });
      const payload = {
        v: 1 as const,
        assignmentId,
        scope,
        methods: [method],
        callerDeviceId: input.ownerDeviceId,
        requestId: request.requestId,
        requestDigest,
        controlLease,
        issuedAt,
        expiry,
      };
      const grant: OwnerControlGrant = {
        ...payload,
        signature: input.signer.sign("OwnerControlGrant", 1, payload),
      };
      return {
        principal: { kind: "owner-control", grant },
        requestId: request.requestId,
        deadlineAt: expiry,
      };
    },
  };
}

function resourceContext(
  assignmentId: string,
  now: string,
): AuthorityCallContext {
  return {
    principal: { kind: "host", component: "resource-governor" },
    requestId: `resource:${assignmentId}`,
    deadlineAt: new Date(Date.parse(now) + OWNER_CONTEXT_RENEWAL_MS).toISOString(),
  };
}
