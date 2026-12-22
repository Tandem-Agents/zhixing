# @zhixing-ai/runtime-host

Bind the model, tools and execution authority with `createRuntimeExecution`. `RuntimeHost` assembles Zhixing sessions from frozen projections. Its adapters map engine events and terminals to the owning conversation or job.

Import `runTextActions` from `@zhixing-ai/runtime-host/text-actions` for bounded JSON decisions. See [host integration and migration](https://github.com/Tandem-Agents/zhixing/blob/main/docs/modules/agent-engine/README.md) for the shared engine and recovery boundary.

This is an internal host component used by Zhixing's production runtime shapes. It is not a standalone application host or an independently supported SDK.

End users should install `zhixing` and follow the [Zhixing user guide](https://github.com/Tandem-Agents/zhixing#readme). Report package issues through [GitHub Issues](https://github.com/Tandem-Agents/zhixing/issues).

Released under the MIT License. The license text is included in the package.
