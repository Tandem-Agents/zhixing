# 插件系统

> 类型：模块开发

## 一、需求与目标

个人智能体除提供稳固可靠的内置核心能力外，还需要一套成体系的**插件系统（Plugin System）**，让用户与智能体能够在已发布的产品中按自身需求与偏好便捷接入、管理插件，乃至在使用过程中即时生成、装配与替换插件并直接生效。与无边界改写核心的“全盘插件化”不同，知行的核心底座须保持稳固受控以保障安全、稳定与持久可靠，插件则在隔离可控的外层运行，扩展与定制系统而不波及核心。

知行此前虽在架构方向上提出过内外分层构想，并在个别模块做过局部动态机制，但始终没有清晰的插件概念定义，更未形成成体系的插件系统。这些零散机制实际能做到什么、止步于哪里，以及知行的插件概念与边界究竟应如何界定，均有待全面核清与系统设计。

为此，本任务不预设具体的覆盖范围、承载形态或沿用既有局部实现：先摸清知行现有相关能力的真实现状与边界，再深入研究业界一流插件体系的核心原理、能力边界与体验取舍；最终以宏观[愿景](../vision.md)和[架构演进方向](../architecture/evolution-direction.md)作为唯一顶层指引，倒推审视[现行核心架构](../architecture/overview.md)与现有代码，贯通架构、系统、功能、产品与用户体验，打造世界一流、卓越且经得起时间检验的插件系统。

---

## 二、系统现状

### 2.1 审查标准

> **现状梳理审查标准（定稿）**
>
> 1. **全貌查清，定性准确。** 以脱离知行源码仓的已发布产品态为基准，覆盖整个系统的相关入口、宿主运行底座与底层模块实现，明确回答知行当前是否已具备插件系统或相近能力，以及实际具备到什么程度。分别写明哪些动态扩展或定制机制可直接运行、哪些受特定类型、会话或设备条件限制（含间接旁路）、哪些仅在宿主编译期静态装配，不拿局部专项模块冒充完整插件系统，不把内部接口或类型名混作对外开放能力，也不把仓库开发协作工具或未实现的文档设想混作现有产品能力。
> 2. **架构、用法与止步边界讲透。** 如实呈现相关机制的现行架构结构、模块职责与配置及运行生效方式（区分进程内即时生效、新窗口或新运行体生效与宿主排空重装），并从用户管理入口与智能体运行期入口两侧，说清接入、配置、启停、更新、恢复、卸载及运行中现场生成挂载的适用条件、权限与凭据隔离边界、实际处理结果及受限止步点，同步交代多设备角色与不同对话及后台运行路径下的实际差异；确实没有的部分直接指明缺位事实，使现有全貌与能力边界一目了然。
> 3. **证据扎实，核心无盲区。** 关键判断均须有明确版本的生产源码依据：判定某项能力可用，须核实从入口校验、配置与凭据落盘、宿主装配到运行消费的真实调用链；单条路径受限，须指出具体拦截或止步位置；全系统不具备，须说明已核查的相关范围与依据。仅靠读码无法确定的运行表现须在隔离环境下对构建产物补充实际验证，不凭接口名称、未接线函数或文档描述推定可用；结论严格对应证据覆盖范围，影响核心判断的事实必须查实，不留“待实测”空白。
> 4. **结构清晰，精炼自足。** 围绕能力实质、生效边界与双侧实际用法组织内容，不按源码目录或历史演进堆砌流水账，不混入无关模块细节；同一事实只在一处写清，不在现状梳理中预设未来插件范围、预写后续设计方案或未调研前的差距定论。表述直达核心、准确凝练、独立自足，读者仅凭正文即可零歧义掌握知行当前的真实状况。
>
> 以上四项须同时满足，共同构成现状梳理的优秀通过标准；有充分依据确认相关概念缺位、能力缺失或受限，同样符合本标准。

### 2.2 现状正文

#### 现状总览

以下结论基于 `develop@524a93f3` 的生产源码与隔离环境下对已发布形态构建产物（`packages/*/dist`）的实测核查。

在脱离知行源码仓的已发布产品态下，**知行当前没有统一的“插件（Plugin）”概念或成体系的插件系统，CLI 与交互终端均无通用的插件安装、管理或卸载入口**。全系统与动态扩展、内容定制及运行期组装相关的路径，按实际运行边界分为四类：

1. **特定类型或条件下可运行的四条独立动态支线**：① **受管通道扩展**，具备独立子进程生命周期外壳，但生产接线与校验器硬锁死单一消息通道 `channel` 类型，随包仅内置飞书单一种子；② **外部 MCP 工具客户端**，支持连接 `stdio` 与 `Streamable HTTP` 工具服务，且在绑定值班主控本机授权工作区的耐久工作场景中，存在“由智能体现场编写零依赖本地 `stdio` 脚本并经确认续接挂载工具”的受限间接旁路；③ **纯文本技能与分层工作约定**，支持纯 UTF-8 文本方法包的保存、安全准入、跨机同步及 `ZHIXING.md` 约定注入，不含任何可执行代码能力；④ **固定四协议内的模型供给动态配置**，支持签名模型目录热更新与连接配置本机窄激活。
2. **仅在编译期或宿主启动期静态装配的内部接缝**：宿主主进程模块加载、运行体生命周期与逐轮上下文接缝、内置工具表与子运行白名单、领域接口、CLI 命令树与本地斜杠命令及终端界面组件均静态锁定，无对外运行期插拔入口。
3. **受多设备角色与运行路径门控收束的边界**：按 `anchor`（值班主控）、`executor`（执行端）与纯 `surface`（仅转发界面与确认，不运行智能体）分工，并在 `main`、`workscene`、`channel`、`local-*`、`ephemeral` 定时作业及 `sub-agent / orchestration-node` 间严格分级裁剪可用入口与写权限。
4. **非产品现有能力（明确排除）**：仓库内的 `.agents/skills/*`、`collab/*` 仅供开发本仓库时使用，不进入 `dist/` 发布包；仓内历史文档（如 `AE-001` 早期构想、`autonomous-channel-integration.md` 远期展望及 `research/insights/06-plugin-architecture` 空提纲）提及的多类型扩展或前端组件插拔设想均未落入生产代码，不构成现有产品能力。

