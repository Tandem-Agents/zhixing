# 工具体系架构

工具把模型意图连接到实际操作。工具协议描述输入、结果与操作特征；产品领域拥有业务事实，执行管线负责准入、安全和执行约束，Host 选择具体实现。不能以工具名的允许列表代替操作级安全，也不能让用户承担系统内部的正确性责任。

## 一、设计取舍

| 选择 | 理由与边界 |
|---|---|
| 按操作与上下文判断权限，而非只判断能否使用某个工具 | 同一 Bash 或网络工具的不同操作风险不同；授权必须约束实际对象和作用域。旧 `capabilities[] / SecurityContext` 方案不是当前接口，不能据此预建另一套授权模型 |
| 工具协议与执行环境分离 | 不为本地、隔离或远程环境复制业务实现；安全与设备执行由外部边界负责。远程部署不天然等于沙箱，旧六级隔离光谱不是当前已交付功能 |
| 在用户意图范围内应用信任 | 避免反复确认，也不以执行次数无限扩大权限；上下文隔离和不可绕过的安全底线必须保留。具体信任规则归安全模块，不在工具内另建一套 |
| 统一消费工具合同，保留来源边界 | builtin、MCP、Task 进入同一模型工具消费与安全执行路径，但来源、装配和生命周期不同；不以统一为由建设插件平台或万能注册中心 |
| 结果有界、失败隔离 | 单个工具输出不能无界占用模型窗口，单工具失败应能反馈模型而非摧毁整轮。中断和未知副作用不能伪装成普通成功 |

容器隔离不是所有部署环境都具备的前提；全面自动放行无法约束危险操作，逐次机械确认又会造成疲劳。工具安全须在实际操作边界内兼顾风险与使用成本，不把安全责任交回用户自行承担。

## 二、当前装配与责任

`AgentRoleProfile.enabledTools → 宿主提供工具实现 → assembleSession 合并工具和安全策略 → createBuiltinToolPort 绑定工具 → AgentEngine 调度`

- `tools-builtin/src/factories.ts` 是 builtin 实现表；运行档决定启用集合。Host 的 `kernel-tool-implementation.ts` 查表并验证返回名称，注入技能领域端口和网络代理，返回工具及有限默认权限规则贡献。
- `assembleSession` 消费实现端口，合并 `extraTools`，派生权限参数提取器与边界快照；Task 在后续装配。MCP 接入职责见 [MCP 架构](../mcp/architecture.md)，不把其连接管理塞进工具工厂。
- Task 只允许委派受限工具。由受信的父级工具与子运行允许范围共同约束，每次实际操作仍须经过授权。详见[子 Agent 架构](../subagents/architecture.md)。
- Kernel 负责智能执行；Host 持有具体基础设施。技能写入等业务工具通过领域应用处理事实，工具包装不成为第二业务 owner。
- 产品在新运行装配时获取能力快照。独立引擎允许宿主为后续模型步更新目录，已冻结的调用仍要复核当前授权和工具版本。

[内置工具工厂](../../../packages/tools-builtin/src/factories.ts)提供下列实现。[默认主运行](../../../packages/orchestrator/src/profile/default-profiles.ts)有授权工作区时选用除旧版兼容项外的全部内置工具。没有工作区时，从表中只选用 `web_fetch`、`skill_read` 和 `skill_save`。实际可用范围还受宿主装配与授权约束。

| 工具 | 职责 | 安全接入特点 |
|---|---|---|
| `read / glob / grep` | 文件读取、路径查找、内容搜索 | 文件系统专项分类；只读不等于绕过受保护资源规则 |
| `write / edit` | 全量写入、局部替换 | 文件系统专项分类，权限参数为 `path` |
| `bash` | 命令执行 | Shell 专项分类，权限参数为 `command` |
| `skill_read / skill_save` | 分页读取技能包、保存技能 | 主运行的读取可能记录用户技能使用情况，两者均为 `stateful_local`。仅限系统技能的专用读取才声明 `pure_read` |
| `skill_admit` | 从本地路径接入外部技能包 | 以 `path` 校验候选位置，独立审查与发布授权分别核对 |
| `skill_materialize` | 把包内单个附属资源写入已授权工作区 | `stateful_local` 文件写入，以 `path` 验权。`expectedVersion` 取自 `skill_read` 返回的 `packageVersion`，默认不覆盖已有文件 |
| `load_skill / save_skill / admit_skill` | 旧版兼容工厂 | 仍需绑定相应的技能目录应用，沿用工具安全检查 |
| `web_fetch` | 获取已知 URL，可选模型提炼 | `network/egress` 声明，权限参数为 `url`。按 `external` 调度，不可流中早发 |

