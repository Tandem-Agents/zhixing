# @zhixing-ai/agent-engine

Zero-dependency TypeScript ESM agent runtime core for [Zhixing](https://github.com/Tandem-Agents/zhixing#readme) (`zhixing`): single-writer fact-transition state machine, out-of-order-safe causal concurrent scheduler, cross-protocol cache-friendly view projection, and narrow four-way port contracts.

## Installation

Install the full Zhixing CLI via `npm install -g zhixing`, or embed this standalone core package directly in Node.js `>=24.0.0`.

## Entrypoints

- `@zhixing-ai/agent-engine`: `createAgentEngine`, `runAgent`, `MemoryJournal`, `ResourceLockCoordinator`, `InMemoryBudgetLease`, `DefaultPolicyGate`, and structured errors.
- `@zhixing-ai/agent-engine/contracts`: pure language-agnostic data contracts and narrow port interfaces.
- `@zhixing-ai/agent-engine/strategies`: detachable `ToolVisibilityStrategy` and `ContextTransformPort` implementations.

## Model and tool startup

A journal used to make model requests or execute tools implements `admitStart(request, begin)`. The request distinguishes a model start from a named tool. The model start includes the first iterator pull, and revoking a tool applies only to tools. The journal checks the active writer and current controls and invokes `begin()` synchronously under the same protection used to commit cancellation and revocation. Both built-in journals provide it. A journal adapter forwards this operation to its backing authority. If it is absent, tool execution returns `start_authority_unavailable`. The journal releases its protection after the callback returns. The engine awaits the first model frame or tool result separately, so a running tool can receive cancellation.

A durable adapter that starts tools also forwards `listUnverifiedWritersInDomain`. The engine uses that index to restore locks held by unfinished work across hosts. Without it, resource acquisition reports `writer_index_unavailable`. Journal adapters forward run addresses unchanged. Public run IDs are strings, and internal coordination streams have a separate typed address.

A declarative batch strategy submits its ordered leaf calls through `ctx.runBatch(calls)`. Its own schema determines those calls. The engine records the plan before starting a durable leaf and uses the recorded positions and receipts when resuming. An explicit plan is declared once. A strategy using the older per-leaf invocation API records the sequence as it runs. Resume adopts completed leaves by identity and preserves the wrapper’s own return value or error. A parked continuation carries its returned prefix and remaining calls. The built-in code-mode strategy restores its saved configuration. A custom program required to finish an interrupted wrapper can be supplied on resume. A strategy can also expose a pure `describeBatch(args)` projection to describe unstarted leaves when a checkpoint fails.

## Foreground children

Creating a foreground child commits its named journal header and the parent's relationship together. A journal that supports sub-runs implements conditional creation in `commitMultiRun`: a negative-one expected version requires absence, and the `create` field supplies the same named identity and persisted specification used by `openRun`. An absence check without entries is a read condition. Existing runs keep their creation identity on retry.

The host coordinator grants a tool its data lease and execution capacity together. Custom coordinator overrides forward the acquisition options. An ordinary parent keeps its real resource lease while delegating to a child. A nested request that would close a wait cycle receives `nested_resource_cycle` before the child starts.

## Reporting that a writer has stopped

Keep the `dispatchPermit` from the tool's execution context with its stop evidence. When a recovered call may have issued a second dispatch, include the permit for the stopped dispatch in `writer_termination_proof` or in a `late_reconciliation_receipt` with `writerStopped: true`. A bound external job can report its `jobId`. For an older dispatch with no recorded permit, use `dispatchVersion`, the version of its original `dispatch_intent` journal record. Every selector is scoped to its run and call.

Before a second dispatch, a proof can identify the writer by `callKey` alone. After the dispatch identity changes, both executions may still be able to write. The engine requires a specific selector and holds the resource until every outstanding writer is accounted for. Retrying the same command ID returns its original receipt.

## Opening and resuming a run

Forward the `initialEntries` supplied to a durable journal's `openRun`. The built-in journal publishes the original input, frozen history and initial context together. Set `initialEntriesCommitted` on a successful creation receipt only when that entire batch was committed. The engine verifies older adapters through their journal state. A foreground child publishes that same opening in its parent's creation transaction. A ready run can be claimed immediately. A journal adapter that implements `claimRun` should forward its claim ID and retain the corresponding `writer_claim` record until the active epoch ends. Without `claimRun`, the engine claims through a version-checked append. A lost acknowledgement can then be tied to the original caller without taking over a peer. An older reservation that contains only an identity needs the matching original `open` request to supply the input.

An explicit history and unattended approval policy are part of the request identity. A repeated `fork_prefix` spawn uses the prefix committed for the original child. On recovery, that prefix remains available to the model while step, settlement and usage accounting start at the child's own request. Inbox delivery is counted only after the opening input. A queued command can therefore reuse an ID from the opening or its inherited history. If a legacy opening boundary is ambiguous and the retained records cannot resolve it, recovery reports the missing evidence before claiming the run.

## Durable budget recovery

A subtree promotion records the attempt and transfer IDs used to divide earlier charges from the new background budget. Each payment amount stays on its original transfer fact. For an older journal, recovery uses the order established by retained commits. If those commits admit different balances, the headroom calculation raises `historical_transfer_order_unknown` before assigning more quota.

## In-memory capacity

For named `open(runId, spec, inputId)` calls, the in-memory journal retains accepted identities and their results for its lifetime. At capacity, an existing key can still replay its result. A fresh key receives `MemoryJournalCapacityError` before model or tool execution. The default journal has 768 named slots (256 full histories plus 512 compacted histories). Anonymous `run(spec)` calls use separate transient slots, released after completion and writer cleanup. Hosts that need to accept new named runs continuously can supply a durable journal.

## License

Released under MIT. See [Zhixing documentation](https://github.com/Tandem-Agents/zhixing#readme) for project guides.
