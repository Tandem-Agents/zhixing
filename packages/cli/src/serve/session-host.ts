import { RuntimeHost, type RuntimeHostOptions } from "@zhixing-ai/runtime-host";
import type { DecorateRunBusFn } from "@zhixing-ai/orchestrator/runtime";
import type { ProviderCredentialProjection } from "@zhixing-ai/providers";
import { createRunEventSubscribers } from "../render-events.js";
import { createStdoutWriter } from "../screen/index.js";
import { createBlockedRenderer } from "../security/index.js";
import { bindHostExecution } from "../runtime/engine-adapters.js";
import { createHostKernelModelProviderFactory, createHostKernelRuntimeEnvironmentFactory } from "../runtime/kernel-runtime-bindings.js";
import type { ModelRuntimePort } from "../runtime/model-runtime-port.js";
import type {
  RuntimeModelConfigurationProjection,
  RuntimeKernelEnvironmentConfigurationProjection,
} from "../runtime/runtime-configuration-projections.js";
import { createCliTurnContextProviders, type BuiltinTurnContextDeps } from "../runtime/turn-context-providers.js";
import { createSessionSegmentDeps } from "./segment-deps.js";

export interface SessionHostInput extends Pick<RuntimeHostOptions,
  "systemProtectedPaths" | "createLogRecords" | "subAgentSkillIndex" | "subAgentSupplementalTools"> {
  readonly zhixingHome: string;
  readonly modelConfiguration: RuntimeModelConfigurationProjection;
  readonly kernelEnvironmentConfiguration: RuntimeKernelEnvironmentConfigurationProjection;
  readonly credentials: ProviderCredentialProjection;
  readonly modelRuntimePort?: ModelRuntimePort;
  readonly interactions: NonNullable<RuntimeHostOptions["confirmationLifecycleObserver"]>;
  readonly deviceCapacity: NonNullable<RuntimeHostOptions["deviceCapacity"]>;
}

export function createSessionFeedback(forward?: DecorateRunBusFn) {
  const writer = createStdoutWriter();
  const render = createRunEventSubscribers({ writer });
  const decorateRunBus: DecorateRunBusFn = ctx => {
    const close = render(ctx);
    const stopForward = forward?.(ctx);
    return () => {
      try { close(); } finally { stopForward?.(); }
    };
  };
  return { decorateRunBus, onSecurityBlocked: createBlockedRenderer(writer) };
}

/** Both roles consume the signed assignment. Only an owner has live, unassigned views. */
export function createSessionHost(
  options: SessionHostInput,
  live?: BuiltinTurnContextDeps,
  feedback = createSessionFeedback(),
) {
  return new RuntimeHost({
    execution: bindHostExecution(options.zhixingHome),
    modelProvider: createHostKernelModelProviderFactory({
      configuration: options.modelConfiguration, credentials: options.credentials,
      modelRuntimePort: options.modelRuntimePort,
    }),
    runtimeEnvironment: createHostKernelRuntimeEnvironmentFactory({
      zhixingHome: options.zhixingHome, configuration: options.kernelEnvironmentConfiguration,
    }),
    createLogRecords: options.createLogRecords,
    deviceCapacity: options.deviceCapacity,
    confirmationLifecycleObserver: options.interactions,
    systemProtectedPaths: options.systemProtectedPaths,
    subAgentSkillIndex: options.subAgentSkillIndex,
    subAgentSupplementalTools: options.subAgentSupplementalTools,
    turnContextProviders: () => createCliTurnContextProviders(live),
    segmentDeps: createSessionSegmentDeps(live),
    decorateRunBus: feedback.decorateRunBus,
    onSecurityBlocked: feedback.onSecurityBlocked,
  });
}
