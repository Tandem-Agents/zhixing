/**
 * LLM Provider 抽象层类型定义
 *
 * 设计原则：
 * - 薄抽象：只统一三件事 — 调用接口、流式响应、Token 计数
 * - 不做缓存、重试、Failover — 那是编排层的职责
 * - Provider 实现负责将内部类型与厂商 SDK 类型互转
 * - AsyncGenerator 作为流式接口：天然支持背压、取消、组合
 *
 * 对比 OpenClaw 的 Pi-ai：它封装了计费和模型注册。
 * 我们的抽象更薄 — Provider 只管 LLM 通信，其他职责上移。
 */

import {
  MODEL_STREAM_LIMITS, ModelFrameSequence, ModelOutput, NON_COOPERATIVE_ABORT_GRACE_MS, isCompleteTurn,
  checkedAttemptUsage, getTotalTokens, readModelReply, type ModelChargeObserver, type NormalizedTokenUsage,
} from "@zhixing-ai/agent-engine/contracts";
import { AgentError } from "./errors.js";
import type {
  Message,
  TextProtocolState,
  ThinkingBlock,
  ThinkingProtocolState,
} from "./messages.js";
import type { ToolSpec } from "./tools.js";
import {
  validateMessagesAgainstInputCapabilities,
  resolveModelInputCapabilities,
  type ModelInputCapabilityOverride,
  type ModelInputCapabilities,
} from "./user-input.js";

export { getTotalTokens };

// ─── 停止原因 ───

export type StopReason =
  /** 模型正常结束输出 */
  | "end_turn"
  /** 模型请求执行工具（对话应继续） */
  | "tool_use"
  /** 达到最大输出 token 数 */
  | "max_tokens"
  /** 命中停止序列 */
  | "stop_sequence";

// ─── Token 统计 ───

/** Own all content crossing an asynchronous metering or observation boundary.
 * Only cancellation remains live. */
export function copyChatRequest({ abortSignal, ...data }: ChatRequest): ChatRequest {
  return { ...structuredClone(data), ...(abortSignal && { abortSignal }) };
}

/** Bound the frozen input independently of the output ceiling. Image costs
 * require model-specific evidence, never the byte length of a URL or encoding. */
export function chatInputUpperBound(request: ChatRequest, contextWindow?: number): number | undefined {
  const { model, messages, systemPrompt, tools, toolChoice, inlineToolDeltas, thinking, stopSequences, temperature } = request;
  if (messages.some(message => message.content.some(block => block.type === "image"))) {
    // With no per-image quote the entire declared input capacity is the only
    // conservative bound. It is never inferred from the current grant.
    return contextWindow && Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : undefined;
  }
  const bytes = Buffer.byteLength(JSON.stringify({
    model, systemPrompt, messages, tools, toolChoice, inlineToolDeltas, thinking, stopSequences, temperature,
  }));
  return bytes + 64 + messages.length * 16 + ((tools?.length ?? 0) + (inlineToolDeltas?.length ?? 0)) * 32;
}

export interface TokenUsage {
  /**
   * Vendor 原样上报的"主输入"计数 —— **跨 provider 语义不一致**:
   *   - OpenAI 兼容族（prompt_tokens）：已含 cache 命中部分，即等于全量输入
   *   - Anthropic（input_tokens）：仅"未命中的新输入"，cache 命中部分单列在
   *     cacheReadTokens / cacheWriteTokens，**不含**在本字段
   *
   * 需要"模型本次实际处理的全量输入"时一律用 {@link getTotalInputTokens}，
   * 不要直接读本字段 —— 否则在 Anthropic 上会系统性低估。
   *
   * 直接读本字段只适合明确需要 vendor 原值的展示或诊断场景；请求总量、
   * token anchor 与 estimator calibration 的 actual 口径必须走
   * {@link getTotalInputTokens}。
   */
  inputTokens: number;
  /** 供应方报告的总数超出已知输入和输出时，仅用于保守占额。 */
  unattributedTokens?: number;
  /** 总输出，包含推理。 */
  outputTokens: number;
  /** 总输出中的推理部分。未报告时留空，显式 0 表示无推理。 */
  reasoningTokens?: number;
  /**
   * 模型本次请求实际处理的**全量输入** token（fresh + cache-read + cache-write），
   * provider 无关的规范口径。
   *
   * 由 adapter 边界负责填写，且**仅在 vendor 的 inputTokens ≠ 全量时才需显式设置**
   * （目前只有 Anthropic：input_tokens 排除了 cache）。OpenAI 兼容族 prompt_tokens
   * 本就是全量，可不设 —— {@link getTotalInputTokens} 的 fallback（`?? inputTokens`）
   * 自然得到正确值。契约不变量见 getTotalInputTokens 与 usage-conformance 测试。
   */
  totalInputTokens?: number;
  /**
   * Prompt cache 命中的输入 token 数（被缓存复用、计费打折的那部分）。
   *
   * Provider 方言归一字段：
   *   - Anthropic: cache_read_input_tokens
   *   - OpenAI / MiniMax / 大多数 OpenAI 兼容: prompt_tokens_details.cached_tokens
   *   - DeepSeek: prompt_cache_hit_tokens
   * 字段缺失或值为 0 时不填（undefined），与 mergeUsage 的 truthy 合并语义一致。
   */
  cacheReadTokens?: number;
  /**
   * 本次请求新写入缓存的输入 token 数（计费按 cache write 倍率）。
   *
   * 仅 Anthropic 显式 cache_control 协议返回此维度（cache_creation_input_tokens）。
   * OpenAI 兼容协议下 vendor 多为服务端自动缓存，无显式 write 维度，留 undefined。
   */
  cacheWriteTokens?: number;
}

/** 创建空的 TokenUsage */
export function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0 };
}

/**
 * 规范口径的"本次全量输入" token —— 单一语义权威。
 *
 * = `totalInputTokens`（adapter 显式归一时）`?? inputTokens`（vendor 原值已是
 * 全量，如 OpenAI 兼容族；或 emptyUsage / 非 adapter 构造的兜底）。
 *
 * 想要"模型实际看了多少输入"的消费方（状态区流量、计费、累计、
 * token anchor、estimator 校准 actual）用本函数。只有明确需要 vendor
 * 原始主输入字段的诊断场景才直接读 inputTokens。
 *
 * 不变量：返回值 ≥ inputTokens，且 ≥ (cacheReadTokens ?? 0)+(cacheWriteTokens ?? 0)。
 */
export function getTotalInputTokens(usage: TokenUsage): number {
  return usage.totalInputTokens ?? usage.inputTokens;
}

/** Inclusive counts for one transport attempt. A partial reading establishes
 * a lower bound even though it cannot release any of the reserved amount. */
export type ModelUsageReading = NormalizedTokenUsage;

export function normalizeUsage(usage: TokenUsage, authoritative?: boolean): ModelUsageReading {
  const total = getTotalInputTokens(usage);
  const valid = Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0 &&
    Number.isSafeInteger(total) && total >= usage.inputTokens;
  const totalInputTokens = valid ? total : Math.max(
    Number.isSafeInteger(total) ? total : 0, Number.isSafeInteger(usage.inputTokens) ? usage.inputTokens : 0, 0,
  );
  const cacheReadTokens = usage.cacheReadTokens ?? 0;
  const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
  return {
    totalInputTokens, cacheReadTokens, cacheWriteTokens,
    uncachedInputTokens: Math.max(0, totalInputTokens - cacheReadTokens - cacheWriteTokens),
    outputTokens: usage.outputTokens,
    ...(usage.reasoningTokens !== undefined && { reasoningTokens: usage.reasoningTokens }),
    ...(usage.unattributedTokens !== undefined && { unattributedTokens: usage.unattributedTokens }),
    authoritative: valid && (usage.unattributedTokens ?? 0) === 0 &&
      (authoritative ?? (totalInputTokens > 0 || usage.outputTokens > 0)),
  };
}

