# 产品待办

以下事项不阻塞当前主线。

- [x] **优化 AI 服务商接入体系。** 服务商连接、模型发现与配置、协议适配和终端管理已完成并通过验收。[验收记录](../tasks/model-provider-access-optimization.md#执行待办)

- [x] **外部智能体通信与消息接收能力。** 原生 `zz conversation` 命令行与窄会话端口、内部对话通信发现与新建扩展及多设备 Mesh 协调已完成并通过验收。[任务全文](../tasks/external-agent-communication.md) · [验收记录](../tasks/external-agent-communication.md#五执行待办)

- [x] **智能体运行时自我认知能力。** 精简恒定常驻提示词、五分支输入来源与扩展续接绑定、多文件 `Skill Package` v2 工具族与五大随包系统包、归一化 `/trust` `deny` 文件策略、`runtime_inspect` 与无密自诊断，以及跨设备 `≤ 256 KiB` 分块同步、v2 启用与 `local-*` 收编恢复已完成并通过验收。[验收记录](../tasks/agent-self-awareness.md#五执行待办)

- [x] **建立智能体整体评估体系。** 独立私有评测工程 `evals/`（多态 `AgentAdapter`、可插拔题族合同、双阶段因果见证与耐久虚拟时钟 `StatefulWorld`、版本化冻结判分与双边原子 `rescore`、固定分母四指标双界统计、独立进程盲测守护与 `§6.3` 归因消融闭环）及知行 `config.mcp.servers.<id>` 逐工具显式确认能力已完成并通过验收。[验收记录](../tasks/agent-evaluation-system.md#42-待办清单)

- [ ] **插件系统。** 以[愿景](../vision.md)与[架构演进方向](../architecture/evolution-direction.md)为指引，打造世界一流、卓越且经得起时间检验的插件系统。[问题描述](../tasks/plugin-system.md)

- [ ] **优化智能体运行核心（任务文档范本）。** 以[愿景](../vision.md)与[架构演进方向](../architecture/evolution-direction.md)为指引，打造世界一流、卓越且经得起时间检验的智能体运行核心。[范本全文](../tasks/runtime-core-optimization.md)

- [ ] **优化跨端协作能力。** 以[愿景](../vision.md)与[架构演进方向](../architecture/evolution-direction.md)为指引，打造世界一流、卓越且经得起时间检验的跨端协作能力。[问题描述](../tasks/cross-device-collaboration-optimization.md)

- [ ] **智能体执行沙箱。** 以[愿景](../vision.md)与[架构演进方向](../architecture/evolution-direction.md)为指引，打造世界一流、卓越且经得起时间检验的智能体执行沙箱。
  - **前置记要与架构边界：** 默认接入跨平台本地文件效果 OS 沙箱（Linux `bubblewrap`/`Landlock`、macOS `Seatbelt`、Windows 受限令牌）：这比知行现行内置工具直接跑在宿主用户权限下更强；但在架构边界上，OS 进程沙箱属于 `ToolPort` 受控执行叶子实现（我方在 [runtime-core-optimization.md](../tasks/runtime-core-optimization.md#42-语言与运行承载开放比选裁决) 已明确将该层隔离在 `ToolPort` 下沉边界内——后续无论给本地命令补多强的 OS 沙箱，`AgentEngine` 核心代码一行都不用改）。
