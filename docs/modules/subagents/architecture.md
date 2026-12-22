# 子 Agent 执行架构

## 需求与取舍

子 Agent 是受父运行约束的短命执行单元：隔离多轮处理的上下文，将有界结果交还调用方，不让中间过程挤占主对话。它不是独立用户身份、会话、后台常驻 Agent，也不是工作流平台。

执行机制与产品入口分离：调用方决定任务与组合方式，子执行负责装配、权限、预算、中断和结果。用户不必编写角色或流程配置；不能从“可组合”推导出必须预建任意组合、递归或更多工具入口。

| 当前消费者 | 决定什么 | 如何使用子执行 |
|---|---|---|
| 主 Agent 的 Task 工具 | 是否委派、任务文本、如何综合结果 | 宿主将 Task 绑定为 `foreground` 工具，由引擎创建与父调用关联的前台子运行 |
| 文件化编排的 agent 节点 | 已校验 DAG 的依赖、节点输入、模型角色、预算与输出合同 | `ChildAgentNodeExecutorV1 → runChildAgent → executeChild`，通过注入的 `RuntimeExecution` 运行，供多视角评议使用 |

Task 适合需要多次读取、搜索或网页核查的独立子问题；单次工具就能解决的问题不必派生。顺序调用 Task 可以表达简单串行委派，但不等于确定性 DAG，也不能替代编排校验。Task 的每批调用上限和文本结果协议不是全部子执行的共同限制。

两条路径都在进程内异步运行，共用 `AgentEngine` 的模型与工具调度。每次委托有独立的消息、调用和预算边界，上下文隔离不提供操作系统沙箱。

## 装配与所有权

`orchestrator` 提供 Task 和节点的业务约束。[宿主](../../../packages/runtime-host/src/foreground.ts)将合格的 Task 转为委托请求，工具函数随即返回。引擎绑定父调用与子运行，负责等待、取消和配对。节点工厂自行管理业务资源，通过同一运行端口请求执行。

`assembleSession` 仅在父 profile 允许 Task 且有可委派工具时装配入口。实际工具从父级授予的目录收窄，候选为 `read / glob / grep / web_fetch / log_search / log_read / runtime_inspect / skill_read`。日志查询需要会话和成对授权的两个日志工具。宿主补充实现只能收窄已获准的名称。编排节点还按节点声明筛选。

白名单使父侧新增工具不会自动扩散到子执行；不装配 Task 从能力上阻止递归，而非仅靠提示词或运行深度计数约束。

Task 复用父主调用的模型与思考配置；编排节点按已解析的模型角色选择。共享工作目录、工具安全链和顶层用户意图，不等于共享子消息列表或允许子任务伪造授权。Task 的派生动作本身不要求确认，具体子工具仍逐项走安全及耐久授权链。

具体子工具使用当前委托的授权。Task 子运行遇到需要新增审批的操作时拒绝执行。编排节点派生 Broker 并继承生命周期观察者，缺少处理者时默认拒绝。审计血缘不能代替批准。

## 上下文与运行

先校验输入和初始上下文，再按入口绑定运行身份、能力和预算。结果返回前按原身份履行结算与释放义务。

system prompt 只含稳定角色约束、真实工具与环境信息；任务通过 `sub_agent_task` user 消息携带 description 和 prompt，不拼进 system prompt。编排可另外传入声明的只读背景快照；Task 不自动复制主对话。数据封装用于区分任务和系统约束，不是抵御所有提示注入的保证。相同角色、工具和环境应保持静态前缀稳定，缓存收益不能成为牺牲边界的理由。

预检估算 system prompt、初始消息及工具规格，只拒绝明显超过注意力风险预算的任务；估算异常回落运行期检查。默认预算为 20 轮、累计 50,000 input/output tokens、60 秒模型流空闲超时及 10 分钟总时长；编排节点可以传入自身受约束的预算。

Task 将累计 token 限制交给子预算，单次输入风险用 `softMaxInputTokensPerAttempt` 判断。编排节点通过执行端口传入自身轮数、token、注意力阈值与时限。两者都关闭模型重试。运行期软限制按已报告用量生效，不能替代树级硬预算的发前预留。父取消向前台子运行传递，子失败由上层决定如何处理。

## 资源、持久化与终态

