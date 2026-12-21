/**
 * RpcWorksceneFacade —— 方法 → RPC (method, params) 映射与返回还原。
 */

import { describe, it, expect } from "vitest";
import { RpcWorksceneFacade } from "../rpc-workscene-facade.js";
import { makeFakeHostLink } from "./fake-host-link.js";

const scene = {
  sceneId: "scene-1",
  revision: 1,
  name: "写作",
  workspace: {
    deviceId: "device-local",
    bindingRef: "workspace-writing",
    deviceName: "本机",
    workspaceName: "写作",
  },
  lastActiveAt: "2026-01-01T00:00:00.000Z",
};

describe("RpcWorksceneFacade", () => {
  it.each(["list", "create"])("does not send a delayed %s after cancellation", async method => {
    const gate = new AbortController();
    const fake = makeFakeHostLink();
    const facade = new RpcWorksceneFacade(fake.link);
    const pending = method === "list"
      ? facade.list(gate.signal)
      : facade.create("写作", undefined, "workscene-create:pending", gate.signal);
    gate.abort();
    if (method === "list") await expect(pending).rejects.toBe(gate.signal.reason);
    else await expect(pending).rejects.toMatchObject({ effectNotStarted: true, writerStopped: true });
    expect(fake.requests).toHaveLength(0);
  });

  it("waits for an issued creation receipt even when cancellation races the reply", async () => {
    const gate = new AbortController();
    const fake = makeFakeHostLink();
    fake.setResponder(() => { gate.abort(); return scene; });
    await expect(new RpcWorksceneFacade(fake.link).create("写作", undefined, "workscene-create:sent", gate.signal))
      .resolves.toEqual(scene);
    expect(fake.requests).toEqual([{ method: "workscene.create", params: { name: "写作", requestId: "workscene-create:sent" } }]);
  });

  it("queries task references and stops only the selected root using a stable request id", async () => {
    const fake = makeFakeHostLink();
    const task = { conversationId: "main-1", runId: "run-1", goal: "报告" };
    fake.setResponder((method) => method === "workscene.tasks" ? [task] : { accepted: true });
    const facade = new RpcWorksceneFacade(fake.link);
    expect(await facade.tasks("ws:reports:primary")).toEqual([task]);
    await facade.stopTask("ws:reports:primary", task, "stop:stable");
    expect(fake.requests).toMatchObject([
      { method: "workscene.tasks", params: { conversationId: "ws:reports:primary" } },
      { method: "workscene.stopTask", params: { conversationId: "ws:reports:primary", targetConversationId: "main-1", runId: "run-1", requestId: "stop:stable" } },
    ]);
  });
  it("list 还原 scenes 数组", async () => {
    const fake = makeFakeHostLink();
    fake.setResponder(() => ({ scenes: [scene] }));
    const facade = new RpcWorksceneFacade(fake.link);

    expect(await facade.list()).toEqual([scene]);
    expect(fake.requests[0]?.method).toBe("workscene.list");
  });

  it("create / rename / setWorkdir 携带参数并返回场景摘要", async () => {
    const fake = makeFakeHostLink();
    fake.setResponder(() => scene);
    const facade = new RpcWorksceneFacade(fake.link);

    const workspace = {
      deviceId: "device-local",
      bindingRef: "workspace-writing",
    };
    expect(await facade.create("写作", workspace, "workscene-create:stable"))
      .toEqual(scene);
    expect(await facade.rename("scene-1", "写作二期")).toEqual(scene);
    expect(await facade.setWorkdir("scene-1", null)).toEqual(scene);
    expect(fake.requests).toHaveLength(3);
    expect(fake.requests[0]).toMatchObject({
      method: "workscene.create",
      params: {
        name: "写作",
        workspace,
        requestId: "workscene-create:stable",
      },
    });
    expect(fake.requests[1]).toMatchObject({
      method: "workscene.rename",
      params: { sceneId: "scene-1", name: "写作二期" },
    });
    expect(fake.requests[2]).toMatchObject({
      method: "workscene.setWorkdir",
      params: { sceneId: "scene-1", workspace: null },
    });
    for (const request of fake.requests.slice(1)) {
      expect(request.params).toMatchObject({ requestId: expect.any(String) });
    }
  });

  it("enter 返回场景当前对话的全域键,exit / delete 携带 sceneId", async () => {
    const fake = makeFakeHostLink();
    fake.setResponder((method) =>
      method === "workscene.enter"
        ? { conversationId: "ws:scene-1:conv-3", scene }
        : {},
    );
    const facade = new RpcWorksceneFacade(fake.link);

    const entered = await facade.enter("scene-1");
    expect(entered.conversationId).toBe("ws:scene-1:conv-3");
    expect(entered.scene).toEqual(scene);

    await facade.exit("scene-1", "ws:scene-1:conv-3");
    await facade.delete("scene-1");

    expect(fake.requests.map((r) => [r.method, r.params])).toEqual([
      [
        "workscene.enter",
        { sceneId: "scene-1", requestId: expect.any(String) },
      ],
      [
        "workscene.exit",
        {
          sceneId: "scene-1",
          conversationId: "ws:scene-1:conv-3",
          requestId: expect.any(String),
        },
      ],
      [
        "workscene.delete",
        { sceneId: "scene-1", requestId: expect.any(String) },
      ],
    ]);
  });

});
