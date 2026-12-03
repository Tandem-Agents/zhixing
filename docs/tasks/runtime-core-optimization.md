# 智能体运行核心优化

> 类型：模块优化 · 范本

## 一、需求与目标

**提示词（首次）**

```text
请参照本项目任务文档范本建好文档，先把第一部分《需求与目标》写好：看清范本第一部分能放什么、不能放什么，把我用大白话说的意思抓准本质组织清楚，清晰、简洁地写明问题核心与需求目标。严禁写入系统说明或背景来由，严禁越界塞入本属后续章节的现状细节或具体实现方案；成稿后独立自审，删净一切废话、噪音与可能给后续工作造成负担的内容，确认达标后再交付。
```

智能体运行核心是驱动模型思考与行动的底层引擎，知行坚持自主构建并完全掌控。本任务对现有运行核心开展全面审视与系统优化，打造全面超越业界标杆的世界一流运行核心。

做得更强绝不意味着做得更重，越重的内核越走不长远；真正经得起时间检验的一流核心，赢在架构领先并预见未来演进，同时自身精炼、正交、优雅，不留长期负担。

为此，先基于最新源码核清现有运行核心的真实现状与问题，再深入拆解一流运行核心的底层原理与得失；最终以[愿景](../vision.md)和[架构演进方向](../architecture/evolution-direction.md)为唯一顶层指引，将[现行核心架构](../architecture/overview.md)与现有实现仅作审视对象而非限制，在保障既有能力与安全可靠底线不降级的前提下完成设计与升级落地。

---

## 二、系统现状

### 2.1 审查标准

> **现状梳理审查标准（定稿）**
>
> 1. **全貌摸清，边界定性准确。** 不以现有包名预设范围，覆盖全系统实际承担或装配智能体运行核心职责的全部模块与桥接层，查明仓内是否存在多套模型—工具循环或运行体实现及其真实消费关系；贯通核查各类触发与执行路径（含本地及远端交互对话、CLI/RPC 入口、外部通道、后台定时作业、子智能体与编排运行等），并划清摘要、裁决、审查等窄用途受控模型调用与运行核心的分界（窄辅助调用不混同展开业务细节）。如实厘清运行核心与上下游模块（会话与状态账本、安全与人工确认、业务领域控制、模型供给、工具与扩展、多机派发）之间的职责分界、依赖方向与状态读写边界；不拿架构文档的理想分层代替源码实况，也不把未接线代码、测试替身或仓库开发工具混作现行产品能力。
> 2. **核心机制、完整链路与客观问题讲透。** 沿运行体从装配启动、多步循环、状态落盘到中断或重启恢复的完整生命周期，如实讲透现有工作机制与能力边界：涵盖运行体构造、输入输出与事件流契约；系统指令、工具契约与动态上下文的拼装构成、职责来源、常驻开销及提示词缓存前缀实际表现；模型调用与协议语义透传（流式增量、推理思考、多模态、用量计量与重试熔断）；工具暴露与运行期变更生效时机、并发串行调度、超时隔离、确认挂起恢复及结果错误回填；注意力窗口治理（大输出处理、历史裁剪或摘要压缩、跨轮上下文装载）；子智能体派生、多步编排与预算权限隔离；运行期补充消息并入、取消超时中断，以及步间/轮末持久化时机与异常重启或断连后的半途状态收敛（未实现或受限处直接指明缺位与止步事实）。在此基础上，区分哪些属确定性运行支撑、哪些属模型能力代偿或启发式约束（核实代偿是否侵入核心结构而难以独立替换退场），并以具体越界依赖、无独立语义的重复状态转换或可证实的运行代价与行为异常为依据，客观揭示现存结构与实现问题；不在完成外部调研与顶层推演前预设应有功能清单或后续优化方案。
> 3. **证据扎实，核心无盲区。** 关键判断均须有明确版本的生产源码依据，沿宿主/执行器装配到请求载荷拼装、循环执行及落盘结算的真实调用链端到端核实，不凭接口名称、孤立类型或注释文档推定可用。凡静态读码难以单独判明的动态时序、并发竞态、缓存前缀变化或中断恢复表现，须在隔离环境下对真实运行链补充实测（不触碰用户日常数据与真实外部凭据）；认定某项机制缺位、受限或存在缺陷时，须写明已核查范围与直接依据，核心判断不留“待核实”或“待实测”空白。
> 4. **结构清晰，精炼自足。** 开篇直给整体定性与全局现状总览，正文围绕运行核心的职责结构、执行生命周期与跨路径异同组织，不按源码目录或文件顺序堆砌流水账，不整段照贴冗长代码或提示词原文，也不展开无关上层业务或底层存储的内部细节。同一事实只在一处写清，表述直达核心、准确凝练、独立自足，读者无须回翻源码即可仅凭正文零歧义掌握知行运行核心的真实全貌与现存问题。
>
> 以上四项须同时满足，共同构成现状梳理的优秀通过标准；基于扎实证据如实揭示现有核心的缺位事实、受限边界或结构与实现问题，同样符合本标准。

### 2.2 现状正文

**提示词（首次）**

```text
请先厘清本任务的核心目标、真实问题与边界，基于事实完成系统现状梳理。全程以结果为导向：成稿后须经独立冷审对照已确定的审查标准严格审查，严守诚实底线、杜绝“为了达标而达标”；凡未通过就继续补充核查、优化修正并重新审查，直至真正符合标准后再落入文档交付。只有真正有价值的真实问题才触发修改与重审；一旦主体内容满足核心标准且符合面向读者的表达规范即直接通过交付，严禁为不影响整体质量的细枝末节反复打回、陷入无休止的审查怪圈。
```

**提示词（审查）**

```text
请结合本任务的核心目标、真实问题与边界，基于已确定的审查标准，对最新版的系统梳理现状正文进行独立审查，严守诚实底线、杜绝“为了达标而达标”，判断是否过关、是否还有问题。只有真正有价值的真实问题才触发修改与重审；一旦主体内容满足核心标准且符合面向读者的表达规范即直接通过交付，严禁为不影响整体质量的细枝末节反复打回、陷入无休止的审查怪圈。
```

#### 现状总览

知行现行智能体运行核心采用**“精简底层循环 + 巨型运行时装配层 + 外置耐久账本与协议适配”**的混合形态：系统内存在**一套通用的原生模型—工具循环**（`runAgentLoop` / `drainAgentLoop`）及**一套专用的纯文本 JSON 决策循环**（`runToolLoop`），前者被主运行体（`createAgentRuntime`，单文件 2,562 行）、子智能体（`runSubAgentLoop`）与推进审查（`DefaultAdvancementRuntime`）三类路径分叉消费。理解一次真实运行须同时区分三份独立状态：**模型当次看到的发送视图、执行器内存中推进的在途轨迹、会话或作业所有者最终落盘提交的权威事实**。典型耐久对话轮次的主线为：`session.send` 经会话所有者准入（或排队）后签发指派并新建运行体 → 循环向受控计量 provider 发起流式请求，按调用 ID 拼接增量参数产出 `assistant` 消息与 `tool_use` → 经租约复验与安全确认执行工具（普通异常或拒绝亦按同一调用 ID 封装为 `isError: true` 的 `tool_result` 回填模型，进入下一步推理）→ 模型不再发起工具调用且 `inputPort` 无可并入补充消息时返回终态 → 运行体构造候选结果束，仅当终态为 `completed` 且经所有者原子接受落盘后，本轮历史与注意力窗口方才正式推进。随着耐久执行架构演进，生产中的对话与作业已转为**按单次指派（assignment）创建并在结束时销毁 `AgentRuntime`**，使得装配层内部原本面向常驻会话设计的跨轮内存状态（如追加式上下文前缀状态、估算校准系数等）与现行生产生命周期形成明显错位。

以下结论基于 `develop@42622954`（完整提交 `4262295435b7e40f6fe83ee2bbce07fd1e43ffed`）生产源码端到端核查，并结合本地合成模型与隔离 `ZHIXING_HOME` 的动态实测（不触碰用户日常数据、外部网络与真实凭据）交叉复核确认。

##### 1. 全系统执行路径与循环归属

