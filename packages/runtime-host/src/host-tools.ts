import { ExecutionStartRefusedError, toolOperation } from "@zhixing-ai/agent-engine";
import { runContextStorage } from "@zhixing-ai/orchestrator/runtime";
import { scopedMeter } from "./engine-session.js";
import { foregroundTool, taskName } from "./foreground.js";
import {
  type ApprovalTicketSpec,
  type DurableParkedApprovalRecord,
  type EngineControlSurface,
  type EngineToolSpec,
  type FileTransactionalJournal,
  type PolicyAuthorizationContext,
  type PolicyGate,
} from "@zhixing-ai/agent-engine/durable";
import { DEFAULT_CONFIRMATION_TIMEOUT_MS, projectEditedApproval } from "@zhixing-ai/core/confirmation";
import { COMMITMENT_SIGNAL, type ToolDefinition, type ToolResult } from "@zhixing-ai/core/types";
import type { RunContext, RuntimeInvocation } from "@zhixing-ai/orchestrator/runtime";
import { SecurityBlockError, type ToolInspection } from "@zhixing-ai/orchestrator/security";
import { digest } from "./engine-transcript.js";

export type ToolAdapter = (
  tools: readonly ToolDefinition[],
  workingDirectory: string,
  journal?: FileTransactionalJournal,
) => readonly EngineToolSpec[];

