# zhixing

> 知行（Zhixing）是运行在你自己设备上的开源个人智能体。

这份指南介绍如何从命令行安装和使用知行、[接入消息应用](#在消息通道中使用)，以及[与其他智能体和程序协作](#与其他智能体和程序协作)。产品介绍见[知行主页](https://github.com/Tandem-Agents/zhixing#readme)（[English](https://github.com/Tandem-Agents/zhixing/blob/main/README.en.md)）。

## 安装

- 安装前先看[版本说明](https://github.com/Tandem-Agents/zhixing/blob/main/docs/delivery/releases/0.1.0.md)，确认 npm 包是否可用、支持哪些系统。
- 准备 Node.js 24 或更高版本，以及 npm。
- 准备一个使用兼容协议的模型服务。可以选择预设，也可以自定义连接。是否需要 API Key 取决于服务的认证方式。

在终端里依次运行以下命令。安装后，`zz` 和 `zhixing` 都可以启动知行。

```text
npm install -g zhixing
zz
```

通过 npm 安装时，知行不会额外下载程序、注册服务或写入数据目录。首次运行 `zz` 时，知行会引导你完成配置，并建立设备身份和托管服务。

如果全局安装目录不可写，请使用 Node.js 官方的用户级安装或修复方式。不要用 `sudo npm` 或放宽系统目录权限。知行不会在后台替换程序，也不会修改 Node、npm 或 PATH。

## 首次配置

配置界面和命令帮助目前使用中文。在交互终端运行 `zz`，用 ↑↓ 选择、Enter 确认、Esc 返回。首次使用只需配置主模型。

1. 在“对话模型”下打开“服务商连接”，选择“新增服务商连接”。使用预设，或选择“自定义连接”并填写服务的接口地址、协议和认证方式。
2. 按服务要求填写 API Key 或其他凭据。使用本地免密服务时，无需填写密钥。访问本机或私网服务时，请核对目标地址和相应的访问许可。
3. 在“首次默认主模型”中核对或填写完整的模型 ID。若服务支持查询型号，可以先用“发现 / 刷新模型列表”查看可用型号。
4. 选择“保存”，回到配置主界面，确认主模型后选择“完成”。轻量模型和强力模型留空时沿用主模型。

**自定义模型连接**适用于预设以外的兼容服务，包括云端服务、本地部署和企业网关。请对照服务商的接口文档，在“受控协议”一栏按 Enter 切换。可选协议包括 `openai-compatible`（兼容 Chat Completions）、`openai-responses`、`anthropic-messages` 和 `google-interactions`。

要确认模型能否回复，可在保存连接前选择“可选生成验证”。这会发出实际请求，可能产生费用。

以后可以用 `/config` 修改连接或设置默认模型。只想换掉当前对话的模型时，在 `/model` 中选择“仅本会话使用”。

**接入外部工具。** 在主对话或工作场景里说明你需要什么能力，知行可以查找合适的 MCP 服务并提出接入方案。确认方案后，如需凭据，请在 `/mcp` 中填写。连接生效后，知行会继续原任务。

**配置、凭据与数据使用**

- 功能配置保存在 `<ZHIXING_HOME>/config.jsonc`，默认路径为 `~/.zhixing/config.jsonc`。可用 `ZHIXING_CONFIG_PATH` 指定完整路径。文件支持 JSONC 注释。知行不读取启动目录下的项目级配置。它可以读取功能配置，修改需要你确认。
- API Key 等凭据由本机 SecretStore 单独保管。桌面系统使用系统凭据保护，无头设备使用与机器绑定的加密保险库。请只在配置界面填写凭据。知行不会把保管的凭据作为对话内容交给模型，也不会将其纳入设备同步、备份或迁移。
- 所选模型服务会收到请求及相关上下文，其中可能包含文件内容和工具结果。外部服务可能收费。

## 第一个任务

可以直接开始对话。要让知行读写文件，先用一个空文件夹试试。

1. 输入 `/work`，按 Ctrl+N 或选择“新建工作场景”。
2. 说明用途和已有文件夹的完整路径，例如“在 `D:\Moving` 里准备搬家清单”。请换成你自己的路径。
3. 核对场景名称和目录，确认授权。再次输入 `/work`，选中刚创建的场景并按 Enter。
4. 请知行“列出当前目录的路径和内容，不要改动文件”。确认目录正确后，再试试“在这里新建 `搬家清单.md`，分别列出搬家前一天、搬家当天和交还钥匙前要做的事”。
5. 如有确认提示，核对操作和目标路径后再决定是否允许。完成后在文件夹里打开清单，检查内容。

知行可在工作场景中搜索内容、修改文件和执行命令。权限和确认设置不能替代操作系统级隔离，请只授权必要的目录。输入 `/exit` 回到主对话。

## 交互命令

交互终端使用全屏界面：长对话可以滚动回看，窗口缩放后会重新排版，输入和提示区保持固定，不需要另装 UI 运行时。启动时会自动回到最近的对话。输入 `/` 可以看到候选命令，`/help` 列出全部命令。

通过管道重定向输入时，知行按行接收，使用基础文本对话，读完已有输入后退出。需要首次配置或交互确认时会明确提示，不会把后续管道内容当作授权。

| 分类 | 命令 | 作用 |
|---|---|---|
| 对话 | `/new` | 创建新对话 |
| | `/resume` | 切换到其他对话 |
| | `/name` | 为当前对话命名 |
| | `/clear` | 清空对话历史 |
| | `/compact` | 手动压缩上下文 |
| | `/context` · `/usage` | 查看上下文容量与 token 用量 |
| | `/model` | 查看和搜索模型、切换当前对话的模型或设置用途默认值 |
| 工作 | `/work` | 进入、新建（Ctrl+N）或改名（Ctrl+R）工作场景 |
| | `/exit` | 在工作场景中回到主对话；在主对话中关闭界面，后台继续运行 |
| | `/tasklist` · `/task` | 查看当前对话的任务列表；`/task new <内容>`、`/task done <序号或 id>` 管理任务 |
| | `/tasks` | 查看定时任务 |
| | `/advancement` | 查看当前对话的任务推进详情 |
| | `/resolve` | 处理结果待确认的运行 |
| 配置与扩展 | `/config` | 修改模型、消息通道、MCP 等基础配置；`/config logs` 查看或调整日志容量与保留期限 |
| | `/mcp` | 管理 MCP 服务 |
| | `/skills` | 管理技能：浏览、置顶、禁用、改适用模式、归档 |
| | `/trust` · `/security` | 管理权限规则；查看安全状态概览 |
| 运行 | `/status` · `/stop` | 查看运行状态；停止知行 |
| | `/help` | 显示帮助 |

在消息里输入 `@` 可以发起多视角评议（目前只支持文本内容）。输入框内按 Enter 发送、Ctrl+J 换行、Ctrl+Z 撤销、Ctrl+Y 重做，Esc 清空当前草稿。

## 在消息通道中使用

接入消息应用后，你可以在应用里给知行交办任务、接收结果。告诉知行你想连接哪个平台，它会查证接入方式，查找现成的适配器，或尝试为这个平台准备一个。

接入需要平台开放相应接口，且你的账号具备所需权限。需要登录或授权时，请按提示操作。凭据只在 `/config` 的“消息通道”中填写。通过本人验证和双向收发测试后才能启用通道。连接应用不会自动授予任务执行权限。

### 以飞书为例

安装包附带飞书适配器。以下步骤适用于飞书企业自建应用的机器人。

1. **在飞书开放平台准备应用**：创建企业自建应用并开启机器人能力；在事件订阅中选择[用长连接接收事件](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-)，添加接收消息事件（`im.message.receive_v1`），开通所需的收发消息权限，完成应用发布与可用范围设置。用于群聊时，还需把机器人加入目标群。
2. **在知行中填写凭据**：运行 `/config`，在“消息通道”中添加飞书，填写应用的 App ID 和 App Secret。
3. **完成本人验证**：保存后，按配置面板显示的验证指令（形如“连接 <验证码>”），在飞书里把它发给机器人，再在同一会话中按收到的回复确认。验证通过后，即可在飞书里与知行对话。

普通消息通过长连接收发，不需要公网地址。

如果要在飞书中处理任务执行时的权限确认，当前适配器通过卡片按钮接收你的决定，并使用 HTTP 回调接收按钮动作，需要同时满足两个条件：

- 在“消息通道”中成对填写飞书应用的 Verification Token 和 Encrypt Key。只填其中一项会被视为配置错误。
- 有受控且飞书可达的 HTTPS 回调入口，将请求转发到知行的 `/channels/<通道实例 ID>/challenge`，并在飞书应用中登记这个入口。默认飞书实例的 ID 是 `feishu`。知行本机服务默认监听本机地址（127.0.0.1），这个地址不能直接作为飞书的公网回调地址；接入方式见[飞书回调接收说明](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/receive-and-handle-callbacks)中的开发者服务器方式。

未配置卡片按钮时，飞书内处理执行确认的方式尚未经过验证；不要假设回复“允许”或“yes”就会批准操作。

飞书通道的能力边界见[飞书通道架构](https://github.com/Tandem-Agents/zhixing/blob/main/docs/modules/feishu/architecture.md)。

## 与其他智能体和程序协作

本机程序和其他智能体可以向指定的知行对话发送消息，取回对应的答复。比如，你可以让另一个智能体把分析结果交给知行，结合已有的讨论拟出下一步计划。

1. 用 `zz conversation list --json` 找到目标对话的 ID。
2. 将要发送的内容写入 UTF-8 文本文件 `message.md`。确认内容和接收方后，运行 `zz conversation send <conversationId> --file message.md`，把 `<conversationId>` 换成实际 ID。
3. 若等待结束时任务仍在进行，运行 `zz conversation result <ticket> --wait 60`，把 `<ticket>` 换成返回的票据。无需重新发送消息。更多示例见 `zz conversation --help`。

来自程序的每条消息都作为单独的任务处理。需要临时人工确认的工具操作会被拒绝。若目标对话正在按验收标准推进任务，请等任务结束后再发送。

## 运行控制与诊断

- `zz status`：查看本机知行的运行状态。
- `zz stop`：请求安全停止，并等待同一进程退出。停止被拒绝、超时或无法安全受理时，它不会强制结束进程；按提示处理阻塞项后，可以重试同一命令。准备维护（如升级）前使用 `zz stop --maintenance`。
- `zz doctor`：只读检查本机配置、秘密存储、托管服务、备份配置和已建立连接的状态，每次只给一个安全的下一步行动。它不联网、不写状态，也不输出秘密。

## 本机运行日志

`zz logs` 显示本机运行日志的占用、生效策略与待回收状态；`zz logs location` 显示日志目录和格式说明。查询不依赖常驻服务，也不创建或修复日志文件：

```text
zz logs --offline search --source runtime
zz logs read "zxlog://<storeId>/operation/operation/<id>" --view timeline
zz logs policy
```

查询结果包含记录、缺口、覆盖范围和续页 `cursor`，把它传给同一查询的 `--cursor` 即可继续读取；`--view detail` 读取仍保留的脱敏详情。修改策略使用 `zz logs policy --revision <当前版本> --set '<JSON 对象>'`；降低额度时先回收空间，受阻时保留期望值并说明原因。

在对话中，可以用 `/config logs` 查看生效策略，再用 `/config logs <容量MiB> <关键记录天数> <当前版本>` 修改，例如 `/config logs 128 14 1` 把容量设为 128 MiB、关键记录保留 14 天；版本冲突时重新查看即可。修改不需要重启。也可以直接让知行查阅日志，它读取的是同一份记录。

日志不记录凭据、模型请求正文和逐 token 文本；工具调用成功只留安全摘要与长度，失败内容经限长脱敏保存，可能包含与错误相关的输入输出片段。存储结构、访问接口与权限边界见[运行日志与问题追溯](https://github.com/Tandem-Agents/zhixing/blob/main/docs/tasks/runtime-logging-and-diagnostics.md)。

## 多设备、恢复备份与本地工作区

知行可以在单台设备上独立运行。需要多台设备协作时，用 `zz pair` 配对，并选择一台通常在线的设备值班。执行任务所需的目录要在文件所在的设备上授权。

下表用 `/` 分隔可选的子命令。例如，查看设备列表用 `zz device list`。在命令后加 `--help` 可查看参数。

| 想做的事 | 入口 | 作用 |
|---|---|---|
| 配对设备 | `zz pair [invitation]` | 在一台设备上生成邀请，在另一台设备上扫码或粘贴邀请，按提示核对恢复码、完成配置并选择值班设备。 |
| 永久移除设备 | `zz device list/remove/continue/status` | 查看设备、永久移除指定设备或继续中断的操作。如果只想停用应用并保留数据，使用 `zz app remove`。 |
| 更换值班设备 | `zz duty targets/migrate/continue/cancel` | 选择新设备，准备或继续迁移，也可以在切换前取消。 |
| 设置恢复备份 | `zz backup setup/verify/status` | 建立备份，从备份目标读回数据进行验证，查看状态和下一步操作。 |
| 从备份恢复 | `zz backup recover/recover-finish` | 值班设备永久丢失后，从完整备份接管。隔离旧设备后再完成恢复。 |
| 管理恢复码 | `zz backup root rotate/invalidate/approve-reset/reset` | 轮换、紧急停用或在另一台已加入的设备协助下重置恢复码。 |
| 本地工作区 | `zz workspace status/list/create/create-scene/rename/repath/remove/reset` | 在当前设备上授权和管理本地目录，原始路径不会发给远端。 |

## 升级与卸载

以下每一步都要等上一步成功后再执行。某一步失败或被拒绝时，先按提示处理，不要继续执行后面的命令。不要把多条命令一次性粘贴运行。

**同版修复**（按当前版本重新安装）：

1. 记下当前版本：

   ```text
   zz --version
   ```

2. 安全停止，准备维护：

   ```text
   zz stop --maintenance
   ```

3. 停止成功后，按第 1 步看到的版本重新安装（把 `<版本号>` 换成实际版本）：

   ```text
   npm install -g zhixing@<版本号>
   ```

4. 安装成功后启动：

   ```text
   zz
   ```

**升级到新版本**：步骤相同，第 3 步改为安装选定的新版本 `npm install -g zhixing@<新版本号>`；要安装最新版本，可以用 `zhixing@latest`。不支持在已运行新版本后降级。

**从旧运行核心升级时**，先等在途任务结束，再按上面的步骤逐台停机。配对设备都升级到同一版本后再恢复派发。保留原数据目录。未开始的旧任务要等原指派确认作废后才能重新分配。已封存的结果只补交，已提交的结果直接读取。执行设备暂时失联时，请先恢复连接，避免重复交办。

如果对话提示“运行结果待确认”，先检查文件、命令或外部服务的实际结果，再在原对话输入 `/resolve`。结束本轮会保留已经发生的操作。只有确定旧操作无法再写入时，才选择核实写者已停，这只解除冲突保护，结果仍待核实。仅在能接受重复效果时选择重新执行。

**卸载但保留数据**（数据保留在 `ZHIXING_HOME`，默认是 `~/.zhixing`）：

1. 停用应用：

   ```text
   zz app remove
   ```

2. 看到停用成功后，再卸载：

   ```text
   npm uninstall -g zhixing
   ```

如果还有工作没有安全结束，`zz app remove` 会拒绝停用。这时按提示处理后重试，不要直接卸载。

## 故障排查

遇到问题，先运行 `zz doctor`，按它给出的下一步处理。

### 提示“本机服务端口 N 已被其他程序占用”

知行的本机服务端口由数据目录（`ZHIXING_HOME`）决定。本机服务启动失败时，如果这个端口正被其他程序使用，就会出现这个提示：关闭占用该端口的程序后重试。其他原因导致的启动失败，会提示用 `zz logs` 查看原因。

### 提示配置错误或缺少凭据

- **主模型缺少凭据。** 在“对话模型”下打开“服务商连接”，检查主模型使用的连接、认证方式和凭据状态。需要认证时，按提示补齐或更新凭据。免密服务请核对端点和认证方式。
- **公开配置含有凭据。** 如果 `config.jsonc` 里还有旧版模型或通道凭据字段，启动检查会列出违规字段。按提示移除这些字段，再运行 `zz`，在配置界面重新填写凭据。
- **无交互的宿主。** 先在目标设备上完成 SecretStore 解锁和凭据配置。请勿通过明文文件或环境变量注入凭据。

### 提示“缺少必要配置，且当前环境非交互终端”

通过管道或 CI 运行时，如果首次配置还没完成，知行会列出缺失项，并以退出码 2 退出。先在交互终端运行 `zz`，在配置界面补全“对话模型”，再回到原来的方式运行。

以后可用 `/config` 检查和修改配置。凭据只能查看状态或更新，不能读取明文。

仍未解决时，请到 [GitHub Issues](https://github.com/Tandem-Agents/zhixing/issues) 反馈，附上 `zz --version` 的输出和脱敏后的现象，不要附凭据或未经检查的完整日志。疑似安全漏洞请按[安全说明](https://github.com/Tandem-Agents/zhixing/blob/main/SECURITY.md)私下报告。

## 外部命令一览

<!-- public-top-level-commands:start -->
- `zz`：进入交互 REPL。
- `zz help`：显示当前公开命令。
- `zz status`：查看知行运行状态。
- `zz stop`：停止知行；显式维护前使用 `zz stop --maintenance`。
- `zz doctor`：只读检查本机运行、托管、配置和恢复状态。
- `zz logs`：查看本机运行日志、占用与保留策略，支持离线查阅。
- `zz conversation`：列出、新建、读取对话或向指定对话发送消息并取回专属回复。
- `zz app`：管理应用生命周期；`zz app remove` 安全停用并准备 npm 卸载，保留全部用户数据。
- `zz pair`：与第二台设备配对；出码与加入都沿同一引导完成。
- `zz device`：查看或永久移除已配对设备。
- `zz duty`：查看接班设备并迁移值班职责。
- `zz backup`：设置、验证和使用恢复备份，管理恢复码。
- `zz workspace`：管理当前设备已授权的本地工作区。
<!-- public-top-level-commands:end -->

全局选项：`zz --help`（`-h`）显示帮助，`zz --version`（`-V`）显示版本。

## 从源码运行

用户通过 npm 安装 `zhixing`。如需从源码构建和运行，请阅读[开发与贡献指南](https://github.com/Tandem-Agents/zhixing/blob/main/CONTRIBUTING.md)。如需在自己的应用中驱动模型和工具，可以单独使用 [`@zhixing-ai/agent-engine`](https://github.com/Tandem-Agents/zhixing/blob/main/packages/agent-engine/README.md)。旧接口使用者请看[迁移指南](https://github.com/Tandem-Agents/zhixing/blob/main/docs/modules/agent-engine/README.md)。其余 `@zhixing-ai/*` 包随知行协同发布，不承诺作为独立 SDK 保持稳定。

## 相关文档

- [项目主页与快速开始](https://github.com/Tandem-Agents/zhixing#readme)
- [安装、维护与发布指南](https://github.com/Tandem-Agents/zhixing/blob/main/research/design/modules/distributed-runtime/release-and-maintenance-guide.md)
- [版本说明](https://github.com/Tandem-Agents/zhixing/blob/main/docs/delivery/releases/0.1.0.md)
- [安全说明](https://github.com/Tandem-Agents/zhixing/blob/main/SECURITY.md)
- [运行时与平台边界](https://github.com/Tandem-Agents/zhixing/blob/main/research/design/modules/distributed-runtime/node-runtime-boundaries.md)
- [运行日志与问题追溯](https://github.com/Tandem-Agents/zhixing/blob/main/docs/tasks/runtime-logging-and-diagnostics.md)
- [公开配置架构](https://github.com/Tandem-Agents/zhixing/blob/main/docs/modules/configuration/architecture.md)
- [秘密存储架构](https://github.com/Tandem-Agents/zhixing/blob/main/docs/modules/secrets/architecture.md)
- [命令系统](https://github.com/Tandem-Agents/zhixing/blob/main/docs/modules/cli/command-system.md)
- [架构总览](https://github.com/Tandem-Agents/zhixing/blob/main/docs/architecture/overview.md)
- [问题反馈](https://github.com/Tandem-Agents/zhixing/issues)

## 许可

MIT License。许可正文随 npm 包分发。
