# 确认交互架构

确认让用户决定是否执行一次操作。工具能否启动仍由[安全策略和执行前复验](../tools/permission-integration.md)决定。用户可说明拒绝原因，当前各入口可提交的决定见[确认接入与交互](surfaces.md)。

## 设计取舍

| 问题 | 当前取舍及理由 |
|---|---|
| 工具直接调用终端还是分离决定与展示 | 请求、决定和 Broker 不依赖终端；渲染器只负责展示与回传。同一授权语义供 CLI、RPC 和渠道使用，不复制安全裁决 |
| 拒绝是开关还是反馈 | `deny.reason` 回到工具错误结果，模型可以据此改方案；拒绝本次工具不等于取消整个工作 |
| 远程如何应答 | 由渠道提供受支持的回程并核验应答身份。文本匹配或按钮点击本身不能授权 |
| 等待用户期间如何处理内容排序 | 确认属于控制流，不等待当前 Run 的内容 Slot 填充，否则“工具等确认、确认等工具完成”会死锁 |
| 断线后以什么为准 | 以执行器账本中原请求的终态为准。所有者通过镜像提供耐久回查 |
| 无本地渲染器如何处理 | 检查是否有耐久接收方。无人承接时默认拒绝，订阅者存在也不保证用户可达 |

## 职责与生产链

引擎向[宿主策略端口](../../../packages/runtime-host/src/host-tools.ts)请求准入。宿主先做[安全评估](../../../packages/orchestrator/src/security/secure-executor.ts)。需要确认时，引擎记录票据，宿主按票据查找已有决定，必要时通过[请求构造器](../../../packages/core/src/confirmation/request-builder.ts)和 [ConfirmationBroker](../../../packages/core/src/confirmation/broker.ts) 完成交互。宿主用原请求 ID 将有效决定作为 `approval_decision` 交给原运行。批准只绑定该次操作，真正执行前仍须复验。

- **安全策略与 Trust Administration** 决定操作是否允许、是否需要用户批准及可用授权范围。需要确认时，安全助理可按策略研判。要求本人逐次确认的操作跳过研判，既有允许规则也不能代签。
- **请求**携带操作、展示摘要、上下文、选项、期限与回程来源。Bash 预览剥离 CSI 与控制字符。展示摘要只供审阅，实际执行仍要检查输入和目标版本。
- **Broker** 在各自队列中串行展示请求并等待应答。[编排节点](../../../packages/orchestrator/src/subagent/factory.ts)派生 Broker，继承生命周期观察者，展示监听器仍需单独接入。血缘只用于追溯。[Task 前台子运行](../subagents/architecture.md)若需要新增审批，宿主直接拒绝该调用。
- **[ConfirmationHub](../../../packages/owner-kernel/src/confirmation-hub.ts)**聚合请求、查询和应答，不取代 Broker 或权威日志；Server 经[有限 binding](../../../packages/cli/src/serve/server-product-bindings.ts)接入，不能从旧 ServerContext 直取业务所有者。
- 本机指派使用独立运行体时，ConversationManager 将会话的 Hub 槽绑定到实际执行 Broker，供 RPC 查询与应答。结束、取消或异常后释放绑定并恢复仍有效的管理投影。
- **耐久交互**先在执行器账本登记请求，按原指派和请求 ID 提交决定。[对话](../../../packages/cli/src/serve/durable-conversation-interactions.ts)将结果镜像到对话所有者，[作业](../../../packages/cli/src/serve/durable-job-interactions.ts)向 JobJournal 交付结果。镜像待补时，已提交的决定仍然有效。
- **接入面**展示请求并提交决定。旁观者不能代答，RPC 和渠道分别校验发起身份及执行绑定。

## 排队、终态与恢复

Broker 默认容纳 32 个待决请求，队满返回 `cancelled(backpressure)`。队首请求进入展示，排队期间也按原 `expiresAt` 计时。请求默认期限为 30 分钟。已解决记录默认在内存中保留 15 秒，供本地查重和查询。

请求可归为允许、拒绝、过期或取消。程序等显式非交互请求，或既无本地监听器又无耐久接收方的请求，默认由 `fail-to-deny` 拒绝。耐久接收方须先成功登记请求并匹配实际 Broker 身份。远端通过事件流和票据呈现与应答，无法交互时不得默认批准。

关停须处理登记中、queued、showing 及 resolving 的请求。耐久登记期间到达的取消先记录；接纳成功后耐久提交取消结果，不再展示或进入等待。请求 ID 持续占用至该终态提交完成，不能在异步边界丢失取消或重复接纳。

未接耐久观察者时，Broker 的同步 `resolve` 完成本地决定。接入后其 `true` 只代表受理。生产接线使用 `resolveDurably`，相同在途决定等待同一提交，冲突决定不能覆盖。[提交结果不明时](../../../packages/cli/src/serve/assignment-interaction-projection.ts)先按原请求回读，取消和过期也要核对已有结果。只有对应耐久终结完成后，才能释放等待、发出已解决通知并继续处理。

Hub 的 detach 按取消 pending、取消订阅、清索引处理；当前该方法同步返回，不等待异步耐久终结，因而不能保证这些终结通知仍经 Hub 送达，也不能把清理完成等同于提交完成。耐久完成与恢复须核对 assignment／owner／JobJournal，而非依赖 Hub 的内存索引或 15 秒缓存。

## 决定如何影响执行

- `deny` 阻止这次调用。安全执行器处理现场拒绝时抛出 `SecurityBlockError`。宿主把拒绝原因交回引擎，模型可据此调整方案。
- `cancelled` 拒绝继续该工具；整个 Run 的取消另由[取消控制](../interruption/control-and-feedback.md)负责。
- 票据到期后拒绝启动。票据仍有效时若 Broker 提前返回 `expired`，默认也拒绝。仅当宿主选用 `auto-approve-safe`、操作属于 `observe` 或 `internal` 且不要求逐次显式确认时，安全评估才可返回一次允许。耐久路径仍以账本决定为准。
- 常规允许决定由批准端口按作用域应用并审计。要求逐次显式确认的工具只接受本次授权，不沉淀规则。
- 自定义 Broker 可返回 `edit-then-allow`。宿主把 `modifiedInput` 作为 `approval_decision.editedArgs` 提交。耐久对话由[执行器](../../../packages/executor/src/ledger/ledger.ts)核对原决定摘要后还原参数。引擎[重新检查编辑后的操作](../tools/permission-integration.md#二当前生产链)，通过后才执行。[现有接入面](surfaces.md)不提供编辑入口。

批准时的补充说明 `note` 不会改写参数。常规请求不生成 `allow-with-note` 选项，尚无与拒绝理由对称的模型反馈入口。

## 事件与维护边界

Broker 提供 requested、shown、resolved、cancelled、expired、auto-resolved 等事件及血缘；`onResolved` 是本地解决通知出口。事件用于反馈和诊断，不替代耐久日志。RPC 通知统一由 Bridge 投影，渠道发送由文本／渠道宿主负责，不能双发同一通知。

信任规则与安全助理研判由[安全模块](../security/trust.md)负责；确认层不另建预审批规则库或模型分诊链。
