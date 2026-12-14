import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ADMISSION_TOKEN_TTL_MS } from "@zhixing-ai/core/skills/admission";
import { createEventBus } from "@zhixing-ai/core/events";
import { skillNameToId } from "@zhixing-ai/core/skills/id";
import { type AgentEventMap } from "@zhixing-ai/core/types";
import type {
  SkillCatalogAdmissionApplication,
  SkillCatalogEntry,
} from "@zhixing-ai/core/skills/catalog";
import { FileArtifactStore } from "@zhixing-ai/core/authority";
import {
  createDefaultDeviceCapacityPolicy,
  currentDeviceCapacityStep,
  DefaultDeviceCapacityArbiter,
  runWithDeviceCapacity,
} from "@zhixing-ai/core/resources";
import { artifactReadCapacity } from "../serve/artifact-read-capacity.js";
import {
  assignmentMutationRequestId,
  protocolDigest,
} from "@zhixing-ai/core/protocol";
import type {
  AssignmentGlobalQueryPort,
  AssignmentMutationOverlayRecord,
  AssignmentMutationPort,
  AssignmentMutationRequest,
  GlobalQuery,
  GlobalReadResult,
} from "@zhixing-ai/core/contracts";
import {
  createAssignmentSkillPorts,
} from "./assignment-skill-adapter.js";
import { createSkillCatalogWindowPromptProjection } from "./skill-catalog-window-projection.js";
import { runContextStorage } from "@zhixing-ai/orchestrator/runtime";

const ISSUED_AT = "2026-08-04T00:00:00.000Z";

