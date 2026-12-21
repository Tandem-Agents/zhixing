import { randomUUID } from "node:crypto";
import { createAgentEngine, ExecutionStartRefusedError, type ModelPort, type ProjectedModelMessage } from "@zhixing-ai/agent-engine";
import { waitForRead } from "@zhixing-ai/core/interrupt";
import {
  extractJsonObject,
  type TextActionOutcome,
  type TextActionRequest,
  type TextCompletion,
  type TextActionProgress,
} from "@zhixing-ai/core/types";

/** Translate one text response into native proposals. Only AgentEngine schedules another attempt. */
export async function runTextActions<R>(
  spec: TextActionRequest<R>,
  deps: TextCompletion,
  signal?: AbortSignal,
): Promise<TextActionOutcome<R>> {
  if (signal?.aborted) return { kind: "error", reason: "aborted" };
  if (!Number.isSafeInteger(spec.maxRounds) || spec.maxRounds <= 0) return { kind: "exhausted", rounds: 0 };
  // The completion contract counts model contacts, including corrected responses.
  let round = 0;
  let feedback: string | undefined;
  let final: { result: R } | undefined;
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream(request) {
      const active = signal ? AbortSignal.any([signal, request.abortSignal]) : request.abortSignal;
      active.throwIfAborted();
      if (round >= spec.maxRounds) {
        feedback = "已达到轮次上限";
        yield { type: "stream_error", undelivered: true, retryable: false, error: new Error(feedback) };
        return;
      }
      report(deps, { round: ++round, phase: "deciding" });
      const history = previousResults(request.messages);
      if (feedback) history.push(feedback);
      const prompt = buildPrompt(spec, history);
      active.throwIfAborted();
      const decision = deps.consumeComplete
        ? await deps.consumeComplete(prompt, parseDecision, active)
        : parseDecision(await deps.complete(prompt, active));
      active.throwIfAborted();
      feedback = undefined;
      if (decision.kind === "call") {
        const key = { sourceIndex: 0, providerCallId: request.attemptId };
        yield { type: "tool_call_start", ...key, name: decision.tool };
        yield { type: "tool_call_delta", ...key, argsFragment: JSON.stringify(decision.input) ?? "" };
        yield { type: "tool_call_end", ...key };
        yield { type: "turn_end", stopReason: "tool_use" };
        return;
      }
      if (decision.kind === "final") {
        const parsed = spec.parseFinal(decision.payload);
        if (parsed.ok) {
          final = parsed;
          yield { type: "text_delta", text: JSON.stringify({ final: decision.payload }) };
          yield { type: "turn_end", stopReason: "end_turn" };
          return;
        }
        feedback = truncate(`（你的最终结果被拒绝：${parsed.reason} 请据此调整后重试。）`);
      } else {
        feedback = '（你上次的输出无法解析；请只输出 {"call":…} 或 {"final":…} 形式的 JSON。）';
      }
      yield {
        type: "stream_error",
        retryable: round < spec.maxRounds,
        retryAfterMs: 0,
        error: new Error(feedback),
      };
    },
  };
  // The text protocol proposes at most one action per response. Retain only its prompt.
  let prompt: { requestId: string; ask: (signal: AbortSignal) => Promise<boolean> } | undefined;
  const engine = createAgentEngine({ modelPort });
  const id = randomUUID();
  const handle = await engine.open(
    id,
    {
      target: {
        provider: "text",
        model: "completion",
        protocol: "json",
        endpoint: "local",
        authDomain: id,
      },
      limits: { maxSteps: spec.maxRounds, maxModelRetriesPerStep: spec.maxRounds - 1, retryBaseDelayMs: 0 },
      input: spec.goal,
      governance: {
        policyGate: {
          authorize(ctx) {
            const tool = spec.tools.find((t) => t.name === ctx.toolName);
            if (!tool) return { decision: "deny", reason: "Unknown tool", policyRev: id };
            if (!tool.confirm) return { decision: "allow", policyRev: id };
            const { callKey: requestId, args } = ctx;
            const confirm = tool.confirm;
            prompt = { requestId, ask: signal => confirm({ ...args }, signal) };
            return {
              decision: "require_approval",
              policyRev: id,
              ticket: {
                requestId,
                toolName: ctx.toolName,
                argsDigest: ctx.argsDigest,
                effectClass: ctx.effectClass,
                targetResources: ctx.targetResources,
                // These single-interaction prompts expire with this process.
                deadlineMs: Date.now() + 300_000,
                requiresCrossRestartDurability: false,
              },
            };
          },
        },
      },
      tools: spec.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        schema: { ...tool.inputSchema },
        effectClass: tool.readOnly ? "pure_read" : "external",
        async execute(args, ctx) {
          const active = signal ? AbortSignal.any([signal, ctx.abortSignal]) : ctx.abortSignal;
          if (!active.aborted) report(deps, { round, phase: "calling", tool: tool.name, input: args });
          if (active.aborted) throw new ExecutionStartRefusedError("cancelled_before_dispatch", "cancelled", "aborted");
          try {
            return truncate(stringify(await tool.run({ ...args }, active)));
          } catch (error) {
            // Do not ask for a second mutation while the first receipt is missing.
            if (!tool.readOnly) await engine.submit(ctx.runId, ctx.callKey, { type: "cancel" });
            throw error;
          }
        },
      })),
    },
    id,
  );
  const cancel = () => {
    void engine.submit(handle, "abort", { type: "cancel" }).catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    if (spec.tools.some((tool) => tool.confirm)) {
      for await (const { event } of engine.observe(handle)) {
        if (event.type === "run_terminal") break;
        if (event.type !== "approval_requested") continue;
        const { requestId, deadlineMs } = event.ticket;
        const ask = prompt?.requestId === requestId ? prompt.ask : undefined;
        prompt = undefined;
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0 || signal?.aborted) continue;
        // A silent UI cannot hold the observer. Expiry belongs to the engine, never submit it as a refusal.
        const expiry = new AbortController();
        const timer = setTimeout(() => expiry.abort(new DOMException("Approval expired", "TimeoutError")), remaining);
        const active = signal ? AbortSignal.any([signal, expiry.signal]) : expiry.signal;
        let approved = false;
        let reason: string | undefined;
        try {
          approved = !!ask && await waitForRead(active, () => ask(active));
        } catch (error) {
          reason = truncate(error instanceof Error ? error.message : String(error));
        } finally {
          clearTimeout(timer);
        }
        if (!active.aborted && Date.now() < deadlineMs)
          await engine.submit(handle, `decision:${requestId}`, {
            type: "approval_decision",
            requestId,
            approved,
            reason,
          });
      }
    }
    const outcome = await handle.waitForTerminal();
    if (outcome.status === "uncertain")
      return { kind: "error", uncertain: true, reason: "操作结果尚未确认" };
    if (signal?.aborted || outcome.cancelAccepted) return { kind: "error", reason: "aborted" };
    if (outcome.status === "completed" && final)
      return { kind: "done", result: final.result, rounds: round };
    if (round >= spec.maxRounds && (feedback || outcome.status === "limit_exceeded")) {
      return { kind: "exhausted", rounds: round };
    }
    return { kind: "error", reason: truncate(outcome.error?.message ?? outcome.status) };
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

