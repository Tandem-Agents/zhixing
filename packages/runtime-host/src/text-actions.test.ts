/**
 * 轻量工具循环测试 —— 全程注入 mock（complete / 工具 / onProgress），无真网、无真 LLM、
 * 时限由虚拟时钟控制。覆盖六类路径：done / 护栏自愈 / exhausted / 解析容错 / 工具错误回灌 / 框架级错误，
 * 外加 abort 与进度。
 */

import { describe, expect, it, vi } from "vitest";
import { runTextActions } from "./text-actions.js";
import type { TextCompletion, TextActionRequest, TextAction } from "@zhixing-ai/core/types";

const SCHEMA = { type: "object" as const };

function makeTool(name: string, run: TextAction["run"]): TextAction {
  return { name, description: `${name} 工具`, inputSchema: SCHEMA, readOnly: true, run };
}

/** 按序返回脚本化决策；用尽后兜底一个 final，避免误入死循环。 */
function scripted(...responses: string[]): TextCompletion["complete"] {
  let i = 0;
  return vi.fn(async () => responses[i++] ?? '{"final":"_exhausted_fallback_"}');
}

function spec(
  tools: TextAction[],
  maxRounds = 5,
  parseFinal: TextActionRequest<unknown>["parseFinal"] = (payload) => ({ ok: true, result: payload }),
): TextActionRequest<unknown> {
  return { goal: "测试任务", tools, maxRounds, parseFinal };
}

