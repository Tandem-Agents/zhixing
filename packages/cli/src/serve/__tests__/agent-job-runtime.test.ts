import type { AgentYield } from "@zhixing-ai/core/types";
import type { IConfirmationBroker } from "@zhixing-ai/core/confirmation";
import type { ToolSideEffectObserver } from "@zhixing-ai/core";
import type {
  AgentRuntime,
  KernelRunEnvelope,
  KernelRunEvent,
  KernelTerminal,
} from "@zhixing-ai/orchestrator/runtime";
import { describe, expect, it, vi } from "vitest";
import { createAgentJobRuntimePort } from "../agent-job-runtime.js";

const instruction = {
  kind: "agent-turn",
  prompt: "perform scheduled work",
} as const;

const KERNEL_EVENT_EXACT_SET: readonly KernelRunEvent[] = [
  { type: "text_delta", text: "hello" },
  { type: "thinking_block_start" },
  { type: "thinking_delta", thinking: "reason" },
  { type: "thinking_block_end" },
  {
    type: "assistant_message",
    message: { role: "assistant", content: [{ type: "text", text: "done" }] },
  },
  { type: "tool_start", id: "t1", name: "read", input: { path: "a" } },
  {
    type: "tool_end",
    id: "t1",
    name: "read",
    result: { content: "ok" },
    duration: 1,
  },
  {
    type: "turn_complete",
    turnCount: 1,
    usage: { inputTokens: 1, outputTokens: 1 },
  },
];

function completedRunResult(
  terminal: KernelTerminal = {
    reason: "completed",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
    },
    usage: { inputTokens: 1, outputTokens: 2 },
  },
) {
  return {
    terminal,
    artifacts: {
      runRecord: {
        timestamp: "2026-08-29T00:00:00.000Z",
        messages: [],
      },
      newMessages: [],
      durationMs: 1,
    },
  };
}

function runOptions(signal = new AbortController().signal) {
  return {
    abortSignal: signal,
    onProtocolEvent: vi.fn(async () => undefined),
    authorizeToolExecution: vi.fn(async () => []),
    toolSideEffectObserver: {} as ToolSideEffectObserver,
    assignmentMutations: {} as never,
    globalQuery: {} as never,
    assignmentIssuedAt: "2026-08-29T00:00:00.000Z",
    modelCallResourceMeter: {} as never,
    resourceReservation: {
      port: {} as never,
      parentLease: {} as never,
      contextFor: () => ({}) as never,
    },
  };
}

async function createHandle(runtime: AgentRuntime) {
  runtime.executionProfile ??= () => ({ tools: ["read"], mcpServers: [], providerIds: [] });
  return createAgentJobRuntimePort({
    create: vi.fn(async () => runtime),
  }).create({
    taskId: "task-1",
    jobRunId: "job-run-1",
    capabilities: { tools: ["read"], mcpServers: [] },
    confirmationBroker: {} as IConfirmationBroker,
  });
}