#### 1. 宿主运行底座与四类专项动态支线

已发布的核心宿主（`ApplicationHost`）采用静态组件图装配。会话执行层采用**“投影句柄短期缓存判权 + 按指派一次性运行体执行”**机制：主控耐久会话与执行端本机 `local-*` 会话两侧的 `ConversationManager` 均短期缓存会话投影句柄（`60s` 宽限 / `30m` 空闲回收），用于在派发前读取 `executionProfile()` 冻结当轮可用工具清单；实际运行模型循环时，两侧均通过 `assignmentRuntimeFactory` **按每次轮次指派（Assignment）新建一次性 `AgentRuntime` 实例并在轮末销毁**——单轮内多次模型调用锁定字节前缀，而下一轮新指派构造运行体时即重读最新 `ZHIXING.md` 与技能目录索引，无需手动清空或压缩窗口。主控在 `mcp_connect` 激活新服务时会调用 `invalidateRuntimeProjections()` 使后续指派立即感知新工具；`LocalConversationOwner` 未接此失效通知，在活跃缓存期内沿用旧 `executionProfile()`。四条动态支线各自的架构隔离、双侧全生命周期、生效方式与止步点如下：

##### （1）受管通道扩展（`@zhixing-ai/core/extensions` + `Channel` 类型绑定）

- **架构职责与隔离边界：**
  - **权威状态机与自动回退恢复**：`ExtensionApplication` 在主控 `AuthorityCommitLog` 的 `"extensions"` 流上维护实例状态（`stopped | starting | running | blocked`、代际 `generation`、启用意图 `intentRevision`、排他账号键 `exclusiveKey`）与操作状态（`preparing → configuration → verifying → ready | blocked | cancelled`），支持首次准备（`prepare`）、同实例换版（`update`）与报障修复（`repair`）；换版与修复在 `previous` 中冻结原生效绑定，试运行验证受阻或取消时自动回退原绑定而不回滚业务事实。宿主重启时，值班 `anchor` 经 `ManagedExtensions.resume()` 按权威账本自动恢复拉起已启用实例（缺失本地制品时仅对匹配 SHA-256 的随包 `feishu` 种子自动回填，自制扩展若丢失本机制品则置 `blocked`）。
  - **不可变制品与无执行静态校验**：`ExtensionArtifacts` 按入口字节 SHA-256 将单一 `.mjs` 落盘于 `<ZHIXING_HOME>/extensions/artifacts/<digest>/<entry>`；`ExtensionCandidates` 归档完整 `candidate.json`（总长 `≤ 24 MiB`、`code ≤ 16 MiB`，必填 `kind: "existing" | "authored"`、非空 `revision`、无凭据且无查询串/锚点的 `https://` `provenance.url`、禁含 `.env* / credentials.json / node_modules` 的 `sources` 源码与 `build` 说明；若含 `package.json` 依赖须锁定精确 `x.y.z` 版本并附锁文件）。入库前 `validateBundledModule` 以 `acorn` 解析 ESM AST 拦截一切非 Node.js 内置模块（`!isBuiltin`）的 `import / require`，并另起空环境 `node --check --input-type=module` 子进程做零执行语法检查。
  - **受管子进程与凭据隔离**：`ManagedExtensions` 仅在当前值班 `anchor`（`isOwner()`）以 `child_process.fork`（仅白名单透传基础系统变量，隔离宿主模型密钥与全局配置）启动独立 Node 24 子进程，经版本 `1` 双工 IPC 驱动（请求超时显式标 `uncertain`，异常崩溃按 `1s / 2s / 4s` 退避重试 3 次，耗尽标 `recoveryExhausted: true` 并自动转入 `repair`）。**该子进程（及下文本地 `stdio` MCP 子进程）无操作系统级权限沙箱，直接继承宿主机当前系统用户的完整文件读写、网络出站与派生进程权限。** 通道凭据存于本机加密 `SecretStore`（`SecretRef.kind = "channel"`，编辑态字段 `credentials.channels`），经 `ChannelConfiguration` 生成不可变投影按最小字段下发。
- **双侧全生命周期与生效方式：**
  - **用户管理入口**：公开 RPC 仅暴露 `extensions.list / set-enabled` 及限本机回环的 `local-setup / apply-configuration / refresh`。用户仅能在完整交互终端（`chromeOnlyVisibility`）打开 `/config`“消息通道”分区录入凭据与切换启停：单独修改通道配置与凭据时，保存后经 `applyExtensionConfiguration` **进程内原地启停或重拉目标通道子进程生效，不排空重启宿主、不断开其他通道**（若与网络等非模型域混合保存则等待活跃轮次后整机排空重装）；新接入或更换身份字段须由本人在外部 APP 发送挑战码并回复确认，经 `ChannelVerification` 双向实证后才置 `admission.ready = true`。**用户侧无安装新扩展包、更新扩展代码、触发报障修复或卸载清理的面板/命令入口。**
  - **智能体运行期入口**：提供 `extension`（`guide / prepare / update / repair / status / cancel / disable`）及依赖授权工作区的 `extension_connect`（强制本人确认并核对工作区路径与摘要）、`extension_source`（导出归档源码供排障，不含凭据）与只读 `extension_validate`。发布包虽带有 `dist/extension-kit/`（含离线 `validate.mjs`），但生产运行期 `extensionKitDirectory` 零引用、不暴露宿主机物理安装路径；智能体调 `extension(action: "guide")` 获取指引后，从随包 `system:外部能力接入` 内嵌同源 `kit/*` 资源按需读取并用 `skill_materialize` 物化 SDK 至已授权工作区，编写打包单文件 `.mjs` 构造 `candidate.json`（如需第三方包须由用户工作区自备打包工具预先静态打入），经 `extension_validate` 校验后调 `extension_connect` 完成新接入、同实例 `update` 或 `repair`，并由 `ExtensionContinuation` 在阶段流转时唤醒原对话引导用户去 `/config` 填密验证。