export function modelReading(frame: StreamMessageEnd | StreamError): ModelUsageReading | undefined {
  const reading = frame.attemptUsage;
  if (frame.type === "error") return reading && { ...reading, authoritative: false };
  if (!frame.usage) return reading;
  const reported = normalizeUsage(frame.usage, frame.usageAuthoritative);
  if (!reading) return reported;
  // A protocol-specific breakdown cannot hide a higher reported amount.
  return checkedAttemptUsage(reading, {
    ...reported, ...(reading.costMicros !== undefined && { costMicros: reading.costMicros }),
  });
}

export function toTokenUsage(usage: ModelUsageReading): TokenUsage {
  return {
    inputTokens: usage.uncachedInputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.unattributedTokens && { unattributedTokens: usage.unattributedTokens }),
    ...(usage.reasoningTokens !== undefined && { reasoningTokens: usage.reasoningTokens }),
    ...(usage.totalInputTokens !== usage.uncachedInputTokens && { totalInputTokens: usage.totalInputTokens }),
    ...(usage.cacheReadTokens && { cacheReadTokens: usage.cacheReadTokens }),
    ...(usage.cacheWriteTokens && { cacheWriteTokens: usage.cacheWriteTokens }),
  };
}

/** An incomplete bill can only increase the commitment. Keeping the original
 * hold for a smaller or missing reading lets the owner apply its expiry rule. */
export function modelConsumption(reading: ModelUsageReading | undefined, reservedTokens: number) {
  if (!reading) return;
  const tokens = getTotalTokens(reading);
  if (!reading.authoritative && !(tokens > reservedTokens)) return;
  return { tokens, ...(tokens > reservedTokens && { modelUsage: toTokenUsage(reading) }) };
}

/** 合并两个 TokenUsage（累加） */
export function mergeUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const reasoningKnown =
    (a.reasoningTokens !== undefined || b.reasoningTokens !== undefined) &&
    (a.outputTokens === 0 || a.reasoningTokens !== undefined) &&
    (b.outputTokens === 0 || b.reasoningTokens !== undefined);
  const cacheReadTokens =
    a.cacheReadTokens || b.cacheReadTokens
      ? (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0)
      : undefined;
  const cacheWriteTokens =
    a.cacheWriteTokens || b.cacheWriteTokens
      ? (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0)
      : undefined;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    // 规范全量输入按 canonical 口径累加（各侧经 getTotalInputTokens 归一后相加），
    // 与 inputTokens 累加正交 —— 既有读 inputTokens 的消费方逐字节不变。
    totalInputTokens: getTotalInputTokens(a) + getTotalInputTokens(b),
    outputTokens: a.outputTokens + b.outputTokens,
    ...(a.unattributedTokens || b.unattributedTokens
      ? { unattributedTokens: (a.unattributedTokens ?? 0) + (b.unattributedTokens ?? 0) } : {}),
    ...(reasoningKnown ? { reasoningTokens: (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0) } : {}),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
  };
}

// ─── 模型信息 ───

/**
 * Model 自身的元信息——budget 信息 + 能力声明。
 *
 * 不含 provider id：ModelInfo 总是嵌套在 LLMProvider.models[] 内，provider 归属
 * 由结构隐含；在 ModelInfo 里再带一份是反范式冗余。consumer 需要 provider id
 * 时通过 LLMProvider.id 获取。
 *
 * supports* 字段是 model-level capability 声明（与 ProviderQuirks 的 provider-level
 * 行为差异不同维度）。运行时协议透传不依赖此声明 —— openai-compatible adapter 走
 * 协议级处理（字段缺失自动跳过），不读取 capability。这些字段为上层场景提供 UI
 * 语义信号：model picker / 思考能力标签 / 选择面板高亮等。可选字段，不强制声明。
 */
/**
 * 模型思考能力的细粒度描述 —— 还原各家官方原生形态，不做统一抽象。
 *
 * 各 provider 的思考控制分属不同维度（离散档位 / 纯开关 / 连续预算等），且同
 * 一厂商跨版本档位会变；统一成中间抽象档必然向不支持的模型发出无效参数。故
 * 按官方原生形态分类，配置项 1:1 还原官方取值。
 *
 * 仅驱动两处消费：用户配置校验、配置编辑器渲染。adapter 发送侧不读本类型 ——
 * 它按 provider 思考方言（ProviderQuirks.thinkingDialect）把已校验的
 * ThinkingConfig 写成原生请求参数，与本能力描述职责分离。
 *
 * 字段不声明等价 { type: "none" }：不暴露任何思考配置项。
 */
export type ThinkingControl =
  | { type: "none" }
  | { type: "toggle" }
  | { type: "effort"; efforts: readonly string[]; default: string }
  | { type: "budget"; range?: readonly [number, number] };

export interface ModelInfo {
  /** 模型标识符，如 'claude-sonnet-4-20250514' */
  id: string;
  /** 显示名称 */
  name: string;
  /** 上下文窗口大小（token 数） */
  contextWindow: number;
  /** 模型物理最大输出 token 容量上限（用于裁剪，不充当缺省单次请求输出量） */
  maxOutputTokens: number;
  /**
   * 型号策展建议的单次请求默认输出上限（设计 §5.1 `modelCatalogMaxOutput`）。
   * 未显式指定单次请求或用户偏好时优先采用；未知自定义/纯原生发现型号保持缺省（回退协议兜底）。
   */
  recommendedMaxOutputTokens?: number;
  /**
   * 是否支持 thinking 模式（extended thinking / reasoning trace / 思考输出）。
   * UI 语义信号；运行时 reasoning_content 透传不依赖此字段（协议级处理）。
   */
  supportsThinking?: boolean;
  /**
   * 思考控制能力的细粒度声明 —— supportsThinking 布尔粗标的细化形态。
   * 缺省等价 { type: "none" }；supportsThinking 保留作 provider 能力粗标兼容。
   */
  thinkingControl?: ThinkingControl;
  /** 是否支持图片输入 */
  supportsImages?: boolean;
  /** 是否支持工具调用 */
  supportsTools?: boolean;
}

// ─── 对话请求 ───

/**
 * 用户为某角色配置的思考控制 —— 形态由该角色选中 model 的 ThinkingControl
 * 决定（配置编辑器据其渲染、装配期据其校验）。还原各家官方原生取值，不做
 * 统一抽象。字段缺省 = 不向请求注入任何思考参数（安全兜底）。
 */
export type ThinkingConfig =
  | { mode: "off" }
  | { mode: "on" }
  | { mode: "effort"; effort: string }
  | { mode: "budget"; budget: number };

/**
 * 校验一份 ThinkingConfig 是否与某 model 的 ThinkingControl 形态相容 ——
 * 配置编辑器与运行时装配期共用的**单一规则源**，避免两处校验漂移。
 *
 * 相容规则（开/关对任何可思考形态都合法，故各形态均放行 off/on）：
 *   - none   ：不暴露任何思考配置项，任何 config 均不相容
 *   - toggle ：仅 off / on
 *   - effort ：off / on / effort（取值须在官方档枚举内）
 *   - budget ：off / on / budget（非负，且在官方区间内——区间缺省不约束上下界）
 *
 * 返回 false 的语义由调用方决定：配置编辑器据此拦截，装配期据此忽略并 warn
 * （绝不向请求注入无效思考参数——“不发”确定安全，“发错”结果不可控）。
 */
