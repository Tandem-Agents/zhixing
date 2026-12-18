import type { AssignmentEngineBinding, Digest, DispatchEnvelope } from "@zhixing-ai/core/contracts";
import { expect, it, vi } from "vitest";
import { claimWorkerExecution } from "./assignment-execution.js";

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
