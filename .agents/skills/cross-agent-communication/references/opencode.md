# OpenCode 接收说明（机制与实例参考）

**本技能未内置 OpenCode 桥接脚本与宿主插件。** 仅在当前环境已额外部署本地文件桥（如 `collab/bridge/`）且 OpenCode 宿主已安装对应接收插件时可按该实例说明调用；未部署环境不得假定可用或直接执行命令，需要接通时先如实报告缺口并按用户授权评估。

| 项目 | 机制与边界 |
| --- | --- |
| 接收身份 | 信件绑定的固定 `ses_...` 会话 ID（不按岗位别名或最近活跃会话猜测） |
| 接收方式 | 已加载的宿主内插件通过既有 server 的 `client.session.promptAsync` 向目标 session 注入异步提示 |
| 凭据边界 | 插件在既有 server 内部使用自身 client，不向外部发送方暴露任何认证凭据 |
| 结果含义 | API 接受或文件移入 `processed/` 仅代表传输步骤完成，不代表模型已读取处理或业务任务验收通过 |

## 本地文件桥实例调用约定

在已部署 `collab/bridge/` 的环境中，首次使用或绑定变化时先读其本地 `README.md` 并运行 `node collab/bridge/bridge.mjs status` 核对插件在线与身份映射（已知正常且身份未变时不逐信重测）：

```powershell
node collab/bridge/bridge.mjs send --from <发送方别名> --to <OpenCode绑定别名> --thread "<事项标识>" --phase "<阶段>" --expectation <reply|none> --summary "<摘要>" --body-file "<正文.md>"
```

正文先完整落盘再触发唤醒通知，用 `--body-file` 避免命令行转义失真；传输元数据（`id, from, to, from_ref, to_ref, created_at, expectation, thread, phase, summary` 及回复 `reply_to`）只在文件桥 front matter 记录一次，不在正文重复拼装信封，也不截断或改写原内容。缺目标/模型、权限拒绝或插件离线时如实记录；已排队信件不因配置修改而改投，未知结果先核对原消息 ID 不盲目换新 ID 重发，且须区分磁盘插件源码更新与运行中 server 实际加载版本。
