# ZCode 接收说明（机制与实例参考）

**本技能未内置 ZCode 文件桥与 `zcode-ui-send.ps1` 脚本。** 本文记录 ZCode Desktop 会话接收机制与安全门禁参考；仅在当前环境已部署对应本地工具且明确获用户授权使用 UI/CLI 投递路线时方可调用，未部署或未获授权时不得直接执行以下命令。

| 项目 | 机制与边界 |
| --- | --- |
| 接收身份 | 本地配置绑定的 `sess_...` 会话 ID；桌面 UI 无会话 ID 接口，按该 ID 的唯一会话标题投影校验 |
| 接收方式 | 正文先落盘至 `inbox-zcode/<id>.md`，再经 `zcode-ui-send.ps1` 向唯一匹配的桌面输入框粘贴单行通知并按一次 Enter |
| CLI 兜底 | 仅在确认无任何 `ZCode.exe` 桌面进程运行且会话空闲时，才允许 `--resume <session> --prompt <短通知> --mode guarded` |
| 结果含义 | 输入框清空只代表桌面已接受/排队，不代表正文已处理或任务验收完成 |

## 已部署实例的调用与生命周期

在已部署 `collab/bridge/` 并获授权的环境中，首次使用、绑定变更或排障时先运行 `node collab/bridge/bridge.mjs status --explain` 核对标题投影与待办审计，再用 `--body-file` 投递并在处理完后显式确认：

```powershell
node collab/bridge/bridge.mjs send --from <发送方别名> --to zcode --thread "<事项标识>" --phase "<阶段>" --expectation <reply|none> --summary "<摘要>" --body-file "<正文.md>"
node collab/bridge/bridge.mjs ack <消息ID>
```

1. **接收与保留**：原信在整轮处理期间固定保留于 `inbox-zcode/<id>.md`，失败保留原信与原 ID，未知结果先对账不盲目生成新 ID 重发。
2. **回复终态判定**（从同一会话持久化记录捕获至 `outbox-zcode/<id>.reply.md`）：仅最后一条助手消息 `completed`、`finish=stop`、无运行中工具且连续稳定 5 次轮询（约 10 秒）才判 `final` 并记 `delivery=completed`（此后出现新用户消息不改判）；最终回复前插入真实用户消息判 `interrupted`（忽略 `todo_reminder` 等合成通知）；终态非 `stop` 或无文本判 `incomplete`；预算内仍在跑（含 `finish=tool-calls`）判 `timed-out`；未找到对应消息 ID 判 `not-found`。非 `final` 状态在 front matter 标明 `reply_state` 与 `finish`，绝不冒充最终回执。
3. **清理**：接收方确认处理后执行 `ack <id>`（失败用 `ack <id> --failed <原因>`）才移入 `processed/`；`expectation: none` 发送方在输入被接受后即可结束，清理仍由接收方 `ack`。

## 目标绑定、输入安全与忙闲门禁

- **唯一标题投影绑定**：从登记 `sess_...` 读取未归档且非空的 `session.title`，以 **trim + 小写** 生成 `titleKey`；若任一其他未归档会话的 `titleKey` 相同则判定重名并拒投。枚举桌面要求可见 ZCode 顶层窗口与 `Edit` 控件各恰好 1 个，读取标题栏 `font-semibold` 文本（ZCode `0.16.9` `@container/workspace-header` 结构，UI 改版失配时须显式失败并用 `-Probe` 验证，严禁猜测成功），在聚焦后、粘贴后、按 Enter 前三次校验 `titleKey` 与焦点一致。
- **输入零破坏铁律**：失败路径**严禁发送全局 Ctrl+A/Delete 清理，也严禁按第二次 Enter**；全程最多只执行一次粘贴（Ctrl+V）和一次 Enter。粘贴前核验输入框持有焦点且 trim 后为空；Enter 前核验焦点仍在且内容恰好等于本次单行通知。任一步无法证明“目标＋焦点＋内容”完全归属本次投递时，立即返回 `status=unknown`（桥记 `delivery=unknown`）并保留现场；`-Probe` 与 `--dry-run` 只做只读检查或打印，不落盘、不按键。
- **忙闲判定与 CLI 失败关闭**：`session_input.status = admitted` 若已有终态 `v4/command_fact`（如 `/compact` 已完成）不算待办，仅无终态 `command_fact` 的 `admitted` 输入、最后一条为用户输入、助手消息未完成、工具运行中或输出结束不足 5 秒算忙；`tasklist` 检出任何 `ZCode.exe` 或无法确认进程状态时，CLI 兜底一律拒绝执行，不得为跑 CLI 关闭桌面或改用跳过权限的模式。
