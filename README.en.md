<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/brand/readme-hero.en-static.png">
  <img src="assets/brand/readme-hero.en.png" width="100%" alt="Zhixing: an office computer, an outdoor phone and a cafe laptop in different places collaborate for one person. A companion-intelligence vision illustration, not a product interface.">
</picture>

<p>
  <a href="#getting-started">Getting started</a> · <a href="packages/cli/README.md">User guide</a> · <a href="#data-and-permissions">Data and permissions</a> · <a href="#help-and-contributing">Help and contributing</a> ｜ <a href="README.md">中文</a>
</p>

**Zhixing** (知行) is an open-source personal AI agent that runs on your own devices. Use it to think through a problem or give it a goal. With your permission, Zhixing can plan the work, carry it out, and check the results.

“What are the three things I should follow up on at tomorrow's meeting?” Zhixing can compare your meeting notes with weekly reports and write a one-page brief that flags conflicting updates and commitments with no follow-up, citing the source for each item.

## What it can do

- **Weigh your options.** Comparing two job offers? Ask Zhixing to weigh pay, commute, and opportunities for growth, then flag the questions whose answers could change your decision.
- **Agree on what counts as done.** For complex work, Zhixing can draft acceptance criteria. Once you approve them, it can break down the task and use tools to carry it out. An independent review checks the results against those criteria so Zhixing can address any gaps.
- **Reuse what works.** Like how Zhixing prepared your brief? Ask it to save the method as a skill so you can use it with new material. You can also schedule recurring work.
- **Choose your models and tools.** Pick a compatible cloud or local model for each conversation. If a task needs a new tool, Zhixing can look for a suitable service and resume the task once you approve the connection and setup succeeds.
- **Work from your messaging apps.** Tell Zhixing which app you use. If the platform's APIs and your account permissions allow it, Zhixing can help set up a connection. After identity verification and a two-way messaging test, you can send tasks and receive results there.
- **Work across devices.** One device is enough to run Zhixing. Pair your devices and you can send a task to the one with the right files and tools, provided it's online and authorized.

## Getting started

### Prerequisites

- Check the [release notes](docs/delivery/releases/0.1.0.md) for npm availability and supported platforms before installing.
- Node.js 24 or later and npm.
- Access to a model service and any credentials it requires. Some local services require no API key.

### Install and start

The interface and command help are currently in Chinese.

Run these commands in a terminal.

```text
npm install -g zhixing
zz
```

`zz` and `zhixing` launch the same program.

### Initial setup

The first time you run `zz`, the setup screen opens. You only need one primary model to get started.

1. Under “对话模型” (chat models), open “服务商连接” (provider connections). Select “新增服务商连接” (add a provider connection), choose a preset or a [custom connection](packages/cli/README.md#首次配置), and enter credentials if required.
2. Check or enter the model ID under “首次默认主模型” (initial primary model). Save the connection, then select “完成” (Done) on the main screen.

### First task

You can start chatting right away. To see Zhixing create and edit a file, try this in an empty folder.

1. Type `/work` and select “新建工作场景” (new work scene). Describe the task and give the full path to the empty folder.
2. Check the path, authorize access, and use `/work` to enter the new scene.

> I'm moving on Saturday. I get the keys at 10 am, the movers arrive at 2 pm, and I have to return the old keys by 6 pm. Work backwards from those times and include anything I need to book in advance. Create `moving-checklist.md` in this folder with a checkbox for each task.

Once the checklist is ready, say, “The movers now arrive at 4 pm. Update the same file and flag anything I might not finish in time.” Open the file again to see what changed.

## Everyday use

| To | Use |
|---|---|
| Pick up where you left off | `/resume` to reopen a conversation |
| Get different perspectives | Type `@` in a message to start a review |
| Check task progress and review results | `/advancement` |
| Switch models in the current conversation | `/model` |
| Connect a messaging app or external tool | `/config` to set up messaging channels or MCP servers |
| Collaborate with another agent or local program | [Send a message and retrieve the reply](packages/cli/README.md#与其他智能体和程序协作) (in Chinese) |
| See all interactive commands | `/help` |

In the main conversation, `/exit` closes the interface and leaves Zhixing running in the background. To stop the service, run `zz stop` in a shell. Before upgrading, follow the [maintenance stop procedure](packages/cli/README.md#升级与卸载). For device pairing, backup, and recovery, see the [user guide](packages/cli/README.md) (in Chinese).

## Data and permissions

- Zhixing stores conversation history and runtime state on your devices. Each device stores its own API keys and other credentials locally.
- The model service receives your requests and relevant context, which can include file contents and tool results. External services have their own data policies and may charge for use.
- File edits and commands have real effects. Grant access only to the folders you need. Zhixing's permission and confirmation controls do not provide an operating-system sandbox.

See the [security policy](SECURITY.md). Please [report vulnerabilities privately](https://github.com/Tandem-Agents/zhixing/security/advisories/new) and keep the details out of public issues.

## Help and contributing

- Run `zz doctor` first. If you need to [open an issue](https://github.com/Tandem-Agents/zhixing/issues), include the output of `zz --version` and steps to reproduce the problem with sensitive details removed.
- Explore the [product direction](docs/product/direction.md) and [architecture](docs/architecture/overview.md) (in Chinese).
- Embed the [standalone agent engine](packages/agent-engine/README.md) or [migrate an existing integration](docs/modules/agent-engine/README.md) (in Chinese).
- To contribute, read the [contributing guide](CONTRIBUTING.md) and [code of conduct](CODE_OF_CONDUCT.md).

---

<p align="center">
  Understanding informs action. Action deepens understanding.<br>
  <a href="LICENSE">MIT License</a> · <a href="assets/brand/readme-hero.en-static.png">Static image</a>
</p>
