# @zhixing-ai/agent-engine

Drive an agent with your own model and tools. This TypeScript ESM package has no runtime dependencies. It schedules calls, pairs results and keeps a single journal of run facts.

## Run a model and a tool

Use Node.js 24 or newer with ES modules. To embed the engine, install only this package. Check [release availability](https://github.com/Tandem-Agents/zhixing/blob/main/docs/delivery/releases/0.1.0.md) first. Before publication, install the local candidate tarball with `npm install ./zhixing-ai-agent-engine-0.1.0.tgz`. Once published, use `npm install @zhixing-ai/agent-engine`. For the complete assistant, use `npm install -g zhixing` after publication.

Save this as `read.mts` and run `node read.mts`. It prints `green`. The local model asks for a read, then answers with the value actually returned to it. No network, credentials or product configuration are needed.

```ts
import { createAgentEngine, DefaultPolicyGate, type EngineRunSpec, type ModelPort } from "@zhixing-ai/agent-engine"

const modelPort: ModelPort = {
  canContinue: () => false,
  async *stream({ messages, abortSignal }) {
    abortSignal.throwIfAborted()
    const result = messages.at(-1)?.blocks.find(block => block.type === "tool_result")
    if (result) {
      const part = result.content[0]
      if (result.isError || part?.type !== "text") throw new Error("Read failed")
      yield { type: "text_delta", text: part.text }
      yield { type: "turn_end", stopReason: "end_turn" }
      return
    }
    const call = { sourceIndex: 0, providerCallId: "read-1" }
    yield { type: "tool_call_start", ...call, name: "read_flag" }
    yield { type: "tool_call_delta", ...call, argsFragment: "{}" }
    yield { type: "tool_call_end", ...call }
    yield { type: "turn_end", stopReason: "tool_use" }
  },
}

const engine = createAgentEngine({ modelPort })
const spec: EngineRunSpec = {
  target: {
    provider: "demo", endpoint: "local", authDomain: "example",
    protocol: "local", model: "reader",
  },
  input: "What color is the flag?",
  tools: [{
    name: "read_flag", version: "1", schema: { type: "object" },
    effectClass: "pure_read", conflictDomain: "flags",
    async execute() { return "green" },
  }],
  governance: { policyGate: new DefaultPolicyGate({ allowedTools: ["read_flag"] }) },
  limits: { maxSteps: 2 },
}
const result = await engine.run(spec)
if (result.status !== "completed" || result.settlements[0]?.status !== "ok")
  throw new Error(result.error?.message ?? result.status)
console.log(result.finalOutputText)
```

`runAgent(modelPort, spec, options?)` is the one-call form. A real `ModelPort` sends the projected messages and tools, honors `abortSignal`, preserves call IDs and source order, reports usage and closes each response with its actual stop reason. Supply non-secret connection, account, protocol and model identities in `target`. Enable continuation only for a compatible source and verified prefix. Declare input modalities the adapter can actually send. Unsupported media is rejected by default.

## Control a run and recover it

Use `const handle = await engine.open(runId, spec, inputId)` when you need control or recovery. Keep both IDs for the original request. A repeat with the same content retrieves that run. A different request needs fresh IDs.

- Consume `engine.observe(handle, cursor)` for `{ cursor, event }`. Resume from the last processed fact cursor. Progress can be coalesced or lost. Use `await handle.getSnapshot()` to inspect committed state. A parked run is still open.
- Call `await engine.submit(handle, commandId, command)`. Repeat an ID only with the same command. `append_input` and `steer` take `parts`, for example `[{ type: "text", text: "Only read" }]`. Steering can fall back to the next step. Use `cancel` to stop the run or `revoke_permission` with a `toolName` to withdraw access. Check the receipt and any final `unconsumedInputs`. Admission alone does not prove delivery.
- Before awaiting a terminal that needs approval, service `approval_requested`. Authenticate the decision maker, show the exact operation and submit `{ type: "approval_decision", requestId: event.ticket.requestId, approved }` before expiry. Use a fresh decision ID for each decision. Edited arguments require revalidation. Background completion uses `external_job_result` bound to the original job.
- Inspect `await handle.waitForTerminal()`. Only `completed` carries a finished answer. Check each settlement even on success. `failed`, `cancelled` and `limit_exceeded` can retain partial output. For `uncertain`, investigate `unconfirmedEffects` by original identity before considering further action. Cancellation cannot undo an effect. Deliver the terminal to your business store idempotently by run and terminal identity.

For unattended runs choose `unattendedPolicy` explicitly. `auto_deny` rejects requests that need approval. `park_for_assignee` binds a named assignee and a finite wait. `narrow_allow_within_profile` can allow listed tools without a prompt if no approval is required by the narrowed profile or inherited authority. Other approval requests are denied. No mode overrides an explicit denial.

The default journal lives in memory. Use `FileTransactionalJournal` from `@zhixing-ai/agent-engine/durable` for cross-restart approval, background jobs and tools marked `durable_journal_required`. A memory run cannot dispatch a call that requires durability. In particular, `DefaultPolicyGate` requests cross-restart tickets for `approvalRequiredTools`. Check `terminal.durabilityRequired` when diagnosing a refusal. Protect the journal directory as application data.

To make the example durable, import `FileTransactionalJournal` from that entry and pass `journal: new FileTransactionalJournal({ rootDir: "./runs" })` alongside `modelPort`. Replace `await engine.run(spec)` with `await (await engine.open("flag-1", spec, "input-1")).waitForTerminal()`. After a restart, reopen the same journal, recreate the model port, then call `await engine.resume("flag-1", { tools: spec.tools, governance: spec.governance })`. Resume returns a handle. Rebind any required strategies too. Supply the original authority or narrower permissions. Never start a replacement run to find out whether a write finished.

For a worker, page through `engine.scanRunnable(nowMs, cursor)` using `nextCursor` and resume eligible IDs. A live parked handle can wake on a submitted decision, completion or cancellation. Set `autoResumeParked: false` for explicit wakeup. A restarted worker must arrange its own wakeups, including deadlines.

## Bind a tool safely

Classify each tool by its real effects. Unknown effects default to `external` and an unspecified conflict domain to `*`. Only an authorized, conflict-free `pure_read` with complete arguments can run early. Declare actual resource keys and validate arguments against a supported object schema. Keep permissions in `governance.policyGate`. Execution order and completion order may differ. The engine pairs results in source order.

When output can exceed the inline limit, configure `spillPort` and inspect `outputTruncated`, `spillStatus` and `spillRef`. A failed or partial spill cannot provide the complete original. Authorize retrieval against the original settlement.

For writes, enforce the permit, writer epoch and required resource version at the destination through the final commit. Claim CAS or idempotency only when the destination enforces it. Record durable receipts and provide a read-only `reconcile` where available. After an uncertain write the engine withholds further unstarted mutations in the same batch. A writer may still hold the target after an execution slot is released.

## Migrating an embedding

Replace `@zhixing-ai/core/loop` calls to `runAgentLoop` or `drainAgentLoop` with `run` or `open` above. Translate provider frames at `ModelPort` and register `EngineToolSpec` entries. Remove host loops that retried model calls or manufactured missing tool results. The former `@zhixing-ai/core/tool-loop` text workflow is available to Zhixing hosts as `runTextActions` from `@zhixing-ai/runtime-host/text-actions`. For the other moved symbols, session assembly and upgrade rules, see the [migration guide](https://github.com/Tandem-Agents/zhixing/blob/main/docs/modules/agent-engine/README.md).

## Entrypoints

- `@zhixing-ai/agent-engine`: `createAgentEngine`, `runAgent`, `MemoryJournal`, `ResourceLockCoordinator`, `InMemoryBudgetLease`, `DefaultPolicyGate`, and structured errors.
- `@zhixing-ai/agent-engine/durable` adds `FileTransactionalJournal`, `FileArtifactSpillStore`, recovery and shared budget utilities to the same runtime. Import file-backed hosts from this entry. A default `runAgent` call through the root entry needs no file storage.
- `@zhixing-ai/agent-engine/contracts` exports the data and port types, structured errors and contract helpers.
- `@zhixing-ai/agent-engine/schema` and `@zhixing-ai/agent-engine/file-lock` let adapters use schema checks and file operations without loading the execution engine.
- `@zhixing-ai/agent-engine/strategies` exports `createOnDemandToolSearchStrategy`, `createCodeModeOrchestrationStrategy` and `createContextTransformPipeline`. Bind search or code mode to `toolVisibilityStrategy` and the pipeline to `contextTransform`. Text-to-call repair is off by default. A repaired proposal still needs schema, policy and execution checks.

## Custom journal adapters

A journal used to make model requests or execute tools implements `admitStart(request, begin)`. The request distinguishes a model start from a named tool. The model start includes the first iterator pull. A tool revocation applies only to tools. The journal checks the active writer and current controls and invokes `begin()` synchronously under the same protection used to commit cancellation and revocation. Both built-in journals provide it. A journal adapter forwards this operation to its backing authority. If it is absent, tool execution returns `start_authority_unavailable`. The journal releases its protection after the callback returns. The engine awaits the first model frame or tool result separately, so a running tool can receive cancellation.

A durable adapter that starts tools also forwards `listUnverifiedWritersInDomain`. The engine uses that index to restore locks held by unfinished work across hosts. Without it, resource acquisition reports `writer_index_unavailable`. Journal adapters forward run addresses unchanged. Public run IDs are strings, and internal coordination streams have a separate typed address.

If a journal implements `getCommandReceipt(runId, commandId)`, return the original digest and current receipt together. Preserve the command identity when forwarding. An unknown response is a reason to check the same command again, never to submit a new one.

A declarative batch strategy submits its ordered leaf calls through `ctx.runBatch(calls)`. Its own schema determines those calls. The engine records the plan before starting a durable leaf and uses the recorded positions and receipts when resuming. An explicit plan is declared once. A strategy using the older per-leaf invocation API records the sequence as it runs. Resume adopts completed leaves by identity and preserves the wrapper’s own return value or error. A parked continuation carries its returned prefix and remaining calls. The built-in code-mode strategy restores its saved configuration. A custom program required to finish an interrupted wrapper can be supplied on resume. A strategy can also expose a pure `describeBatch(args)` projection to describe unstarted leaves when a checkpoint fails.

## Foreground children

Creating a foreground child commits its named journal header and the parent's relationship together. A journal that supports sub-runs implements conditional creation in `commitMultiRun`: a negative-one expected version requires absence, and the `create` field supplies the same named identity and persisted specification used by `openRun`. An absence check without entries is a read condition. Existing runs keep their creation identity on retry.

The host coordinator grants a tool its data lease and execution capacity together. Custom coordinator overrides forward the acquisition options. An ordinary parent keeps its real resource lease while delegating to a child. A nested request that would close a wait cycle receives `nested_resource_cycle` before the child starts.

## Reporting that a writer has stopped

Keep the `dispatchPermit` from the tool's execution context with its stop evidence. When a recovered call may have issued a second dispatch, include the permit for the stopped dispatch in `writer_termination_proof` or in a `late_reconciliation_receipt` with `writerStopped: true`. A bound external job can report its `jobId`. For an older dispatch with no recorded permit, use `dispatchVersion`, the version of its original `dispatch_intent` journal record. Every selector is scoped to its run and call.

Before a second dispatch, a proof can identify the writer by `callKey` alone. After the dispatch identity changes, both executions may still be able to write. The engine requires a specific selector and holds the resource until every outstanding writer is accounted for. Retrying the same command ID returns its original receipt.

## Opening and claiming a durable journal

Forward the `initialEntries` supplied to a durable journal's `openRun`. The built-in journal publishes the original input, frozen history and initial context together. Set `initialEntriesCommitted` on a successful creation receipt only when that entire batch was committed. The engine verifies older adapters through their journal state. A foreground child publishes that same opening in its parent's creation transaction. A ready run can be claimed immediately. A journal adapter that implements `claimRun` should forward its claim ID and retain the corresponding `writer_claim` record until the active epoch ends. Without `claimRun`, the engine claims through a version-checked append. A lost acknowledgement can then be tied to the original caller without taking over a peer. An older reservation that contains only an identity needs the matching original `open` request to supply the input.

An explicit history and unattended approval policy are part of the request identity. A repeated `fork_prefix` spawn uses the prefix committed for the original child. On recovery, that prefix remains available to the model while step, settlement and usage accounting start at the child's own request. Inbox delivery is counted only after the opening input. A queued command can therefore reuse an ID from the opening or its inherited history. If a legacy opening boundary is ambiguous and the retained records cannot resolve it, recovery reports the missing evidence before claiming the run.

A forwarding journal preserves the authority identity from real opening and claim receipts and nonempty snapshots. This lets distinct facades over the same store share locks, capacity and accounting. An in-process adapter forwards the opening preconditions and, for single-stream budget reservations, the active-run condition on the coordination entry. Empty reads have no registration side effects. Explicit local lock choices for a shared memory authority must agree.

For cross-process limits, a journal adapter must also forward `tryAcquireExecutionSlot` to the same storage authority. The built-in file journal serializes grants across processes. In-memory slots are shared by engines using the same in-process journal authority.

A named opening binds the caller's policy ceiling and budget declaration. Repeat the original request to retrieve its result. Use `resume` to rebind implementations or narrow access. A child can inherit rates only when the provider, endpoint, protocol, account domain and model still match. Supply verified `pricing` with a different target when a monetary hard limit applies. Missing rates prevent a billable start.

## Foreground delegation

`spawnSubRun` is a host operation. Watching a child's handle does not release a running tool's execution slot. A tool that waits on such a handle can exhaust a saturated tree. Register a foreground delegation when the child should complete the tool's work.

```ts
import type { EngineToolSpec } from "@zhixing-ai/agent-engine"

const delegate: EngineToolSpec = {
  name: "delegate",
  version: "1",
  schema: { type: "object" },
  effectClass: "pure_read",
  conflictDomain: "reports",
  executionMode: "foreground",
  async execute() {
    return { kind: "delegate", input: "Read the latest report", allowedTools: ["read_report"] }
  },
}
```

The registered domain or resolved resources must cover the delegated work. A read-only delegation cannot start a write. The tool returns data and exits. The engine owns the child identity, execution capacity, approval waits, cancellation and result pairing. It inherits the original authority and may further narrow it. Register the permitted child tools in the parent catalog. Do not return a callback, a target, a history grant or a second tool catalog. Ordinary JavaScript nested calls cannot suspend a caller's continuation. Use a top-level invocation or a declared batch for a delegating tool.

A registered tool may supply a pure `projectForegroundResult` function to format the child's final text, status, usage and tool count. Return text or `{ text, isError: true }`. Keep the projection deterministic and bump the tool version when changing it. The same projection can run during recovery. The engine retains authority over status, effect receipts and output limits. A missing or incompatible required projection produces a status-only response.

The engine validates execution capacity before creating a run or replacing its writer. Use a positive safe integer for `maxConcurrentTools`. Anonymous in-memory runs release their generated foreground descendants together after pairing and closure. Named runs and unresolved responsibilities retain their identities.

Use `spawnSubRun` for a host-created child. `detachSubRun` transfers an eligible foreground subtree and its remaining obligations to a background controller in one transaction. Keep the same transfer ID, parent, child and terms to retrieve a lost receipt. A different journal authority or a separate payer that would have to decide the balance independently cannot take this transfer. After a successful transfer, direct further control to the new owner. Parent cancellation applies to the remaining foreground tree.

## Tool catalogs on handoff

Supply `catalogRev` to freeze the set of tool declarations. After `updateToolCatalog`, await its acknowledgment before handing a shared run to another engine. The replacement affects subsequent model snapshots. Rebinding implementations cannot restore a removed entry. An unversioned host may bind a new name on a later step within the original policy ceiling. An incompatible replacement cannot inherit a pending approval. Change the tool version when changing a callback's semantics.

## Shared budgets and recovery

Reuse a single `InMemoryBudgetLease` to share a balance across engines. Within one journal, leases with the same explicit `leaseId` share that account too. Independent journals with unrelated objects can use the same local name. For cross-process spending, use a shared transactional journal or an external payer with atomic grants.

An external `BudgetLease` uses one stable `authorityId` per account. With no ID, reuse the same object. The account enforces its own limit. A lower client ceiling applies to total account spend for that delegation and its descendants. A new delegation uses its own ceiling. Keep the original `attemptId` through reservation, settlement and withdrawal. A delayed payment acknowledgement never frees a hold.

If any charge still lacks a verified price or upper bound, return `costUnknown: true` in the account snapshot. Keep the known amounts in the cost totals. A hard monetary ceiling requires a verifiable balance at reservation and again at first contact. An explicit zero price counts as known. For a delegated account, forward `ancestorCostUnverifiable` when a parent cannot prove room under its own hard limit.

Forward the full reservation request and receipt. An in-process payer can read the live `commitment` on a request. A payer that spans processes needs a shared admission authority that receives increases and rechecks each queued call at first contact, or independently allocated slices. Copying a number across a transport cannot convey later changes. Returning `pendingByAttempt` from `snapshot()` lets the engine distinguish amended holds from unrelated grants. With totals alone it reserves for increases until their inclusion is confirmed.

A subtree promotion records the attempt and transfer IDs used to divide earlier charges from the new background budget. Each payment amount stays on its original transfer fact. For an older journal, recovery uses the order established by retained commits. If those commits admit different balances, the headroom calculation raises `historical_transfer_order_unknown` before assigning more quota.

## In-memory capacity

For named `open(runId, spec, inputId)` calls, the in-memory journal retains accepted identities and their results for its lifetime. At capacity, an existing key can still replay its result. A fresh key receives `MemoryJournalCapacityError` before model or tool execution. The default journal has 768 named slots (256 full histories plus 512 compacted histories). With the engine-owned default journal, anonymous `run(spec)` calls use separate transient slots, released after completion and writer cleanup. Hosts that need to accept new named runs continuously can supply a durable journal.

## License

Released under MIT. See [Zhixing documentation](https://github.com/Tandem-Agents/zhixing#readme) for project guides.
