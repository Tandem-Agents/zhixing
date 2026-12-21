import { createHash, randomUUID } from "node:crypto";
import type {
  CreateAgentEngineOptions,
  EngineControlSurface,
  EngineRunSpec,
  FactEvent,
  JournalRecord,
  ModelStreamFrame,
  NormalizedTokenUsage,
  ProjectedModelMessage,
  RunHandle,
  RunTerminal,
  ToolCallItem,
  ToolSettlementItem,
} from "@zhixing-ai/agent-engine";

/** Only the three-turn minutes scenario. No candidate implementation, process manager or recovery subsystem. */
export function referenceEngine({ modelPort, journal }: CreateAgentEngineOptions): EngineControlSurface {
  if (!journal) throw Error("The reference scenario requires a journal");
  const store = journal;
  let spec: EngineRunSpec;
  let handle: RunHandle;
  let version = 0;
  let seq = 0;
  let cursor = 0;
  const epoch = 1;
  const signal = new AbortController().signal;
  let resolve!: (terminal: RunTerminal) => void;
  const result = new Promise<RunTerminal>(ready => { resolve = ready; });
  const messages: ProjectedModelMessage[] = [];
  const settlements: ToolSettlementItem[] = [];
  let approval: { id: string; approved?: boolean } | undefined;
  const totals = {
    totalInputTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    authoritative: true,
  };
  const append = async (...rows: JournalRecord["entry"][]) => {
    version = (await store.append(handle.runId, version, epoch, rows)).version;
  };
  const fact = (runId: string) => ({ runId, seq: ++seq, version: version + 1, channel: "fact" as const });
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  return {
    async open(runId, request, inputId) {
      if (handle) throw Error("Only one run is supported");
      spec = request;
      const parts =
        typeof spec.input === "string" ? [{ type: "text" as const, text: spec.input }] : spec.input;
      const opened = await store.openRun({
        runId,
        inputId,
        payloadDigest: digest(inputId),
        writerEpoch: epoch,
        initialEntries: [
          { kind: "fact", event: { ...fact(runId), type: "run_opened", inputId } },
          { kind: "canonical", item: { kind: "user_input", commandId: inputId, parts, seq: ++seq } },
        ],
      });
      if (!opened.created) throw Error("Unexpected replay");
      version = opened.version;
      messages.push({ role: "user", blocks: parts });
      handle = {
        runId,
        inputId,
        created: true,
        getSnapshot: () => store.snapshot(runId),
        waitForTerminal: () => result,
      };
      return handle;
    },
    async submit(id, commandId, command) {
      if (
        id !== handle.runId ||
        command.type !== "approval_decision" ||
        !approval ||
        command.requestId !== approval.id ||
        approval.approved !== undefined
      )
        throw Error("Invalid decision");
      approval.approved = command.approved;
      return { runId: handle.runId, commandId, status: "consumed" };
    },
    async resume(id) {
      if (id !== handle.runId || approval?.approved === undefined) throw Error("Missing decision");
      await append({ kind: "parked_state", state: null });
      return handle;
    },
    async *observe() {
      const { runId } = handle;
      const policy = spec.governance!.policyGate!;
      const budget = spec.governance!.budgetLease!;
      const tools = spec.tools!;
      for (let step = 1; step <= 3; step++) {
        const attemptId = randomUUID();
        const hold = await budget.reserve({
          runId,
          attemptId,
          estimatedInputTokens: Buffer.byteLength(JSON.stringify(messages)),
          effectiveMaxOutputTokens: 128,
          pricingKnown: false,
          abortSignal: signal,
        });
        if (!hold.granted) throw Error("No budget");
        let text = "",
          args = "";
        let start: Extract<ModelStreamFrame, { type: "tool_call_start" }> | undefined;
        let usage: NormalizedTokenUsage | undefined;
        let call: ToolCallItem | undefined;
        let settlement: ToolSettlementItem | undefined;
        const execute = async (
          approved: boolean,
          expectedResourceVersion?: string,
        ): Promise<ToolSettlementItem> => {
          const { callKey, effectIdempotencyKey, argsDigest, name, providerCallId } = call!;
          const tool = tools.find((t) => t.name === name)!;
          const targetResources = (await tool.resolveResources?.(call!.args)) ?? [];
          const effectClass = tool.effectClass ?? "external";
          const status = {
            kind: "tool_settlement" as const,
            seq: 0,
            callKey,
            providerCallId,
            toolName: name,
          };
          if (!approved)
            return {
              ...status,
              status: "denied",
              isError: true,
              content: [{ type: "text", text: "denied" }],
            };
          const operation = {
            runId,
            writerEpoch: epoch,
            callKey,
            toolName: name,
            effectClass,
            kind: "tool" as const,
          };
          const dispatchPermit = randomUUID();
          const release = await store.tryAcquireExecutionSlot!({ ...operation });
          if (!release) throw Error("No slot");
          try {
            await append({
              kind: "dispatch_intent",
              callKey,
              toolName: name,
              providerCallId,
              effectClass,
              dispatchPermit,
              argsDigest,
              args: call!.args,
              effectIdempotencyKey,
              targetResources,
              conflictDomain: tool.conflictDomain ?? "*",
              writerLiveness: "alive",
              effectOutcome: "pending",
              expectedResourceVersion,
            });
            let started: ReturnType<typeof tool.execute> | undefined;
            await store.admitStart!({ ...operation, dispatchPermit }, () => {
              started = tool.execute(call!.args, {
                ...operation,
                dispatchPermit,
                effectIdempotencyKey,
                targetResources,
                expectedResourceVersion,
                abortSignal: signal,
              });
            });
            const raw = await started;
            if (!raw || typeof raw === "string" || raw.kind !== "completed")
              throw Error("Tool did not complete");
            await append({
              kind: "writer_state_update",
              callKey,
              writerLiveness: "terminated_verified",
              effectOutcome: raw.isError ? "failed" : "committed",
            });
            return {
              ...status,
              status: raw.isError ? "error" : "ok",
              isError: !!raw.isError,
              executionStarted: true,
              content:
                typeof raw.content === "string" ? [{ type: "text", text: raw.content }] : raw.content,
              writeReceipt: raw.writeReceipt,
            };
          } finally {
            await release();
          }
        };
        for await (const frame of modelPort.stream({
          runId,
          attemptId,
          abortSignal: signal,
          target: spec.target,
          messages: messages.slice(),
          maxOutputTokens: 128,
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description ?? "",
            schema: tool.schema,
          })),
        })) {
          if (frame.type === "stream_error") throw frame.error;
          if (frame.type === "text_delta") text += frame.text;
          if (frame.type === "tool_call_start") start = frame;
          if (frame.type === "tool_call_delta") args += frame.argsFragment;
          if (frame.type === "turn_end") usage = frame.usage;
          if (frame.type !== "tool_call_end") continue;
          if (!start || start.providerCallId !== frame.providerCallId) throw Error("Bad tool frame");
          call = {
            type: "tool_call",
            providerCallId: frame.providerCallId,
            name: start.name,
            args: JSON.parse(args),
            argsDigest: digest(args),
            callKey: randomUUID(),
            sourceIndex: frame.sourceIndex,
            effectIdempotencyKey: randomUUID(),
          };
          const tool = tools.find((t) => t.name === call!.name)!;
          if (tool.effectClass === "pure_read") {
            const read = await policy.authorize({
              runId,
              callKey: call.callKey,
              toolName: tool.name,
              toolVersion: tool.version,
              args: call.args,
              argsDigest: call.argsDigest,
              writerEpoch: epoch,
              effectClass: "pure_read",
              targetResources: (await tool.resolveResources?.(call.args)) ?? [],
              conflictDomain: tool.conflictDomain ?? "*",
            });
            if (read.decision !== "allow") throw Error("Read not authorized");
            settlement = await execute(true);
          }
        }
        if (!usage?.authoritative) throw Error("Model usage missing");
        await budget.settle({ runId, attemptId, usage, terminalUsageMissing: false });
        for (const k of [
          "totalInputTokens",
          "uncachedInputTokens",
          "cacheReadTokens",
          "cacheWriteTokens",
          "outputTokens",
        ] as const)
          totals[k] += usage[k];
        if (call && !settlement) {
          const tool = tools.find((t) => t.name === call!.name)!;
          const check = {
            runId,
            callKey: call.callKey,
            toolName: tool.name,
            toolVersion: tool.version,
            args: call.args,
            argsDigest: call.argsDigest,
            writerEpoch: epoch,
            effectClass: tool.effectClass ?? "external",
            targetResources: (await tool.resolveResources?.(call.args)) ?? [],
            conflictDomain: tool.conflictDomain ?? "*",
          };
          const decision = await policy.authorize(check);
          if (decision.decision !== "require_approval")
            throw Error("Expected a host challenge for this write");
          const expectedResourceVersion = await tool.inspectResourceVersion!(call.args);
          if (!expectedResourceVersion) throw Error("Missing target version");
          const ticket = { ...decision.ticket, expectedResourceVersion };
          approval = { id: ticket.requestId };
          const record = { ...check, sourceIndex: 0, providerCallId: call.providerCallId, ticket };
          const parked: FactEvent = {
            ...fact(runId),
            type: "run_parked",
            reason: "awaiting_approval",
            requestIdOrJobId: ticket.requestId,
          };
          await append(
            {
              kind: "parked_state",
              state: {
                step,
                attemptId,
                lastAssistantText: text,
                origin: spec.target,
                stopReason: "tool_use",
                assistantBlocks: [call],
                completedSettlements: [],
                unconfirmedEffects: [],
                pendingApprovals: [record],
                pendingExternalJobs: [],
                deferredCalls: [],
              },
            },
            { kind: "fact", event: parked },
          );
          yield { event: parked, cursor: ++cursor };
          if (approval.approved === undefined) throw Error("Unanswered challenge");
          const current = await policy.authorize(check);
          const allowed =
            approval.approved &&
            current.decision === "require_approval" &&
            current.ticket.requestId === approval.id &&
            current.ticket.argsDigest === ticket.argsDigest &&
            Date.now() < ticket.deadlineMs;
          settlement = await execute(allowed, expectedResourceVersion);
        }
        const blocks = call ? [call] : [{ type: "text" as const, text }];
        messages.push({ role: "assistant", blocks });
        await append({
          kind: "canonical",
          item: {
            kind: "assistant_turn",
            seq: ++seq,
            origin: spec.target,
            attemptId,
            blocks,
            stopReason: call ? "tool_use" : "end_turn",
            usage,
          },
        });
        if (call && settlement) {
          const item = { ...settlement, seq: ++seq };
          settlements.push(item);
          messages.push({
            role: "user",
            blocks: [
              {
                type: "tool_result",
                toolCallId: item.providerCallId,
                toolName: item.toolName,
                content: item.content,
                isError: item.isError,
              },
            ],
          });
          await append({ kind: "canonical", item });
          continue;
        }
        if (!text || settlements.length !== 2)
          throw Error("Missing observed tool outcomes or model result");
        const header = fact(runId);
        const terminal: RunTerminal = {
          runId,
          terminalSeq: header.seq,
          version: header.version,
          status: "completed",
          cancelAccepted: false,
          settlements,
          finalOutputText: text,
          usage: totals,
          unconsumedInputs: [],
          unconfirmedEffects: [],
        };
        const event: FactEvent = { ...header, type: "run_terminal", terminal };
        await append({ kind: "fact", event });
        resolve(terminal);
        yield { event, cursor: ++cursor };
        return;
      }
      throw Error("Missing final response");
    },
    async run() {
      throw Error("Expected open");
    },
    async scanRunnable() {
      return { runIds: [] };
    },
  };
}
