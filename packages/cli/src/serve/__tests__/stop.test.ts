import { describe, expect, it, vi } from "vitest";
import path from "node:path";
import { writeFile, access, readFile, rm } from "node:fs/promises";
import { createTempDir } from "@zhixing-ai/test-utils";
import { deviceRestrictionMarkerPath, restrictedStopRequestPath } from "../device-restriction.js";
import { StopRefusedError, runStopCommand, type StopDeps } from "../stop.js";

const LOCK = {
  pid: 12345,
  port: 18900,
  host: "127.0.0.1",
  startTime: 77,
  startedAt: "2026-08-12T00:00:00.000Z",
};

function deps(overrides: Partial<StopDeps> = {}): StopDeps {
  const alive = overrides.isProcessAliveFn ?? vi.fn(() => true);
  return {
    readLockFn: vi.fn(async () => LOCK),
    isProcessAliveFn: alive,
    readProcessBirthFn: vi.fn(async () => alive(LOCK.pid) ? { kind: 'present', startTime: LOCK.startTime } : { kind: 'absent' }),
    releaseLockFn: vi.fn(async () => undefined),
    rpcShutdownFn: vi.fn(async () => undefined),
    killFn: vi.fn(),
    taskkillFn: vi.fn(async () => undefined),
    clock: (() => {
      let now = 0;
      return () => now++ * 100;
    })(),
    sleep: vi.fn(async () => undefined),
    console: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
    statePath: "state.json",
    readyMarkerPath: "ready",
    ...overrides,
  };
}