function previousResults(messages: readonly ProjectedModelMessage[]): string[] {
  const history: string[] = [];
  for (const msg of messages)
    for (const block of msg.blocks) {
      if (block.type === "tool_call")
        history.push(truncate(`调用 ${block.name}（${stringify(block.args)}）`));
      if (block.type === "tool_result") {
        const value = block.content.map((part) => (part.type === "text" ? part.text : "")).join("");
        history.push(truncate(`${block.isError ? "调用失败" : "调用结果"}：${value}`));
      }
    }
  return history;
}

type Decision =
  | { kind: "call"; tool: string; input: unknown }
  | { kind: "final"; payload: unknown }
  | { kind: "unparsable" };

/** 解析 LLM 决策：抠 JSON → 判 `call` / `final`；任何不符返回 unparsable（由循环回灌纠错）。 */
function parseDecision(raw: string): Decision {
  const json = extractJsonObject(raw);
  if (json === undefined) return { kind: "unparsable" };
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return { kind: "unparsable" };
  }
  if (typeof data !== "object" || data === null) return { kind: "unparsable" };
  const rec = data as Record<string, unknown>;
  if ("final" in rec) return { kind: "final", payload: rec.final };
  if (rec.call && typeof rec.call === "object") {
    const call = rec.call as Record<string, unknown>;
    if (
      typeof call.tool === "string" &&
      call.input &&
      typeof call.input === "object" &&
      !Array.isArray(call.input)
    ) {
      return { kind: "call", tool: call.tool, input: call.input };
    }
  }
  return { kind: "unparsable" };
}

/** 拼每轮 prompt：目标 + 工具清单 + 输出格式 + 至今历史。站 LLM 视角，无设计者反思。 */
function buildPrompt<R>(spec: TextActionRequest<R>, history: string[]): string {
  const toolLines = spec.tools.map(
    (t) => `- ${t.name}：${t.description} 入参：${stringify(t.inputSchema)}`,
  );
  return [
    spec.goal,
    "",
    "可用工具：",
    ...toolLines,
    "",
    "每次只输出一个 JSON，二选一（不要解释、不要代码围栏）：",
    '  调用工具：{"call":{"tool":"工具名","input":{…}}}',
    '  给出最终结果：{"final": <最终结果>}',
    ...(history.length > 0 ? ["", "至今进展：", ...history] : []),
  ].join("\n");
}

/** 进度回调 —— best-effort：吞掉回调抛出的错误，不让进度报告坏掉主循环。 */
function report(deps: TextCompletion, progress: TextActionProgress): void {
  if (!deps.onProgress) return;
  try {
    deps.onProgress(progress);
  } catch {
    // 进度是观察通道，报告失败不影响任务本身
  }
}

const MAX_ENTRY_CHARS = 4000;

/** 单条历史超长则截断，控制 prompt 体积（轮数小、不引入摘要 LLM）。 */
function truncate(s: string): string {
  return s.length > MAX_ENTRY_CHARS ? `${s.slice(0, MAX_ENTRY_CHARS)}…（已截断）` : s;
}

function stringify(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}