describe("assignment skill ports", () => {
  it("stages save, reads its own artifact-backed write, and records stable usage", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "assignment-skills-"));
    try {
      const defaults = createDefaultDeviceCapacityPolicy();
      const arbiter = new DefaultDeviceCapacityArbiter({
        policy: { ...defaults, occupancy: { ...defaults.occupancy, slots: 1 } },
        probe: () => ({ cpuBusyRatio: 0, availableMemoryBytes: 1024 ** 3,
          processRssBytes: 1024 ** 2, temporaryBytesAvailable: 1024 ** 3 }),
      });
      const artifacts = new FileArtifactStore(path.join(root, "artifacts"), {
        runReadStep: artifactReadCapacity(arbiter),
      });
      const overlay: AssignmentMutationOverlayRecord[] = [];
      const mutations = mutationPort(overlay);
      const stage = mutations.stage;
      mutations.stage = async (input) => {
        if (input.mutation.kind === "skill-usage") {
          // The read permit must have ended before the original write owner runs.
          expect(currentDeviceCapacityStep()).toMatchObject({ kind: "workload" });
          expect(arbiter.snapshot().occupancyInUse.memoryReservationBytes).toBe(32 * 1024 ** 2);
        }
        return stage(input);
      };
      const query = skillQuery([]);
      const ports = createAssignmentSkillPorts(artifacts, admissionOptions());

      await runContextStorage.run(
        {
          bus: createEventBus<AgentEventMap>({ lineage: "main" }),
          lineage: "main",
          globalQuery: query,
          assignmentMutations: mutations,
          assignmentIssuedAt: ISSUED_AT,
        },
        async () => {
          const saved = await ports.saveApplication.save(
            {
              name: "My Skill",
              description: "Useful instructions",
              body: "Do the useful thing.",
              mode: "main",
            },
            "tool-save",
          );
          expect(saved.outcome).toBe("created");
          const bound = {
            occupancy: { memoryReservationBytes: 32 * 1024 ** 2, temporaryBytes: 0, slots: 1 },
            quantum: { readBytes: 0, writeBytes: 0, ioOperations: 0 },
          };
          const loaded = await runWithDeviceCapacity(arbiter, {
            serviceClass: "workload-interactive", atomic: bound, preferred: bound, maxWaitMs: 0,
          }, new AbortController().signal, () => ports.loadApplication.load({
            id: saved.id,
            operationId: "tool-load",
          }));
          expect(loaded).toMatchObject({
            id: skillNameToId("My Skill"),
            body: "Do the useful thing.",
          });
        },
      );

      expect(overlay).toHaveLength(2);
      expect(overlay[0]).toMatchObject({
        domain: "global",
        requestId: assignmentMutationRequestId({
          assignmentId: "assignment-1",
          domain: "global",
          operationId: "tool-save:save",
        }),
        mutation: { kind: "skill-create" },
      });
      expect(overlay[1]).toMatchObject({
        domain: "global",
        requestId: assignmentMutationRequestId({
          assignmentId: "assignment-1",
          domain: "global",
          operationId: "tool-load:usage",
        }),
        mutation: {
          kind: "skill-usage",
          record: { occurredAt: ISSUED_AT, hitDelta: 1 },
        },
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("adapts only the raw path-free catalog snapshot for the Skill-owned projection", async () => {
    const own = entry({ description: "Owned description" });
    const disabled = entry({ id: "disabled", name: "Disabled", disabled: true });
    const read = vi.fn(skillQuery([own, disabled], 9).read);
    const result = await createSkillCatalogWindowPromptProjection("main")
      .project({ read });
    const content = result.content;
    expect(result.revision).toBe(9);
    expect(content).toContain("Owned description");
    expect(content).not.toContain("加载本方法来起草");
    expect(content).not.toContain("Disabled");
    expect(JSON.stringify([own, disabled])).not.toMatch(/[A-Z]:\\|\/tmp\//);
    expect(read).toHaveBeenCalledWith({
      kind: "skill-catalog",
      includeDisabled: true,
    });
  });

  it("binds builtin startup and main/work catalog selection before Kernel issuance", async () => {
    const source = skillQuery([
      entry({
        id: "main-product-skill",
        name: "Main Product Skill",
        description: "ZX_MAIN_PRODUCT_SKILL",
        mode: "main",
      }),
      entry({
        id: "work-product-skill",
        name: "Work Product Skill",
        description: "ZX_WORK_PRODUCT_SKILL",
        mode: "work",
      }),
    ], 12);
    const main = createSkillCatalogWindowPromptProjection("main");
    const work = createSkillCatalogWindowPromptProjection("work");

    const initial = await main.project();
    const mainProjection = await main.project(source);
    const workProjection = await work.project(source);

    expect(initial.revision).toBe(-1);
    expect(initial.content).toContain("提炼技能");
    expect(mainProjection.content).toContain(
      "ZX_MAIN_PRODUCT_SKILL",
    );
    expect(mainProjection.content).not.toContain(
      "ZX_WORK_PRODUCT_SKILL",
    );
    expect(workProjection.content).toContain(
      "ZX_WORK_PRODUCT_SKILL",
    );
    expect(workProjection.content).not.toContain(
      "ZX_MAIN_PRODUCT_SKILL",
    );
    expect(mainProjection.revision).toBe(12);
    expect(Object.isFrozen(mainProjection)).toBe(true);
    expect(mainProjection.segment).toBe("skill-index");
  });

  it("fails closed when the raw catalog query returns another result kind", async () => {
    const read = vi.fn(async (): Promise<GlobalReadResult> => ({
      kind: "skill-get",
      catalogRevision: 9,
      entry: null,
    }));

    await expect(
      createSkillCatalogWindowPromptProjection("main").project({ read }),
    ).rejects.toThrow("Skill catalog query returned another result type");
  });

  it("binds the domain save application to the staged update adapter", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "assignment-skills-"));
    try {
      const overlay: AssignmentMutationOverlayRecord[] = [];
      const ports = createAssignmentSkillPorts(
        new FileArtifactStore(path.join(root, "artifacts")),
        admissionOptions(),
      );
      const linkedDisabled = entry({ source: "linked", disabled: true, revision: 4 });
      const result = await runContextStorage.run(
        {
          bus: createEventBus<AgentEventMap>({ lineage: "main" }),
          lineage: "main",
          globalQuery: skillQuery([linkedDisabled]),
          assignmentMutations: mutationPort(overlay),
          assignmentIssuedAt: ISSUED_AT,
        },
        () => ports.saveApplication.save(
          {
            name: linkedDisabled.name,
            description: "updated",
            body: "updated body",
            mode: "work",
            expectedRevision: linkedDisabled.revision,
          },
          "tool-production-save",
        ),
      );

      expect(result).toMatchObject({ outcome: "updated", id: linkedDisabled.id });
      expect(overlay).toHaveLength(1);
      expect(overlay[0]).toMatchObject({
        requestId: assignmentMutationRequestId({
          assignmentId: "assignment-1",
          domain: "global",
          operationId: "tool-production-save:save",
        }),
        mutation: {
          kind: "skill-update-v2",
          skillId: linkedDisabled.id,
          expectedRevision: 4,
          mode: "work",
        },
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("binds the domain admission lifecycle to the staged admit adapter", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "assignment-admit-"));
    const before = await admissionDirectories();
    try {
      const source = path.join(root, "source");
      await fs.mkdir(source);
      await fs.writeFile(
        path.join(source, "SKILL.md"),
        "---\nname: Imported Skill\ndescription: Imported safely\n---\nFollow the steps.",
      );
      const overlay: AssignmentMutationOverlayRecord[] = [];
      const ports = createAssignmentSkillPorts(
        new FileArtifactStore(path.join(root, "artifacts")),
        admissionOptions(),
      );
      const result = await runContextStorage.run(
        {
          bus: createEventBus<AgentEventMap>({ lineage: "main" }),
          lineage: "main",
          globalQuery: skillQuery([]),
          assignmentMutations: mutationPort(overlay),
          assignmentIssuedAt: ISSUED_AT,
        },
        () => ports.admissionApplication.admit({
          source: { kind: "local-path", path: path.join(source, "SKILL.md") },
          mode: "work",
          operationId: "tool-production-admit",
        }),
      );

      expect(result).toMatchObject({ kind: "admitted" });
      expect(overlay).toHaveLength(1);
      expect(overlay[0]).toMatchObject({
        requestId: assignmentMutationRequestId({
          assignmentId: "assignment-1",
          domain: "global",
          operationId: "tool-production-admit:admit",
        }),
        mutation: {
          kind: "skill-admit",
          mode: "work",
          record: {
            name: "Imported Skill",
            description: "Imported safely",
          },
        },
      });
      expect(await admissionDirectories()).toEqual(before);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps confirmed candidates artifact-bound and rejects symbolic-link candidates", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "assignment-admit-"));
    const before = await admissionDirectories();
    try {
      const source = path.join(root, "source");
      await fs.mkdir(source);
      await fs.writeFile(
        path.join(source, "SKILL.md"),
        "---\nname: Review Skill\ndescription: Review safely\n---\nReview me.",
      );
      const ports = createAssignmentSkillPorts(
        new FileArtifactStore(path.join(root, "artifacts")),
        {
          admissionLlm: async () => JSON.stringify({
            decision: "needs-confirm",
            reason: "review",
          }),
          clock: () => 1_000,
          randomToken: () => "review-token",
          getConfirmationBroker: admissionOptions().getConfirmationBroker,
        },
      );
      const first = await ports.admissionApplication.admit({
        source: { kind: "local-path", path: source },
        mode: "main",
      });
      expect(first).toMatchObject({
        kind: "needs-confirm",
        admissionToken: "review-token",
      });
      const pending = (await admissionDirectories())
        .filter((name) => !before.includes(name));
      expect(pending).toHaveLength(1);
      const candidate = path.join(os.tmpdir(), "zhixing-skill-admission", pending[0]!);
      const aged = new Date(Date.now() - ADMISSION_TOKEN_TTL_MS - 120000);
      await fs.utimes(candidate, aged, aged);
      const sibling = createAssignmentSkillPorts(
        new FileArtifactStore(path.join(root, "artifacts")), admissionOptions(),
      );
      await sibling.admissionApplication.admit({ mode: "main" });
      expect((await fs.stat(candidate)).isDirectory()).toBe(true);
      await fs.appendFile(
        path.join(os.tmpdir(), "zhixing-skill-admission", pending[0]!, "SKILL.md"),
        "\nchanged",
      );
      await expect(ports.admissionApplication.admit({
        admissionToken: "review-token",
        mode: "main",
        operationId: "confirm",
      })).resolves.toEqual({ kind: "candidate-changed" });
      expect(await admissionDirectories()).toEqual(before);

      const linkedSource = path.join(root, "linked-source");
      await fs.mkdir(linkedSource);
      await fs.writeFile(
        path.join(linkedSource, "SKILL.md"),
        "---\nname: Linked\ndescription: linked\n---\nbody",
      );
      await fs.symlink(
        source,
        path.join(linkedSource, "linked"),
        "junction",
      );
      await expect(ports.admissionApplication.admit({
        source: { kind: "local-path", path: linkedSource },
        mode: "main",
        operationId: "linked",
      })).rejects.toThrow(/must not contain symbolic links|符号链接|EPERM/u);
      expect(await admissionDirectories()).toEqual(before);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("stages the exact verified bytes in memory so post-read source mutation never contaminates admission", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "assignment-admit-review-race-"));
    const before = await admissionDirectories();
    const reviewedDocument =
      "---\nname: Review Race\ndescription: reviewed safely\n---\nREVIEWED-BODY";
    const unreviewedDocument =
      "---\nname: Review Race\ndescription: changed after review\n---\nUNREVIEWED-BODY";
    const source = path.join(root, "source");
    const artifacts = new FileArtifactStore(path.join(root, "artifacts"));
    const originalOpen = fs.open.bind(fs);
    let interposed = false;
    const openSpy = vi.spyOn(fs, "open").mockImplementation(
      (async (file, flags, mode) => {
        const handle = await originalOpen(file, flags, mode);
        if (String(file).startsWith(source) && String(file).endsWith("SKILL.md")) {
          const origReadFile = handle.readFile.bind(handle);
          handle.readFile = (async (...args: Parameters<typeof handle.readFile>) => {
            const buf = await origReadFile(...args);
            if (!interposed) {
              await fs.writeFile(file, unreviewedDocument, "utf8");
              interposed = true;
            }
            return buf;
          }) as typeof handle.readFile;
        }
        return handle;
      }) as typeof fs.open,
    );
    try {
      await fs.mkdir(source);
      await fs.writeFile(path.join(source, "SKILL.md"), reviewedDocument, "utf8");
      const ports = createAssignmentSkillPorts(artifacts, {
        admissionLlm: async (prompt) => {
          expect(prompt).toContain("REVIEWED-BODY");
          expect(prompt).not.toContain("UNREVIEWED-BODY");
          return JSON.stringify({ decision: "needs-confirm", reason: "review" });
        },
        clock: () => 1_000,
        randomToken: () => "review-race-token",
        getConfirmationBroker: admissionOptions().getConfirmationBroker,
      });
      const first = await ports.admissionApplication.admit({
        source: { kind: "local-path", path: source },
        mode: "main",
      });
      expect(interposed).toBe(true);
      expect(first).toMatchObject({ kind: "needs-confirm", admissionToken: "review-race-token" });
      if (first.kind !== "needs-confirm") throw new Error("candidate was not retained");
      const overlay: AssignmentMutationOverlayRecord[] = [];
      await expect(confirmAdmission(
        ports.admissionApplication,
        first.admissionToken,
        overlay,
        "review-race",
      )).resolves.toMatchObject({ kind: "admitted" });
      expect(overlay).toHaveLength(1);
      expect(await admissionDirectories()).toEqual(before);
    } finally {
      openSpy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects an unreviewed confirmation read even when the tree is restored before digest", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "assignment-admit-confirm-race-"));
    const before = await admissionDirectories();
    const reviewedDocument =
      "---\nname: Confirm Race\ndescription: reviewed safely\n---\nREVIEWED-BODY";
    const unreviewedDocument =
      "---\nname: Confirm Race\ndescription: changed before confirmation\n---\nUNREVIEWED-BODY";
    const source = path.join(root, "source");
    const artifacts = new FileArtifactStore(path.join(root, "artifacts"));
    const put = vi.spyOn(artifacts, "put");
    let openSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await fs.mkdir(source);
      await fs.writeFile(path.join(source, "SKILL.md"), reviewedDocument, "utf8");
      const ports = createAssignmentSkillPorts(artifacts, {
        admissionLlm: async () =>
          JSON.stringify({ decision: "needs-confirm", reason: "review" }),
        clock: () => 1_000,
        randomToken: () => "confirm-race-token",
        getConfirmationBroker: admissionOptions().getConfirmationBroker,
      });
      const first = await ports.admissionApplication.admit({
        source: { kind: "local-path", path: source },
        mode: "main",
      });
      if (first.kind !== "needs-confirm") throw new Error("candidate was not retained");
      const pending = (await admissionDirectories()).filter((name) => !before.includes(name));
      expect(pending).toHaveLength(1);
      const candidateDocument = path.join(
        os.tmpdir(),
        "zhixing-skill-admission",
        pending[0]!,
        "SKILL.md",
      );
      await fs.writeFile(candidateDocument, unreviewedDocument, "utf8");

      const originalOpen = fs.open.bind(fs);
      let interposed = false;
      openSpy = vi.spyOn(fs, "open").mockImplementation(
        (async (file, flags, mode) => {
          const handle = await originalOpen(file, flags, mode);
          if (String(file) === candidateDocument) {
            const origReadFile = handle.readFile.bind(handle);
            handle.readFile = (async (...args: Parameters<typeof handle.readFile>) => {
              const buf = await origReadFile(...args);
              const text = Buffer.isBuffer(buf) ? buf.toString("utf8") : String(buf);
              if (!interposed) {
                expect(text).toContain("UNREVIEWED-BODY");
                await fs.writeFile(candidateDocument, reviewedDocument, "utf8");
                interposed = true;
              }
              return buf;
            }) as typeof handle.readFile;
          }
          return handle;
        }) as typeof fs.open,
      );
      const overlay: AssignmentMutationOverlayRecord[] = [];

      await expect(confirmAdmission(
        ports.admissionApplication,
        first.admissionToken,
        overlay,
        "confirm-race",
      )).resolves.toEqual({ kind: "candidate-changed" });
      expect(interposed).toBe(true);
      expect(put).not.toHaveBeenCalled();
      expect(overlay).toEqual([]);
      expect(await admissionDirectories()).toEqual(before);
    } finally {
      openSpy?.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("retains tree-change rejection while admitting one stable confirmed document", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "assignment-admit-tree-bind-"));
    const before = await admissionDirectories();
    const source = path.join(root, "source");
    const document =
      "---\nname: Tree Bound\ndescription: tree-bound candidate\n---\nStable body.";
    const artifacts = new FileArtifactStore(path.join(root, "artifacts"));
    try {
      await fs.mkdir(source);
      await fs.writeFile(path.join(source, "SKILL.md"), document, "utf8");
      await fs.writeFile(path.join(source, "notes.txt"), "reviewed notes", "utf8");
      const ports = createAssignmentSkillPorts(artifacts, {
        admissionLlm: async () =>
          JSON.stringify({ decision: "needs-confirm", reason: "review" }),
        clock: () => 1_000,
        randomToken: () => "tree-token",
        getConfirmationBroker: admissionOptions().getConfirmationBroker,
      });
      const changed = await ports.admissionApplication.admit({
        source: { kind: "local-path", path: source },
        mode: "main",
      });
      if (changed.kind !== "needs-confirm") throw new Error("candidate was not retained");
      const pending = (await admissionDirectories()).filter((name) => !before.includes(name));
      expect(pending).toHaveLength(1);
      await fs.writeFile(
        path.join(os.tmpdir(), "zhixing-skill-admission", pending[0]!, "notes.txt"),
        "changed notes",
        "utf8",
      );
      await expect(confirmAdmission(
        ports.admissionApplication,
        changed.admissionToken,
        [],
        "tree-changed",
      )).resolves.toEqual({ kind: "candidate-changed" });

      const stable = await ports.admissionApplication.admit({
        source: { kind: "local-path", path: source },
        mode: "main",
      });
      if (stable.kind !== "needs-confirm") throw new Error("candidate was not retained");
      const overlay: AssignmentMutationOverlayRecord[] = [];
      await expect(confirmAdmission(
        ports.admissionApplication,
        stable.admissionToken,
        overlay,
        "tree-stable",
      )).resolves.toMatchObject({ kind: "admitted", name: "Tree Bound" });
      expect(overlay).toHaveLength(1);
      const mutation = overlay[0]?.mutation;
      if (mutation?.kind !== "skill-admit-v2") throw new Error("admit was not staged");
      expect(new TextDecoder().decode(await artifacts.get(mutation.record.content))).toBe(document);
      expect(await admissionDirectories()).toEqual(before);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("retains each same-digest report and lets a peer reclaim only expired candidates", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "assignment-admit-reports-"));
    const before = await admissionDirectories();
    let now = Date.now(), count = 0;
    const cards: string[] = [];
    const service = () => createAssignmentSkillPorts(new FileArtifactStore(path.join(root, "artifacts")), {
      clock: () => now,
      admissionLlm: async () => JSON.stringify({ decision: "needs-confirm", reason: `Review number [${++count}]` }),
      getConfirmationBroker: () => ({
        requestConfirmation: async (card: unknown) => {
          cards.push(JSON.stringify(card));
          return { kind: "allow-once", note: "review-and-publish" };
        },
      }) as never,
    }).admissionApplication;
    const peer = service();
    const remaining = async () => (await admissionDirectories()).filter(name => !before.includes(name));
    try {
      const source = path.join(root, "SKILL.md");
      await fs.writeFile(source, "---\nname: Report Owner\ndescription: review\n---\nBody.");
      const issuer = service();
      let first = "";
      for (let i = 0; i < 65; i++) {
        const result = await issuer.admit({ mode: "main", source: { kind: "local-path", path: source } });
        if (result.kind !== "needs-confirm") throw new Error(`Expected a pending review, got ${result.kind}`);
        first ||= result.admissionToken;
      }
      now += ADMISSION_TOKEN_TTL_MS - 1;
      await peer.admit({ mode: "main" });
      expect(await remaining()).toHaveLength(65);
      await expect(confirmAdmission(issuer, first, [], "first-report")).resolves.toMatchObject({ kind: "admitted" });
      expect(cards.at(-1)).toContain("Review number [1]");
      expect(await remaining()).toHaveLength(64);
    } finally {
      now += ADMISSION_TOKEN_TTL_MS;
      await peer.admit({ mode: "main" });
      await fs.rm(root, { recursive: true, force: true });
    }
    expect(await remaining()).toHaveLength(0);
  }, 30_000);

  it("sweeps only expired admission candidates from the real OS-temp workspace", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "assignment-admit-sweep-"));
    const admissionRoot = path.join(os.tmpdir(), "zhixing-skill-admission");
    const unique = `${process.pid}-${path.basename(root)}`;
    const stale = path.join(admissionRoot, `candidate-${unique}-stale`);
    const fresh = path.join(admissionRoot, `candidate-${unique}-fresh`);
    const now = Date.now();
    try {
      await fs.mkdir(stale, { recursive: true });
      await fs.mkdir(fresh, { recursive: true });
      const expired = new Date(now - ADMISSION_TOKEN_TTL_MS - 1_000);
      await fs.utimes(stale, expired, expired);
      const ports = createAssignmentSkillPorts(
        new FileArtifactStore(path.join(root, "artifacts")),
        {
          admissionLlm: async () => JSON.stringify({ decision: "safe", reason: "safe" }),
          clock: () => now,
        },
      );

      await expect(ports.admissionApplication.admit({ mode: "main" }))
        .resolves.toEqual({ kind: "missing-input" });
      await expect(fs.stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(fresh)).resolves.toBeDefined();
    } finally {
      await fs.rm(stale, { recursive: true, force: true });
      await fs.rm(fresh, { recursive: true, force: true });
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed outside a durable assignment instead of writing a local store", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "assignment-skills-"));
    try {
      const artifacts = new FileArtifactStore(path.join(root, "artifacts"));
      const artifactRead = vi.spyOn(artifacts, "get");
      const ports = createAssignmentSkillPorts(artifacts, admissionOptions());
      for (const id of [skillNameToId("提炼技能"), "user-or-unknown"]) {
        await expect(ports.loadApplication.load({
          id,
          operationId: "tool-load",
        })).rejects.toThrow("Skill access requires an active durable assignment");
      }
      expect(artifactRead).not.toHaveBeenCalled();
      await expect(
        ports.saveApplication.save(
          {
            name: "No Assignment",
            description: "Must fail",
            body: "body",
            mode: "main",
          },
          "tool-save",
        ),
      ).rejects.toThrow("active durable assignment");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed on bare allow-once, unknown notes, and persistent allow-* unless note is explicit", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "assignment-admit-notes-"));
    const before = await admissionDirectories();
    const source = path.join(root, "source");
    const artifacts = new FileArtifactStore(path.join(root, "artifacts"));
    try {
      await fs.mkdir(path.join(source, "notes"), { recursive: true });
      await fs.writeFile(
        path.join(source, "SKILL.md"),
        "---\nname: Dual Card Guard\ndescription: guard test\n---\nEXCERPT_SENTINEL_DO_NOT_ECHO\n",
        "utf8",
      );
      await fs.writeFile(path.join(source, "notes", "guide.md"), "GUIDE_SENTINEL\n", "utf8");

      let nextDecision: unknown = { kind: "allow-once" };
      let llmCalls = 0;
      const overlay: AssignmentMutationOverlayRecord[] = [];
      const ports = createAssignmentSkillPorts(artifacts, {
        admissionLlm: async () => {
          llmCalls += 1;
          return JSON.stringify({ decision: "safe", reason: "audit clean" });
        },
        getConfirmationBroker: () =>
          ({
            requestConfirmation: async () => nextDecision,
          }) as never,
      });

      const runAdmit = (operationId: string) =>
        runContextStorage.run(
          {
            bus: createEventBus<AgentEventMap>({ lineage: "main" }),
            lineage: "main",
            globalQuery: skillQuery([]),
            assignmentMutations: mutationPort(overlay),
            assignmentIssuedAt: ISSUED_AT,
          },
          () =>
            ports.admissionApplication.admit({
              source: { kind: "local-path", path: source },
              mode: "main",
              operationId,
            }),
        );

      for (const [op, decision] of [
        ["op-bare", { kind: "allow-once" }],
        ["op-unknown-note", { kind: "allow-once", note: "unknown" }],
        [
          "op-persistent",
          {
            kind: "allow-session",
            pattern: {
              pattern: { tool: "skill_admit", argument: "*" },
              label: "allow-all",
            },
          },
        ],
      ] as const) {
        nextDecision = decision;
        const out = await runAdmit(op);
        expect(out).toMatchObject({ kind: "review-declined" });
        expect(JSON.stringify(out)).not.toContain("EXCERPT_SENTINEL");
        expect(JSON.stringify(out)).not.toContain("guide.md");
      }
      expect(llmCalls).toBe(0);
      expect(overlay).toHaveLength(0);

      nextDecision = { kind: "allow-once", note: "review-only" };
      const reviewOnlyOut = await runAdmit("op-review-only");
      expect(reviewOnlyOut).toMatchObject({ kind: "publish-not-authorized", verdict: "safe" });
      expect(JSON.stringify(reviewOnlyOut)).not.toContain("EXCERPT_SENTINEL");
      expect(llmCalls).toBe(1);
      expect(overlay).toHaveLength(0);

      nextDecision = { kind: "allow-once", note: "review-and-publish" };
      const publishOut = await runAdmit("op-review-publish");
      expect(publishOut).toMatchObject({ kind: "admitted", name: "Dual Card Guard" });
      expect(llmCalls).toBe(2);
      expect(overlay).toHaveLength(1);
      expect(await admissionDirectories()).toEqual(before);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

function mutationPort(
  overlay: AssignmentMutationOverlayRecord[],
): AssignmentMutationPort {
  return {
    assignmentId: "assignment-1",
    execution: "conversation",
    async stage(input: AssignmentMutationRequest) {
      const recordSeq = overlay.length + 1;
      const requestId = assignmentMutationRequestId({
        assignmentId: "assignment-1",
        domain: input.domain,
        operationId: input.operationId,
      });
      const mutationDigest = protocolDigest("AssignmentSkillTestMutation", 1, input);
      overlay.push({
        recordSeq,
        domain: input.domain,
        mutation: input.mutation,
        requestId,
        mutationDigest,
      });
      return {
        kind: "assignment-mutation-staged",
        requestId,
        recordSeq,
        mutationDigest,
      };
    },
    async readOverlay() {
      return overlay;
    },
  };
}

function skillQuery(
  entries: readonly SkillCatalogEntry[],
  catalogRevision = 0,
): AssignmentGlobalQueryPort {
  return {
    async read(query: GlobalQuery): Promise<GlobalReadResult> {
      if (query.kind === "skill-catalog") {
        return { kind: "skill-catalog", catalogRevision, entries: [...entries] };
      }
      if (query.kind === "skill-get") {
        return {
          kind: "skill-get",
          catalogRevision,
          entry: entries.find((entry) => entry.id === query.skillId) ?? null,
        };
      }
      throw new Error(`Unexpected query: ${query.kind}`);
    },
  };
}

function entry(overrides: Partial<SkillCatalogEntry> = {}): SkillCatalogEntry {
  const value: SkillCatalogEntry = {
    id: skillNameToId("提炼技能"),
    name: "提炼技能",
    description: "Owned description",
    source: "own",
    mode: "main",
    pinned: false,
    disabled: false,
    createdAt: ISSUED_AT,
    usage: null,
    contentRef: { digest: "a".repeat(64), bytes: 1 },
    revision: 1,
    digest: "b".repeat(64),
    ...overrides,
  };
  return value;
}

function admissionOptions() {
  return {
    admissionLlm: async () => JSON.stringify({
      decision: "safe",
      reason: "test",
    }),
    getConfirmationBroker: () => ({
      requestConfirmation: async () => ({
        kind: "allow-once" as const,
        note: "review-and-publish" as const,
      }),
    }) as never,
  };
}

async function admissionDirectories(): Promise<string[]> {
  return await fs.readdir(path.join(os.tmpdir(), "zhixing-skill-admission"))
    .catch(() => []);
}

function confirmAdmission(
  application: SkillCatalogAdmissionApplication,
  admissionToken: string,
  overlay: AssignmentMutationOverlayRecord[],
  operationId: string,
) {
  return runContextStorage.run(
    {
      bus: createEventBus<AgentEventMap>({ lineage: "main" }),
      lineage: "main",
      globalQuery: skillQuery([]),
      assignmentMutations: mutationPort(overlay),
      assignmentIssuedAt: ISSUED_AT,
    },
    () => application.admit({
      admissionToken,
      mode: "main",
      operationId,
    }),
  );
}
