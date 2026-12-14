import { createRunStream } from "@zhixing-ai/runtime-host";
import { extractText, userMessage } from "@zhixing-ai/core";
import { publishedToolOutputs, type AgentYield } from "@zhixing-ai/core/types";
import { type IConfirmationBroker } from "@zhixing-ai/core/confirmation";
import type { JobExecutionInstruction } from "@zhixing-ai/core/contracts";
import {
  toRunEvent,
  assertKernelTerminal,
  type AgentRuntime,
  type KernelTerminal,
} from "@zhixing-ai/orchestrator/runtime";
import type {
  JobRunOutcome,
  JobRuntimePort,
  JobRuntimeRunOptions,
} from "./job-assignment-worker.js";
import type { JobRuntimeCapabilities } from "./job-runtime-tool-selection.js";

export interface AgentJobRuntimeFactory {
  readonly engineAuthority?: import("@zhixing-ai/core/contracts").AssignmentEngineAuthority;
  create(
    instruction: JobExecutionInstruction,
    confirmationBroker: IConfirmationBroker,
    capabilities: JobRuntimeCapabilities,
    workspaceBinding?: Parameters<JobRuntimePort["create"]>[0]["workspaceBinding"],
    modelSelection?: Parameters<JobRuntimePort["create"]>[0]["modelSelection"],
  ): Promise<AgentRuntime>;
}

function unhandledDurableJobKernelTerminal(terminal: never): never {
  throw new TypeError(`Unhandled durable-job Kernel terminal: ${String(terminal)}`);
}

/** Kernel terminal → durable job product result projection. */
function projectKernelTerminalToDurableJobOutcome(
  terminal: KernelTerminal,
): JobRunOutcome {
  assertKernelTerminal(terminal);
  switch (terminal.reason) {
    case "completed":
      return {
        status: "completed",
        summary: extractText(terminal.message),
        contentAssets: [],
        usage: terminal.usage,
      };
    case "max_turns":
      return {
        status: "failed",
        summary: `Job execution reached ${terminal.maxTurns} turns`,
        contentAssets: [],
        usage: terminal.usage,
      };
    case "aborted":
      return {
        status: "failed",
        summary: "Job execution was aborted",
        contentAssets: [],
        usage: terminal.usage,
      };
    case "error":
      return {
        status: "failed",
        summary: terminal.error.message,
        contentAssets: [],
        usage: terminal.usage,
      };
    default:
      return unhandledDurableJobKernelTerminal(terminal);
  }
}

/** Bridges the canonical AgentRuntime into the executor-owned job runtime contract. */
export function createAgentJobRuntimePort(
  factory: AgentJobRuntimeFactory,
): JobRuntimePort {
  return {
    get engineAuthority() { return factory.engineAuthority; },
    async create({ confirmationBroker, capabilities, workspaceBinding, modelSelection }) {
      let runtime: AgentRuntime | undefined;
      let activeJoin: (() => Promise<void>) | undefined;
      let activeUnlinkAbort: (() => void) | undefined;
      let disposeTask: Promise<void> | undefined;
      let handleDisposed = false;

      const disposeOnce = (): Promise<void> => {
        if (!runtime) return Promise.resolve();
        disposeTask ??= runtime.dispose("session-dispose");
        return disposeTask;
      };

      return {
        async *run(
          instruction: JobExecutionInstruction,
          options: JobRuntimeRunOptions,
        ): AsyncGenerator<AgentYield, JobRunOutcome> {
          if (handleDisposed) {
            throw new Error("A disposed job runtime handle cannot execute");
          }
          if (runtime) {
            throw new Error("A job runtime handle may execute only one instruction");
          }
          runtime = await factory.create(
            instruction,
            confirmationBroker,
            capabilities,
            workspaceBinding,
            modelSelection,
          );
          if (handleDisposed) {
            await disposeOnce();
            throw new Error("A disposed job runtime handle cannot execute");
          }
          const actual = runtime.executionProfile?.();
          const same = (left: readonly string[], right: readonly string[]) =>
            JSON.stringify([...new Set(left)].sort()) === JSON.stringify([...new Set(right)].sort());
          if (!actual || !same(actual.tools, capabilities.tools) || !same(actual.mcpServers, capabilities.mcpServers)) {
            await disposeOnce();
            throw new TypeError("Job runtime capabilities differ from its frozen manifest");
          }
          const stop = new AbortController();
          const unlinkAbort = forwardAbort(options.abortSignal, stop);
          activeUnlinkAbort = unlinkAbort;
          const stream = createRunStream(emit => runtime!.run({
            modelInput: {
              messages: [
                {
                  ...userMessage(instruction.prompt),
                  inputIdentity: {
                    id: options.runId ?? options.assignmentId ?? "scheduled-job",
                    source: { kind: "system", subsystem: "scheduled-job" },
                  },
                },
              ],
            },
            identity: { turnIndex: 0, source: "scheduler", runId: options.runId, assignmentId: options.assignmentId },
            control: {
              engineRun: options.engineRun,
              abortSignal: stop.signal,
              modelCallResourceMeter: options.modelCallResourceMeter,
            },
            correctness: {
              authorizeToolExecution: options.authorizeToolExecution,
              toolSideEffectObserver: options.toolSideEffectObserver,
              assignmentMutations: options.assignmentMutations,
              globalQuery: options.globalQuery,
              assignmentIssuedAt: options.assignmentIssuedAt,
              resourceReservation: options.resourceReservation,
            },
            observation: {
              onEvent: (event) => emit(toRunEvent(event)),
              onProtocolEvent: (event) => options.onProtocolEvent(event),
            },
          }), () => stop.abort(new Error("Job runtime consumer stopped before completion")));
          activeJoin = stream.close;
          let primaryFailure = false;
          try {
            const result = yield* stream.read();
            const toolOutputs = publishedToolOutputs(result.artifacts.newMessages);
            return {
              ...projectKernelTerminalToDurableJobOutcome(result.terminal),
              ...(toolOutputs.length && { toolOutputs }),
              ...(result.artifacts.engineTerminal && { engineTerminal: result.artifacts.engineTerminal }),
            };
          } catch (error) {
            primaryFailure = true;
            throw error;
          } finally {
            unlinkAbort();
            activeUnlinkAbort = undefined;
            activeJoin = undefined;
            try {
              await disposeOnce();
            } catch (error) {
              if (!primaryFailure) throw error;
            }
          }
        },
        async dispose() {
          handleDisposed = true;
          activeUnlinkAbort?.();
          activeUnlinkAbort = undefined;
          await activeJoin?.();
          await disposeOnce();
        },
      };
    },
  };
}

function forwardAbort(
  source: AbortSignal,
  target: AbortController,
): () => void {
  const abort = () => target.abort(source.reason);
  if (source.aborted) {
    abort();
    return () => undefined;
  }
  source.addEventListener("abort", abort, { once: true });
  return () => source.removeEventListener("abort", abort);
}