describe("runStopCommand durable safety boundary", () => {
  it("keeps endpoint reads and cleanup on the selected home after an environment change", async () => {
    const home = await createTempDir("stop-home-a");
    const other = await createTempDir("stop-home-b");
    for (const root of [home, other]) {
      await writeFile(path.join(root, "server.state"), "{}");
      await writeFile(path.join(root, "server.ready"), "");
    }
    let alive = true;
    const input = deps({
      statePath: undefined,
      readyMarkerPath: undefined,
      isProcessAliveFn: vi.fn(() => alive),
      rpcShutdownFn: vi.fn(async () => {
        vi.stubEnv("ZHIXING_HOME", other);
        alive = false;
      }),
    });
    try {
      expect(await runStopCommand({ zhixingHome: home, deps: input }))
        .toMatchObject({ status: "stopped" });
      const paths = { pidPath: path.join(home, "server.pid"), portPath: path.join(home, "server.port") };
      expect(input.readLockFn).toHaveBeenCalledWith(paths);
      expect(input.releaseLockFn).toHaveBeenCalledWith(paths);
      await expect(access(path.join(home, "server.ready"))).rejects.toThrow();
      await expect(access(path.join(other, "server.ready"))).resolves.toBeUndefined();
      await expect(access(path.join(other, "server.state"))).resolves.toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("没有进程锁时按受限标记找到等待中的宿主，协作式请它退出并等到它结束，不杀进程", async () => {
    const home = await createTempDir("stop-restricted-host");
    const marker = { pid: 4242, startTime: 7, publishedAt: 1, restriction: { kind: "recovery-root-pending" as const } };
    let exited = false;
    const input = deps({
      readLockFn: vi.fn(async () => null),
      readRestrictionFn: vi.fn(async () => marker),
      readProcessBirthFn: vi.fn(async () => exited ? { kind: "absent" as const } : { kind: "present" as const, startTime: 7 }),
      sleep: vi.fn(async () => { exited = true; }),
    });
    await expect(runStopCommand({ zhixingHome: home, deps: input })).resolves.toMatchObject({
      status: "stopped", pid: 4242, path: "restricted-request",
    });
    expect(JSON.parse(await readFile(path.join(home, "server.restricted.stop.json"), "utf8"))).toMatchObject({ v: 1, pid: 4242, startTime: 7 });
    expect(input.killFn).not.toHaveBeenCalled();
    expect(input.taskkillFn).not.toHaveBeenCalled();

    // 期限内没有退出：如实报错，仍不强杀
    const stuck = deps({
      readLockFn: vi.fn(async () => null),
      readRestrictionFn: vi.fn(async () => marker),
      readProcessBirthFn: vi.fn(async () => ({ kind: "present" as const, startTime: 7 })),
    });
    await expect(runStopCommand({ zhixingHome: home, deps: stuck, timeoutMs: 500 })).resolves.toMatchObject({ status: "error", pid: 4242 });
    expect(stuck.killFn).not.toHaveBeenCalled();
  });

  it.each(["继任宿主已接手", "标记已撤下", "原宿主不再等待"])("验活期间%s，迟到的旧命令不再发布", async (change) => {
    const home = await createTempDir("stop-restricted-handoff");
    const marker = { v: 2, pid: 4242, startTime: 7, publishedAt: 1, restriction: { kind: "removal-retrieving" } };
    const successorRequest = { v: 1, pid: marker.pid, startTime: 8, requestedAt: 3 };
    const markerPath = deviceRestrictionMarkerPath(home);
    const requestPath = restrictedStopRequestPath(home);
    await writeFile(markerPath, JSON.stringify(marker));
    let changed = false;
    const input = deps({
      readLockFn: async () => null,
      readProcessBirthFn: async () => {
        if (changed) return { kind: "absent" };
        changed = true;
        if (change === "继任宿主已接手") {
          await writeFile(markerPath, JSON.stringify({ ...marker, startTime: 8, publishedAt: 2 }));
          await writeFile(requestPath, JSON.stringify(successorRequest));
        } else if (change === "标记已撤下") {
          await rm(markerPath);
        } else {
          await writeFile(markerPath, JSON.stringify({ ...marker, restriction: { kind: "removed" } }));
        }
        return { kind: "present", startTime: 7 };
      },
    });
    await expect(runStopCommand({ zhixingHome: home, deps: input })).resolves.toMatchObject({ status: "error", pid: marker.pid });
    if (change === "继任宿主已接手") expect(JSON.parse(await readFile(requestPath, "utf8"))).toEqual(successorRequest);
    else await expect(access(requestPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(input.sleep).not.toHaveBeenCalled();
    expect(input.killFn).not.toHaveBeenCalled();
    expect(input.taskkillFn).not.toHaveBeenCalled();
  });

  it("指定旧实例时不把停止转移到继任的受限宿主；同 PID 出生时间已变或身份未知时也不停", async () => {
    const home = await createTempDir("stop-restricted-identity");
    const successor = { pid: 424202, startTime: 200, publishedAt: 1, restriction: { kind: "recovery-root-pending" as const } };
    const expected = { ...LOCK, pid: 424201, startTime: 100 };
    const pinned = deps({
      readLockFn: vi.fn(async () => null),
      readRestrictionFn: vi.fn(async () => successor),
      readProcessBirthFn: vi.fn(async () => ({ kind: "present" as const, startTime: 200 })),
    });
    await expect(runStopCommand({ zhixingHome: home, deps: pinned, expectedLock: expected })).resolves.toEqual({ status: "nothing-to-stop" });
    await expect(access(path.join(home, "server.restricted.stop.json"))).rejects.toThrow();

    for (const birth of [{ kind: "present" as const, startTime: 999 }, { kind: "unknown" as const }]) {
      const changed = deps({
        readLockFn: vi.fn(async () => null),
        readRestrictionFn: vi.fn(async () => successor),
        readProcessBirthFn: vi.fn(async () => birth),
      });
      await expect(runStopCommand({ zhixingHome: home, deps: changed })).resolves.toEqual({ status: "nothing-to-stop" });
      await expect(access(path.join(home, "server.restricted.stop.json"))).rejects.toThrow();
    }
  });

  it("returns nothing-to-stop without creating lifecycle effects", async () => {
    const input = deps({ readLockFn: vi.fn(async () => null) });
    await expect(runStopCommand({ deps: input })).resolves.toEqual({ status: "nothing-to-stop" });
    expect(input.rpcShutdownFn).not.toHaveBeenCalled();
  });

  it.each(["linux", "darwin", "win32"] as const)(
    "%s only uses the authenticated RPC stop operation and never force-kills",
    async (platform) => {
      let alive = true;
      const input = deps({
        platform,
        isProcessAliveFn: vi.fn(() => alive),
        rpcShutdownFn: vi.fn(async () => { alive = false; }),
      });
      const result = await runStopCommand({ timeoutMs: 1_000, deps: input });
      expect(result).toMatchObject({ status: "stopped", path: "rpc" });
      expect(input.killFn).not.toHaveBeenCalled();
      expect(input.taskkillFn).not.toHaveBeenCalled();
    },
  );

  it("captures the managed projection before RPC and exact-stops it only after ready-to-stop", async () => {
    const order: string[] = [];
    let alive = true;
    const input = deps({
      readLockFn: vi.fn(async () => ({ ...LOCK, kind: "managed" })),
      isProcessAliveFn: vi.fn(() => alive),
      prepareManagedExactStopFn: vi.fn(async () => {
        order.push("capture");
        return async () => {
          order.push("exact-stop");
          alive = false;
        };
      }),
      rpcShutdownFn: vi.fn(async () => { order.push("ready-to-stop"); }),
    });

    await expect(runStopCommand({ timeoutMs: 1_000, deps: input }))
      .resolves.toMatchObject({ status: "stopped" });
    expect(order).toEqual(["capture", "ready-to-stop", "exact-stop"]);
  });

  it("waits for the old host exit without cleaning an endpoint successor", async () => {
    const successor = { ...LOCK, pid: LOCK.pid + 1, startTime: 88 };
    let reads = 0, alive = true;
    const input = deps({
      readLockFn: vi.fn(async () => reads++ === 0 ? LOCK : successor),
      isProcessAliveFn: vi.fn(() => alive),
      sleep: vi.fn(async () => { alive = false; }),
    });

    await expect(runStopCommand({ timeoutMs: 1_000, deps: input }))
      .resolves.toMatchObject({ status: "stopped", pid: LOCK.pid });
    expect(input.releaseLockFn).not.toHaveBeenCalled();
    expect(input.sleep).toHaveBeenCalledTimes(1);
  });

  it("does not report stop success when the marker is removed before the process exits", async () => {
    let marked = true, alive = true;
    const input = deps({
      readLockFn: vi.fn(async () => marked ? LOCK : null),
      rpcShutdownFn: vi.fn(async () => { marked = false; }),
      isProcessAliveFn: vi.fn(() => alive),
      sleep: vi.fn(async () => { alive = false; }),
    });
    await expect(runStopCommand({ timeoutMs: 1_000, deps: input })).resolves.toMatchObject({ status: 'stopped' });
    expect(input.sleep).toHaveBeenCalledTimes(1);
    expect(input.releaseLockFn).not.toHaveBeenCalled();
    expect(input.killFn).not.toHaveBeenCalled();
  });

  it("accepts OS-proven PID reuse without waiting for or cleaning the new process", async () => {
    const successor = { ...LOCK, startTime: 88 };
    let reads = 0, birth = LOCK.startTime;
    const input = deps({
      readLockFn: vi.fn(async () => reads++ === 0 ? LOCK : successor),
      rpcShutdownFn: vi.fn(async () => { birth = 88; }),
      readProcessBirthFn: vi.fn(async () => ({ kind: 'present', startTime: birth })),
    });
    await expect(runStopCommand({ timeoutMs: 1_000, deps: input })).resolves.toMatchObject({ status: 'stopped' });
    expect(input.sleep).not.toHaveBeenCalled();
    expect(input.releaseLockFn).not.toHaveBeenCalled();
    expect(input.killFn).not.toHaveBeenCalled();
  });

  it("waits for the native handle even after kill-zero reports the old process absent", async () => {
    let nativePresent = true;
    const input = deps({
      isProcessAliveFn: vi.fn(() => false),
      readProcessBirthFn: vi.fn(async () => nativePresent ? { kind: 'present', startTime: LOCK.startTime } : { kind: 'absent' }),
      sleep: vi.fn(async () => { nativePresent = false; }),
    });
    await expect(runStopCommand({ timeoutMs: 1_000, deps: input })).resolves.toMatchObject({ status: 'stopped' });
    expect(input.rpcShutdownFn).toHaveBeenCalledTimes(1);
    expect(input.sleep).toHaveBeenCalledTimes(1);
  });

  it("keeps the exact instance and runtime markers when safe stop times out", async () => {
    const input = deps();
    const result = await runStopCommand({ timeoutMs: 250, pollMs: 100, deps: input });
    expect(result).toMatchObject({ status: "error" });
    expect(input.killFn).not.toHaveBeenCalled();
    expect(input.taskkillFn).not.toHaveBeenCalled();
    expect(input.releaseLockFn).not.toHaveBeenCalled();
  });

  it("does not downgrade an authenticated blocker refusal", async () => {
    const input = deps({
      rpcShutdownFn: vi.fn(async () => {
        throw new StopRefusedError("当前还有工作", ["还有 1 项运行中的工作"]);
      }),
    });
    const result = await runStopCommand({ respectBlockers: true, deps: input });
    expect(result).toEqual({
      status: "refused",
      pid: LOCK.pid,
      reason: "当前还有工作",
      blockers: ["还有 1 项运行中的工作"],
    });
    expect(input.killFn).not.toHaveBeenCalled();
    expect(input.taskkillFn).not.toHaveBeenCalled();
  });

  it("does not touch a successor when expectedLock no longer matches", async () => {
    const input = deps();
    const result = await runStopCommand({
      expectedLock: { ...LOCK, startTime: 88 },
      deps: input,
    });
    expect(result).toEqual({ status: "nothing-to-stop" });
    expect(input.rpcShutdownFn).not.toHaveBeenCalled();
    expect(input.releaseLockFn).not.toHaveBeenCalled();
  });
});
