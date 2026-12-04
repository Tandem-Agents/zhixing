import type { ToolVisibilityStrategy } from "./contracts.js";

const settings = Symbol("code mode recovery settings");
type Builtin = ToolVisibilityStrategy & { readonly [settings]?: { maxCalls: number; plan: ToolVisibilityStrategy["planVisibleTools"] } };

/** Store only the configuration of the built-in implementation that was actually selected. */
export function identifyCodeMode(strategy: ToolVisibilityStrategy, maxCalls: number): ToolVisibilityStrategy {
  Object.defineProperty(strategy, settings, { value: { maxCalls, plan: strategy.planVisibleTools } });
  return strategy;
}

export function codeModeMaxCalls(strategy: ToolVisibilityStrategy | undefined): number | undefined {
  const saved = strategy && Object.hasOwn(strategy, settings) ? (strategy as Builtin)[settings] : undefined;
  return saved && saved.plan === strategy?.planVisibleTools ? saved.maxCalls : undefined;
}