describe("runTextActions", () => {
  it.each(["abort", "expire"])("releases a silent approval on %s and ignores its late answer", async mode => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const controller = new AbortController();
    let answer!: (approved: boolean) => void;
    const confirm = vi.fn((_input: unknown, _signal: AbortSignal) =>
      new Promise<boolean>(resolve => { answer = resolve; }));
    const run = vi.fn(async () => "saved");
    const complete = scripted('{"call":{"tool":"save","input":{}}}', '{"final":"closed"}');
    const delivered = vi.fn();
    try {
      const task = runTextActions(spec([{ ...makeTool("save", run), readOnly: false, confirm }]),
        { complete }, controller.signal).then(delivered);
      await vi.advanceTimersByTimeAsync(1);
      expect(confirm).toHaveBeenCalledOnce();
      const active = confirm.mock.calls[0]![1];
      expect(active.aborted).toBe(false);
      if (mode === "abort") controller.abort();
      await vi.advanceTimersByTimeAsync(mode === "abort" ? 100 : 300_000);
      expect(active.aborted).toBe(true);
      expect(delivered).toHaveBeenCalledWith(mode === "abort"
        ? { kind: "error", reason: "aborted" }
        : { kind: "done", result: "closed", rounds: 2 });
      answer(true);
      await vi.advanceTimersByTimeAsync(1);
      await task;
      expect(complete).toHaveBeenCalledTimes(mode === "abort" ? 1 : 2);
      expect(run).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      answer?.(false);
      vi.useRealTimers();
    }
  });

  it.each(["deciding", "calling"])("checks cancellation after %s progress before contacting the port", async phase => {
    const controller = new AbortController();
    const complete = scripted('{"call":{"tool":"save","input":{}}}');
    const run = vi.fn(async () => "saved");
    const result = await runTextActions(spec([{ ...makeTool("save", run), readOnly: false }]), {
      complete,
      onProgress: progress => { if (phase === progress.phase) controller.abort(); },
    }, controller.signal);
    expect(complete).toHaveBeenCalledTimes(phase === "deciding" ? 0 : 1);
    expect(run).not.toHaveBeenCalled();
    expect(result).toEqual({ kind: "error", reason: "aborted" });
  });

  it("parses within the result consumer and releases it before running a tool or requesting the next round", async () => {
    let inside = false,
      round = 0;
    const complete = vi.fn(async () => {
      throw Error("unconsumed model response");
    });
    const run = vi.fn(async (input: unknown) => {
      expect(inside).toBe(false);
      expect(input).toEqual({ query: "bounded" });
      return "found";
    });
    const result = await runTextActions(spec([makeTool("search", run)]), {
      complete,
      consumeComplete: async (_prompt, consume) => {
        expect(inside).toBe(false);
        inside = true;
        try {
          return consume(
            round++ ? '{"final":"done"}' : '{"call":{"tool":"search","input":{"query":"bounded"}}}',
          );
        } finally {
          inside = false;
        }
      },
    });
    expect(complete).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ kind: "done", result: "done", rounds: 2 });
  });
  it("调工具拿真实结果 → final → done（携带轮数）", async () => {
    const search = vi.fn(async () => ["pkgA", "pkgB"]);
    const complete = scripted(
      '{"call":{"tool":"search","input":{"q":"x"}}}',
      '{"final":{"picked":"pkgA"}}',
    );
    const r = await runTextActions(spec([makeTool("search", search)]), { complete });
    expect(search).toHaveBeenCalledOnce();
    expect(r.kind).toBe("done");
    if (r.kind === "done") {
      expect(r.result).toEqual({ picked: "pkgA" });
      expect(r.rounds).toBe(2);
    }
  });

  it("parseFinal reject 回灌 → LLM 修正后 done（护栏自愈）", async () => {
    const complete = scripted('{"final":"bad"}', '{"final":"good"}');
    let calls = 0;
    const parseFinal = (p: unknown) => {
      calls++;
      return p === "good" ? { ok: true as const, result: p } : { ok: false as const, reason: "不符合要求" };
    };
    const r = await runTextActions(spec([], 5, parseFinal), { complete });
    expect(calls).toBe(2);
    expect(r.kind).toBe("done");
  });

  it("恒调工具不收尾 → exhausted（轮数到顶）", async () => {
    const search = vi.fn(async () => ["x"]);
    const complete = vi.fn(async () => '{"call":{"tool":"search","input":{}}}');
    const r = await runTextActions(spec([makeTool("search", search)], 3), { complete });
    expect(r.kind).toBe("exhausted");
    if (r.kind === "exhausted") expect(r.rounds).toBe(3);
    expect(search).toHaveBeenCalledTimes(3);
  });

  it("容忍代码围栏 / 噪声；不可解析 → 回灌纠错后继续", async () => {
    const complete = scripted("抱歉我先想想（无 JSON）", '```json\n{"final":"ok"}\n```');
    const r = await runTextActions(spec([]), { complete });
    expect(r.kind).toBe("done");
    if (r.kind === "done") expect(r.rounds).toBe(2);
  });

  it("工具 run 抛错 → 回灌、不终止，LLM 据此收尾", async () => {
    const search = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    const complete = scripted('{"call":{"tool":"search","input":{}}}', '{"final":"despite-error"}');
    const r = await runTextActions(spec([makeTool("search", search)]), { complete });
    expect(search).toHaveBeenCalledOnce();
    expect(r.kind).toBe("done");
  });

  it("调用不存在的工具 → 回灌可用工具名、不终止", async () => {
    const complete = scripted('{"call":{"tool":"nope","input":{}}}', '{"final":"ok"}');
    const r = await runTextActions(spec([makeTool("search", async () => [])]), { complete });
    expect(r.kind).toBe("done");
  });

  it("complete（LLM 调用）抛错 → error（框架级失败）", async () => {
    const complete = vi.fn(async () => {
      throw new Error("model down");
    });
    const r = await runTextActions(spec([]), { complete });
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.reason).toContain("model down");
  });

  it("已 abort → error(aborted)，不调 complete", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const complete = vi.fn(async () => '{"final":"x"}');
    const r = await runTextActions(spec([]), { complete }, ctrl.signal);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.reason).toBe("aborted");
    expect(complete).not.toHaveBeenCalled();
  });

  it("complete 返回时 signal 已 abort → 放弃本轮结果", async () => {
    const ctrl = new AbortController();
    const complete = vi.fn(async () => {
      ctrl.abort();
      return '{"final":"x"}';
    });
    const r = await runTextActions(spec([]), { complete }, ctrl.signal);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.reason).toBe("aborted");
  });

  it("工具返回时 signal 已 abort → 不把工具结果回灌为后续依据", async () => {
    const ctrl = new AbortController();
    const complete = scripted('{"call":{"tool":"search","input":{}}}', '{"final":"should-not-run"}');
    const search = vi.fn(async () => {
      ctrl.abort();
      return ["late"];
    });
    const r = await runTextActions(spec([makeTool("search", search)]), { complete }, ctrl.signal);
    expect(search).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.reason).toBe("aborted");
  });

  it("onProgress 报 deciding/calling 事件；回调抛错被吞、不影响结果", async () => {
    const events: string[] = [];
    const onProgress = vi.fn((p: { round: number; phase: string; tool?: string }) => {
      events.push(`${p.round}:${p.phase}${p.tool ? `:${p.tool}` : ""}`);
      throw new Error("ui boom"); // 进度回调抛错不应坏主循环
    });
    const complete = scripted('{"call":{"tool":"search","input":{"q":"a"}}}', '{"final":"ok"}');
    const r = await runTextActions(spec([makeTool("search", async () => ["x"])]), {
      complete,
      onProgress,
    });
    expect(r.kind).toBe("done");
    expect(events).toEqual(["1:deciding", "1:calling:search", "2:deciding"]);
  });

  it("missing and invalid input never reaches a tool even when a later call is valid", async () => {
    const run = vi.fn(async (_input: unknown) => "ok");
    const query = {
      ...makeTool("query", run),
      inputSchema: {
        type: "object" as const,
        properties: { q: { type: "string" } },
        required: ["q"],
      },
    };
    const complete = scripted(
      '{"call":{"tool":"query"}}',
      '{"call":{"tool":"query","input":{"q":99}}}',
      '{"call":{"tool":"query","input":{"q":"ok"}}}',
      '{"final":"ok"}',
    );
    expect(await runTextActions(spec([query]), { complete })).toMatchObject({ kind: "done", rounds: 4 });
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.[0]).toEqual({ q: "ok" });
  });

  it("counts format repairs and tool calls against a single completion limit", async () => {
    const run = vi.fn(async () => "ok");
    const complete = scripted("bad json", '{"call":{"tool":"query","input":{}}}', '{"final":"late"}');
    expect(await runTextActions(spec([makeTool("query", run)], 2), { complete })).toEqual({
      kind: "exhausted",
      rounds: 2,
    });
    expect(run).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledTimes(2);
  });
});
