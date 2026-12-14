/**
 * 安全中间件管线
 *
 * 将命令预解析、策略评估、操作分类、信任分级、权限匹配、守卫串联执行。
 * 安全审计（事件发射）由 run 级 SecurityAuditor 在 secure-executor 中调用，
 * 与 pipeline 解耦——pipeline 是 runtime 级只读执行投影，audit 是 per-run；
 * 用户信任规则的创建与沉淀由 Trust Administration 应用负责。
 *
 * 安全管线：
 *   authorize
 *     ├── CommandAnalyzer        (order=-10) Shell 命令预解析，填 resolvedAccess
 *     ├── PathResolve            (order=-5)  路径 realpath 解析，填 resolvedAccess.paths
 *     ├── PolicyEvaluator        (order=0)   评估内置/用户规则
 *     ├── OperationClassifier    (order=10)  按影响范围分类
 *     ├── TrustClassifier        (order=15)  按会话信任上下文分级
 *     └── PermissionMatcher      (order=20)  查询用户权限规则
 *   guard
 *     └── ExecutionGuard         (order=30)  超时 / 输出 / 频率约束
 *
 * ── 决策累积 ──
 * 中间件不各自拼装结果，而是把状态写入 ctx.state（decision / operationClass / ...）。
 * 管线最底层的 buildFinalResult 从累积状态构造统一的 SecurityMiddlewareResult。
 */

import {
  CompositeClassifier,
  createDefaultClassifier,
} from "./classifier.js";
import { CommandAnalyzerMiddleware } from "./command-analyzer.js";
import {
  ExecutionGuardMiddleware,
  type ExecutionGuardOptions,
} from "./execution-guard.js";
import { PathGuard } from "./path-guard.js";
import { PathResolveMiddleware } from "./path-resolve.js";
import { PermissionMatcherMiddleware } from "./permission-matcher.js";
import { PolicyEngine } from "./policy-engine.js";
import { TrustClassifierMiddleware } from "./trust-classifier.js";
import type { TrustContext } from "./trust.js";
import type {
  IToolFilePathExtractor,
  OperationClass,
  OperationClassifier,
  PermissionRuleExecutionSource,
  PermissionRule,
  SecurityDecision,
  SecurityMiddleware,
  SecurityMiddlewareContext,
  SecurityMiddlewareResult,
  SecurityRequest,
  SessionType,
  ToolBoundaryRegistry,
} from "./types.js";

// ─── 阶段排序 ───

/**
 * 阶段在数组中的位置。
 * post-execute 最前（onion 最外层），authorize 次之，guard 最内。
 * 关键：post-execute 的中间件以 `await next(); emit events` 的形态工作，
 * 必须在最外层才能在其他中间件 return 后观察到最终状态。
 */
const PHASE_ORDER: Record<SecurityMiddleware["phase"], number> = {
  "post-execute": 0,
  authorize: 1,
  guard: 2,
};

// ─── Policy Evaluator 中间件 ───

/**
 * 策略评估中间件——authorize 阶段第一步。
 * 调用 PolicyEngine 把决策写入 ctx.state.decision。
 * 仅在 block 时短路（避免执行后续的 guard 阶段的文件系统调用）。
 */
class PolicyEvaluatorMiddleware implements SecurityMiddleware {
  readonly name = "PolicyEvaluator";
  readonly phase = "authorize" as const;
  readonly order = 0;

  constructor(private readonly engine: PolicyEngine) {}

  async execute(
    ctx: SecurityMiddlewareContext,
    next: () => Promise<SecurityMiddlewareResult>,
  ): Promise<SecurityMiddlewareResult> {
    const decision = this.engine.evaluate(ctx.request);
    ctx.state.decision = decision;

    if (decision.action === "block") {
      // 短路：不执行 guard 阶段的副作用（filesystem realpath 等）
      // 但 post-execute 的 auditor 在 onion 外层，仍会观察到此 state
      return {
        allowed: false,
        requiresConfirmation: false,
        decision,
        reason: decision.reason,
      };
    }

    return next();
  }
}

// ─── Operation Classifier 中间件 ───

