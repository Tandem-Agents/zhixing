import { randomUUID } from "node:crypto";
import type {
  AssignmentEngineAuthority,
  AssignmentEngineRun,
  DispatchEnvelope,
  Digest,
  ModelCallResourceMeter,
  ResourceReservationPort,
  AuthorityCallContext,
} from "@zhixing-ai/core/contracts";
import { bindLeaseMeter } from "@zhixing-ai/core/contracts";
import type { ConversationAssignmentLedger } from "@zhixing-ai/executor";
import { dispatchEnvelopeDigest } from "@zhixing-ai/core/protocol";
import { retryResourceUsage } from "./conversation-admission-retry.js";

export interface WorkerExecution {
  readonly engineRun?: AssignmentEngineRun;
}

/** A device change and expiry remain observable during the engine's last asynchronous admission. */
export function assignmentAuthorization(
  authorize: (retain: (check: () => void) => void) => Promise<unknown>,
  assertCurrent?: () => void,
): NonNullable<AssignmentEngineRun["authorize"]> {
  return async () => {
    assertCurrent?.();
    let checkLease: (() => void) | undefined;
    await authorize(check => { checkLease = check; });
    const check = () => { assertCurrent?.(); checkLease?.(); };
    check();
    return check;
  };
}

/** A receipt authorizes opening once. Only a matching started address can be reclaimed. */
export async function claimWorkerExecution(
  envelope: DispatchEnvelope,
  ledger: ConversationAssignmentLedger,
  authority: AssignmentEngineAuthority | undefined,
  generation: (() => Digest) | undefined,
): Promise<WorkerExecution | undefined> {
  const id = envelope.assignmentId;
  if (generation && !authority) throw Error("未装配执行引擎的权威账本");
  if (!authority) return (await ledger.start(id)).started ? {} : undefined;
  if (!generation) throw Error("执行设备代际不可核实");
  const prior = await ledger.executionForHandoff(envelope);
  if (!prior) return;
  const inputDigest = dispatchEnvelopeDigest(envelope);
  const deviceDigest = generation();
  const readApproval: AssignmentEngineRun["readApproval"] = key =>
    ledger.approvalDecision(id, key);
  const assertCurrent = () => {
    if (generation() !== deviceDigest) throw Error("执行设备代际已变更");
  };
  const authorize = assignmentAuthorization(
    retain => ledger.authorizeToolExecution(id, envelope.permissionLease, retain), assertCurrent,
  );
  if (prior.kind === "received") {
    const binding = {
      v: 1 as const,
      runId: randomUUID(),
      authorityId: authority.id,
      inputDigest,
      deviceDigest,
      providerIds: [],
    };
    if (!(await ledger.start(id, binding)).started) return;
    return { engineRun: { binding, mode: "open", readApproval, authorize } };
  }
  const binding = prior.binding;
  if (
    binding.v !== 1 ||
    binding.inputDigest !== inputDigest ||
    binding.authorityId !== authority.id ||
    binding.deviceDigest !== deviceDigest
  )
    throw Error("原指派对应的执行身份已变化，等待所有者核实");
  const state = await authority.inspect(binding);
  if (state === "active") return;
  if (state === "missing") throw Error("已启动的指派缺少可信运行记录，不能重新执行");
  if (state === "recoverable") await authorize();
  return {
    engineRun: { binding, mode: state === "recoverable" ? "resume" : "deliver", readApproval, authorize },
  };
}

export function assignmentModelMeter(
  envelope: DispatchEnvelope,
  resources: () => Pick<ResourceReservationPort, "reserveUsage" | "consume">,
  signal: AbortSignal | undefined,
  context: (id: string) => AuthorityCallContext,
  observe?: (operation: "reserveUsage" | "consume", work: () => Promise<void>) => Promise<void>,
): ModelCallResourceMeter {
  const lease = envelope.resourceLease;
  return bindLeaseMeter(lease, envelope.assignmentId + ":model", (method, usage) => {
    const work = () => retryResourceUsage(() =>
      resources()[method](lease, usage, context(usage.usageId)), method === "reserveUsage" ? signal : undefined);
    return observe ? observe(method, work) : work();
  }).meter;
}
