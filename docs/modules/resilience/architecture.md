# 容错与模型调用恢复

## 目标与职责

个人智能体不能要求用户盯住每次调用并手工恢复：暂时性失败应在安全边界内自动重试，无法恢复时必须形成可见结果，不能静默失联。不同会话的故障不应互相拖垮。这些要求适用于 CLI 和常驻通道，不以某个尚未接入的通讯产品为前提。

容错不是把整个系统包进一个重试循环。模型请求重试、通道重连、消息耐久处理和服务恢复各有自己的成功条件与副作用边界；可复用退避和失败计数原语，但不能据此推导它们已共用同一恢复状态机。本文负责模型调用容错及其直接交界，不定义消息队列、服务生命周期或持久化恢复。

## 引擎如何决定重试

[模型端口](../../../packages/providers/src/model-port.ts)将原始错误转成带分类、是否可重试、是否断流、是否确认未发出及建议等待时间的帧。[引擎](../../../packages/agent-engine/src/attempt-state.ts)按同一尝试的帧、调用和已提交状态决定是否再请求。恢复时沿用原步的次数和最早重试时间。

- **普通失败。** 只有未取消、没有工具调用、未标记响应中断且错误允许重试时，才继续检查次数与截止时间。断流或执行结果不明时不能由宿主重放上一步。单次模型请求失败也不授权重做工具。
- **上下文溢出。** 可用的上下文策略有一次修复机会，仍受重试次数与时限约束。重试不自动更换模型、连接或凭据。
- **计费。** 以原尝试 ID 对账。只有确认未启动或未送达时才能撤回预留。已经接触模型但缺最终用量时保守结算。付款回执丢失不构成再次请求的依据。

### 次数与等待

引擎默认每步首次请求外最多再试两次，指数退避从 100 ms 起，单次上限 5 s。若服务端给出了有效的 `retryAfterMs`，按该值等待。建议等待时间超过上限或达到剩余时限时停止重试。Task、编排节点和推进审查显式关闭模型重试。文本工具适配的纠错占用自己的[轮数上限](../tools/lightweight-tool-loop.md)。

自动切段与手动整理另由 [SegmentManager](../../../packages/core/src/context/segment/segment-manager.ts) 调用轻量模型。它自行限制摘要重试，默认额外三次，退避基数 200 ms。流由宿主的 watchdog 保护。摘要失败时保留窗口或按风险线降级，见[上下文管理](../context/architecture.md)。`core/resilience` 的 `withRetry` 包装器和熔断器不参与引擎主请求。

## 反馈与可靠性边界

宿主由尝试事实恢复反馈状态，投影 `retry:attempt`、`retry:success`、`retry:exhausted`。累计等待按已计划的退避时长计算。没有进入退避的错误也可能直接结束运行。模型流空闲由[中断链](../interruption/architecture.md)处理。

用户消息应得到回复，失败也应有交代。短暂恢复不打扰用户，持续等待应反馈处理中，最终失败必须明确告知；但 retry 事件本身不证明通道已完成这些通知，也没有统一的 10/30 秒通知合同。消息至少一次交付、重连期间缓冲、最终降级回复与跨会话故障隔离，分别由消息、通道和服务责任链保障，不能仅凭模型请求重试推导为全部已实现。

当前模型重试链没有 Provider/model failover，也没有通过非流式回退恢复流请求。模型请求、消息处理、通道连接和服务进程的恢复责任须分别闭合；算法可以复用，故障状态与副作用边界不能混为一体。服务与中断职责分别见[常驻服务](../../../research/design/specifications/persistent-service.md)与[中断执行](../interruption/architecture.md)。

## 实现定位

- [重试参数](../../../packages/agent-engine/src/run-limits.ts)、[退避计算](../../../packages/agent-engine/src/retry-and-budget.ts)、[流消费](../../../packages/agent-engine/src/stream-consumer.ts)。
- [宿主反馈](../../../packages/runtime-host/src/engine-session.ts)、[会话与摘要装配](../../../packages/orchestrator/src/runtime/session-services.ts)。
- [会话事件投影](../../../packages/rpc/src/session-events.ts)、[过程投影](../../../packages/cli/src/terminal/process-projection.ts)、[终端呈现](../../../packages/terminal-ui/src/root.tsx)。