/**
 * 操作分类中间件——authorize 阶段第二步，PolicyEvaluator 之后。
 * 将影响等级写入 ctx.state.operationClass，并按需升级当前决策：
 * - observe / internal：不改决策（放行）
 * - external / critical：若当前决策是 allow，升级为 confirm
 *
 * 不处理 block —— block 已由 PolicyEvaluator 短路。
 */
class OperationClassifierMiddleware implements SecurityMiddleware {
  readonly name = "OperationClassifier";
  readonly phase = "authorize" as const;
  readonly order = 10;

  constructor(private readonly classifier: OperationClassifier) {}

  async execute(
    ctx: SecurityMiddlewareContext,
    next: () => Promise<SecurityMiddlewareResult>,
  ): Promise<SecurityMiddlewareResult> {
    const operationClass = this.classifier.classify(ctx.request);
    ctx.state.operationClass = operationClass;

    if (operationClass === "external" || operationClass === "critical") {
      const current = ctx.state.decision;
      if (!current || current.action === "allow") {
        ctx.state.decision = this.upgradeDecision(current, operationClass);
      }
    }

    return next();
  }

  private upgradeDecision(
    current: SecurityDecision | undefined,
    operationClass: OperationClass,
  ): SecurityDecision {
    const riskLevel = operationClass === "critical" ? "critical" : "medium";
    const reason =
      operationClass === "critical"
        ? "操作影响范围为 critical，需要用户确认"
        : "操作影响范围为 external，需要用户确认";

    return {
      action: "confirm",
      matchedRules: current?.matchedRules ?? [],
      reason: current?.reason ?? reason,
      riskLevel: current?.riskLevel
        ? this.maxRisk(current.riskLevel, riskLevel)
        : riskLevel,
      suggestion: current?.suggestion,
    };
  }

  private maxRisk(
    a: "low" | "medium" | "high" | "critical",
    b: "low" | "medium" | "high" | "critical",
  ): "low" | "medium" | "high" | "critical" {
    const order = ["low", "medium", "high", "critical"] as const;
    return order.indexOf(a) >= order.indexOf(b) ? a : b;
  }
}

// ─── 管线选项 ───

export interface SecurityPipelineOptions {
  /** 额外的自定义中间件 */
  middlewares?: SecurityMiddleware[];
  /** 会话类型 */
  sessionType?: SessionType;
  /** 信任上下文 —— 决定本次会话的信任范围（取代早期的 workspace 字段）。 */
  trustContext?: TrustContext;
  /**
   * 操作分类器。未提供时使用默认分类器（FS + Shell + 空边界注册表）。
   * 生产环境应注入真实的 ToolBoundaryRegistry，让 MCP 工具能被正确分类。
   */
  classifier?: OperationClassifier;
  /**
   * 工具边界注册表。当未提供 classifier 时用于构造默认分类器。
   */
  toolBoundaryRegistry?: ToolBoundaryRegistry;
  /** Already context-bound, read-only user trust input. */
  permissionRuleSource?: PermissionRuleExecutionSource;
  /**
   * 执行守卫选项。控制工具 profile、频率限制窗口、共享 limiter 等。
   */
  executionGuard?: ExecutionGuardOptions;
  /** 产品组合根拥有、任何 AI 工具均不得访问的本机绝对路径前缀。 */
  systemProtectedPaths?: readonly string[];
  /** 显式文件路径参数提取器（从 ToolDefinition.filePathArgumentKeys 构造）。 */
  filePathExtractor?: IToolFilePathExtractor;
}

export interface SecurityEvaluationOptions {
  readonly preview?: boolean;
  readonly permissionRules?: readonly PermissionRule[];
}

export interface EvaluateNormalizedFileAccessInput {
  readonly toolName: string;
  readonly path: string;
  readonly access: "read" | "write";
  readonly workingDirectory: string;
  readonly permissionRules?: readonly PermissionRule[];
}

const EMPTY_PERMISSION_RULE_SOURCE: PermissionRuleExecutionSource = Object.freeze({
  match: () => null,
  matchFrozen: () => null,
});