export function validateThinkingConfig(
  thinking: ThinkingConfig,
  control: ThinkingControl,
): boolean {
  switch (control.type) {
    case "none":
      return false;
    case "toggle":
      return thinking.mode === "off" || thinking.mode === "on";
    case "effort":
      if (thinking.mode === "off" || thinking.mode === "on") return true;
      return (
        thinking.mode === "effort" && control.efforts.includes(thinking.effort)
      );
    case "budget":
      if (thinking.mode === "off" || thinking.mode === "on") return true;
      if (thinking.mode !== "budget" || thinking.budget < 0) return false;
      return (
        control.range === undefined ||
        (thinking.budget >= control.range[0] &&
          thinking.budget <= control.range[1])
      );
  }
}

export interface ChatRequest {
  /** 使用的模型 ID */
  model: string;
  /** 系统提示（独立于对话消息，由上下文引擎组装） */
  systemPrompt?: string;
  /** 对话消息列表 */
  messages: Message[];
  /** 可用工具声明 */
  tools?: ToolSpec[];
  /** 最大输出 token 数（覆盖模型默认值） */
  maxTokens?: number;
  /** 温度（0-1） */
  temperature?: number;
  /** 停止序列 */
  stopSequences?: string[];
  /** 中止信号 */
  abortSignal?: AbortSignal;
  /**
   * 思考控制 —— orchestrator 装配期按该次调用实际 role 的配置注入；
   * adapter 按本 provider 思考方言写成原生参数。缺省 = 不发送思考参数。
   */
  thinking?: ThinkingConfig;
  /**
   * 前缀代际边界提示（索引基于本次 `request.messages`）：
   * 发生压缩、窗口重建、冷重启或切换后，索引小于本值的已结算旧轮次推理载荷已知与当前前缀失配，
   * 对前缀敏感协议（如 `openai-responses`）在出站投影中诚实省略，不伪造保真也不空耗输入 token。
   */
  invalidatedPrefixBeforeIndex?: number;
  /**
   * 工具选择语义（用于达最大步数无工具收尾时保留 `tools` 定义并编码缓存友好的 `toolChoice: "none"`）。
   */
  toolChoice?: "auto" | "none" | "any" | { readonly type: "tool"; readonly name: string };
  /**
   * 协议原生有状态续接凭据（如 OpenAI Responses `previous_response_id`）。
   */
  previousResponseId?: string;
  /**
   * 当协议支持历史内联工具块且首轮顶层工具非空时，传递后续新增/移除的工具差量以保住顶层 `tools` 前缀。
   */
  enableInlineToolBlocks?: boolean;
  inlineToolDeltas?: readonly (
    | { readonly action: "add"; readonly tool: ToolSpec }
    | { readonly action: "remove"; readonly name: string }
  )[];
  /**
   * 显式开启流帧单调序号（`frameSeq`）、工具源序（`sourceIndex`）与响应 ID（`responseId`）附加字段；
   * 缺省关闭以保持对存量 `LLMProvider.chat()` 消费方的逐字段向后兼容。
   */
  includeStreamMetadata?: boolean;
}

// ─── 流式事件（判别联合） ───

/**
 * LLM 流式响应事件。
 *
 * Provider 实现将厂商特定的流事件统一转换为这些类型。
 * 使用判别联合，消费方可通过 switch(event.type) 做穷尽匹配。
 *
 * message_start 与 message_end 间可以交错多个文本、思考和工具块。
 * includeStreamMetadata 开启时，outputIndex 表示协议原始混排位置，
 * sourceIndex 单独表示工具序号。无块位置的协议按连接内开场顺序处理。
 *
 * 异常路径约定:
 *   - catch err → yield error event + return,**不** emit 任何未关闭的 block_end
 *     (与 tool_call_end 同模式);消费方在 error / dispose 时自行 cleanup 悬挂状态
 */
export type StreamEvent = { outputIndex?: number } & (
  | StreamMessageStart
  | { type: "usage"; usage: ModelUsageReading; frameSeq?: number }
  | StreamTextDelta
  | StreamThinkingBlockStart
  | StreamThinkingDelta
  | StreamThinkingBlockEnd
  | StreamToolCallStart
  | StreamToolCallDelta
  | StreamToolCallEnd
  | StreamMessageEnd
  | StreamError
);

export interface StreamMessageStart {
  type: "message_start";
  messageId?: string;
  frameSeq?: number;
}

export interface StreamTextDelta {
  type: "text_delta";
  text: string;
  /** A refusal is visible to the user, never a submitted decision. */
  readonly refusal?: true;
  /** 可选块身份，用于在同一响应内区分多个独立文本输出项（如 commentary 与 final_answer）。 */
  blockId?: string;
  /** 可选协议文本元状态（如 OpenAI Responses assistant `phase` / `itemId`）。 */
  protocolState?: TextProtocolState;
  frameSeq?: number;
}

/**
 * Thinking 块开始 —— 与 StreamToolCallStart 对称的显式边界事件。
 *
 * 消费方据此知道"thinking 流即将开始"(开 segment / 准备 UI / 累积 buffer 等),
 * 不需要从 thinking_delta 首次出现自行推断,避免边界状态隐式化。
 */
export interface StreamThinkingBlockStart {
  type: "thinking_block_start";
  frameSeq?: number;
}

export interface StreamThinkingDelta {
  type: "thinking_delta";
  thinking: string;
  frameSeq?: number;
}

/**
 * Thinking 块结束 —— 与 StreamToolCallEnd 对称的显式边界事件。
 *
 * 消费方据此 commit/close 与 thinking 关联的资源(segment / buffer / UI 段等)。
 * 异常路径(catch err)不 emit 本事件,消费方需在 error event / dispose 时自行
 * cleanup 悬挂状态,与 tool_call_end 异常路径约定一致。
 *
 * signature：Anthropic extended thinking 的加密签名,在块结束时已完整可知
 * (随 signature_delta 在块末到达)。adapter 累积后于本事件一次性带出,供消息
 * 组装写入 ThinkingBlock.signature 以支持多轮原样回传。OpenAI 兼容族无此维度,
 * 留空。
 */
export interface StreamThinkingBlockEnd {
  type: "thinking_block_end";
  signature?: string;
  /** 有界协议私有推理状态（来源身份、协议、型号与加密/签名/步骤载荷）。 */
  protocolState?: ThinkingProtocolState;
  frameSeq?: number;
}

export interface StreamToolCallStart {
  type: "tool_call_start";
  id: string;
  name: string;
  /** 工具条目在本次响应中的开始源序（0, 1, ..., k-1）。 */
  sourceIndex?: number;
  frameSeq?: number;
}

/** 工具调用参数的增量片段（流式 JSON 拼接） */
export interface StreamToolCallDelta {
  type: "tool_call_delta";
  id: string;
  argsFragment: string;
  sourceIndex?: number;
  frameSeq?: number;
}

export interface StreamToolCallEnd {
  type: "tool_call_end";
  id: string;
  sourceIndex?: number;
  frameSeq?: number;
}