- **受限止步点：**
  1. **生产接线与校验层硬锁死单一 `channel`（`contract: 1`）**：虽内核 `validateExtensionManifest` 允许任意小写 `type` 标识符（实测 `type: "tool"` 可过清单语法校验），但宿主仅在 `setupChannels` 装配唯一 `createChannelTypeBinding`，配置与凭据绑死 `config.messaging` 与 `SecretStore` `"channel"`，随包 `manifest.schema.json` 写死 `"type": { "const": "channel" }`，`validateCandidatePayload`（`extension_validate` 与离线 `validate.mjs` 共用）无条件调用 `channelDeclaration`——实测任何非 `"channel"` 候选均直接报 `Unsupported Channel contract` 拒绝。
  2. **无现成包直装入口，且生命周期缺卸载清理（`remove / uninstall`）**：不支持从本地目录、压缩包、npm 或 Git 直接安装扩展；实例仅能 `disable` 停用，无法从权威账本、制品目录与 `SecretStore` 中彻底移除。
  3. **现场自写亦强绑外部无参 `https://` 来源地址**：即使 `provenance.kind: "authored"`，`validateExtensionCandidate` 仍强制要求无查询串与锚点的 `https://` 文档或仓库 URL（实测 `http://localhost/...` 直接被拒）。
  4. **单实例仅承载单个通道进程**：仅能通过 `serveChannelExtension` 收发通道事件与注册 `/channels/<id>/...` 回调路由。

依据：[扩展合同](../../packages/core/src/extensions/contracts.ts)、[扩展管理应用](../../packages/core/src/extensions/application.ts)、[候选校验与归档](../../packages/core/src/extensions/candidate.ts)、[制品存储](../../packages/core/src/extensions/artifacts.ts)、[接入协调器](../../packages/core/src/extensions/onboarding.ts)、[受管运行时](../../packages/core/src/extensions/runtime.ts)、[子进程与 IPC](../../packages/core/src/extensions/process.ts)、[Channel 声明](../../packages/core/src/channels/extension.ts)、[Channel 子进程 SDK](../../packages/core/src/channels/extension-worker.ts)、[Channel 宿主装配](../../packages/cli/src/serve/channels.ts)、[Channel 类型绑定](../../packages/cli/src/runtime/extensions/channel-binding.ts)、[Channel 配置投影](../../packages/cli/src/runtime/extensions/channel-configuration.ts)、[本人双向验证](../../packages/cli/src/runtime/extensions/channel-verification.ts)、[候选校验器](../../packages/cli/src/runtime/extensions/validate-candidate.ts)、[随包清单 Schema](../../packages/cli/src/runtime/extensions/manifest.schema.json)、[扩展模型工具](../../packages/cli/src/serve/extension-tools.ts)、[扩展续接](../../packages/cli/src/serve/extension-continuation.ts)、[扩展 RPC](../../packages/server/src/rpc/methods/extensions.ts)、[配置保存与分流生效](../../packages/cli/src/runtime/configuration-application.ts)。

##### （2）外部工具协议接入与本地脚本受限旁路：MCP（`@zhixing-ai/mcp` + `McpManagementApplication`）

- **架构职责与隔离边界：** 作为 MCP Client 连接外部 `stdio`（清理动态链接器与解释器注入变量）与 `Streamable HTTP`（注入 `@zhixing-ai/network` 防 SSRF `createSafeFetch`）服务。连接定义与密钥分存本设备 `config.jsonc`（`mcp.servers`）与 `SecretStore`（`credentials.mcp`）并按最小投影注入环境或请求头，按单设备独立维护、不随主控跨机同步；启动失败或运行中断连由 `McpHub` 按 `1s → 30s` 指数退避在后台自动重连恢复。工具映射为 `mcp__<serverId>__<tool>`（全名 `≤ 64` 字符），统一纳入 `SecurityPipeline` 的 `external-service` 边界（仅 `annotations.readOnlyHint === true` 标为免确认并发 `query`，其余均为需确认串行 `invoke`）。
- **双侧全生命周期与生效方式：**
  - **用户管理入口**：交互终端 `/mcp` 面板（`chromeOnlyVisibility`）新建向导支持选择内置预设、输入公开 HTTP URL、输入含空格完整本地 `stdio` 命令（`resolveMcpSetup` 确定性拆分，不调模型）或输入裸包名经 npm 搜索与 `main` 模型提取配置，以及补填待办凭据；已接入服务的详情页**仅提供启用/停用（`ACTION_TOGGLE`）与完整移除（`ACTION_REMOVE`，成对清除公开配置与凭据）两项操作，不支持原位修改已有服务的命令、URL 或凭据**（变更须移除后重加或手改配置文件）。在 `/mcp` 保存任何变更均等待当前活跃轮次结束后调用 `requestHostReload`，**执行整机宿主排空停机与重连重建生效**。
  - **智能体运行期入口（含本地 `stdio` 脚本旁路）**：提供只读 `mcp_discover`（`search / source / presets / status / pending`）与申请接入的 `mcp_connect` / `mcp_delegate`，**无停用、更新或移除已接入 MCP 服务的模型工具**。因 `validateMcpCandidate` 允许任意非空 `stdio` `command` 与 `args` 且已发布环境自带 Node 24，在**绑定了当前值班 `anchor` 本机授权工作区的 `workscene` 会话**中，智能体可在工作区现场编写零外部依赖的 Node.js `stdio` JSON-RPC 脚本（因候选模型不含 `cwd`，`StdioClientTransport` 继承后台 `serve` 守护进程工作目录，参数须传脚本绝对路径；`mcp_connect` 未设 `filePathArgumentKeys`，不走 `/trust` 路径鉴权而依赖本人显式确认），调 `mcp_connect` 经本人确认并在本轮提交后，若无待填凭据则由 `HostMcpRuntimePorts.lifecycle.add` **在当前宿主进程内增量建连**并刷新主控投影缓存，随即在 `handoff` 续接轮直接调用新生成的 `mcp__*` 工具；需凭据时转入待办，由用户到 `/mcp` 填密保存重装宿主后续接。