/**
 * 安全管线 — Phase 2 实现。
 *
 * 使用方式：
 *   const pipeline = new SecurityPipeline({ workspace, eventBus });
 *   const result = await pipeline.evaluate(toolName, toolInput, cwd);
 *   if (!result.allowed) reject(result.reason);
 *   else if (result.requiresConfirmation) askUser();
 *   else execute();
 */
/**
 * 从信任上下文派生 PermissionContextId discriminated union。
 *
 * 三种信任 → 三种 contextId kind，每种 kind 自带独立 payload namespace（不存在
 * 字符串撞车的可能）：
 * - workspace 信任 → `{kind:"workspace", hash}`（工作目录的稳定 hash）
 * - scene 信任 → `{kind:"scene", sceneId}`（workscene registry 注册名）
 * - global 信任（主模式）→ `{kind:"main"}`（全局唯一、无 payload）
 *
 * 主模式与工作场景在权限层平等都是"上下文"，自动沉淀流程仅产生本上下文规则；
 * 全局规则只在用户 confirm 显式选 allow-global 时建立，从根本上消除"主模式不
 * 知不觉建全局规则"的安全风险。
 */
export class SecurityPipeline {
  private readonly middlewares: SecurityMiddleware[];
  private readonly policyEngine: PolicyEngine;
  private readonly policyEvaluator: PolicyEvaluatorMiddleware;
  private readonly permissionMatcher: PermissionMatcherMiddleware;
  private readonly classifier: OperationClassifier;
  private readonly permissionRuleSource: PermissionRuleExecutionSource;
  private readonly executionGuard: ExecutionGuardMiddleware;
  private readonly sessionType: SessionType;
  private readonly trustContext: TrustContext;

  constructor(options: SecurityPipelineOptions = {}) {
    this.policyEngine = new PolicyEngine({
      ...(options.systemProtectedPaths
        ? { systemProtectedPaths: options.systemProtectedPaths }
        : {}),
      ...(options.toolBoundaryRegistry
        ? { toolBoundaryRegistry: options.toolBoundaryRegistry }
        : {}),
    });
    this.sessionType = options.sessionType ?? "interactive";
    this.trustContext = options.trustContext ?? { kind: "global" };
    this.classifier =
      options.classifier ??
      createDefaultClassifier({ registry: options.toolBoundaryRegistry });
    this.permissionRuleSource =
      options.permissionRuleSource ?? EMPTY_PERMISSION_RULE_SOURCE;
    this.executionGuard = new ExecutionGuardMiddleware(
      options.executionGuard ?? {},
    );
    this.policyEvaluator = new PolicyEvaluatorMiddleware(this.policyEngine);
    this.permissionMatcher = new PermissionMatcherMiddleware(
      this.permissionRuleSource,
    );

    // 组装中间件管线
    const middlewares: SecurityMiddleware[] = [
      new CommandAnalyzerMiddleware(),
      new PathResolveMiddleware(options.filePathExtractor),
      this.policyEvaluator,
      new OperationClassifierMiddleware(this.classifier),
      new TrustClassifierMiddleware(),
      this.permissionMatcher,
      this.executionGuard,
    ];

    // 追加用户自定义中间件
    if (options.middlewares) {
      middlewares.push(...options.middlewares);
    }

    // 按阶段和 order 稳定排序
    middlewares.sort((a, b) => {
      const phaseDiff = PHASE_ORDER[a.phase] - PHASE_ORDER[b.phase];
      if (phaseDiff !== 0) return phaseDiff;
      return a.order - b.order;
    });

    this.middlewares = middlewares;
  }

  /**
   * 对一个工具调用执行安全评估管线。
   */
  async evaluate(
    toolName: string,
    toolInput: Record<string, unknown>,
    workingDirectory: string,
    options: SecurityEvaluationOptions = {},
  ): Promise<SecurityMiddlewareResult> {
    const request: SecurityRequest = {
      tool: toolName,
      arguments: toolInput,
      context: {
        cwd: workingDirectory,
        trust: this.trustContext,
        sessionType: this.sessionType,
      },
    };

    const ctx: SecurityMiddlewareContext = {
      request,
      toolName,
      toolInput,
      workingDirectory,
      preview: options.preview,
      ...(options.permissionRules === undefined
        ? {}
        : { permissionRules: options.permissionRules }),
      state: {},
    };

    const result = await this.runPipeline(ctx, 0);
    // 匹配之后的中间件（如执行守卫限流）可能短路返回、不带已选出的规则：规则已经匹配过，
    // 结果如实带上它（只用于审计与匹配统计），不改变任何结论
    const matched = ctx.state.matchedPermissionRule;
    return matched && !result.matchedPermissionRule ? { ...result, matchedPermissionRule: matched } : result;
  }

