import type {
  ContextTransformPort, EngineToolSpec, PersistedRunSpecHeader, PolicyGate, ProjectedToolDeclaration, ToolVisibilityStrategy,
} from "./contracts.js";

export function toProjectedDeclaration(tool: EngineToolSpec, deferLoading = tool.deferLoading): ProjectedToolDeclaration {
  return {
    name: tool.name,
    ...(tool.description !== undefined && { description: tool.description }),
    schema: tool.schema,
    ...(deferLoading && { deferLoading: true }),
  };
}

export function directVisibility(catalog: readonly EngineToolSpec[], catalogRev: string) {
  const sorted = [...catalog].sort((a, b) => a.name.localeCompare(b.name, "en-US"));
  return { catalogRev, visibleTools: sorted.map(tool => toProjectedDeclaration(tool)) };
}

const textModes = new WeakMap<ContextTransformPort, string>();

export function bindTextMode(port: ContextTransformPort, mode: string): ContextTransformPort {
  textModes.set(port, mode);
  return Object.freeze(port);
}

/** Custom callbacks declare behaviour by ID. An old unbound header cannot grant text execution. */
export function textActionBinding(port: ContextTransformPort): string | undefined {
  return textModes.get(port) ?? (port.afterTextOnlyTurn ? "custom" : undefined);
}

/** Read-only compatibility with openings written before strategies carried their own settings. */
interface LegacyStrategySettings {
  readonly codeModeMaxCalls?: number;
}

type Declaration = NonNullable<PersistedRunSpecHeader["toolVisibility"]>;
const builtin = new WeakMap<ToolVisibilityStrategy, {
  plan: ToolVisibilityStrategy["planVisibleTools"];
  configuration: NonNullable<Declaration["configuration"]>;
}>();

/** Built-in state belongs to a projection; client hooks belong to the logical run. */
export function releaseProjection(spec: { contextTransform?: ContextTransformPort; toolVisibilityStrategy?: ToolVisibilityStrategy },
  scope: { runId: string; branchId: string; scopeId: string }, terminal: boolean): void {
  const { contextTransform, toolVisibilityStrategy } = spec;
  if (contextTransform && (terminal || textModes.has(contextTransform))) {
    try { contextTransform.onRunClosed?.(scope); } catch { /* cleanup cannot affect settlement */ }
  }
  if (toolVisibilityStrategy && (terminal || builtin.has(toolVisibilityStrategy))) {
    try { toolVisibilityStrategy.onRunClosed?.(scope); } catch { /* same boundary */ }
  }
}

export function recoverableStrategy(
  strategy: ToolVisibilityStrategy,
  configuration: NonNullable<Declaration["configuration"]>,
): ToolVisibilityStrategy {
  builtin.set(strategy, { plan: strategy.planVisibleTools, configuration });
  return strategy;
}

export function describeVisibility(strategy: ToolVisibilityStrategy): Declaration {
  const saved = builtin.get(strategy);
  return {
    id: strategy.id,
    ...(saved?.plan === strategy.planVisibleTools ? { configuration: saved.configuration } : {}),
  };
}

export function legacyStrategySettings(declaration?: Declaration): LegacyStrategySettings {
  const bound = declaration?.id === "code-mode-orchestration"
    ? declaration.configuration?.maxNestedCallsPerBatch : undefined;
  return typeof bound === "number" ? { codeModeMaxCalls: bound } : {};
}

export function recordedVisibility(header?: PersistedRunSpecHeader): Declaration | undefined {
  if (header?.toolVisibility) return header.toolVisibility;
  const limit = (header as LegacyStrategySettings | undefined)?.codeModeMaxCalls;
  if (limit === undefined) return undefined;
  return { id: "code-mode-orchestration", configuration: { maxNestedCallsPerBatch: limit } };
}

export async function restoreVisibility(
  declaration: Declaration | undefined,
  supplied: ToolVisibilityStrategy | undefined,
  policyGate: PolicyGate,
): Promise<ToolVisibilityStrategy | undefined> {
  if (!declaration) return supplied;
  const { id, configuration } = declaration;
  if (configuration !== undefined) {
    const strategies = await import("./strategies.js");
    if (id === "code-mode-orchestration" && typeof configuration.maxNestedCallsPerBatch === "number") {
      const requested = supplied?.id === id ? describeVisibility(supplied).configuration?.maxNestedCallsPerBatch : undefined;
      const accepted = configuration.maxNestedCallsPerBatch;
      return strategies.createCodeModeOrchestrationStrategy({
        policyGate, maxNestedCallsPerBatch: typeof requested === "number" ? Math.min(requested, accepted) : accepted,
      });
    }
    if (id === "on-demand-tool-search") return strategies.createOnDemandToolSearchStrategy(configuration);
  } else if (supplied?.id === id && !builtin.has(supplied)) {
    return supplied;
  }
  // An unavailable extension cannot expose the underlying private catalog by falling back to full visibility.
  return { id, planVisibleTools: ({ catalogRev }) => ({ catalogRev, visibleTools: [] }) };
}
