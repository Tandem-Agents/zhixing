# @zhixing-ai/executor

Executor-role runtime for Zhixing. It supplies assignment execution, durable assignment coordination, and the ports used by an Executor host.

The executor binds a started assignment to its engine run, recovers that run when authorized and redelivers sealed results without repeating execution. See [assignment recovery and upgrade rules](https://github.com/Tandem-Agents/zhixing/blob/main/docs/modules/agent-engine/README.md).

This is an internal runtime component consumed by the Zhixing host and CLI. It is not a standalone worker product or an independently supported SDK.

End users should install `zhixing` and follow the [Zhixing user guide](https://github.com/Tandem-Agents/zhixing#readme). Report package issues through [GitHub Issues](https://github.com/Tandem-Agents/zhixing/issues).

Released under the MIT License. The license text is included in the package.
