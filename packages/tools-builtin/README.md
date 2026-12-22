# @zhixing-ai/tools-builtin

Zhixing's built-in file, search, shell, web-content, scheduling, and Skill tools, implemented against the runtime's permission and effect boundaries.

`createBuiltinToolPort(tools, { workingDirectory, ...options })` adapts authorized definitions to `EngineToolSpec` entries. For recoverable file writes, bind `durableReceiptDir` and `fenceVerifier` to the same journal authority. Strong conditional writes require destination support. See the [host binding](https://github.com/Tandem-Agents/zhixing/blob/main/packages/cli/src/runtime/engine-adapters.ts).

This is a tool implementation package consumed by Zhixing's runtime. It is not a standalone command suite or an independently supported tool SDK.

End users should install `zhixing` and follow the [Zhixing user guide](https://github.com/Tandem-Agents/zhixing#readme). Report package issues through [GitHub Issues](https://github.com/Tandem-Agents/zhixing/issues).

Released under the MIT License. The license text is included in the package.