Task 使用父调用和引擎子运行身份。前台关系与子运行开立在同一事务内登记，等待子任务不占用父工具的普通执行槽。编排节点有父资源预留时，以 definition/run/node/attempt 派生子租约，沿父级执行授权、计量和工作目录运行。两者都没有独立业务提交权。

Task 的调用和结果随父对话提交。耐久运行恢复时，引擎按原父子关系继续履行未完成义务。用户不能将子消息当作独立会话恢复。编排图的执行进度也不能从子租约推导。

所有终态应先收敛资源再交还父运行。编排节点的子工厂负责调用 settle/release；[Executor governor](../../../packages/executor/src/resource-governor.ts)负责在既有日志事务中保守结算本子树尚未闭合的用量预留，按最深优先顺序结算并释放后代，再结算当前子租约，由后续 release 释放当前租约。不能只释放当前 child 而遗漏后代或未结用量。

父 assignment 的资源终结路径通过 `flushAssignment` / `finalizeLocalAssignment` 兜底：先收敛未结用量，再最深优先清理遗留后代，之后生成最终用量。响应不明时必须沿稳定操作身份与原租约重放，不能另建第二个 active child 或第二份 owner 日志；这恢复的是资源事实，不是子对话续跑。当前 governor 已有子树清理、重启后重复结算与释放的[直接测试](../../../packages/executor/src/__tests__/resource-governor.test.ts)。

编排节点的工厂在清理后结算并释放子租约，异常会影响结果。外层中止或超时可能先返回，见[编排终态边界](../orchestration/architecture.md)。Task 则由宿主根据子运行和父工具结算事实生成展示事件。

## Task 输入与结果合同

- 输入是去除首尾空白后非空的 `description`、`prompt`，以及可选布尔值 `logOnly`。`logOnly: true` 只委派当前会话的日志工具。错误输入不派生子实例。
- 每个模型步按同名调用的源序最多允许三个 Task，仍须分别满足授权、预算和资源条件。
- 描述由真实的 `childToolNames` 生成。宿主按 `maxCallsPerTurn` 限制调用数，通用引擎不识别 Task 业务。
- 共享结果为 completed/failed/aborted，包含子身份、文本、usage、工具次数、耗时及错误或中断原因；completed 空回答归类失败，失败可带 partial，工具次数包括失败工具。
- Task 将 completed 映射为非错误结果，failed/aborted 映射为错误结果；final/partial 各自最多 20,000 字符，错误、描述与展示字段另行有界。末尾追加以下固定 usage trailer，不由通用截断切掉。

```text
<usage>status: succeeded|failed|aborted, tokens: N, tool_uses: N, duration_ms: N, sub_id: abc123</usage>
```

解析只认末尾完整结构，不从正文或错误前缀猜状态。Task 同时产生 renderer-only `sub-agent-result`，带 toolCallId、subAgentId、description、状态、成本与诊断；不进入对话正文或主模型输入。编排节点消费共享结构化结果并检查节点输出合同，不使用 Task trailer 作为节点协议。

## 事件与维护边界

子事件沿父 EventBus 冒泡，lineage 属于 EventMeta，不写入业务 payload。Task 通过 parentToolCallId 关联 child_start/end 与父工具调用，不能靠事件先后来猜关联。一般主状态应排除子 lineage，编排域事件按 definition/run 身份消费，不把 Task 的过滤规则强加给编排。

[CLI 展示](../cli/subagents.md)负责进度和失败可见性；[用量展示](../cli/usage-display.md)负责用户查询。[文件化编排](../orchestration/architecture.md)与[多视角评议](../conversation/perspectives.md)分别定义组合及产品流程，本层不重复定义。

维护入口：[子工厂](../../../packages/orchestrator/src/subagent/factory.ts)、[节点运行](../../../packages/orchestrator/src/subagent/child-run.ts)、[预算](../../../packages/orchestrator/src/subagent/budget.ts)、[Task](../../../packages/orchestrator/src/tools/task.ts)、[节点适配](../../../packages/orchestrator/src/orchestration/agent-node-executor.ts)。核对两条真实消费者的工具交集、上下文隔离、模型选择、输入拒绝、并行限制、三态及有界结果、父 abort、租约异常和清理；不得以工厂单测替代父产品链验证。