/** The map holds only transient host callbacks. Authorization, edits and consumption belong to the journal. */
export function bindTools(
  request: RuntimeInvocation,
  adapter: ToolAdapter,
  root: string,
  delivery: import("./delivery.js").Delivery,
  journal?: FileTransactionalJournal,
) {
  const { security, toolContext, envelope } = request;
  const { engineRun, abortSignal } = envelope.control;
  // A bound assignment already has a durable dispatch and outcome under the call key.
  const observer = engineRun ? undefined : envelope.correctness.toolSideEffectObserver;
  const catalog = new Map(request.tools.map((tool) => [tool.name, tool]));
  const task = request.task;
  const childTools = new Map(task?.tools.map((tool) => [tool.name, tool]));
  for (const name of childTools.keys()) if (!catalog.has(name)) throw Error("超出委派工具范围: " + name);
  const rootScope = runContextStorage.getStore();
  const prepared = new Map<string, { inspection: ToolInspection; context?: RunContext; signal?: AbortSignal }>();
  const presentation = new Map<string, Pick<ToolResult, "presentation" | "committedToUser">>();
  const scope = (key: string, inspection: ToolInspection) =>
    "confirm:" + digest(JSON.stringify([key, inspection.scope]));
  const inspect = async (
    key: string,
    tool: ToolDefinition,
    args: Readonly<Record<string, unknown>>,
    runId = root,
    charges?: PolicyAuthorizationContext["modelCharges"],
    inspectionSignal?: AbortSignal,
  ) => {
    const scope = runId === root ? rootScope : task?.enter(runId);
    const context = scope && charges
      ? { ...scope, modelCallMetering: { meter: scopedMeter(charges, engineRun?.authorize) } }
      : scope;
    const evaluate = () =>
      security!.inspect(tool, { ...args }, {
        ...toolContext, toolCallId: key, ...(inspectionSignal && { abortSignal: inspectionSignal }),
      }, !prepared.has(key));
    const inspection = context ? await runContextStorage.run(context, evaluate) : await evaluate();
    prepared.set(key, { inspection, context, signal: inspectionSignal });
    return inspection;
  };
  const policy: PolicyGate = {
    async authorize(ctx: PolicyAuthorizationContext) {
      const tool = (ctx.runId === root ? catalog : childTools).get(ctx.toolName);
      const policyRev = "runtime-v1";
      if (!tool) return { decision: "deny", policyRev, reason: "该工具未获授权" };
      const max = tool.maxCallsPerTurn;
      if (max !== undefined && ctx.attempt) {
        const calls = ctx.attempt.closedCalls.filter((call) => call.name === ctx.toolName);
        if (calls.findIndex((call) => call.callKey === ctx.callKey) >= max) {
          return { decision: "deny", policyRev, reason: `每轮最多调用 ${max} 次 ${ctx.toolName}` };
        }
      }
      if (!security) {
        await envelope.correctness.authorizeToolExecution?.({
          toolName: tool.name,
          toolInput: { ...ctx.args },
        });
        return { decision: "allow", policyRev, terminateAfterCall: request.finishOn === tool.name };
      }
      try {
        const admission = await inspect(ctx.callKey, tool, ctx.args, ctx.runId, ctx.modelCharges, journal ? undefined : ctx.abortSignal);
        if (!admission.needsConfirmation) return { decision: "allow", policyRev };
        if (ctx.runId !== root) return { decision: "deny", policyRev, reason: "子运行没有新增审批权限" };
        const requestedAtMs = Date.now();
        return {
          decision: "require_approval",
          policyRev,
          ticket: {
            requestId: scope(ctx.callKey, admission),
            toolName: ctx.toolName,
            toolVersion: ctx.toolVersion,
            argsDigest: ctx.argsDigest,
            effectClass: ctx.effectClass,
            targetResources: ctx.targetResources,
            requestedAtMs,
            deadlineMs: requestedAtMs + DEFAULT_CONFIRMATION_TIMEOUT_MS,
            requiresCrossRestartDurability: !!journal,
          },
        };
      } catch (err) {
        return { decision: "deny", policyRev, reason: err instanceof Error ? err.message : "未能核实权限" };
      }
    },
  };

  const approve = async (
    engine: EngineControlSurface,
    runId: string,
    ticket: ApprovalTicketSpec,
    record?: DurableParkedApprovalRecord,
    signal = abortSignal,
  ) => {
    const { requestId, requestedAtMs, deadlineMs } = ticket;
    const inline = !record && [...prepared.entries()].find(([key, { inspection }]) => scope(key, inspection) === requestId)?.[1];
    if (inline && inline.signal) signal = inline.signal;
    const pending = async () => {
      if (!journal) return true;
      const state = await journal.snapshot(runId, { checkpoint: true });
      return state?.parked && !state.cancelAccepted && (!record || !state.checkpoint?.approvalDecisions?.[record.callKey]) &&
        state.pendingApprovals?.some(entry => entry.ticket.requestId === requestId) &&
        !Object.values(state.bufferedNotifications ?? {}).some(({ payload }) =>
          payload.notificationKind === "approval_decision" && payload.approvalRequestId === requestId);
    };
    if (signal?.aborted || !(await pending())) return;
    let decision = await engineRun?.readApproval(requestId);
    if (decision === undefined && Date.now() < deadlineMs) {
      if (requestedAtMs === undefined) throw new Error("Missing approval issue time");
      const tool = catalog.get(ticket.toolName);
      try {
        const action = record && tool
          ? await inspect(record.callKey, tool, record.args, root, undefined, signal)
          : inline && inline.inspection;
        if (signal?.aborted) return;
        if (!action || (record && scope(record.callKey, action) !== requestId))
          throw new SecurityBlockError("原审批的权限或对象已变更", ticket.toolName, "preflight");
        const response = await action.confirm({ requestId, requestedAtMs, deadlineMs });
        if (response === "steward") decision = { approved: true };
        else if (engineRun) decision = await engineRun.readApproval(requestId);
        else if (response.kind === "edit-then-allow") decision = projectEditedApproval(response);
        else decision = { approved: response.kind.startsWith("allow-") };
      } catch (err) {
        if (signal?.aborted) return;
        if (!(err instanceof SecurityBlockError)) throw err;
        const recorded = await engineRun?.readApproval(requestId);
        decision = recorded && !recorded.approved ? recorded : { approved: false, reason: err.message };
      }
      if (!await pending()) return;
    }
    if (!signal?.aborted) {
      const reply = decision?.approved !== false && Date.now() >= deadlineMs
        ? { approved: false, reason: "expired" }
        : decision ?? { approved: false, reason: "未收到有效审批" };
      await engine.submit(runId, "decision:" + requestId, { type: "approval_decision", requestId, ...reply });
    }
  };

  const wrapped: ToolDefinition[] = request.tools.map((tool) => ({
    ...tool,
    ...(tool.readReceipt && {
      readReceipt: (input: Readonly<Record<string, unknown>>, { toolCallId }: { toolCallId?: string }) => {
        const read = () => tool.readReceipt!(input, { toolCallId, turnId: envelope.identity.turnContext?.turnId ?? toolContext.turnId });
        return rootScope ? runContextStorage.run(rootScope, read) : read();
      },
    }),
    async call(args, ctx) {
      const id = ctx.toolCallId!;
      const entry = prepared.get(id);
      prepared.delete(id);
      if (security && !entry) throw new ExecutionStartRefusedError("permission_denied", "denied", "缺少本次工具调用的运行上下文");
      const monitor = toolOperation(tool, args).effectClass !== "pure_read" ? observer : undefined;
      const authorize = engineRun?.authorize && (async () => {
        const refused = () => new ExecutionStartRefusedError("permission_denied", "denied", "执行许可已失效");
        try {
          const check = await engineRun.authorize!();
          return check && (() => { try { check(); } catch { throw refused(); } });
        } catch { throw refused(); }
      });
      // Reject stale assignments before queuing. The executor checks the
      // same authority after admission, just before spending the rate limit.
      const check = authorize && await authorize();
      const token = monitor && (await monitor.start(tool, args));
      let result: ToolResult | undefined;
      try {
        // Bind the actual call once, with its own principal, child and payer.
        // An inspection must never re-enter an earlier context inside this one.
        const scope = entry?.context ?? rootScope;
        const refuse = (error: unknown): never => {
          if (error instanceof ExecutionStartRefusedError) throw error;
          if (ctx.abortSignal?.aborted)
            throw new ExecutionStartRefusedError("cancelled_before_dispatch", "cancelled", "执行前已取消");
          throw new ExecutionStartRefusedError("admission_refused", "denied",
            error instanceof Error ? error.message : "未获得本次工具调用所需的资源或权限");
        };
        const invoke = () => {
          if (entry) return entry.inspection.execute(ctx, refuse, authorize);
          const call = () => { check?.(); return tool.call(args, { ...toolContext, ...ctx }); };
          return ctx.atStart ? ctx.atStart(call) : call();
        };
        result = await (scope
          ? runContextStorage.run({ ...scope, toolCallKey: id }, invoke)
          : invoke());
        const control = !result.isError && request.takeControl?.(id);
        if (control) await delivery.control(id, control);
        if (result.presentation || result.committedToUser) {
          presentation.set(id, {
            ...(result.presentation && { presentation: result.presentation }),
            ...(result.committedToUser && { committedToUser: true }),
          });
        }
        return result.committedToUser
          ? { ...result, content: result.content + "\n" + COMMITMENT_SIGNAL }
          : result;
      } finally {
        if (!result || result.isError) request.takeControl?.(id);
        if (monitor)
          await monitor.finish(token, {
            status: result
              ? result.isError
                ? "failed"
                : "ok"
              : ctx.abortSignal?.aborted
                ? "aborted"
                : "failed",
          });
      }
    },
  }));
  const tools = adapter(wrapped, toolContext.workingDirectory, journal).map((spec) => {
    if (task && spec.name === taskName) {
      return foregroundTool(spec, task, (id, result) => {
        if (result.presentation) presentation.set(id, { presentation: result.presentation });
      });
    }
    const limits = security?.limits(spec.name);
    return !limits
      ? spec
      : {
          ...spec,
          timeoutMs: Math.min(limits.timeoutMs, spec.timeoutMs ?? Infinity),
          maxOutputBytes: Math.min(limits.maxOutputBytes, spec.maxOutputBytes ?? Infinity),
        };
  });
  const controls = new Map(
    request.tools.flatMap((tool) =>
      tool.exclusiveInitialControl
        ? [[tool.name, tool.exclusiveInitialControl.validateInput] as const]
        : [],
    ),
  );
  return {
    policy,
    tools,
    approve,
    controls,

    presentation: (key: string) => presentation.get(key),
  };
}