describe("agent job runtime structured lifecycle", () => {
  it("rejects and disposes a factory runtime that widens the frozen manifest before execution", async () => {
    const runtime = Object.assign({} as AgentRuntime, {
      executionProfile: () => ({ tools: ["read", "mcp__later__tool"], mcpServers: ["later"], providerIds: [] }),
      run: vi.fn(), dispose: vi.fn(async () => undefined),
    });
    const handle = await createHandle(runtime);
    await expect(handle.run(instruction, runOptions()).next()).rejects.toThrow("frozen manifest");
    expect(runtime.run).not.toHaveBeenCalled();
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
    await handle.dispose();
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
  });
  it("constructs the durable job Envelope with one identity and all Correctness ports", async () => {
    let captured: KernelRunEnvelope | undefined;
    const runtime = Object.assign({} as AgentRuntime, {
      run: vi.fn(async (envelope: KernelRunEnvelope) => {
        captured = envelope;
        return completedRunResult();
      }),
      dispose: vi.fn(async () => undefined),
    });
    const handle = await createHandle(runtime);
    const options = runOptions();
    const generator = handle.run(instruction, options);
    await expect(generator.next()).resolves.toMatchObject({ done: true });

    expect(captured!.modelInput.messages).toHaveLength(1);
    expect(captured!.identity).toMatchObject({
      turnIndex: 0,
      source: "scheduler",
    });
    expect(captured!.control).toMatchObject({
      modelCallResourceMeter: options.modelCallResourceMeter,
    });
    expect(captured!.correctness).toMatchObject({
      authorizeToolExecution: options.authorizeToolExecution,
      toolSideEffectObserver: options.toolSideEffectObserver,
      assignmentMutations: options.assignmentMutations,
      globalQuery: options.globalQuery,
      assignmentIssuedAt: options.assignmentIssuedAt,
      resourceReservation: options.resourceReservation,
    });
    expect(captured!.observation.onProtocolEvent).toBeTypeOf("function");
    expect(captured!.observation.onEvent).toBeTypeOf("function");
  });

  it("streams yields and joins one runtime task before returning", async () => {
    const dispose = vi.fn(async () => undefined);
    const runtime = Object.assign({} as AgentRuntime, {
      run: vi.fn(async (envelope: KernelRunEnvelope) => {
        envelope.observation.onEvent?.({ type: "text_delta", text: "hello" });
        return completedRunResult();
      }),
      dispose,
    });
    const handle = await createHandle(runtime);
    const generator = handle.run(instruction, runOptions());

    await expect(generator.next()).resolves.toEqual({
      done: false,
      value: { type: "text_delta", text: "hello" },
    });
    await expect(generator.next()).resolves.toMatchObject({
      done: true,
      value: {
        status: "completed",
        summary: "done",
      },
    });
    await handle.dispose();

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      terminal: {
        reason: "max_turns",
        maxTurns: 4,
        usage: { inputTokens: 1, outputTokens: 2 },
      } as const,
      summary: "Job execution reached 4 turns",
    },
    {
      terminal: {
        reason: "aborted",
        usage: { inputTokens: 1, outputTokens: 2 },
      } as const,
      summary: "Job execution was aborted",
    },
    {
      terminal: {
        reason: "error",
        error: {
          name: "AgentError",
          message: "provider failed",
          type: "provider_error",
          recoverable: true,
        },
        usage: { inputTokens: 1, outputTokens: 2 },
      } as const,
      summary: "provider failed",
    },
  ])("projects $terminal.reason into the durable job failure result", async ({ terminal, summary }) => {
    const runtime = Object.assign({} as AgentRuntime, {
      run: vi.fn(async () => completedRunResult(terminal)),
      dispose: vi.fn(async () => undefined),
    });
    const handle = await createHandle(runtime);
    const result = await handle.run(instruction, runOptions()).next();

    expect(result).toMatchObject({
      done: true,
      value: {
        status: "failed",
        summary,
        usage: { inputTokens: 1, outputTokens: 2 },
      },
    });
  });

  it("explicitly projects the complete Kernel event set into the durable job stream", async () => {
    const runtime = Object.assign({} as AgentRuntime, {
      run: vi.fn(async (envelope: KernelRunEnvelope) => {
        for (const event of KERNEL_EVENT_EXACT_SET) {
          await envelope.observation.onEvent?.(event);
        }
        return completedRunResult();
      }),
      dispose: vi.fn(async () => undefined),
    });
    const handle = await createHandle(runtime);
    const generator = handle.run(instruction, runOptions());
    const received: AgentYield[] = [];
    while (true) {
      const next = await generator.next();
      if (next.done) break;
      received.push(next.value);
    }

    expect(received).toEqual(KERNEL_EVENT_EXACT_SET);
    for (const [index, event] of received.entries()) {
      expect(event).not.toBe(KERNEL_EVENT_EXACT_SET[index]);
    }
  });

  it("fails closed when a runtime supplies an incomplete Kernel event", async () => {
    const runtime = Object.assign({} as AgentRuntime, {
      run: vi.fn(async (envelope: KernelRunEnvelope) => {
        const onEvent = envelope.observation.onEvent;
        if (!onEvent) throw new Error("Kernel event observer is missing");
        Reflect.apply(onEvent, undefined, [{ type: "text_delta" }]);
        return completedRunResult();
      }),
      dispose: vi.fn(async () => undefined),
    });
    const handle = await createHandle(runtime);
    await expect(
      handle.run(instruction, runOptions()).next(),
    ).rejects.toThrow("Incomplete AgentYield variant");
  });

  it("propagates a runtime rejection once and consumes its promise", async () => {
    const runtimeFailure = new Error("runtime failed");
    const disposeFailure = new Error("dispose failed");
    const runtime = Object.assign({} as AgentRuntime, {
      run: vi.fn(async () => {
        throw runtimeFailure;
      }),
      dispose: vi.fn(async () => {
        throw disposeFailure;
      }),
    });
    const handle = await createHandle(runtime);
    const generator = handle.run(instruction, runOptions());

    await expect(generator.next()).rejects.toBe(runtimeFailure);
    await expect(handle.dispose()).rejects.toBe(disposeFailure);
  });

  it("routes a synchronous runtime failure through the same joined cleanup", async () => {
    const runtimeFailure = new Error("runtime failed synchronously");
    const dispose = vi.fn(async () => undefined);
    const runtime = Object.assign({} as AgentRuntime, {
      run: vi.fn(() => {
        throw runtimeFailure;
      }),
      dispose,
    });
    const handle = await createHandle(runtime);

    await expect(
      handle.run(instruction, runOptions()).next(),
    ).rejects.toBe(runtimeFailure);
    await expect(handle.dispose()).resolves.toBeUndefined();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("aborts, joins and disposes when the consumer returns early", async () => {
    const dispose = vi.fn(async () => undefined);
    const runtime = Object.assign({} as AgentRuntime, {
      run: vi.fn(
        (envelope: KernelRunEnvelope) =>
          new Promise<ReturnType<typeof completedRunResult>>((_, reject) => {
            envelope.observation.onEvent?.({ type: "text_delta", text: "first" });
            envelope.control.abortSignal!.addEventListener(
              "abort",
              () => reject(envelope.control.abortSignal!.reason),
              { once: true },
            );
          }),
      ),
      dispose,
    });
    const handle = await createHandle(runtime);
    const generator = handle.run(instruction, runOptions());

    await expect(generator.next()).resolves.toMatchObject({ done: false });
    await expect(generator.return(completedRunResult() as never)).resolves.toMatchObject({
      done: true,
    });
    await handle.dispose();

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("backs up a slow job consumer and releases pending observations on disposal", async () => {
    let sent = 0;
    const dispose = vi.fn(async () => undefined);
    const runtime = Object.assign({} as AgentRuntime, {
      async run(envelope: KernelRunEnvelope) {
        for (let i = 0; i < 64 && !envelope.control.abortSignal?.aborted; i++) {
          sent++;
          await envelope.observation.onEvent?.({type:"text_delta", text:"a".repeat(4096)});
        }
        return completedRunResult();
      }, dispose,
    });
    const handle = await createHandle(runtime);
    const stream = handle.run(instruction, runOptions());
    expect((await stream.next()).done).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(sent).toBe(1);
    await handle.dispose();
    expect(sent).toBe(1);
    expect(dispose).toHaveBeenCalledOnce();
    await stream.return(completedRunResult() as never);
  });

  it("handle disposal joins a suspended generator without an unhandled rejection", async () => {
    const dispose = vi.fn(async () => undefined);
    const runtime = Object.assign({} as AgentRuntime, {
      run: vi.fn(
        (envelope: KernelRunEnvelope) =>
          new Promise<ReturnType<typeof completedRunResult>>((_, reject) => {
            envelope.observation.onEvent?.({ type: "text_delta", text: "first" });
            envelope.control.abortSignal!.addEventListener(
              "abort",
              () => reject(envelope.control.abortSignal!.reason),
              { once: true },
            );
          }),
      ),
      dispose,
    });
    const handle = await createHandle(runtime);
    const generator = handle.run(instruction, runOptions());
    await generator.next();

    await expect(handle.dispose()).resolves.toBeUndefined();
    await expect(generator.next()).rejects.toThrow(
      "Job runtime consumer stopped before completion",
    );
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("forwards caller abort and still releases the runtime exactly once", async () => {
    const caller = new AbortController();
    const dispose = vi.fn(async () => undefined);
    const runtime = Object.assign({} as AgentRuntime, {
      run: vi.fn(
        (envelope: KernelRunEnvelope) =>
          new Promise<ReturnType<typeof completedRunResult>>((_, reject) => {
            if (envelope.control.abortSignal!.aborted) {
              reject(envelope.control.abortSignal!.reason);
              return;
            }
            envelope.control.abortSignal!.addEventListener(
              "abort",
              () => reject(envelope.control.abortSignal!.reason),
              { once: true },
            );
          }),
      ),
      dispose,
    });
    const handle = await createHandle(runtime);
    const generator = handle.run(instruction, runOptions(caller.signal));
    const next = generator.next();
    caller.abort(new Error("caller aborted"));

    await expect(next).rejects.toThrow("caller aborted");
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("cannot start work after the handle has been disposed", async () => {
    const runtime = Object.assign({} as AgentRuntime, {
      run: vi.fn(async () => completedRunResult()),
      dispose: vi.fn(async () => undefined),
    });
    const create = vi.fn(async () => runtime);
    const handle = await createAgentJobRuntimePort({ create }).create({
      taskId: "task-1",
      jobRunId: "job-run-1",
      capabilities: { tools: [], mcpServers: [] },
      confirmationBroker: {} as IConfirmationBroker,
    });

    await handle.dispose();
    await expect(
      handle.run(instruction, runOptions()).next(),
    ).rejects.toThrow("disposed");
    expect(create).not.toHaveBeenCalled();
  });
});