- **受限止步点：**
  1. **多机分离拓扑下本地脚本旁路彻底断路，且脚本不独立归档**：当工作场景绑定的是远端独立 `executor` 上的工作区时，会话工具由 `mcp_connect` 替换为 `mcp_delegate`（交主控设备独立对话承接，不在远端执行器本机安装），主控既无远端工作区内的本地脚本文件，MCP 服务也不跨机同步，该旁路完全失效；单机成功接入时配置亦直指工作区原路径，不归档独立制品。
  2. **进程内仅限首次无冲突新增，不支持热更新、热停用或热删除**：`HostMcpRuntimePorts.lifecycle` 仅有 `add` 而无移除或重载方法，对已存在的 `serverId` 传入不同配置直接抛 `不能在运行中替换已有 MCP 服务`（凭据变化亦拒绝进程内激活）；修改已接入脚本的参数或配置若不更换新 `serverId`，须经交互终端触发宿主整体重装。
  3. **协议仅消费 `Tools` 原语**：客户端建链固定声明 `{ capabilities: {} }`，仅调用 `listTools` 与 `callTool`，未接入 `prompts / resources / roots / sampling`；实测工具返回的图片等非文本内容块统一被替换为 `[image content omitted]` 等占位文本，不映射 `destructiveHint / openWorldHint / idempotentHint`。

依据：[MCP 建链原语](../../packages/mcp/src/connect.ts)、[MCP 传输层](../../packages/mcp/src/transport.ts)、[McpHub 与自动重连](../../packages/mcp/src/hub.ts)、[工具映射](../../packages/mcp/src/mapping.ts)、[结果转换](../../packages/mcp/src/result.ts)、[MCP 管理与候选校验](../../packages/core/src/mcp-management/application.ts)、[MCP 输入解析](../../packages/core/src/mcp-management/setup.ts)、[宿主 MCP 运行适配](../../packages/cli/src/runtime/mcp-runtime-adapter.ts)、[MCP 连接激活适配](../../packages/cli/src/runtime/mcp-connection-adapter.ts)、[MCP 详情面板动作](../../packages/cli/src/config-editor/model/mcp.ts)、[配置状态增删改](../../packages/cli/src/config-editor/state.ts)、[MCP 模型工具](../../packages/cli/src/serve/mcp-tools.ts)、[场景续接与投影失效](../../packages/cli/src/serve/workscene-continuation-adapter.ts)、[场景续接应用](../../packages/core/src/workscene/continuation.ts)。

##### （3）纯文本技能与分层工作约定（`Skill Catalog` v2 + `ZHIXING.md`）

- **架构职责与隔离边界：** `Skill Catalog` v2 由主控权威统一管理用户技能（`user:<id>`）与 5 个随包编译、不可禁用的 `system:*` 内置技能（《知行系统认知》《外部能力接入》《提炼技能》《接入技能》《对话通信》），底层 `SkillPackageArchive v1` 强制校验全部成员为无 NUL 字节的合法 UTF-8 文本（`≤ 64` 成员、总长 `≤ 2 MiB`、路径深度 `≤ 6`）；远端执行器经 `ExecutionAssetSnapshotV2` 分块断点续传与整包 SHA-256 核验同步只读快照。全局 `ZHIXING_HOME/ZHIXING.md` 与场景工作区 `workdir/ZHIXING.md` 作为窗口级 `<system-meta kind="guidance">` 消息对注入（`Advancement` 领域的 `Rubric` 仅为单任务内部验收契约，不属于跨会话扩展资产）。
- **双侧全生命周期与生效方式：**
  - **用户管理入口**：交互终端 `/skills` 面板（`chromeOnlyVisibility`）支持**浏览、置顶、启用/停用、在 `main` 与 `work` 两档模式间二元切换（`cycleMode`，用户技能无跨模式合并档）及归档**，提交后经目录事实订阅即时刷新终端输入补全源（`TerminalSkillCommands`），无需重启宿主，但**面板不支持调整技能的 `visibility`（`modelAutoIndex / userSlashCommand`）**。`ZHIXING.md` 按普通文本文件编辑。
  - **智能体运行期入口**：提供按需读取的 `skill_read`、保存或按 `expectedRevision` 更新 `user:<id>` 的 `skill_save`（强制本人确认卡片批准、自动脱敏高置信密钥，支持正交设置 `visibility`），以及依赖授权工作区的 `skill_admit`（非符号链接、`/trust` 文件读鉴权、外送前高置信秘密零外发硬阻断、独立模型整包审查与本人三向确认）和 `skill_materialize`（将包内文本资源写出至工作区）；**智能体侧无启停或归档已有技能的工具**。生效分两档：**`skill_read` 直查最新目录存储，保存或准入后同轮或下一轮立即可读**；`systemPrompt` 中的 `## Available Skills` 索引（当前模式前 20 条未禁用用户技能 + `system:*`）与 `ZHIXING.md` 约定在**下一轮新指派构造一次性 `AgentRuntime` 时即重读生效**（远端执行器另受资产快照同步时点约束）。
- **受限止步点：** ① **纯静态文本边界**，含 NUL 字节或非法 UTF-8 的二进制内容直接拒收，不能携带或注册任何可执行代码、工具或运行逻辑（`BuiltinSkillDef.tools` 仅对内置 `system:*` 开放作已有工具可见性锚点）；② **无外部技能包安装/升级入口与归档恢复/彻底删除入口**：CLI 与 `/skills` 均不支持从本地目录、压缩包或 Git 直接导入升级技能包（外部文本包须放入授权工作区由智能体调 `skill_admit`），且技能经 `archive` 归档移出活动列表后无管理端恢复入口。

依据：[技能目录应用](../../packages/core/src/skills/catalog-application.ts)、[技能读取与计数写入](../../packages/core/src/skills/catalog-load-service.ts)、[多文件技能归档](../../packages/core/src/skills/archive.ts)、[五大内置系统技能](../../packages/core/src/skills/builtin-skills.ts)、[技能准入审查](../../packages/core/src/skills/admission.ts)、[v2 技能工具](../../packages/tools-builtin/src/skill-v2.ts)、[跨机资产分块同步](../../packages/cli/src/serve/execution-snapshot-v2-sync.ts)、[技能管理控制器](../../packages/cli/src/skills/manager-controller.ts)、[终端技能面板](../../packages/cli/src/terminal/skills.ts)、[终端技能动态补全](../../packages/cli/src/terminal/skill-commands.ts)、[分层约定注入](../../packages/cli/src/serve/zhixing-guidance-lifecycle.ts)。

##### （4）固定协议内的模型目录与连接动态更新（`@zhixing-ai/providers` + `ModelRuntimePort`）

