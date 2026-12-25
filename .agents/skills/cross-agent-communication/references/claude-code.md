# Claude Code 接收说明

内置脚本 [`scripts/claude-bridge.mjs`](../scripts/claude-bridge.mjs) 通过 VS Code Claude Code 宿主授予自身子进程的通信上下文（`CLAUDE_CODE_MESSAGING_SOCKET` 与 `CLAUDE_CODE_MESSAGING_TOKEN`）向已绑定的原会话推送新消息唤醒通知，并由项目本地 `SessionStart`、`UserPromptSubmit`、`Stop`、`StopFailure` 生命周期 Hook 自动托管监听进程，无需模型每轮续挂，也不读取 `.key`、凭据文件或其他进程环境。

## 本机配置与调用命令

1. **本机配置**（默认读取当前工作区 `collab/claude-code/config.json`，也可传 `--config <路径>`；不含任何凭据）：
   ```json
   {
     "enabled": false,
     "project": "<工作区绝对路径>",
     "sessionId": "<目标Claude会话UUID>",
     "registry": "<Claude IDE会话注册目录绝对路径>"
   }
   ```
2. **安装、收发与维护命令**：
   ```text
   node "<skill-dir>/scripts/claude-bridge.mjs" [--config <配置文件>] install
   node "<skill-dir>/scripts/claude-bridge.mjs" [--config <配置文件>] status [--id <消息ID>]
   node "<skill-dir>/scripts/claude-bridge.mjs" [--config <配置文件>] send --id <消息ID> --file <正文.md> [--from <发送方标识>] [--expectation reply|review|none] [--reply-to <原消息ID>]
   node "<skill-dir>/scripts/claude-bridge.mjs" [--config <配置文件>] receive
   node "<skill-dir>/scripts/claude-bridge.mjs" [--config <配置文件>] ack --id <消息ID> [--evidence <回信或结果文件>]
   node "<skill-dir>/scripts/claude-bridge.mjs" [--config <配置文件>] uninstall
   ```

- **入队与唤醒机制**：`send` 要求 `.md` 或 `.txt` 正文（非空且不超过 `256 KiB`），落盘至 `requests/<ID>.json`（`phase: "pending"`）；同 `--id` 同内容幂等，内容或目标冲突报 `message-id-content-conflict`。监听进程向宿主推送简短唤醒通知（忙时也在宿主工具边界送达，`phase: "submitted"`），较早未 `receive` 的消息不阻塞后续新消息通知；唤醒通知遇 `failed` 或 `unknown` 按指数退避（30 秒起翻倍、上限 10 分钟）自动重试唤醒，原宿主重启换代后也会对尚未 `ack` 的消息补发一次唤醒。
- **收取与确认**：目标 Claude 会话执行 `receive` 按实际发送顺序读取完整正文并记录已读；处理完毕后执行 `ack` 写入不可变 `.ack.json`（`phase: "received"`）并清理待办。`expectation` 为 `reply` 或 `review` 时，`ack` 必须附 `--evidence <真实存在的结果或回信文件>`，禁止无结果静默确认。

## 生命周期、故障降级与验证边界

- `install` 与 `uninstall` 仅在 `<project>/.claude/settings.local.json` 中合并或移除匹配本脚本与该配置文件的 Hook，完整保留 `permissions` 与无关 Hook（文件不存在时自动创建）。首次 `install` 后需原目标 Claude 会话触发一次正常生命周期事件激活监听，用 `status` 核对 `listenerAlive`、`loadedSourceMatches` 与 `activation`（只记录上下文布尔存在性，绝不落盘 token 值）。
- 宿主未授予匹配通信上下文时，`health.json` 停在 `activation-required`；父宿主退出、配置停用或会话身份变更时监听进程自动退出，状态文件短暂被杀毒或读者独占、宿主瞬时改写注册文件均只记入 `state/listener-events.log` 跳过单轮而不崩溃。自动唤醒故障时可执行 `receive` 手动收信，须如实标明为手动降级，不得宣称自动接收正常。
- 2026-11-09 已在 Windows VS Code Claude Code 验证原会话自动接收、完整性、去重、顺序、忙闲唤醒、文件锁容错与 Hook 中断自恢复；客户端完整退出后重开尚未专项实测。修改脚本后运行隔离单测 `node --test "<skill-dir>/tests/claude-bridge.test.mjs"`。
