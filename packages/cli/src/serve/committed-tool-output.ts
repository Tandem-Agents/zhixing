import { randomUUID } from "node:crypto";
import type {
  AssignmentActivationProof,
  DispatchEnvelope,
  RunExecutorPort,
  ToolOutputRequest,
  ToolOutputView,
} from "@zhixing-ai/core/contracts";
import { canonicalize } from "@zhixing-ai/core/protocol";
import type { PublishedToolOutput } from "@zhixing-ai/core/types";
import type { InProcessDispatchContextFactory } from "@zhixing-ai/owner-kernel/conversation-assignment";

/** Use the committed assignment as provenance. Only the current owner signs a page. */
export async function readCommittedToolOutput(
  request: ToolOutputRequest,
  outputs: readonly PublishedToolOutput[],
  dispatch: {
    readonly envelope: DispatchEnvelope;
    readonly activation: AssignmentActivationProof<"conversation"> | AssignmentActivationProof<"job">;
  },
  route: () => { executor: RunExecutorPort; contexts: InProcessDispatchContextFactory },
): Promise<ToolOutputView> {
  const {run, index, page} = request;
  const {envelope, activation} = dispatch;
  const {assignmentId,executorId} = envelope;
  const entry = outputs[index];
  const capability = envelope.capabilities[0];
  if (!Number.isSafeInteger(index) || !entry || !capability ||
      canonicalize(activation.ref) !== canonicalize(run) ||
      activation.assignmentId !== assignmentId || activation.executorId !== executorId)
    throw Error("原指派未发布该项输出");
  const view = { ...entry, count: outputs.length };
  if (!page) return view;
  if (canonicalize(page.ref) !== canonicalize(entry.spillRef))
    throw Error("读取引用与原结算不符");
  const { executor, contexts } = route();
  if (!executor.readToolOutput) throw Error("原执行端不支持读取原件");
  const runId = run.execution === "job" ? run.jobRunId : run.runId;
  const body = {runId, ref:entry.spillRef, offset:page.offset, limit:page.limit, activation, capability};
  const context = contexts.create(assignmentId,"executor.readToolOutput",{
    requestId:"output:"+randomUUID(), body,
  });
  const bytes = await executor.readToolOutput(assignmentId,body,context);
  return { ...view, bytes };
}
