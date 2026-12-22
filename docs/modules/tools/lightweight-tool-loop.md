# 轻量工具循环

## 定位与取舍

`runTextActions` 让程序用只提供文本完成的模型做有限步工具任务。宿主把每次 JSON 决定转换成 `AgentEngine` 的调用提议或最终答案。引擎统一处理 Schema、授权、调度、重试和取消。

### 与其他 LLM 使用形态的关系

| 形态 | 发起方式 | 模型轮次与工具来源 | 运行职责与适用边界 |
|---|---|---|---|
| 单发文本调用（`callText`／宿主 `llm.complete`） | 程序提交明确的文本任务 | 单次模型完成，不调度工具 | 独立文本判断或生成，不自行推进多步工具任务 |
| 主对话运行循环 | 产品用例提交对话输入，宿主启动运行 | 多轮；工具由运行配置与装配决定 | 持续对话与任务执行，接入权限、确认、上下文、运行提交及会话恢复链 |
| Task 子 Agent | 主 Agent 通过 Task 工具委派子任务 | 多轮；从父工具集中按子 Agent profile 筛选 | 复用完整 Agent 循环，受父子生命周期、权限、资源与结果回收约束，不等同于独立用户会话 |
| 轻量工具循环（本原语） | 程序给定目标、工具和结果合同 | 多轮，每轮至多一个工具；工具由场景显式注入 | 有限的小型工具任务；框架负责调度，场景负责业务校验、确认与实际效果，不自行管理会话历史、压缩或运行提交 |

只需一次文本判断时用单发调用；需要有限工具步骤与结构化结果时用本原语；需要完整 Agent 执行与会话责任时用主循环，由主 Agent 委派的子任务走 Task。工具由场景注入，不使用完整 `ToolDefinition` 的执行上下文；这不是绕过安全规则的理由，副作用必须由场景在真实执行前保护。

核心原则是把事实约束与模型判断分开。模型负责搜索策略、相关性和何时收尾，程序执行工具并回灌真实返回；最终内容是否有依据，必须由场景验证，不能仅靠提示词保证。约束无依据的编造，不用硬编码流程穷举搜索与判断策略，使有真实材料支持的判断能够受益于模型能力提升。真实返回也不等于外部内容可信，不能将工具文本提升为程序权限或事实权威。

## 合同与职责

从 `@zhixing-ai/runtime-host/text-actions` 导入 `runTextActions(spec, deps, signal?)`。下列类型从 `@zhixing-ai/core/types` 导入。业务包可依赖 `RunTextActions` 函数类型，由宿主注入实现。

| 合同 | 责任 |
|---|---|
| `TextAction` | 唯一名称、描述、输入 Schema 与 `run(input, signal)`。只有确实只读的操作才标记 `readOnly`，需要确认时提供 `confirm(input, signal)` |
| `TextActionRequest<R>` | `goal`、`tools`、`maxRounds` 和 `parseFinal` |
| `TextCompletion` | 注入 `complete` 或同时提供 `consumeComplete`，后者在受控调用内消费响应 |
| `parseFinal` | 校验业务结果，返回通过或拒绝理由；拒绝回灌下一轮，不能把模型自行声明当作验证 |
| `onProgress` | 报告轮次及 deciding/calling；文案由场景翻译，同步回调异常被忽略，不影响循环 |

工具执行与 `parseFinal` 可共享场景私有状态：工具积累实际获取的数据，最终校验只接受其中允许的项。框架负责调度和纠错，不内置候选包名、目录、工作场景等业务规则。

## 当前执行与终态

每轮请求由目标、工具描述及 Schema、JSON 决策格式和此前历史组成。模型输出 `{"call":{"tool":"名称","input":{}}}` 或 `{"final":...}`；框架用 core 的 `extractJsonObject` 提取 JSON。当前同时出现两者时优先 final，不是严格互斥校验。

1. 每次模型请求占用一轮，包括格式修正和最终结果被拒后的重试。每轮至多调用一个工具，只有形如对象的输入才形成提议。工具名和参数经引擎检查，错误可反馈给模型。
2. 提供 `confirm` 的工具在参数校验后等待确认，票据限时五分钟，仅在当前进程有效。场景负责核对真实目标和保护单次写入。用户拒绝、超时或取消均不授权执行。
3. `parseFinal` 通过后返回 `{ kind: "done", result, rounds }`。轮数耗尽返回 `exhausted`，调用故障返回 `error`。调用记录、结果和纠错信息逐条截取前 4,000 个字符，超长加截断标记。轮数不能代替整次任务的 token 和时长限制。

## 取消与副作用

外部 signal 经宿主转为取消命令，模型、确认和工具也接收关联信号。依赖可能仍在收尾，取消不撤销已发生的效果。变更工具抛错时停止后续尝试。检查 `TextActionOutcome<R>` 的 `error` 分支，若 `uncertain: true`，先到业务端核实，不能盲目再写。

## 当前消费者

- **MCP 搜索引导**：CLI 配置命令将 main 角色的宿主 `llmComplete` 注入 `mcp-discovery`。场景工具维护真实搜索结果集合，`parseChoices` 拒绝不在集合中的包名及超过五项的候选；这不证明模型写出的摘要和推荐理由都正确。选择后的配置提取由另一阶段处理，不由通用循环完成。业务正文见 [MCP 接入与管理](../mcp/onboarding-and-management.md)。
- **工作场景智能创建**：终端应用将 main 角色的宿主文本调用注入 `runWorksceneCreateAssist`。场景负责澄清、创建前确认、已创建结果保护及取消处理，真实写入走工作场景用例；不是另一个常驻 Agent。业务正文见[工作场景管理](../workscene/management.md)。

模型角色与连接规则见[模型角色](../providers/model-roles.md)。

## 实现与核对入口

- [文本适配](../../../packages/runtime-host/src/text-actions.ts)、[合同](../../../packages/core/src/types/text-actions.ts)、[直接测试](../../../packages/runtime-host/src/text-actions.test.ts)
- [MCP 场景](../../../packages/core/src/mcp-management/discovery.ts)、[配置命令接线](../../../packages/cli/src/runtime/configuration-application.ts)。
- [工作场景创建](../../../packages/cli/src/runtime/workscene-create-assist.ts)、[终端接线](../../../packages/cli/src/terminal/application.ts)。场景测试另负责事实集合、确认、取消和已完成副作用的处理，不能只用循环 mock 证明业务安全。
