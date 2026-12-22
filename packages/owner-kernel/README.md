# @zhixing-ai/owner-kernel

Conversation-owner kernel for Zhixing. It coordinates conversation authority, durable run admission and commit, confirmation aggregation, assignments, and related ownership boundaries.

The owner accepts a sealed result once and publishes the committed projections. Scheduler jobs have their own authority. See [assignment recovery](https://github.com/Tandem-Agents/zhixing/blob/main/docs/modules/agent-engine/README.md) for the distinction between engine completion and product commit.

This is an internal consistency component consumed by Zhixing's host and server layers. It is not a standalone persistence product or an independently supported SDK.

End users should install `zhixing` and follow the [Zhixing user guide](https://github.com/Tandem-Agents/zhixing#readme). Report package issues through [GitHub Issues](https://github.com/Tandem-Agents/zhixing/issues).

Released under the MIT License. The license text is included in the package.