| 触发与执行路径 | 实际循环与装配入口 | 运行体生命周期与关键差异 |
| :--- | :--- | :--- |
| **第一方交互对话（锚点本机 CLI / RPC / 程序）** | `runAgentLoop` 经 `RuntimeHost` → `createAgentRuntime` | 宿主签发冻结能力画像、模型选择与租约；**每次耐久指派经 `assignmentRuntimeFactory` 新建运行体并在结束后立即销毁**（`ManagedSession.runtime` 仅作空闲投影、查询、`/compact`、维护性 `callText` 与确认 Hub 兜底，不执行耐久主轮次）。默认 `main` 角色；显式会话选模写入派发清单。 |
| **远端执行器对话** | `runAgentLoop` 经独立执行器 `ExecutorRuntimeSubstrate` → `createAgentRuntime` | 远端 `ConversationAssignmentWorker` 校验清单并在目标设备按指派新建、执行并销毁运行体，流帧经数据面回传、结果束回送所有者提交。**与锚点 `RuntimeHost` 存在 5 类装配项漂移**：缺失 `turnContextProviders`（含 `SchedulerProvider` 与 `TaskListProvider` 两项注入）、`AdvancementAcceptanceLifecycle`、`segmentDeps`（致纯远端对话不构造 `SegmentManager`）、`decorateRunBus` 与 `onSecurityBlocked`。 |
| **工作场景对话（Workscene）** | 同本机/远端对话链路，改用 `powerProfile` 与场景工作区投影 | 默认 `power` 角色，叠加场景指令与工作区约定；场景变更工具经 `assignmentMutations` 暂存，随本轮提交原子生效。 |
| **外部通道对话（如飞书）** | 经 `InboundRouter` 汇入 `ConversationManager` 与同一耐久对话协议 | 额外绑定通道来源与回复目标，最终业务回复经投递面 Outbox 发出；流式文本到达、接入面断连与对端实际送达分属三个独立事实。 |
| **后台定时作业（`agent-turn` Job）** | `runAgentLoop` 经 `RuntimeHost.createJobRuntime` 或 `ExecutorRuntimeSubstrate.createJobRuntime` → `JobAssignmentWorker` | 调度所有者区分 `system` 内置处理器与 `agent-turn`；后者按作业清单每作业新建并销毁运行体，不写用户会话历史，禁用显式持久批准并收窄部分技能写工具，轮末封包 `JobRunOutcome` 回交调度权威。 |
| **子智能体（`Task`）** | `drainAgentLoop` 经 `runChildAgent` → `runSubAgentLoop` | **绕过 `createAgentRuntime`** 直调核心循环：单层只读工具子集、无 `Task`、无 `withRetry`、无 `SegmentManager`、无 `<turn-context>`，纯内存运行，仅将文本结论与 `<usage>` 摘要回填父工具结果。 |
| **多视角 DAG 编排（`perspectives`）** | `createAgentRuntime.runOrchestrationV1` → `OrchestrationRunnerV1` → `runChildAgent` | 由图运行器按拓扑依赖、并发上限、节点与整图时限驱动多个子智能体节点（外层 `runDurablePerspective` 包装为单次耐久轮次），节点本身同样复用无 `withRetry` 的子循环。 |
| **专用文本 JSON 工具循环** | `runToolLoop`（**独立第二套循环引擎**） | 仅服务工作场景创建辅助与 MCP 搜索发现：不走模型原生 function calling，每轮靠提示词约束模型输出 `{"call":{...}}` / `{"final":{...}}` 纯文本 JSON 并自行解析，历史为扁平字符串数组且单条截断 4,000 字符，无流式、无重试、无安全管线。 |
| **推进独立审查（`advancement`）** | `drainAgentLoop` 经 `DefaultAdvancementRuntime.review()` | **绕过 `createAgentRuntime`** 直调核心循环：受控计量 provider、无 `withRetry`，默认 `maxJudgeTurns = 1`，仅挂载 `advancement_submit_review` 判决工具与独立摘要窗口，无普通会话工具权限；[runtime.ts](../../packages/orchestrator/src/advancement/runtime.ts#L328) 通过条件展开传入的 `maxTokens` 未在 `AgentLoopParams` 中声明，亦未被循环消费。 |

- **窄用途受控模型调用（不属通用运行核心）**：`callText` / `callTextWithUsage`（消费 `roles.main` / `roles.light` 流式拼文本，`tools: []`：经 `governControlTextCall` 纳入控制配额治理的路径为会话自动命名与 `llm.complete`〔供 MCP 发现/配置提取与工作场景创建辅助消费〕，多视角分配则在 `runDurablePerspective` 内经当前耐久指派的 `modelCallMetering` 调用）、`createControlCompletionPort`（[control-completion-port.ts](../../packages/orchestrator/src/runtime/control-completion-port.ts#L44-L107)，直包 `meteredProviderCall` 承接推进草拟、修订与分类）、`SegmentManager` 摘要调用（固定走 `roles.light` 与独立 `withRetry`）、`AISecuritySteward`（高危工具独立安全初审，直调 `roles.main.chat`）、`reviewAdmission`（外部技能入库单发安全研判）、`web_fetch` 蒸馏模式（[web-fetch.ts](../../packages/tools-builtin/src/web-fetch.ts#L220-L230)，工具内直调 `context.llm.light.chat`）以及 `governControlProvider`（现行生产仅服务凭据轮换探测，[command.ts](../../packages/cli/src/serve/command.ts#L1716)）。上述调用均不驱动开放工具循环。
- **未接线代码、重型借壳与开发工具划界（不混作现行能力）**：
  - `runEphemeralTurn`（[ephemeral-executor.ts](../../packages/cli/src/serve/ephemeral-executor.ts#L147)）在生产源码中**零调用方**，后台定时作业已迁移至执行器作业通道；锚点启动时虽仍 eager 构造 `ephemeralRuntime`（[command.ts](../../packages/cli/src/serve/command.ts#L1653-L1655)，残留“定时任务专用”旧注释），现行唯一用途是承载 `llm.complete` 的 `callText` 调用（[command.ts](../../packages/cli/src/serve/command.ts#L3840-L3868)），却仍经 `workscene-runtime-projection.ts` 挂载全套内置与 `Task` 工具、MCP 工具、调度/日志/自检工具及安全管线（仅省略工作场景、推进、扩展、通信及 `mcp_connect` 等会话产品工具）。
  - `"sub-agent-delegation"` 段与 [SUB_AGENT_DELEGATION_TEXT](../../packages/orchestrator/src/runtime/system-prompt.ts#L346) 未被 `MAIN_AGENT_SEGMENTS` 或 `SUB_AGENT_SEGMENTS`（[system-prompt.ts](../../packages/orchestrator/src/runtime/system-prompt.ts#L78-L100)）收录，生产零生效；`CACHE_BOUNDARY` 哨兵仍对外导出但已不再插入。
  - `playground/chat.ts` 与评测协议桩属于仓库开发测试工具，不构成产品入口。

##### 2. 运行核心与上下游模块的真实边界

| 相邻子系统 | 职责分界与真实依赖方向 | 状态读写边界 |
| :--- | :--- | :--- |
| **会话与状态账本**（`owner-kernel`、`executor`、`cli/serve/conversation-protocol`） | 持有会话权威状态、`AttentionWindow`、排队准入、指派派发、流帧落盘、终态提交与恢复裁决。`owner-kernel` 依赖抽象 `SessionRuntime`（经 `runtime-host/session-adapter` 桥接 `AgentRuntime`），不反向导入 `orchestrator`；但在 `@zhixing-ai/core` 同包内部，[loop/types.ts](../../packages/core/src/loop/types.ts#L36-L88) 直接耦合 `transcript`（`RunRecordInput`）与 `context/window`（`WindowCompact`）类型，并自定义 `RunInputPort` 端口契约。 | 运行核心**不直接写盘**会话历史或窗口：`createAgentRuntime` 对各类终态均构造候选 `RunRecordInput`、`WindowCompact` 与 `newMessages`，但仅当终态为 `completed` 且经所有者原子接受提交后才落盘写入 transcript 并推进窗口。 |
| **安全与人工确认**（`core/security`、`core/confirmation`、`orchestrator/security`、`cli/serve`） | 规则存储与耐久交互镜像归宿主/执行器账本；规则评估、AI 管家与确认挂起编织在 `orchestrator` 的 `createSecureExecuteTool`，经 `KernelSecurityExecutionFactory`、确认观察者与 `authorizeToolExecution` 端口接入。 | 工具执行前先经账本 `authorizeToolExecution` 复核租约与冻结规则，再过 `SecurityPipeline`；持久化批准与副作用起止经回调记入 `AssignmentLedger`。 |
| **业务领域控制**（`workscene`、`advancement`、`perspectives`、`scheduler`） | 产品人格、场景工具、验收条件与调度状态主要由 `cli/serve` 装配为 `AgentRoleProfile`、`extraTools`、`AgentRuntimeLifecycle` 与 `TurnContextProvider` 注入；但轮末控制意图累加器（`postTurnControl`）、排他初始控制门禁（`exclusiveInitialControl`）、`DefaultAdvancementRuntime`、`OrchestrationRunnerV1` 与 `RunRecordAdvancementMetadata` 仍直接内嵌于 `core/loop` 与 `orchestrator`。 | 业务写变更经 `assignmentMutations` 暂存于台账、轮末原子提交；`postTurnControl` 由核心收集后回交产品层处理。 |
| **模型供给**（`providers`、`cli/runtime/model-runtime-port`） | 配置解析、凭据、四协议适配、模型目录与发现归 `providers` 与宿主 `kernel-runtime-bindings`，产出冻结的 `KernelModelProviderBinding` 注入核心；核心不接触密钥与 HTTP 细节。 | 运行体持有当次构造冻结的模型能力快照，运行期以 `acquireRunLease` 保活连接池；配置或会话选模更新通过 `ConversationManager.invalidateRuntimeProjections` 在轮间重建投影生效。 |
| **工具与扩展**（`tools-builtin`、`mcp`、`core/skills`） | 内置工具经 `KernelToolImplementationPort` 构造；MCP 工具快照与产品工具经 `extraTools` 注入；技能索引经 `KernelWindowPromptProjectionPort` 注入系统提示词。 | 工具池在实例构造时一次性冻结，运行中不可增删；配置或 MCP 目录变更仅在后续新实例生效。 |
| **多机派发**（`mesh`、`conversation-executor-dispatch`、`conversation-assignment-worker`、`job-assignment-worker`） | 锚点冻结环境、能力画像、窗口消息与资源租约签发 `DispatchEnvelope`，本机与远端执行器各在本地装配隔离运行体执行并回传流帧与 `SealedBundle`，无跨机搬运调用栈。 | 运行核心不感知物理拓扑；但锚点与纯执行器两处独立装配导致执行能力面漂移。 |

依据：[宿主组合根](../../packages/cli/src/serve/command.ts#L1061-L1278)、[会话装配](../../packages/cli/src/serve/access-surfaces.ts#L646-L660)、[本机派发](../../packages/cli/src/serve/conversation-executor-dispatch.ts#L941-L1060)、[纯执行器装配](../../packages/cli/src/serve/executor-role-runtime.ts#L1462-L1521)、[通用循环](../../packages/core/src/loop/agent-loop.ts#L95)、[轻量 JSON 循环](../../packages/core/src/tool-loop/run.ts#L21)、[主装配体](../../packages/orchestrator/src/runtime/create-agent-runtime.ts#L614)、[推进审查](../../packages/orchestrator/src/advancement/runtime.ts#L323)。

---

#### 1. 运行体装配、生命周期与事件投影契约

- **严格冻结边界与输入信封**：`AgentRuntime.run` 入口以 `captureKernelRunEnvelope`（[kernel-run-envelope.ts](../../packages/orchestrator/src/runtime/kernel-run-envelope.ts#L96-L148)）按值深拷贝并冻结 `messages`、`turnContext`、`advancement`、`watchdog` 等可序列化纯数据容器，同时原样保留 `abortSignal`、`inputPort`、计量/授权/变更端口与观察回调的活动引用（信封分 `modelInput`、`identity`、`control`、`correctness`、`observation` 五段）；5 处构造边界（模型、环境、安全、工具实现、窗口提示词）均做 `Object.isFrozen` 运行时断言，其中模型、环境与窗口提示词三处另做闭合键集校验，安全与工具实现两处则校验必需成员与请求工具名序列，而 [kernel-window-prompt.ts](../../packages/orchestrator/src/runtime/kernel-window-prompt.ts#L72) 虽以通用 `DataDrivenSegment` 命名，但运行时校验硬编码只允许 `segment === "skill-index"`。
- **每指派短命运行体 vs 跨轮内存状态**：在生产耐久路径下，锚点本机对话（[conversation-executor-dispatch.ts](../../packages/cli/src/serve/conversation-executor-dispatch.ts#L952-L1058)）、远端执行器对话（[conversation-assignment-worker.ts](../../packages/cli/src/serve/conversation-assignment-worker.ts#L346-L539)）与定时作业（[agent-job-runtime.ts](../../packages/cli/src/serve/agent-job-runtime.ts#L150-L245)）均对每次指派构造全新 `AgentRuntime` 并在结束后立即 `dispose`。因此挂在 `createAgentRuntime` 实例闭包内的 `AppendOnlyTurnContextState`、`TokenEstimator.calibrationFactor` 与开窗读取的 `zhixing-guidance` 文件缓存在生产对话中**均无法跨轮延续**，每轮均重新装配全套工具、安全管线与提示词。
- **事件流投影、反压与重复形态转换**：底层 `runAgentLoop` 产出 `AgentYield`（8 种事件）与 `AgentResult`（4 种终态）；`createAgentRuntime` 经 [kernel-run-event.ts](../../packages/orchestrator/src/runtime/kernel-run-event.ts#L236-L290) 与 [kernel-terminal.ts](../../packages/orchestrator/src/runtime/kernel-terminal.ts#L339-L381) 逐项校验、`structuredClone` 并递归 `deepFreeze` 为 `KernelRunEvent` 与 `KernelTerminal`（二者字段语义与 `AgentYield`/`AgentResult` 一一对应，仅将 `AgentError` 实例拍平为纯对象）。外层 [session-adapter.ts](../../packages/runtime-host/src/session-adapter.ts#L211-L300) 将回调流重新转为 `AsyncGenerator<AgentYield, RunResult>`，承担相邻 `text_delta`/`thinking_delta` 合并与消费者反压（非增量事件或积压达 **4,096 字符 / 16 事件** 时阻塞生产者等确认，常量定义于 `L53-54`）；但 `session-adapter.ts`（`L66-191`）、`agent-job-runtime.ts` 与未接线的 `ephemeral-executor.ts` 三处几乎逐字复制同一段 `KernelRunEvent → AgentYield` 校验与 `structuredClone` 还原逻辑，修改任一事件或终态字段须同步核对多处。

---

#### 2. 请求视图拼装、工具契约与四协议投影

- **系统指令结构与可比基线开销**：[system-prompt.ts](../../packages/orchestrator/src/runtime/system-prompt.ts#L78-L100) 定义了主助手 8 个可选渲染段（`identity`、`principles`、`meta-protocol`、`tool-usage`、`tool-guidance`、`skill-index`、`style`、`safety`）与子助手 6 个段（去掉 `tool-guidance` 与 `style`），二者均在尾部拼接环境段；`profile.constraints` 渲染在 `identity` 段内，`skill-index` 仅在挂载对应读技能工具时输出。隔离实测在**正式知行主画像（`zhixingProfile({ hasWorkspace: true })`）+ 12 项真实内置与 `Task` 工具 + 无额外工具/MCP/约定 + 空技能索引**的基线装配下，首个 `ChatRequest` 的系统指令为 **4,395 UTF-8 字节**、12 项工具描述及 JSON Schema 为 **11,583 UTF-8 字节**，且在多步内逐字不变。
- **动态上下文分层与提示词缓存前缀实况**：原始对话历史不混入临时标签，送模前按两阶段叠加三类非落盘上下文：先在进入循环前一次性收齐 `requiredUserContext` 与生命周期 `onBeforeRun` 贡献（如锚点推进验收条件），经 `prependContextBlock`（[create-agent-runtime.ts](../../packages/orchestrator/src/runtime/create-agent-runtime.ts#L1788-L1826)）注入本轮起始用户消息（供首步切段评估可见，`runRecord` 仍保留原始用户输入）；再在每次模型调用前经 `prepareSendView`（[agent-loop.ts](../../packages/core/src/loop/agent-loop.ts#L131-L180)）叠加：① 开窗由 [zhixing-guidance-lifecycle.ts](../../packages/cli/src/serve/zhixing-guidance-lifecycle.ts#L26-L55) 加载至 `authoritativeMessagePrefix`、经 `getMessagePrefix()` 置顶的 `<system-meta kind="guidance">` 全局/工作区约定消息对（临时运行不加载，不写入 `state.messages` 与 `runRecord`）；② `TurnContextInjector` 实时汇总的 `<turn-context>`（默认含秒级 `TimeProvider`，锚点另含 `SchedulerProvider` 与 `TaskListProvider`）。
  - **内联投影模式（`anthropic-messages`、`openai-compatible`、`google-interactions`）**：`TurnContextInjector.inject`（[turn-context.ts](../../packages/core/src/context/turn-context.ts#L241-L291)）在每步复制并改写**当前最后一条 `user` 消息**（向其首部插入文本块，即便该消息原本仅含 `tool_result`），不污染原始历史。隔离实测证实：从 Step 1 到 Step 2，消息数由 `1 → 3`，Step 1 含 `<turn-context>` 的首条 `user` 消息在 Step 2 退回纯原文而 `<turn-context>` 移至末尾 `tool_result` 消息，导致 **单轮工具步间从该轮首条用户消息起的后续消息前缀失配**（`commonLeadingMessages: 0`；静态 `system`、`tools` 与前置已落定轮次本身不受本轮步内移动破坏，时间字段跨秒时同样触发文本变化）。
  - **追加投影模式（`openai-responses`，`appendOnlyTurnContext: true`）**：[prefix-projection.ts](../../packages/core/src/loop/prefix-projection.ts#L1-L192) 的 `AppendOnlyTurnContextState` 将每步 `<turn-context>` 追加为独立末尾 `user` 消息。隔离实测证实**单实例多步与同实例跨轮**均完整保留前序消息前缀（`2 → 5`，`commonLeadingMessages: 2`）；但在生产耐久路径**每指派新建销毁 `AgentRuntime`** 下，跨轮重建清空该内存状态，实测 Turn 2 发送序列丢失 Turn 1 的 `<turn-context>` 消息槽位（`2 → 4`，仅首条消息一致），**跨轮前导前缀保真在生产耐久模式中失效**。
- **工具契约能力边界**：工具清单在构造时冻结且循环入口一次性生成 `toolSpecs`，运行时权限撤回会阻断执行但不会从当轮已发送的 `toolSpecs` 移除该工具；`ToolResult.content` 与 `ToolResultBlock.content` 严格为 `string`（工具无法返回图片等多模态块），`ToolDefinition.call` 为一次性 `Promise`（不支持执行期流式输出）；`llm-call.ts:454` 的 `parseToolCallArgs` 在参数 JSON 无法解析或非对象时**静默回退为空对象 `{}`**，且 `tool-executor.ts` 无运行时 JSON Schema 校验（实测非法参数 `"{bad json!!!"` 对含必填字段的工具直接以 `{}` 调入并正常完成本轮）。
- **四协议语义透传与资源预占**：四个适配器（[providers/adapters](../../packages/providers/src/adapters)）中，3 个 SDK 适配器（`anthropic-messages`、`openai-compatible`、`openai-responses`）显式关闭 SDK 内置重试（`maxRetries: 0`），`google-interactions`（[google-interactions.ts](../../packages/providers/src/adapters/google-interactions.ts#L101-L116)）不依赖外部重型 SDK 而直调受控单跳 `boundFetch`；四者统一复用 `deliveryFetch`（记录未送达标记以便计量归零）及 `markResponseStreamInterrupted` 流中断标记：
  - **流终止与推理思考**：`openai-responses` 与 `google-interactions` 拒绝将裸 EOF/`[DONE]` 视为成功，缺终止事件或有未闭合项即报错中断；四协议统一经 `isSameTrustedThinkingSource` 校验连接 ID + 规范化源址 + 协议后才回放同源思考载荷（Anthropic 透传 `thinking + signature` 与 `redacted_thinking`，OpenAI-Compatible 按方言白名单透传 `reasoning_content`，OpenAI Responses 在 `store: false` 下透传同源且前缀未失效的 `reasoning.encrypted_content` 与 `phase`，并按型号分支将 GPT-6.2+ 的 `systemPrompt` 投影为 `input` 首位 `developer` 消息而较早型号沿用顶层 `instructions`，Google Interactions 透传同源 `thought` 步骤与 `thought_signature`）；跨源/跨协议或前缀失效时诚实省略而不转普通文本。Anthropic 另在 `system` 块与最后一条 `user` 消息末块放置 `cache_control: { type: "ephemeral" }`。
  - **多模态与发送前校验**：[agent-loop.ts](../../packages/core/src/loop/agent-loop.ts#L397-L417) 与 [user-input.ts](../../packages/core/src/types/user-input.ts#L141-L153) 在送模前校验 `inputCapabilities.images` 与未完工具往返思考兼容性——若目标模型不支持图片输入，**直接于发送前返回不可恢复的 `invalid_request` 错误并保留原输入材料**（非静默剥图）；Anthropic 适配器另将不支持的 URL 图片降级为 `[Image: <url>]` 文本占位。
  - **用量归一与字节预算预占**：`TokenUsage` 以 `getTotalInputTokens(usage)` 为全量输入规范口径（Anthropic 显式写入 `input_tokens + cache_read + cache_creation`）。调用前经 `meteredProviderCall`（[create-agent-runtime.ts](../../packages/orchestrator/src/runtime/create-agent-runtime.ts#L2328-L2503)）向 `ResourceGovernor` 预占预算时，由 `serializeMeteredRequest` 序列化 `model`、`systemPrompt`、`messages`、`tools`、`maxTokens`、`temperature`、`stopSequences`、`thinking` 八个指定字段，以其 UTF-8 字节数加 `effectiveMaxTokens` 作为 `tokenUpperBound` 上界并据此裁切 `maxTokens`（隔离实测 2,000 个汉字在 `maxTokens = 4,096` 下输入字节估算 **6,118**、总预占 **10,214**）；仅当证实请求未发出时按 `0` 收束预占，已发出但未获权威 `message_end` 终帧时**保留该次预占待运行终结保守收敛**（不代表供应商实际按上界计费）。

---

#### 3. 单步执行、工具调度、安全确认、重试与中断

- **循环步进、重试与熔断**：主循环默认最多 **100 步**（`agent-loop.ts:109`），每步检查中断、步数与兼容性后发起带流空闲看门狗（默认 60s）与 `wrapStreamWithAbortRace` 保护的模型调用。仅 `createAgentRuntime` 主循环与 `SegmentManager` 摘要装配了 `withRetry`（默认 `maxRetries = 3`、指数退避 + 全抖动、遵循 `Retry-After`，已产出内容或流中断错误不自动整次重发），其内置 `CircuitBreaker`（`maxFailures = maxRetries + 1`）**在每次 `AgentRuntime.run()` 内新建**，不跨 run 共享；`runSubAgentLoop`、`DefaultAdvancementRuntime`、`AISecuritySteward` 与 `callText` 均无 `withRetry`。源码与隔离实测均证实：[with-retry.ts](../../packages/core/src/resilience/with-retry.ts#L127) 退避睡眠等待 `config.abortSignal` 而非 `request.abortSignal`（且 `create-agent-runtime.ts:1527` 未传入 `config.abortSignal`），睡眠结束进入下次调用前亦未重检 `request.abortSignal`，导致退避期间取消请求后仍等待退避完成并**多进入一次底层 `callLLM` 回调（收到已取消的 `signal`）**。
- **工具调度、错误回填、约束截断与结果双表述**：
  - [tool-executor.ts](../../packages/core/src/loop/tool-executor.ts#L130-L186) 先执行排他初始控制门禁（`gateExclusiveControl`），未命中时再走单轮调用次数上限（`maxCallsPerTurn`）；仅当同批可运行工具数 `>= 2` 且**全部声明 `isParallelSafe === true`**（[L425-L431](../../packages/core/src/loop/tool-executor.ts#L425-L431)，内置只读工具与 `Task` 均为 `true`）时才 `Promise.allSettled` 真并发，混入任一非安全工具即整批串行；并发分支先同步发射全部 `tool_start`，待**整批全部 settled** 后再按模型原调用顺序依次发射 `tool_end` 与回填结果，单个慢工具会延迟同批已完成工具的可见性。工具执行发生非取消异常时（[tool-executor.ts](../../packages/core/src/loop/tool-executor.ts#L356-L395)），用户面向错误原样保留、工具内部故障附加 `Tool execution failed: ` 前缀，均按原 `toolUseId` 封装为 `isError: true` 的 `tool_result` 回填模型进入下一步。
  - 工具结果大小与超时由两套独立机制分担：循环层 `applyMaxResultChars`（[tool-executor.ts](../../packages/core/src/loop/tool-executor.ts#L704-L719)）仅在工具显式声明 `maxResultChars` 且 `!result.isError` 时截断成功文本（未声明上限或错误结果均不经此层截断）；安全层 `ExecutionGuardMiddleware`（[execution-guard.ts](../../packages/core/src/security/execution-guard.ts#L51-L76)）则按工具画像施加热超时、最大输出字节与滑动窗口频控（默认 `60s / 2MB`，`bash/shell` `120s / 10MB`，`read` `10s / 5MB`，`write/edit` `5s / 1MB`，`grep` `30s / 5MB`），无约束时 [secure-executor.ts](../../packages/orchestrator/src/security/secure-executor.ts#L611-L618) 直接调用原实现。
  - 当工具返回 `committedToUser: true` 时，`tool-executor.ts:319` 在送给模型的 `tool_result` 尾部拼接“勿复述”提示词，而外层 [track-messages.ts](../../packages/orchestrator/src/runtime/track-messages.ts#L22) 从 `tool_end` yield 重建历史时保留原始 `toolResult.content`，形成当轮送模视图与重建历史的可定位双表述。
- **安全管线、AI 管家与确认挂起恢复**：`createSecureExecuteTool` 先经 `authorizeToolExecution` 复验指派租约与冻结规则，再过 `SecurityPipeline` 评估；需复核时可咨询 `AISecuritySteward`（显式本人确认项不可代答），仍需用户决断则经 `ConfirmationBroker.requestConfirmation`（[broker.ts](../../packages/core/src/confirmation/broker.ts#L170)）挂起工具协程、将交互请求耐久写入 `AssignmentLedger` 并推送第一方表面或通道确认桥，待决议后原位恢复执行。核实三处现存缺口：① `AISecuritySteward` 直调 `roles.main.chat` 无 `abortSignal`、无看门狗、无重试、不传 `roleThinking`，且 [secure-executor.ts](../../packages/orchestrator/src/security/secure-executor.ts#L406-L412) 从未填充 `operation.hosts`；② 确认决议分支 `edit-then-allow`（`L551-556`）直接抛出未实现异常；③ 远端/本地耐久交互记账支持对账与终结，不意味着进程重启后能恢复旧内存等待栈。
- **运行期补充输入与中断收尾**：
  - 核心循环在工具批结束（`closing: false`）与纯文本准备收尾（`closing: true`）边界轮询 `RunInputPort.receive` 并入新消息并刷新工具决策意图（本地经 `ConversationRunJournal` 事务，跨机经 `conversation.communication` Mesh 服务）。但生产准入规则（[admission-input.ts](../../packages/owner-kernel/src/conversation-journal/operations/admission-input.ts#L371-L398)）要求同时满足：**当前存在状态为 `running` 且非程序来源的活跃运行、其输入接纳窗口仍打开（`openInputAssignment` 存在）、新输入来自另一对话（`source.kind === "conversation"`）、调用类型为 `agent`、且无附件与显式环境变更**，才追加进当前 run；普通用户在终端或通道发出的追问不会打断模型流，而是作为独立新 run 进入 `queued` 排队（默认上限 5 条普通待处理任务）。
  - 取消或空闲超时经 `InterruptController` 树与 `wrapStreamWithAbortRace` 脱离流等待；流式中断由 `assemblePartialMessage` 丢弃残缺 `tool_use` 并追加 `[interrupted]`（provider 报错走 `assembleSafeMessage` 不加标记），工具中断为已启动/未启动调用合成唯一成对占位 `tool_result` 且不重复发射 `tool_end`（实测 2 串行工具中断 `exitDelayMs = 1ms`、2 个占位配对完整）。[tools.ts](../../packages/core/src/types/tools.ts#L435-L455) 虽定义了 `ToolInterruptBehavior = "cancel" | "grace" | "background"` 自描述字段，但 `tool-executor` 不读取该字段（`"background"` 尚无消费方），实际中止效果完全取决于各工具对 `abortSignal` 的实现，占位结果本身亦不构成未产生外部副作用的证明。

---

#### 4. 注意力窗口治理、子智能体与多步编排

- **跨轮窗口裁剪与运行中切段压缩**：
  - 每轮 `completed` 提交后，[AttentionWindow.acceptRun](../../packages/core/src/context/window/attention-window.ts#L107-L116) 仅将 **`[runMessages[0], lastAssistantWithoutToolUse]`** 作为一问一答配对纳入窗口。隔离实测证实：含工具调用及运行中经 `inputPort` 并入补充消息的 5 条完整轨迹虽进入 `runRecord` 落盘，但下一轮窗口被裁剪为 2 条（`["user", "assistant"]`），**不仅剥离全部中间工具轮，也丢弃了运行期并入的跨对话补充输入**。
  - 首步与步末由 `SegmentManager`（[turn-end.ts](../../packages/core/src/loop/turn-end.ts#L205-L315)、[segment-manager.ts](../../packages/core/src/context/segment/segment-manager.ts#L177-L320)）按实际发送视图估算上下文并结合真实用量校准：低于 `optimalMaxTokens` 继续，处于 `optimal` 与 `risk` 之间且存在进行中 `task_list` 任务时可暂缓，达到 `riskMaxTokens` 强制尝试切段。切段由 `planSegmentCoverage` 钉住本轮输入、不拆开 `assistant + tool_result` 步骤并保留末尾 `bufferTurns = 2` 个单元，调用 `roles.light` 按提示词指令（[prompts.ts](../../packages/core/src/context/segment/prompts.ts#L16-L30)，要求 `<facts>/<state>/<active>` 三段 XML 并附“总长度不超过 500 字”软提示；[parser.ts](../../packages/core/src/context/segment/parser.ts#L17-L23) 分别提取三标签、缺项取空且不做字数硬截断，三项全空时才由段管理器 [L274-L277](../../packages/core/src/context/segment/segment-manager.ts#L274-L277) 判不可用）压缩并产出 `WindowCompact`；若摘要失败且在 `optimal` 档则维持原窗，在 `risk` 档则退化为**应急地板机械保尾**并留截断说明（不提供结构化摘要）。会话冷启动按对话 ID 分流（[access-surfaces.ts](../../packages/cli/src/serve/access-surfaces.ts#L894-L924)）：设备本地会话（含独立执行器本地所有者 [local-conversation-owner.ts](../../packages/cli/src/serve/local-conversation-owner.ts#L970-L977)）经 `recoveryPage({ mode: "context" })` → [ConversationBodyReader.context()](../../packages/owner-kernel/src/conversation-body-reader.ts#L59-L100) 从最新已提交记录反向摘取有界 `text` 块（上限 100 条消息、每条 200 字符、总计 1,200 字符，索引准备中则等待）后经 `buildStartupBootstrapPair` 包装，**不读取派生摘要快照**；常规会话才走 [conversationRuntimeStorage.loadHistory](../../packages/cli/src/serve/conversation-storage-infrastructure.ts#L116-L155)，以已发布 transcript、只读派生摘要快照与 `optimalMaxTokens` 预算经 `buildStartupBootstrap` 组装启动上下文（兼容旧 transcript 另按视图计算轮数回退）。因生产每指派重建运行体，`TokenEstimator.calibrationFactor` 每轮均从 `1.0` 冷启动。
- **子智能体（`Task`）与多步 DAG 编排（`OrchestrationRunnerV1`）**：
  - `Task`（[task.ts](../../packages/orchestrator/src/tools/task.ts#L574-L645)）调用 `runChildAgent` → `runSubAgentLoop`：与父工具集按固定只读白名单（`read`、`glob`、`grep`、`web_fetch`、`log_search`、`log_read`、`runtime_inspect`、`skill_read`）取交集，不含 `Task`（禁止递归）；`logOnly: true` 时进一步限缩至当前会话只读日志工具。普通 `Task` **不传入完整父窗口**（只传受托任务与描述）；有耐久父资源租约时先派生 `ChildResourceLease`（[factory.ts](../../packages/orchestrator/src/subagent/factory.ts#L381-L392)）做硬预算隔离，本地默认软限额为 **20 步、50,000 token（[loop-runner.ts](../../packages/orchestrator/src/subagent/loop-runner.ts#L259) 按 `usage.inputTokens + usage.outputTokens` 累加：OpenAI 兼容族 `prompt_tokens` 已含缓存命中，而 Anthropic `input_tokens` 不含缓存读写分量，见 [llm.ts](../../packages/core/src/types/llm.ts#L42-L65)）、60 秒流空闲、600 秒墙钟**，确认策略固定 `"inherit-or-deny"`（[budget.ts](../../packages/orchestrator/src/subagent/budget.ts#L88-L101)）。
  - **三项实证子路径缺陷**：① [loop-runner.ts](../../packages/orchestrator/src/subagent/loop-runner.ts#L269) 的注意力溢出守卫检查 `payload.usage.inputTokens > opts.riskMaxTokens` 而未调用 `getTotalInputTokens(payload.usage)`，端到端隔离实测（`riskMaxTokens = 100,000`，Anthropic 形态响应 `inputTokens = 200`、`cacheReadTokens = 150,000`、`cacheWriteTokens = 10,000`、`totalInputTokens = 160,200`）证实未触发 `sub_agent_context_overflow`，继续执行第 2 轮并上报 `succeeded`；② [loop-runner.ts](../../packages/orchestrator/src/subagent/loop-runner.ts#L309-L314) 将 `governToolExecution` 反包在 `createSecureExecuteTool` **外层**（主路径在内层），导致子工具在 AI 管家调用或确认等待期持续占住 `workload-orchestration` 本地并发许可；③ `drainAgentLoop`（`L317`）在内存中缓冲全部 `yields` 后再遍历重建消息与工具次数。
  - `OrchestrationRunnerV1`（[runner.ts](../../packages/orchestrator/src/orchestration/runner.ts)）按 `OrchestrationSystemCapsV1` 与定义 `policy`（`maxNodes`、`maxParallel`、`maxRunMs`、`defaultNodeTimeoutMs`、`failureMode: "fail_fast"`）执行依赖图，节点可按配置 `includeContextSnapshot` 携带冻结父背景，复用同一 `runChildAgent` 通道，现行生产消费者为多视角协作（[conversation-perspectives-correctness.ts](../../packages/cli/src/serve/conversation-perspectives-correctness.ts)）。

---

#### 5. 持久化时机与异常重启/断连收敛

- **步间记账 vs 轮末原子提交**：运行中，流式事件帧（`agent-yield`/`agent-event`）实时写入数据面 spool，确认请求/答复、非只读工具副作用起止（`ToolSideEffectObserver`）、暂存变更（`stageMutation`）、每次模型调用的预占/结算与 `inputPort` 消费均实时写入账本；**但循环推进中的 `state.messages` 仅驻留进程内存，不存在步级检查点（step checkpoint）**。核心运行体在结束时对各类终态均构造并返回候选 `RunRecordInput`、`WindowCompact` 与 `newMessages`（[create-agent-runtime.ts](../../packages/orchestrator/src/runtime/create-agent-runtime.ts#L2067-L2085)）；执行端则仅当 `agentResult.reason === "completed"` 时封装 `TranscriptRunRecord` 与 `SealedBundle` 提交所有者原子落盘，此时对话历史、切窗与暂存变更决定（单条变更仍可能在发布期冲突）才正式生效；凡因取消、报错或 `max_turns` 终止的运行，部分输出仅经事件流推给界面，候选记录**永不提交进对话历史与注意力窗口**（[turn-execution.ts](../../packages/cli/src/serve/conversation-protocol/turn-execution.ts#L1082-L1176)、[run-turn.ts](../../packages/owner-kernel/src/run-turn.ts#L328)）。
- **崩溃、重启与断连后的真实收敛边界**：
  - **接入面客户端断连**：不自动取消已进入耐久执行的运行，重连后可按状态重建、读取最终结果或重放待确认状态；直接关闭 `session-adapter` 消费者会触发本地取消信号，但不替代所有者对取消与提交竞态的权威裁决。
  - **已准入未调度 / `received` 未启动**：重启或恢复扫描后，已准入未调度的输入可恢复派发；执行器台账停在 `received` 且所有者记为 `dispatched` 的孤立尝试可被 `supersede` 并以新尝试重跑（[recovery-scheduler.ts](../../packages/cli/src/serve/conversation-protocol/recovery-scheduler.ts#L756-L762)）。
  - **`started` 现场遗失（进程崩溃或执行器失联且未封包）**：**不支持从半途 token、已完成工具步或确认等待栈断点续跑**。恢复调度器将遗失现场的 `started` 指派标为 **`uncertain`（`ledger-unknown`）**（`L764-769`），执行端回收丢失执行的资源租约（[receipt-recovery.ts](../../packages/executor/src/ledger/receipt-recovery.ts#L686-L733)），会话暂停该运行并等待用户显式 `resolveUncertain` 裁决（已核实副作用、放弃或确认重试）；失败/中断时若 `hasOpenSideEffects()` 为真亦收敛为 `uncertain`。
  - **已封包（`sealed`）未获确认**：重启或恢复后按身份幂等重传封包直至所有者接受；已提交的 run 可按身份重读终态；后台作业需本地耐久记录与所有者接受均匹配后方才退役。由于未提交轮次永不进入 transcript 与窗口，崩溃不会在后续轮次残留孤儿 `tool_use`，代价是半途已完成步骤全部不可续接。

---

#### 6. 确定性运行支撑、模型能力代偿与现存问题综合判断

##### 1. 确定性支撑与模型能力代偿划界

| 类别 | 现行具体机制 | 与核心结构的耦合实况 |
| :--- | :--- | :--- |
| **确定性运行支撑** | 四协议流式解析与同源思考签名/加密载荷校验；送模前图片能力与工具往返兼容性拦截；工具 `Promise.allSettled` 批调度、`ExecutionGuardMiddleware` 超时/字节/频控约束；`SecurityPipeline` + `authorizeToolExecution` 复验 + 耐久确认与副作用记账；子智能体确定性权限上限（与父工具交集、禁递归、`"inherit-or-deny"`）与 `ChildResourceLease` 父子租约硬隔离；`InterruptController` + `Watchdog` + 占位 `tool_result` 配对；`ResourceGovernor` 硬租约计量、轮末原子封包提交与 `uncertain` 显式未决收敛 | 承担正确性、安全性与耐久性底线；协议转换、存储与账本提交位于外围端口，循环内核承担中断配对与工具执行骨架。 |
| **外层解耦的可调启发式与独立管理循环** | 产品身份与协作指令（`ZHIXING_IDENTITY`、`COOPERATION_INSTRUCTIONS`、`WORKING_MODE_TEXT`）、工具 `systemPromptHints`；子智能体只读白名单条目与 `20 步 / 50k` 默认软阈值；`AISecuritySteward` 与 `reviewAdmission` 的 AI 语义初审；仅服务工作场景创建辅助与 MCP 搜索发现两处管理流程的独立 `runToolLoop` | 经 `AgentRoleProfile`、工具元数据、安全回调注入或局限于两个管理消费点，与通用主循环解耦，可按能力演进独立调整或替换。 |
| **侵入主运行核心的代偿与业务耦合** | ① `SegmentManager` 双阈值、任务列表暂缓策略、三段 XML 摘要协议与应急保尾深嵌 `createAgentRuntime` 与 `runAgentLoop` 参数/状态链（`SegmentLedger`）；② `AttentionWindow.acceptRun` 硬编码跨轮仅保留首尾问答对；③ `tool-executor.ts:319` 将 `committedToUser`“勿复述”提示直接拼入通用工具回填文本；④ 轮末控制意图累加器（`postTurnControl`）、排他初始控制门禁（`exclusiveInitialControl`）、`DefaultAdvancementRuntime` 与 `OrchestrationRunnerV1` 直接内嵌于核心循环或运行时编排包 | **难以独立替换或退场**：与主循环状态、消息索引台账、事件重建链路及运行体装配紧耦合，调整会直接牵动核心契约与多处消费方。 |

##### 2. 核心架构症结综合判断

1. **中心装配膨胀与旁路分叉并存，底层保障无法同构继承**：主运行体将上下文治理、计量协调、重试熔断、安全确认、子任务与多视角编排收拢在单一重型闭包内；子智能体与推进审查均绕过主装配体直调 `drainAgentLoop`，未自动继承重试、缓存用量守卫与统一许可包裹，且推进审查传入的 `maxTokens` 未被循环消费；锚点与纯执行器的双处手工装配也产生 5 类能力差异。
2. **常驻会话设计假设与按指派销毁的生产生命周期失调**：耐久执行转为每指派新建并销毁运行体后，仍驻留于运行体闭包内的追加式前缀状态、token 估算校准系数与开窗约定缓存均退化为单轮瞬态，既破坏了 `openai-responses` 跨轮前缀连续性，也让每轮对话重复承担全套工具、安全与提示词装配开销；锚点为单发 `llm.complete` 常驻维持挂载重型工具与安全管线的 `ephemeralRuntime`，以及零调用的 `runEphemeralTurn` 与失效提示词常量残留，均属同一演进断层。
3. **三态视图分离保障了账本干净，但在衔接边界带来隐性折损与同构复制**：发送视图、内存轨迹与轮末权威提交的分离避免了未完成或错误轨迹污染持久化历史，但代价体现在四处边界——内联 `<turn-context>` 改写破坏非追加协议单轮步间缓存前缀、`AttentionWindow.acceptRun` 跨轮丢弃全部中间工具轮及运行期并入的跨对话补充输入、缺步级检查点使 `started` 崩溃无法续跑、以及 `AgentYield ↔ KernelRunEvent` 在语义同构下仍跨出口与多处适配层重复深拷贝冻结与还原。
4. **边界契约执行强度不对称**：运行体入口对信封容器与端口键集施加了严格的运行时冻结校验，但模型输出、取消传播与辅助控制边界仍存在薄弱环——坏工具参数静默回退 `{}` 且无运行时 Schema 校验、退避睡眠未绑定当次请求取消信号、安全初审模型调用缺少超时取消保护，以及 `edit-then-allow` 与 `ToolInterruptBehavior` 声明尚未闭环。

##### 3. 核查范围与实测边界

- **源码核查范围（`develop@42622954`）**：全仓生产调用链（覆盖 `@zhixing-ai/{core,orchestrator,runtime-host,executor,owner-kernel,providers,tools-builtin}` 与 `packages/cli/src/{serve,runtime}` 全部循环入口、装配桥接、四协议适配、安全计量与恢复路径）及对应单元与契约测试集。
- **隔离实测与未测边界**：动态时序、前缀序列、窗口裁剪、取消竞态、子路径缓存溢出与字节预占均在独占临时 `ZHIXING_HOME` 与本地合成 provider 下端到端实测复核（零外网请求、零真实凭据、测试后临时目录已清理）；`withRetry` 取消探针仅验证本地 `callLLM` 回调重入边界而不代表真实外网发包或供应商计费，且未测各模型供应商线上真实提示词缓存命中率与宿主进程峰值内存。

---

## 三、调研所得

### 3.1 审查标准

> **调研审查标准（定稿）**
>
> 1. **查透运行核心的职责边界、最小原语与演进分野。** 围绕如何构建“强而不重、架构领先且经得起未来演进”的智能体运行核心这一根本命题，深入拆解驱动模型思考与行动的底层引擎本身：厘清不同代表性架构路线（含可被上层智能体系统直接复用的独立精简内核、深度集成的一体化生产内核、“推理大脑—执行环境—外置会话日志”解耦架构及事件流驱动引擎等）如何划定运行核心与外围（持久会话与状态账本、模型协议适配、工具与宿主环境、安全与人工确认、上层业务与扩展）的职责边界、状态所有权与运行体生命周期模型（常驻会话运行体与按次无状态重建各自的成立条件与代价），以及核心对外开放哪些最小受控扩展接缝、死守哪些不可破坏的核心不变量；穿透剖析支撑“感知—推理—行动—反馈”闭环的最小正交原语（循环控制流、内部消息与状态表示、流式与结构化事件契约、上下文与注意力组织、工具暴露与按需渐进加载、执行调度与中断语义、运行期转向接入、子智能体派生协同及多步恢复边界），查明多类执行形态（交互对话、受限子智能体、后台自动运行等）靠何种组合机制同构共享容错、配额、安全与观测保障而不走向巨型耦合或无保护旁路；并结合模型能力跃迁厘清哪些属跨代不变的确定性运行底座、哪些属随模型演进变化的能力代偿（核明代偿仍成立的条件、过时反成掣肘的成因及与核心解耦的方式）。明确排除服务商目录与密钥存储、外部聊天通道协议、插件打包分发及跨机网络传输等外围议题。
> 2. **以世界一流标准开放确立标杆与跨领域参照。** 以运行核心的本质矛盾为中心，面向当代与历史上的一流知识与工程实践开展开放研究，先宽后窄、不被初始线索锁死，不预先限定候选名单，不以名气、流行度或学科行业划界，也不满足于“能用”即止。既穿透拆解代表不同架构取向的顶尖智能体运行核心（覆盖被下游完整产品实际采用并复用的独立极简核心路线、一线高强度实战智能体的生产核心路线及前沿实验室的运行时架构研究，深入核查公开介绍背后真实的源码抽象、状态与控制流，并连带考察独立核心被真实下游系统接入时的边界表现），也按问题需要开放追查计算机系统、程序语言运行时、并发控制与容错状态机等领域中对本次核心矛盾有实质解释力的经典原理与核心设计者一手总结（小众实现若具决定性原创贡献同样纳入）。写明各标杆具体在哪个维度领先、凭什么强，以及关键候选的比较范围与排除理由；采用跨领域思想时，写明与个人智能体运行核心的结构对应关系、适用前提与失效边界。
> 3. **一手源码与原件举证，严守证明边界。** 每条足以影响核心认识或后续架构设计的判断，均须追到亲自核读的一手原始材料——包括锁定提交哈希或明确版本的目标运行核心（及代表性下游接入方）源码、关键架构演进与设计取舍记录、接口契约与协议规范、原始研究与工程报告、官方文档，或隔离环境下的只读最小核验；仓内既有调研与源码分析文档仅可作线索索引，严禁替代对目标对象最新一手源码与原件的核读。逐处注明对象、版本、成立条件与证明范围，严格区分已核读原件、来源主张、实证依据与自身推断；对非开源标杆须先穷尽其官方架构报告、公开 SDK/协议规范与合法可观测的请求/事件行为取证，仅对确属纯黑盒的内部实现如实标明证据边界、不向外硬推。判定某路线不可行或某内核缺失某能力，须锁定对象、版本与条件，先核查其原生机制与最有力反例并给出直接依据，单次未搜到或未见文档提及不构成否定证据；判定某设计更优或无更佳解法，须在相同约束下与最强可信候选对照，依据不足时如实写明在已查范围内尚不足以判优。
> 4. **同场景深比机制、外围胶水税与固有得失，主动以反例证伪。** 将代表性顶尖运行核心路线放进同一组高区分度的真实困难场景硬碰硬横比：①长程多步工具交互与缓存保真（数十步连续调用与多轮演进下，动态上下文注入对不同模型协议提示词缓存前缀稳定性的实际影响、超大输出与窗口膨胀治理、模型坏参或工具异常回填自愈、混合读写并发与慢调用/长耗时任务解耦）；②运行期实时干预与人机协同（流式输出或工具链执行中途用户插话转向与追加约束的低延迟接纳及协议配对一致性、高危操作人工确认等待期间的执行栈与并发槽位占用、超时或取消信号的端到端传播与外部进程净收尾）；③上层产品集成、多形态协同与故障收敛（重点检验完整上层智能体产品构建在精简核心之上时哪些切面自然契合、哪些切面因契约缺口迫使外层堆叠胶水补丁或重造运行时逻辑，严格区分“真正的原语精炼”与“把必要复杂度转嫁给调用方”；并对比父子智能体上下文/权限预算隔离及跨进程、崩溃或断连后的恢复粒度与未知副作用边界）；④模型代际升级与外围能力规模化动态演进（新型推理态/多模态协议演进、旧阶段代偿退场，以及外围工具规模膨胀或运行期动态生成、挂载与变更时，按需发现/渐进暴露机制对注意力质量、缓存前缀稳定性及核心稳定边界的实际影响）。从终端用户体验、上层系统集成者与内核维护者三侧拆清工作机制、代码与状态复杂度代价、真实收益及固有短板与妥协（“失”），主动用最强可信反例或竞争解释挑战核心判断，指明何种条件变化会使优劣结论反转。
> 5. **提炼支撑全面超越标杆的设计支点，独立精炼成文。** 穿透各标杆的具体实现外壳，为第四节设计出全面优于现有顶尖运行核心的架构交付扎实依据：一方面有据界定哪些最小原语与边界切法已是相应约束下的成熟最优解及强行另造的代价；另一方面精准锁定现有顶尖内核各自遗留的结构局限、耦合妥协或未兼顾的空白——特别是独立极简核心与重型生产核心之间尚未兼顾好的深层矛盾，讲透机制成因、客观可改善的具体结果、成立条件与可证伪检验方法，并如实交代仍存分歧或未决的条件边界及何种新证据会改变当前判断。独立于知行现有实现开展研究，既不以本系统现状预设问题框架，也不照搬任一外部内核的形态边界，更不在本节提前编写第四节的具体改造方案；遵循面向读者的写作准则，全篇与各节开篇直给核心判断，同一事实只在一处写清，杜绝资料罗列与浏览流水账，精炼自足交付。
>
> 以上五项须同时满足，共同构成调研阶段的优秀通过标准。成稿须经严格自审与独立门禁复核并记录依据；凡有足以改变核心认识的遗漏、薄弱证据、未处置反例或表达冗余，均按调研方法定向补研修正并重审，直至完全达标。标准经确认后固定，不因已有结论或后续方案而放宽。

### 3.2 调研正文

**提示词（首次）**

```text
现在请你和搭档厘清本任务真正要调研的核心问题与目标，注意调研目标一定不要跑歪了，使用我们的调研技能，严格遵守调研技能的标准要求，按照调研技能的方法完成我们的调研目标。全程以结果为导向，可以多次调研并进行结果优化。成稿后双方须对照已确定的调研审查标准独立审查，严守诚实底线、杜绝“为了达标而达标”；凡未通过就继续补充调研、优化修正并重新审查，直至真正符合标准后给我交付。
```

**提示词（返工）**

```text
既然不过关，你和搭档进行重新调研或者补充调研、重新梳理思路，按标准去优化或者修复，最终还是以结果为导向，给出符合标准的交付成果。
```

**评判一套智能体运行核心是否“强而不重、架构领先且经得起未来演进”，最锋利的试金石不在顺风单步循环有多短，而在高冲突临界态下谁持有权威事实、外围被迫复制多少状态裁决，以及中断或崩溃后系统能证实哪些边界。** 同一段历史可以在本地完整留存却在下一次请求中失去缓存，同一次调用可以在进程消失前已产生外部效果却在恢复时缺失回执；前者改变费用与延迟，后者直接改变用户的真实世界。对四类架构路线与八个代表性标杆的锁定提交源码、官方文档与隔离协议观测横评得出三项核心判断：① **精简不能靠把跨所有者状态协调转嫁给调用方换取**：OpenClaw 早期接入旧版 `pi-agent-core@0.58.0` 时须在外围补齐配对与双写同步（后转为自有循环与显式运行时路由），现行 `pi-agent-core@1.7.0` 虽已闭合进程内中止、截断与异常的错误配对，但进程突死与跨重启停泊仍越出纯内存循环边界，Pi 同仓另行演化出实验性耐久运行时 `pi-durable@1.7.0` 正是同一矛盾的映射。② **跨代稳固的不是提示词或启发式代偿，而是职责清晰的状态分层与确定性边界**：将不可变权威日志、可重建推理视图与隔离执行环境解耦后，随模型变强而过时的能力代偿才可按需撤除而不拖累内核。③ **现有标杆尚未在同一简洁结构内同时兼得可嵌入轻核、离散释栈停泊、细粒度冲突并发与跨协议缓存稳定**：它们在轻重切分、锁粒度与锁外审批、流中早发与副作用边界，以及多形态治理与代偿退场上均存在清晰张力，须在目标约束下以可证伪检验判优。

---

#### 1. 标杆谱系、状态所有权与生命周期模型

**运行核心的边界应按“谁持有权威事实、移出核心后跨所有者协调代价几何、以及哪些扩展必须受控隔离”来划定，而非单纯以代码行数极小或单体全包定优劣。**

##### 1.1 标杆取样、比较范围与排除理由

本调研以“驱动模型思考与行动的底层运行核心”本身为中心，按架构取向选取八类代表性对象，全部锁定 2026-12-02 核读时可见的源码提交、官方报告日期或明确版本号；明确排除服务商目录与密钥库、外部聊天通道协议、插件打包分发及跨机网络传输等外围议题。

| 架构路线 | 标杆与锁定版本 | 领先维度与核心强项 | 一手证据范围与证明边界 |
| :--- | :--- | :--- | :--- |
| **独立极简内存核心** | **Pi Classic** (`earendil-works/pi@5162b010`, `pi-agent-core` / `pi-coding-agent` `1.7.0`) | 轻量零重依赖可嵌入循环包；历史记录工具声明差量；跨模型思考/ID 净化；BM25 工具发现与分支历史投影 | 源码核读 [`agent-loop.ts`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/agent/src/agent-loop.ts#L172)、[`agent.ts`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/agent/src/agent.ts#L308)、[`session-manager.ts`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/coding-agent/src/core/session-manager.ts#L579)、[`transform-messages.ts`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/ai/src/api/transform-messages.ts#L122) |
| **事务型耐久核心（实验性）** | **Pi Durable** (`earendil-works/pi@5162b010`, `@earendil-works/pi-durable@1.7.0`) | 基于与日志一同提交的类型化状态文档库（`@earendil-works/chord`）实现单原子提交线；**可停泊（Park）工具与审批门**释放在途调用栈；所有权任务树；QuickJS 确定性重放脚本模式 | 源码与规范核读 [`README.md#L3-L7`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L3)、[`#L1023-L1056`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L1023)、[`harness.ts`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/src/harness/harness.ts#L116)。**边界**：明确标注 `Experimental` 与单进程写者契约；[`coding-agent/package.json`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/coding-agent/package.json#L44) 仍依赖 `pi-agent-core@1.7.0`，无证据表明生产入口已切换 |
| **下游产品跨代演进对照** | **OpenClaw**（`v2026.3.13-1@61d171ab` 与 `openclaw@12e77204`） | 完整呈现外部接入 Pi（`0.58.0`）到自有 `@openclaw/agent-core` 与显式运行时路由的跨代边界对照；内化流中转向与工具早发、调用到达时按名称加载实现、重复熔断与网络污点追踪 | 源码核读 [`61d171ab/package.json`](https://github.com/openclaw/openclaw/blob/61d171ab0b2fe4abc9afe89c518586274b4b76c2/package.json#L356)、[`session-tool-result-guard.ts`](https://github.com/openclaw/openclaw/blob/61d171ab0b2fe4abc9afe89c518586274b4b76c2/src/agents/session-tool-result-guard.ts#L146)、[`12e77204/agent-loop.ts`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/packages/agent-core/src/agent-loop.ts#L208)、[`selection-decision.ts`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/src/agents/harness/selection-decision.ts#L45) |
| **深度集成生产内核** | **OpenAI Codex** (`openai/codex@6b36f44a`, Rust) | 线程/回合强身份关联；流中派发与整响应后派发双处理模式 + 读写锁并发；三段式沙箱审批编排；分层工具暴露与版本栅栏异步压缩 | 源码核读 [`turn.rs`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/session/turn.rs#L3279)、[`parallel.rs`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/tools/parallel.rs#L323)、[`orchestrator.rs`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/tools/orchestrator.rs#L183)、[`client.rs`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/client.rs#L383)、[`async_compaction.rs`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/session/async_compaction.rs#L88) |
| **纤维 + 写前声明内核** | **OpenCode v2.4.3** (`anomalyco/opencode@db1d557f`, `dev` 分支快照) | Effect-TS 轻量并发协程（Fiber，下称纤维）执行与单会话唯一唤醒协调；SQLite 写前声明使崩溃恢复成为数据库不变量；流中先公开后执行、按路径互斥与 5s 协作停机；前台命令超时自动转后台推送；后台预压缩与脚本模式 | 源码核读 [`execution.ts`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/execution.ts#L78)、[`run-coordinator.ts`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/run-coordinator.ts#L33)、[`step.ts`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/runner/step.ts#L103)、[`tool.ts`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/tool.ts#L355)、[`restart.ts`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/execution/restart.ts#L42) |
| **三面解耦云端元架构** | **Anthropic Managed Agents**（架构报告发表于 **2026-04-08**；API 规范 `2026-10-21`） | 无状态推理协调（Brain）/ 执行环境（Hands）/ 外置会话日志（Session Log）三面解耦与凭据出沙箱代理；协议级 `defer_loading` + `tool_search`；披露特定代际能力代偿退场实证 | 核读 [Managed Agents 原始报告](https://www.anthropic.com/research/managed-agents)、[Context Engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)、[Prompt Caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)、[Pricing](https://platform.claude.com/docs/en/about-claude/pricing) 与 [Tool Search](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool)。**边界**：属云端托管服务研究与平台协议，指标限定其托管负载，不可等同于本地产品内部实现 |
| **公开协议闭源产品** | **Claude Code & Agent SDK**（[`claude-agent-sdk-python@c34ea6b0`](https://github.com/anthropics/claude-agent-sdk-python/blob/c34ea6b06cd1bf820371297b8e82836fca0faa60/pyproject.toml#L7) `0.2.189`、官方文档与本机官方 CLI `2.1.207`） | 双向控制/审批/中断流协议、声明式子智能体隔离、按比例启停的工具搜索与文件检查点表面 | 核读 SDK 源码 [`query.py`](https://github.com/anthropics/claude-agent-sdk-python/blob/c34ea6b06cd1bf820371297b8e82836fca0faa60/src/claude_agent_sdk/_internal/query.py#L433)、[Agent Loop 文档](https://code.claude.com/docs/en/agent-sdk/agent-loop) 及官方 CLI `2.1.207` 隔离回环观测。**边界**：内部循环、并发锁与商业端缓存实现属闭源黑盒，绝不外推 |
| **事件溯源单步状态机** | **OpenHands Software Agent SDK V1** (`OpenHands/software-agent-sdk@514d7349`) | 强类型追加式 `EventLog` + 显式 `ConversationExecutionStatus` + 无状态 `Agent.step()`；**声明式资源键细粒度锁**；本地与容器同构 | 源码核读 [`agent.py`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/agent/agent.py#L846)、[`state.py`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/conversation/state.py#L51)、[`parallel_executor.py`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/agent/parallel_executor.py#L295)、[`local_conversation.py`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/conversation/impl/local_conversation.py#L2698) |

- **已审视但排除主对标的候选与理由**：① **有状态图/工作流编排框架**（如 [LangGraph 持久化](https://docs.langchain.com/oss/python/langgraph/persistence)）以显式图节点 checkpoint 与工作流编排为核心，节点级持久化无法直接等价比较流中工具并发、缓存前缀保真与实时转向；② **Hermes Agent**（审视 [`NousResearch/hermes-agent@90f5ed2c`](https://github.com/NousResearch/hermes-agent/blob/90f5ed2c426c6eb41f8975d243e4f697033ee760/run_agent.py#L240) 的 `AIAgent.run_conversation`，支持 `chat_completions`、`anthropic_messages` 与 `codex_responses` 等接口模式，整体属单进程同步对话与工具调用循环）的运行核心形态已由主表中独立内存循环与一体化生产循环覆盖，未提供新的运行核边界对照维度（不对该仓库其他层次作全项目否定）。

##### 1.2 四类架构路线的职责切界、状态所有权与受控扩展边界

不同架构路线最本质的分歧，在于如何把**持久会话账本、模型协议适配、工具与宿主环境、安全与人工确认、上层业务与扩展**五类外围切面与运行核心切开：

| 架构路线与代表 | 核心（Core）持有职责与权威状态 | 五类外围切面归属 | 开放的扩展接缝与跨界摩擦 |
| :--- | :--- | :--- | :--- |
| **独立精简内存核**（Pi Classic `1.7.0`） | 仅持内存消息数组、活跃工具批、两级输入队列及进程内配对结果；**零持久端口**（[`agent-loop.ts#L184-L319`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/agent/src/agent-loop.ts#L184)） | 持久会话树（`SessionManager`）、模型线协议（`pi-ai`）、工具截断与沙箱、审批策略、摘要压缩与 UI 扩展全部位于核外 | 开放上下文变换、模型格式转换、工具前后置与续行钩子；短任务近零摩擦，但宿主若需持久化、跨重启审批或父子总预算，须在核外另建权威事实并与内存循环同步 |
| **内聚状态机与事务生产核**（Codex / OpenCode / Pi Durable） | 核内持有或事务绑定会话账本、写前执行声明或工具阶段状态、审批编排、重试与预算计量（[`turn.rs#L229`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/session/turn.rs#L229)、[`execution.ts#L78`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/execution.ts#L78)、[`harness.ts#L116`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/src/harness/harness.ts#L116)）。其中协议边界亦存分化：Codex 将 Responses WebSocket 续接紧耦合于 `core/src/client.rs`，而 OpenCode 与 Pi Durable 仍将线协议外置为独立适配器；Pi Durable 的多后端存储契约统一限定单进程写入（JSONL 目录另设 `{ readOnly: true }` 旁观只读，IndexedDB 须借 Web Lock 约束单主，Cloudflare 适配器共用操作队列，内存后端无跨进程恢复，[`README.md#L1023-L1056`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L1023)） | UI 渲染、外部通道、具体工具体或独立守护进程（如 OpenCode `PersistentPty`）与领域插件在核外 | 开放声明式工具注册、策略/权限评估、生命周期钩子（如 Pi Durable `beforeTool`/`afterTool`/`onYield`/`afterRun`，[`README.md#L780-L872`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L780)）与自定义存储后端；减少外围补丁，但框架与事务体量绑定重，轻量嵌入成本高 |
| **三面解耦架构**（Anthropic Managed Agents） | 推理协调面（Brain）无状态，按游标读取外置会话日志推进模型推理与调度；模型协议适配由托管推理面承载 | 独立追加式 `Session Log` 持有唯一状态账本；执行面（Hands）按需拉起无凭据沙箱承载工具；凭据库、权限审批策略与上层应用交互均在沙箱与推理面之外经代理交互 | 以稳定事件日志与 `execute(name, input)` 切开三面，便于随模型代际剥离过时代偿；代价是依赖外置高可用日志与远端容器编排，单机热环境难以照搬 |
| **事件流驱动单步核**（OpenHands SDK V1） | 无状态 `Agent.step()` 每次仅做单步状态转移：先处理已获准待执行动作，否则取完整模型响应并分类派发（[`agent.py#L868-L875`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/agent/agent.py#L868)、[`#L1035-L1043`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/agent/agent.py#L1035)） | 外置 `EventLog` 与 `ConversationState` 持有账本与确认态；`LLM` 封装模型协议；本地/容器工具、安全确认策略、`Condenser` 压缩器与对话控制器位于外层 | 开放可替换工具集、事件回调、安全确认策略与压缩器接口；确认与执行天然解耦且易于回放排障，但整响应后才派发工具，且同步/异步运行循环与状态锁集中于 4,052 行控制器（[`local_conversation.py#L2698, #L2905`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/conversation/impl/local_conversation.py#L2698)） |

参照 Jochen Liedtke 的微内核极小性原理（[SOSP 1995](https://doi.org/10.1145/224056.224075)，“仅当移出内核会阻止所需功能实现时，概念才被容忍留在内核”），OS 受保护核心操作与跨域 IPC 对应运行核心的原子控制流、审批过闸与状态提交交接，用户态服务对应外围工具、压缩算法与执行沙箱。这一原则成立的前提是内核提供低摩擦原子交接端口且外围无需篡改内核私密状态；但需认清物理差异与失效边界：同进程内的语言级函数拆分并不具备硬件内存隔离，把原子状态机硬拆跨模块既无法防住插件死循环或破坏共享内存，反会放大跨所有者同步成本——针对运行期生成代码的强故障隔离必须依托独立进程或沙箱执行环境。

综合四类路线的一手实证，核心的**最小受控扩展接缝**与**禁止扩展越权篡改的边界**必须成对确立：
- **可安全外放的受控接缝**：只读事件投影流、请求前上下文裁剪与摘要策略、模型线协议与重试适配器、声明式工具注册与执行体、前置权限决策回调，以及可选原子存储后端；
- **必须死守的核心不变量与防篡改红线**：工具调用—结果配对与因果序、截断或脏参拦截、权限与预算不可旁路、取消可达与崩溃后不盲重跑未知副作用。在扩展隔离上，Pi Classic 允许同进程钩子自由改写但无法约束坏扩展越界；Pi Durable 规定工具/钩子/监听器抛错仅令自身单元失败且前置钩子抛错默认阻断调用（[`README.md#L1089`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L1089)），OpenCode 用不可被插件错误转换吞没的独立异常通道防止业务代码吞掉用户拒绝（[`permission.ts#L301-L306`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/permission.ts#L301)），Claude Code 则禁止插件来源子智能体声明越权配置（见本节 2.2）。持久化落盘与缓存前缀优化则属**按约束裁剪的效率条件**——纯内存短任务无需预付重型存储成本。

##### 1.3 运行体生命周期模型：常驻会话体 vs 外置日志按次重建

| 维度 | 常驻会话运行体（Codex Actor / OpenCode 活跃纤维 / Pi `Agent`） | 外置日志 + 无状态/按次重建（Anthropic Managed Agents / Pi Durable Reopen / OpenHands EventLog） |
| :--- | :--- | :--- |
| **成立条件** | 单机高频交互（秒级连续工具调用）、需维持本地持久终端/LSP 句柄与传输层长连接复用（如 Codex `ModelClientSession` WebSocket） | 多租户云端托管、长时休眠审批/异步 Webhook 等待、需弹性缩容与节点故障无感接管 |
| **核心收益** | 步间近零加载延迟；原生保持增量内存视图与传输长连接状态 | 推理进程与容器均可按需拉起；Anthropic 报告其云端托管负载将容器创建移出首字路径后，p50 TTFT 降约 60%、p95 降超 90%（严格限定云端新建容器前提） |
| **固有代价** | 停机移交需显式刷新与写者关闭栅栏（[`turn_suspension.rs`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/session/turn_suspension.rs#L15)）；长等人工审批时保留活跃运行栈与状态 | 单机已热场景无容器冷启动红利，每次唤醒反而需付日志读取与视图重建开销；持久子进程句柄仍需独立守护进程移交（如 OpenCode `PersistentPty`） |

两者可按工作负载组合：**以外置追加日志持有权威真相，活跃期内以轻量常驻体缓存热视图与传输连接，空闲或进入外部长等待时落盘交权、按需重建**，兼顾单机热响应与长程抗崩溃；纯短周期内存调用则可省去持久层开销。

---

#### 2. 最小正交原语、多形态同构与演进分野

**跨代稳固的核心由彼此正交的底层机制原语支撑，通过统一的受控执行保障与声明式配置裁剪覆盖多类执行形态，同时把随模型代际演进的能力代偿隔离在可按需撤除的外围策略边界。**

##### 2.1 支撑闭环的最小正交原语

剥离各标杆的语言与框架外壳，驱动“感知—推理—行动—反馈”闭环且彼此正交的关键机制切面包括：
1. **双层循环控制流**：内层**多步推理—工具—转向循环**驱动单回合内的模型调用、工具执行、步间转向注入，并在显式步检查点衔接重试、超窗压缩与工具审批；待自然停步后，外层**回合续行与收尾循环**才检查后续排队委托（`followUp`，如 Pi Classic [`agent-loop.ts#L184-L319`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/agent/src/agent-loop.ts#L184)），以及在回合让出前复核答案是否成立（`onYield`）并在回合结束后派生耐久收尾任务（`afterRun`，如 Pi Durable [`README.md#L821-L872`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L821)）。
2. **权威事实、在途状态与推理视图分离**：不可变事实日志与每次送入模型的投影视图分离，使摘要压缩、跨模型净化与历史分叉不毁损原始事实。各标杆在内部状态容器上存在关键分野：Pi Classic 采用可扩展内部消息数组，每步先在富内部消息上裁剪或注入上下文、再转换为模型可见角色与内容（[`agent-loop.ts#L397-L406`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/agent/src/agent-loop.ts#L397)），本身不持久化在途工具状态；OpenCode 将每次工具调用表示为显式带生命周期状态的消息分段（[`step.ts#L128-L165`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/runner/step.ts#L128)）；OpenHands 将动作事件与观察事件分开记入事件日志（[`agent.py#L846`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/agent/agent.py#L846)）。无论采用何种容器，都共同依赖稳定的调用身份与可解释终态。
3. **瞬态展示流与定稿提交分离**：低延迟界面增量流（文本片段、工具进度）与权威提交事实（消息定稿、工具终态、步结算）解耦，协议或网络错误须封装为结构化终态而非裸异常断流。展示流本身也有背压与顺序边界：Pi 事件流队列在无等待消费者时直接缓存事件、接口未提供高水位反压（[`event-stream.ts#L43-L61`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/ai/src/utils/event-stream.ts#L43)）；OpenCode 将模型事件与各工具纤维拆作独立发布者、各保同源有序并合并高频增量，并在发布端区分两条独立保障——在首个 `await` 前同步检查并立状态标记以防同进程协程竞争，且使“立标记至持久事件落盘”全程不可中断以防协作取消留下有标记无事件的缺口（进程突死超出该进程内保障范围，[`publish-stream-event.ts#L96-L107`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/runner/publish-stream-event.ts#L96)）；Pi Durable 则允许高频工具进度延迟落盘（如 `withinMs: 1_000`）以避免拖慢事务提交（[`README.md#L1007-L1011`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L1007)）。收到增量、消费者跟得上、终态已落盘三者互不等价。
4. **上下文与注意力预算**：Transformer `O(n²)` 注意力与长文注意力衰减（[Effective Context Engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)）决定了窗口是稀缺资源，核心提供 token 计量、超长输出截断外置与可插拔压缩触发点。
5. **工具暴露三层分离**：区分**发现索引、当前对模型可见的 Schema 声明、执行时实际获准的权限集合**，兼容静态小目录直调、大目录按需发现与脚本编排。
6. **正交的执行调度与协作中断**：分别定义派发时机、冲突域互斥粒度与有序回填，配合“先协作退场、超时强中断”的两段式取消，并区分可立即丢弃的未派发项与已启动后取消仍须等待其自行收尾的处理器（各标杆实现见本节 3.2）。
7. **优先级分层的运行期输入接入**：明确区分活动流或步间即可吸收的**转向输入（steer）**、**控制操作（手工压缩/迁移）**与空闲边界放行的**后续队列（follow-up）**，并校验目标回合身份或取消状态以防迟到输入误注入。
8. **结构化并发的子智能体协同**：参照结构化并发原理（[Nathaniel J. Smith 2018](https://vorpus.org/blog/notes-on-structured-concurrency-or-go-statement-considered-harmful/)；[OpenJDK JEP 505](https://openjdk.org/jeps/505)），父并发作用域等待全部子任务净退出，正对应前台子智能体的取消传播与回收；这一契约仅在前景子任务语义上隶属父回合结果交付时成立，一旦进入跨进程或显式脱离父生命周期的常驻后台任务即超出该边界，必须经显式所有权移交交给独立所有者继续查询、计费与清理。
9. **写前意图记录与有界恢复边界**：以写前声明标记在途步骤，并结合持久有界重启上限（如 Pi Durable `restartLimit = 5`，[`README.md#L265`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L265)；OpenCode 逐回合恢复上限 `10`，[`restart.ts#L50`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/execution/restart.ts#L50)）阻断确定性崩溃死循环。

##### 2.2 多执行形态的治理同构机制

交互对话、受限子智能体与后台无人值守运行的核心矛盾，在于**如何在不把多形态分支焊死成巨型单体的前提下，共同落稳容错重试、配额预算、权限安全与观测归集四项治理保障，彻底杜绝无保护旁路**：
- **纯轻核外挂的旁路风险**：Pi Classic 官方子任务示例通过独立 `pi` 子进程隔离上下文与传取消，但子进程用量不会自动计入父会话总预算（[`subagent/README.md#L55`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/coding-agent/examples/extensions/subagent/README.md#L55)），说明仅共享循环代码或回传摘要文本不足以形成硬预算与统一观测治理。
- **内聚内核的同构路径、无人值守适配与代价**：
  - **OpenCode** 让交互对话、子智能体与后台自动化共用同一大模型退避重试决策（[`runner/retry.ts#L1-L30`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/runner/retry.ts#L1)）、同一权限门禁与 OpenTelemetry 链路费用属性归集（[`step.ts#L301-L315`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/runner/step.ts#L301)）；面对定时或无头等无人值守场景，权限引擎按预设无人值守规则直接裁决本需人工询问的操作而不陷入死等（[`permission.ts#L62, #L222-L229`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/permission.ts#L62)），且自动化上下文中的 Shell 命令超时直接终止而不转为后台常驻（[`tool/plugin/shell.ts#L485-L488`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/tool/plugin/shell.ts#L485)）；子智能体则共享会话、权限、作业与嵌套深度限制并在空闲时主动回推结果（[`subagent.ts#L19-L68`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/tool/plugin/subagent.ts#L19)）。
  - **Pi Durable** 让交互会话、子任务与显式标记 `{ background: true }` 的后台任务共用原子持久化重试退避与重启上限（[`README.md#L162, #L265`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L162)），经声明式配置切换模型或移除递归派生，并在会话文档中按模型与工具统一归集含失败与中止在内的全部消耗（[`README.md#L1015-L1021`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L1015)），同时在取消边界明分前景归属与显式移交的后台任务——正常归属父任务的前景工作随父取消，标记 `{ background: true }` 的后台继续受新归属管理，唯显式连同后台取消时才一并终止（[`README.md#L918-L930`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L918)）；代价是整套耦合重型事务调度器。
  - **Codex** 让交互终端、非交互脚本执行与子智能体经统一的会话来源标识与工具路由汇聚到同一会话状态、三段式审批编排器与共享工作预算，恢复已卸载子线程时仍核验父子所有权指针（[`spawn.rs#L208-L227`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/agent/control/spawn.rs#L208)），代价是深度绑定 Rust 单体。
  - **Claude Code**（[官方文档](https://code.claude.com/docs/en/sub-agents#tools-permissions-and-results-of-background-subagents)）通过声明式配置裁剪工具白/黑名单、权限模式、最大回合数（达限标记 `partial` 需 **CLI ≥2.1.246**）、工作树隔离与后台工具过滤白名单，并禁止插件来源子智能体声明钩子、MCP 服务或权限模式以防越权。
- **跨标杆归纳的同构组合原则与三项独立检验**：上述生产实现多通过紧耦合框架或单体实现同构；抽象其共性可见，避免巨型耦合与无保护旁路的关键，在于**将重试退避、参数与权限过闸、配额租约与观测归集收口为底层受控执行信封（或由各形态共用同一权威授权与预算所有者），而把交互、受限子任务与无人值守后台的差异收敛为声明式能力画像（工具子集、子预算租约、无人值守自动裁决规则与结果投递出口）**。检验多形态是否真正同构须分开核查三件事：**① 硬预算耗尽后拒绝新增超额准入并结清在途消耗；② 权限撤销后阻止新增越权效果；③ 父任务退出后，前景子任务收尾，已显式完成所有权移交的后台任务按新归属继续可查、可停（显式连同后台取消时终止）、可计费，唯有未完成移交却继续活动才判泄漏。**

##### 2.3 跨代不变底座 vs 随模型演进的能力代偿

David L. Parnas 的信息隐藏准则（[CACM 1972](https://doi.org/10.1145/361598.361623)）主张围绕**最可能变化的设计决策**划分模块：在底层模型能力仍在快速跃迁的前提下，模型代际启发式、上下文投影与压缩策略属于最易变的决策，应当藏入可替换模块接口背后，而调用归属与协议配对等系统不变量则保持接口稳定；但信息隐藏不得隐藏调用归属或把跨切面原子不变量拆散到多个模块，否则并发竞改共享状态会破坏一致性。Anthropic 2026-04-08 [Managed Agents 报告](https://www.anthropic.com/research/managed-agents) 提供了直接的退场实证：为缓解 Claude Sonnet 4.5 的“上下文焦虑”在 harness 中加入的上下文重置，在 Opus 4.5 上已失去作用并沦为死重（该案例证明特定模型组合下的代偿可退场，不能外推所有运行提醒均应一概移除）。

| 分类 | 代表机制 | 成立条件与过时成因 | 与核心的解耦方式 |
| :--- | :--- | :--- | :--- |
| **跨代稳固的确定性底座** | 权威日志与视图分离；协议配对与因果序；参数 Schema 校验与截断拒执行；权限审批与凭据出沙箱隔离；冲突并发控制与取消传播；成本预算与副作用恢复边界 | 源于系统与安全约束（不可信输出与提示注入、进程崩溃与外部副作用不可逆、有限窗口注意力量纲），不因模型变强而消失 | **作为受控核心不变量或强契约端口沉淀，仅按场景裁剪（如纯内存短任务可跳过持久层）** |
| **随模型演进的能力代偿** | 特定代际上下文重置；重复调用硬阈值（如 OpenClaw [`tool-repeat-guard.ts`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/packages/agent-core/src/tool-repeat-guard.ts#L15) 3 次提醒/20 次熔断）；弱模型纯文本工具调用启发式解析与修复（`@openclaw/tool-call-repair`，见本节 3.1）；僵化计划状态机与固定摘要模板；非视觉模型图片转调工具降级（OpenHands [`agent.py#L179`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/agent/agent.py#L179)） | 仅在特定代际模型存在行为短板时成立；新代模型原生克服短板后，焊死在核心中的代偿会增加无谓往返、打断推理或破坏原生协议特性 | **外置为可版本开关、可在模型换代时成对撤除复测的策略扩展，不侵入核心控制流** |

---

#### 3. 困难场景深比、外围胶水税与反例证伪

**把代表性路线放入长程缓存与慢调用、实时干预与截断、产品集成与故障收敛、模型升级与动态工具演进四类高冲突场景同维硬比可见：启动时机、冲突域与回填顺序彼此正交，各路线在关键切面存在清晰取舍，且优劣随场景条件反转。**

##### 3.1 长程多步工具交互、跨协议缓存与慢调用解耦

在数十步连续工具交互（夹杂大输出、无效参数与混合读写）中，须分开观测三个量：**用户看到首个结果的时间、模型可发起下一轮推理的时间、以及供应商实际复用的缓存前缀**。

- **跨协议缓存前缀、动态上下文注入与测量边界**：Anthropic 官方 [Prompt Caching 规范](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)（API `2026-10-21`）与 [官方价格表](https://platform.claude.com/docs/en/about-claude/pricing) 表明，其前缀严格按 **`tools → system → messages`** 分层匹配，默认 5 分钟 TTL 从**请求开始时刻**起算（流式输出耗时直接消耗剩余 TTL）；在部分最新模型上，**基础输入单价与缓存命中单价之比**已达 **20x–40x**（如 Opus 5.5 基础输入 4 美元 vs 命中 0.20 美元/MTok，Fable 5.2 为 8 美元 vs 0.20 美元/MTok——该比值为单价倍率，不等同整任务总成本倍率）。
  - **动态上下文跨步与跨轮注入**：若每步把时间、工作目录或 Git 状态原地写进首部 `system`，整段下游历史缓存立即失效；若在多步历史中**原地改写或搬移旧的易变块**，也会从被改动的第 `k` 步起击穿后续前缀。因此仅供界面展示的变化应留在界面，任务确实需要的状态变化宜作为**当前步的尾部仅追加上下文**（保住既往历史前缀，代价是长程会累积旧快照，且无状态重建时须按原追加顺序重放）。
  - **三类缓存协议机制横比**：① **隐式自动前缀缓存与路由亲和**（服务端可以复用开头相同且符合缓存条件的输入提示词 token 前缀，命中以用量回执确认，而非比对原始 HTTP/JSON 字节，如 [OpenAI Prompt Caching](https://developers.openai.com/api/docs/guides/prompt-caching#what-is-the-prompt-cache)；客户端常配粘性会话标识助同节点路由，如 Pi Durable 为每会话持久化 UUIDv7 `sessionId`、分叉/子会话独立分配新 ID，[`README.md#L127`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L127)——路由亲和仅提高路由到相近节点的概率，不等同实证缓存命中）；② **显式断点缓存**（如 Anthropic 滚动 `cache_control` 断点，严格按层失效）；③ **服务端有状态续接**（免重传服务端已持有历史：Codex 在 Responses WebSocket 上核对 `previous_response_id`、请求属性与输入序列，工具结果事后修改即重发全量输入，[`client.rs#L491-L580`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/client.rs#L491)；Pi 的 Anthropic 线程续接要求会话身份、上一回复 ID、兼容配置与非空新后缀，其测试明确验证合法断点移动、中段思考强度切换与原生工具变更仍可续接，[`anthropic-messages.ts#L315-L469`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/ai/src/api/anthropic-messages.ts#L315)、[`anthropic-message-threads.test.ts#L259-L341`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/ai/test/anthropic-message-threads.test.ts#L259)）。
  - **模式规范化与末步 `tool_choice` 生效边界**：Effect Schema 默认为整数参数附加 JS 安全整数上下界（`MIN_SAFE_INTEGER` / `MAX_SAFE_INTEGER`）并产出嵌套 `allOf` 与 `$ref`；OpenCode 显式剥除该冗余整数边界、展平单层 `allOf` 并内联无环 `$ref`，防止类型声明迁移改动工具 JSON Schema 击穿缓存并提升服务商兼容性（[`tool/runtime.ts#L226-L256`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/tool/runtime.ts#L226)）。达最大步数时 OpenCode 保留 `tools` 定义、改设 `toolChoice: "none"`（[`runner/llm.ts#L281`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/runner/llm.ts#L281)）——须严格限定其生效层：据 Anthropic [缓存失效规则](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#what-invalidates-the-cache)，改变 `tool_choice` 仍会使 `messages` 层缓存失效，但可保住 `tools` 与 `system` 两层前缀不重算（模式清洗亦不能抵消真实参数变更）。
  - **隔离协议观测实证（官方 Claude Code `2.1.207`）**：在独占目录、禁用本地用户配置的 `--bare` 模式与本地合成 Anthropic 服务下，真实 CLI 处理 32 次脚本化 `Read` 产生 33 次模型请求（消息数 1→65，32 个调用 ID 全部配对，system 与工具 schema 全程稳定）；逐次比对旧消息前缀时，**原始 JSON 逐字段全等为 0/32，仅忽略合法滚动中的 `cache_control` 断点后为 32/32**（该观测仅覆盖发包形态，未测真实服务端 `cache_read`、账单或工具表热变更）。缓存评测必须分开记录内容前缀稳定、合法断点移动、传输续接省传与供应商实测 `cache_read`，并允许压缩、换模型与显式工具变更等有解释失效。
- **大输出治理与后台投机预压缩**：Pi `coding-agent` 提供默认 2,000 行/50 KiB 截断（[`truncate.ts`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/coding-agent/src/core/tools/truncate.ts#L11)），OpenCode 将超长输出落盘保留引用（[`tool-output.ts`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/tool-output.ts#L32)）。Codex、OpenCode 与 Pi Durable 均实现了**非阻塞后台预压缩 + 过期栅栏 + 前台回退**：Codex 以历史版本、模型标识、压缩内容哈希与认证归属四项一致作为采纳栅栏（[`async_compaction.rs#L90-L195`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/session/async_compaction.rs#L90)）；OpenCode 动态取“剩余可用窗口的一半”与 60,000 token 二者之小值作为预压缩提前量，仅当存在同模型同配置变体的实测用量锚点且估算距缓存过期仍有 `30s` 余量时才启动后台摘要（[`compaction.ts#L366-L462`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/compaction.ts#L366)），最终仅当候选适配尾部预算（≤40%）时采纳（[`compaction.ts#L332`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/compaction.ts#L332)），否则回退前台摘要或渐进裁剪（客户端时间余量为启发式，不保证真实供应商缓存命中）；Pi Durable 在距保留阈值 `backgroundTokens` 时后台生成摘要并于空闲或下一回合边界置入，越过 `contextWindow - reserveTokens` 则阻塞等待并在超窗拒收时压缩重试一次，切点早于当前上下文起点的晚到摘要按 `stale` 作废以保留最远切点（[`README.md#L710-L761`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L710)）；OpenHands V1 采用同步 `Condensation` 事件并把历史配对损坏与窗口超限分开报警（[`agent.py#L992`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/agent/agent.py#L992)）。**投机预压缩的负收益边界**：仅当摘要被当前分支采用且节省的关键路径等待值得额外模型推理开销时才占优；若用户早停、切分支或快进推进使候选作废，则会付出纯额外费用与配额消耗，评测须同时记录采用率、关键路径耗时与作废工作量。
- **模型坏参校验与工具异常回填自愈**：面对模型输出错误工具名、缺失必填字段、类型不符或工具执行抛错，各标杆分化为两条路径：① **严格 Schema 校验 + 永不裸崩的结构化错误回填**（主流稳态解）——Pi Classic 对未知工具、参数校验失败、门禁拦截与执行抛错一律归一化为配对 `isError: true` 结果回传模型自纠（[`agent-loop.ts#L728-L776, #L810-L854`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/agent/src/agent-loop.ts#L728)），Pi Durable 将每笔调用包装为独立耐久任务、执行抛错仅令自身返回错误结果（[`README.md#L339, #L1089`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L339)），OpenCode 将常规工具异常回填为失败结果（[`step.ts#L154-L155`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/runner/step.ts#L154)）但将用户显式拒绝权限经本节 1.2 所述不可吞没通道独立结算以防模型误作临时故障重试，OpenHands V1 在动作解析与参数校验失败时由 `_get_action_event` 转为 `AgentErrorEvent` 回填历史供模型自纠而不中断主循环（[`agent.py#L1528-L1745`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/agent/agent.py#L1528)）；② **弱模型纯文本工具调用启发式解析与修复**（如 OpenClaw `@openclaw/tool-call-repair` 可检测 JSON、XML、ReAct 等疑似调用文本，[`attempt.ts#L8-L14`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/packages/tool-call-repair/src/attempt.ts#L8)；对符合独立 JSON/XML 块语法且名称匹配允许工具集的文本可转换为结构化调用，再经正常执行门禁，[`payload.ts#L443-L502`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/packages/tool-call-repair/src/payload.ts#L443)、[`promote.ts#L82-L109`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/packages/tool-call-repair/src/promote.ts#L82)）——可挽救弱模型输出格式偏差，但存在误判普通文本或静默猜错意图并将错误参数带入副作用的风险，须作为可退场代偿并配重复调用熔断。
- **并发调度三正交轴（派发时机 × 冲突域 × 回填顺序）**：

| 标杆 | 何时派发启动 | 什么冲突必须等待 | 结果何时向用户与模型交付 |
| :--- | :--- | :--- | :--- |
| **Pi Classic (`1.7.0`)** | 整条助理响应完成后统一预检再执行（[`agent-loop.ts#L518`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/agent/src/agent-loop.ts#L518)） | 批内任一项声明 `sequential` 则整批串行；前置预检顺序执行，慢审批挡住同批尚未启动的并行项 | 结束事件按实际完成序发出，给模型的结果按调用源码序收齐 |
| **Pi Durable (`1.7.0`)** | 整响应落定后将每笔工具调用建为独立耐久任务，按编排串行或并行派生子任务（[`README.md#L339, #L431`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L339)） | 执行意图先落盘再执行；调度器无全局回合写锁，外部资源互斥由工具或任务编排显式控制 | 终态结果原子落盘后按调用序进入下步推理；高频进度可延迟落盘（[`README.md#L1007`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L1007)） |
| **Codex (`6b36f44a`)** | 双模式（[`config_toml.rs#L740-L755`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/config/src/config_toml.rs#L740)）：默认 `Streaming` 下单完整工具项到达即异步启动，`AfterCompleteResponse` 则响应落定后派发（[`turn.rs#L3279`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/session/turn.rs#L3279)、[`stream_events_utils.rs#L389`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/stream_events_utils.rs#L389)） | 回合级读写锁：并行调用取读锁，独占调用取写锁（加锁前后双查预算，[`parallel.rs#L328`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/tools/parallel.rs#L328)）；两项无冲突写仍串行 | 工具就绪事件独立记录，流结束后按调用源码序向模型收齐 |
| **OpenHands SDK V1** | 先等待整次模型生成完成，再按响应分类交 `ParallelToolExecutor` 执行（[`agent.py#L951-L956`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/agent/agent.py#L951)、[`#L1035-L1043`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/agent/agent.py#L1035)） | **声明式资源键锁**（[`parallel_executor.py#L299`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/agent/parallel_executor.py#L299)）：声明空键免锁、声明键按资源互斥、未声明退化为工具名互斥（依赖键准确声明，难防跨路径别名） | 批内并发执行完后按序发射事件并回填模型 |
| **OpenCode (`db1d557f`)** | 流中收到完整 `tool-call` 先发布调用事件再起独立作用域纤维（[`step.ts#L128-L165`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/runner/step.ts#L128)） | 调度器层不设回合级全局写锁，但文件编辑工具在宿主共享的按路径互斥锁（多目标按固定序加锁）内串行执行读—改—写事务（[`edit.ts#L297-L363`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/tool/plugin/edit.ts#L297)、[`file-mutation.ts#L100-L132`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/file-mutation.ts#L100)；未参与该锁的外部进程仍可冲突） | 用户实时见工具进度与终态；步结束时收齐全部纤维终态与未结算失败项 |
| **OpenClaw (`12e77204`)** | 响应流中收到完整调用即按已执行 ID 去重并派发流式或异步批（[`agent-loop.ts#L284`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/packages/agent-core/src/agent-loop.ts#L284)、[`agent-stream-response.ts#L294-L305`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/packages/agent-core/src/agent-stream-response.ts#L294)） | 串行项落入同批串行组，并行项并发推进 | 实时输出进度，步末统一收齐全部配对结果再继续 |

- **慢调用与长耗时任务解耦**：长编译、测试或外部审批绝不应无限挂死步进循环，各标杆分化为三类模型：① **限时让出活进程句柄**——Codex `exec_command` 在交互模式下按 `yield_time_ms` 限时等待，未完即返回 `session_id` 解除工具阻塞，后续经 `write_stdin` 续读或输入（要求完结的模式则切 `timeout_ms`、移除 `session_id` 并在超时或取消时强杀，[`exec_command.rs#L292-L378`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/tools/handlers/unified_exec/exec_command.rs#L292)、[`process_manager.rs#L787-L909`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/unified_exec/process_manager.rs#L787)、[`write_stdin.rs#L26-L30`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/tools/handlers/unified_exec/write_stdin.rs#L26)），无推送时模型需主动续读；② **超时自动转后台 + 完成主动推送**——OpenCode 交互前台命令默认超时 2 分钟自动转后台作业并清除超时红线，注册退出后主动向会话推送结果并提示严禁忙轮询，而在无听众的自动化上下文则直接超时终止（[`tool/plugin/shell.ts#L29, #L457-L488, #L558-L608`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/tool/plugin/shell.ts#L558)），Claude Code 亦提供前后台任务移交与后台完成通知；③ **无活进程释栈停泊**——Pi Durable `park` 持久化等待条件并令执行栈完全退出，待外部事件携唤醒凭据重入恢复（[`README.md#L395-L431`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L395)）。前两种留下受管活进程、停泊可无活进程，任何“已受理”都不等同工作已完成。

##### 3.2 运行期实时干预、截断冲突与进程树收尾

运行期干预必须严格切分四个时间点：**接纳新意图、模型看见新意图、阻止未启动动作、证实已启动外部操作真正结束**。用同一个高冲突反例贯穿比较——**模型在一次响应中已输出第一笔完整工具调用，第二笔仅有半截 JSON 时触发长度截断、断连或用户中途改口，且另有一项操作正在等待人工审批**：

| 标杆 | 转向接入与截断/坏参收束 | 审批等待期间的执行栈与锁占用 | 取消传播与收尾语义 |
| :--- | :--- | :--- | :--- |
| **Pi Classic (`1.7.0`)** | 双队列（`steer` / `followUp`）；等完整响应落定后才调工具，故遇 `length` 截断可整批返回错误零半途副作用（[`agent-loop.ts#L477-L512`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/agent/src/agent-loop.ts#L477)）；参数校验失败与抛错均回填结构化错误；普通插话不抢占正在输出的模型，且测试断言串行批两项均执行完再注入转向（[`agent-loop.test.ts#L847-L894`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/agent/test/agent-loop.test.ts#L847)） | `beforeToolCall` 异步等待期间占用当前循环协程；并行批预检阶段慢审批阻塞同批后续项 | `AbortSignal` 逐级传递；Bash 工具实现进程树终止（详见下文） |
| **Pi Durable (`1.7.0`)** | 整响应落定后将各调用建为耐久任务，无流中早发故截断不酿半途写入，仅声明 `replay: "safe"` 的任务在崩溃后自动重跑，其余标 `interrupted` 错误（[`README.md#L339`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L339)）；耐久收件箱原子提交转向与追问，`abort` 撤回排队输入（[`README.md#L98`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L98)） | 工具或前置钩子（`beforeTool`）返回 `sleep`/`wait` 停泊落盘后**释放活跃调用栈**且跨重启保留，每次唤醒后重新完整执行前置门禁校验（[`README.md#L395-L431, #L780-L813`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L395)）；仍占存储记录并受单写者契约约束 | 自底向上取消归属父任务的整棵任务树，显式标记 `{ background: true }` 的后台按本节 2.2移交规则不受父取消影响；停泊态被止步时触发工具 `cancel` 钩子清理外部单据（[`README.md#L422-L423`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L422)） |
| **OpenClaw (`12e77204`)** | 传输支持流中控制时，可将单批预留用户转向直接交由当前活跃响应处理，未接纳消息留待后续检查点（[`stream-steering.ts#L28-L85`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/packages/agent-core/src/stream-steering.ts#L28)）；串行批首项启动后可跳过未启动尾项并补齐配对结果，并行批不跳项，并以已取消队列校验防误提交（[`agent-loop-steering.ts#L21`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/packages/agent-core/src/agent-loop-steering.ts#L21)）；流尾按已启动 ID 去重，仅在非错误、非中止且因工具调用或异步项结束时把未在流中派发的剩余调用加入步末批次（[`agent-stream-response.ts#L294-L305`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/packages/agent-core/src/agent-stream-response.ts#L294)） | 审批在 `beforeToolCall` 内挂起活跃运行栈，须外挂活跃等待登记防止看门狗误杀长等待会话（[`approval.ts#L216`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/src/agents/agent-tools.before-tool-call.approval.ts#L216)） | 区分普通中止与回合移交中止；接纳转向不证明在途外部进程已退出 |
| **Codex (`6b36f44a`)** | `Steer` 校验预期回合 ID 与任务类型（Review/Compact 拒转向，[`turn_input.rs#L1106`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/session/turn_input.rs#L1106)），优先级 `Steer > Mailbox` 且按单调序号保因果序；流中遇转向抢占时按传输能力走**两条独立分支**：传输层支持服务端流中断控制（`use_responses_lite`）时向上游发中断排空信号截断后续输出，其余通道在本地停止拉取后续流项并仅等待既有计费结算（遇长度截断同样单独核算用量，[`turn.rs#L3421, #L3608-L3646`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/session/turn.rs#L3608)）；`Streaming` 模式下第一笔工具可能已派发，`AfterCompleteResponse` 则仍可拦阻整批 | 回合级读写锁跨越工具派发异步等待，独占工具内部在 [`orchestrator.rs#L183`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/tools/orchestrator.rs#L183) 等待人工批准期间会阻塞同回合冲突调用（属工具调度权，非模型计算槽占用）；跨移交交互等待者仅尽力保持（[`turn_suspension.rs#L95`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/session/turn_suspension.rs#L95)） | 任务句柄随作用域释放自动中止（[`parallel.rs#L323`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/tools/parallel.rs#L323)），区分未派发项与已启动后取消仍须等待其自行收尾的处理器（[`#L226-L228, #L427`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/tools/parallel.rs#L226)）；析构计时守卫保障异常退出不漏报观测（[`#L44, #L646`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/tools/parallel.rs#L44)） |
| **OpenCode (`db1d557f`)** | 耐久收件箱按三重触达深度（`steer` / `control` / `input`）控步间与回合间放行（[`runner/index.ts#L42`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/runner/index.ts#L42)），单会话唯一执行纤维在退出前重检唤醒标记消除空闲竞态；第一笔已公开并启动后若尾部遇 `length` 或断流，不可中断终结块补齐未结算及残缺调用（[`step.ts#L255-L331`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/runner/step.ts#L255)），仅当尚未产生输出才直接原地重试，最多 2 次 `length` 自动续写、第 3 次熔断（[`runner/llm.ts#L375-L386`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/runner/llm.ts#L375)），恢复投影仅留已执行本地工具并剔除残缺尾部元数据（[`to-llm-message.ts#L148-L195`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/runner/to-llm-message.ts#L148)） | 审批挂起在按请求 ID 关联的异步等待器（[`permission.ts#L267`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/permission.ts#L267)），协程让出 CPU 但同会话繁忙期仍归当前执行所有者；用户拒绝走本节 1.2所述不可吞没异常通道，确保必按拒绝结算 | 两阶段协作取消：用户停止先予 5s 优雅收尾（[`step.ts#L111, #L371`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/runner/step.ts#L111)），超时再中断全部纤维；不可中断块保终态结算原子落盘，并区分用户取消与服务停机恢复语义 |
| **OpenHands SDK V1** | 整次模型生成完成后再解析并派发动作，参数校验失败或截断不酿半途外部写入（[`agent.py#L951-L956, #L1035-L1043`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/agent/agent.py#L951)）；用户新输入作为事件追加至日志，在单步边界由下一次 `step()` 读入，不抢占在途生成 | 触发人工确认时仅将状态置为 `WAITING_FOR_CONFIRMATION` 并退出当前步（[`agent.py#L1381`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/agent/agent.py#L1381)、[`state.py#L51-L95`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/conversation/state.py#L51)），**不占用工具执行栈或资源键锁**，获准后再由新一步补执行待办动作 | 步边界检查暂停与停止状态；异步循环在模型 I/O 期间释放状态锁以允许外部状态切换（[`state.py#L94`](https://github.com/OpenHands/software-agent-sdk/blob/514d7349156db350832a3aa40db3317525690423/openhands-sdk/openhands/sdk/conversation/state.py#L94)）；批内取消依赖各工具自行响应 |
| **Claude Code / SDK** | 双向流协议支持追加输入、`interrupt` 与带 `request_id` 的取消控制请求（[`query.py#L447`](https://github.com/anthropics/claude-agent-sdk-python/blob/c34ea6b06cd1bf820371297b8e82836fca0faa60/src/claude_agent_sdk/_internal/query.py#L447)）；[交互文档](https://code.claude.com/docs/en/interactive-mode#when-claude-code-sends-what-you-queued) 区分排队与中断（文档现行快捷键与版本条件不可倒推至本地观测的 `2.1.207`）；本机官方 CLI `2.1.207` 隔离回环 `initialize` 握手已实证返回匹配 `request_id` 的 `control_response` | 公开协议支持工具审批回调与前/后台子任务提示；闭源内部锁与槽位占用不可由 SDK 推断 | 协议应答或流关闭本身不能独立证明宿主机外部孙进程树已净退出 |

**本地设备 OS 进程树净收尾实证**：本地执行端并非对孙进程束手无策，但保障强度高度依赖启动路径与平台原语，验收须分开核查**根进程退出、后代与管道 EOF 释放、显式移交的后台作业继续可查**三件事（不可互作证明）：
- **Pi `coding-agent`**：Unix 建立独立进程组，macOS 先发 `-pid` `SIGSTOP` 再发 `SIGKILL`、Linux 直接发 `SIGKILL`（组信号失败均退回杀单 PID）；Windows 日常 `killProcessTree` 异步启动 `taskkill.exe /F /T /PID`，仅主进程退出前清理全部已跟踪子进程的 `killTrackedDetachedChildren` 才同步等待，并显式识别主 shell 已退出但后代仍占用继承输出管道触发超时（[`bash.ts#L118-L202`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/coding-agent/src/core/tools/bash.ts#L118)、[`utils/shell.ts#L268-L332`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/coding-agent/src/utils/shell.ts#L268)）。
- **Codex**：Unix 采用 `setpgid` + 进程组信号及 Linux `PR_SET_PDEATHSIG`（[`process_group.rs#L9-L105`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/utils/pty/src/process_group.rs#L9)）；但 Windows 管道路径采用先启动再绑入 Windows Job Object，存在短竞态且绑定失败时退化为仅杀单 PID（[`pipe.rs#L173-L204`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/utils/pty/src/pipe.rs#L173)）。
- **OpenCode**：Windows 管道守护进程挂起创建子进程、先纳入受管 Job Object 再恢复执行（遇外层受限 Job 拒绝时退回杀主进程，[`windows.rs#L209-L275`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/process-daemon/src/service/pipe/windows.rs#L209)），取消时 `SIGTERM → 3s → SIGKILL`（[`shell.ts#L159`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/shell.ts#L159)），而服务优雅移交时保留 `PersistentPty` 后台命令存活（[`tool/plugin/shell.ts#L582-L595`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/tool/plugin/shell.ts#L582)）。

##### 3.3 上层产品集成、外围胶水税与故障收敛

- **外围胶水税跨代实证（Pi `0.58.0` / `1.7.0` → OpenClaw）**：
  - **真精炼与早期跨所有者成本**：在 `v2026.3.13-1@61d171ab`（[`package.json#L356`](https://github.com/openclaw/openclaw/blob/61d171ab0b2fe4abc9afe89c518586274b4b76c2/package.json#L356)，依赖的是旧版 **`@mariozechner/pi-*@0.58.0`**）中，OpenClaw 复用 Pi 的循环、事件与会话树；准备工作区、通道策略与产品权限本属上层职责，不能以代理目录行数归咎轻核。真正构成胶水税的是**跨所有者状态补丁**：宿主不得不拦截历史追加以追踪未配对调用并合成缺失结果（[`session-tool-result-guard.ts#L146`](https://github.com/openclaw/openclaw/blob/61d171ab0b2fe4abc9afe89c518586274b4b76c2/src/agents/session-tool-result-guard.ts#L146)），在等待响应或触发运行让出时手工把内存历史同步回磁盘会话树（[`attempt.ts#L255`](https://github.com/openclaw/openclaw/blob/61d171ab0b2fe4abc9afe89c518586274b4b76c2/src/agents/pi-embedded-runner/run/attempt.ts#L255)），并在退出末端手工编排冲刷顺序（[`attempt.ts#L2800`](https://github.com/openclaw/openclaw/blob/61d171ab0b2fe4abc9afe89c518586274b4b76c2/src/agents/pi-embedded-runner/run/attempt.ts#L2800)）。
  - **两代边界对照与所有权迁移**：在现行 **`pi-agent-core@1.7.0`** 中，进程内中止、未知工具、校验失败与工具抛错均已内建返回配对 `isError: true` 结果（[`agent-loop.ts#L716-L722, #L810`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/agent/src/agent-loop.ts#L716)）——但中止与截断路径跳过工具前后置钩子，且**流错误退出或进程突死仍跨越内存与磁盘边界**，无事务写前日志的纯内存循环无法单方消除双写撕裂。至 `openclaw@12e77204`，OpenClaw 仅保留外部 `@earendil-works/pi-tui`，以自有 `@openclaw/agent-core` 承接内置循环与显式运行时路由（[`selection-decision.ts#L45`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/src/agents/harness/selection-decision.ts#L45)），并内化流中转向、全终态钩子、重复熔断与网络内容污点追踪（[`turn-taint.ts#L25`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/packages/agent-core/src/turn-taint.ts#L25)）。两版快照确证了职责迁移与跨边界摩擦，不足以倒推当初迁移的唯一主观动因，也不证明所有轻核接入方都必然重写。
- **父子上下文隔离、取消三轴与崩溃后未知副作用边界**：
  - **上下文隔离路线与取消三轴**：在对话上下文隔离上存在两种互补路线——① **洁净隔离上下文**（OpenCode 子会话总以空白历史起步并在空闲时回推精炼摘要，[`subagent.ts#L55`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/tool/plugin/subagent.ts#L55)；Pi Classic 子进程示例、Claude Code 默认自定义子智能体及 Codex 非分叉分支均以空白历史启动以屏蔽父会话噪音、保护父级注意力窗口）；② **分叉继承父历史**（Codex 按 `fork_mode` 派生的分叉分支 [`spawn.rs#L875-L899`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/agent/control/spawn.rs#L875) 与 Claude Code [分叉子智能体模式](https://code.claude.com/docs/en/sub-agents#fork-the-current-conversation)继承父级既有对话历史，便于复用提示词缓存前缀与隐含背景，但换来更高的起始上下文占用）。取消语义上须将**父→子级联停止、子→父失败汇报、后台所有权移交**分开设计（Pi Durable 以任务树统一前两轴、以 `{ background: true }` 移交第三轴，见本节 2.2；OpenCode 子作业恢复区分用户取消与服务关闭，[`subagent-job.ts#L23`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/subagent-job.ts#L23)）。Claude Code 对自定义子智能体描述超 15,000 token 告警，其 `isolation: "worktree"`（[`工作树隔离规范`](https://code.claude.com/docs/en/worktrees#how-claude-code-enforces-isolation)、[`子任务配置`](https://code.claude.com/docs/en/sub-agents#write-subagent-files)）提供独立检出并按 shell 检查工作目录（Bash 另查部分回指主检出的 Git 重定向，PowerShell 仅查工作目录；完整文件系统权限另由工具权限或沙箱负责）。
  - **重启恢复粒度与写前对账**：OpenCode 通过 SQLite 写前声明驱动重启恢复，先对账可恢复后台作业并按 `(sessionID, assistantMessageID, callID)` 查守护进程中仍存活的 Shell 调用——核实后发布转入后台确认结果（`Tool.Success`）并重挂（仅证明已接管，不代表命令已完成），仅剩余失去执行现场的调用才走中断收敛（[`restart.ts#L299-L341`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/execution/restart.ts#L299)、[`#L587-L618`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/execution/restart.ts#L587)），整体仍属**以旧执行者已退出为前提的有界至少一次恢复**（[`#L65-L80`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/execution/restart.ts#L65)）；Codex [`daemon_recovery.rs#L22-L38`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/session/daemon_recovery.rs#L22) 仅捕获已落盘用户输入且不跨多环境会话的本地常规回合；Claude Code [文件检查点](https://code.claude.com/docs/en/agent-sdk/file-checkpointing) 仅覆盖特定编辑工具与作用域，不及任意 Shell 命令或外部 API 写入。
  - **端到端边界与效果端幂等**：参照 **Saltzer/Reed/Clark [端到端论证](https://web.mit.edu/Saltzer/www/publications/endtoend/endtoend.pdf) 与 [Temporal Activity 幂等语义](https://docs.temporal.io/activity-definition#idempotency)**，追加式运行日志相当于中间网络层、产生真实外部效果的目标服务相当于最终接收端点，而崩溃后可能重复到达的工具调用正对应分布式任务重试：在操作具外部副作用且存在回执丢失窗口的前提下（纯本地计算或无外溢只读操作无需承担对端幂等成本），即便具备写前日志或 Pi Durable `park`（其在停泊提交前崩溃仍会重入，故示例先经持久记忆化原语 `api.memo` 落盘外部幂等键再调外部 CI，[`README.md#L416-L429`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L416)），一旦“外部已生效、回执丢失”，任何中间日志都无法单方消除不确定性——最终防重须落到效果端幂等键或独立对账，对不可对账服务须如实区分“效果未决”与“已确认失败”。

##### 3.4 模型代际升级、动态工具扩张与运行期热变更

- **同模型多步推理态保真、多模态兼容与跨模型净化**：同一模型在多步工具循环中可能需要上一轮的签名思考块、隐藏思考块或加密推理项（[Claude Extended Thinking](https://platform.claude.com/docs/en/build-with-claude/extended-thinking)、[OpenAI Reasoning](https://developers.openai.com/api/docs/guides/reasoning)）：服务端合法续接时由服务端保有，显式重放时必须按对应协议原样保留适用块的内容、次序与签名（含无可见文本块），仅保留可读文字会破坏同模型续推甚至触发校验拒收。切换供应商或型号时，Pi 比对供应商、协议与模型身份丢弃异源思考块并映射调用 ID，同时针对拒绝在错误工具结果中携带图片的服务商自动拆分补发图片、并对无视觉能力模型自动降级为文本占位符（[`transform-messages.ts#L25-L40, #L62-L84, #L122-L158`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/ai/src/api/transform-messages.ts#L25)）。媒体附件归一化前移至入日志前（OpenCode 内容哈希对象存储 [`blob-store.ts#L3`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/blob-store.ts#L3) 与 Pi Durable 入库前图片缩放扩展 `fit-images` [`README.md#L1144`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L1144)），可避免每次投影动态重编破坏前缀。
- **工具从 8 项扩至 800 项与运行期热增删对缓存前缀的冲击**：在按 `tools → system → messages` 分层复用的协议上，运行期直接改写顶层 `tools` 会触发整段下游缓存重算。各标杆的四类解法与条件如下：

| 渐进与动态暴露路线 | 模型实际收到什么与缓存机理 | 适用边界与何时失去优势 |
| :--- | :--- | :--- |
| **顶层冻结 + 历史内联工具块**（Pi Classic `1.7.0`） | 历史记录工具增删差量（[`agent-loop.ts#L342`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/agent/src/agent-loop.ts#L342)）与可选 BM25 [`tool_search`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/coding-agent/src/extensions/tool-search/tool.ts#L2)；Anthropic 适配器仅在**同时满足三前提**——端点支持中段系统消息、支持原生工具变更（`inline-tools-2026-09-15`）且初始工具非空——时冻结首轮顶层 `tools` 并把后加、替换与移除写入后续系统消息 `tool_addition`/`tool_removal` 块，保住顶层前缀（[`anthropic-messages.ts#L1346-L1369`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/ai/src/api/anthropic-messages.ts#L1346)、[`#L1412-L1423`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/ai/src/api/anthropic-messages.ts#L1412)、[`#L1537-L1550`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/ai/src/api/anthropic-messages.ts#L1537)） | 缺任一前提时适配器重算当前顶层工具表；在线上声明真发生变动时，按 `tools → system → messages` 匹配的协议从工具层起失效（不影响协议本身不支持该分层语义的端点，首部系统变更或 TTL 过期仍会独立导致未命中） |
| **服务端延迟目录**（Anthropic `defer_loading` / Claude Code） | 已登记工具标记 `defer_loading: true`，服务端检索命中后以 `tool_reference` 落入 `messages` 尾部，顶层固定目录结构不变；Anthropic 多 MCP 场景（GitHub/Slack/Sentry/Grafana/Splunk）实测全量定义耗约 55k token 且逾 30–50 工具后选择准确率下降，启用搜索可降定义 token 逾 85%（[Tool Search](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool)）；Claude Code 支持按延迟 schema 占窗口比例（如 `auto` 10%）动态启停（[官方文档](https://code.claude.com/docs/en/agent-sdk/tool-search)） | 运行期新生成的工具若从未在目录登记，仅靠 `tool_reference` 无法向模型描述其参数；小目录反多付一次检索往返，且检索命中绝不等同授予执行权限 |
| **脚本编排与固定元工具**（OpenCode & Pi Durable Code Mode） | 在沙箱脚本内串联多次底层工具调用，把中间大数据留在模型窗口之外，且仅在**直接暴露工具表、元工具定义与前置目录提示均保持不变**时稳定其覆盖的对应前缀层：OpenCode 发包时将 `direct` 工具与脚本入口合并输出，直接工具或权限变动仍会改变顶层 `tools`（[`tool.ts#L355-L369, #L410-L417`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/tool.ts#L355)）；Pi Durable 除 `codemode` 元工具外还在每次生成的 `system` 提示中列出预算内工具签名清单（[`README.md#L459-L476`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/README.md#L459)）。另如 Pi `coding-agent` 的嵌套调用记录器（`NestedCallRecorder`，[`nested-tool-calls.ts#L47-L99`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/coding-agent/src/core/nested-tool-calls.ts#L47)）为父工具结果的**审计轨迹体积**设限：最多记录 256 条嵌套调用；单笔参数超过 8 KiB 或加入后已保留参数累计将超过 32 KiB 时仅省略该笔参数正文并记字节数，超出 256 条才省略整条记录，两者均标记轨迹不完整但仍汇总全部已上报用量（属审计记录限幅而非运行期执行次数硬拦截） | 开启脚本模式本身不能自动固定整份工具表或系统前缀，评测须分开报告接口声明不变、有状态续接省传与供应商实测缓存命中；同时引入脚本编写容错门槛、沙箱启动与审计复杂度，内层每次调用仍须独立过权限与参数校验 |
| **回合边界刷新与调用期目录核验**（Codex / OpenClaw） | Codex 按工具来源与策略将 MCP 工具分为直出、延迟检索与隐藏三类暴露形态，并对代理插件 MCP 施单规格 8,000 / 合计 64,000 字节上限（[`mcp_tool_exposure.rs#L20-L21, #L155-L231`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/mcp_tool_exposure.rs#L20)）、配套延迟工具索引（[`tool_search.rs#L80`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/tools/handlers/tool_search.rs#L80)）并由 [`mcp_refresh.rs#L33-L80`](https://github.com/openai/codex/blob/6b36f44a934e7f73132781230186114521ddbb4a/codex-rs/core/src/session/mcp_refresh.rs#L33) 将异步刷新推迟至下一回合；OpenClaw 则在工具调用到达时按名称查现行目录并拦下仅限脚本模式调用的工具（[`attempt-deferred-tool-resolver.ts#L92-L128`](https://github.com/openclaw/openclaw/blob/12e77204c0b2d9dabe6f6f2d6214d589b071d48a/src/agents/embedded-agent-runner/run/attempt-deferred-tool-resolver.ts#L92)） | 两者机制不同：回合边界刷新隔离步内漂移但换回合仍付重算前缀代价；调用期查目录避免静态膨胀，却把目录新鲜度、发现准确率与入口鉴权转由宿主承担 |

- **运行期热变更的快照一致性与强故障隔离**：运行期生成、挂载或替换工具时，**模型见过的参数模式、此刻可执行的实现与此刻仍有效的权限**必须分开核对。Pi 重载扩展时显式禁止流式输出或压缩期间热换并使旧运行器失效（[`agent-session.ts#L3879`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/coding-agent/src/core/agent-session.ts#L3879)）；OpenCode 在每步/重试前等待插件激活完成后重新构造上下文并按注册版本缓存目录（[`runner/llm.ts#L229-L253`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/session/runner/llm.ts#L229)、[`tool.ts#L368`](https://github.com/anomalyco/opencode/blob/db1d557fec68c525f3f5dc04f1b0db29cea62f1b/packages/core/src/tool.ts#L368)）。普通工具或钩子抛错虽能被核心循环封口为 `isError: true` 不掀翻主循环，但同进程运行期生成代码一旦死循环或污染共享状态仍无法靠函数边界隔离，须依托隔离沙箱/进程执行面；若在模型看过旧模式后、工具执行前撤销权限，旧调用不得继续产生效果。

##### 3.5 三侧视角得失总评与结论反转条件

| 路线 | 终端用户体验（得 / 失） | 上层系统集成者（得 / 失） | 内核维护者（得 / 失） |
| :--- | :--- | :--- | :--- |
| **Pi Classic (`1.7.0`)** | **得**：轻量响应快、流式与分支清晰、截断批零半途写入；**失**：单串行项拖慢整批、慢审批挡并行准备、无原生跨重启停泊 | **得**：极简无框架绑定、投影与钩子自由替换；**失**：多通道耐久产品须外置维护跨重启账本、双写同步与父子总预算 | **得**：抽象清晰易懂；**失**：同仓并存实验性 `pi-durable` 形成双轨维护负担 |
| **Pi Durable (`1.7.0`)** | **得**：长审批与断连可释栈续跑、后台压缩平滑；**失**：仍处实验期且单写者受限 | **得**：原子提交、停泊、任务树与多后端接口齐备；**失**：须整套接入类型化文档事务模型并遵守各后端单写约定 | **得**：状态机与存储一致性测试完备；**失**：单调度器 [`harness.ts`](https://github.com/earendil-works/pi/blob/5162b010565ffc48f6dcefd06629907b36346645/packages/durable/src/harness/harness.ts#L116) 体积与事务/协议耦合陡增 |
| **OpenClaw (`12e77204`)** | **得**：支持活跃流转向与流中早发工具、延迟反馈低；**失**：审批仍占活跃运行栈、早发遇尾错难撤回外部写入 | **得**：内建运行时路由、调用期按名加载目录与全终态观测；**失**：宿主与自有循环紧密演进，难作通用轻核外嵌 | **得**：掌控核心不变量与安全污点闭环；**失**：自担在途调用去重、历史整形与双路由维护复杂度 |
| **OpenAI Codex** | **得**：流中派发+读写并发快、沙箱审批严密；**失**：独占审批阻塞同回合冲突调用、Windows 管道入 Job 存在竞态回退 | **得**：线程/预算/子线程归属完备；**失**：深度绑定 Rust 单体与 Responses 协议，轻量嵌入成本高 | **得**：强类型与细粒度可观测强；**失**：线程、回合、传输与多代理策略紧耦合于单一重型内核 |
| **OpenCode v2.4.3** | **得**：流中启动低延迟、超时自动转后台推送、Windows 挂起绑 Job 与重启自愈强；**失**：早发外部写入遇尾错难单方撤回 | **得**：跨 Bun/Node/Worker 便携、内置完整会话与预压缩；**失**：强绑定 Effect-TS 服务图与大量宿主依赖 | **得**：写前声明、路径锁与不可吞没拒绝通道整洁；**失**：Effect 编程范式门槛限制生态复用 |
| **Anthropic Managed Agents** | **得**：云端按需拉沙箱压低冷启动首字时延、凭据零入沙箱；**失**：单机已热环境无同等容器冷启动红利 | **得**：三面接口稳定、易于跨代演进；**失**：属云端托管架构，端侧自建须补本地持久化与进程治理 | **得**：三面解耦允许过时代偿按需剥离；**失**：强依赖外置高可用日志与远端隔离设施 |
| **Claude Code / Agent SDK** | **得**：声明式子智能体、按比例工具搜索与双向控制开箱即用；**失**：文件回退限于特定编辑工具，不及任意外部副作用 | **得**：公开 SDK 协议免自造审批/中断控制面；**失**：闭源内部不可定制，锁与并发槽位不可自证 | **得**：协议表面与内部实现解耦；**失**：非开源路线无外部源码可核验维护复杂度 |
| **OpenHands SDK V1** | **得**：本地与容器行为一致、资源键锁减少无谓串行、确认态不占执行栈；**失**：全响应后才派发、同步压缩在长程高并发下承压 | **得**：事件模型直观、确认与执行解耦且易换压缩器；**失**：资源键易漏别名，流中细粒度控制弱于异步任务树 | **得**：单步状态机极易回放排障；**失**：同步/异步双执行路径与状态锁集中在 4,052 行对话控制器中 |

**最强反例与结论反转条件**：
1. **极简短任务与小目录反转**：短周期单会话嵌入（无长审批、无跨重启续跑、工具 ≤10 项且命名稳定）下，事务日志、停泊协议、后台预压缩及按需搜索/脚本编排均可能带来负收益，纯内存轻循环配静态小目录在复杂度与延迟上更划算。
2. **“只读 / 幂等 / 并行安全”非同义词与早发副作用反转**：名为“读”的工具仍可能争用同一有状态游标或终端句柄；写独立资源亦可安全并行；流中早发若放行外部不可逆写入，在后半段流因 `length` 截断、断连或用户转向时将失去整批拒执行的退路。
3. **单机热态、低采用率预压缩与不可对账外设反转**：单机已热环境强行每步冷重建反损响应速度（见本节 1.3）；短突发交互或频繁切分支令后台预压缩采用率偏低时，其成本反超收益（见本节 3.1）；而对无幂等键、无可查单据的外部服务，崩溃于回执丢失瞬间会直接越过所有中间日志的自动续跑承诺（见本节 3.3）。

---

#### 4. 超越现有标杆的设计判优支点与开放边界

**下一代运行核心无须在已收敛的底层机制上另起炉灶，真正的判优重心在于写清成立条件、用可证伪检验直面四处尚未兼得的深层结构张力，并对四项足以改写排名的外部未决变量保持开放。**

在相应约束下已被多路线独立验证的**成熟解**（详见前文第 1–3 节）包括：权威日志/在途状态/推理视图/展示流分层、协议调用—结果配对与参数 Schema / `length` 截断拦截、协作取消窗口配不可中断终态结算、内容前缀单调配断点感知计量、本地受管进程组或 Job Object 收尾与显式后台移交分层，以及效果端幂等与未决态诚实表达；强行打破这些切法的直接代价已被多代源码反复证实——原地改历史同时破坏分叉与跨模型兼容，放行残缺参数或盲目重放未知副作用必酿外部数据污染，而以原始 JSON 全等替代断点感知测量则会掩盖真实发包形态。

##### 4.1 四处核心结构张力与可证伪判优支点

以下支点聚焦现有顶尖内核尚未同时兼顾好的关键矛盾，界定机制成因、成立条件、客观可改善结果与可证伪检验法，为后续体系设计保留完整方案选择空间：

1. **轻重断层：可嵌入极简边界 vs 释栈耐久等待**
   - **矛盾成因**：独立轻核与事务重核分裂为两套形态；重型事务停泊（如 Pi Durable）依赖整套文档模型与脚本重放器导致调度器体量陡增，而轻核外挂持久化又迫使宿主承担跨所有者双写与补配对税。
   - **成立条件**：免去重放虚拟机即可实现释栈跨重启停泊的前提，在于**将停泊点限定于离散、可序列化且可重入的检查点**（如响应落定后、审批等待前或携外部定位凭据的异步等待点），而非在任意脚本指令或活句柄深处挂起；同时持久提交作为可选原子端口，使纯内存短任务零持久启动税。
   - **可改善方向与检验**：同一运行核心接持久后端测“审批挂起期间强杀进程重启续跑”与活跃调用栈释放；接内存后端单独测冷启动与短任务开销（不要求内存后端承诺死进程恢复）；同步核算接入完整产品时宿主新增的跨所有者状态补丁数与版本耦合接缝数，而非仅比较内核代码行数。
2. **并发与时延张力：流中早发 vs 细粒度冲突隔离 vs 锁外审批**
   - **矛盾成因**：整批降级串行、回合级独占锁跨人工审批、以及流中早发放行外部写入后遇流尾截断或用户改口无法撤回，三者长期顾此失彼。
   - **成立条件**：三者兼得须同时满足三条前提——① 模型流协议提供单笔调用参数完整闭合事件；② 流中早发准入严格限定于**资源键无冲突且无外部不可逆副作用**的调用；③ 人工确认在**独占资源锁之外**挂起，批准必须绑定操作、目标对象与参数，并在取得执行锁时重新核验资源状态与有效权限（防等待期间文件变动、改名或撤权令旧批准失效）。
   - **可改善方向与检验**：在同一步放置“慢只读 + 待审批写入 + 独立无冲突操作”，分别注入“批准前用户改口”“审批等待期间撤权或改文件”与“第一笔已完、第二笔半截 JSON 遇 `length` 或断连”三类反事实用例，对比首结果时延、无冲突项等待时长与未授权/不可逆写入次数。
3. **协议保真与规模化演进张力：动态上下文/工具热变 vs 前缀稳定与授权新鲜度**
   - **矛盾成因**：动态上下文注入、渐进工具暴露与运行期热挂载工具若直接改写顶层 `tools` 或 `system`，会在分层缓存协议下击穿整段历史缓存；若把“搜索召回、模型可见声明、执行期实时授权”混为一谈，又会在热变更或撤权时酿成越权或错参。
   - **成立条件**：按协议能力分层选路——支持内联工具块且初始工具非空时冻结顶层表走历史增量；支持服务端延迟目录时用于已登记大目录；跨协议动态生成工具走受控回合边界刷新或沙箱脚本编排，且仅在**直接暴露工具表、元工具定义与前置目录提示均保持不变**时才对对应前缀层作出稳定预期，并在工具执行前按当前有效权限独立重验；运行期生成代码须依托独立进程或沙箱执行面隔离挂死与内存污染。
   - **可改善方向与检验**：同模型、同工具集与同预算下跑 30+ 步及 8→800 工具压测与“发现后撤权再调用”用例，分开记录接口声明与内容前缀不变（忽略合法 `cache_control` 移动）、有状态续接省传字节、供应商实测 `cache_read` 命中、发现准确率、预压缩采用率/作废工作量，以及每次成功委托的总耗时与总费用——若省下定义 token 却抬高总失败率或总费用，即判该方案在对应条件下不占优。
4. **治理同构与代偿退场张力：多形态硬底线 vs 模型能力跃迁减负**
   - **矛盾成因**：一体化生产核易将特定代际能力代偿焊死在核心控制流中；轻核外挂子进程或脚本又易漏计父子总预算、绕过权限门禁或混同取消三轴（父→子停止、子→父失败报告、后台所有权移交）。
   - **成立条件**：交互、受限子智能体、嵌套脚本与无人值守后台任务须共享同一受控执行信封或同一权威预算与授权所有者，而能力代偿按信息隐藏边界置于可版本开关的外围扩展层，不持有核心调用归属状态。
   - **可改善方向与检验**：对四类形态按本节 2.2三项独立判据分别注入硬预算耗尽、权限撤销与父任务退出测试（核验拒绝新增超额准入、阻止新增越权、前景子任务收尾与已移交后台继续受管，杜绝未移交泄漏）；同时构造“外部已生效但回执丢失”与“外部未提交即断连”反事实对，核验系统不盲发重复写入；模型换代时成对关闭旧代偿在未见任务集复测，效果持平或提升者即具备退场依据。

##### 4.2 仍存分歧与未决条件边界

在当前已查一手源码与官方规范范围内，尚不足以对各产品给出跨约束的“总冠军”排名；以下四项外部变量须在目标落地条件下实测，新证据足以改写路线排序：
1. **真实供应商线上缓存计费与原生状态演进**：各厂商及网关对缓存断点、TTL 刷新与路由亲和的线上实测表现无法由本地协议回环推导；若主流多供应商普及低价且可导出全量明细的服务端原生会话与自动压缩，客户端本地摘要与后台预压缩的权重将显著下降。
2. **越出本地受管进程边界的外部活动收尾**：常规本地子进程树可由宿主执行端口借 Unix 进程组与 Windows 受管 Job Object 落实确定性收尾，但显式脱逃 Job/会话的提权守护进程、跨容器或远端 SaaS 异步作业的最终清理，仍依赖外部宿主协议与对端对账机制，非纯本地运行核可独自担保；若后续容器运行时或云端执行平台普遍开放可验证的跨进程作业登记与幂等对账接口，该边界有望收窄。
3. **沙箱脚本编排（Code Mode）vs 原生延迟工具搜索的净胜边界**：两者在数百至上千工具目录与不同代际模型下的真实召回率、脚本容错率、安全审计代价与端到端总费用，尚缺跨系统同基线实测。
4. **闭源标杆内部调度与商业策略**：Claude Code 闭源引擎的真实并发槽位、内部锁与商业端缓存决策属黑盒边界，后续若有官方公开规范或可合法观测的新协议表面，应据此重评。

---

## 四、体系设计

### 4.1 审查标准

**提示词（首次）**

```text
请你和搭档先厘清本任务的核心目标、真实问题与边界，以宏观《愿景》与《架构演进方向》为指引，结合调研结果制定设计审查标准。注意我们要的是“审查标准”，全面覆盖架构、系统、产品与用户体验的基础正确性及世界一流卓越性要求，不预设具体方案，严禁脱离本质臆造无关要求而误导后续设计与审查。全程以结果为导向：成稿后双方须对照任务目标与要求独立审查，严守诚实底线、杜绝“为了达标而达标”；凡未通过就继续进行优化和修复并重新审查，直至真正符合要求后再落入文档交付。
```

**提示词（返工）**

```text
既然不过关，你和搭档结合刚才发现的问题，再次回顾整个任务的目标、需求与要求，重新梳理思路，对审查标准进行优化、修复。切记以结果为导向，交付前自己先独立审查，最终给出符合要求的审查标准。
```

> **设计审查标准（定稿）**
>
> 1. **引擎定位纯粹，核心闭环自足。** 方案紧扣智能体运行核心这一驱动模型思考与行动的独立底层引擎，围绕“输入接纳—模型推理—工具调度与执行门禁—运行期实时干预—流式事件与确定终态产出”形成自足闭环，对外仅通过单向依赖的极简窄契约衔接模型供给、工具执行环境、状态持久化与调用方；轻量调用开箱即用、无需预付持久化与重配置成本，长程耐久运行亦无需调用方手写状态同步或配对修补胶水。凡把本属引擎的状态一致、调用配对或基础治理责任转嫁给外层，或掺入具体上层业务与外围无关职责的，不予通过。
> 2. **契合顶层指引，强而不重、正交可替换。** 方案符合[愿景](../vision.md)与[架构演进方向](../architecture/evolution-direction.md)将确定性运行底座做实的顶层要求：聚焦独立于模型强弱的确定性基础机制，核心原语极简正交、结构精炼优雅，做到强而不重，凭同一套精炼内核一致支撑单次轻量运行、长程多步运行与受限子运行派生，权限、配额、容错与可观测保障一贯生效。引擎与外围彻底解耦、可整体替换——外围能力或部署形态演进无需改动引擎，遵守窄契约升级或替换引擎亦不波及上层业务与外围模块；从零出发开放比选最优架构与技术承载，落地衔接时旧实现服从新核心，凡绑定重型框架或锁定单一模型协议的，不予通过。
> 3. **极端边界可信，运行确定稳健。** 在长程连续多步调用、多模型与多模态切换、供给限流或流中断、混合读写并发、慢调用与长时挂起等待、输出截断或模型坏参、流中动态输入与实时转向、紧急取消、多运行及父子并发，以及进程崩溃或异常中断等真实极端情形下，核心不变量始终严密成立：同源推理态与多模态语义无损保真，跨模型切换安全净化而不污染历史；参数与执行前门禁严格校验，模型坏参或普通执行异常按原调用配对结构化回填；无冲突工作不被慢调用或挂起等待无谓阻塞，恢复执行前重验授权与目标状态有效，受限子运行权限只收不扩；取消与超时信号向在途模型流及工具执行端到端确定传播、及时释放并发资源；供给/工具异常、超大载荷、重试、步数与预算及崩溃恢复均硬性有界收敛，对外部副作用结果未知的操作诚实定格并准确回报。出现调用配对断裂、死循环或重试失控、并发串账、转向丢失、在途资源泄漏、盲目重放未知外部副作用，或把结果未知报成成功/普通失败的，不予通过。
> 4. **全面超越一流标杆，决断有据可验。** 架构、核心机制、运行效率与接入精炼度实现**全面超越业界一流标杆**的硬目标：放入同一组高要求真实场景，与[3.2 调研正文](#32-调研正文)剖析的一流标杆（Pi、Codex、Claude Code、OpenCode 等）最强路径逐维硬碰硬对照，统一核算内核精炼度与可嵌入性、流式与并发响应开销、跨协议缓存亲和与资源效率、长时停泊与故障恢复、多形态治理完整性及长期维护代价，同时攻克“极简轻核转嫁外层复杂度”与“重型生产核臃肿耦合”两极短板，凭具体机制与客观总代价证明全面超越，不在真实短板上妥协。每项关键架构决策与技术选型均须按同一标准比选，给出唯一明确的首选方案、固有代价、适用边界与反转改选条件，不并列备选骑墙或靠堆砌复杂度充当领先；设计规格自足可落地，每项核心承诺均具备可直接证伪的验收场景与明确失败判据。
>
> **【通用原样必留·高权重】** 跳出“为解决当下问题而解决问题”的局部视角，站在宏观与长时间尺度审视：只做直击本质、经得起时间检验且长期有价值的设计；凡当下看似自洽强大、长期反而成为系统负担的，坚决不做。
>
> 以上四项标准及上述高权重准则须同时满足，方可通过设计审查。设计正文须遵循[面向读者的写作](../../.agents/skills/write-for-readers/SKILL.md)，开篇与各节直给核心架构裁决与精确契约，同一事实只写一处，精炼自足。成稿须仅凭正文字面内容独立走通正常闭环与极端故障反例开展严格自审与独立复核，实质缺口全部闭合后交付；仅属不影响方案质量与理解的细枝末节，不触发返工空转。

### 4.2 设计正文

**提示词（首次）**

```text
请你和搭档先厘清本任务的核心目标、真实问题与边界，以宏观《愿景》与《架构演进方向》为指引，结合调研结果内容完成本模块的正式设计。全程以结果为导向：成稿后双方须对照已确定的审查标准独立审查，严守诚实底线、杜绝“为了达标而达标”；凡未通过就继续进行优化和修复并重新审查，直至真正符合标准后再落入文档交付。只有真正有价值的真实问题才触发修改与重审；一旦主体方案满足核心标准且符合面向读者的表达规范即直接通过交付，严禁为不影响整体质量的细枝末节反复打回、陷入无休止的审查怪圈。
```

**提示词（审查）**

```text
现在需要你根据宏观愿景、顶层的架构指引，以及我们已登记且清晰的审查标准，结合我们任务的需求和要求，对最新版的设计内容进行审查，是否过关，是否还有问题。我们只要真实有效的问题。严禁为不影响整体质量的细枝末节反复打回、陷入无休止的审查怪圈。
```

**提示词（返工）**

```text
既然不通过，那么需要你和搭档再次回顾整个任务的目标、需求与要求，根据已有的调研内容，以及宏观《愿景》和《架构演进方向》的指引，再次进行设计、优化方案、修复问题。切记以结果为导向，交付前自己先按标准独立审查，最终给出符合标准的交付成果。只有真正有价值的真实问题才触发修改与重审；一旦主体方案满足核心标准且符合面向读者的表达规范即直接通过交付，严禁为不影响整体质量的细枝末节反复打回、陷入无休止的审查怪圈。
```

**智能体运行核心采用“单写者代际保护的显式事实迁移状态机 + 受控作用域并发热驱动器”（`AgentEngine`）单一内核架构。** 调用方提交运行规格与初始输入取得句柄，随后可在运行期幂等追加输入、实时转向、紧急取消、按游标消费事件并获取权威终态。短周期轻量调用默认绑定内置内存账本（`MemoryJournal`），零磁盘/进程/框架启动税；长程任务切换事务账本（`JournalPort`），沿用完全相同的状态转换、配对、门禁与计量规则实现写前意图防重、锁外释栈停泊与跨重启恢复，无需调用方编写双写同步或配对修补胶水。在单步含 `N` 个流式展示分片与 `K` 笔工具调用时，内存路径的引擎持久写与跨语言调用恒为 `0`；耐久路径仅在输入接纳、意图派发、调用结算、停泊/移交与终态封存离散边界提交，事务次数按 `O(K+1)` 增长且相对展示分片数 `N` 严格为 `O(1)`，单个尚未启动的停泊审批占 `0` 执行槽与 `0` 资源冲突锁（已启动并转入后台等待的长作业释放调用栈与普通执行槽，仅保留其仍在改写目标的冲突保护）。

---

#### 1. 核心职责边界、单向窄端口与状态机契约

**运行核心只持有单次运行内驱动“输入接纳—模型推理—受控工具调度—实时干预—流式进展与权威终态”闭环所需的最小确定性状态机，一切外部 I/O、业务事实所有权与物理基础设施均通过单向窄契约隔离在外。**

##### 1.1 核心架构路线比选裁决

| 候选架构路线 | 核心机理 | 比选结论、固有代价与反转条件 |
| :--- | :--- | :--- |
| **显式事实迁移状态机 + 受控作用域并发热驱动器（唯一首选）** | 每次状态转换读取当前版本与单条输入事件，纯函数确定下一状态、已证实事实及下一批获准派发的工作；活跃期在内存热驱动流式与细粒度并发，仅在离散步/调用边界落盘或释栈停泊，恢复时直接读取已记录结果而不重做外部 I/O | **唯一首选**。兼得极简内存嵌入、流中早发并发与无虚拟机跨重启停泊。<br>**固有代价**：仅在模型步与工具调用离散边界承诺跨重启停泊，不在单个工具内部的任意脚本语句行间做指令重放。<br>**反转条件**：仅当单个工具内部必须承载跨天任意图灵完备脚本且要求语句级断点续跑时，在该工具内部挂载专用工作流后端，仍不将重放虚拟机并入通用运行核心。 |
| **命令式异步调用栈循环**（如 Pi Classic） | 运行状态隐含于语言调用栈与闭包中，`while` 协程串联模型流与工具批 | **不选**。长审批钉死活跃栈，进程崩溃丢失在途写意图，迫使耐久宿主外写双写与补配对胶水。 |
| **确定性重放虚拟机 / 重型效应框架**（如内置脚本重放器或 Effect-TS 全家桶） | 录制副作用日志并在唤醒时从头重放代码，或强绑定效应纤程服务图 | **不选**。智能体主循环状态空间有限且闭合，引入重放 VM 或重型效应框架会制造升级确定性脆性与生态绑定负担。 |
| **粗粒度整步无状态归约器**（如 OpenHands V1 `Agent.step()`） | 等整条模型响应与整批工具全部结束后才推进一次状态 | **不选**。丧失流中安全只读早发与流内抢占转向，并将并发锁、取消和循环协调倒逼至数千行外层控制器。 |

##### 1.2 四向单向窄契约与内存耐久门禁

引擎仅依赖纯数据契约与四组单向窄端口（构造期注入，外围工具或扩展无权改写账本、伪造结算或旁路门禁；随库默认提供开箱即用的 `MemoryJournal` 与嵌入式文件事务 `JournalPort`，无特殊存储需求的调用方零额外实现负担）：

| 契约方向 | 核心操作与输入输出语义 | 职责归属与硬性护栏 |
| :--- | :--- | :--- |
| **调用方 → 引擎**<br>（`EngineControlSurface`） | `open(runId, spec, inputId)` 幂等创建或附着运行（另提供免手传身份与游标的轻量单函数直跑封装 `run(spec)`）；`submit(handle, commandId, command)` 提交补充输入、转向、取消、经宿主认证的审批决议或经核验的旧写者终止证据；`resume(runId, claimOpts)` 认领唤醒停泊运行；`scanRunnable(now, cursor)` 枚举到期/待唤醒或待恢复运行；`observe(handle, cursor)` 订阅进度、可续读事实与终态 | `open` 与 `submit` 按调用方幂等键同文返回原回执、同键异文硬拒。**收件箱终结（自然结束时的末次空读，或因取消、限额、失败及工具请求提前停止时将已获 `"accepted_in_run"` 但尚未被模型消费的输入按原 `commandId` 与次序原子封入 `RunTerminal.unconsumedInputs[]`）、关闭输入接纳与封存终态在同一状态版本条件（`expectedVersion`）下原子提交**：竞态到达的输入必获 `"accepted_in_run"`（未消费时随终态唯一交付于 `unconsumedInputs[]`，按原 `commandId` 重试可查该终态未消费处置且不自动拉起新运行）或 `"run_closed"` 确定回执，引擎零跨运行队列状态，绝不静默丢弃或重复消费。取消与撤权走独立高优通道，永不排在已满的普通输入箱或进度缓冲之后。早于 `parked` 提交送达的审批或外部完成通知按 `(runId, requestId)` 耐久暂存于收件箱，在停泊入账同事务或紧随的 `scanRunnable` 中精确匹配消费，零漏唤醒。 |
| **引擎 → 模型供给**<br>（`ModelPort`） | 传入当步冻结的模型标识、协议能力、投影视图、工具声明快照、生效输出上限与 `attemptId`；流式返回带帧序的增量、完整条目、终止原因、可选续接凭据及权威用量；提供 `canContinue(prevOrigin, nextTarget)` 兼容性判定 | 线协议编解码、服务商密钥、SSRF 安全传输与长连接池归适配器（单次运行结束不拆毁共享连接池）；重试上限、截止期与预算预占归引擎统一裁决，适配器内部不得脱离同一预算与取消信号暗自重发。 |
| **引擎 → 执行与治理**<br>（`ToolPort` + `GovernancePort`） | 极简工具注册仅需 `{ name, schema, execute }`；可选声明模式版本、`effectClass`（`"pure_read" \| "stateful_local" \| "external"`，缺省按保守 `"external"`）、静态冲突域 `conflictDomain`（默认 `"*"`；无本地工作区写权的外围工具隔离在自身外围域，不占用本地工作区域）、可信资源身份解析器 `resolveResources(args)` 及输出/时限上限；`ToolPort.execute` 显式区分返回 **`Completed(output, receipt)`** 与长作业 **`Accepted(jobId, ownerEpoch, targetResources, controlHandle, deadline)`**。`GovernancePort` 含 `PolicyGate`（前置 `authorize`——可对受信非 `pure_read` 调用在派发前绑定 `terminateAfterCall: true` 结算后终止意图——与获锁后 `reauthorizeOnAcquire`）及层级 `BudgetLease`（按 `attemptId`/`callKey` 幂等 `reserve`/`settle`/`deriveChildLease`）。有长期或外部效果的工具另可声明只读查询 `reconcile(callKeyOrJobId)`、效果端幂等键或显式不可核对属性 | **默认零隐式提权**：内置默认治理仅在调用方显式授予的工具清单与资源上限内放行，无外置策略时绝不隐式赋予文件写、网络或凭据权限。所有入口（含子运行与嵌套脚本内层调用）共用同一门禁。**纯内存耐久门槛**：绑定非持久 `MemoryJournal` 时，纯读及允许随进程退出即止步的轻任务直接运行；凡承诺跨重启停泊、持久后台移交或不可重放耐久写前保障的动作，在派发前核验存储能力，不满足则立即返回 `durability_required` 且零外部副作用。 |
| **引擎 → 状态与大对象存储**<br>（`JournalPort` + 可选 `ArtifactSpillPort`） | `JournalPort` 支持单运行按 `(runId, expectedVersion, writerEpoch)` 原子追加离散事实，并支持**同归属权威内多运行联合版本条件原子提交**（用于父子运行同一权威下的原子交接）；每笔写前 `dispatch_intent` 携带规范 `targetResources` 并**分别表达“历史效果状态 `effectOutcome`”与“旧写者是否仍具写入能力 `writerLiveness`”**，同账本一并记录 `awaiting_external_job`、待决等待条件与缓冲通知、到期唤醒时间及终态，支持按版本快照裁剪重建与按冲突域懒重建活跃写者索引（不扫全量历史、不建第二事实权威）；`ArtifactSpillPort` 按内容摘要先可靠写入受限对象再提交引用，随活跃读取者与保留策略回收 | 引擎定义事实记录语义；内存与持久实现严格服从同一原子版本语义。轻量调用不加载持久存储、恢复扫描或制品服务；上层会话、业务任务与工作区文件的权威事实仍归各自领域所有者持有，引擎终态与宿主业务提交单向解耦、各司其职。 |

##### 1.3 双重安全身份栅栏、双速事件流与正常闭环走通

- **严格区分两类防错身份**：
  1. **写者代际与单次派发凭据（`writerEpoch` + `dispatchPermit`）**：防陈旧/假死写者在被接管或撤权后发出**首次**迟到外部写入。重启认领必须递增 `writerEpoch`；不仅 `JournalPort` 拒收旧代际提交，支持栅栏的 `ToolPort` 亦校验当前有效代际或一次性派发凭据。
  2. **调用键与流帧序分离（`callKey` vs `frameSeq` vs `effectIdempotencyKey`）**：每笔工具调用由 `(attemptId, providerCallIdOrIndex)` 唯一映射为跨恢复稳定的 `callKey`（协议仅给位置索引时在当次响应内固定映射），并派生效果端幂等键 `effectIdempotencyKey` 防止重试重复生效。流式分片按供应商帧序号/偏移去重（无帧序时按单连接字节序消费，断线绝不靠文本猜测续拼），确保连续两个合法相同文本分片（如 `"a"`、`"a"`）正确拼为 `"aa"`；而同一 `callKey` 若重复上报完整调用但参数摘要不同，直接封锁该次派发并报错。
- **双速观察流与非终态停泊**：`ProgressEvent`（文本/思考/工具输出增量，默认不公开原始私密推理块）在慢消费者下按同源相邻块合并并受有界队列背压限制，绝不占住工具锁；`FactEvent`（输入接纳、工具派发/结算、审批请求、转向吸收、预算变更、停泊、终态）先完成状态与账本提交再发布，永不丢弃，落后观察者凭游标从账本追平（进度缺段显式标记）。**`parked`（等待审批或外部长作业）属于可恢复非终态**，仅释放当前驱动调用栈与执行槽，不发布运行终态；真正的 `RunTerminal` 不可改写，显式区分 `completed | cancelled | limit_exceeded | failed | uncertain`，同时携带 `cancelAccepted`、逐笔效果结算状态、`unconfirmedEffects[]` 与未消费收件箱快照 `unconsumedInputs[]`（确定性优先级规则：凡 `unconfirmedEffects` 非空，终态主状态一律定格为 `uncertain`，同时 `cancelAccepted` 严格取账本实际记录值——未发生取消记 `false`，已接纳取消记 `true`；主状态 `cancelled` 严格限于 `unconfirmedEffects` 为空的干净取消）。
- **正常闭环端到端走通**：调用方以 `open(runId, spec, inputId)` 提交“读取纪要，经确认后写入修订”（同 `inputId` 重试只建一次运行）→ 引擎校验预算并向 `ModelPort` 发起 `attempt-1`，收到完整 `read` 调用 → 参数过 Schema 后立即获取共享读锁执行，产出唯一 `tool_settlement` 进入 `attempt-2` → 模型提出 `write` 调用，`PolicyGate.authorize` 生成绑定 `{ 主体, 工具版本, 规范目标身份, expectedResourceVersion, 参数摘要 }` 的待批单据 → 引擎在同一事务内落盘 `parked` 状态与唤醒索引，释放调用栈、执行槽与文件锁 → 宿主提交经认证的批准决议并 `resume`，引擎递增/核验代际、获取目标排他锁、由 `PolicyGate.reauthorizeOnAcquire` 复验实时权限与预算、先向 `JournalPort` 原子落盘写前 `dispatch_intent(callKey, writerEpoch, dispatchPermit, effectIdempotencyKey, argsDigest, target)` 再交由 `ToolPort` 核对文件 `expectedResourceVersion` 完成条件写入 → 独立回执生成配对结果推进 `attempt-3` 产出最终答复 → 引擎原子联立“末次空读 + 关闭接纳 + 提交 `completed` 终态序号”，宿主凭终态序号幂等提交业务记录（若宿主确认丢失，重读同一终态即可对账，零重复执行）。

---

#### 2. 权威历史、跨协议缓存亲和投影与可退场策略边界

**引擎将“模型真实收发过的不可变规范历史”与“每次请求生成的受限模型投影视图”彻底解耦，把跨代不变的协议配对、前缀单调与硬限幅做死在内核，把随模型演进的工具检索与摘要启发式隔离在可拆卸策略层。**

##### 2.1 规范运行账本与增量投影缓存

- **仅追加规范账本（`CanonicalItem[]`）**：每条记录持稳定身份与单调序号，包含：① `user_input`（文本、入账时一次性归一化的内容寻址媒体引用及原始引用与调用方不透明元数据）；② `assistant_turn`（按序保存绑定 `{ provider, endpoint, authDomain, protocol, model }` 来源指纹的不透明签名/加密/遮盖推理块、可见文本、`tool_call` 及用量与终止原因）；③ `tool_settlement`（严格配对 `callKey`，原生支持文本与多模态内容块，带 `ok | error | denied | cancelled | uncertain` 状态）；④ `context_delta`（仅在任务必需的受跟踪环境状态**实际发生变更**时于当前尾部追加差量，仅供界面展示的信息留在界面，绝不原地改写首部 `system` 或历史消息）。
- **暖态增量投影**：投影缓存按 `(branchId, authDomain, historyCursor, modelProtocolKey, catalogRev, policyRev)` 锚定不可变前缀，仅从最早受影响位置增量重算；冷启动从最近有效快照加后续事实重建。

##### 2.2 同源续接保真、跨模型安全净化与输入模态门禁

- **同源保真与有状态续接**：当 `ModelPort.canContinue` 判定目标模型、协议、授权账户域、网关线路及有效前缀均兼容时，优先使用协议原生有状态续接（如 `previous_response_id` 或长连接会话），显式重放时原样保留全部签名/加密/遮盖推理块、相邻工具结果与严格次序；私密推理绝不转写为普通可见文本。响应尚未开始、确认未派发下游且错误允许回退时，可退回完整投影重发；其余情形必须先结算旧尝试。
- **跨模型无损切换**：当切换模型、账户或网关导致不兼容时，投影器**在不修改 `CanonicalItem[]` 原文的前提下**放弃续接，在新视图中剥离异源签名/加密推理项、通过确定性双向表映射受限工具调用 ID、对禁止在 `isError` 结果中携带图片的协议自动拆分媒体块并保持调用配对完整（后续切回原模型仍保有完整原始账本）。
- **输入模态不匹配的确定性门禁**：目标模型不支持当前输入模态（如图像/文档）时，**默认在发出本次模型请求前硬拒绝并返回结构化 `CapabilityMismatchError`**（原输入完整保留，本次未发出的请求零消耗；此前已完成步骤或已发出尝试照常结算）。唯有调用方在当次运行规格中显式启用有损占位策略时，投影器才在视图中显式标注“本次未读取指定附件”（备选模型路由归调用方外层决定），绝不静默丢弃附件或假装已读取。

##### 2.3 缓存亲和、流式大输出限幅与可拆卸代偿边界

| 决策域 | 内核确定性机制与默认路径 | 固有代价、可拆卸策略与反转改选条件 |
| :--- | :--- | :--- |
| **工具声明与动态变更** | 内核严格分离**已注册目录**、**当步冻结且按稳定身份排序的可见声明快照**与**执行期实时授权**。小目录直接全量稳定输出；达到 `maxSteps` 收敛步时内核仅下发“本步不再准入工具”语义，由 `ModelPort` 按协议选用缓存友好编码（如保留 `tools` 声明、改设 `toolChoice: "none"` 以保住 `tools + system` 层，如实计入部分协议 `messages` 层失效；若硬预算已尽则直接以 `limit_exceeded` 收束，不再额外发起收尾请求）。`ModelPort` 执行不改变语义的确定性 Schema 规范化（不剥除有业务意义的数值边界、不折叠冲突约束、不重排签名载荷）。运行期更新工具定义仅作用于后续新快照；已撤权立即阻断未启动调用，定义已不兼容变更则返回结构化 `tool_changed`。 | 大目录按需检索阈值、检索算法（BM25/向量）与沙箱脚本编排（Code Mode）均置于可选 `ToolVisibilityStrategy` 策略扩展：支持原生 `defer_loading` 或内联工具块的协议由 `ModelPort` 优先编码，否则由策略在步边界更新可见快照；嵌套脚本内每笔调用共用同一权限与根预算树。小任务误开检索多付往返时延或冷门工具漏召回时，调大直出目录或关闭检索策略。 |
| **大载荷流式限幅与外置** | 发模前先扣除生效输出上限核算可用输入预算。**工具输出在接收与传输期按有界分片边读边计数、背压、外置或截断**（不受控外部进程由隔离执行端强制字节上限），绝不在宿主堆内先拼出超大字符串再事后裁剪。若外部写入已成功但标准输出/错误日志超限被截断，**分别保留真实写入成功回执与 `"output_truncated"` 标记** + 原件摘要与受限分页引用，绝不因取件超限重发已完成写入。 | 对象外置增加一次受控存储写与按需分页读取；短小输出在内存阈值内直接内联交付，零额外存储往返。 |
| **上下文上限与压缩采纳栅栏** | 内核只守硬预算、**完整调用—结果配对切点不变量**（保护当前委托、有效约束、未结调用与最近证据）及**版本栅栏采纳检查点**：校验候选摘要绑定的 `(branchId, basePrefixDigest, modelOriginKey, policyRev)` 一致、不倒退切点且装得下新增尾部（同序号异分支绝不串用）。供应商报超窗拒收时至多触发一次同步压缩重试，仍超限则明确以 `limit_exceeded` 结束。缓存评测分开核算内容前缀不变、续接省传字节与供应商权威命中用量，缓存亲和永不优先于权限或协议正确性。 | 具体摘要生成模板与后台投机预压缩置于可拆卸 `ContextTransformPort`（后台预压缩**默认关闭**；仅在长程流预计跨阈值且命中收益足以覆盖摘要推理费时开启，每分支最多 1 份在途，作废候选照计费且不改原文）。固定步数提醒、重复调用检测、弱模型文本工具调用修复（默认关闭，识别疑似工具文本绝不直接触发执行）均按模型版本开关配置；换代时在相同委托与未见任务集对照关闭复测，无净收益即直接退役。 |

---

#### 3. 因果并发调度、锁外释栈停泊、实时干预与有界恢复

**调度器严格按“流中源序因果占位、纯读无冲突早发与变更落定护盾、跨运行共享资源互斥、锁外停泊获锁复验”四条准则推进，在任何截断、改口、撤权、取消或断电切点上均能由权威事实推出唯一合法下一步。**

##### 3.1 源序因果占位、早发护盾与跨运行资源互斥

1. **前置严格校验与拒绝直通**：调用必须具备完整闭合信号、稳定身份与通过注册 JSON Schema 校验的合法参数；流中半截 JSON 仅作瞬态展示，绝不构造可执行调用、绝不静默回退空对象 `{}`。普通坏参、未知工具或执行抛错生成配对 `isError: true` 结果供模型自纠（计入常规步数与预算）；显式权限拒绝走独立 `status: "denied"` 不可吞没通道，禁止任何包装层将其捕获改写为自动重试。
2. **乱序闭合安全的源序因果占位与单笔终止收敛**：流式协议中调用条目的开始源序固定为 `0, 1, ..., k-1`，但参数闭合可能乱序（如 `开始 0 → 开始 1 → 闭合 1 → 闭合 0`）。适配器报告条目开始或发现序号空洞时，调度器**立即按源序登记因果占位槽**（占 `0` 执行槽与 `0` 实际资源锁）：当前序项 `0` 的工具名或可信目标尚未解析确定时，持有覆盖其静态 `conflictDomain`（工具名未明时为全域 `"*"`）的保守因果屏障，域内一切后序读（如 `读 A`、`读 B`）均须等待；一旦工具静态 `conflictDomain` 已证与 `B` 不交，或 `0` 参数闭合确认仅触及资源 `A`，调度器无须等待 `0` 整响应落定、审批或写入完成，**立即放行无冲突的就绪纯读 `B`**，而同键 `读 A` 继续排在 `0` 之后（若底层协议无法提供可靠前驱次序，自动退回整响应落定后定序）。**内核不设产品级整批排他闸门**：若受信宿主通过前置 `PolicyGate.authorize` 在派发前为某非 `pure_read` 调用绑定 `terminateAfterCall: true`（无论该调用最终成功、返回错误还是抛出异常均触发终止收敛），调度器进入终止状态后立即封住一切新增派发——跳过或取消同批全部**尚未启动**的调用（含此前已停泊于 `awaiting_approval` 的前序项与后序未启项，均生成配对结果），对其余**已经启动**的在途调用按既有规则转发取消或有界收束直至批内每一项均有配对 `tool_settlement`（如实计入 `unconfirmedEffects[]` 与费用）；整批落定后，在同一状态版本事务内关闭接纳、将已获 `accepted_in_run` 但未消费的输入封入 `RunTerminal.unconsumedInputs[]`，并严格按 1.3 终态优先级封存（`unconfirmedEffects` 非空定格 `uncertain`；否则 `cancelAccepted` 为真定格 `cancelled`；否则按该终止调用成败封存 `completed` 或 `failed`，零后续模型请求；关闭后竞态到达者返 `"run_closed"`，业务意图的批准或发布仍归宿主）。若前序写入最终被拒或确证未执行，显式依赖它的后序项取消，独立观察项允许读取真实当前值（绝不伪称读到了写入后新值）；若前序写入结果未决（`uncertain`），依赖其成功的后续工作立即暂停，仅允许独立查证。
3. **纯读早发 vs 变更截断护盾**：满足 `effectClass === "pure_read"`、参数合法、实时授权允许且所有前序因果冲突已排除的调用，在单笔闭合时立即并发启动；一切写入或效果不明调用必须等整条模型响应正常落定（非 `max_tokens` 截断、未断流、未触发停止/转向栅栏）后方才进入派发。若流尾发生长度截断或断连，未获准写入全部丢弃（零外部脏写）；已启动完成的早发纯读在内部账本保留真实执行证据，向模型下一步仅投影协议允许合法配对的视图，绝不合成模型从未完整发出的伪调用。
4. **跨运行共享资源协调与公平槽位**：多个并发运行或子运行访问同一目标时，共享同一宿主级 `ResourceLockCoordinator`（而非仅在单运行内互锁）。资源身份由执行端按**真实底层对象或 `(父目录真实身份, 条目名)`** 规范化（单靠路径字符串或 `realpath` 无法覆盖硬链接、待创建文件与等待期替换；别名无法可靠归一、未声明资源或范围动态未定时，一律在对应安全域退化为保守排他锁），多键请求按固定全序一次性加锁消除死锁。执行并发槽仅分给已就绪工作并配公平有界队列防长任务饿死快调用；调用方实时按实际完成序收到进展，下一步模型按原始声明序收到完整配对结果。

##### 3.2 锁外审批停泊、效果端条件写与实时干预

- **未启动审批锁外停泊 vs 已启动长作业受控停泊（防 TOCTOU 与写冲突）**：引擎严格区分两类可恢复停泊：① **未启动审批停泊（`awaiting_approval`）**——在 `ResourceLockCoordinator` 与执行槽之外挂起，待决记录（绑定主体、工具与实现版本、规范目标、效果类别、`expectedResourceVersion`、参数摘要及截止期）与唤醒条件原子落盘后释放调用栈、执行槽与冲突锁，同批无冲突工作与无关运行自由推进。决议到达（原子消费一次，确认/取消/超时竞争按提交版本次序裁定；若支持审批后编辑参数，按新参数摘要全量重跑 Schema 与权限校验）并由当前有效写者唤醒获取实际资源锁后，`PolicyGate.reauthorizeOnAcquire` 强制重验实时权限、当前 `writerEpoch`、预算与截止期，**先向 `JournalPort` 原子提交写前 `dispatch_intent`**，再由 `ToolPort` 以**效果端版本条件写（CAS）或受控临界区**执行（若无法排除外部非受管写者且目标无条件写能力，明确拒绝强前提写入）。② **已启动长作业停泊（`awaiting_external_job`）**——当已获准工具启动后返回 `Accepted(jobId, ownerEpoch, targetResources, controlHandle, deadline)`（明确区分“已受理运行中”与“已完成”），引擎原子持久化 `{ jobId, targetResources, deadline }` 与等待条件后**释放调用栈与普通工具并发槽**（允许有空闲配额的无关快读自由推进，后台资源仍计入专属作业额度），但**持续保留对 `targetResources` 的冲突锁保护（或交由能兑现同等互斥的执行端持有）**，防止等待期间其他运行并发改写同一目标 `A`；唤醒或重启后按原 `jobId` 调 `reconcile` 查询或取消，绝不重复启动新作业（若在 `dispatch_intent` 落盘后、收到 `Accepted(jobId)` 前崩溃，统一走下方恢复矩阵第 2 项按原 `callKey` 对账恢复，绝不推定未启动）。
- **流内/步间实时转向与派发栅栏**：`submit` 接纳输入立即返回单调接纳序号，并独立记录“模型已见序号”。若 `ModelPort` 支持可证实交接的流内转向则直接注入当前流；否则按策略中断/排空旧流，在**旧请求已完成费用结算或已留足其最坏预留额度**后开启下一步新请求。权限撤销与 `cancel` **立即建立同步派发栅栏**（独立于模型何时读到消息），清退一切未启动工作、忽略晚到模型流帧、毫秒级唤醒任何重试退避睡眠（零额外模型请求），并向在途工具转发取消。普通追问按策略排入下一轮，绝不根据自然语言“看似取消”静默销账。

##### 3.3 细粒度计时、进程树净收尾、有界推进与崩溃恢复矩阵

- **局部挂起不冻结全局，历史效果未决与旧写者存活两轴分离**：停泊仅暂停该等待项自身的执行空闲计时，运行级绝对截止时间、审批有效期及其他活跃模型流空闲看门狗照常计时。取消或超时进入有界宽限期后，`ToolPort` 负责对受管进程组 / Windows 挂起创建绑定的 Job Object / 容器升级终止，并分别核验**根进程退出、受管后代退出、标准流管道释放**三项证据：已有效完成后台解绑的任务继续存活；若宽限期满仍无法证实外部效果已收束，引擎绝不伪报“已净退出/资源已释放”，也不永久挂死调用栈，诚实封存带 `unconfirmedEffects[]` 的 `uncertain` 终态并保留保守预算占用直至对账期限。**资源冲突保护只绑定“旧写者是否仍具写入能力（`writerLiveness`）”，与“历史效果是否已明（`effectOutcome`）”彻底解耦**：① **当前宿主机进程存活期内**，若 `ToolPort` 仍可观测到本地残留子进程或标准流管道未关闭，在内存 `ResourceLockCoordinator` 中持续保护其声明目标直至进程与管道退出；② **重启后首次向某冲突域派发冲突操作前**，仅按该域懒重建全部 `writerLiveness` 尚未证实终止的 `dispatch_intent` 与 `awaiting_external_job` 冲突保护（含已过 `deadline` 但仍可能落盘写入的作业——到期仅触发超时停止与 `reconcile` 查证，绝不自动解锁；或核实执行端仍持等价互斥；不扫全量历史、不阻断不相交域，无本地工作区写权的外围工具不锁本地工作区域）；③ **唯一解锁条件是取得可验证的“今后不可能再对该目标生效”证据**，仅认可两类证明：其一，目标效果端的 `writerEpoch` 栅栏一直覆盖已受理操作的**最终写入提交**（仅封禁新请求准入不足以解锁）；其二，旧执行者已终结且先前获准的在途提交均已排尽（如本地 `stateful_local` 的受管进程树与管道全部退出或宿主机重启且无存活托管作业、远端受管作业确认终结且无在途落地请求、或宿主经认证入口提交经核实证据）。满足该条件即**立即释放对应资源冲突锁**（绝不设按年龄“自动清白”的伪安全定时器）——独立新委托可在新授权与条件写（CAS）下自由推进，而旧运行的历史 `effectOutcome` 继续保持 `uncertain`、原效果键永久禁止盲重发、未决计费预占不随解锁销账，兼顾跨重启防双写与零永久自锁死。
- **全链路硬限额与保守预占**：随库提供可由宿主在获准额度内调整的工程默认上限（库默认每运行 `32` 个模型步、每步 `2` 次额外模型重试、同根 `4` 个并发执行工具、`2` 层子运行，输入箱、进度缓冲、制品字节与个数均设硬上限；上述数值属可配置库默认值而非跨语言协议常量）。每次模型尝试发前统一归一化各供应商“输入含缓存 vs 不含缓存”口径与真实费率，按 `输入成本上界 + 实际生效输出上限` 以 `attemptId` 原子预占（硬预算模式下远端费用上界不可核实时直接拒发该次请求）；流终帧缺失时保留保守上界预占并设对账期限（**取消时绝不一并释放未决预占**），超期按上界关账并标明实耗未知。网络瞬时故障采用服从服务端 `Retry-After` 与剩余截止时间的有界退避，未知外部写入永不参与自动重试。

| 中断或故障切点 | 恢复驱动（新 `writerEpoch`）见到的权威事实 | 唯一合法的确定性收敛动作 |
| :--- | :--- | :--- |
| **1. 输入已入账，运行尚未唤醒或通知丢失** | 输入箱存在未消费序号，或 `scanRunnable` 扫到到期等待项 | 认领新代际推进；关闭接纳与末次空读同版本原子提交，并发晚到输入确定性获 `"run_closed"` 回执。 |
| **2. 已落盘写入派发意图，启动或回执未落盘（含双恢复者并发与重复唤醒）** | 稳定 `callKey`、参数摘要、目标与旧代际已知，结果未知 | 仅赢得新 `writerEpoch` 认领者推进，陈旧写者被账本与执行端栅栏双拒。恢复者**一律先执行纯只读 `ToolPort.reconcile(callKeyOrJobId)`**：① 确证对端已提交（或返回仍在跑的受管 `jobId`）→ 补登原效果（或重挂该 `jobId` 等待）；② 凡调用可能在缺键时触发首次执行的接口（含带 `effectIdempotencyKey` 的幂等写命令）均**视同新派发**——若运行已接纳 `cancel` 或权限已撤销，**严禁调用此类可写接口**（仅允许只读查证，查不清即定格 `uncertain`）；唯有运行仍未取消、且通过 `PolicyGate.reauthorizeOnAcquire`（实时权限、目标 `expectedResourceVersion`、预算、截止期、有效派发许可与持久恢复上限）时，方可在支持真实效果端幂等时携原 `effectIdempotencyKey` 核销，或在确证前次已终结未提交且已封死旧派发时重试；③ 查询为空、旧写者生死未明、网络超时或端点无对账/幂等能力 → **严禁重发**，诚实定格为 `uncertain`（若尚无证据排除旧写者继续写入，仅按实际冲突域保留活跃写者保护直至取得可验证的旧写者终止证据；一旦取得 3.3 规定的“最终写入被代际封死或在途提交已排尽”可验证证据即释放资源锁，历史仍留 `uncertain` 且原键永禁盲重发）。 |
| **3. 停泊等待审批期间重启、撤权、改文件或重复投递决议** | 待决记录含请求 ID、绑定摘要、`expectedResourceVersion` 与截止期 | 决议精确匹配待决单据并原子消费一次（重复投递幂等）；当前新 `writerEpoch` 认领者可正常消费未过期且重验通过的待决批准（落盘 `dispatch_intent` 后条件写入）；已被取代的陈旧 `writerEpoch` 写者，或遇批准过期、权限撤销、文件版本偏离时，均无法取得执行权。 |
| **4. 外部效果已发生后被取消，或终态投递中途断连** | 取消标志、已知效果、`unconfirmedEffects[]`、保守预占与投递游标可读 | 停止新增派发，保留已发生事实与未决占用；终态按运行 ID 幂等重投而不重跑任务；后续到达的可信迟到回执作为独立对账事实追加，不篡改初始终态快照。 |

---

#### 4. 单核四形态同构、技术承载裁决与知行宿主接入

**单次轻量、长程耐久、受限子运行与无人值守运行由同一个 `AgentEngine` 驱动，靠声明式运行规格裁剪而非分叉多套循环实现治理同构；工程承载首选进程内零重型依赖 TypeScript ESM，并通过一次性整核切换让存量外围代码服从新核心。**

##### 4.1 四类运行形态同构规格

- **单次轻量与长程耐久同核**：共用同一状态转换函数、参数校验、权限门禁与预算计量。轻量路径默认零外部存储、零后台线程；耐久路径由引擎原生承担写前记账、停泊唤醒、配对补齐与终态重投（同库可原子合并的状态与预算变更单事务提交；跨库外部预算所有者先持久登记申请再按 `attemptId` 幂等预占与重查）。
- **受限子运行（`spawnSubRun`）与跨所有者后台移交**：
  - **权限实时交集与共享根预算**：派生时封存上下文策略、权限交集、子预算切片与取消归属；子运行有效权限恒受**父运行当前实时有效权限与子画像的交集**约束（只收不扩，父撤权同步约束子运行未启动调用），全部消耗（含缓存读写与失败尝试）实时汇入同一根预算，派生深度、活跃子数与剩余额度全部硬限。上下文默认采用洁净隔离模式（仅传委托与必要证据护父窗口），仅在显式授权时启用 `fork_prefix` 只读共享父历史前缀与已归一化媒体。
  - **取消三轴与同权威单事务后台解绑**：前台子运行随父停止，父运行等待前景子运行有界收尾（超时未证实净退者按 3.3 两轴规则保留活句柄保护并如实回报 `uncertain`）；子失败封装为结构化结果回传父运行裁决。**引擎只守“一份有效执行许可、一个停止责任人、一个费用归属”三条硬不变量**：① 跨独立存储权威的常驻后台任务由宿主/调度器自起点直接 `open` 为目标权威下的顶层独立运行（零运行期换主协议）；② 运行中子任务脱离父生命周期转后台（`detachSubRun`）仅在**同一归属权威（`JournalPort`）内以多运行联合版本条件单事务原子提交**（按 `transferId` 幂等；物理执行可跨进程或跨设备，只要归属权威同一即走单事务，零跨库准备表与永久墓碑）——单事务**同时校验** `(parentRunId, expectedParentVersion: 有效且未进入取消)` 与 `(childRunId, expectedChildVersion: 活跃且未达终态)`，原子完成父运行移出前景子集并扣减转出未用预算切片、子运行解绑父取消级联并写入后台能力上限、剩余预算切片、截止期与控制者身份：**若父取消先提交或子运行已先行终结**，解绑确定性失败（前者走前景取消收尾，后者不向死运行转移预算）；**若解绑先提交**，此后旧父的普通取消或父句柄关闭均不再终止该后台（针对主体或工具的全局实时撤权仍经 `PolicyGate` 生效，已发生费用留原账、未用额度至多转移一次），确认丢失直接按原 `transferId` 重查同一账本已提交状态即可唯一收敛。对确无共享提交点的跨独立权威运行中热迁主，引擎明确拒绝，不在底层核心内嵌分布式两阶段提交协议。
- **无人值守与受控窄裁决运行**：运行类型仅调整能力画像与审批处置策略（绝不借后台身份扩权）：遇需人工许可的动作按预设策略立即放行/拒绝，或在绑定明确接手人与截止期时耐久停泊等待，严格保留拒绝、超时与未决的语义区分；观察、根预算与退出清场完全复用同一底座。

##### 4.2 语言与运行承载开放比选裁决

| 候选技术承载 | 比选裁决 | 客观依据、固有代价与改选条件 |
| :--- | :--- | :--- |
| **语言无关纯数据合同 + 进程内零重型依赖 TypeScript ESM 实现 + OS 原生受控叶子** | **唯一首选** | 引擎主干属异步事件与 I/O 协调状态机；当前知行模型适配、防 SSRF 网络、内置工具、MCP、安全与会话权威均在同进程 TS 运行，进程内直连免除逐次跨进程搬运、序列化与跨平台原生二进制矩阵负担。**内核内部禁用 `node:async_hooks` `AsyncLocalStorage`**（一律显式传递运行作用域句柄），不绑定 Node 专属隐式上下文或重型第三方库，合同本身保持语言无关；进程组与 Windows 挂起绑 Job Object 等操作系统原语下沉至 `ToolPort` 受控叶子实现。<br>**固有代价**：依赖宿主 JS 运行时并与同进程宿主共享单线程事件循环，不可信或可能同步死循环的动态代码必须经 `ToolPort` 隔离在受管子进程/沙箱中执行。 |
| **独立 Rust / Go / Zig 跨进程或 N-API 原生内核** | 当前不选（保留合同兼容替位能力） | 虽跨语言接入与取消在技术上可行，但在四面高频端口仍驻留 TS 宿主时，独立进程增加打包、异步取消协调与载荷搬运成本，进程内 N-API 增加多平台预编译与跨语言栈排障负担。<br>**改选条件**：仅当外围宿主整体迁往原生单二进制，或在完全同能力、同负载实测下原生内核连同打包维护总成本确有显著净收益，或业务强制要求引擎具备独立进程故障隔离域时，按同一语言无关合同整体替换驱动实现（按步传递决定性事件并合并展示流）。 |

##### 4.3 知行宿主接入切面与一次性整核切换（旧实现服从新核心）

1. **物理净身与单向依赖**：新引擎作为纯粹独立核心包交付，**零导入** `@zhixing-ai/owner-kernel`、`@zhixing-ai/executor`、`@zhixing-ai/mesh`、`@zhixing-ai/tools-builtin` 及任何 `workscene`、`advancement`、`cli` 模块；引擎信封与状态中彻底剔除 `assignmentId`、`assignmentMutations`、`globalQuery`、`worksceneTasks`、`advancement`、`postTurnControl`、`exclusiveInitialControl` 与 `ExecutorEvidenceHandler`（执行器取证组件迁回外层对应包）。
2. **宿主薄适配门面**：在 `@zhixing-ai/runtime-host` 以单一薄适配层承接现有 `SessionRuntime` 门面——入口处将会话模型意图、信任快照、推进与工作场景上下文转化为引擎的受控运行规格与按当次运行实例绑定的工具能力闭包（根除并发运行共享可变上下文串账；宿主内部是否保留 ALS 对引擎完全透明），**将排他推进提议（`propose_advancement`）这一产品决策留在宿主适配边界，引擎内核始终零整批闸门，并按“本运行此刻是否仍有合法提议机会”唯一确定分流**：宿主每次发模前依据耐久来源、当前受信启用状态与“本运行是否已实际启动过业务工具”判定资格（拒绝、跳过、参数校验失败与未闭合片段均不计为已启动；重试、续接与换写者不凭模型步数复位资格；崩溃恢复时若在途调用是否已启动尚未查清，保守不按“零启动”重新开放提议；零附加分类模型请求）——① **仍具合法提议机会（受信已启用且尚未实际启动任何工具）**：若底层协议无法在主响应内给出不可被后缀推翻的正常执行分支，仅在此窗口由宿主 `ModelPort` 适配器暂存可执行提议直至整步响应落定后原样交付引擎（流式展示照常继续，绝不篡改原始签名历史）；无提议则按常执行（任一业务工具实际启动即永久退出该窗口），合法唯一选中提议时由 `PolicyGate.authorize` 拒启同批其余调用（`0` 启动、配对未启动结果，完整保住“确认前不执行原任务”）并在派发前绑定 `terminateAfterCall: true` 结算后终结本运行，提议坏参、重复或撤权则整批零启动（保持“尚未启动”事实，允许下一响应在限额内修正重提），流尾截断不执行半截控制项；若协议原生提供不可被后缀推翻的正常分支，可自该可验证边界提前释放合格纯读。② **已无提议资格（未启用推进，或本运行已实际启动过任一业务工具）**：宿主无条件流式直通引擎，已获准、无需另行确认、无冲突且无外部可见副作用的完整 `pure_read` 全速流中早发；所有写入与效果不明项仍受引擎“变更落定截断护盾”（3.1）硬性待整步响应完整校验、宿主确认无违规提议后才过门禁派发——若步尾出现完整违规提议（如 `[读 R, 违规提议, 写 W]` 或 `[写 W, 违规提议, 读 R]`，纯文本提及与半截 JSON 不计），违规提议返回配对错误、同批全部尚未启动项拒启（**`写 W` 无论排在提议前后启动数均恒为 `0`**），已早发的合格 `读 R` 如实结算而不伪装未执行（旧实现中把该类步的已授权无害纯读绑死零启动的测试断言按“旧实现服从新核心”更新；唯一反转边界：仅当产品明确宁付整响应等待代价也要在无互斥协议下连此异常后缀中的已授权无害纯读一并零启动时才退回整步缓冲，不并装双轨开关）；出口处将引擎权威终态（含未消费输入 `unconsumedInputs[]`）、新消息与用量映射为 `owner-kernel` 既有 transcript、窗口推进、轮末控制意图与封包提交（人工核实远端写者已停时复用既有认证消歧入口向引擎提交终止证据，内核不另开运维面板）；分派验签、设备代际、租约受众校验与暂存落盘全部留在宿主适配层。本机主控执行与独立 `executor` 角色共享**同一套**建核装配逻辑（仅按角色裁剪注入的工具清单），彻底消除两处重复装配与 5 类能力漂移；关闭或移除跨设备传输模块时，运行核心零代码、零接口改动。
3. **一次性生产整核切换（零双引擎并存包袱）**：以单一 `AgentEngine` 统一替换现行 `createAgentRuntime`、`runSubAgentLoop`、`drainAgentLoop` 全量数组缓冲、推进审查 `DefaultAdvancementRuntime` 旁路循环，以及第二套纯文本 `runToolLoop`（其两处消费方 [discovery.ts](../../packages/core/src/mcp-management/discovery.ts#L109) 与 [workscene-create-assist.ts](../../packages/cli/src/runtime/workscene-create-assist.ts#L119) 在无原生工具协议的窄完成口上经受控 `ModelPort` 适配产生同构调用提议，统一过引擎 Schema、重试与限额门禁，不再保留独立循环；窄用途单发无工具文本生成可直接复用受控计量端口而无须伪装成多步对话）。生产升级边界先停止旧准入并按现有恢复规则诚实交接在途记录（[recovery-scheduler.ts](../../packages/cli/src/serve/conversation-protocol/recovery-scheduler.ts#L754)：仅 `received` 的分派作废重派，遗失现场的 `started` 标为 `uncertain`，已 `sealed` 的重投原封包，已提交只读返回——绝不把旧日志伪造翻译成从未存在过的新引擎步检查点）；新旧投影等价性对照在离线零写入回放夹具中完成，生产制品绝不并装两套引擎。

---

#### 5. 一流标杆同场硬比、判优准则与可证伪验收规格

**“全面超越”既要凭架构机制证明消除了各标杆的结构性妥协，更须在相同约束与对抗故障下经受实测证伪；未实测前不宣称外部性能排名既成。**

##### 5.1 与一流标杆最强路径逐维对照与优势边界

| 标杆及最强路径 | 本设计确立的机制优势 | 优势成立边界与消失/反转判据 |
| :--- | :--- | :--- |
| **Pi Classic `1.7.0`**（极简内存嵌入、进程内错误配对）与 **Pi Durable `1.7.0`**（事务库、离散停泊、任务树及可选 QuickJS 脚本扩展） | 用**同一套无框架状态转换内核**同时覆盖“零持久依赖短调用”与“跨重启释栈停泊 + 成对恢复”，消灭同仓维护轻重两套内核的双轨分裂与外挂持久化双写税。 | 若轻量默认路径被迫引入磁盘/服务依赖，或耐久恢复仍需宿主外补一条“工具已发”记录，即丧失该优势；对需要在单工具内做任意 JS 语句级重放的专门场景，Pi Durable 的可选脚本扩展仍具专项优势。 |
| **OpenAI Codex `6b36f44a`**（流中派发、回合读写锁）与 **OpenCode `v2.4.3`**（纤维流中派发、路径锁、写前声明、Windows 挂起绑 Job） | 源序因果占位下的**无冲突纯读流中早发 + 变更落定截断护盾 + 跨运行细粒度资源锁 + 锁外释栈审批 + 脱离 Rust 单体/Effect-TS 框架绑定**，同时消除“回合级写锁串行无冲突写/卡审批”与“流中早发写入遇尾截断无法撤回”两类顾此失彼。 | 若同目标硬链接/别名漏锁、无冲突快读被他人审批拖住，或为抢回显提前放行未落定的写入，直接判败。 |
| **OpenClaw `12e77204`**（从外接轻核演进为内建流内转向、调用期加载与全终态观测） | 四种运行形态原生共用同一输入幂等回执、配对终态、层级预算与权限所有者，使上层完整智能体宿主无需再像早期外接轻核那样自建配对守卫、手工刷盘编排或分叉循环。 | 若底层模型传输支持流内转向而接入本引擎后退化为只能等整轮结束，须如实记为时延退化；传输本身不支持时只能承诺安全接纳并准确报告可见边界。 |
| **OpenHands SDK V1 `514d7349`**（强类型事件日志、无状态 `step`、资源键锁、确认退步释栈） | 保留可回放事件事实、跨步释栈确认与细粒度资源互斥，同时补齐**流中安全纯读早发、流内转向抢占与精炼内置并发驱动**，避免将数千行异步协调器推给外层。 | 若某任务全由不可逆外部写或无可信资源键的动态命令组成，退化为整响应落定后保守串行属安全预期，不得虚报早发收益。 |
| **Claude Code & SDK**（双向控制/审批协议、声明式子代理、按比例工具搜索） | 开放透明可自主掌控并支持整核替换；在宿主侧提供跨四形态一致可核验的准入、实时权限交集、全量含缓存根预算与未决副作用账本，协议兼容时无损保留原生缓存断点与思考签名。 | 仅与公开协议及可合法观测表面同口径实测对照，绝不臆测闭源内部锁实现充当己方胜出依据；若启用外置工具检索省下定义 token 却抬高总失败率或单次成功委托总费用，不得宣称该项占优。 |
| **Anthropic Managed Agents**（Brain / Hands / Session Log 三面解耦与代偿退场） | 吸收权威事实、无状态投影计算与隔离执行环境解耦思想及代偿退场机制，同时免除单机个人设备短任务预建容器与外置高可用日志服务的固定冷启动税。 | 在云端容器池已常驻预热、大规模多租户弹性缩容占主导的托管负载下，本地零容器轻启动红利不再适用，须按单机与云端负载分开报告。 |

##### 5.2 六维判优口径与自我反驳边界

- **两类证据与六维硬门槛**：① **确定性故障注入**验证安全、配对、写者栅栏、诚实终态与硬预算（零容忍，任一违例一票否决）；② **同条件端到端实测**在相同任务集、模型/计费口径、并发度、硬件与权限下对比各标杆最佳可用配置（冷/热启动分列，单机与云端分列；闭源端无法对齐底层计费时按整产品同任务比较并披露边界，关键对照不可得时该维保持“待证”）。实施前预锁**内核精炼与嵌入成本、流式与并发时延、跨协议缓存与资源效率、停泊与故障恢复、多形态治理完整性、长期演进维护工时**六维的首要指标与不劣界：每一维主要指标均须取得可复验优势且其余保护指标守住不劣界（仅持平、有退化或把失败样本排出分母均不得签收“全面超越”）；长期维护代价通过“新增一种模型工具增量协议、替换一套压缩策略、完整移除跨设备模块”三项标准演进练习，实测内核改动行数与宿主补丁数核算。
- **反对本方案的最强风险与适用边界**：最大风险是把普通轻量调用拖入重型数据库调度开销，或在缺乏外部配合时夸大并发与恢复承诺。对此：内存短路径严格保持零引擎持久写与零序列化直调，最小宿主若仍需自写队列、补配对或管重试即判设计未达标；反之，当外部工具未提供可信资源身份、效果端条件写或对账回执时，引擎必须诚实退回保守排他串行与 `uncertain` 未决定格，绝不靠乐观并发或盲目重跑把风险转嫁给调用方。

##### 5.3 可直接证伪的七组核心验收场景

| 验收场景与对抗注入 | 预期可观察结果 | 明确失败判据（任一出现即不通过） |
| :--- | :--- | :--- |
| **1. 轻重双模一致性、`durability_required` 门禁与终态幂等重投**<br>分别用默认 `MemoryJournal` 与持久 `JournalPort` 执行短只读及“读→跨重启审批→不可重放写”委托；中途注入重复 `cancel`、慢观察者断开重连、宿主丢失终态确认后二次重取。 | 短只读零磁盘/子进程依赖且引擎持久写为 `0`；内存模式遇跨重启审批或强耐久写前立即返 `durability_required` 且零外部写入，持久模式完整跑通且两后端在共同承诺范围内配对与终态一致；观察者断开不丢 `FactEvent`、不占工具锁，同一终态重投宿主仅发布一次业务提交。 | 轻量模式产生引擎磁盘 I/O 或需宿主补写配对胶水；内存模式静默放行无保障跨重启操作；慢观察者阻塞工具执行或导致双次业务提交。 |
| **2. 乱序闭合双分支源序因果、宿主提议资格分流、`terminateAfterCall` 抛错与并发收束、流尾截断与锁外审批 CAS**<br>单步受控慢流构造 `开始 0(写) → 开始 1(读 A) → 开始 2(读 B) → 闭合 1 → 闭合 2 → 闭合 0(确认为写 A)`（分测 `0` 目标未决期与 `闭合 0` 确认仅写 `A` 后两阶段，以及 `0` 静态 `conflictDomain` 与 `B` 不交支路）；另在宿主适配上成对测试（`P` 为推进提议、`R` 为已获准无冲突无害纯读、`W` 为写入）：① **已无提议资格（未启用推进，或先前已有业务工具实际启动）**——受控慢流先闭合 `R` 并暂扣流尾验证早发，再分别注入 `[R, 违规 P, W]` 与 `[W, 违规 P, R]`（含读取后、写入前发生取消/断流/重启支路）；② **仍有提议资格（受信已启用且尚未实际启动工具，协议无互斥分支）**——分别给 `[R]`、`[R, P, W]`、`[W, P, R]`，测合法 `P` 选中后 `terminateAfterCall: true` 走**成功、返回错误、抛出异常**三支（执行期注入已获 `accepted_in_run` 的输入 `X` 并在封存后重启），另测首批 `P` 坏参或同批双 `P` 后次步单笔合法 `P` 重提，以及恢复时在途启动状态未明不得开放提议；③ **同批已有其他非冲突写或早发只读正在执行/前序已停泊审批时触发 `terminateAfterCall: true`**；另测审批等待中改口/撤权/外部进程改文件版本及尾项半截 JSON 遇 `max_tokens` 截断。 | `0` 目标未决且域覆盖 `B` 时 `读 A/B` 均安全等待；一旦静态域不交或 `闭合 0` 确认仅写 `A`，`读 B` 无须等待 `写 A` 响应落定、审批或执行即具备派发资格启动，而 `读 A` 严格在 `写 A` 完成后读新值；已无提议资格时零附加分类请求，流尾未交付前 `R` 即流中早发，正常无 `P` 时 `W` 于流尾过门禁执行，遇 `[R, 违规 P, W]` 或 `[W, 违规 P, R]` 时已早发 `R` 如实结算、`P` 返错零启动、**`W` 与效果不明项无论排在 `P` 前后启动数均恒为 `0`** 且下一正常响应可继续推进（中途取消/断流保留已读事实且不补发未准入写与 `P`）；仍有提议资格且协议无互斥分支时，三组未落定前均不抢跑，`[R]` 正常落定后可读，`[R, P, W]` 与 `[W, P, R]` 仅执行合法 `P`（同批 `R/W` 均零启动）；首批坏参或双 `P` 整批零启动且资格不因步数增加或换写者复位、次步合法 `P` 重提成功，恢复态启动不明不开放提议；`terminateAfterCall: true` 无论成功、返错还是**抛错**均不再发起后续模型尝试或新工具派发，待批内已启动项有界结算并跳过全部未启动项（含前序停泊审批与后序项）后同事务封入 `RunTerminal.unconsumedInputs[]`（重启仅认领 `X` 一次，晚到返 `run_closed`），且严格遵守终态优先级（若同批在途写收尾遗留 `unconfirmedEffects` 必封存 `uncertain` 而绝不报干净 `completed`）；撤权或文件改版被 `reauthorizeOnAcquire` + `dispatch_intent` + CAS 100% 拦下；流尾截断零外部写入，不伪造残缺调用。 | 目标未明时 `读 B` 盲目越过潜在冲突，或已证仅写 `A` 后 `读 B` 仍被 `写 A` 审批/执行拖住；已无提议资格的常规步仍整步缓冲丧失 `R` 流中早发，或违规混批放行 `W`/效果不明项（无论排在 `P` 前后），或把已早发 `R` 伪装成未执行；仍有提议资格窗口抢跑同批 `R/W`，或凭步号丢失坏参零启动后的重提资格，或恢复状态不明误开提议；`terminateAfterCall` 抛错后继续请求模型，或越过同批在途/停泊项提前封存漏配对、把含 `unconfirmedEffects` 报成 `completed`；丢失/重复消费 `X`；越权写、覆盖外部新版、半截参数或 `{}` 入执行、单调用双终态。 |
| **3. 四切点断电、取消后禁幂等首写、活跃/超期作业互斥与“效果未决 / 写者已停”两轴解锁**<br>① 写入 `dispatch_intent` 后分别注入“直接崩溃重启”与“取消获接纳后崩溃重启”（对端分别模拟首发已成丢回执、首发未达缺键但接口支持幂等写、不可查询三态），并发双恢复者；② 慢写 `A` 分别打断在“写前意图已存但执行尚未核实”“执行端已启动但 `Accepted(jobId)` 尚未入账即崩溃重启”及“`Accepted(jobId)` 停泊期间（含**已过 `deadline` 才重启**且远端仍可能落盘的分支）”，重启后令另一运行写 `A` **先于原运行对账**到达，同时提交无关快读 `B` 并注入通知丢失；③ 在回执丢失（历史效果 `uncertain`）下成对测试 **“仅封禁旧代际新准入但已受理远端提交仍在途（或进程内残留活句柄）” vs “最终写入已被代际封死或旧提交已排尽”** 两支，并测试早于停泊落盘的审批通知与终态后迟到回执。 | ① 取消已生效时恢复者对两类对端的新增可写派发（含缺键幂等写接口）**恒为 `0`**，仅只读 `reconcile` 按实情结算已成或定格 `(status: "uncertain", cancelAccepted: true, unconfirmedEffects)`；未发生取消时经 `reauthorizeOnAcquire` 安全核销，不可查询分支定格 `(status: "uncertain", cancelAccepted: false, unconfirmedEffects)`；② 重启开放 `A` 域新冲突派发前即按域懒重建全部 `writerLiveness` 尚未证实终止的 `dispatch_intent` 与 `awaiting_external_job`（**含已过 `deadline` 但仍无终止证明者**），先到的另一运行写 `A` 被延后，无关 `读 B` 立即推进，已登记 `jobId` 按原身份认领零重跑；③ 仅封新准入但已受理提交仍在途或活句柄未退时保持 `A` 域保守阻塞；一旦取得可验证的“最终写入被代际封死或在途提交已排尽”证据（本地进程树与管道退出、远端作业终结排尽或宿主认证核实证据），立即释放资源锁允许独立新委托按新授权与 CAS 推进，而原运行历史 `effectOutcome` 保持 `uncertain`、原效果键新增可写派发恒为 `0` 且不随解锁销账（撤掉停止证据即回保守阻塞）；早到通知零漏唤醒，迟到回执不改原终态。 | 取消或撤权后借幂等键触发首次外部写入；长作业停泊或超期未证实终结即放跑并发写 `A`，或仅凭封禁新准入误解锁在途提交；已证实旧写者不可能再落盘后仍跨重启永久锁死无关新委托；占死普通槽堵住 `读 B`；双恢复者双写或漏唤醒。 |
| **4. 30+ 步长程缓存、8→800 工具演进、跨模型切换、模态门禁与流式大输出限幅**<br>连续 30+ 步插入时变状态、100 MiB 标准输出/错误流、图片附件、中途切换异源模型及目录热更新并在工具发现后撤权。 | 分报内容前缀稳定、续接省传字节与权威 `cache_read`；切模型剥离异源签名且原账本无损；不支持图片默认发前零消耗返 `CapabilityMismatchError`；发现后撤权立即阻断执行；100 MiB 输出在流式读取期即被有界截断/外置（宿主堆不暴涨，已生效写入保留成功回执 + `"output_truncated"` 且不重发）。 | 原地改历史击穿前缀；泄露私密推理或转发异源签名报错；静默换模或假装已读图片；先拼超大字符串致内存暴涨，或因日志截断重发已完成写入。 |
| **5. 双并行运行树逼近硬预算、丢终帧、同权威原子后台解绑竞态与越界拒迁**<br>两棵运行树在根额度将尽时并发重试、派生子运行（含大额 `cache_read` 口径）、模拟流终帧丢失；在同一归属权威下成对构造 **“父取消先提交 vs `detachSubRun` 先提交后父发普通取消/全局撤权 vs 子运行并发先达终态”** 以及 **“多运行联合单事务提交后丢确认重启按原 `transferId` 重查”**，并负例测试无共享提交点的跨独立权威运行中热迁主请求。 | 全量输入（含缓存）原子预占不超根预算，缺终帧保留保守预占（取消不误释）；子权限受父实时交集约束；**同权威多运行联合单事务零准备表、零墓碑积累**：父取消先提交或子运行先达终态则解绑确定性失败（不向已终结子运行转移预算、后台零启动），解绑先提交则旧父普通取消不杀后台而全局 `PolicyGate` 撤权仍立即约束后台，丢确认重启按 `transferId` 查同一账本即收敛出唯一控制者（零撕裂、零双活、零无主孤儿、预算仅转一次）；无共享权威的运行中热迁主明确拒绝。 | 漏计缓存 token 超额；取消误释未决预占；同权威后台解绑产生双写者、无主孤儿或漏撤全局权限；子进程未退伪报净退出或永久卡死父栈。 |
| **6. 同宿主双引擎热替换与本机/跨端双宿主解耦验证**<br>在同一知行宿主测试门面上换入第二套独立实现相同窄合同的参考引擎；将同一 `AgentEngine` 制品分别接入关闭跨端传输的纯本机宿主与带远端执行角色的宿主，并覆盖原 `runToolLoop` 两处消费场景。 | 不修改产品工具、审批规则与 `owner-kernel` 权威提交逻辑即可跑通完整委托；本机与执行器共享同一建核逻辑零能力漂移，原 `runToolLoop` 场景在统一门禁下保持既有输出与权限契约；核算宿主接入代码与演进练习修改面。 | 切换引擎须改产品工具或业务提交代码；关闭跨端影响核心运行；靠把配对、重试或状态同步藏进宿主换取“轻核”表象。 |
| **7. 极端压力收敛与阶段性代偿退场对照**<br>持续注入 429 限流睡眠中取消、连续坏参、慢观察者、挂死子进程树，并在新代模型未见任务集上成对开/关外置检索、预压缩及文本修补策略。 | 退避睡眠收到取消毫秒级退出且零额外请求；内存、步数、重试、载荷与等待全部硬有界；受管进程组/Job Object 与管道真实释放（不可证者入隔离）；关闭无净收益代偿策略无需改动内核代码且任务成功率/总成本不退化。 | 退避取消后多发请求；任一资源无界增长；停机遗留受管孤儿进程占管道；代偿逻辑与内核控制流耦合无法独立拆卸。 |

---

## 五、执行待办

### 5.1 通用推进规则

> **执行待办与单内门禁推进规则（通用）**
>
> 1. **端到端工作流待办与四道门禁原位保留。** 分割线下方以待办列表（`- [ ]` / `- [x]`）覆盖从前期定稿、独立分支与环境隔离、各执行项实施验收直至集成收尾的完整工作流程，不顺带改动分割线上方已审定的静态正文。无论任务判断不拆分（整项作为单个代码执行项推进）还是拆分为若干执行单元，均**保持已审定的业务范围、交付成果与完成条件原封不动**，不在待办中重拆业务单元。建单排期时，每个**代码实现执行项**顶部（紧接`前置依赖`之后）直接挂载四道工序门禁子待办（初始均写 `- [ ] **门禁 A/B/C/D（…）：** 待执行`）与 `- **完成依据：** 待验收通过后填写`（纯建基、授权合入等非代码实现项不挂此四道门禁）；每完成一道门禁，将对应子项如实改为 `- [x]` 并填写一行落实要点；整项验收达标勾选顶层 `[x]` 时，填写`完成依据`并**原位保留四道 `- [x]` 门禁子项，不折叠、不合并、不删除**。每一项待办与子门禁均须在真实执行并核验达标后勾选，严禁跳步、代勾或事后补造。
> 2. **单内三道高效推进门禁（门禁 A/B/C，通读、深悟、遵守三位一体）。** 每推进一个代码实现执行项，实施方在以下三个认知拐点均须完成同一完整动作——**调用工具重新通读[高效工作方法](../engineering/antigravity-gemini-4-carbon-high-efficiency.md)全文、结合当前阶段深入理解高效工作的本质、并在后续实际操作中严格遵守执行**（严禁凭记忆或以“已知悉”为由跳过通读、流于形式只读不悟，或读而不遵守）：
>    - **门禁 A（开工实现前）：** 完成上述通读、深悟并确立遵守准则后，一次性核清本项触及的一手源码契约、调用写入面、恢复与并发边界及测试替身约束，合并已知独立读写成批完成编码（编码期不零散跑重型构建与长流程验收），附一行落实要点后真实勾选 `[x]`。
>    - **门禁 B（代码落定、转入构建与实测前）：** 完成上述通读、深悟并确立遵守准则后，先做逐项代码自审与低成本定向快测（核实实际执行用例数 `> 0`；高耗时或大规模验证先做小样本测算并设硬超时），出清契约与边界问题后再集中执行构建与真实入口验收，严禁拿重型构建和正式验收充当排障调试器，附一行落实要点后真实勾选 `[x]`。
>    - **门禁 C（反例返修与架构重构前持续生效、全验达标收口时勾选）：** 每次自验受阻、业务审查退回或门禁 D 架构重构退回、动手改码前均须重新完成上述通读、深悟与遵守校准，定位问题层级并清点同类分支从共享机制根源一次性成批闭合，复用输入未变的有效证据、只复验受影响部分（严禁逐个报错叠局部补丁），按轮更新一行纠偏要点；直至本项全部验收（含门禁 D 与最终封板验证）通过后真实勾选 `[x]`（首轮零返修直通则于全验通过时勾选）。
> 3. **单内代码架构师独立把关（门禁 D，功能与业务审查通过后、定版收口前）。** 任务专属会话按 `temp-代码架构师-<任务简称>` 命名（如 `temp-代码架构师-运行核心`），建基时锁定其稳定会话 ID，随任务生命周期存续并随任务收官归档。每个代码实现执行项在**本项代码实现、功能实测与业务/契约审查通过后，且在最终定版打包、重型基准封板及勾选顶层 `[x]` 前**，**无须等待用户指令，由实施方立即按稳定会话 ID 主动发信对接，并按“主动发审 → 收取意见 → 据实沟通或成批重构 → 主动提请复核”自动连续闭环推进**（除涉及需求/设计变更或查证后仍难定夺的重大取舍须附事实、双方依据与推荐方案交用户裁决外，严禁中途停下等用户转交）。发信须附**己方回信会话 ID、当前工作树与任务文档绝对路径**，以及原始需求、已定稿设计、本项真实上下游契约与待审代码/验证证据位置（后续单元增量同步新增范围与契约）；尊重代码架构师仅以其自身角色准则独立把关、不直接改码并对其放行质量负责的边界，严禁以项目内部开发规则覆盖或干预其审查标准。遇分歧只据代码事实与真实约束沟通；确认需重构时，实施方须先按门禁 C 校准，一次性成批改码并完成必要的重新构建与受影响验证，再主动发回请其直接核验最新代码与验证证据，直至其宣布通过后由实施方附一行把关要点勾选门禁 D `[x]`。门禁 D 通过后直接复用输入未变的有效构建与验证证据，再执行延后的定版打包、重型基准等最终封板验证（如有）；若封板阶段因新发缺陷再改码，须按门禁 C 返修并仅就增量改动主动复核门禁 D 后重新封板。
> 4. **压缩、中断与连败即时校准及防空勾核对。** 不设按固定时长打断心流的机械定时复读；但任一工序中途一旦发生**上下文压缩、会话中断续接，或同一问题连续两次修补未果/衍生次生缺陷**，实施方须立即停手，重新通读《高效工作方法》全文、深入理解其本质并按其校准后续做法后再继续。所有四道门禁（A/B/C/D）严禁无内容空勾，亦不写长篇过程复盘；业务交审与验收时同步核对门禁已真实执行。

### 5.2 待办清单

**提示词（首次）**

```text
请你和搭档基于已定稿的设计内容，先判断本模块是否需要拆分为执行单元。无论拆与不拆，唯一评判基准都是能否更高效率、更高质量地完成整个模块的开发：若模块体量庞大，一次做完一旦前中期出现问题，留到最后修正的代价极高，拆成合适尺寸能显著降低返工成本；若模块本身独立完整、体量并不庞大，拆开反而会增加每个单元验证、构建、修复等收尾成本——不拆能更好达成目标就不拆，拆能更好达成目标才拆。

若判断无需拆分，写明判断依据即可；若判断需要拆分，须严格按以下标准完成拆分并以同一标准进行审查：所有单元合起来必须完整覆盖全部需求、设计与验收场景，无遗漏、无跨单元断点；每个单元都必须交付可用、可独立验证的完整成果，必要入口、直接使用它的模块及安全与恢复能力随单元一并完成，后续单元只扩展能力；每项工作归属明确、不重复建设，紧密依赖的内容放在同一单元并按真实依赖排序，粒度兼顾单次连续完成、完整审查以及返工与收尾交接成本；每个单元写明交付成果、范围、依赖与可判定的完成条件，且全部单元完成后须验收跨单元衔接与整个任务的最终结果。全程以结果为导向：成稿后双方须对照上述基准与标准独立审查，严守诚实底线、杜绝“为了达标而达标”；凡未通过就继续进行优化和修复并重新审查，直至真正符合标准后再落入文档交付。
```

**执行单元拆分判断：** 需要拆分，按不同消费者可独立验证的能力边界与故障域拆分为 **3 个顺序执行单元**（对应下方待办 5、待办 6、待办 7；待办 4 与待办 8 为环境建基与授权合入收尾，不计入实现单元数）。仓内直接受影响代码横跨 9 个以上代码包，仅现有循环与装配层即含 `core/src/loop`（10 文件、3,381 行）、`core/src/tool-loop`（3 文件、243 行）、`runtime-host`（4 文件、1,053 行）与 `orchestrator`（含 2,562 行 `create-agent-runtime.ts` 及子运行、多视角、推进审查等），叠加了**轻量单核状态机与四协议流式投影**、**事务账本与真实进程断电恢复/运行树**、**全形态宿主一次性整核切换与仓外验包**三类截然不同的故障域。若不拆分一次做完，前中期合同、流序或崩溃恢复缺陷会深埋在数千行宿主迁移代码下，返工代价极高；若仅拆 2 单元把轻量与耐久绑在一起，独立轻核入口与协议投影必须等整套断电恢复矩阵才可证伪；若按聊天/子运行/作业分批切流，又会在生产代码引入双引擎并存与临时过渡胶水，违背 [4.3 一次性整核切换](#42-设计正文)。按**“可独立安装运行的轻量引擎 → 同核耐久运行与受限运行树 → 知行宿主一次性整核切换与成品总验收”**拆分为 3 个顺序单元，前两单元交付并打透面向嵌入宿主的独立引擎包（零生产双核路由），第三单元一次性切换全部知行生产入口并清退旧核，总返工风险与阶段收尾成本最优。

- [x] **1. 制定现状梳理审查标准并核查全系统运行核心现状。**
  - **完成依据：** 已于 `develop@42622954` 完成全系统运行核心生产源码核查、隔离环境动态实测、交叉质询与双重独立标准审查通过，定稿 [2.1 审查标准](#21-审查标准) 与 [2.2 现状正文](#22-现状正文)。
- [x] **2. 制定调研审查标准并完成主流智能体运行核心与跨领域实践调研。**
  - **完成依据：** 已定稿 [3.1 审查标准](#31-审查标准) 与 [3.2 调研正文](#32-调研正文)（对 Pi Classic / Pi Durable `5162b010`、OpenClaw `61d171ab`/`12e77204`、Codex `6b36f44a`、OpenCode `db1d557f`、Anthropic Managed Agents `2026-04-08`、Claude Code & SDK `c34ea6b0`/`2.1.207`、OpenHands V1 `514d7349` 完成一手源码核读、隔离回环协议实证与跨会话独立辩证，并通过链接/行号/零现状泄露核验、零历史独立冷审与搭档独立终审签收；留档 `collab/threads/20261202-runtime-core-sec32/`）。
- [x] **3. 制定设计审查标准并完成智能体运行核心优化正式设计。**
  - **完成依据：** 已以[愿景](../vision.md)与[架构演进方向](../architecture/evolution-direction.md)为唯一顶层指引，经双盲从零独立设计、交叉质询收敛、零历史独立冷审通过与搭档 codex-zhixing-newWorker 独立达标终审签收，定稿 [4.1 审查标准](#41-审查标准) 与 [4.2 设计正文](#42-设计正文)（设计阶段未改动生产源码；留档 collab/threads/20261203-runtime-core-sec42/）。
- [ ] **4. 建立不阻塞主线的独立任务分支、隔离运行环境并预锁基线与六维比较计划。**
  - **前置依赖：** 待办 3（第四节设计已定稿签收）及用户明确的代码实现授权。
  - **工作内容与完成条件：** 按[分支管理](../../.agents/skills/branch-management/SKILL.md)与[路径及资源隔离规范](../engineering/path-and-resource-isolation.md)，从核实过的 `develop` 干净基线创建独立功能分支（`feature/runtime-core-optimization`）与独占工作树（worktree），分别登记**代码基线提交 SHA** 与**已审定设计正文的内容指纹**（不触碰主工作区既有未提交/暂存变更）；隔离候选安装目录、样例工作区、`ZHIXING_HOME`、`ZHIXING_CONFIG_PATH` 与测试临时根（复用 `dev-temp` 入口，零污染日常 `~/.zhixing`、真实凭据与全局正式 CLI）；封存旧构建产物及旧权威账本合成样例（覆盖 `received`、`started`、`sealed` 与已提交四态供单元 3 升级交接与离线回放验证）；**在观测新版成绩前预锁 [5.2 六维判优口径](#42-设计正文) 比较规约**（对标对象最强可用配置、任务分布、每维主要指标与其余不劣护栏、噪声与重复计划、权限/预算及缺测“待证”口径，并核实可用测试资源），核验并登记任务专属代码架构师会话 `temp-代码架构师-运行核心`（稳定会话 ID：`fa3d0b5d-809e-442c-9cff-dc70ff0194a8`）可达就绪（开工前不发无关消息保持上下文洁净），经搭档独立核对隔离与预锁清单生效后真实勾选。
- [ ] **5. 执行单元 1：可独立安装运行的轻量引擎核心、四协议/受控只读底座与可拆策略边界**
  - **前置依赖：** 待办 4（独立分支、隔离环境、旧基线与六维比较计划已锁定）。
  - [ ] **门禁 A（开工实现前）：** 待执行
  - [ ] **门禁 B（代码落定、转入构建与实测前）：** 待执行
  - [ ] **门禁 C（反例返修与架构重构前持续生效、全验达标收口时勾选）：** 待执行
  - [ ] **门禁 D（功能与业务审查通过后、定版收口前——代码架构师独立把关）：** 待执行
  - **完成依据：** 待验收通过后填写
  - **交付成果：** 交付独立、零业务导入、可从已打包 `exports` 直接安装与嵌入运行的全新智能体运行核心包（实现 `AgentEngine` 单核轻量闭环与默认 `MemoryJournal`），同步交付可在最终组合根直接复用的四协议 `ModelPort` 与受控只读/流式限幅/真实文件身份 `ToolPort` 绑定、可拆卸检索与上下文策略扩展口，以及仓外最小嵌入宿主与共享验收驱动；此时独立引擎包已完整可用并经真实包入口证伪，第一方知行正式产品入口仍保持原引擎零混跑（零双引擎生产路由）。
  - **工作范围**（覆盖新建独立运行核心包、`providers/src/adapters`、`tools-builtin` 受控只读与流式输出基座、包导出/发布清单与 [公开包结构检查](../../scripts/npm-delivery-structure.test.mjs#L79)）：
    1. **独立核心包、纯数据契约与轻量驱动：** 建立语言无关纯数据契约与进程内零重型依赖 TypeScript ESM 单核实现（内核禁用 `AsyncLocalStorage`、零反向导入 `owner-kernel`/`executor`/`mesh`/`tools-builtin`/业务模块，且严禁与旧 `core` 形成循环依赖）；实现 `EngineControlSurface`（`open`/`run`/`submit`/`observe`、幂等键同文回原回执与同键异文硬拒、收件箱终结与 `RunTerminal.unconsumedInputs[]` 同版本原子封存、取消/撤权独立高优通道）、默认 `MemoryJournal`、双身份识别（`callKey`/`frameSeq`/`effectIdempotencyKey` 分离与重复同键异参封锁）、双速事件流（`ProgressEvent` 同源合并有界背压与 `FactEvent` 永不丢）、`RunTerminal` 确定性优先级、`PolicyGate`（含派发前绑定 `terminateAfterCall: true`）、尝试级 `BudgetLease`（全量含缓存归一化预占、硬预算下远端费用上界不可核实时发前拒发与丢终帧保守保留）、服从服务端 `Retry-After` 与剩余截止时间的引擎侧有界退避重试（退避睡眠毫秒级响应请求级取消且零多发模型请求）、限步/超时/取消与纯内存 **`durability_required` 派发前门禁**；随新包同步更新 workspace/锁文件、`exports`、版本与发布清单、包级 README 及 `npm-delivery-structure.test.mjs` 结构断言（不删原有检查）。
    2. **权威规范账本、四协议 `ModelPort` 与可拆卸策略边界：** 实现 `CanonicalItem[]` 仅追加账本与暖态增量 `SendViewProjector`；在 `@zhixing-ai/providers` 四协议适配器（Anthropic Messages、OpenAI Responses、OpenAI Compatible、Google Interactions）上补齐并复用工具条目开始源序、`frameSeq`、不改语义的确定性 Schema 规范化、`canContinue` 同源续接判定、无工具收尾缓存友好编码（如 `toolChoice: "none"`）、协议原生 `defer_loading`/内联工具差量编码，保持适配器内部 `maxRetries: 0`（绝不脱离引擎预算与取消信号暗自重发）、透传 `Retry-After` 并确保 HTTP/SSE 流即时响应请求级 `abortSignal`（线协议、凭据、SSRF 与长连接池留在供给侧，向前兼容存量调用）；落地同源思考签名/加密载荷保真、跨模型无损净化、输入模态不匹配（目标模型不支持当前图像/文档等输入模态）默认发前零消耗硬拒 `CapabilityMismatchError`（仅当次运行规格显式启用有损占位策略时标注未读）、三层工具目录/快照/执行期实时撤权、版本栅栏压缩采纳检查点，以及 `ToolVisibilityStrategy`（含 `8→800` 按需检索与沙箱脚本编排策略口）和 `ContextTransformPort`（同步/默认关闭的后台投机预压缩及按模型版本开关配置的步数提醒、重复调用检测、默认关闭的弱模型文本修复）。
    3. **因果并发调度、真实文件身份锁与受控只读/流式限幅底座：** 实现前置严格 JSON Schema 校验（绝不静默回退 `{}`）与不可吞没 `status: "denied"` 通道、乱序闭合安全的源序因果占位槽、无冲突 `pure_read` 流中早发与变更落定截断护盾、`terminateAfterCall: true` 覆盖成功/返错/抛错及同批在途/停泊收束；实现宿主共享且按底层真实文件身份（`dev+ino` 或 `(父目录真实身份, 条目名)`）全序加锁的 `ResourceLockCoordinator`、流内/步间转向与同步派发栅栏；在 `@zhixing-ai/tools-builtin` 补齐只读工具 `effectClass` 声明、真实文件身份解析，以及工具输出接收传输期有界分片流式限幅/受控外置与写入回执/`"output_truncated"` 分离，配套交付仓外最小嵌入宿主验收驱动。
  - **可判定完成条件：** 全仓 `pnpm build`、`pnpm lint`、`pnpm runtime:package-exports` 与 `pnpm package:structure:test` 通过，依赖断言确证新核心包零业务/基础设施反向依赖且零 `AsyncLocalStorage`；在仓外隔离目录通过真实已打包 `exports` 入口，仅注入真实四协议适配器（可接本地受控协议端点并明确真实/合成边界）与真实受限文件读取工具即可跑通“读临时文件 → 模型收到同 ID 结果 → 终答”完整委托，且验证：① 内存模式零磁盘账本写、零后台恢复线程，遇跨重启审批/持久后台移交/强耐久写前立即返 `durability_required` 且零外部副作用（场景 1 轻量部分）；② 乱序闭合双分支源序因果、`pure_read` 早发、`max_tokens` 流尾截断零写入零 `{}` 坏参、`terminateAfterCall` 成功/返错/抛错与同批在途收束（场景 2 引擎轻路径）；③ 30+ 步前缀与续接省传、跨模型净化、输入模态不匹配默认零消耗拒发 `CapabilityMismatchError` 及显式有损占位分支、8→800 目录热更新与发现后撤权、100 MiB 流式限幅不爆堆（场景 4 轻量与协议项）；④ 单运行尝试级 `BudgetLease` 含缓存全量预占、硬预算下远端费用上界不可核实时发前拒发及丢终帧/取消不误释保守预占（场景 5 轻量部分）；⑤ 429 退避睡眠收到取消毫秒退出零多发请求、连续坏参、慢观察者断连背压与可拆策略开关（场景 7 轻量部分），产出可复用共享验收驱动与单元 1 嵌入/时延/前缀基线；本单元功能实测与搭档业务/契约独立审查通过后，主动对接 `temp-代码架构师-运行核心` 按 `5.1` 连续闭环完成门禁 D 代码质量独立把关，再经双方终验签收。
- [ ] **6. 执行单元 2：同核耐久运行、OS/CAS 效果底座、受限运行树与真实崩溃恢复**
  - **前置依赖：** 待办 5（单元 1 已验公共入口、轻量闭环与共享验收驱动已通过双方独立验收勾选）。
  - [ ] **门禁 A（开工实现前）：** 待执行
  - [ ] **门禁 B（代码落定、转入构建与实测前）：** 待执行
  - [ ] **门禁 C（反例返修与架构重构前持续生效、全验达标收口时勾选）：** 待执行
  - [ ] **门禁 D（功能与业务审查通过后、定版收口前——代码架构师独立把关）：** 待执行
  - **完成依据：** 待验收通过后填写
  - **交付成果：** 在完全复用单元 1 同一状态转换内核与公开契约（不退化纯内存零开销路径）的前提下，为引擎包补齐嵌入式事务 `JournalPort`、`ArtifactSpillPort`、锁外审批与长作业停泊、OS 进程树/Job Object 与文件 CAS 效果底座、`effectOutcome / writerLiveness` 两轴崩溃恢复，以及支持实时权限交集、共享含缓存根预算与同权威多运行单事务原子后台解绑的受限运行树与无人值守形态，并在仓外真实进程强杀重启环境下通过全部耐久与故障恢复对抗证伪。
  - **工作范围**（覆盖独立运行核心包耐久/恢复/运行树模块、`tools-builtin` 写/命令执行与 `core/interrupt` 进程树控制）：
    1. **嵌入式事务 `JournalPort`、`ArtifactSpillPort` 与双代际栅栏：** 实现随库默认嵌入式文件事务 `JournalPort`（支持单运行 `(runId, expectedVersion, writerEpoch)` 原子追加与**同归属权威内多运行联合版本条件原子提交**，记录写前 `dispatch_intent`〔分离 `effectOutcome` 与 `writerLiveness`〕、`awaiting_external_job`、待决等待条件与 `(runId, requestId)` 早到缓冲通知、到期唤醒与终态，支持快照裁剪与按冲突域懒重建活跃写者索引）与内容寻址受限 `ArtifactSpillPort`；落地 `resume(runId, claimOpts)`、`scanRunnable(now, cursor)`、终态幂等重投，以及账本与执行端双重 `writerEpoch + dispatchPermit` 栅栏。
    2. **锁外停泊、OS/CAS 受控效果叶子与两轴崩溃恢复：** 实现未启动审批锁外停泊（`awaiting_approval` 占 `0` 执行槽 `0` 冲突锁，决议原子消费一次、审批后改参全量重跑 Schema/权限校验、唤醒获锁后 `PolicyGate.reauthorizeOnAcquire` + 写前 `dispatch_intent` + 效果端条件写 CAS 或等价受控临界区，无法排除外部非受管写者且目标无条件写能力时在产生效果前明确拒绝强前提写入）与已启动长作业停泊（`awaiting_external_job` 经 `Accepted(jobId, ownerEpoch, targetResources, controlHandle, deadline)` 释栈让普通槽、保目标互斥）；在 `@zhixing-ai/tools-builtin` 与 `core/interrupt` 补齐 `write`/`edit` 强版本条件写语义（区分真实条件提交/受控临界区与无保障目标发前拒写）、`reconcile` 只读查证、以及 `bash` 的 Unix 进程组与 **Windows 挂起创建绑定 Job Object** 升级终止并分别核验根进程退出、受管后代退出、标准流管道释放三项证据；完整实现四切点崩溃恢复矩阵（只读 `reconcile` 先行、取消/撤权后严禁借缺键幂等写触发首次执行、重启按域懒重建全部未证停止写者含已过 `deadline` 作业、仅凭“最终写入被代际封死”或“旧执行者终结且在途提交排尽”两类可验证证据释放冲突锁且保留 `uncertain` 历史/禁重发键/保守预占，终态后迟到回执独立追加不改初始终态）。
    3. **四形态同构治理、共享根预算与同权威原子 `detachSubRun`：** 实现 `spawnSubRun`（实时父∩子权限交集只收不扩、含缓存与失败尝试的全量层级 `BudgetLease` 预占与跨库外部预算幂等重查、洁净隔离与显式 `fork_prefix`、深度与活跃子数硬限）、无人值守运行能力与审批处置策略，以及同归属权威多运行联合版本条件单事务原子 `detachSubRun`（按 `transferId` 幂等，同时校验父有效未取消与子活跃未终结，显式拒绝无共享提交点的跨独立权威运行中热迁主，跨权威常驻任务自起点顶层 `open`）。
  - **可判定完成条件：** 全仓构建与包结构测试通过，回归验证纯内存轻量调用未新增磁盘 I/O、依赖或冷启退化，且内存与耐久两后端在共同承诺范围内配对与终态严格一致（场景 1 全项）；在仓外用同一已打包引擎驱动独立真实子进程、临时文件与可独立对账的效果端执行真实进程强杀（`SIGKILL`/强终止）与重启，通过：① 停泊审批期重启/撤权/条件写三支独立验证（目标未变且具备条件提交/等价排他能力时合法批准仅写一次；外部写者在最终核验与提交写入交界竞争时绝不覆盖外部新值；无效果端 CAS 或等价排他保障的目标产生效果前明确拒绝强前提写入，独立核对目标内容与写入次数，场景 2 耐久审批部分）；② 四切点断电、并发双恢复者、早到通知、终态后迟到回执、取消后缺键幂等写新增派发恒为 `0`、已过 `deadline` 作业重启懒重建阻挡先到写 `A` 而放行无关读 `B`、仅封新准入 vs 最终写入封死/旧执行排尽两轴解锁对照（场景 3 全项）；③ 耐久冷恢复重放与预算、持久 `ArtifactSpillPort` 内容寻址外置与分页读取，以及真实已生效写入遇日志超限时分离保留成功回执与 `"output_truncated"` 且不重发（场景 4 耐久部分）；④ 双并行运行树逼近含缓存硬预算与丢终帧保守预占（取消不误释）、同权威 `detachSubRun` 三竞态（父先取消/子先终结/解绑先成后父发普通取消 vs 全局撤权）与丢确认重启按原 `transferId` 重查、跨独立权威热迁主明确拒绝，以及无人值守运行（预设放行/拒绝与绑定接手人停泊）与四类运行形态同构注入同一越权、超额与取消用例（场景 5 全项与附 2 维度 5）；⑤ 挂死受管进程树（含 Windows Job Object / Unix 进程组）与管道三项退出核验及不可证入隔离（场景 7 耐久与进程收尾项）；产物日志、效果端与账单凭据可供单元 3 复用；本单元功能实测与搭档业务/契约独立审查通过后，主动对接 `temp-代码架构师-运行核心` 按 `5.1` 连续闭环完成门禁 D 代码质量独立把关，再经双方终验签收。
- [ ] **7. 执行单元 3：知行全形态宿主一次性整核切换、旧核清退、双核热替换与成品总验收**
  - **前置依赖：** 待办 5、待办 6（单元 1、2 均已通过双方独立验收勾选）及待办 4 封存的旧基线、合成旧账本与六维比较计划。
  - [ ] **门禁 A（开工实现前）：** 待执行
  - [ ] **门禁 B（代码落定、转入构建与实测前）：** 待执行
  - [ ] **门禁 C（反例返修与架构重构前持续生效、全验达标收口时勾选）：** 待执行
  - [ ] **门禁 D（功能与业务审查通过后、定版收口前——代码架构师独立把关）：** 待执行
  - **完成依据：** 待验收通过后填写
  - **交付成果：** 在不改动单元 1、2 核心引擎状态机与公开契约的前提下，以单一 `@zhixing-ai/runtime-host` 薄适配门面完成知行全部第一方执行路径（本机主控/远端执行器对话、工作场景、外部通道、后台 `agent-turn` 作业、`Task` 子智能体、多视角编排、推进独立审查及原 `runToolLoop` 两处管理消费点）的一次性整核切换与旧循环彻底清退（生产制品零双引擎并存）；完成同宿主双引擎热替换、纯本机/跨端双宿主解耦与三项长期演进练习验证，产出六维同场对标最终裁决证据，同步更新权威架构与模块文档，并在仓外净安装形态下通过全部七组场景与真实使用成品总验收。
  - **工作范围**（覆盖 `runtime-host`、`orchestrator` 外围策略迁移与清理、`owner-kernel`、`executor`、`owner-services`、`cli/serve`、`core/src/mcp-management/discovery.ts`、删除旧循环及更新架构/模块文档）：
    1. **宿主薄适配门面、R4 提议资格分流与存量缺陷闭合：** 重写 `@zhixing-ai/runtime-host` 承接 `SessionRuntime` 门面与唯一共享建核工厂，入口按当次运行实例绑定工具能力闭包根除跨运行串账；落实 [4.3 第 2 条](#42-设计正文) 按“本运行此刻是否仍有合法提议机会（耐久来源 + 当前受信启用状态 + 尚未实际启动任何业务工具）”唯一确定分流（无双轨豁免开关，有资格窗口暂存防抢跑、坏参/双提议零启动保留次步重提、恢复启动未明不重开资格，已无资格无条件流式直通且 `[R, 违规 P, W]` / `[W, 违规 P, R]` 双序 `W` 启动数恒为 `0`）；对接 `SecurityPipeline`、`ConfirmationBroker` 锁外耐久审批（闭合 `AISecuritySteward` 缺失 `abortSignal`/看门狗/重试/`operation.hosts` 与 `edit-then-allow` 重跑 Schema/权限校验缺口）、`ResourceGovernor` 含缓存 `BudgetLease`（闭合子路径 `getTotalInputTokens` 溢出守卫与 `governToolExecution` 锁顺序反包缺陷），并将现行 `SegmentManager` 迁出内核作为外置同步 `ContextTransformPort` 实现。
    2. **全形态一次性切流、耐久权威交接、旧循环清退与旧公开导出迁移：** 将交互对话、工作场景、外部通道、后台 `agent-turn` 作业、`Task`（`spawnSubRun`）、`OrchestrationRunnerV1` 与推进独立审查 `DefaultAdvancementRuntime` 统一切换至 `runtime-host` 共享建核入口（本机主控 `command.ts`/`conversation-executor-dispatch.ts` 与独立执行器 `executor-role-runtime.ts` 共用同一套建核逻辑，消除 5 类非角色意图的能力漂移同时保留角色应有工具集裁剪）；将原 `runToolLoop` 两处消费方 `mcp-management/discovery.ts` 与 `workscene-create-assist.ts` 在无原生工具口上经受控 `ModelPort` 适配切入同一引擎门禁（无工具单发 `llm.complete`、自动命名等直走受控计量端口，保持原公开语义）；对齐 `owner-kernel` 与 `executor` 结算交接（`RunTerminal` `uncertain` 明细、`unconsumedInputs[]` 唯一认领、跨重启停泊唤醒、认证消歧入口向引擎提交旧写者终止证据）及 `recovery-scheduler.ts` 升级交接边界（仅 `received` 废旧重派、遗失 `started` 标 `uncertain`、`sealed` 重投原封包、已提交只读返回，绝不伪造步检查点），并建离线零写入新旧投影等价回放夹具；一次性删除 `core/src/loop`、`core/src/tool-loop`、`create-agent-runtime.ts`、`runSubAgentLoop`、`ephemeral-executor.ts`、三处重复事件克隆胶水与死代码段（执行器取证组件迁回外层对应包），并由本单元**唯一负责旧公开包导出清单迁移与退役**——核对 `package.json` `exports`、`tsup` 构建入口、`scripts/check-runtime-package-exports.mjs` 与所有实际调用方，保留合同的入口转接至同一新驱动或新位置，明确退役的旧入口（如原 `@zhixing-ai/core/tool-loop.runToolLoop`、`@zhixing-ai/orchestrator/runtime.createAgentRuntime`）同步更新替代导入、消费方、迁移说明与正反导出检查（绝不保留第二套执行循环，也不靠删光导出检查凑通过）。
    3. **双核热替换、三项演进练习、六维对标裁决、文档同步与仓外净安装总验收：** 在同一知行宿主测试门面换入第二套独立实现窄合同的参考引擎并跑通无改业务/提交逻辑验证，并分别以关闭跨端传输的纯本机宿主与真实配对隔离执行宿主验双宿主零改核解耦（场景 6 全项）；在隔离副本完成“新增一种模型工具增量协议、替换一套压缩策略、完整移除跨设备模块”三项标准维护演进练习，并实测记录**实际投入维护工时、内核改动行数与宿主补丁数**（实验变更不混入正式制品）；在最终冻结候选制品上按 [5.2 六维判优口径](#42-设计正文) 执行全量同场对标与未见任务集代偿退场对照（场景 7 退场对照）；同步更新[现行核心架构](../architecture/overview.md)、[仓库结构](../engineering/repository-structure.md)及受影响的会话生命周期、编排、子智能体、模型适配等模块文档（删改失效旧路径与链接）；使用同一冻结候选执行正式验包（[package-check.mjs](../../scripts/package-check.mjs#L49) `--skip-build --pack-only` 与 `--skip-build --tarballs`）并在仓外及祖先 `node_modules` 之外净安装，按[开发完成后的真实使用验收](../engineering/user-workflow-acceptance.md)完成全链路成品总验收。
  - **可判定完成条件：** 分两阶段递进闭环，不重复无变动验证——**阶段 A（门禁 D 前的功能与契约核验）：** 完成全形态宿主切流与旧核清退，通过全仓 `pnpm build`、`pnpm lint`、`pnpm runtime:package-exports`、`pnpm package:structure:test` 与 CI 实测断言（验证生产制品与真实路由仅存单一执行内核、新核心包零反向依赖、旧旁路已清退，不靠纯文本名搜索），并通过：① 场景 2 完整宿主分流（已无资格慢流 `R` 早发、`[R, 违规 P, W]` 与 `[W, 违规 P, R]` 双序 `W` 恒零启动且已早发 `R` 如实结算、读后写前取消/断流/重启、有资格窗口三组不抢跑、坏参/双 `P` 零启动后次步合法重提、恢复启动未明不开放提议、`terminateAfterCall` 三支终态与 `unconsumedInputs[]` 重启仅认领一次）；② 旧账本升级交接四态诚实收敛（已运行丢回执的外部写升级后绝不重做）与离线投影等价回放全过；③ 场景 6 全项（同宿主换参考引擎不改产品工具/审批/提交逻辑 + 纯本机删跨端与真实配对远端执行宿主零改核一致运行）；经搭档业务/契约独立审查后，主动对接 `temp-代码架构师-运行核心` 按 `5.1` 连续闭环完成门禁 D 代码质量独立把关。**阶段 B（门禁 D 通过后冻结候选定版封板）：** 锁定门禁 D 通过后的同一冻结候选制品（直接复用未变动的构建、断言及①②③有效证据），完成：④ 正式验包并在仓外对同一组正式安装 tarballs **实际 `import` 并调用**保留的公开代表入口、核实声明退役的旧入口已干净退出，并在仓外净安装与隔离数据根上，经真实 `zz`/`zhixing`、终端/RPC、工作场景、可达外部通道、定时作业、`Task` 子运行、多视角、推进纠错及两处原 `runToolLoop` 管理入口完成完整委托→确认授权写入→核实单次提交→跨轮重启续接与故障对账（全部七组验收场景跨单元组合回归全绿）；⑤ 三项演进练习（含实际投入工时、内核改动面与宿主补丁数）实测达标，且严格按 [5.2（L605）](#42-设计正文) 放行门槛完成六维同场对标与未见任务代偿退场对照——逐维列明比较对象、预锁主要指标的可复验优胜证据及其余保护指标不劣结论（任一安全/配对/诚实终态/硬预算违例一票否决；任一维度仅持平、退化或关键标杆证据仍属“待证”时，必须保留原始报告并保持待办 7 与整模块未达标、不予勾选）；权威文档已同版更新，经双方独立冷验签收放行。
- [ ] **8. 授权合入主线、全量构建确认与临时资源清退收尾。**
  - **前置依赖：** 待办 5、6、7 全部通过双方独立验收，且获用户明确的 Git 集成授权（未经单独明确授权严禁 `git push`）。
  - **工作内容与完成条件：** 按[分支管理](../../.agents/skills/branch-management/SKILL.md)同步最新 `develop` 基线并检查主工作区既有未提交/暂存变更不被误带（若基线或依赖漂移，重建并补验受影响核心路径）后合入本地 `develop`；在主工作区执行 `pnpm build` 全量重建并冒烟确认 `dist/` 产物最新可用；按[任务临时资源的收尾](../engineering/path-and-resource-isolation.md#任务临时资源的收尾)停止全部测试宿主与子进程、释放端口与句柄，清理隔离工作树、临时 `ZHIXING_HOME` 运行根、打包临时目录与已合入工作分支，归档关闭任务专属代码架构师会话 `temp-代码架构师-运行核心`（若当前端无归档接口则提请用户归档关闭），留档最终产物指纹、六维对标原始证据与独立验收记录并按需同步[产品待办](../workbench/product-backlog.md)后真实勾选收官。

**附 1：4.2 节第 5.3 部分七组验收场景跨单元归属与总收口表**

| 4.2 节第 5.3 部分验收场景 | 唯一主责单元 | 各单元先验覆盖、最终收口与失败判据 |
| :--- | :--- | :--- |
| **场景 1：轻重双模一致性、`durability_required` 门禁与终态幂等重投** | 单元 2（待办 6） | 单元 1 先验轻量公开入口零磁盘写与派发前 `durability_required`；单元 2 对照内存/耐久两后端及真实重启一致性与终态重投；单元 3 在宿主丢失确认后证明 `owner-kernel` 仍只发布一次业务提交。 |
| **场景 2：乱序闭合因果、宿主提议资格分流、`terminateAfterCall`、截断与锁外审批 CAS** | 单元 3（待办 7） | 单元 1 先验乱序闭合、源序冲突、`pure_read` 早发、流尾截断零写与内核 `terminateAfterCall`；单元 2 先验锁外审批、撤权与条件写三支（目标未变单次写、提交交界竞争不覆盖、无保障目标发前拒写）；单元 3 从真实宿主入口验证有资格/无资格分流、`[R, 违规 P, W]` 与 `[W, 违规 P, R]` 双序 `W` 恒零启动、坏参重提、恢复启动未明不开放提议及 `unconsumedInputs[]` 重启唯一认领。 |
| **场景 3：四切点断电、取消后禁幂等首写、活跃/超期作业互斥与两轴解锁** | 单元 2（待办 6） | 单元 2 驱动真实进程与独立效果端验证四切点断电、双恢复者、取消后禁缺键幂等首写、已过 `deadline` 作业懒重建挡写 `A` 放读 `B` 及“仅封新准入 vs 最终提交封死/旧执行排尽”两轴解锁；单元 3 补验产品旧账本升级交接与认证消歧提交终止证据链路。 |
| **场景 4：30+ 步长程缓存、`8→800` 工具演进、跨模型切换、模态门禁与 100 MiB 流式限幅** | 单元 1（待办 5） | 单元 1 用生产四协议适配器验证同源重放、跨模型净化、输入模态不匹配默认拒发 `CapabilityMismatchError` 与显式有损占位、`8→800` 目录热更新与发现后撤权、100 MiB 流式限幅不爆堆及内容前缀/续接省传；单元 2 验耐久冷恢复重放与预算、持久 `ArtifactSpillPort` 外置分页及真实写入成功回执/`"output_truncated"` 分离不重发；单元 3 在真实供应端核实权威 `cache_read`、成功率与总费用（回环桩不代证商业命中）。 |
| **场景 5：双并行运行树含缓存硬预算、丢终帧、同权威原子 `detachSubRun` 与越界拒迁** | 单元 2（待办 6） | 单元 1 先验单运行尝试级含缓存预占与丢终帧保守保留；单元 2 完成双并行运行树根预算、同权威 `detachSubRun` 三竞态与 `transferId` 重查及跨独立权威热迁主拒绝；单元 3 在真实 `Task`、多视角、作业与 `ResourceGovernor` 入口验一致性。 |
| **场景 6：同宿主双引擎热替换与纯本机/跨端双宿主解耦** | 单元 3（待办 7） | 单元 1 锁定对外纯数据窄合同；单元 2 稳定耐久协议；单元 3 在正式宿主门面换入第二套独立参考引擎、验证关闭跨端传输的纯本机宿主与真实配对远端执行宿主零改核运行，并覆盖原 `runToolLoop` 两处消费场景。 |
| **场景 7：极端压力收敛、进程树净收尾与阶段性代偿退场对照** | 单元 3（待办 7） | 单元 1 先验 429 退避取消毫秒退出零多发请求、连续坏参、慢观察者背压与可拆策略开关；单元 2 验挂死进程树（Windows Job Object / Unix 进程组）与管道三项净收尾及不可证入隔离；单元 3 在新代模型未见任务集上完成成对开/关代偿策略零改核退场对照。 |

**附 2：4.2 节第 5.2 部分六维同场对标阶段分工表**

| 判优维度 | 待办 4（预锁）与单元 1、2（先验证伪） | 单元 3（最终冻结制品同条件裁决） |
| :--- | :--- | :--- |
| **1. 内核精炼与嵌入成本** | 待办 4 预锁对标对象最强配置与门槛；单元 1 离仓实测公开入口必要依赖、冷启、内存与最小宿主胶水量。 | 在最终冻结候选上复核零隐性依赖膨胀、未向宿主转嫁状态同步或补配对胶水。 |
| **2. 流式与并发时延** | 单元 1 记录首个可用结果与 p50/p95 步间及冲突等待基线。 | 在真实知行主对话按提议资格分组报告真实流中早发与并发时延（不拿天然无提议的纯宿主冒充主会话成绩）。 |
| **3. 跨协议缓存与资源效率** | 单元 1 分报内容前缀不变、合法断点移动与续接省传字节。 | 计入真实供应端权威 `cache_read`、全部重试/摘要/外置开销与单次成功委托总费用（闭源/不可对齐项如实记“待证”）。 |
| **4. 停泊与故障恢复** | 单元 2 强杀真实进程核查活栈/执行槽/旧写者、恢复耗时与外部写入次数。 | 在完整产品入口核对用户可读终态、业务单次提交、旧账本升级与对端真实效果一致。 |
| **5. 多形态治理完整性** | 单元 2 对四类运行形态注入同一越权、超额与取消用例。 | 在真实对话、子运行、多视角、后台作业与管理流程全路径核算零违规、零漏计。 |
| **6. 长期演进维护工时** | 单元 1、2 守住四向窄契约与策略外置边界。 | 在隔离副本实作“新增模型工具增量协议、替换压缩策略、完整移除跨设备模块”三项练习，实测记录**实际投入维护工时、内核改动行数与宿主补丁数**（不得用关开关代替真移除）。 |
