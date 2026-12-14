import { ConfirmationBroker, type ConfirmationRequest } from "@zhixing-ai/core/confirmation";
import type {
  AuthorityCallContext,
  ChannelInteractionGrant,
} from "@zhixing-ai/core/contracts";
import {confirmationDecisionDigest, type AssignmentInteractionOutcome, type StreamFrameAppender} from "@zhixing-ai/core/protocol";
import type {
  ConversationAssignmentLedger,
  InProcessAssignmentSubmission,
} from "@zhixing-ai/executor";
import { describe, expect, it, vi } from "vitest";
import {
  DurableJobInteractionCoordinator,
  type DurableJobInteractionBinding,
} from "./durable-job-interactions.js";
import { retryRemoteObligation } from "./assignment-worker-obligations.js";

const REQUEST: ConfirmationRequest = {
  id: "shared-request",
  tool: "bash",
  toolInput: { command: "echo ok" },
  workingDirectory: "C:\\workspace",
  display: {
    title: "Approve?",
    body: { kind: "generic", summary: "run command" },
    cwd: "C:\\workspace",
  },
  options: [{ kind: "allow-once", label: "Allow" }],
  sessionType: "interactive",
  contextId: { kind: "main" },
  createdAt: Date.parse("2026-07-29T00:00:00.000Z"),
  expiresAt: Date.parse("2026-07-29T00:01:00.000Z"),
};

describe("assignment worker remote obligations", () => {
  it("stops awaiting an in-flight remote operation when cancellation is signalled", async () => {
    const controller = new AbortController();
    let started!: () => void;
    const operationStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const task = retryRemoteObligation(
      async () => {
        started();
        return new Promise<never>(() => undefined);
      },
      controller.signal,
    );

    await operationStarted;
    controller.abort(new Error("assignment cancelled"));

    await expect(task).rejects.toThrow("assignment cancelled");
  });
});

