import type { AssignmentEngineBinding, Digest, DispatchEnvelope } from "@zhixing-ai/core/contracts";
import { expect, it, vi } from "vitest";
import { StreamReclaimedError } from "@zhixing-ai/executor/assignment-stream-spool";
import { closeAssignmentOutput } from "./assignment-worker-obligations.js";
import { assignmentModelMeter, claimWorkerExecution } from "./assignment-execution.js";

it("only a durably reclaimed stream can skip closing during sealed delivery", async () => {
  const remaining = new TypeError("unrelated output binding");
  await expect(closeAssignmentOutput(async () => { throw remaining; })).rejects.toBe(remaining);
  await expect(closeAssignmentOutput(async () => { throw new StreamReclaimedError(); })).resolves.toBeUndefined();
});

it.each(["open", "resume"])("checks the issued device after the lease read on %s", async mode => {
  let device: Digest = "sha256:device-a";
  let binding: AssignmentEngineBinding | undefined;
  const envelope = { v: 1, assignmentId: "issued", permissionLease: {}, signature: {} } as unknown as DispatchEnvelope;
  const check = vi.fn(async () => [] as unknown[]);
  const claim = () => claimWorkerExecution(envelope, {
    executionForHandoff: async () => binding ? { kind: "started", binding } : { kind: "received" },
    start: async () => ({ started: true }), authorizeToolExecution: check,
  } as never, { id: "authority", inspect: async () => "recoverable" } as never, () => device);
  const initial = (await claim())!.engineRun!;
  binding = initial.binding;
  const run = mode === "resume" ? (await claim())!.engineRun! : initial;
  expect(run.mode).toBe(mode);
  const authorized = await run.authorize!();
  expect(authorized).toBeTypeOf("function");
  authorized?.();
  check.mockImplementationOnce(async () => { device = "sha256:device-b"; return []; });
  await expect(run.authorize!()).rejects.toThrow("执行设备代际已变更");
  expect(authorized).toThrow("执行设备代际已变更");
  expect(check).toHaveBeenLastCalledWith(envelope.assignmentId, envelope.permissionLease, expect.any(Function));
  const reads = check.mock.calls.length;
  await expect(run.authorize!()).rejects.toThrow("执行设备代际已变更");
  expect(check).toHaveBeenCalledTimes(reads);
});

it.each(["cancel", "missed", "lost"] as const)("charges the original assignment once after %s", async cut => {
  const controller = new AbortController();
  const charged = new Map<string, number>();
  const envelope = { assignmentId: "assignment", resourceLease: { budget: { maxTokens: 10, maxCalls: 1 } } } as DispatchEnvelope;
  let calls = 0;
  const meter = assignmentModelMeter(envelope, () => ({
    async reserveUsage() {},
    async consume(_, usage) {
      calls++;
      if (calls === 1 && cut === "missed") throw new Error("not delivered");
      charged.set(usage.usageId, usage.tokens!);
      if (calls === 1 && cut === "lost") throw new Error("lost confirmation");
    },
  }), controller.signal, () => ({} as never));
  const { usageId } = await meter.reserve({ attemptId: "attempt", tokenUpperBound: 5 });
  if (cut === "cancel") controller.abort();
  await meter.consume({ usageId, tokens: 3 });
  expect([...charged]).toEqual([[usageId, 3]]);
  expect(meter.budgetSnapshot!()).toMatchObject({ committedTokens: 3, committedCalls: 1 });
  expect(calls).toBe(cut === "cancel" ? 1 : 2);
});