export interface StreamMessageEnd {
  readonly attemptUsage?: ModelUsageReading;
  type: "message_end";
  stopReason: StopReason;
  /**
   * 协议层原始细粒度停止原因（含 `content_filter` / `incomplete`）。
   * 仅在 `includeStreamMetadata: true` 时保留，供 `@zhixing-ai/agent-engine` 区分安全截断/未完整终止与正常 `end_turn`；
   * 存量 `LLMProvider.chat()` 消费方仅看到向后兼容的 `stopReason: StopReason`。
   */
  rawStopReason?:
    | "end_turn"
    | "tool_use"
    | "max_tokens"
    | "stop_sequence"
    | "content_filter"
    | "incomplete";
  usage: TokenUsage;
  /** 协议响应/交互 ID，供同源有状态续接使用。 */
  responseId?: string;
  /** 本次响应的 usage 是否由服务端权威返回（缺账单时为 false，严禁冒充权威零）。 */
  usageAuthoritative?: boolean;
  frameSeq?: number;
}

/** A fine-grained reason may make a legacy completion less permissive,
 * never turn an explicit truncation or a missing tool into a text reply. */
export function modelStopReason({ rawStopReason: raw, stopReason: mapped }: StreamMessageEnd) {
  if (raw === undefined || raw === mapped) return mapped;
  return raw === "content_filter" || raw === "max_tokens" ? raw : "incomplete";
}

export interface StreamError {
  readonly attemptUsage?: ModelUsageReading;
  type: "error";
  error: Error;
  frameSeq?: number;
}

// ─── LLM Provider 接口 ───

export interface LLMProvider {
  /** 提供商标识符，如 'anthropic'、'openai' */
  readonly id: string;
  /** 受控协议标识（供前缀敏感策略与兼容检查使用）。 */
  readonly protocol?: ModelAdapterId;
  /** 非秘密连接来源身份（供同源推理状态校验与兼容预检使用）。 */
  readonly sourceConnectionId?: string;
  /** 非秘密端点来源指纹（origin + basePath）。 */
  readonly sourceOriginKey?: string;
  readonly sourceAuthDomain?: string;
  /** 声明该协议对前序消息改写敏感，要求 `<turn-context>` 采用追加式发送视图投影（如 `openai-responses`）。 */
  readonly appendOnlyTurnContext?: boolean;
  /** 目标连接/协议在未完成工具往返中是否强制要求思考签名/推理载荷连贯（默认按协议规则推导）。 */
  readonly requiresThinkingReplayInToolRoundtrip?: boolean;

  /**
   * Provider 实例上 declared 的 model catalog（已知模型元信息列表）。
   *
   * 语义：catalog 是"这个实例上元信息已知的 model"，不是"实例只能跑这些 model"——
   * `chat({ model })` 接受任何字符串，catalog 之外的 model 也能正常请求 LLM。
   * catalog 的唯一用途是给上下文工程的 budget 解析（resolveModelInfo）提供数据。
   *
   * 不同 provider 类型的典型形态：
   *   - 绑定型 provider（如 anthropic）：catalog 列出已知 claude-* 模型
   *   - 网关型 provider（如 OpenAI 兼容、聚合站、私有部署）：通常返回 []，
   *     一个实例承载海量 model，无法预先列举
   *
   * 不变量：catalog 不得包含占位条目（id="unknown" 等）；缺失就返回 []。
   * Budget 兜底由 resolveModelInfo 的 protocolDefaults / CONSERVATIVE_FALLBACK 承担。
   */
  readonly models: readonly ModelInfo[];
  readonly modelInputCapabilities?: Record<string, ModelInputCapabilityOverride>;

  /**
   * 发起流式对话请求。
   * 返回 AsyncGenerator，逐个产出 StreamEvent。
   *
   * 为什么用 AsyncGenerator 而不是 EventEmitter / ReadableStream：
   * - 天然背压：消费者 next() 才推进
   * - 可组合：yield* 组合子生成器
   * - 可取消：通过 AbortSignal 或 generator.return()
   * - 类型安全：每个 yield 都有明确类型
   */
  chat(request: ChatRequest, observeUsage?: (usage: ModelUsageReading) => void): AsyncGenerator<StreamEvent, void, undefined>;

  /**
   * 估算消息列表的 token 数量。
   * 并非所有 Provider 都支持精确计数。
   */
  countTokens?(messages: Message[], model: string): Promise<number>;

  /**
   * 提前装载 SDK 并构造客户端，不发请求、不握手、不消耗用量。与首次真实调用共享同一份加载；
   * 失败不影响之后的调用照常重试。供宿主在真正可用之后、首次发送之前于后台触发。
   */
  prepare?(): Promise<void>;

  /**
   * 连接退役或实例回收时显式关闭该 Provider 独占的网络 dispatcher 资源。
   * 共享连接池不得被单个连接提前关闭。
   */
  close?(): Promise<void>;
}

// ─── LLM 角色（会话级 capability） ───

/**
 * 单个 LLM 角色实例：Provider 实例 + 绑定的 model + 便捷调用方法。
 *
 * 角色绑定使 consumer 不必重复传 model；caller 也可绕过 chat() 直接调
 * provider.chat({ ..., model })，但推荐通过 LLMRole 减少跨 consumer 的
 * "忘传 model"错误。
 */
export interface LLMRole {
  readonly provider: LLMProvider;
  readonly model: string;
  chat(
    request: Omit<ChatRequest, "model">,
  ): AsyncGenerator<StreamEvent, void, undefined>;
  countTokens?(messages: Message[]): Promise<number>;
}

/**
 * 会话级可用的 LLM 角色集合。
 *
 * 三角色（角色集单一事实源 = `@zhixing-ai/providers` 的 ROLE_SPECS 注册表，
 * 本接口键与注册表 id 一一对应；新增角色 = 注册表加一行 + 本接口加一字段）：
 *   - main ：必填，主对话循环 / 用户可见输出
 *   - light：选填，后台杂活（WebFetch 蒸馏 / 工具结果摘要 /
 *            子 agent 返回压缩 / 入站分类等 I/O 边界净化）
 *            注：质量敏感的单发任务（callText role="main"）走 main
 *   - power：选填，重活槽（编程等高难任务），模型档位由用户决定；当前仅
 *            基础设施就位，消费者按需接入（不预绑任何调用点）
 *
 * 不变量：
 * 1. LLMRoles 一旦构造，main / light / power 都必定可调用——用户没显式配
 *    某辅助角色（light / power）时，该角色自动用 main 实例 + main.model 兜底
 *    （隔离价值仍保留，仅放弃任务专门化/cost 优化）。这不是降级，是合理的
 *    未配置默认；工厂层不预设任何 vendor 默认（见 providers/create-provider.ts
 *    与 docs/modules/providers/model-roles.md 的解析与回退规则）。
 * 2. roles.main.{provider,model} 反映会话**实际使用的** effective state——含
 *    任何 CLI override（如 --provider / --model）。consumer 读到的就是
 *    runtime 实际跑的 provider+model。
 * 3. ToolExecutionContext.llm 字段是 optional——入口正常注入，单测/自动化
 *    路径可能不注入。consumer 必须显式分支处理 !ctx.llm。
 *
 * Provider 实例复用：辅助角色与 main 用同一 provider id 时共享 LLMProvider
 * 实例（连接池/限速/cache 共用）。这是优化不是契约——consumer 不应用 ===
 * 比较 provider 实例。
 */
export interface LLMRoles {
  main: LLMRole;
  light: LLMRole;
  power: LLMRole;
}