- **架构、双侧全生命周期与生效方式：** `v2` 配置解耦连接定义（`llm.connections`）与用途角色（`main / light / power`），API Key 存于本设备 `SecretStore`（`modelSecrets`）。后台 `ModelCatalogManager` 通过受限 TUF 验签客户端动态拉取策展模型目录与预设，刷新失败或缓存损坏时自动回退 `previous-catalog.json` 或随包内置基线。用户在终端通过 `/model`（原位搜索切换会话或默认模型及思考参数）或 `/config` 模型分区增删改连接、添加自定义型号及移除连接（区分等待在途调用排空的 `retire` 退役与立即失效凭据的 `revoke` 吊销）：**单独修改模型域时经 `ModelRuntimePort`（主控与执行器均装配）执行进程内窄激活即时生效**，不重启宿主、不断开在线通道；若与网络、MCP 等其他域混合保存，则退回等待活跃轮次结束后整机宿主排空重装。智能体运行期无模型或连接写工具，仅可通过受控 `runtime_inspect(scope: "models")` 只读查看无密就绪摘要。
- **受限止步点：** 协议适配在 `create-provider.ts` 中静态编译锁定为 `openai-compatible`、`openai-responses`、`anthropic-messages`、`google-interactions` 四类适配器与封闭方言枚举；超出四类线协议的新模型接口、第三方 OAuth 等自定义鉴权流或特殊多模态流协议均被能力门控拦截，**无外部 Provider 插件扩展点**。

依据：[连接与角色解析](../../packages/providers/src/resolve.ts)、[四协议工厂](../../packages/providers/src/create-provider.ts)、[策展目录与 TUF 协调器](../../packages/providers/src/catalog/catalog-manager.ts)、[本机模型窄激活端口](../../packages/cli/src/runtime/model-runtime-port.ts)。

#### 2. 多设备角色与各运行路径的能力边界矩阵

无授权工作区时，`executionProfileForEnvironment` 按 `WORKSPACE_DEPENDENT_TOOL_IDS` 统一剔除 `extension_connect / extension_source / extension_validate` 与 `skill_admit / skill_materialize`（及本地文件/命令工具），且现行终端、CLI 与通道表面均未提供给 `main` 或 `local-*` 会话绑定工作区的入口。各设备角色与六类运行路径的实际可用边界如下：

| 设备角色 / 运行路径 | 受管通道扩展（`extension*`） | MCP 工具与运行期接入（`mcp_*` / `mcp__*`） | 技能与约定（`skill_*` / `ZHIXING.md`） | 模型查询与终端面板（`/config` · `/mcp` · `/skills` · `/model`） |
| --- | --- | --- | --- | --- |
| **设备角色分工**<br>`anchor` · `executor` · `surface` | 权威账本归 `anchor`，子进程仅在当前值班 `anchor` 运行；远端 `executor` 在绑定工作区时可校验候选并经 Mesh 提交至 `anchor`（旧版 v1 执行器会剥离 `extension_validate`）；纯 `surface` 不运行。 | 各设备按本机配置与凭据独立建连；`anchor` 配 `mcp_connect`，纯 `executor`（`canConnect: false`）配 `mcp_delegate` 委派主控独立对话；纯 `surface` 无 MCP 运行时。 | 目录权威归 `anchor`，`executor` 分块同步只读快照（旧版 v1 执行器剥离 `skill_materialize`）；`ZHIXING.md` 按执行设备本机及绑定工作区读取；纯 `surface` 仅转发 `/skills` 视图。 | `/skills` 连目录权威；`/config` 通道项需回环连目标宿主，模型与 `/mcp` 改所连宿主的本机配置与 `SecretStore`（非交互文本会话均不可打开配置/MCP/技能面板）。 |
| **`main` 主对话 / 未绑工作区 `workscene`** | **仅挂载单个 `extension` 工具**（可查状态、发起 `prepare/update/repair` 或停用，无工作区故无法现场制作或校验提交候选）。 | 挂载已连 `mcp__*`、`mcp_discover` 与 `mcp_connect/delegate`；可申请接入公开包（无法现场写本地脚本），激活后刷新投影供下一轮指派调用。 | 注入当前模式用户技能与 `system:*` 索引及本机 `ZHIXING.md`；支持 `skill_read`、`skill_save`，无 `admit / materialize`。 | 支持 `runtime_inspect(models)`；完整交互终端下可用全部斜杠面板。 |
| **绑定工作区的 `workscene` 工作场景** | **挂载全部 4 个 `extension*` 工具**，唯一支持物化 SDK、现场制作并校验提交 `channel` 候选的会话路径。 | 挂载已连 `mcp__*` 与管理入口：**工作区在值班 `anchor` 本机时**可走现场编写本地 `stdio` 脚本经 `mcp_connect` 增量挂载的旁路；**工作区在远端独立 `executor` 时**降为 `mcp_delegate`，本地脚本旁路断路。 | 叠加 `workdir/ZHIXING.md`；完整支持 `skill_read / save / admit / materialize`。 | 支持 `runtime_inspect(models)`；完整交互终端下可用全部斜杠面板。 |
| **`channel` 外部通道对话**（如飞书） | **仅挂载单个 `extension` 工具**；无法在聊天内填密，须回宿主机终端 `/config` 完成配置与本人双向验证。 | 可调宿主机已连 `mcp__*` 与 `mcp_discover(search/source/presets/status)`；`pending` 被硬拒为 `ineligible-conversation`，无工作区无法自写本地 `stdio` 工具，公开包 `mcp_connect` 依赖已配妥互动确认且填密须回宿主机 `/mcp`。 | 注入 `main` 模式索引与全局 `ZHIXING.md`，支持 `skill_read` 与经确认的 `skill_save`。 | **禁用 `runtime_inspect(models)`**；外部聊天窗口不支持任何终端斜杠命令。 |
| **`local-*` 执行器本机对话** | **仅挂载单个 `extension` 工具**。 | 可调本机启动时已连 `mcp__*` 与非 `pending` 的 `mcp_discover`；**硬拒 `mcp_connect / delegate` 与 `pending`**，且活跃投影缓存期内不刷新新增 `mcp__*`。 | 因 `globalPublishing: false` 禁止全局域写入，**`skill_save` 必报错，且 `skill_read` 读 `user:*` 根入口因触发 `stageUsage` 全局写同样报 `read-failed`，实际仅可正常读取 `system:*`**；支持本机 `ZHIXING.md`。 | 支持 `runtime_inspect(models)`；本机交互终端下可打开本地面板。 |
| **`ephemeral` 定时/后台作业** | **不挂载任何 `extension*` 工具**（恒无工作区且无 `conversationId`）。 | 按作业冻结清单调用已连 `mcp__*` 与只读 `mcp_discover`，无 `connect / delegate`。 | 仅只读技能，写前硬拒 `skill_save / admit`；不注入 `ZHIXING.md`。 | **禁用 `runtime_inspect(models)`**；无终端表面。 |
| **`sub-agent` / `orchestration-node`** | **不挂载**。 | **全部过滤**（无 `mcp_*` 管理工具，亦无任何 `mcp__*` 外部工具）。 | 仅注入 5 个 `system:*` 索引并挂载只读 `system:*` 的受限 `skill_read`（`Task(logOnly: true)` 仅留日志工具），无用户技能、无写入、无 `ZHIXING.md`。 | **禁用 `runtime_inspect(models)`**；无终端表面。 |

