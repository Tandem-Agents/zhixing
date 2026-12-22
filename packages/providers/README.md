# @zhixing-ai/providers

LLM provider integration for Zhixing, including provider adapters, preset registration, public configuration parsing, and workspace resolution.

`createProviderModelPort(provider, options?)` adapts an `LLMProvider` to the engine’s `ModelPort`. Match the target to the actual connection, protocol, endpoint, account and model. Only use a continuation on a verified route. See the [host binding](https://github.com/Tandem-Agents/zhixing/blob/main/packages/cli/src/runtime/engine-adapters.ts).

This is a supporting runtime package consumed by Zhixing. It is not a standalone model gateway or a guarantee of an independent provider SDK surface.

End users should install `zhixing` and follow the [Zhixing user guide](https://github.com/Tandem-Agents/zhixing#readme). Report package issues through [GitHub Issues](https://github.com/Tandem-Agents/zhixing/issues).

Released under the MIT License. The license text is included in the package.
