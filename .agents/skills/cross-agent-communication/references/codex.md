# Codex 接收说明

原生会话工具可直达时直接调用。外部客户端向既有 Windows Codex 桌面会话投递消息时，使用内置脚本 [`scripts/codex-delivery.mjs`](../scripts/codex-delivery.mjs)：自动发现唯一的 `\\.\pipe\codex-app-tools-*` 桌面命名管道，读取工具列表，通过 `read_thread` 严格校验固定 `threadId`、`hostId: "local"`、`kind: "codex"` 与工作目录 `cwd` 一致后，调用原生 `send_message_to_thread`。

## 命令行调用

```text
node "<skill-dir>/scripts/codex-delivery.mjs" send --thread <UUID> --cwd <目标工作目录> --file <正文.md> [--id <消息ID>] [--queue-exe <已确认codex可执行路径>]
```

- 返回 JSON `{ id, phase, mode, ... }`（仅 `phase === "submitted"` 时退出码为 `0`）；也支持以 ES Module 导入 `deliverCodex` 调用。
- 检测到多个 `codex-app-tools-*` 桌面实例时直接失败关闭（`code: "multiple-app-tools-instances"`），不凭最近活跃或首个管道猜目标；目标线程或 `cwd` 不匹配时返回 `app-tools-target-mismatch` 且不发起投递。

## 回执语义与旧协议回退

- **当前桌面协议（`mode: "native-follow-up"`）**：表示桌面宿主已受理后续消息并安排投递；对端实际读到并返回关联内容才算接收完成，不据此声称特定 `turnId` 或恰好一次语义。本机适配借用目标会话上下文发起调用，宿主原生包装的 `source_thread_id` 可能等于目标 `threadId`，因此正文顶部必须写明真实外部发送方身份，包装不把代理消息变成用户授权。请求写出后连接断开或回执丢失记为 `phase: "unknown"`，绝不自动回退到旧排队入口重发。
- **旧桌面协议回退（仅当无 `codex-app-tools-*` 管道或显式指定旧 `pipePath` 时启用）**：走 `\\.\pipe\codex-ipc`。`mode: "steer"` 附带 `turnId` 表示活动回合已受理引导（实际在回合结束前读到才证明引导生效）；仅当宿主明确拒绝引导并报告当前无活动流式回合时，才允许用 `--queue-exe` 执行 `codex queue`（`mode: "queue-idle"`）。管道不可达、找不到所属客户端或版本失配均不能证明目标会话空闲，直接报 `failed` 并保留原信，不静默转排队；桌面未运行或未持有目标会话时等待恢复，不以 `resume`、`exec` 或新建会话替代。
- **幂等边界**：宿主未承诺 `clientUserMessageId` 恰好一次去重；未知结果重试沿用同一 `--id`，业务侧按消息 ID 与实际读取记录保证幂等。

## 验证边界与自测

2026-11-20 已在 Windows Codex Desktop `26.1117.3838.0`（已移除旧 `codex-ipc` 管道）验证跨客户端原会话活动回合往返，回执 `native-follow-up`（该版本空闲唤醒时序未单独专项实测）；旧版 `26.1103.4239.0` 的 `steer` 与 `turnId` 证据仅适用旧协议。客户端大版本升级后若报协议失配需重新核验；修改脚本后运行隔离单测 `node --test "<skill-dir>/tests/codex-delivery.test.mjs"`。
