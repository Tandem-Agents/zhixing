import { StreamReclaimedError } from "@zhixing-ai/executor/assignment-stream-spool";
import { AuthorityStorageError } from "@zhixing-ai/core/authority";
import { isProgramOrigin } from "@zhixing-ai/core/conversation";
import { AssignmentInteractionProjector } from "./assignment-interaction-projection.js";
import type {
  AuthorityCallContext,
  DispatchEnvelope,
  ExecutionRef,
  SealedBundle,
} from "@zhixing-ai/core/contracts";
import {
  assertPrincipalAllowsAuthorityMethod,
  validateAuthorityCapability,
  type ProtocolSignatureVerifier,
  type StreamFrameAppender,
  type StreamFrameMeta,
} from "@zhixing-ai/core/protocol";
import type { AssignmentSubmissionAuthorizer } from "@zhixing-ai/owner-kernel/conversation-assignment";
import type { ConversationAssignmentLedger } from "@zhixing-ai/executor";
import { abortableOperation, retryDurableObligation } from "./durable-obligation-retry.js";
import { shouldRetryRemoteObligation } from "./remote-obligation-failure.js";

/**
 * conversation/job 两个 assignment worker 与 owner runtime 共享的底层耐久义务与能力上下文原语。
 * 这里只有与执行域无关的重试、提交、恢复与提交能力鉴权骨架;输入、终态与取消退避策略
 * 属于各域 worker/runtime,不进入本文件。
 */

/** Neither cancellation nor an unknown effect has a bundle to seal. Drain
 * the committed interactions on the worker lifetime before ending the stream.
 * Usage delivery and evidence of writer exit have their own obligations. */
export function interruptedOutput(
  ledger: Pick<ConversationAssignmentLedger, "hasPendingTicketCancellation" | "hasPendingOwnerCancellation" | "hasOpenSideEffects">,
  assignmentId: string,
  stream: TerminalOutput | undefined,
  drain: () => Promise<void>,
  lifetime: AbortSignal,
  meta?: StreamFrameMeta,
) {
  const close = () => retryDurableObligation(() => closeAssignmentOutput(async () => {
    await drain();
    return stream;
  }, meta), lifetime);
  return {
    async closeIfCancelled() {
      if (!await ledger.hasPendingTicketCancellation(assignmentId) &&
          !await ledger.hasPendingOwnerCancellation(assignmentId)) return false;
      await close();
      return true;
    },
    async closeIfUncertain(uncertain?: boolean) {
      if (!uncertain && !await ledger.hasOpenSideEffects(assignmentId)) return false;
      if (stream?.markTerminal) await close();
      return true;
    },
  };
}

export function conversationStreamRef({ work }: Extract<DispatchEnvelope, { execution: "conversation" }>): ExecutionRef {
  return {
    execution: "conversation",
    conversationId: work.conversationId,
    runId: work.runId,
    ownerEpoch: work.ownerEpoch,
  };
}

export function assignmentSubmissionContext(
  envelope: Pick<DispatchEnvelope, "assignmentId" | "capabilities">,
  missingLabel = "Conversation assignment has no submission capability",
): AuthorityCallContext {
  const capability = envelope.capabilities[0];
  if (!capability) throw new Error(missingLabel);
  return {
    principal: { kind: "assignment", capability },
    requestId: `submission:${envelope.assignmentId}`,
    deadlineAt: capability.expiry,
  };
}

export function createAssignmentSubmissionAuthorizer(options: {
  readonly executorIdFor: (assignmentId: string) => string | undefined;
  readonly verifier: ProtocolSignatureVerifier;
  readonly missingPrincipalMessage?: string;
  readonly unauthorizedMessage?: string;
}): AssignmentSubmissionAuthorizer {
  const missingPrincipalMessage =
    options.missingPrincipalMessage ??
    "Assignment submission requires an assignment capability";
  const unauthorizedMessage =
    options.unauthorizedMessage ??
    "Assignment capability does not authorize this submission";
  const authenticate: AssignmentSubmissionAuthorizer["authenticate"] = (
    context,
    identity,
  ) => {
    if (context.principal.kind !== "assignment") {
      throw new Error(missingPrincipalMessage);
    }
    assertPrincipalAllowsAuthorityMethod("assignment", identity.method);
    const capability = validateAuthorityCapability(
      context.principal.capability,
      options.verifier,
    );
    if (
      capability.assignmentId !== identity.assignmentId ||
      capability.executorId !== options.executorIdFor(identity.assignmentId) ||
      !capability.methods.includes(identity.method) ||
      Date.parse(context.deadlineAt) > Date.parse(capability.expiry)
    ) {
      throw new Error(unauthorizedMessage);
    }
  };
  return {
    authenticate,
    authorize(context, authorization) {
      authenticate(context, authorization);
    },
  };
}

/** owner 权威给出的不可重试拒绝——重试无意义,必须上抛终止提交义务。 */
export class StableAuthorityRejection extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StableAuthorityRejection";
  }
}

export function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

