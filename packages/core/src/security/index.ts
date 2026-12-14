// Security — 安全系统模块的公开 API
export { restrictToolExecution, type ToolExecutionCeiling } from "./tool-ceiling.js";

// 类型导出
export type {
  BoundaryCrossing,
  BoundaryType,
  DurableToolExecutionAuthorizer,
  IPermissionStore,
  IPolicyEngine,
  IToolArgumentExtractor,
  IToolFilePathExtractor,
  MatchSpec,
  MutableToolBoundaryRegistry,
  OperationClass,
  OperationClassifier,
  PermissionContextId,
  PermissionDecision,
  PortableTrustRule,
  PermissionRule,
  PermissionRuleExecutionSource,
  PermissionScope,
  RiskLevel,
  RuleAction,
  SecurityAction,
  SecurityDecision,
  SecurityEventMap,
  SecurityMiddleware,
  SecurityMiddlewareContext,
  SecurityMiddlewareResult,
  SecurityMiddlewareState,
  SecurityRequest,
  SecurityRule,
  SessionType,
  ThreatCategory,
  ToolBoundaryRegistry,
  TrustContribution,
  TrustRule,
  TrustRuleSnapshot,
} from "./types.js";

// 信任上下文
export type { TrustContext, TrustLevel } from "./trust.js";
export { workspaceDirOf } from "./trust.js";

// 策略引擎
export { PolicyEngine } from "./policy-engine.js";
export type { PolicyEngineOptions } from "./policy-engine.js";

// 内置规则
export { BUILTIN_RULES } from "./builtin-rules.js";

// 操作分类器
export {
  BoundaryImpactClassifier,
  CompositeClassifier,
  EMPTY_BOUNDARY_REGISTRY,
  FileSystemClassifier,
  ShellClassifier,
  createDefaultClassifier,
} from "./classifier.js";
export type { CreateClassifierOptions } from "./classifier.js";

// 边界注册表（从 ToolDefinition 列表构造，供入口注入分类器；支持动态 register/unregister）
export { BoundaryRegistry } from "./boundary-registry.js";

// 权限存储
export {
  bindPermissionRuleExecutionSource,
  PermissionStore,
  globMatches,
  globSpecificity,
  globToRegex,
} from "./permission-store.js";
export type { PermissionStoreOptions } from "./permission-store.js";
export { DurablePermissionRuleStore, GLOBAL_PERMISSION_BUCKET } from "./durable-permission-rules.js";
export {
  ExplicitApprovalEffects,
  explicitApprovalBucket,
  explicitApprovalVerdict,
  explicitApprovalRuleId,
  trustSedimentRuleId,
} from "./explicit-approvals.js";
export type {
  ExplicitApprovalDecision,
  ExplicitApprovalInput,
  ExplicitApprovalState,
  ExplicitApprovalVerdict,
} from "./explicit-approvals.js";
export type {
  DurablePermissionRuleStoreOptions,
  PendingApprovalAcceptance,
  PendingPermissionApproval,
  PendingRuleHit,
  PermissionRulePublication,
  RuleHitClaim,
} from "./durable-permission-rules.js";
export {
  createPermissionStoreTrustAdministrationRepository,
  toPermissionContext,
} from "./trust-administration-adapter.js";
export type { PermissionStoreTrustAdministrationRepository } from "./trust-administration-adapter.js";
// 注：`defaultExtractArgument` 不导出——仅作为 ToolArgumentExtractor 内部 fallback 使用，
// 避免外部 caller 误用绕过 tool-aware 路径破坏 M3 的"显式声明优先"语义。

// 参数提取器（从 ToolDefinition 列表构造，注入 PermissionStoreOptions.extractArgument）
export {
  ToolArgumentExtractor,
  ToolFilePathExtractor,
  STANDARD_FILE_PATH_ARG_KEYS,
} from "./tool-aware-extractor.js";

// 权限匹配中间件
export { PermissionMatcherMiddleware } from "./permission-matcher.js";

// 信任等级分类中间件
export { TrustClassifierMiddleware } from "./trust-classifier.js";

// 命令预解析器
export {
  CommandAnalyzerMiddleware,
  analyzeCommand,
} from "./command-analyzer.js";
export type {
  CommandAnalysis,
  RedirectSpec,
  SubcommandInfo,
} from "./command-analyzer.js";

// 执行守卫
export { PathGuard } from "./path-guard.js";
export {
  ExecutionGuardMiddleware,
  RateLimitError,
  TimeoutError,
  truncateOutput,
  wrapWithConstraints,
} from "./execution-guard.js";
export type {
  ExecutionConstraints,
  ExecutionGuardOptions,
  ToolExecutionProfile,
} from "./execution-guard.js";
export { SlidingWindowRateLimiter } from "./rate-limiter.js";
export type { RateLimitResult } from "./rate-limiter.js";

// 安全审计（run 级发射器；由 secure-executor 在 evaluate 后调用）
export { SecurityAuditor } from "./security-auditor.js";

// 安全管线
export { SecurityPipeline } from "./security-pipeline.js";
export type {
  EvaluateNormalizedFileAccessInput,
  SecurityEvaluationOptions,
  SecurityPipelineOptions,
} from "./security-pipeline.js";

// 通用 secret 脱敏（系统层共用：技能正文为首个消费者，落地前过滤固化密钥）
export { scrubSecrets } from "./secret-scrubber.js";
export type { ScrubResult, SecretRedaction } from "./secret-scrubber.js";