依据：[工作区依赖工具集](../../packages/core/src/environment/selection.ts)、[会话与本机派发装配](../../packages/cli/src/serve/access-surfaces.ts)、[派发环境与作业裁剪](../../packages/cli/src/setup-delivery.ts)、[运行体投影与指派工厂](../../packages/cli/src/serve/workscene-runtime-projection.ts)、[对话管理器投影缓存](../../packages/owner-kernel/src/conversation-manager.ts)、[对话 Owner 全局写域开关](../../packages/cli/src/serve/conversation-owner-runtime.ts)、[指派全局状态端口](../../packages/cli/src/serve/assignment-global-state-ports.ts)、[远端执行器运行体](../../packages/cli/src/serve/executor-role-runtime.ts)、[执行角色与指派运行体](../../packages/executor/src/runtime-role.ts)、[本机对话 Owner](../../packages/cli/src/serve/local-conversation-owner.ts)、[会话表面分类](../../packages/cli/src/serve/session-surface-kind.ts)、[内置命令可见性](../../packages/cli/src/commands/builtin-definitions.ts)。

#### 3. 静态编译封闭的内部接缝与全系统缺位事实

除第 1 节所述四条受限支线外，其余扩展与定制维度在当前已发布产品中均为**编译期静态封闭**或**全系统空白**：

| 维度或内部接缝 | 现行生产实现形态 | 实际封闭位置与缺位事实 |
| --- | --- | --- |
| **宿主主进程动态代码加载**<br>`bundleProgram` · `PROGRAM_DYNAMIC_SITES` | 发布包（`files: ["dist"]`）在构建期扫描捆绑图，仅白名单放行 7 处经清单字节数与 SHA-256 校验的原生 `.node` 加载点（终端 UI、`foreground.node`、Mesh 检查点桥），出现任何其他非字面量动态导入即构建失败。 | **宿主主进程不支持在运行期进程内动态 `import / require` 任何外部 JS/TS 模块**。 |
| **运行体生命周期与逐轮上下文接缝**<br>`AgentRuntimeLifecycle` · `TurnContextProvider` | 内部 TypeScript 接口，在 `RuntimeHost` 构造及发放 `AgentRuntime` 时合并并经 `Object.freeze` 锁定，无运行期增删接口。 | 全仓仅内部 `ZHIXING.md` 前置注入、推进验收条件注入及时间/定时任务/任务列表 3 个内置 Provider 消费，**无面向用户配置或外部代码的生命周期事件与工具调用前后拦截扩展入口**。 |
| **内置工具表与子运行工具白名单**<br>`BUILTIN_TOOL_FACTORIES` · `SUB_AGENT_ENABLED_TOOLS` | 14 项内置工具工厂与宿主领域工具随发布包静态编译；子 Agent 可用工具硬编码为 `SUB_AGENT_ENABLED_TOOLS` 与父集交集。 | 除启动外部 MCP Server 进程外，**不支持直接加载轻量本地工具函数，子运行亦不对任何外部 MCP 工具开放**。 |
| **宿主机 CLI 命令树与斜杠命令**<br>`cli/src/index.ts` · `BUILTIN_COMMANDS` · `DynamicCommandSource` | CLI 顶层命令由 Commander 静态声明并受 `s7-entry-coverage` 门禁锁定（12 项公开子命令与隐藏 `serve`）；终端固定 23 项本地内置斜杠命令，唯一 `DynamicCommandSource` 实现 `SkillCommandSource`（复用枚举值 `CommandCategory: "plugin"`）仅将 `/<skill_id>` 原样作为用户消息文本送入对话（`execution: "agent"`）。 | **CLI 与终端均无插件或扩展管理命令，亦不支持外部注册带本地执行逻辑的斜杠命令、参数补全或交互向导**。 |
| **领域接口、安全管线与编排模板**<br>`ProductApiDispatcher` · `SecurityPipeline` · `OrchestrationExecutableV1` | `ProductApiDispatcher` 构造期校验冻结 `exactSet`；`SecurityPipeline` 仅消费内置分类规则、宿主保护路径与用户 `/trust` 规则；DAG 编排仅限内置 `sourceMode: "trusted"` 模板。 | 现行架构将这些模块划为静态封闭范围，均无面向外部扩展的运行期注册入口。 |
| **交互界面、视图与主题配色**<br>`@zhixing-ai/terminal-ui` | 基于 OpenTUI/Solid 与原生恢复组件预编译进 `dist/terminal/` 并按块表哈希核验装入，通信协议（`protocol.ts`）、面板视图、消息渲染与配色完全静态固定；当前无桌面或 Web 图形客户端。 | **全系统无界面组件、状态栏、消息渲染样式、快捷键或主题配色定制扩展入口**。 |