/**
 * 装配期已解析的 per-role 思考控制 —— 与 {@link LLMRoles} 平行的结构，
 * **携带于角色实例之外**而非烤进 LLMRole。
 *
 * 为什么不放进 LLMRole：LLMRole 是 provider 抽象，刻意保持 config 无关
 * （思考控制经各调用点显式参数注入，不在无状态对象内读 config）。本结构由
 * 装配期对每个角色跑一次校验+兜底（resolveRoleThinking）后产出，沿与
 * llmRoles 同一通道下传，让跨角色扇出的消费方（如工具在 I/O 边界调
 * ctx.llm.light）能拿到该角色的生效思考配置。
 *
 * 每个字段缺省 = 该角色不发送思考参数（服务端默认，安全兜底）。
 */
export interface ResolvedRoleThinking {
  main?: ThinkingConfig;
  light?: ThinkingConfig;
  power?: ThinkingConfig;
}

// ─── 单发文本调用契约 ───

/**
 * 单发文本 LLM 调用函数 —— 系统侧一次性 `callText` 任务的统一签名。
 * 与 resilience 的流式 `CallLLMFn`
 * （ChatRequest 进、StreamEvent 流出）区分：本契约是 messages 进、纯文本出。
 *
 * 为什么统一：此前各注入点各自定义 `(msgs) => Promise<string>` 形态，
 * 都没有 abortSignal 透传通道 —— session.abort 期间后台 LLM 调用会继续
 * 跑完，拖住 session 几秒（daemon 模式下更严重）。
 *
 * 契约：
 *   - messages: 发送给 LLM 的消息列表（已含指令 prompt）
 *   - opts.abortSignal: 上游传入的 abort 信号；实现必须透传给底层 provider.chat
 *
 * 实现方由 caller 按需构造——装配期按档位分流到不同角色的调用 helper。
 */
export interface TextCallLLMResult {
  readonly text: string;
  readonly usage?: TokenUsage;
}

/** Validate the frozen request against the receiving connection, even for
 * lightweight calls that do not use a conversational projector. */
export function assertModelRequest(
  request: Pick<ChatRequest, "model" | "messages" | "thinking" | "abortSignal">,
  provider?: LLMProvider,
): void {
  request.abortSignal?.throwIfAborted();
  const invalid = validatePreSendCompatibility({
    messages: request.messages,
    inputCapabilities: resolveModelInputCapabilities({
      model: request.model,
      providerModels: provider?.models,
      overrides: provider?.modelInputCapabilities, protocol: provider?.protocol,
      hasImageUrl: request.messages.some(m => m.content.some(b => b.type === "image" && b.source.type === "url")),
    }),
    ...(provider && { target: { ...copyProviderMetadata(provider), model: request.model, thinking: request.thinking } }),
  });
  if (invalid) throw invalid;
}

/** Evidence belongs to a single physical request. A disputed answer is
 * unusable, but even a discarded terminal frame can raise the charge. */
export class ModelResponse {
  private readonly sequence = new ModelFrameSequence<StreamEvent>();
  private frames = 0;
  private bytes = 0;
  private readonly output = new ModelOutput();
  private readonly toolIndices = new Map<string, number>();
  received = false;
  end?: StreamMessageEnd;
  error?: Error;

  constructor(private remainingTextChars = 0) {}

  /** Before closure only the irrevocable prefix is safe to expose, including
   * when a local byte/character limit forces an early marked truncation. */
  get text() {
    return this.output.segments.map(part => part.kind === "text" && !part.deferred ? part.text : "").join("");
  }

  get reading(): ModelUsageReading | undefined {
    return this.sequence.reading(this.output.conflict);
  }

  /** Observers may suppress duplicates locally while passing the original
   * frames to the engine so its configured limits include repeated traffic. */
  accept(event: StreamEvent): boolean {
    const reading = event.type === "usage" ? event.usage :
      event.type === "message_end" || event.type === "error" ? modelReading(event) : undefined;
    const identity = this.sequence.accept(event, event.type === "message_start" ? "start" :
      event.type === "message_end" ? "end" : event.type === "error" ? "error" : undefined, reading);
    if (identity === "conflict") this.output.conflict = true;
    if (event.type === "message_start" ? !!event.messageId : event.type !== "error") this.received = true;
    for (const value of Object.values(event)) if (typeof value === "string") this.bytes += Buffer.byteLength(value);
    if ("protocolState" in event && event.protocolState) {
      for (const value of Object.values(event.protocolState)) if (typeof value === "string") this.bytes += Buffer.byteLength(value);
    }
    if (++this.frames > MODEL_STREAM_LIMITS.maxModelStreamFrames || this.bytes > MODEL_STREAM_LIMITS.maxModelStreamBytes)
      throw new Error("Model stream exceeds its byte or frame limit.");

    if (identity === "replay") return false;
    if (!this.output.conflict) {
      const { outputIndex } = event;
      switch (event.type) {
        case "message_start":
          this.output.identify(event.messageId);
          break;
        case "message_end":
          this.end = structuredClone(event);
          this.output.identify(event.responseId);
          if (!this.output.finish()) this.error ??= new Error("Incomplete model output");
          break;
        case "thinking_block_start": case "thinking_delta": case "thinking_block_end":
          this.output.thought(outputIndex, event.type === "thinking_block_start" ? "start"
            : event.type === "thinking_block_end" ? "end" : undefined);
          break;
        case "text_delta": {
          const text = this.remainingTextChars > 0 ? event.text.slice(0, this.remainingTextChars) : "";
          this.remainingTextChars -= text.length;
          this.output.text(outputIndex, event.blockId, event.protocolState, text);
          break;
        }
        case "tool_call_start": case "tool_call_delta": case "tool_call_end": {
          const index = event.sourceIndex ?? this.toolIndices.get(event.id) ?? this.toolIndices.size;
          this.toolIndices.set(event.id, index);
          this.output.tool(index, outputIndex);
          break;
        }
        case "error":
          this.error = event.error;
          break;
      }
    }
    if (this.output.conflict) this.error ??= new Error("Conflicting model response frames");
    return !this.output.conflict;
  }

  get stopReason() { return this.end && modelStopReason(this.end); }
  get completeText() {
    const reason = this.stopReason;
    return !this.error && !this.output.hasTools && !!reason && isCompleteTurn(reason);
  }

  /** A caller can stop waiting for a receipt. The original reservation
   * still owns any late grant, and only its own close can release it. */
  static async charge<R>(
    signal: AbortSignal | undefined, start: (active: AbortSignal) => Promise<R>, late?: (value: R) => Promise<void>,
  ): Promise<R> {
    const cutoff = new AbortController();
    const active = signal ? AbortSignal.any([signal, cutoff.signal]) : cutoff.signal;
    const timer = setTimeout(() => cutoff.abort(new Error("Model charge timed out")), MODEL_STREAM_LIMITS.modelIdleTimeoutMs);
    try {
      const payment = start(active);
      const reply = await readModelReply(active, () => payment.then(value => ({ value })));
      if ("value" in reply) return reply.value;
      void payment.then(late).catch(() => {});
      throw active.reason;
    } finally { clearTimeout(timer); }
  }

