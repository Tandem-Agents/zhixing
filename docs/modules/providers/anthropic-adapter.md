# Anthropic Messages 适配

适配器将知行消息和工具请求转换为 Anthropic Messages，并把原始流映射为 `StreamEvent`。接入引擎时使用 `createProviderModelPort`，由模型端口检查输入能力和来源，保留调用次序、停止原因与计量依据。

## 请求与内容

通过 `@anthropic-ai/sdk` 的 `messages.create({ stream: true })` 消费原始事件流。`model` 原样传递，`system` 是顶层字段，`max_tokens` 使用请求值，未给时为 8,192。温度、停止序列、工具与工具选择按请求传递，取消信号交给 SDK。

工具声明使用 `input_schema`。`tool_result` 保留在 `user` 消息中，以 `tool_use_id` 关联调用。文本、工具调用和 base64 图片使用原生内容块。经引擎发送图片须获目标模型支持，只有 URL 的图片在发送前拒绝。直接调用底层 `chat` 时，转换函数只把 URL 写成文本描述，不会读取图片。

## 流事件与工具参数

- 请求开始发出内部 `message_start`，文本按块输出 `text_delta`。
- `tool_call_start` 标记调用身份和源序，参数片段用 `tool_call_delta` 传递，块闭合时发 `tool_call_end`。没有片段时使用起始输入，若非空起始输入与片段冲突则报错。引擎校验完整参数。
- 思考块按开始、增量和结束事件传递。签名片段累积到块末，随结束事件交付。未知内容块没有对应投影。
- 收到 `message_stop` 且内容块全部闭合后，正常流以 `message_end` 结束。缺少终止事件或仍有开放块则报断流。模型端口请求 `includeStreamMetadata: true`，据 `rawStopReason` 区分正常结束、工具调用、截断、过滤及不完整响应。缺失或未知的停止原因按 `incomplete` 处理。

## 思考与签名

[思考控制](thinking-control.md)按模型能力限制可选设置。未配置或选 `off` 时不发送思考参数。`effort` 发送 `adaptive` 和 `output_config.effort`。对识别为自适应的 Claude 4.7 及以后型号，`on` 与 `budget` 都发送 `adaptive`。其他型号只在给出 `budget` 时发送 `enabled` 和 `budget_tokens`，单独的 `on` 不补造预算。

回传私有推理时，适配器核对协议、连接、来源端点和授权域，引擎还要求模型相同。普通 `thinking` 需带原签名，`redacted_thinking` 则从 `opaqueStep` 还原原生 `data`。跨源或来源不明时省略私有块，保留可见文本和原始历史，不拼接私有载荷。

## 缓存与用量

适配器在 `system` 文本块和最后一条 `user` 消息的末块标记 `cache_control: { type: "ephemeral" }`。能否命中取决于服务端。当前未提供自适应断点、扩展 TTL 或非流式回退。

`message_start` 和 `message_delta` 都可报告输入、缓存读、缓存写和输出。各字段是累计值，按字段更新，缺失或为 `null` 时保留此前读数。`extractUsage` 将未缓存输入 `input_tokens` 记入 `inputTokens`，缓存读写正值分别记入 `cacheReadTokens` 和 `cacheWriteTokens`。

`totalInputTokens = input_tokens + cache_read_input_tokens + cache_creation_input_tokens`

全量输入用 `getTotalInputTokens` 读取。中途读数可以提高预留，不能据此释放余额。计数无效、回退或缺少最终用量依据时按未确认处理。引擎根据终帧及用量可信度[结算本次尝试](../resilience/architecture.md)。

## 错误与保护边界

SDK 设置 `maxRetries: 0`。适配器不自行重试或切换服务商。捕获的 SDK 和传输异常经[规范化与脱敏](../../../packages/providers/src/adapters/protocol-helpers.ts)后以新的错误对象交付，不挂接原始异常链。诊断时读取可用的状态码、安全错误码、重试等待时间及未送达或断流标记。模型端口负责分类，[引擎](../resilience/architecture.md)决定能否重试。

## 实现入口

- [适配器与用量映射](../../../packages/providers/src/adapters/anthropic-messages.ts)
- [思考参数转换](../../../packages/providers/src/adapters/thinking-params.ts)
- [模型端口](../../../packages/providers/src/model-port.ts)、[帧消费](../../../packages/agent-engine/src/stream-consumer.ts)、[请求尝试](../../../packages/agent-engine/src/attempt-actions.ts)
