# 中断执行架构

中断让用户或宿主停止当前执行，同时留下可理解、可继续使用的对话与执行事实。它不是清空会话、撤销已完成效果或暂停后原地续跑。入口、耐久取消与反馈见[控制与反馈](control-and-feedback.md)；Run／Turn 的层级见[生命周期概念](../../architecture/lifecycle-concepts.md)。

## 职责与设计取舍

执行内核负责响应信号、保留已取得的内容、补齐工具协议并返回终态；产品领域负责决定取消谁以及何时成立；接入面负责输入与展示。三者不能相互代替。

| 选择 | 不采用的方式 | 原因 |
|---|---|---|
| 原生 `AbortSignal` 跨边界，controller 由执行所有者持有 | 新建 controller 类或传递可写 controller 给所有下游 | 与 Provider、工具和平台 API 共用一套取消协议，不向下游泄露上游写权 |
| 宿主提交 `cancel`，引擎记录接纳并通知在途工作 | 只靠显示端断连或内存标志 | 恢复后仍能根据已提交的取消记录决定下一步 |
| 中断竞争与闲置计时分离 | 只依赖 SDK 响应，或禁用超时就失去中断能力 | SDK 的 `iterator.next()` 可能挂起；关闭自动超时不能关闭用户控制 |
| 按有效帧监测闲置，另设帧数和字节上限 | 只看固定总时长 | 空片段与重复帧不能无限延长运行 |
| 引擎统一结算已形成的调用 | 由工具或宿主推测哪些调用需要补结果 | 不完整的参数不能启动工具，已启动的纯读在断流后仍须如实收尾 |
| 工具实现自己的取消／资源清理 | 给工具 Promise 做 race 就宣称效果停止 | 放弃等待不等于进程或外部效果已停止 |

## 信号与终态

用户和宿主通过产品控制链提交取消。`runtime-host` 将执行端停止信号交给引擎，恢复时按原运行身份提交。模型、工具和窗口准备各自接收所属作用域的 `AbortSignal`。命令已接纳、底层操作已停止和业务结果已提交是三项独立事实。

宿主信号由 `createInterruptController` 连接，`abortWithReason` 只保留第一次原因。父 signal 已取消时子控制器立即响应。向下传播保留 `parent-abort` 原因，外部信号没有可识别原因时用 `external`。

| reason | 语义与必要信息 |
|---|---|
| `user-cancel` | 主动取消；`source` 为 esc／ctrl-c／sigint／rpc，附 `pressedAt` |
| `idle-timeout` | 模型流闲置；附阈值、已收 chunk 数、距最后 chunk 时间 |
| `parent-abort` | 父取消传播；保留嵌套 `parentReason`，允许 null |
| `external` | 其他外部控制，可附 `origin` |

原因须保持 JSON 可序列化，不携带 Error、signal 或循环对象。`getAbortReason` 当前只检查对象的 kind 字符串，**不是完整运行时 schema 校验**；消费者不能把它当不可信输入验证器，须保留未知原因兜底。

判别联合把原因及其元数据绑定在一起，便于类型收窄与穷尽处理，避免散落字符串判断造成拼写错误或漏掉新增原因；这不替代跨信任边界的运行时校验。

引擎优先保留 `uncertain`，同时记下 `cancelAccepted`。没有未决效果且已接纳取消时才封存 `cancelled`。宿主把取消投影为 `aborted`，保留原因。模型的 stop reason 不能替代这些裁决。

## 模型流与部分结果

主运行由引擎监测模型帧。宿主默认传入 60 秒闲置时限和 50% 预警比例，遇到有效进展重新计时。零时限只禁用闲置计时。模型空闲到期在引擎中属于限制终态，宿主映射为带 `idle-timeout` 的中止。段摘要等窄调用使用独立的 `wrapStreamWithWatchdog`。

中断时已收到的文本与用量只代表当前进展。若缺少完整终帧或合法闭合的块，本步不能按正常完成放行写入。引擎根据实际调用及回执建立配对，界面显示过的片段不能证明工具已经运行。

已获得的模型用量继续累计到轮次及最终结果，不能因中断置零：客户端停止等待不会免除服务端已经处理的 token 费用。Provider 尚未报告的 usage 不能凭空精确恢复。Kernel 产出部分消息不等于所有接入面都展示，也不等于绕过 owner 已完成持久化提交；后者见[对话持久化](../conversation/persistence.md)。

## 工具阶段与效果边界

引擎按调用身份核实派发、启动和结果。取消先截断新启动。已经完成的写入和在途工作的真实结果必须保留，有效回执优先于取消占位。缺回执且无法排除写入时，保留未决和必要的资源保护，直到取得可靠证据。对同一批次，工具的完成进展可以乱序，回模仍按源序配对。

- [Bash](../../../packages/tools-builtin/src/bash.ts) 通过 [execManagedCommand](../../../packages/core/src/interrupt/managed-process.ts) 执行。Windows 通过 Job Object 约束进程树，POSIX 使用独立进程组。清理要核实根进程、后代和管道关闭，发出停止请求本身不能证明已停止。
- [MCP](../mcp/architecture.md) 请求由连接适配处理。停止本地等待不能证明服务端已撤销操作。
- 引擎后台作业需要耐久账本、受理身份与可查证的回执。停止请求必须发给持有控制权的执行端。解除占用的执行槽不代表可以放开仍能写入的目标。

## 生命周期、事件与质量边界

宿主将空闲预警投影为 `interrupt:warn`。对已中止的执行，在退出路径先发 `interrupt:fired` 再发 `agent:run_end`。`interruptedTurnIndex` 取宿主当时的轮次计数。


`exitDelayMs` 反映宿主收到停止信号后至执行返回的间隔，未记录信号时间时为零。`toolGraceMs` 当前填零，不能用它反推出工具清理时间。原有框架延迟 P95 ≤200 ms、基础迭代器竞争 ≤10 ms 是目标，未据此断言整条取消链的耗时。

`createInterruptController` 提供 `[Symbol.dispose]`，作用域正常退出也须移除上游监听。关闭引擎观察者只停止观察。会话与作业的生成器提前关闭则通过宿主适配中断生产者并等待收尾。

维护本模块时直接保护：已取消输入、流挂起、thinking-only、部分工具参数、工具成功与 abort 竞态、并发混合结果、父子隔离、上下文／退出钩子交界、用量及事件顺序。模型重试与 watchdog 的交界由[容错架构](../resilience/architecture.md)说明；不以 mock 通过代替真实 Provider、进程清理和产品终态证据。

## 实现入口

- [信号与原因](../../../packages/core/src/interrupt/controller.ts)、[策略类型](../../../packages/core/src/interrupt/types.ts)、[流竞争](../../../packages/core/src/interrupt/stream-race.ts)、[watchdog](../../../packages/core/src/interrupt/watchdog.ts)。
- [模型流](../../../packages/agent-engine/src/stream-consumer.ts)、[工具执行](../../../packages/agent-engine/src/tool-invocation-pipeline.ts)、[写者存活证据](../../../packages/agent-engine/src/writer-liveness.ts)。
- [宿主控制](../../../packages/runtime-host/src/engine-driver.ts)、[事件投影](../../../packages/runtime-host/src/host-execution.ts)、[会话与作业流](../../../packages/runtime-host/src/run-stream.ts)。