  /**
   * 轻量归一化单文件读写鉴权 —— 解析 realpath、评估 PolicyEngine（含 builtin/systemProtectedPaths）
   * 与 PermissionMatcher（含冻结规则快照），但刻意跳过 ExecutionGuard 速率限制器，避免 64 成员包准入
   * 或大目录 glob/grep 误触 100 次/60s 配额限流。
   */
  async evaluateNormalizedFileAccess(
    input: EvaluateNormalizedFileAccessInput,
  ): Promise<SecurityMiddlewareResult> {
    const resolved = PathGuard.resolve(input.path, input.workingDirectory);
    const request: SecurityRequest = {
      tool: input.toolName,
      arguments: { path: input.path },
      resolvedAccess: {
        paths: [resolved],
        fileAccess: input.access,
      },
      context: {
        cwd: input.workingDirectory,
        trust: this.trustContext,
        sessionType: this.sessionType,
      },
    };
    const ctx: SecurityMiddlewareContext = {
      request,
      toolName: input.toolName,
      toolInput: request.arguments,
      workingDirectory: input.workingDirectory,
      ...(input.permissionRules === undefined
        ? {}
        : { permissionRules: input.permissionRules }),
      state: {
        resolvedPaths: [resolved],
      },
    };
    return this.policyEvaluator.execute(ctx, () =>
      this.permissionMatcher.execute(ctx, async () => this.buildFinalResult(ctx)),
    );
  }

  /** 获取策略引擎实例（用于加载额外规则） */
  getPolicyEngine(): PolicyEngine {
    return this.policyEngine;
  }

  /** 获取操作分类器实例 */
  getClassifier(): OperationClassifier {
    return this.classifier;
  }

  /** 获取执行守卫实例（用于查询 rate limiter 状态、调试） */
  getExecutionGuard(): ExecutionGuardMiddleware {
    return this.executionGuard;
  }

  /** 获取当前信任上下文。 */
  getTrust(): TrustContext {
    return this.trustContext;
  }

  /** 获取所有中间件（用于调试和测试） */
  getMiddlewares(): readonly SecurityMiddleware[] {
    return this.middlewares;
  }

  /**
   * 递归执行中间件链。
   * 每个中间件通过 next() 调用下一个，形成洋葱模型。
   * 到达链底时从累积的 ctx.state 构造最终结果。
   */
  private async runPipeline(
    ctx: SecurityMiddlewareContext,
    index: number,
  ): Promise<SecurityMiddlewareResult> {
    if (index >= this.middlewares.length) {
      return this.buildFinalResult(ctx);
    }

    const middleware = this.middlewares[index]!;
    return middleware.execute(ctx, () => this.runPipeline(ctx, index + 1));
  }

  /**
   * 从 ctx.state 构造最终结果。
   * 决策优先级：block → confirm → allow。allow 是默认。
   */
  private buildFinalResult(
    ctx: SecurityMiddlewareContext,
  ): SecurityMiddlewareResult {
    const decision = ctx.state.decision;
    const action = decision?.action ?? "allow";

    return {
      allowed: action !== "block",
      requiresConfirmation: action === "confirm",
      operationClass: ctx.state.operationClass,
      trustLevel: ctx.state.trustLevel,
      decision,
      matchedPermissionRule: ctx.state.matchedPermissionRule,
      executionConstraints: ctx.state.executionConstraints,
      reason: decision?.reason,
      resolvedPaths: ctx.state.resolvedPaths,
    };
  }
}

/** 导出给测试和集成使用的类型 */
export type { CompositeClassifier };
