// ─── 消息类型 ───
export type {
  ContentBlock,
  ImageBlock,
  ImageSource,
  Message,
  MessageInputIdentity,
  MessageInputSource,
  MessageInputSystemSubsystem,
  ProjectMessagesForSendViewOptions,
  Role,
  TextBlock,
  TextFileMaterial,
  TextProtocolState,
  ThinkingBlock,
  ThinkingProtocolState,
  ToolResultBlock,
  ToolOutputRef,
  PublishedToolOutput,
  ToolResultDisposition,
  ToolUseBlock,
  WindowHeadKind,
} from "./messages.js";
export {
  assistantMessage,
  coalesceUserMaterialTextBlocks,
  createTextFileMaterial,
  emptyAssistantMessage,
  extractFirstText,
  extractText,
  extractToolCalls,
  findLastAssistantMessage,
  findLastUserIndex,
  hasProtocolStateInMessages,
  hasToolCalls,
  isTextFileMaterial,
  isTextProtocolState,
  isThinkingProtocolState,
  isV2OnlyMessageInputSource,
  MAX_PROTOCOL_STATE_OPAQUE_BYTES,
  projectMessagesForSendView,
  replaceFirstText,
  stripV2OnlyInputIdentitiesForLegacyFullWindow,
  isToolResultDisposition,
  isToolOutputRef,
  publishedToolOutputs,
  toolResultDisposition,
  toolResultMessage,
  userMessage,
} from "./messages.js";

// ─── 用户 turn 输入类型 ───
export type {
  ModelInputCapabilities,
  ModelInputCapabilityOverride,
  ResolveModelInputCapabilitiesInput,
  UserInputImagePart,
  UserInputPart,
  UserInputTextPart,
  UserTurnInput,
  UserTurnInputLike,
} from "./user-input.js";
export {
  extractUserTurnInputText,
  hasUserTurnInputContent,
  isNonEmptyUserTurnInput,
  isUserTurnInput,
  messageContainsImage,
  normalizeUserTurnInput,
  resolveModelInputCapabilities,
  userMessageFromTurnInput,
  userTurnInputFromMessages,
  userTurnInputFromText,
  validateMessagesAgainstInputCapabilities,
} from "./user-input.js";

// ─── 工具类型 ───
export type {
  JsonSchema,
  JsonSchemaProperty,
  FileDiffChangeStats,
  FileDiffHunk,
  FileDiffLine,
  FileDiffPresentationArtifact,
  GrepResultsContextLine,
  GrepResultsDiagnostics,
  GrepResultsFile,
  GrepResultsLineText,
  GrepResultsMatch,
  GrepResultsPresentationArtifact,
  GrepResultsQuerySummary,
  NotStartedPresentationArtifact,
  SubAgentResultPresentationArtifact,
  ConfirmationDisplayContext,
  ToolArtifactSpillPort,
  ToolArtifactSpillRef,
  ToolArtifactSpillStatus,
  ToolArtifactSpillStreamWriter,
  ToolDefinition,
  ToolExecutionContext,
  ToolPresentationArtifact,
  ToolResult,
  ToolSideEffectObserver,
  ToolSpec,
  RequiredUserContext,
  TurnContext,
  TurnOrigin,
  TurnOriginAdvancementExecution,
} from "./tools.js";
export { toToolSpec, generateTurnId } from "./tools.js";

// ─── LLM 类型 ───
export type {
  ChatRequest,
  CrossDeviceModelSelectionIntent,
  LLMProviderMetadata,
  MaxOutputResolutionInput,
  MaxOutputResolutionResult,
  MaxOutputSource,
  ModelAdapterId,
  ModelConnectionReadinessDescriptor,
  ModelRoleId,
  ModelSelectionParams,
  PreSendCompatibilityInput,
  SessionModelSelection,
  ThinkingConfig,
  ThinkingControl,
  ThinkingSourceTarget,
  UnfinishedToolRoundtripInfo,
  ResolvedRoleThinking,
  LLMProvider,
  LLMRole,
  LLMRoles,
  ModelInfo,
  ModelProviderPhases,
  ModelUsageReading,
  StopReason,
  StreamError,
  StreamEvent,
  StreamMessageEnd,
  StreamMessageStart,
  StreamTextDelta,
  StreamThinkingBlockEnd,
  StreamThinkingBlockStart,
  StreamThinkingDelta,
  StreamToolCallDelta,
  StreamToolCallEnd,
  StreamToolCallStart,
  TextCallLLMFn,
  TextCallLLMResult,
  TextCallLLMWithUsageFn,
  TokenUsage,
} from "./llm.js";
export {
  assertModelRequest,
  ModelResponse,
  collectModelCompletion,
  copyProviderMetadata,
  emptyUsage,
  inspectUnfinishedToolRoundtrip,
  isAnthropicAdaptiveThinkingModel,
  isSameTrustedThinkingSource,
  mergeUsage,
  getTotalInputTokens,
  getTotalTokens,
  chatInputUpperBound,
  copyChatRequest,
  modelConsumption,
  modelReading,
  modelStopReason,
  normalizeUsage,
  toTokenUsage,
  resolveManualThinkingBudgetConstraint,
  resolveMaxOutputTokens,
  validatePreSendCompatibility,
  validateThinkingConfig,
} from "./llm.js";

// ─── 事件类型 ───
export type {
  AgentEventMap,
  AgentRunEndReason,
  LifecycleHookPhase,
  LifecycleWarningEvent,
  LifecycleWarningInput,
  OrchestrationEventIssue,
  OrchestrationRunEventStatus,
  PostTurnControlIntent,
  PostTurnControlOutcome,
  PostTurnControlConflict,
  WorksceneTaskHandoff,
  ProjectedPassthroughEvent,
  SessionEventProjection,
} from "./agent-events.js";
export { projectSessionEvent } from "./agent-events.js";

// ─── 错误类型 ───
export type { AgentErrorType, UserFacingError } from "./errors.js";
export {
  AgentError,
  isAgentError,
  isUserFacingError,
  toAgentError,
} from "./errors.js";

// ─── 分布式运行时合同基础类型 ───
export type {
  ArtifactRef,
  Digest,
  IsoTime,
  JsonValue,
  KeyConfirmation,
  Signature,
  Ulid,
  WireContractV1,
} from "./distributed.js";

// ─── 已装配运行体事实 ───
export type { RuntimeExecutionProfile } from "./runtime-execution-profile.js";
export { COMMITMENT_SIGNAL } from "./run.js";
export type { RunInputPort, AgentResult, AgentYield, RunResult } from "./run.js";
export { stripPresentationFromAgentYield } from "./run-presentation.js";
export { buildRunRecord, deriveToolCalls, finalAssistantMessageOf, finalReplyIndex, userMessageOf, type BuildRunRecordInput } from "./run-record.js";
export { extractJsonObject } from "../json.js";
export type { TextAction, TextActionProgress, TextActionRequest, TextCompletion, TextActionOutcome, RunTextActions } from "./text-actions.js";