依据：[宿主打包动态装入门禁](../../packages/cli/tsup.config.ts)、[运行体组装与钩子锁定](../../packages/orchestrator/src/runtime/create-agent-runtime.ts)、[RuntimeHost](../../packages/runtime-host/src/runtime-host.ts)、[逐轮上下文装配](../../packages/cli/src/runtime/turn-context-providers.ts)、[内置工具工厂](../../packages/tools-builtin/src/factories.ts)、[子任务工具过滤](../../packages/orchestrator/src/tools/task.ts)、[密封 Product API](../../packages/core/src/product-api/catalog.ts)、[安全管线](../../packages/core/src/security/security-pipeline.ts)、[CLI 命令入口](../../packages/cli/src/index.ts)、[S7 入口覆盖门禁](../../scripts/s7-entry-coverage.mjs)、[技能动态命令源](../../packages/cli/src/commands/skill-command-source.ts)、[终端界面协议](../../packages/terminal-ui/src/protocol.ts)。

**核验说明：** 除逐项核对 `develop@524a93f3` 上述生产源码外，已在独立临时目录（隔离 `ZHIXING_HOME`，未触碰用户 `~/.zhixing` 及任何外部平台真实账号）直接加载构建产物（`packages/cli/dist/*`、`packages/core/dist/*`、`packages/mcp/dist/*`）完成实测验证：（1）核验发布产物 `dist/extensions/` 仅含 `feishu`（`type: "channel", protocol: 1, contract: 1`），`dist/extension-kit/manifest.schema.json` 硬锁 `"type": { "const": "channel" }`，`dist/index.js --help` 不存在 `plugin` 或 `extension` 子命令；（2）实测 `validateExtensionManifest` 放行 `type: "tool"` 语法，但 `channelDeclaration` 与随包离线校验器 `dist/extension-kit/validate.mjs` 均立即以 `Unsupported Channel contract` 拒绝非 `channel` 候选；实测 `validateExtensionCandidate` 以 ESM AST 拦截第三方裸模块导入（报 `入口须为仅依赖 Node 内置模块的独立打包制品`），并拦截非 `https://` 来源地址（报 `来源必须是无凭据的 HTTPS 文档或仓库地址`）；（3）在临时目录现场生成零外部依赖的 Node 24 `stdio` MCP 脚本，实测 `resolveMcpSetup` 对含空格本地命令确定性生成 `stdio` 候选而不调模型、`validateMcpCandidate` 放行本地命令参数、`createMcpHub` 成功拉起子进程完成 `initialize → tools/list → tools/call` 并将 `mcp__local_mini__ping` 返回的文本与图片块转换为 `pong:ok\n[image content omitted]`；（4）实测 `listBuiltinSkills("main")` 返回 5 个内置系统包且 `外部能力接入` 内嵌完整 `kit/channel-sdk.mjs` 与 `kit/manifest.schema.json` 资源，实测 `encodeSkillPackageArchive` 对含 NUL 字节的二进制成员抛出 `nul-byte` 错误阻断。所有临时验证文件与子进程均已在脚本退出时清理释放。

---

## 三、调研所得

### 3.1 审查标准

> **调研独立审查标准（定稿）**
>
> 1. **查透插件概念版图、内外切分原理与智能体特有约束。** 围绕已发布个人智能体如何在守住核心安全稳定可靠的前提下实现开放可塑扩展这一根本问题，查清代表性系统实际上将哪些能力扩展与体验定制纳入插件范畴、能力边界与用户体验上限做到了哪一步，以及纯文本知识技能、跨进程协议服务与可执行代码插件之间如何划界或协同。穿透拆解从核心循环皆插件的“全盘插件化”到“稳固内核 + 隔离外层”等不同架构路线如何切分内外边界：底层依靠怎样的职责解耦、契约约束与运行隔离机制，哪些切面开放能释放高阶体验，哪些切面开放会破坏核心状态一致性、流式与中断确定性或安全底线；重点查明智能体插件向模型暴露能力时的发现与渐进披露机制，以及运行期插件启停、热挂载或热替换对模型注意力质量与提示词及工具集缓存前缀（Prompt Cache）稳定性的实际影响，并讲透“现成插件接入管理”与“使用中即时生成挂载生效”双模链路的各自成立条件。
> 2. **以世界一流标准开放确立标杆。** 以问题本质为中心面向当代与历史上的一流知识和实践开展开放研究，先宽后窄、不被初始线索锁死，不满足于“能用”的做法，也不凭名气、表面宣传或学科行业划界。既穿透核实代表不同架构取向的领先智能体插件体系（覆盖从“核心皆插件与运行期即时自创”到“稳固内核与受控外层”等代表路线，查清公开介绍背后真实的装载、契约与运行机制），也开放追查开源与极客实践、基础理论、经典可扩展系统设计、权限与隔离模型及卓越贡献者的一手认识与经验（小众实现若具决定性贡献同样纳入）。按对本次研究目的的实质解释力与原创贡献择优深入，写明标杆领先在何处、强在哪里，以及关键候选的比较范围与排除理由；采用跨领域经验时，写明与个人智能体运行时的结构对应关系、成立前提与失效边界。
> 3. **一手证据扎实，严守证明边界。** 每条足以改变认识或设计方向的判断，均须追到亲自核读的一手原始材料——包括明确版本或提交哈希的源码、插件清单与 SDK/协议规范、官方文档、原始文献或隔离条件下的只读最小核验；仓内既有调研文档仅可作线索索引，不得替代对目标对象一手源码与原件的核读。逐处注明对象、版本、成立条件与证明范围，严格区分已核读材料、来源主张、支撑证据与自身推断；闭源产品无法直接观测的内部机制须标明证据边界，不向外硬推。判定某路线不可行或某系统不具备某能力，须锁定对象、版本与条件，先核查原生途径与最有力反例并给出直接依据，单次未搜到或未见公开宣传不构成否定证据；判定某路线更优或无更佳方案，须在同约束下与最强可信候选对照，依据不足时如实写明在已查范围内尚不足以判优。
> 4. **同场景深比机制、体验与取舍，主动以反例挑战判断。** 将代表性架构路线放进同一组高要求真实场景横向深比：①用户接入、配置、启停、升级与卸载现成插件时的开箱体验、凭据与最小权限控制、慢调用或崩溃故障隔离及卸载净度；②脱离开发源码仓的已发布环境中，按个性化诉求现场生成插件并热挂载、二次修改热替换即刻生效时的编写与构建依赖门槛、模型生成可靠度、上线前验证与本人授权门禁、在途会话与在线通道无损性、失败回退，以及生成物如何纳入正规版本与启停卸载管理而不沦为失控脚本；③越权或恶意供应链防护、宿主核心升级后的跨版本契约兼容及多设备协同下的插件运行与同步归属。从终端使用者、插件开发/生成侧与宿主维护者三个角度拆解工作机制、可确认状态、真实收益与固有代价，主动用最强可信反例或竞争解释挑战核心判断，指明什么条件改变会使优劣结论反转。
> 5. **提炼经得起时间检验的可超越洞察，独立精炼交付。** 穿透具体实现外壳，指明哪些底层原理与边界设计真正解决了什么根本矛盾、在何种条件下长期成立而不沦为系统负担；发现一流方案仍存局限时，指明具体局限、机制成因、可改善的实际结果及检验方法；若充分比较表明某项成熟做法已适合相应条件，讲清采纳它的依据及强行另造的代价，同样成立；如实交代仍影响认识的分歧或未决边界，以及何种新证据会改变当前判断。独立于知行现有局部实现开展研究，既不以本系统现状框定问题与视角，也不照搬任一外部产品的架构或功能边界，更不在本节提前做第四节的具体方案设计；围绕决定性问题精炼自足成文，开篇与各节直给核心判断，同一事实只在一处写清，不堆砌浏览流水账或以资料数量充当深度。
>
> 以上五项须同时满足，共同构成调研阶段的优秀通过标准。成稿须经严格自审与独立门禁复核并记录依据；凡有足以改变核心认识的遗漏、薄弱证据、未处置反例或表达冗余，均按调研方法定向补研修正并重审，直至完全达标。标准经确认后固定，不因已有结论或后续方案而放宽。

