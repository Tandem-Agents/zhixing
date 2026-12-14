import { expect, it } from "vitest";
import {
  DefaultPolicyGate,
  type ModelPort,
  type PolicyAuthorizationContext,
} from "@zhixing-ai/agent-engine";
import type { RunTurnOptions } from "@zhixing-ai/owner-kernel/types";
import { conversationModelPort, conversationPolicy, proposalWindow } from "./engine-session.js";

const proposal = "propose_advancement";
const controls = new Map([[proposal, () => undefined]]);
const calls = [
  { callKey: "r", name: "read" },
  { callKey: "p", name: proposal },
  { callKey: "w", name: "write" },
];
const info = {
  provider: "script",
  endpoint: "fixture",
  authDomain: "test",
  model: "test",
  protocol: "openai-responses",
};

it.each([
  ["none", true, true],
  ["none", false, false],
  ["started", true, false],
  ["unknown", true, false],
] as const)("uses %s with trusted enablement %s for both stream and execution", async (priorToolActivity, enabled, canPropose) => {
  const options: RunTurnOptions = {
    turnContext: {
      turnId: "turn",
      turnOrigin: { channel: "rpc", triggeredBy: "owner", enabledControls: enabled ? [proposal] : [] },
    },
    authorizeToolExecution: () => [],
  };
  const model: ModelPort = {
    canContinue: () => false,
    async *stream() {
      yield { type: "tool_call_end", sourceIndex: 0, frameSeq: 8, providerCallId: "r" };
      yield { type: "text_delta", text: "progress", frameSeq: 9 };
    },
  };
  const window = proposalWindow("run", options, controls);
  const port = conversationModelPort(model, options, window);
  const delivered = [];
  for await (const frame of port.stream({
    runId: "run",
    attemptId: "attempt",
    target: info,
    priorToolActivity,
    messages: [],
    tools: [],
    maxOutputTokens: 1,
    abortSignal: new AbortController().signal,
  }))
    delivered.push(frame);
  expect(delivered).toEqual([
    {
      type: "tool_call_end",
      sourceIndex: 0,
      frameSeq: 8,
      providerCallId: "r",
      ...(canPropose ? { release: "after_turn" } : {}),
    },
    { type: "text_delta", text: "progress", frameSeq: 9 },
  ]);
  const gate = conversationPolicy(
    new DefaultPolicyGate({ allowedTools: calls.map((c) => c.name) }),
    options,
    "subject",
    window,
  );
  for (const { callKey, name } of calls) {
    const context: PolicyAuthorizationContext = {
      attempt: { attemptId: "attempt", priorToolActivity, closedCalls: calls },
      runId: "run",
      writerEpoch: 3,
      callKey,
      toolName: name,
      args: {},
      argsDigest: "arguments",
      conflictDomain: "test",
      targetResources: [],
      effectClass: name === "read" ? "pure_read" : "stateful_local",
    };
    const expected =
      canPropose && name === proposal
        ? { decision: "allow", terminateAfterCall: true }
        : { decision: "deny" };
    expect(await gate.authorize(context)).toMatchObject(expected);
    expect(await gate.reauthorizeOnAcquire!(context)).toMatchObject(expected);
    expect(await gate.authorize({ ...context, runId: "child" })).toMatchObject({ decision: "deny" });
  }
});