技能的读取、暂存和提交见[技能架构](../skills/architecture.md)。`schedule`、[`task_list`](../conversation/task-list.md) 由业务侧提供，Task 由编排器装配。文件搜索见 [grep](grep.md)。

## 三、工具合同与执行

`ToolDefinition` 承载名称、输入 schema、调用实现及元数据。`boundaries` 描述跨越资源边界，`permissionArgumentKey` 指定规则匹配参数，`systemPromptHints` 说明工具使用方式；提示词不是授权机制。接入规则见[权限集成](permission-integration.md)。

[工具适配器](../../../packages/tools-builtin/src/tool-port.ts)将 `ToolDefinition` 转成 `EngineToolSpec`，绑定作用类型、冲突域、资源键和实际执行环境。未声明的效果按 `external` 处理，缺少冲突域时使用 `*`。只为无外部可见副作用的操作声明 `pure_read`。

引擎按模型源序占位。完整且通过 Schema 校验的无冲突纯读，在授权和宿主放行后可流中启动。变更及效果不明的操作等待完整响应。调度同时受在先冲突、可用执行槽与权限约束。确认等待释放普通槽和未启动调用的锁，获准后重新加锁验权。详见[权限集成](permission-integration.md)。

- 文件操作按真实目标关联冲突。强版本前提须由效果端覆盖最终提交。默认设置下，已有文件在 POSIX 上缺少排他写入保证会拒绝强条件写。Windows 上也要满足目标支持、共享方式与版本检查。遇版本变化先重新读取并确认。
- 结果完成后即可报告进展，模型按原调用顺序收到配对。未注册、参数错误、拒批和已知失败可反馈模型。写入后失去回执时按原身份查证，不能证明结果就保留未决，同批尚未开始的变更不再启动。
- 模型内联结果有字节上限。截断提示、完整原件和已完成的效果是不同事实。只在原件确已保存、结果已提交且仍获授权时，才可[按页取回](../agent-engine/README.md#读取已提交的工具原件)。

可选能力须有明确缺省语义：WebFetch 缺少提炼能力可以返回原文；技能应用等必要装配缺失则应拒绝构造，不能统一称为“缺什么都降级”。

## 四、工具直接反馈

`turnId`、投递目标和可选 `commitToUser` 由执行上下文承接；工具直接掌握执行结果，可以报告自己已完成的事实，无需等待模型重新推断。只应在反馈确实成立后设置 `committedToUser`，供模型避免重复叙述。无反馈通道时仍返回正常工具结果供模型表达。

该机制不替代效果权威、可靠投递或因果排序，也不保证省去一次模型调用。当前 schedule 不主动发送 commitment；取舍与现状以 [Outbox 专题](../delivery/outbox.md#六工具直接反馈的取舍)为准。

## 五、实现入口

- [协议与元数据](../../../packages/core/src/types/tools.ts)、[因果调度](../../../packages/agent-engine/src/scheduler.ts)、[效果执行](../../../packages/agent-engine/src/tool-invocation-pipeline.ts)
- [builtin 工厂](../../../packages/tools-builtin/src/factories.ts)、[Host 实现选择](../../../packages/cli/src/runtime/kernel-tool-implementation.ts)
- [运行体装配](../../../packages/orchestrator/src/runtime/session-services.ts)、[安全执行包装](../../../packages/orchestrator/src/security/secure-executor.ts)
- [WebFetch](web-fetch.md)、[轻量工具循环](lightweight-tool-loop.md)：分别负责具体抓取工具与程序发起的小任务循环，不重复定义本合同。