  async *read(
    open: (signal: AbortSignal) => AsyncIterable<StreamEvent>,
    signal?: AbortSignal,
    charge?: {
      enter?<T>(first: () => Promise<T>): Promise<T>;
      observer?: ModelChargeObserver;
      settle(error?: unknown): Promise<void>;
    },
  ): AsyncGenerator<StreamEvent, void, undefined> {
    let source: AsyncIterator<StreamEvent> | undefined;
    let failure: unknown;
    const idle = new AbortController();
    const observer = charge?.observer;
    const owner = observer?.signal && signal ? AbortSignal.any([signal, observer.signal]) : observer?.signal ?? signal;
    const active = owner ? AbortSignal.any([idle.signal, owner]) : idle.signal;
    const pull = () => this.sequence.pull(active, () => source!.next(),
      event => this.accept(event), () => this.output.conflict, observer)
      .then(reply => !("aborted" in reply) && !reply.done && reply.amendment
        ? ModelFrameSequence.acknowledge(active, reply.amendment).then(() => reply) : reply);
    const first = () => {
      active.throwIfAborted();
      source = open(active)[Symbol.asyncIterator]();
      return pull();
    };
    const timeout = setTimeout(() => idle.abort(new Error("Model stream idle timeout")), MODEL_STREAM_LIMITS.modelIdleTimeoutMs);
    try {
      for (;;) {
        const next = await (source ? pull() : charge?.enter
          ? ModelFrameSequence.enter(active, charge.enter, first) : first());
        if ("aborted" in next) throw active.reason;
        if (next.done) { source = undefined; break; }
        if (!next.received) continue;
        const event = next.value;
        if (event.type !== "message_start" && event.type !== "thinking_block_start" &&
            !(event.type === "text_delta" && !event.text) && !(event.type === "thinking_delta" && !event.thinking) &&
            !(event.type === "tool_call_delta" && !event.argsFragment)) timeout.refresh();
        yield next.value;
        if (next.value.type === "error") return;
      }
      if (this.error) throw this.error;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      clearTimeout(timeout);
      const stopped = active.aborted ? active : owner;
      if (source && !active.aborted) idle.abort(failure ?? this.error);
      // A generator queues return() behind a pending next(). Start settlement
      // from the evidence we own without waiting for the transport to exit.
      const payment = charge && ModelResponse.charge(stopped, () => charge.settle(failure ?? this.error));
      if (source?.return) {
        let grace: ReturnType<typeof setTimeout> | undefined;
        try {
          const closing = source.return().catch(() => undefined);
          if (!charge) await Promise.race([closing, new Promise<void>(resolve => {
            grace = setTimeout(resolve, NON_COOPERATIVE_ABORT_GRACE_MS);
          })]);
        } catch { /* A cleanup failure cannot change the accepted evidence. */ }
        finally { clearTimeout(grace); }
      }
      await payment;
    }
  }
}

/** A text or schema answer becomes usable only after exactly one normal terminal frame. */
export async function collectModelCompletion(
  source: AsyncIterable<StreamEvent> | ((active: AbortSignal) => AsyncIterable<StreamEvent>),
  signal?: AbortSignal,
  schemaToolName?: string,
  maxTextChars = Infinity,
): Promise<TextCallLLMResult & { toolCall?: { name: string; input: object } }> {
  const response = new ModelResponse(maxTextChars);
  const open = typeof source === "function" ? source : () => source;
  let length = 0;
  let tool: (StreamToolCallStart & { outputIndex?: number; fragments: string[]; closed: boolean }) | undefined;
  let invalid: Error | undefined;
  for await (const frame of response.read(open, signal)) {
    signal?.throwIfAborted();
    if (frame.type === "error") throw frame.error;
    // Do not adopt a malformed answer or abandon its eventual bill.
    if (invalid) continue;
    switch (frame.type) {
      case "text_delta": {
        if (frame.refusal) {
          invalid = new Error("The model declined the requested completion.");
          break;
        }
        length += frame.text.length;
        if (length > maxTextChars) {
          const marker = "[... truncated]".slice(0, maxTextChars);
          return { text: response.text.slice(0, maxTextChars - marker.length).replace(/[\uD800-\uDBFF]$/u, "") + marker };
        }
        break;
      }
      case "tool_call_start":
        if (tool || !schemaToolName || frame.name !== schemaToolName || !frame.id ||
            (frame.sourceIndex !== undefined && frame.sourceIndex !== 0))
          invalid = new Error("Unexpected model tool submission");
        else tool = { ...frame, fragments: [], closed: false };
        break;
      case "tool_call_delta":
      case "tool_call_end":
        if (!tool || tool.closed || tool.id !== frame.id || tool.sourceIndex !== frame.sourceIndex ||
            tool.outputIndex !== frame.outputIndex) invalid = new Error("Unmatched model tool submission");
        else if (frame.type === "tool_call_delta") tool.fragments.push(frame.argsFragment);
        else tool.closed = true;
        break;
    }
  }
  signal?.throwIfAborted();
  if (invalid) throw invalid;
  const { end } = response;
  const reason = response.stopReason;
  if (!end || (tool ? !tool.closed || reason !== "tool_use" : !response.completeText))
    throw new Error(`Incomplete model response (${reason ?? "missing message_end"})`);
  const result = { text: response.text, ...(response.reading?.authoritative ? { usage: end.usage } : {}) };
  if (!tool) return result;
  const input: unknown = JSON.parse(tool.fragments.join(""));
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected an object from the model");
  return { ...result, toolCall: { name: tool.name, input } };
}

export type TextCallLLMFn = (
  messages: Message[],
  opts?: { abortSignal?: AbortSignal },
) => Promise<string>;

export type TextCallLLMWithUsageFn = (
  messages: Message[],
  opts?: { abortSignal?: AbortSignal },
) => Promise<TextCallLLMResult>;

/**
 * 运行主循环模型调用的物理阶段：用量预留完成、即将进入 provider 时 entered；provider 原始终结或失败后、
 * 本地结算（用量消耗等）之前 settled。每次 provider 调用至多各一次；只由运行拥有者为本次运行的主循环提供，
 * 子 Agent 与辅助调用不触发。
 */
export interface ModelProviderPhases {
  entered(): void;
  settled(): void;
}

// ─── 受控协议标识、结构化选模意图与输出上限解析 ───

/** 本轮受控模型协议族标识（新协议语义只经受控适配交付）。 */
export type ModelAdapterId =
  | "openai-compatible"
  | "openai-responses"
  | "anthropic-messages"
  | "google-interactions";

/** 模型用途角色标识（供给层与用途层单向分层）。 */
export type ModelRoleId = "main" | "light" | "power";

/** 受注册语义约束的模型可选参数集合（禁止任意请求字段路径）。 */
export interface ModelSelectionParams {
  readonly thinking?: ThinkingConfig;
}

/** 会话级持久化选模状态：跟随当前场景用途默认，或本会话结构化覆盖。 */
export type SessionModelSelection =
  | { readonly mode: "follow-default" }
  | {
      readonly mode: "override";
      readonly connectionId: string;
      readonly model: string;
      readonly params?: ModelSelectionParams;
      readonly maxOutputPreference?: number;
    };

/** 跨设备派发的完整非秘密选模意图（秘密永留执行设备）。 */
export type CrossDeviceModelSelectionIntent =
  | {
      readonly mode: "follow-role";
      readonly role: ModelRoleId;
      readonly params?: ModelSelectionParams;
      readonly maxOutputPreference?: number;
    }
  | {
      readonly mode: "connection";
      readonly connectionId: string;
      readonly model: string;
      readonly adapter?: ModelAdapterId;
      readonly params?: ModelSelectionParams;
      readonly maxOutputPreference?: number;
    };

