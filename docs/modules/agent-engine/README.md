# AgentEngine 与知行宿主

**在应用里嵌入运行核心**，只需安装 `@zhixing-ai/agent-engine`，按[随包示例](../../../packages/agent-engine/README.md)运行一次只读工具。**升级知行**请按[用户指南](../../../packages/cli/README.md#升级与卸载)停止旧版本并保留运行数据。已有程序先按下表调整导入。继续使用知行的模型、工具或会话服务时，选择同批版本的配套包。

## 迁移公开接口

包名均在 `@zhixing-ai/` 下。只使用 `package.json` 的 `exports`，源码路径用于定位实现。

| 原用法 | 现在的入口与做法 |
|---|---|
| `core/loop` 的 `runAgentLoop`、`drainAgentLoop` | 从 `agent-engine` 导入 `createAgentEngine`。以 `modelPort` 建立引擎，传入 `EngineRunSpec`。只需结果时用 `run(spec)`，需要控制时用 `open(runId, spec, inputId)`。从 `observe` 读事件，用 `submit` 提交命令，由句柄的 `waitForTerminal()` 取终态 |
| 直接用 `streamLLMCall`、`executeToolCalls` 或中断清理函数 | 将协议适配为 `ModelPort`，将工具注册为 `EngineToolSpec`。由引擎配对并结算。单次无工具调用可以用 `core/types` 的 `collectModelCompletion` |
| `core/loop` 的输入、展示和运行记录 | `core/types` 导出 `RunInputPort`、`AgentYield`、`AgentResult`、`RunResult`、`COMMITMENT_SIGNAL`、`stripPresentationFromAgentYield`、`buildRunRecord`、`deriveToolCalls`、`userMessageOf`、`finalAssistantMessageOf` 及 `projectMessagesForSendView` 等消息投影函数。这些用于知行的产品适配，独立引擎直接消费 `RunTerminal` |
| 追加式上下文、测试模型 | `core/context` 导出 `AppendOnlyTurnContextState` 和 `createAppendOnlyTurnContextState`。`MockLLMProvider`、`mockTextProvider` 和 `mockSequenceProvider` 从 `core/test-support/mock-provider` 导入，只用于测试 |
| `core/tool-loop` 的 `runToolLoop` | 从 `runtime-host/text-actions` 导入 `runTextActions`。规格、执行函数和结果类型改用 `core/types` 的 `TextActionRequest`、`RunTextActions` 和 `TextActionOutcome`。按[文本适配合同](../tools/lightweight-tool-loop.md)声明真正的只读查询和交互确认 |
| `orchestrator/runtime` 的 `createAgentRuntime` | 使用同入口的 `assembleSession` 和 `SessionServicesOptions`，提供 `execution`。知行宿主用 `runtime-host` 的 `RuntimeHost` 汇集会话和作业投影。`orchestrator/subagent` 的 `runChildAgent` 同样接收注入的执行能力 |
| `orchestrator/security` 的 `createSecureExecuteTool` | 使用 `createToolSecurity` 和 `ToolSecurityOptions`。将评估、用户确认和实际执行接到[宿主工具端口](../../../packages/runtime-host/src/host-tools.ts)，保留执行前复验 |

旧循环的参数、内部状态、流生成器与清理结果没有逐项兼容入口。消息投影、工具进展和业务提交分别消费下述事实，迁移后应移除自行重试、补配对和跨账本复制运行状态的代码。

## 一次运行如何完成

[会话工厂](../../../packages/cli/src/serve/session-host.ts)在本机与独立执行器上使用同一套[运行适配](../../../packages/cli/src/runtime/engine-adapters.ts)。`createRuntimeExecution` 接受模型、工具和运行存储等端口，返回 `RuntimeExecution`。替换执行实现时，`ExecutionPorts.createEngine` 接收含 `modelPort` 的 `CreateAgentEngineOptions`，返回 `EngineControlSurface`。会话、指派授权和业务提交仍由原宿主处理。

| 谁提供事实 | 引擎据此做什么 |
|---|---|
| `providers` 的 `createProviderModelPort` 将模型连接适配成帧流 | 依据规范历史构造[发送视图](../providers/architecture.md)，按调用源序占位，区分参数片段、完整提议、用量和终帧 |
| `tools-builtin` 的 `createBuiltinToolPort` 绑定工具实现、资源定位和回执 | 检查 Schema 和资源冲突，调度[符合条件的调用](../tools/architecture.md)。完成进展可以先后到达，回模按原调用配对 |
| 宿主提供 `PolicyGate`、确认桥与预算 | 检查授权与时限，按尝试预留、结算或撤回费用。需要确认时保存票据并让出普通执行槽，收到决定后重新核对授权和目标 |
| `JournalPort` 提供版本、写者代际和事务 | 接纳输入、控制和派发意图，记录结算、停泊及终态。接手时从检查点和增量恢复，旧写者不能继续提交新进展 |

[运行驱动](../../../packages/runtime-host/src/engine-driver.ts)使用同一引擎处理打开、接手和唤醒。引擎内的[尝试](../../../packages/agent-engine/src/attempt-state.ts)、[调用](../../../packages/agent-engine/src/attempt-actions.ts)与[作业](../../../packages/agent-engine/src/job-actions.ts)判断按已提交事实决定下一步。模型展示分片不逐条写入耐久账本。带游标的事实可追读，显示进度可能合并或丢失。最终应检查 `status`、`settlements`、`unconfirmedEffects` 和 `unconsumedInputs`。迟到的证据追加对账，不改写已封存终态。

### 知行在引擎外决定什么

- **会话与作业。** 终端、RPC、程序和消息通道向会话 owner 提交输入。执行器按指派装配会话实例。[输入适配](../../../packages/runtime-host/src/engine-input.ts)按原身份交付补充输入。已消费输入、消息、用量、未消费输入及暂存的业务操作交回对应所有者。会话提交后才物化[历史和窗口](../conversation/persistence.md)。定时智能体作业向调度权威提交，不写入用户对话。消息外发另按投递回执确认。
- **推进提议。** [宿主策略](../../../packages/runtime-host/src/engine-session.ts)只在原运行启用了推进且能确定此前没有工具实际启动时保留提议机会。此时延后释放可执行提议，展示继续。唯一合法的 `propose_advancement` 排除同批其余调用，并在自身结算后结束运行。若提议违规，尚未启动的同批调用一律拒绝。没有提议资格时可提前启动合格纯读，随后出现的违规提议不能抹掉已发生的读取或放行写入。
- **子任务与审查。** [Task 和编排节点](../subagents/architecture.md)按父级授权缩小能力和预算。推进审查只向模型开放判决工具，取证由 `orchestrator/advancement` 的 `ExecutorEvidenceHandler` 在引擎外处理。MCP 发现与场景创建由文本适配器向同一引擎提出调用。摘要、分类等窄用途单发模型请求不另起工具循环。
- **可替换策略。** 知行在[窗口服务](../context/architecture.md)中准备切段方案，在引擎采纳后激活。独立包的工具检索、声明式批处理和上下文变换由宿主显式装配。工具可见性不授予执行权。

## 重启和旧账交接

先停止旧版本准入。由原始签名指派的 `runtimeContract` 判断能否启动新引擎。新件声明 `agent-engine/v1`，旧件缺失声明，未知值拒绝。[验签与重投](../../../packages/core/src/protocol/assignment.ts)不得为旧件补签新版声明。会话和作业都按原执行器账本取证，设备失联时保留原责任。

| 可信记录 | 唯一下一步 |
|---|---|
| 已接收 `received` | 旧件不得启动。先取得未启动且原指派已作废的证明，未取消的工作再按新尝试分配新号、租约和权限。新件可在有效授权下按原号继续启动 |
| 已启动 `started` | [执行器账本](../../../packages/executor/src/ledger/execution-control.ts)在启动时绑定原指派、输入和引擎身份。核对绑定、租约与权限后才能接手原运行。旧件遗失执行现场或无法确认既有写入时保留 `uncertain`，不能从日志拼出新检查点或另起任务重做 |
| 已封包 `sealed` | 只重投原结果束。若仅引擎已封存，则从原终态交付结果并完成封包，不再调用模型或工具 |
| 已提交 `committed` | 读取原提交，必要时重建派生视图。丢失确认不能触发二次业务执行 |

未决效果优先于取消。写者仍可能改动目标时，即使已经归还普通执行槽也要保持冲突保护。只有最终写入已被封住，或写者已终止且在途提交排尽，才可解除保护。核实写者停止与认定历史结果是两项独立操作。参见[中断与收尾](../interruption/architecture.md)。

## 读取已提交的工具原件

使用已认证、仍有权访问原运行的当前接入面调用 [`session.toolOutput`](../../../packages/server/src/rpc/methods/conversation-status.ts)。对话的 `run` 使用原始 `{ execution: "conversation", conversationId, runId, ownerEpoch }`，作业用 `{ execution: "job", taskId, jobRunId, anchorEpoch }`。

1. 先发 `{ run, index }`。`index` 从零开始，按已发布原件顺序计数。返回 `count`、`toolUseId` 与 `spillRef`。
2. 使用同一 `run` 和 `index`，加上 `page: { ref: spillRef, offset: 0, limit: 65536 }`。将 `base64` 解码为字节，按实际字节数推进 `offset`，读到 `totalBytes` 后核对 `sha256`。每页最多 64 KiB。
3. [当前所有者](../../../packages/cli/src/serve/committed-tool-output.ts)按原提交校验引用并向原执行端申请读取。文本中的编号不授予权限。原件未完整保存、过期、权限失效或执行端不可达时，保留明确的不可用结果，避免为取回输出重做动作。
