// 上下文管理模块公开 API

export type {
  BudgetStatus,
  BudgetThresholds,
  ContextBudget,
  ITokenEstimator,
} from "./types.js";
export { DEFAULT_THRESHOLDS, MAX_OUTPUT_RESERVE } from "./types.js";

export {
  TokenEstimator,
  createTokenEstimator,
  estimateTextTokensRaw,
} from "./token-estimator.js";

export type {
  ContextTokensInput,
  TokenAnchor,
} from "./token-accounting.js";
export { computeContextTokens } from "./token-accounting.js";

export type { ModelBudgetInfo } from "./budget.js";
export {
  calculateBudget,
  calculateEffectiveWindow,
  getBudgetStatus,
} from "./budget.js";

export type {
  ResolutionSource,
  ResolutionWarning,
  ResolutionWarningCode,
  ResolveModelInfoInput,
  ResolvedModelInfo,
} from "./model-info-resolver.js";
export {
  CONSERVATIVE_FALLBACK,
  resolveModelInfo,
} from "./model-info-resolver.js";

export { assertToolPairingIntact } from "./message-turns.js";

export type { SystemMetaKind } from "./system-meta.js";
export {
  buildCompactSummaryPair,
  buildGuidanceMessagePair,
  buildStartupBootstrapPair,
  buildWorksceneDigestMessage,
  detectSystemMetaKind,
  stripSummaryPlaceholderPair,
  SYSTEM_META_PROMPT_SECTION,
} from "./system-meta.js";

export * from "./guidance/index.js";

export * from "./bootstrap/index.js";

export type {
  TurnContextSection,
  TurnContextProvider,
  SchedulerProviderOptions,
} from "./turn-context.js";
export {
  TimeProvider,
  SchedulerProvider,
  TaskListProvider,
  TurnContextInjector,
} from "./turn-context.js";

export * from "./segment/index.js";

export type {
  AcceptRunInput,
  AttentionWindowSnapshotErrorCodeV1,
  AttentionWindowSnapshotErrorV1,
  AttentionWindowSnapshotStrategyV1,
  AttentionWindowSnapshotV1,
  AttentionWindowState,
  CreateAttentionWindowOptions,
  SnapshotAttentionWindowOptionsV1,
  SnapshotAttentionWindowResultV1,
  WindowCompact,
  WindowFoldOutcome,
  WindowResetReason,
} from "./window/index.js";
export {
  createAttentionWindow,
  snapshotAttentionWindowV1,
} from "./window/index.js";
export { AppendOnlyTurnContextState, createAppendOnlyTurnContextState } from "./prefix-projection.js";
export { createModelWindow, type ModelWindowOptions } from "./model-window.js";