/** 按连接发布的执行器模型就绪描述（免密连接无需造假凭据）。 */
export interface ModelConnectionReadinessDescriptor {
  readonly connectionId: string;
  readonly revision: string;
  readonly adapter: ModelAdapterId;
  readonly authMode: "none" | "api-key" | "header";
  readonly credentialBindingId?: string;
  readonly ready: boolean;
  /** 该连接在本机有效承担的用途集合（供跨设备 follow-role 精准计算目标凭据依赖，排序去重）。 */
  readonly boundRoles?: readonly ModelRoleId[];
}

export type MaxOutputSource =
  | "explicit-request"
  | "user-preference"
  | "model-catalog"
  | "protocol-default";

export interface MaxOutputResolutionInput {
  readonly explicitRequest?: number;
  readonly userPreference?: number;
  readonly modelCatalogMaxOutput?: number;
  readonly protocolDefault: number;
  readonly hardCap?: number;
  readonly remainingWindow?: number;
  readonly resourceLimit?: number;
  readonly thinkingBudget?: number;
}

export interface MaxOutputResolutionResult {
  readonly maxTokens: number;
  readonly source: MaxOutputSource;
  readonly requestedCandidate: number;
  readonly adjusted: boolean;
  readonly adjustmentReasons: readonly string[];
}

/**
 * 输出上限统一解析（设计 §5.1）：
 * 候选依次取 `显式请求 → 用户用途偏好 → 型号策展建议 → 协议兜底（标明来源）`，
 * 再受有效型号硬上限、剩余窗口与资源许可裁剪；与原生思考预算冲突时明示调整项，绝不放大用户限制。
 */
export function resolveMaxOutputTokens(
  input: MaxOutputResolutionInput,
): MaxOutputResolutionResult {
  let source: MaxOutputSource = "protocol-default";
  let candidate = input.protocolDefault;
  if (isPositiveInt(input.explicitRequest)) {
    source = "explicit-request";
    candidate = input.explicitRequest;
  } else if (isPositiveInt(input.userPreference)) {
    source = "user-preference";
    candidate = input.userPreference;
  } else if (isPositiveInt(input.modelCatalogMaxOutput)) {
    source = "model-catalog";
    candidate = input.modelCatalogMaxOutput;
  }

  let effective = Math.max(1, Math.floor(candidate));
  const adjustmentReasons: string[] = [];

  // 仅当候选来自目录推荐或协议兜底（用户/调用方未显式限定输出上限）时，
  // 允许为已声明的手动思考预算让出足够的实际输出空间；后续仍受物理硬限、剩余窗口与资源许可严格裁剪。
  if (
    (source === "model-catalog" || source === "protocol-default") &&
    isPositiveInt(input.thinkingBudget) &&
    effective <= input.thinkingBudget
  ) {
    effective = input.thinkingBudget + effective;
    adjustmentReasons.push(
      `默认输出上限按手动思考预算（${input.thinkingBudget}）上调至 ${effective}`,
    );
  }

  if (isNonNegativeInt(input.hardCap) && effective > input.hardCap) {
    effective = input.hardCap;
    adjustmentReasons.push(`受型号硬上限裁剪至 ${input.hardCap}`);
  }
  if (isNonNegativeInt(input.remainingWindow) && effective > input.remainingWindow) {
    effective = input.remainingWindow;
    adjustmentReasons.push(`受当前剩余上下文窗口裁剪至 ${input.remainingWindow}`);
  }
  if (isNonNegativeInt(input.resourceLimit) && effective > input.resourceLimit) {
    effective = input.resourceLimit;
    adjustmentReasons.push(`受资源许可上限裁剪至 ${input.resourceLimit}`);
  }
  if (isPositiveInt(input.thinkingBudget) && input.thinkingBudget >= effective) {
    adjustmentReasons.push(
      `思考预算（${input.thinkingBudget}）不小于有效输出上限（${effective}），保持上限不放大并需下调或关闭思考预算`,
    );
  }

  return {
    maxTokens: effective,
    source,
    requestedCandidate: candidate,
    adjusted: effective !== candidate || adjustmentReasons.length > 0,
    adjustmentReasons,
  };
}

/**
 * 判断 Claude 型号是否属于 4.7+ 自适应思考代际（采用 `thinking: { type: "adaptive" }`，
 * 不在线协议发送 `enabled + budget_tokens`）。供适配器线映射与输出上限解析同源共享。
 */
export function isAnthropicAdaptiveThinkingModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  // 匹配 claude-(opus|sonnet|haiku)?-4-7 / 4.7 / 4-8 / 4-9 / 4-1x / 5+，排除 4-20250514 类四位年份后缀
  return /(?:^|[/-])claude-(?:(?:opus|sonnet|haiku)-)?(?:4[.-](?:[7-9]|1\d)(?=$|[.-])|[5-9](?=$|[.-]))/u.test(
    normalized,
  );
}

/**
 * 解析当前协议与型号下受 `budget_tokens < max_tokens` 线规则约束的手动思考预算值。
 * - `protocol` 明确时：仅 `anthropic-messages`（或历史别名 `anthropic`）且非 4.7+ adaptive 世代会发出
 *   手动 `budget_tokens` 并要求 `max_tokens > budget_tokens`；其余协议/世代返回 `undefined`。
 * - `protocol` 未传时（纯底层计量/解析单点调用）：对正整数 `thinking.budget` 按手动预算约束处理。
 */
export function resolveManualThinkingBudgetConstraint(
  protocol: string | undefined,
  model: string,
  thinking: ThinkingConfig | undefined,
): number | undefined {
  if (thinking?.mode !== "budget" || !isPositiveInt(thinking.budget)) {
    return undefined;
  }
  if (protocol === undefined) {
    return thinking.budget;
  }
  if (protocol === "anthropic-messages" || protocol === "anthropic") {
    return isAnthropicAdaptiveThinkingModel(model)
      ? undefined
      : thinking.budget;
  }
  return undefined;
}