export function abortableDelay(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.reject(asError(signal.reason));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      reject(asError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 远端义务的指数退避重试:不可重试的失败立即上抛,worker 停止时以
 * 停止原因终止。isFatal 用于叠加域内致命判定(如权威存储损坏)。
 */
export async function retryRemoteObligation<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
  isFatal?: (error: unknown) => boolean,
): Promise<T> {
  let delayMs = 100;
  while (!signal.aborted) {
    try {
      return await abortableOperation(operation, signal);
    } catch (error) {
      if (signal.aborted) throw asError(signal.reason);
      if (isFatal?.(error) || !shouldRetryRemoteObligation(error)) throw error;
    }
    await abortableDelay(delayMs, signal);
    delayMs = Math.min(delayMs * 2, 5_000);
  }
  throw asError(signal.reason);
}

export interface BundleAcknowledgementLedger {
  acknowledge(assignmentId: string, commitRevision: number): Promise<unknown>;
}

export interface BundleSubmissionOwner {
  submitBundle(
    bundle: SealedBundle,
    context: AuthorityCallContext,
  ): Promise<
    | { readonly committed: true; readonly commitRevision: number }
    | {
        readonly committed: false;
        readonly error: { readonly retryable: boolean; readonly message: string };
      }
  >;
}

/**
 * 已封包 bundle 的提交义务:重试直至 owner 确认并回写本地确认水位。
 * owner 的稳定拒绝立即终止;确认写失败按可重试义务重投,由 owner 幂等
 * 回放保证不产生第二事实。
 */
export async function submitBundleUntilAcknowledged(input: {
  readonly bundle: SealedBundle;
  readonly owner: BundleSubmissionOwner;
  readonly ledger: BundleAcknowledgementLedger;
  readonly context: AuthorityCallContext;
  readonly signal: AbortSignal;
  /** 稳定拒绝的对外消息前缀,由各执行域给出(如 "Conversation commit rejected")。 */
  readonly rejectionPrefix: string;
}): Promise<void> {
  let delayMs = 100;
  while (!input.signal.aborted) {
    try {
      const committed = await abortableOperation(
        () => input.owner.submitBundle(input.bundle, input.context),
        input.signal,
      );
      if (!committed.committed) {
        if (!committed.error.retryable) {
          throw new StableAuthorityRejection(
            `${input.rejectionPrefix}: ${committed.error.message}`,
          );
        }
      } else {
        await input.ledger.acknowledge(
          input.bundle.assignmentId,
          committed.commitRevision,
        );
        return;
      }
    } catch (error) {
      if (input.signal.aborted) throw asError(input.signal.reason);
      if (
        error instanceof StableAuthorityRejection ||
        !shouldRetryRemoteObligation(error)
      ) {
        throw error;
      }
    }
    await abortableDelay(delayMs, input.signal);
    delayMs = Math.min(delayMs * 2, 5_000);
  }
  throw asError(input.signal.reason);
}

type TerminalOutput = { markTerminal?(meta?: StreamFrameMeta): Promise<unknown> };
type ReopenOutput = () => Promise<TerminalOutput | undefined>;
export type OpenAssignmentStream = (input: {
  readonly assignmentId: string; readonly ref: ExecutionRef;
}) => Promise<StreamFrameAppender & TerminalOutput>;

/** The abort may outlive its worker. Project from the accepted assignment even
 * when no execution scope survives. Durable source identities absorb repeats. */
export async function finishCancelledOutput(
  ledger: ConversationAssignmentLedger, open: OpenAssignmentStream, assignmentId: string, ref: ExecutionRef,
): Promise<void> {
  const envelope = ref.execution === "conversation" ? await ledger.conversationAssignmentForRecovery(assignmentId) : undefined;
  if (ref.execution === "conversation" && !envelope) throw new TypeError("Missing cancelled conversation identity");
  const ingress = envelope?.work.ingress;
  const streamMeta = ingress?.turnOrigin ? { turnOrigin: ingress.turnOrigin } : {};
  await closeAssignmentOutput(async () => {
    const stream = await open({ assignmentId, ref });
    if (stream.markTerminal && (!ingress || !isProgramOrigin(ingress))) {
      await new AssignmentInteractionProjector().drainAssignment({
        projectionDomain: ref.execution, assignmentId, ledger, stream, streamMeta,
      });
    }
    return stream;
  }, streamMeta);
}

/** Only permanent reclamation proves a missing stream was already closed. */
export async function withRetainedOutput<T>(operation: () => Promise<T>): Promise<T | undefined> {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof StreamReclaimedError)) throw error;
  }
}

export async function closeAssignmentOutput(open: ReopenOutput, meta?: StreamFrameMeta): Promise<void> {
  await withRetainedOutput(async () => (await open())?.markTerminal?.(meta));
}

export interface SealedBundleRecoveryLedger extends BundleAcknowledgementLedger {
  sealedBundleForRecovery(
    assignmentId: string,
  ): Promise<
    | { readonly kind: "not-sealed" }
    | { readonly kind: "sealed"; readonly bundle: SealedBundle }
  >;
}

/**
 * 重复接收/重启后的封包恢复:账本已封包则只恢复提交义务,未封包不做
 * 任何执行动作。权威存储损坏是致命错误,不参与重试。
 */
export async function resumeSealedSubmission(input: {
  readonly assignmentId: string;
  readonly ledger: SealedBundleRecoveryLedger;
  readonly reopenOutput: ReopenOutput;
  readonly owner: BundleSubmissionOwner;
  readonly context: AuthorityCallContext;
  readonly signal: AbortSignal;
  readonly rejectionPrefix: string;
}): Promise<boolean> {
  const recovered = await retryRemoteObligation(
    () => input.ledger.sealedBundleForRecovery(input.assignmentId),
    input.signal,
    (error) => error instanceof AuthorityStorageError,
  );
  if (recovered.kind === "not-sealed") return false;
  await retryDurableObligation(() => closeAssignmentOutput(input.reopenOutput), input.signal);
  await submitBundleUntilAcknowledged({
    bundle: recovered.bundle,
    owner: input.owner,
    ledger: input.ledger,
    context: input.context,
    signal: input.signal,
    rejectionPrefix: input.rejectionPrefix,
  });
  return true;
}
