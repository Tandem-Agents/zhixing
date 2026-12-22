# WebFetch：已知 URL 的内容获取

`web_fetch` 获取已知 URL 的内容，返回 Markdown／文本，或交 light 模型按问题提炼。它不是搜索引擎，也不应猜测 URL。网络防护复用[网络出口](../network/architecture.md)，模型选择复用[模型角色](../providers/model-roles.md)，权限接入见[权限集成](permission-integration.md)。

## 一、输入与结果

| 参数 | 当前合同 |
|---|---|
| `url` | 必填非空字符串；HTTP／HTTPS 的合法性由网络层检查 |
| `prompt` | 可选字符串，最多 1000 字符；非空时选择提炼路径 |
| `format` | `markdown` 或 `text`，默认前者 |
| `maxChars` | 默认 100000。有限数字向下取整后须在 1000～200000。`prompt` 为空或未提供时限制本次取用的原文长度，包括命中缓存的情况 |

成功结果带 `Source: URL`。抓取失败返回错误结果。网络读取上限、原文长度与最终交付上限分别生效。[工具适配器](../../../packages/tools-builtin/src/tool-port.ts)还会对成功结果应用 100000 字符的内联限制和引擎的字节限制。

| 条件 | 行为 |
|---|---|
| `prompt` 为空或未提供 | 返回处理后的原文 |
| 有 prompt，但无 `context.llm` | 返回处理后的原文 |
| 有 prompt 且注入 LLM | 调 `context.llm.light.chat()` 提炼 |
| 提炼返回空文本、响应不完整或出错，且调用未取消 | 返回原文并说明降级原因 |

## 二、内容处理与缓存

`safeFetch → 解码 → HTML 转换 → 不可信文本净化与截断 → raw 缓存 → 原文或提炼`

- 字符集按响应 Content-Type、UTF-8／UTF-16 BOM、UTF-8 默认的顺序选取；不支持的编码退回 UTF-8，解码使用非 fatal 模式。
- 非 HTML 返回解码文本。HTML 的 Markdown 路径按需加载 turndown；text 路径去标签、折叠空白。按需加载避免未使用抓取功能时承担该转换器的加载成本，不承诺固定制品体积。
- 首次抓取按 200000 字符上限净化并缓存。每次取用再按本次请求限幅。有非空 `prompt` 时原文上限固定为 100000 字符，包括缺少提炼模型时的回退。
- 进程内 LRU 最多缓存 50 项，以 URL 和格式为键。不同问题各自提炼，提炼结果不入缓存。

缓存不设 TTL，不区分代理。命中时不重新抓取，也不重新执行网络层检查。WebFetch 不接受 Cookie 或 Bearer 参数。

## 三、提炼与不可信输入

提炼将问题、URL 与净化后的内容交给 `light` 角色，传入 `tools: []`、该角色的思考配置和取消信号。`collectModelCompletion` 检查响应是否完整，只采用去掉首尾空白的文本。提炼文本超过 100000 字符时提前停止读取并返回带截断标记的前缀。

提炼阶段遇到调用方取消时向上传播取消。其他未由本工具处理的异常交给引擎结算。空工具集合限制提炼时的操作能力，原文和摘要仍应按不可信内容处理。

## 四、权限、代理与使用提示

WebFetch 声明 `network / egress / dynamic:false`，权限参数为 `url`。默认规则仅预批准 HTTPS，来源为 `WEB_FETCH_PREAPPROVED_HOSTS`：MDN、react.dev、Python 文档、GitHub 与 raw.githubusercontent.com、Stack Overflow、英文／中文 Wikipedia、arxiv.org、npmjs.com、typescriptlang.org、Anthropic 文档，共 12 个主机。按 `https://host/**` 生成规则；用户匹配规则优先，默认规则不解除网络层防护，也不证明站点内容可信。

预批准主机只在权限层，不进入系统提示词。工具提示只说明已知 URL、提炼与原文选择、不编造地址及无 URL 时的处理；模型无需记忆系统授权明细。

Host 将运行环境代理传入工厂，再透传 safeFetch。默认自动读取环境代理，无环境配置时直连；`off` 禁用，也可显式配置代理。状态与错误中的代理描述只是诊断信息，不能承诺模型一定识别根因或所有输出必然脱敏，具体边界见网络出口专题。

## 五、失败信息

| 网络错误 | 返回信息的含义 |
|---|---|
| `url-invalid` | 地址无效及原因 |
| `ssrf-blocked` | 被阻止的 IP／网段；198.18.0.0/15 附 fake-IP 提示 |
| `redirect-blocked` | 重定向来源、目标与阻止原因 |
| `too-large` | 响应字节数超过网络读取上限 |
| `timeout` | 请求超时 |
| `dns` | 域名解析失败及原因 |
| `connect-failed` | 连接失败及原因 |
| `http-error` | HTTP 状态和最多 200 字符的响应片段 |

这些信息用于定位失败，不能单凭其中一条确定原因。

实现入口：[工具与输入校验](../../../packages/tools-builtin/src/web-fetch.ts)、[缓存与转换](../../../packages/tools-builtin/src/web-fetch/internal.ts)、[提炼](../../../packages/tools-builtin/src/web-fetch/distill.ts)、[默认规则](../../../packages/tools-builtin/src/web-fetch-rules.ts)。