function isPositiveInt(value: number | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeInt(value: number | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// ─── Provider 元数据透传与发送/切模兼容预检（设计 §2.3） ───

export type LLMProviderMetadata = Pick<
  LLMProvider,
  | "protocol"
  | "sourceConnectionId"
  | "sourceOriginKey"
  | "sourceAuthDomain"
  | "appendOnlyTurnContext"
  | "requiresThinkingReplayInToolRoundtrip"
  | "modelInputCapabilities"
>;

/** 供所有 LLMProvider 代理包装层一次性透传只读元数据，避免包装丢协议或来源身份。 */
export function copyProviderMetadata(provider: LLMProvider): LLMProviderMetadata {
  return {
    ...(provider.protocol !== undefined ? { protocol: provider.protocol } : {}),
    ...(provider.modelInputCapabilities && { modelInputCapabilities: provider.modelInputCapabilities }),
    ...(provider.sourceConnectionId !== undefined
      ? { sourceConnectionId: provider.sourceConnectionId }
      : {}),
    ...(provider.sourceAuthDomain && { sourceAuthDomain: provider.sourceAuthDomain }),
    ...(provider.sourceOriginKey !== undefined
      ? { sourceOriginKey: provider.sourceOriginKey }
      : {}),
    ...(provider.appendOnlyTurnContext !== undefined
      ? { appendOnlyTurnContext: provider.appendOnlyTurnContext }
      : {}),
    ...(provider.requiresThinkingReplayInToolRoundtrip !== undefined
      ? {
          requiresThinkingReplayInToolRoundtrip:
            provider.requiresThinkingReplayInToolRoundtrip,
        }
      : {}),
  };
}

export interface ThinkingSourceTarget {
  readonly protocol?: ModelAdapterId;
  readonly sourceConnectionId?: string;
  readonly sourceOriginKey?: string;
  readonly sourceAuthDomain?: string;
  readonly model?: string;
}

/**
 * 核对思考块是否来自同一可信来源与协议（设计 §2.3）：
 * 来源不明的旧记录（缺失 `protocolState`）一律返回 false，绝不冒充同来源。
 */
export function isSameTrustedThinkingSource(
  state: ThinkingProtocolState | TextProtocolState | undefined,
  target: ThinkingSourceTarget,
): boolean {
  if (!state) return false;
  if (!target.protocol || state.protocol !== target.protocol) return false;
  if (!target.sourceConnectionId || state.sourceConnectionId !== target.sourceConnectionId) {
    return false;
  }
  if (!target.sourceOriginKey || state.sourceOriginKey !== target.sourceOriginKey || state.sourceAuthDomain !== target.sourceAuthDomain) {
    return false;
  }
  return true;
}

export interface UnfinishedToolRoundtripInfo {
  readonly assistantIndex: number;
  readonly toolResultIndex: number;
  readonly assistantThinkingBlocks: readonly ThinkingBlock[];
}

/**
 * 检查消息尾部是否处于“工具结果待回传给模型”的未完成工具往返中。
 * 扫描最后一条 assistant 之后连续的全部 user 尾段（既支持权威历史，也不因追加式 `<turn-context>` 或跟进 user 文本绕过）。
 */
export function inspectUnfinishedToolRoundtrip(
  messages: readonly Message[],
): UnfinishedToolRoundtripInfo | null {
  if (messages.length < 2) return null;
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx < 0 || lastAssistantIdx === messages.length - 1) {
    return null;
  }

  const toolResultIds = new Set<string>();
  let toolResultIndex = -1;
  for (let i = lastAssistantIdx + 1; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role !== "user") continue;
    for (const block of msg.content) {
      if (block.type === "tool_result") {
        toolResultIds.add(block.toolUseId);
        toolResultIndex = i;
      }
    }
  }
  if (toolResultIds.size === 0 || toolResultIndex < 0) return null;

  const candidate = messages[lastAssistantIdx]!;
  const matchesToolCall = candidate.content.some(
    (block) => block.type === "tool_use" && toolResultIds.has(block.id),
  );
  if (!matchesToolCall) return null;
  const assistantThinkingBlocks = candidate.content.filter(
    (block): block is ThinkingBlock => block.type === "thinking",
  );
  return {
    assistantIndex: lastAssistantIdx,
    toolResultIndex,
    assistantThinkingBlocks,
  };
}

export interface PreSendCompatibilityInput {
  /** 权威对话历史（用于准确识别未完成工具往返；不含临时尾段 `<turn-context>`）。 */
  readonly messages: readonly Message[];
  /** 可选实际发送视图（如含 `messagePrefix` 或追加上下文时的材料检查，缺省回退 `messages`）。 */
  readonly materialMessages?: readonly Message[];
  readonly inputCapabilities?: ModelInputCapabilities;
  readonly target?: ThinkingSourceTarget & {
    readonly thinking?: ThinkingConfig;
    readonly requiresThinkingReplayInToolRoundtrip?: boolean;
  };
}

function targetRequiresStrictToolRoundtripSignature(
  target: NonNullable<PreSendCompatibilityInput["target"]>,
  thinkingBlocks: readonly ThinkingBlock[],
): boolean {
  if (target.requiresThinkingReplayInToolRoundtrip !== undefined) {
    return target.requiresThinkingReplayInToolRoundtrip;
  }
  const thinkingExplicitlyOff = target.thinking?.mode === "off";
  if (thinkingExplicitlyOff) return false;

  switch (target.protocol) {
    case "anthropic-messages":
      // Anthropic 开启思考模式下，未完成工具往返的 assistant 回合要求合法签名 thinking 块
      return (
        target.thinking !== undefined ||
        thinkingBlocks.some((b) => Boolean(b.signature || b.protocolState?.signature))
      );
    case "google-interactions":
      // Google Interactions 开启思考/带 thought signature 的未完工具往返要求原样回传 thought step
      return (
        target.thinking !== undefined ||
        thinkingBlocks.some(
          (b) => Boolean(b.protocolState?.signature || b.protocolState?.opaqueStep),
        )
      );
    case "openai-responses":
      return (
        target.thinking !== undefined ||
        thinkingBlocks.some((b) => Boolean(b.protocolState?.encryptedContent))
      );
    case "openai-compatible":
      // OpenAI 兼容端点仅当显式启用思考控制时才需要严格检查
      return target.thinking !== undefined;
    default:
      return false;
  }
}

function hasValidReplayableStateForTarget(
  block: ThinkingBlock,
  target: NonNullable<PreSendCompatibilityInput["target"]>,
): boolean {
  if (!isSameTrustedThinkingSource(block.protocolState, target)) {
    return false;
  }
  const state = block.protocolState!;
  switch (target.protocol) {
    case "anthropic-messages": {
      const hasSig = Boolean(state.signature || block.signature);
      const hasRedacted = Boolean(state.opaqueStep);
      return hasSig || hasRedacted;
    }
    case "openai-responses":
      return Boolean(state.encryptedContent);
    case "google-interactions":
      return Boolean(state.signature || state.opaqueStep);
    case "openai-compatible":
      return block.thinking.length > 0;
    default:
      return false;
  }
}

/**
 * 发送前 / 切换模型前的统一兼容性预检（设计 §2.3 单一规则源）：
 * 1. 用户输入材料不兼容（例如历史或草稿包含图片但目标模型不支持图片）→ 阻断并明示原因，绝不静默删材料；
 * 2. 未完成工具往返内存在强制推理签名/状态冲突（跨连接、改地址、跨协议或来源不明导致无法合法回放）→
 *    阻断发送/切换，保留原选择与草稿，提示完成当前工具回合、切回原连接/型号或开启新对话。
 *
 * 已结算普通轮次的跨源/跨协议切换完全放行（由适配器出站投影安全省略私有载荷）。
 */
export function validatePreSendCompatibility(
  input: PreSendCompatibilityInput,
): AgentError | null {
  if (input.inputCapabilities) {
    const materialError = validateMessagesAgainstInputCapabilities(
      input.materialMessages ?? input.messages,
      input.inputCapabilities,
    );
    if (materialError) return materialError;
  }

  const target = input.target;
  if (!target?.protocol || !target.sourceConnectionId || !target.sourceOriginKey) {
    return null;
  }

  const unfinished = inspectUnfinishedToolRoundtrip(input.messages);
  if (!unfinished || unfinished.assistantThinkingBlocks.length === 0) {
    return null;
  }

  if (
    !targetRequiresStrictToolRoundtripSignature(
      target,
      unfinished.assistantThinkingBlocks,
    )
  ) {
    return null;
  }

  const hasIncompatibleBlock = unfinished.assistantThinkingBlocks.some(
    (block) => !hasValidReplayableStateForTarget(block, target),
  );
  if (!hasIncompatibleBlock) {
    return null;
  }

  return new AgentError(
    "当前对话正处于未完成的工具调用往返，目标连接或模型无法合法继承原来源的思考签名/推理状态；已保留原选择与草稿。请先完成当前工具回合、切回原连接/型号，或开启新对话。",
    "invalid_request",
    false,
  );
}
