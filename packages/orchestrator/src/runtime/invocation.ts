import type { AssignmentEngineAuthority } from "@zhixing-ai/core/contracts";
import type { IEventBus } from "@zhixing-ai/core/events";
import type {
  AgentEventMap,
  LLMProvider,
  Message,
  RunResult,
  ThinkingConfig,
  ToolDefinition,
  ToolExecutionContext,
  TokenUsage,
} from "@zhixing-ai/core/types";
import type { ToolSecurity } from "../security/secure-executor.js";
import type { KernelRunEnvelope } from "./kernel-run-envelope.js";

/** Per-run product inputs. No implementation of the model or tool loop lives here. */
export interface RuntimeInvocation {
  readonly envelope: KernelRunEnvelope;
  readonly provider: LLMProvider;
  readonly model: string;
  readonly thinking?: ThinkingConfig;
  readonly contextWindow?: number;
  readonly inputCapabilities?: import("@zhixing-ai/core/types").ModelInputCapabilities;
  readonly maxOutputTokens?: number;
  readonly maxTurns?: number;
  readonly maxTokens?: number;
  readonly attention?: number;
  readonly task?: import("../tools/task.js").TaskBinding;
  readonly deadlineMs?: number;
  readonly messages: readonly Message[];
  readonly tools: readonly ToolDefinition[];
  readonly toolContext: ToolExecutionContext;
  readonly security?: ToolSecurity;
  readonly eventBus?: IEventBus<AgentEventMap>;
  readonly exemptTaskIndex?: number;
  readonly systemPrompt: () => string;
  readonly takeControl?: (key: string) => RunResult["pendingPostTurnControl"];
  readonly prepareWindow?: ReturnType<
    typeof import("@zhixing-ai/core/context").createModelWindow
  >["prepareWindow"];
  readonly maxRetries?: number;
  readonly finishOn?: string;
  /** Applied to the exact parent or child send view before the engine reserves. */
  readonly prepareModelRequest?: (request: import("@zhixing-ai/core/types").ChatRequest) => import("@zhixing-ai/core/types").ChatRequest;
  readonly project?: (
    input: import("@zhixing-ai/core/types").ChatRequest,
    summary?: string,
  ) => import("@zhixing-ai/core/types").ChatRequest;
  /** The sent prefix was seen even if the provider omitted its meter reading. */
  readonly onResponse?: (usage?: TokenUsage) => void;
  readonly onInput?: (messages: readonly Message[]) => void;
}

export interface RuntimeExecution {
  readonly authority?: AssignmentEngineAuthority;
  deliver?(envelope: KernelRunEnvelope): Promise<RunResult>;
  run(request: RuntimeInvocation): Promise<RunResult>;
}
