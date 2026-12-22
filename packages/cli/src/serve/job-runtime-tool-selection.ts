import { zhixingProfile } from "./zhixing-agent-profile.js";
import type { ToolDefinition } from "@zhixing-ai/core";
import type { JobExecutionInstruction } from "@zhixing-ai/core/contracts";
import { type AgentRoleProfile, taskChildToolNames } from "@zhixing-ai/orchestrator/profile";
import { LEGACY_COMPAT_BUILTIN_TOOLS } from "@zhixing-ai/tools-builtin";
import {
  createRuntimeToolProjection,
  type RuntimeToolProjection,
} from "@zhixing-ai/runtime-host/conversation-runtime-projection";

export interface JobRuntimeToolSelection {
  readonly profile: Readonly<AgentRoleProfile>;
  readonly runtimeTools: RuntimeToolProjection;
}

export type JobRuntimeCapabilities = Pick<
  import("@zhixing-ai/core/types").RuntimeExecutionProfile,
  "tools" | "mcpServers"
>;

/** Both hosts derive the environment, tool ceiling and model from the same assignment. */
export function projectJobAssignment(
  agentIdentity: NonNullable<Parameters<typeof zhixingProfile>[0]>["agentIdentity"],
  instruction: JobExecutionInstruction,
  workspace: import("@zhixing-ai/core/contracts").EnvironmentRequirement["workspace"] | null,
  selection = instruction.modelSelection,
) {
  const hasWorkspace = !!workspace;
  const baseProfile = zhixingProfile({ agentIdentity, hasWorkspace });
  const overrides = {
    ...(selection?.params && { params: selection.params }),
    ...(selection?.maxOutputPreference !== undefined && { maxOutputPreference: selection.maxOutputPreference }),
  };
  if (selection?.mode === "connection") {
    return {
      baseProfile, hasWorkspace, primaryRole: "main" as const,
      modelSelection: Object.freeze({
        mode: "override" as const, connectionId: selection.connectionId, model: selection.model, ...overrides,
      }),
    };
  }
  return {
    baseProfile, hasWorkspace, primaryRole: selection?.role ?? "main" as const,
    ...(Object.keys(overrides).length > 0 && { primaryRoleOverrides: Object.freeze(overrides) }),
    ...(instruction.model && { modelOverride: instruction.model }),
  };
}

/** Sign and mount the same requested set. A Job has no conversation log scope. */
export function unavailableJobTools(requested: ReadonlySet<string>, available: readonly string[]) {
  const inventory = new Set(available);
  if (!taskChildToolNames(requested, false).length) inventory.delete("Task");
  return [...requested].filter(name => !inventory.has(name));
}

export function selectJobRuntimeTools(
  input: Readonly<{
    instruction: JobExecutionInstruction;
    capabilities: JobRuntimeCapabilities;
    baseProfile: AgentRoleProfile;
    extraTools: readonly ToolDefinition[];
    executionMcpServers: readonly string[];
    implementation: RuntimeToolProjection["implementation"];
  }>,
): JobRuntimeToolSelection {
  const requested = new Set(input.capabilities.tools);
  if (
    input.instruction.tools &&
    (input.instruction.tools.some((tool) => !requested.has(tool)) ||
      requested.size !== new Set(input.instruction.tools).size)
  )
    throw new TypeError(
      "Job instruction tools differ from its frozen manifest",
    );
  const eligibleProfileTools = [...new Set([...input.baseProfile.enabledTools, ...LEGACY_COMPAT_BUILTIN_TOOLS])];
  const unknown = unavailableJobTools(requested, [...eligibleProfileTools, ...input.extraTools.map(tool => tool.name)]);
  if (unknown.length) throw new TypeError(`Job requested unavailable tools: ${unknown.sort().join(", ")}`);
  const unavailableServers = input.capabilities.mcpServers.filter(
    (server) => !input.executionMcpServers.includes(server),
  );
  if (unavailableServers.length) {
    throw new TypeError(
      `Job requested unavailable MCP servers: ${unavailableServers.join(", ")}`,
    );
  }
  const profile = Object.freeze({
    ...input.baseProfile,
    constraints: Object.freeze([...input.baseProfile.constraints]),
    enabledTools: Object.freeze(
      eligibleProfileTools.filter((tool) => requested.has(tool)),
    ),
    ...(input.baseProfile.capabilities
      ? { capabilities: Object.freeze({ ...input.baseProfile.capabilities }) }
      : {}),
  });
  return Object.freeze({
    profile,
    runtimeTools: createRuntimeToolProjection({
      extraTools: input.extraTools.filter((tool) => requested.has(tool.name)),
      executionMcpServers: [...input.capabilities.mcpServers],
      implementation: input.implementation,
    }),
  });
}