describe("DurableJobInteractionCoordinator", () => {
  it.each([
    "retry",
    "lost-ack",
    "lost-readback",
    "unavailable",
    "expired",
  ] as const)("keeps a surface answer only until the job resolves or requeues: %s", async (mode) => {
    const requestId = REQUEST.id,
      assignmentId = "job-answer";
    const input = { assignmentId, requestId, ticketId: "ticket", surfacePrincipal: "surface:user" };
    let outcome: AssignmentInteractionOutcome | undefined;
    const lost = mode === "lost-ack" || mode === "lost-readback" || mode === "unavailable";
    let fail = !lost;
    let unseen = mode === "lost-readback" || mode === "unavailable";
    let records = 0;
    const writes = vi.fn(async (_id: string, _request: string, answer: AssignmentInteractionOutcome) => {
      if (fail) {
        fail = false;
        throw Error("before commit");
      }
      if (outcome) {
        expect(answer).toEqual(outcome);
        return;
      }
      records++;
      outcome = answer;
      if (lost) throw Error("after commit");
    });
    const ledger = {
      requestInteraction: async () => ({ accepted: true }),
      prepareInteractionAnswerFromSurface: async (
        request: typeof input & { decision: { kind: "deny"; reason: string } },
      ) => {
        if (!outcome) return { kind: "authorized", ...request };
        if (
          outcome.t !== "answered" ||
          outcome.decisionDigest !== confirmationDecisionDigest(requestId, request.decision)
        )
          throw Error("different recorded decision");
        return { kind: "replayed", result: { kind: "allow-once", outcome } };
      },
      jobInteractionOutcome: async () => {
        if (unseen) {
          unseen = false;
          if (mode === "unavailable") throw new TypeError("inspection unavailable");
          throw Error("lost first inspection");
        }
        return outcome;
      },
      finishInteraction: writes,
    } as unknown as ConversationAssignmentLedger;
    const coordinator = new DurableJobInteractionCoordinator(ledger);
    const start = async () => {
      const active = binding(assignmentId, ledger);
      const broker = new ConfirmationBroker({
        lifecycleObserver: coordinator.lifecycleObserverFor(active),
      });
      active.broker = broker;
      const now = Date.now();
      const pending = broker.requestConfirmation({
        ...REQUEST,
        createdAt: now,
        expiresAt: now + (mode === "expired" ? 250 : 12000),
      });
      await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
      return { pending, broker };
    };
    const deny = (reason: string) =>
      coordinator.answerInteractionWithTicket({ ...input, decision: { kind: "deny", reason } });
    if (mode === "expired") vi.useFakeTimers();
    try {
      const first = await start();
      const old = deny("first");
      if (lost) {
        if (mode === "unavailable") {
          await expect(old).rejects.toThrow("after commit");
          expect(first.broker.listPending()).toHaveLength(1);
          await expect(deny("new")).rejects.toThrow("different recorded");
          await deny("first");
        } else {
          await old;
        }
        expect(await first.pending).toEqual({ kind: "deny", reason: "first" });
        await deny("first");
        await expect(deny("new")).rejects.toThrow("different recorded");
        expect(records).toBe(1);
      } else {
        await expect(old).rejects.toThrow("before commit");
        expect(outcome).toBeUndefined();
        expect(first.broker.listPending()).toHaveLength(1);
        if (mode === "expired") {
          await vi.advanceTimersByTimeAsync(1000);
          expect((await first.pending).kind).toBe("expired");
          expect(outcome).toEqual({ t: "expired" });
        } else {
          await Promise.all([deny("new"), deny("new")]);
          expect(await first.pending).toEqual({ kind: "deny", reason: "new" });
          expect(outcome).toMatchObject({ t: "answered", decision: { allowed: false, reason: "new" } });
          expect(writes).toHaveBeenCalledTimes(2);
        }
      }
      expect(first.broker.listPending()).toHaveLength(0);
    } finally {
      if (mode === "expired") vi.useRealTimers();
      coordinator.releaseAssignment(assignmentId);
    }
  });

  it.each(["retry", "expiry", "cancel"] as const)(
    "delivers an already recorded automatic denial before %s can change it", async next => {
      vi.useFakeTimers();
      const id = { assignmentId: "unattended", requestId: REQUEST.id };
      let stored: AssignmentInteractionOutcome | undefined;
      const finish = vi.fn(async (_a: string, _r: string, outcome: AssignmentInteractionOutcome) => {
        stored = outcome;
        throw Error("lost receipt");
      });
      const ledger = {
        requestInteraction: async () => ({ accepted: true }),
        jobInteractionOutcome: vi.fn(async () => stored)
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(new TypeError("initial lookup unavailable")),
        finishInteraction: finish,
      } as unknown as ConversationAssignmentLedger;
      const coordinator = new DurableJobInteractionCoordinator(ledger);
      const active = binding(id.assignmentId, ledger);
      const broker = new ConfirmationBroker({ lifecycleObserver: coordinator.lifecycleObserverFor(active) });
      active.broker = broker;
      try {
        const request = { ...REQUEST, createdAt: Date.now(), expiresAt: Date.now()+1000 };
        const reply = broker.requestConfirmation(request);
        await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
        await expect(coordinator.resolveNoInteractiveSurface(id)).rejects.toThrow("lost receipt");
        expect(broker.listPending()).toHaveLength(1);
        if (next === "retry") await coordinator.resolveNoInteractiveSurface(id);
        if (next === "cancel") broker.cancel(request.id,"aborted");
        await vi.advanceTimersByTimeAsync(1100);
        expect((await reply).kind).toBe("deny");
        expect(broker.listPending()).toHaveLength(0);
        await coordinator.resolveNoInteractiveSurface(id);
        expect(finish).toHaveBeenCalledOnce();
        expect(stored).toEqual({t:"auto-resolved",decision:"denied",reason:"no-interactive-surface"});
      } finally {
        coordinator.releaseAssignment(id.assignmentId);
        vi.useRealTimers();
      }
    },
  );

  it("isolates pending job answers across releases and channels", async () => {
    const requestId = REQUEST.id,
      assignmentId = "running";
    const surface = { assignmentId, requestId, ticketId: "one", surfacePrincipal: "surface:owner" };
    const grant = {
      assignmentId,
      interactionRequestId: requestId,
      decision: { allowed: false },
    } as ChannelInteractionGrant;
    const ledger = {
      requestInteraction: async () => ({ accepted: true }),
      prepareInteractionAnswerFromSurface: async (input: unknown) => ({
        kind: "authorized",
        ...(input as object),
      }),
      prepareInteractionAnswerFromChannel: async () => ({
        kind: "authorized",
        grant,
        outcome: { t: "answered", authority: { via: "channel-grant", grant }, decision: grant.decision },
      }),
    } as unknown as ConversationAssignmentLedger;
    const coordinator = new DurableJobInteractionCoordinator(ledger);
    const install = async () => {
      const active = binding(assignmentId, ledger);
      let reject!: (error: Error) => void;
      const done = new Promise<boolean>((_, fail) => {
        reject = fail;
      });
      const resolve = vi.fn(() => done);
      active.broker = { resolveDurably: resolve } as unknown as ConfirmationBroker;
      await coordinator.lifecycleObserverFor(active).beforeRequest(REQUEST);
      return { reject, resolve };
    };
    const deny = (reason: string) =>
      coordinator.answerInteractionWithTicket({ ...surface, decision: { kind: "deny", reason } });
    const first = await install();
    const old = coordinator.deliverGrant(grant);
    await vi.waitFor(() => expect(first.resolve).toHaveBeenCalledOnce());
    await expect(deny("other")).rejects.toThrow(/different .*answer/u);
    coordinator.releaseAssignment(assignmentId);
    const next = await install();
    const fresh = deny("corrected");
    await vi.waitFor(() => expect(next.resolve).toHaveBeenCalledOnce());
    first.reject(Error("old broker failed"));
    await expect(old).rejects.toThrow("old broker failed");
    await expect(deny("other")).rejects.toThrow(/different .*answer/u);
    await expect(coordinator.deliverGrant(grant)).rejects.toThrow(/different .*answer/u);
    next.reject(Error("new broker failed"));
    await expect(fresh).rejects.toThrow("new broker failed");
    expect(next.resolve).toHaveBeenCalledOnce();
    coordinator.releaseAssignment(assignmentId);
  });

  it("keeps only the bound job broker pending and durably denies when no surface exists", async () => {
    const finishInteraction = vi.fn(async () => undefined);
    const ledger = { requestInteraction: async () => ({ accepted: true }), finishInteraction,
      interactionStreamEvents: async () => [], jobInteractionOutcome: async () => undefined } as unknown as ConversationAssignmentLedger;
    const coordinator = new DurableJobInteractionCoordinator(ledger);
    const active = binding("job-delivery", ledger);
    const lifecycleObserver = coordinator.lifecycleObserverFor(active);
    const broker = new ConfirmationBroker({ lifecycleObserver });
    active.broker = broker;
    const child = new ConfirmationBroker({ parentBrokerId: broker.id, lifecycleObserver });
    const request = { ...REQUEST, createdAt: Date.now(), expiresAt: Date.now() + 30000 };
    const pending = broker.requestConfirmation(request);
    try {
      await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
      expect((await child.requestConfirmation({ ...request, id: "child" })).kind).toBe("deny");
      expect(broker.listPending()).toHaveLength(1);
      await coordinator.resolveNoInteractiveSurface({ assignmentId: active.assignmentId, requestId: request.id });
      expect((await pending).kind).toBe("deny");
      expect(finishInteraction).toHaveBeenCalledTimes(2);
      expect(broker.listPending()).toHaveLength(0);
    } finally { broker.cancelAll("aborted"); child.cancelAll("aborted"); await pending; }
  });

  it("scopes identical request ids by assignment", async () => {
    const requestInteraction = vi.fn(async () => ({
      accepted: true,
      recordSeq: 1,
      display: { title: "Approve?", lines: ["run command"] },
    }));
    const ledger = {
      requestInteraction,
      interactionStreamEvents: async () => [],
    } as unknown as ConversationAssignmentLedger;
    const coordinator = new DurableJobInteractionCoordinator(ledger);

    await coordinator.lifecycleObserverFor(binding("assignment-a", ledger))
      .beforeRequest(REQUEST);
    await coordinator.lifecycleObserverFor(binding("assignment-b", ledger))
      .beforeRequest(REQUEST);

    expect(requestInteraction).toHaveBeenNthCalledWith(
      1,
      "assignment-a",
      expect.objectContaining({ requestId: REQUEST.id }),
    );
    expect(requestInteraction).toHaveBeenNthCalledWith(
      2,
      "assignment-b",
      expect.objectContaining({ requestId: REQUEST.id }),
    );
  });

  it("absorbs durable answer replays without an active runtime", async () => {
    const ledger = {
      prepareInteractionAnswerFromChannel: vi.fn(async () => ({
        kind: "replayed",
        result: {},
      })),
      jobInteractionOutcome: vi.fn(async () => ({ t: "expired" })),
    } as unknown as ConversationAssignmentLedger;
    const coordinator = new DurableJobInteractionCoordinator(ledger);

    await expect(
      coordinator.deliverGrant({
        assignmentId: "assignment-a",
        interactionRequestId: "request-a",
      } as ChannelInteractionGrant),
    ).resolves.toBeUndefined();
    await expect(
      coordinator.resolveNoInteractiveSurface({
        assignmentId: "assignment-a",
        requestId: "request-a",
      }),
    ).resolves.toBeUndefined();
  });

  it("re-drives the active projection when a durable answer is replayed", async () => {
    const ledger = {
      requestInteraction: vi.fn(async () => ({
        accepted: true,
        recordSeq: 1,
        display: { title: "Approve?", lines: ["run command"] },
      })),
      prepareInteractionAnswerFromChannel: vi.fn(async () => ({
        kind: "replayed",
        result: {},
      })),
    } as unknown as ConversationAssignmentLedger;
    const wakeConvergence = vi.fn();
    const coordinator = new DurableJobInteractionCoordinator(ledger, wakeConvergence);
    const active = binding("assignment-a", ledger);
    await coordinator.lifecycleObserverFor(active)
      .beforeRequest(REQUEST);
    wakeConvergence.mockClear();

    await coordinator.deliverGrant({
      assignmentId: "assignment-a",
      interactionRequestId: REQUEST.id,
    } as ChannelInteractionGrant);

    expect(wakeConvergence).toHaveBeenCalledWith("assignment-a", active);
  });
});

function binding(
  assignmentId: string,
  ledger: ConversationAssignmentLedger,
): DurableJobInteractionBinding {
  return {
    assignmentId,
    ledger,
    submission: {} as InProcessAssignmentSubmission,
    context: {
      principal: { kind: "system", authority: "executor" },
      requestId: `submission:${assignmentId}`,
      deadlineAt: "2026-07-29T00:01:00.000Z",
    } as unknown as AuthorityCallContext,
    stream: {
      append: vi.fn(async () => undefined),
    } as unknown as StreamFrameAppender,
    streamMeta: {},
  };
}