### 3.2 调研正文

*待开启。*

---

## 四、体系设计

### 4.1 审查标准

*待制定（定稿时须同时保留并满足下方高权重通用准则）：*

> **【通用原样必留·高权重】** 跳出“为解决当下问题而解决问题”的局部视角，站在宏观与长时间尺度审视：只做直击本质、经得起时间检验且长期有价值的设计；凡当下看似自洽强大、长期反而成为系统负担的，坚决不做。

### 4.2 设计正文

*待开启。*

---

## 五、执行待办

### 5.1 通用推进规则

> **执行待办与单内高效推进规则（通用）**
>
> 1. **端到端工作流待办与子门禁原位保留。** 分割线下方以待办列表（`- [ ]` / `- [x]`）覆盖从前期定稿、独立分支与环境隔离、各执行项实施验收直至集成收尾的完整工作流程，不顺带改动分割线上方已审定的静态正文。无论任务判断不拆分（整项作为单个执行项推进）还是拆分为若干执行单元，均**保持已审定的业务范围、交付成果与完成条件原封不动**，不在待办中重拆业务单元。建单排期时，每个执行项顶部（紧接`前置依赖`之后）直接挂载三道工序门禁子待办（初始均写 `- [ ] **门禁 A/B/C（…）：** 待执行`）与 `- **完成依据：** 待验收通过后填写`；每完成一道工序，将对应子项如实改为 `- [x]` 并填写一行落实要点；整项验收达标勾选顶层 `[x]` 时，填写`完成依据`并**原位保留三道 `- [x]` 门禁子项，不折叠、不合并、不删除**。每一项待办与子门禁均须在真实执行并核验达标后勾选，严禁跳步、代勾或事后补造。
> 2. **单内三道必经工序门禁（通读、深悟、遵守三位一体）。** 每推进一个执行项，实施方在以下三个认知拐点均须完成同一完整动作——**调用工具重新通读[高效工作方法](../engineering/antigravity-gemini-4-carbon-high-efficiency.md)全文、结合当前阶段深入理解高效工作的本质、并在后续实际操作中严格遵守执行**（严禁凭记忆或以“已知悉”为由跳过通读、流于形式只读不悟，或读而不遵守）：
>    - **门禁 A（开工实现前）：** 完成上述通读、深悟并确立遵守准则后，一次性核清本项触及的一手源码契约、调用写入面、恢复与并发边界及测试替身约束，合并已知独立读写成批完成编码（编码期不零散跑重型构建与长流程验收），附一行落实要点后真实勾选 `[x]`。
>    - **门禁 B（代码落定、转入构建与实测前）：** 完成上述通读、深悟并确立遵守准则后，先做逐项代码自审与低成本定向快测（核实实际执行用例数 `> 0`；高耗时或大规模验证先做小样本测算并设硬超时），出清契约与边界问题后再集中执行构建与真实入口验收，严禁拿重型构建和正式验收充当排障调试器，附一行落实要点后真实勾选 `[x]`。
>    - **门禁 C（反例返修前持续生效、达标收口时勾选）：** 每次自验受阻或审查退回、动手改码前均须重新完成上述通读、深悟与遵守校准，定位问题层级并清点同类分支从共享机制根源一次性成批闭合，复用输入未变的有效证据、只复验受影响部分（严禁逐个报错叠局部补丁），按轮更新一行纠偏要点；直至验收通过后真实勾选 `[x]`（首轮零返修直通则于验收通过时勾选）。
> 3. **压缩、中断与连败即时校准及防空勾核对。** 不设按固定时长打断心流的机械定时复读；但任一工序中途一旦发生**上下文压缩、会话中断续接，或同一问题连续两次修补未果/衍生次生缺陷**，实施方须立即停手，重新通读《高效工作方法》全文、深入理解其本质并按其校准后续做法后再继续。所有门禁严禁无内容空勾，亦不写长篇过程复盘；交审与验收时同步核对门禁已真实执行。

### 5.2 待办清单

- [x] **1. 制定现状梳理审查标准并核查全系统插件相关能力现状。** 基于 `develop@524a93f3` 核读生产源码并完成隔离环境构建版实测，对照 2.1 节审查标准经自审与项目负责人零妥协门禁复核通过（`owner-review-worker1-r5-pass.md`），现状已定稿于第二节。
- [ ] **2. 制定调研审查标准并完成主流智能体与跨领域插件体系深度调研。**
- [ ] **3. 制定设计审查标准并完成知行插件系统正式体系设计。**

> 后续落地实施与验收待办，待第四节体系设计定稿后按实际承载形态与单元拆分判断补齐。
