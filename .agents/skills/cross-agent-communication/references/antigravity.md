# Antigravity 接收说明

Antigravity App 提供向既有会话投递消息的原生命令 `agentapi send-message <conversation_id> <正文>`，但外部调用依赖宿主注入的私有运行上下文（`ANTIGRAVITY_LS_ADDRESS` 等），普通终端无法直接调用，也不得读取其他进程环境、提取凭据或改用 `new-conversation` / 界面模拟代替原会话接收。跨客户端投递统一由宿主管理的 Sidecar（见[官方 Sidecar 说明](https://antigravity.google/docs/sidecars/#agentapi)）运行内置脚本 [`scripts/antigravity-bridge.mjs`](../scripts/antigravity-bridge.mjs) 监听本地请求队列代调原生命令。

## 本机配置与调用命令

1. **Sidecar 绑定**：在 `~/.gemini/config/sidecars/<sidecar-id>/sidecar.json` 中将启动命令指向 `node "<skill-dir>/scripts/antigravity-bridge.mjs" --config "<工作区>/collab/antigravity/config.json" listen`，并在 `~/.gemini/config/config.json` 中启用该 `<sidecar-id>` 及对应 `projectId`。
2. **本机配置**（默认读取当前工作区 `collab/antigravity/config.json`，也可传 `--config <路径>`；不含任何凭据）：
   ```json
   {
     "projectId": "<Antigravity项目ID>",
     "sidecarId": "<已启用的Sidecar标识>",
     "conversationId": "<默认接收的conversation_id>",
     "nativeExecutable": "<Antigravity可执行文件绝对路径>",
     "targets": { "<可选目标别名>": "<对应conversation_id>" }
   }
   ```
3. **日常收发与状态命令**：
   ```text
   node "<skill-dir>/scripts/antigravity-bridge.mjs" [--config <配置文件>] status
   node "<skill-dir>/scripts/antigravity-bridge.mjs" [--config <配置文件>] send --id <消息ID> [--to <目标别名或会话ID>] --file <正文.md>
   node "<skill-dir>/scripts/antigravity-bridge.mjs" [--config <配置文件>] status --id <消息ID>
   node "<skill-dir>/scripts/antigravity-bridge.mjs" [--config <配置文件>] ack --id <消息ID> --evidence <对端关联回信或结果文件>
   ```

单条正文长度须在 `1～8000` 字符内，超长材料落盘后在正文中引用路径。同一 `--id` 重复提交相同目标是幂等的，正文或目标不一致直接报 `message-id-content-conflict`；更换目标绑定前须先结清旧请求，不得把旧信改投新会话。收到对端实际读取后的关联回复再执行 `ack`，工具清理 `requests/<ID>.json` 临时正文并保留不可变回执与证据路径。

## 排障与验证边界

`receipts/` 目录按不可变分文件写入，读取优先级固定为 `<ID>.ack.json`（`received`）→ `<ID>.result.json`（`submitted` / `failed` / `unknown`）→ `<ID>.json`（`dispatching`）；不带 ID 的 `status` 同时报告 `listenerAlive` 与 `loadedSourceMatches`（核验运行中进程是否已加载当前磁盘脚本）。

| 现象 | 原因判别 | 处理 |
| --- | --- | --- |
| 间歇成功、间歇 `unknown` | 旧宿主退出后若有残留 `listen` 孤儿进程未退，会持失效的旧宿主上下文与新实例争抢请求。按脚本路径排查所有 `listen` 进程并逐一核对其父宿主进程是否存活；`ready.json` 只记录单实例，不能排除其他孤儿进程。 | 核实完整命令行与父进程后，仅终止已失去父宿主的孤儿接收进程，由当前宿主接管；脚本内置“认领前核验父宿主存活、父宿主退出 1 秒内自退”防护，维护时不得移除。 |
| 对端已读并回信，本地仍显 `dispatching` 或 `unknown` | 核对关联回信、回执与 `worker-error.json`。若对端已产生关联回信，而本地写回执时遇临时文件锁，则故障在本地回执落盘而非原生投递失败。 | 凭真实关联回信直接执行 `ack --id <ID> --evidence <回信文件>`，绝不重投已读消息；保持认领、结果与确认分文件不可变写入，不覆盖原文件。 |

排除上述两类情况后，按结果回执中的白名单字段 `failure.rpcCode`、`failure.categories`、`exitCode`、`killed` 定位宿主或原生入口故障（严禁把消息正文或原生 stderr 原文写入回执）。已认领的 ID 绝不二次自动调用原生发送；遇 `unknown` 或遗留 `dispatching` 经对账确认对端未收到且故障已消除后，换用新 `--id` 重投并在正文注明原请求 ID。

2026-11-13 已在 Windows Antigravity App `2.31.2` 验证 Sidecar 加载、固定原会话实际读取与关联回执；目标会话忙时投递是否立即入回合或排队尚未专项实测，不承诺回合内引导。修改脚本后运行隔离单测 `node --test "<skill-dir>/tests/antigravity-bridge.test.mjs"`。
