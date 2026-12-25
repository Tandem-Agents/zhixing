import assert from "node:assert/strict";
import { readFile as readFileRaw } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { behaviorEvidenceFailures } from "./s7-behavior-evidence.mjs";

async function readFile(file, encoding) {
  const value = await readFileRaw(file, encoding);
  return typeof value === "string" ? value.replaceAll("\r\n", "\n") : value;
}
import { captureCliCommandDescriptor } from "../packages/cli/src/index.ts";
import {
  CONVERSATION_PROTOCOL_CLUSTER_PATHS,
  buildWorkspaceOwnerExposure,
  inspectBehaviorEvidence,
  buildWorkspaceSymbolExposure,
  buildServeRoleConfigurations,
  captureS7EntryCoverage,
  collectCleanupRegistrationsFromSource,
  collectSlashCommandsFromRegistrar,
  collectTerminalSlashCommands,
  TERMINAL_SLASH_REGISTRATION_SOURCES,
  discoverSlashRegistrars,
  inspectProductionManifest,
  inspectProductionSource,
  inspectCleanupRegistryConstructions,
  inspectConversationAdoptionAssembly,
  inspectConversationExecutorDispatchBoundary,
  inspectWorksceneRemoteWorkspaceProbeTopologyBoundary,
  inspectWorksceneAnchorProductStaticCompositionBoundary,
  inspectAssignmentDataPlaneBoundary,
  inspectAdvancementEvidenceTopologyBoundary,
  inspectAssignmentResourcePortBoundary,
  inspectWorkspaceProbePersistenceBoundary,
  inspectWorkspaceBindingGenerationPersistenceBoundary,
  inspectWorkspaceBindingCatalogPersistenceBoundary,
  inspectMeshBootstrapProjectionBoundary,
  inspectMeshPairingContinuationPersistenceBoundary,
  inspectSurfaceAssetStagingPersistenceBoundary,
  inspectAssignmentArtifactReceiverBoundary,
  inspectConversationDirectoryTopologyBoundary,
  inspectConversationStorageBoundary,
  inspectWorksceneStorageCleanupBoundary,
  inspectStorageRemainderBoundary,
  inspectDeviceLifecycleAssembly,
  inspectDeviceAdministrationReadOwnership,
  ADVANCEMENT_APPLICATION_OWNER_EXACT_SET,
  inspectAdvancementDetailApplicationOwnership,
  inspectKernelRunEnvelopeOwnership,
  inspectKernelRunEventOwnership,
  inspectKernelTerminalOwnership,
  inspectKernelConformanceAndAgentRuntimeBudget,
  inspectAgentRuntimeSecurityEncapsulation,
  inspectAgentRuntimeWorkspaceEncapsulation,
  inspectTurnContextProviderAssembly,
  inspectKernelProviderDependencyInversion,
  inspectKernelToolImplementationDependencyInversion,
  inspectAdvancementProviderDependencyInversion,
  inspectRuntimeSecretProjectionBoundary,
  inspectRuntimeConfigurationProjectionBoundary,
  inspectWorksceneRuntimeProjectionBoundary,
  inspectMcpManagementBoundary,
  inspectMcpRuntimeBoundary,
  inspectChannelRuntimeBoundary,
  inspectWorkspaceAdministrationOwnership,
  inspectTrustAdministrationOwnership,
  inspectLocalConversationOwnerIsolation,
  inspectManagedHostAssembly,
  inspectPlannedAnchorTransferAssembly,
  inspectDisasterRecoveryStagingBoundary,
  inspectRecoveryBackupAssembly,
  inspectSkillCatalogApplicationOwnership,
  parseLandingRowIds,
  validateCoverage,
  validateInboundRouterAssembly,
  validateSchedulerCurrentArchitecture,
} from "./s7-entry-coverage.mjs";

// 第 2 组等待步骤的变异锚点（与生产源码当前写法一致）。
const dataPlaneStartLine =
  'if (dataPlane) { const started = dataPlane; await observeLogPhase(input.startupRecords, "start-data-plane", () => started.start()); }';
const bindEvidenceHead =
  'await observeLogPhase(startupRecords, "bind-advancement-evidence", () => bindAdvancementEvidenceTopology({';
const advancementPrepareLine =
  '      await observeLogPhase(startupRecords, "activate-advancement-recovery", async () => { await advancementRecovery?.prepare(); });\n';
const advancementStartBlock =
  "      if (advancementRecovery && !startupLifecycleOperation) {\n        advancementRecovery.start();\n      }\n";
const channelActivationLine =
  '      if (boundChannelConnections) await observeLogPhase(startupRecords, "activate-channel-connections", () => boundChannelConnections.activate());\n';

// 字面串版的 replaceExactlyOnce：源码改写后旧串不再出现时，变异不会悄悄变成空操作。
function replaceOnce(text, from, to) {
  return replaceExactlyOnce(text, new RegExp(from.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"), () => to, from.slice(0, 80));
}

// 写法无关性的正例工具：只在 start 到其后第一个 end 之间变换；renameAll 改全部同名标识符（含参数与类型注解，
// 排除成员访问与 #私有名），保证改名前后程序等价。
function withinSegment(start, end, transform) {
  return (text) => {
    const from = text.indexOf(start);
    assert.ok(from >= 0, `segment start missing: ${start.slice(0, 60)}`);
    const to = text.indexOf(end, from + start.length);
    assert.ok(to >= 0, `segment end missing: ${end.slice(0, 60)}`);
    return text.slice(0, from) + transform(text.slice(from, to)) + text.slice(to);
  };
}
function renameAll(...pairs) {
  return (segment) => pairs.reduce(
    (text, [from, to]) => text.replace(new RegExp(`(?<![.#\\w])${from}\\b`, "gu"), to),
    segment,
  );
}

// 表驱动的变异：每条编辑为 [文件, 原串, 新串]（原串须恰好命中一次）或 [文件, 变换函数]（必须改变文本）；
// 文件须在本测试的输入里。红例须命中给定规则，等价合法形态须与干净集合完全一致。
function assertMutationTable(inspect, records, reds, equivalents = []) {
  const apply = (edits) => {
    for (const [relative] of edits) {
      assert.ok(records.some((record) => record.relative === relative), `mutation target missing from fixture: ${relative}`);
    }
    return records.map((record) => {
      let text = record.text;
      for (const [relative, from, to] of edits) {
        if (relative !== record.relative) continue;
        if (typeof from === "function") {
          const changed = from(text);
          assert.notEqual(changed, text, `mutation transform did not change ${relative}`);
          text = changed;
        } else {
          text = replaceOnce(text, from, to);
        }
      }
      return text === record.text ? record : { ...record, text };
    });
  };
  for (const [edits, expected] of reds) assert.match(inspect(apply(edits)).join("\n"), expected);
  const clean = inspect(records);
  for (const edits of equivalents) assert.deepEqual(inspect(apply(edits)), clean);
}

const rowIds = ["known-row"];
const entry = { key: "rpc:one", category: "rpc" };

function fails(input, message) {
  assert.throws(() => validateCoverage(input), message);
}

function replaceExactlyOnce(text, pattern, replacement, label) {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const matches = [...text.matchAll(new RegExp(pattern.source, flags))];
  if (matches.length !== 1) {
    throw new Error(`${label}: expected exactly one mutation match, found ${matches.length}`);
  }
  return text.replace(pattern, replacement);
}

test("required source mutations reject zero and multiple matches", () => {
  assert.throws(
    () => replaceExactlyOnce("unchanged", /missing/u, "changed", "required-order"),
    /required-order: expected exactly one mutation match, found 0/,
  );
  assert.throws(
    () => replaceExactlyOnce("needle\nneedle", /needle/gu, "changed", "required-order"),
    /required-order: expected exactly one mutation match, found 2/,
  );
});

test("production descriptors form a complete exact-set coverage catalog", async () => {
  const catalog = await captureS7EntryCoverage();
  assert.ok(catalog.rowIds.length > 0);
  assert.ok(catalog.entries.length > 0);
  assert.deepEqual(catalog.entries, [...catalog.entries].sort((a, b) => a.key.localeCompare(b.key, "en-US")));
  assert.deepEqual(Object.keys(catalog.roleConfigurations), [
    "anchor-executor",
    "anchor-executor-surface",
    "anchor-only",
    "anchor-surface",
    "executor-only",
    "executor-surface",
    "disabled-empty",
    "surface-only",
  ]);
  const anchorExecutor = catalog.roleConfigurations["anchor-executor"].entryKeys;
  const anchorExecutorSurface = catalog.roleConfigurations["anchor-executor-surface"].entryKeys;
  const anchorOnly = catalog.roleConfigurations["anchor-only"].entryKeys;
  const anchorSurface = catalog.roleConfigurations["anchor-surface"].entryKeys;
  const executorOnly = catalog.roleConfigurations["executor-only"].entryKeys;
  const executorSurface = catalog.roleConfigurations["executor-surface"].entryKeys;
  const disabledEmpty = catalog.roleConfigurations["disabled-empty"].entryKeys;
  const surfaceOnly = catalog.roleConfigurations["surface-only"].entryKeys;
  assert.deepEqual(anchorExecutorSurface, anchorExecutor);
  assert.deepEqual(anchorSurface, anchorOnly);
  assert.deepEqual(executorSurface, executorOnly);
  assert.deepEqual(surfaceOnly, disabledEmpty);
  for (const [roleName, configuration] of Object.entries(catalog.roleConfigurations)) {
    assert.ok(
      !configuration.entryKeys.includes("tool:builtin:memory"),
      `${roleName} must not register the retired builtin memory tool`,
    );
  }
  assert.ok(anchorExecutor.includes("rpc:session.send"));
  assert.ok(anchorExecutor.includes(
    "cleanup:anchor-local-executor:runtime:executorDataPlane.close",
  ));
  assert.ok(anchorOnly.includes("rpc:session.send"));
  assert.ok(!anchorOnly.includes(
    "cleanup:anchor-local-executor:runtime:executorDataPlane.close",
  ));
  assert.ok(anchorSurface.includes("rpc:session.send"));
  assert.ok(!executorOnly.includes("rpc:session.send"));
  assert.ok(!executorOnly.some((key) => key.startsWith("cleanup:")));
  assert.ok(!disabledEmpty.some((key) => key.startsWith("cleanup:")));
});

test("landing rows and mapping tuples preserve multiplicity until validation", () => {
  const specification = `## 八、落点矩阵（入口 / 操作 × 落点）

| rowId | 操作 | 现有入口 | 准入 / 记账 | 执行 | 权威落点 |
|---|---|---|---|---|---|
| \`known-row\` | one | one | one | one | one |

## 九、能力矩阵`;
  assert.deepEqual(parseLandingRowIds(specification), ["known-row"]);
  assert.throws(
    () => parseLandingRowIds(specification.replace(
      "\n\n## 九、能力矩阵",
      "\n| `known-row` | two | two | two | two | two |\n\n## 九、能力矩阵",
    )),
    /duplicate landing matrix rowId/,
  );
  fails({
    entries: [entry],
    mappings: [
      ["rpc:one", { rowId: "known-row" }],
      ["rpc:one", { rowId: "known-row" }],
    ],
    rowIds,
  }, /duplicate mapping target/);
});

test("empty, duplicate, unmapped and double-mapped inputs fail deterministically", () => {
  fails({ entries: [], mappings: {}, rowIds }, /entry set is empty/);
  fails({ entries: [entry, entry], mappings: { "rpc:one": { rowId: "known-row" } }, rowIds }, /duplicate entry key/);
  fails({ entries: [entry], mappings: {}, rowIds }, /unmapped entry/);
  fails({ entries: [entry], mappings: { "rpc:one": [{ rowId: "known-row" }, { exclusion: "connection" }] }, rowIds }, /exactly one target/);
});

test("unknown rows, invalid exclusions and stale mappings fail", () => {
  fails({ entries: [entry], mappings: { "rpc:one": { rowId: "deleted-row" } }, rowIds }, /unknown rowId/);
  fails({ entries: [entry], mappings: { "rpc:one": { exclusion: "unknown", reason: "x" } }, rowIds }, /invalid exclusion/);
  fails({ entries: [entry], mappings: { "rpc:one": { exclusion: "connection", reason: "drifted" } }, rowIds }, /invalid exclusion/);
  fails({ entries: [entry], mappings: { "rpc:one": { rowId: "known-row", extra: true } }, rowIds }, /invalid row target schema/);
  fails({ entries: [entry], mappings: { "rpc:one": { rowId: "known-row" }, "rpc:stale": { rowId: "known-row" } }, rowIds }, /stale mapping/);
});

test("unstable ordering fails", () => {
  fails({
    entries: [{ key: "rpc:z", category: "rpc" }, { key: "rpc:a", category: "rpc" }],
    mappings: { "rpc:z": { rowId: "known-row" }, "rpc:a": { rowId: "known-row" } },
    rowIds,
  }, /not stably sorted/);
});

test("command descriptors fail on name conflicts, unsafe dynamic skills and actionless mappings", () => {
  fails({
    entries: [
      { key: "slash:one", category: "slash", name: "same" },
      { key: "slash:two", category: "slash", name: "same" },
    ],
    mappings: {
      "slash:one": { rowId: "known-row" },
      "slash:two": { rowId: "known-row" },
    },
    rowIds,
  }, /duplicate slash command name/);
  fails({
    entries: [{ key: "slash:skill:<catalog-id>", category: "slash", name: "<catalog-id>", execution: "local" }],
    mappings: { "slash:skill:<catalog-id>": { rowId: "known-row" } },
    rowIds,
  }, /builtin-first collision policy/);
  fails({
    entries: [{ key: "cli:actionless", category: "cli", hasAction: false }],
    mappings: { "cli:actionless": { rowId: "known-row" } },
    rowIds,
  }, /mapped CLI command has no action/);
});

test("Commander and slash capture consume the actual production registration graph", async () => {
  const command = (name, action) => ({
    name: () => name,
    registeredArguments: [],
    commands: [],
    listeners: () => [],
    ...(action ? { _actionHandler: action } : {}),
  });
  const root = command("root");
  root.commands = [command("actionless"), command("actioned", () => undefined)];
  const commander = captureCliCommandDescriptor(root);
  assert.equal(commander.find((item) => item.path === "root actionless").hasAction, false);
  assert.equal(commander.find((item) => item.path === "root actioned").hasAction, true);

  const records = await Promise.all(TERMINAL_SLASH_REGISTRATION_SOURCES.map(async relative => ({
    relative, text: await readFile(relative, "utf8"),
  })));
  const commands = collectTerminalSlashCommands(records);
  assert.ok(commands.some(item => item.id === "help:repl"));
  assert.ok(commands.some(item => item.id === "work:repl"));
  assert.ok(commands.some(item => item.id === "skill:<catalog-id>"));
  const mutate = (relative, pattern, replacement) => records.map(record => record.relative === relative
    ? { ...record, text: replaceExactlyOnce(record.text, pattern, replacement, relative) } : record);
  for (const [relative, pattern, replacement] of [
    ["packages/cli/src/terminal/candidates.ts", /this\.registry\.register\(definition\)/u, "this.registry.ignore(definition)"],
    ["packages/cli/src/terminal/application.ts", /this\.#candidates\.bindCommands\(this\.#sessionCommands\.commands\)/u, "void this.#sessionCommands.commands"],
    ["packages/cli/src/text-session.ts", /dispatcher\.registerHandler\(definition\.id,/u, "dispatcher.ignore(definition.id,"],
    ["packages/cli/src/text-session.ts", /dispatcher\.dispatch\(controlText, runtime\(\)\)/u, "dispatcher.ignore(controlText, runtime())"],
    ["packages/cli/src/text-session.ts", /normalizeLeadingSlashAlias\(line\.trim\(\)\)/u, "line.trim()"],
  ]) assert.throws(() => collectTerminalSlashCommands(mutate(relative, pattern, replacement)), /registration graph is disconnected/);
  for (const [relative, pattern, replacement] of [
    ["packages/cli/src/terminal/skill-commands.ts", /options\.registry\.registerDynamicSource\(/u, "options.registry.ignoreDynamicSource("],
    ["packages/cli/src/terminal/application.ts", /new TerminalSkillCommands\(\{ client, registry: this\.#candidates\.registry,/u, "new OtherSkillCommands({ client, registry: this.#candidates.registry,"],
    ["packages/cli/src/text-session.ts", /new TerminalSkillCommands\(\{ registry, client: new SkillCatalogRpcClient\(connection\),/u, "new OtherSkillCommands({ registry, client: new SkillCatalogRpcClient(connection),"],
  ]) assert.throws(() => collectTerminalSlashCommands(mutate(relative, pattern, replacement)), /SkillCommandSource is not registered/);
  for (const replacement of ["'missing'", "buildHelpName()", "...extraCommands"]) {
    assert.throws(() => collectTerminalSlashCommands(mutate(
      "packages/cli/src/terminal/candidates.ts", /'help', 'status'/u, `${replacement}, 'status'`,
    )), /non-literal command descriptor/);
  }
  assert.throws(() => collectTerminalSlashCommands(mutate(
    "packages/cli/src/terminal/candidates.ts", /'help', 'status'/u, "'status'",
  )), /unregistered: help:repl/);
  assert.throws(() => collectTerminalSlashCommands(mutate(
    "packages/cli/src/terminal/session-commands.ts", /'new', 'name', 'clear'/u, "'help', 'name', 'clear'",
  )), /duplicate production terminal slash name/);
  assert.throws(() => collectTerminalSlashCommands(mutate(
    "packages/cli/src/text-session.ts", /\.\/commands\/builtin-definitions\.js/u, "./commands/unrelated-definitions.js",
  )), /not the production builtin definitions/);

  // Keep the literal/unknown/spread/import-source rejection contract of the
  // generic registrar parser independently of files retired by stage three.
  const fixturePath = "packages/cli/src/commands/fixture-registrar.ts";
  const fixture = `import { BUILTIN_COMMANDS } from './builtin-definitions.js';
    export function registerCommands({ registry }) { registry.register(BUILTIN_COMMANDS["help:repl"]); }`;
  const fixtureEntry = `import { registerCommands } from './commands/fixture-registrar.js';
    registerCommands({ registry: tRegistry });
    tRegistry.registerDynamicSource(new SkillCommandSource({ client }));`;
  assert.deepEqual(discoverSlashRegistrars(fixtureEntry), [{ functionName: "registerCommands", source: fixturePath }]);
  assert.throws(() => discoverSlashRegistrars(fixtureEntry.replace("registerDynamicSource", "ignoreDynamicSource")), /SkillCommandSource is not registered/);
  assert.equal(collectSlashCommandsFromRegistrar(fixturePath, fixture, "registerCommands")[0].id, "help:repl");
  for (const replacement of [
    'BUILTIN_COMMANDS[buildHelpId()]',
    'BUILTIN_COMMANDS["missing:repl"]',
    '{ ...BUILTIN_COMMANDS["help:repl"], id: buildHelpId() }',
    '{ ...BUILTIN_COMMANDS["help:repl"], ...unknownDescriptor }',
  ]) assert.throws(() => collectSlashCommandsFromRegistrar(fixturePath,
    fixture.replace('BUILTIN_COMMANDS["help:repl"]', replacement), "registerCommands"), /non-literal command descriptor/);
  assert.throws(() => collectSlashCommandsFromRegistrar(fixturePath,
    fixture.replace('./builtin-definitions.js', './unrelated-definitions.js'), "registerCommands"), /non-literal command descriptor/);
});

test("cleanup and channel coverage are bound to actual production calls", async () => {
  const cleanupSources = [
    "packages/server/src/lifecycle.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/anchor-host-shell-lifecycle.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/assembly-lifecycle.ts",
  ];
  const descriptors = [];
  for (const source of cleanupSources) {
    descriptors.push(...collectCleanupRegistrationsFromSource(
      source,
      await readFile(source, "utf8"),
    ));
  }
  assert.ok(descriptors.length >= 20);
  const assemblyLifecycle = await readFile(
    "packages/cli/src/serve/assembly-lifecycle.ts",
    "utf8",
  );
  assert.throws(
    () => collectCleanupRegistrationsFromSource(
      "packages/cli/src/serve/assembly-lifecycle.ts",
      assemblyLifecycle.replace(
        "registerCleanup(registry, descriptor, () => contribution.handle.run())",
        "registry.register(descriptor.id, () => contribution.handle.run())",
      ),
    ),
    /bypasses registerCleanup descriptor/,
  );
  assert.throws(
    () => collectCleanupRegistrationsFromSource(
      "packages/cli/src/serve/assembly-lifecycle.ts",
      assemblyLifecycle.replace(
        "registerCleanup(registry, descriptor, () => contribution.handle.run())",
        "const shutdowns = registry; shutdowns.register(descriptor.id, () => contribution.handle.run())",
      ),
    ),
    /bypasses registerCleanup descriptor/,
  );
  assert.throws(
    () => collectCleanupRegistrationsFromSource(
      "packages/cli/src/serve/assembly-lifecycle.ts",
      assemblyLifecycle.replace('owner: "anchor-host",\n    role: "runtime",\n    id: "meshRuntime.stop"', 'role: "runtime",\n    id: "meshRuntime.stop"'),
    ),
    /owner\/role\/id must be literal/,
  );
  assert.throws(
    () => collectCleanupRegistrationsFromSource(
      "packages/cli/src/serve/assembly-lifecycle.ts",
      assemblyLifecycle.replace('owner: "anchor-host",\n    role: "runtime",\n    id: "meshRuntime.stop"', 'owner: "unknown-host",\n    role: "runtime",\n    id: "meshRuntime.stop"'),
    ),
    /unknown cleanup owner unknown-host/,
  );
  const roleEntries = descriptors.map((item) => ({
    ...item,
    key: `cleanup:${item.owner}:${item.role}:${item.id}`,
    category: "cleanup",
  })).sort((left, right) => left.key.localeCompare(right.key, "en-US"));
  const roles = buildServeRoleConfigurations(roleEntries);
  assert.ok(roles["anchor-only"].entryKeys.includes(
    "cleanup:anchor-host:runtime:meshRuntime.stop",
  ));
  assert.ok(!roles["anchor-only"].entryKeys.includes(
    "cleanup:anchor-local-executor:runtime:executorDataPlane.close",
  ));
  assert.ok(roles["anchor-executor"].entryKeys.includes(
    "cleanup:anchor-local-executor:runtime:executorDataPlane.close",
  ));
  assert.equal(roles["executor-only"].entryKeys.length, 0);
  const channels = await readFile("packages/cli/src/serve/channels.ts", "utf8");
  validateInboundRouterAssembly(channels);
  assert.throws(
    () => validateInboundRouterAssembly(
      channels.replace("new InboundRouter(", "new MissingInboundRouter("),
    ),
    /assembly count must be 1/,
  );
});

async function cleanupConstructionRecords() {
  const paths = [
    "packages/server/src/cleanup-registry.ts",
    "packages/server/src/index.ts",
    "packages/cli/src/serve/command.ts",
    "packages/server/src/lifecycle.ts",
  ];
  return Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
}

test("all production CleanupRegistry constructions bind exact topology owners", async () => {
  const records = await cleanupConstructionRecords();
  assert.deepEqual(await inspectCleanupRegistryConstructions(records), []);
  const mutate = (relative, transform, additions = []) => [
    ...records.map((record) => record.relative === relative
      ? { ...record, text: transform(record.text) }
      : record),
    ...additions,
  ];
  assert.deepEqual(await inspectCleanupRegistryConstructions(mutate(
    "packages/cli/src/serve/command.ts",
    (text) => text.replace("new CleanupRegistry({", "new (CleanupRegistry)({"),
  )), []);
  assert.match(
    (await inspectCleanupRegistryConstructions(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(/    activeOwners: plan\.activeCleanupOwners,\r?\n/u, ""),
    ))).join("\n"),
    /activeOwners must appear exactly once/,
  );
  assert.match(
    (await inspectCleanupRegistryConstructions(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace("activeOwners: plan.activeCleanupOwners", 'activeOwners: ["anchor-host"]'),
    ))).join("\n"),
    /must come from a ServeTopologyPlan parameter/,
  );
  assert.match(
    (await inspectCleanupRegistryConstructions(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(/  ServeTopologyPlan,\r?\n/u, ""),
    ))).join("\n"),
    /must come from a ServeTopologyPlan parameter/,
  );
  assert.match(
    (await inspectCleanupRegistryConstructions(mutate(
      "packages/server/src/lifecycle.ts",
      (text) => text.replace('activeOwners: ["standalone-server"]', 'activeOwners: ["anchor-host"]'),
    ))).join("\n"),
    /must be exactly standalone-server/,
  );
  assert.match(
    (await inspectCleanupRegistryConstructions(mutate(
      "packages/server/src/lifecycle.ts",
      (text) => text.replace(
        'activeOwners: ["standalone-server"],',
        'activeOwners: ["standalone-server"], activeOwners: ["standalone-server"],',
      ),
    ))).join("\n"),
    /activeOwners must appear exactly once/,
  );
  assert.match(
    (await inspectCleanupRegistryConstructions(mutate(
      "packages/server/src/lifecycle.ts",
      (text) => text.replace(
        'activeOwners: ["standalone-server"]',
        '[ownerKey]: ["standalone-server"]',
      ),
    ))).join("\n"),
    /computed properties|activeOwners must appear exactly once/,
  );
  assert.match(
    (await inspectCleanupRegistryConstructions(mutate(
      "packages/server/src/lifecycle.ts",
      (text) => text.replace(
        'activeOwners: ["standalone-server"],',
        'activeOwners: ["standalone-server"], ...extraOptions,',
      ),
    ))).join("\n"),
    /cannot use spread assignment/,
  );
  assert.match(
    (await inspectCleanupRegistryConstructions([
      ...records,
      {
        relative: "packages/cli/src/runtime/unregistered-cleanup.ts",
        text: 'import { CleanupRegistry as Registry } from "@zhixing-ai/server"; new Registry({ activeOwners: ["anchor-host"] });',
      },
    ])).join("\n"),
    /unregistered production CleanupRegistry construction/,
  );
  assert.match(
    (await inspectCleanupRegistryConstructions([
      ...records,
      {
        relative: "packages/cli/src/runtime/namespace-cleanup.ts",
        text: 'import * as server from "@zhixing-ai/server"; new server.CleanupRegistry({ activeOwners: ["anchor-host"] });',
      },
    ])).join("\n"),
    /unregistered production CleanupRegistry construction/,
  );
  assert.match(
    (await inspectCleanupRegistryConstructions([
      ...records,
      {
        relative: "packages/cli/src/runtime/cleanup-bridge.ts",
        text: 'import { CleanupRegistry as Local } from "@zhixing-ai/server"; export { Local as Registry };',
      },
      {
        relative: "packages/cli/src/runtime/transduced-cleanup.ts",
        text: 'import { Registry as Alias } from "./cleanup-bridge.js"; const Constructor = Alias; new Constructor({ activeOwners: ["anchor-host"] });',
      },
    ])).join("\n"),
    /unregistered production CleanupRegistry construction/,
  );
});

test("lazy named RPC bindings retain ownership, namespace and escape restrictions", () => {
  const entry = "packages/cli/src/index.ts";
  const binding = 'const { CoreHostConnection: Connection } = await import("./runtime/core-host-connection.js");';
  assert.deepEqual(inspectProductionSource(entry, binding + " new Connection({});"), []);
  assert.match(inspectProductionSource(entry, binding + " export function leak() { return new Connection({}); }").join("\n"), /raw RPC capability returned/);
  assert.match(inspectProductionSource(entry, binding + " const c = new Connection({}); c.getClient();").join("\n"), /client accessed outside facade/);
  assert.match(inspectProductionSource(entry, 'const { createRpcClient } = await import("@zhixing-ai/server");').join("\n"), /acquired outside owner/);
  assert.match(inspectProductionSource(entry, 'const { CoreHostConnection, ...rest } = await import("./runtime/core-host-connection.js");').join("\n"), /namespace capability loaded dynamically/);
  assert.match(inspectProductionSource("packages/cli/src/runtime/unowned.ts", 'const { CoreHostConnection: Connection } = await import("./core-host-connection.js");').join("\n"), /acquired outside owner/);
});

test("local conversation owner remains isolated from anchor capabilities by construction", async () => {
  const paths = [
    "packages/cli/src/serve/conversation-owner-runtime.ts",
    ...CONVERSATION_PROTOCOL_CLUSTER_PATHS,
    "packages/cli/src/serve/local-conversation-owner.ts",
    "packages/cli/src/serve/anchor-scheduler-runtime.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/setup-delivery.ts",
    "packages/cli/src/serve/command.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  assert.deepEqual(inspectLocalConversationOwnerIsolation(records), []);
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/conversation-owner-runtime.ts",
      (text) => text.replace("readonly globalState?: never;", "readonly globalState?: GlobalStatePort;"),
    )).join("\n"),
    /globalState must remain never/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => text.replace(
        "readonly owner: LocalConversationOwnerRuntimeStack;",
        "readonly authority: AuthorityRuntimeStack;",
      ),
    )).join("\n"),
    /narrowed local owner contract|cannot receive the anchor authority stack/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => text.replace(
        "  readonly sessionState: LocalConversationSessionReadPort;",
        "  readonly manager: ConversationManager;\n  readonly sessionState: LocalConversationSessionReadPort;",
      ),
    )).join("\n"),
    /must not expose raw manager/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => text.replace(
        /    \| "readAdvancementState"\r?\n  >\r?\n>;/u,
        '    | "readAdvancementState"\n    | "mutate"\n  >\n>;',
      ),
    )).join("\n"),
    /frozen read set/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => `import type { GlobalStatePort } from "@zhixing-ai/core/contracts";\n${text}`,
    )).join("\n"),
    /forbidden capability GlobalStatePort/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "    executorDispatch: localExecutorBoundary.application,",
        "    globalState: inputAuthorityRuntime.globalState,\n    executorDispatch: localExecutorBoundary.application,",
      ),
    )).join("\n"),
    /forbidden or duplicate capability globalState/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "owner: localOwnerRuntime,",
        "owner: authority,",
      ),
    )).join("\n"),
    /must receive the single local runtime construction/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/conversation-owner-runtime.ts",
      (text) => text.replace(
        "    executionAssetCatalog: deps.executionAssetCatalog,\n    storageMaintenance: deps.storageMaintenance,\n    globalPublishing: false,",
        "    executionAssetCatalog: deps.executionAssetCatalog,\n    storageMaintenance: deps.storageMaintenance,\n    globalState: deps.globalState,\n    globalPublishing: false,",
      ),
    )).join("\n"),
    /constructs forbidden capability globalState/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/conversation-owner-runtime.ts",
      (text) => text.replace(
        "  deps: LocalConversationOwnerRuntimeDependencies,",
        "  deps: AuthorityRuntimeStack,",
      ),
    )).join("\n"),
    /must take LocalConversationOwnerRuntimeDependencies/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/conversation-owner-runtime.ts",
      (text) => text.replace('  | "verifier"\n> & {', "> & {"),
    )).join("\n"),
    /must be exactly the frozen key set/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "    verifier: inputAuthorityRuntime.verifier,\n  });",
        "    verifier: inputAuthorityRuntime.verifier,\n    globalState: inputAuthorityRuntime.globalState,\n  });",
      ),
    )).join("\n"),
    /forbidden or duplicate dependency globalState/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "    validateLocalConversationManifest:\n      inputAuthorityRuntime.validateLocalConversationManifest,\n    verifier: inputAuthorityRuntime.verifier,\n  });\n  const localExecutorBoundary",
        "    validateLocalConversationManifest:\n      inputAuthorityRuntime.validateLocalConversationManifest,\n  });\n  const localExecutorBoundary",
      ),
    )).join("\n"),
    /missing dependency verifier/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "    deviceId: inputAuthorityRuntime.deviceId,",
        "    deviceId: inputAuthorityRuntime.executorId,",
      ),
    )).join("\n"),
    /dependency deviceId must bind inputAuthorityRuntime\.deviceId/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        /(const localOwnerRuntime = localConversationOwnerRuntime\(\{[\s\S]*?deviceId:\s*)authority\.deviceId/,
        "$1injectedDeviceId",
      ),
    )).join("\n"),
    /dependency deviceId must bind authority\.deviceId/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "  const localOwner = localConversationOwnerRuntime({\n",
        "  const localOwner = localConversationOwnerRuntime({\n    ...inputAuthorityRuntime,\n",
      ),
    )).join("\n"),
    /spread or shorthand/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text
        .replace(
          "  const localOwner = localConversationOwnerRuntime({\n",
          "  const localOwner = localConversationOwnerRuntime(Object.assign(inputAuthorityRuntime, {\n",
        )
        .replace(
          "    verifier: inputAuthorityRuntime.verifier,\n  });",
          "    verifier: inputAuthorityRuntime.verifier,\n  }));",
        ),
    )).join("\n"),
    /must receive one explicit dependency object literal/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "authority: localOwnerRuntime,",
        "authority: localConversationOwnerRuntime({}),",
      ),
    )).join("\n"),
    /exactly one local runtime construction, got 2/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "authority: localOwnerRuntime,",
        "authority: driftedLocalRuntime,",
      ),
    )).join("\n"),
    /executor ledger must receive the same single local runtime construction/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace("await localExecutor?.owner.start(startupLifecycle", "await Promise.resolve(startupLifecycle"),
    )).join("\n"),
    /assembly must start exactly once, got 0/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "() => localConversationOwner.close(),",
        "() => Promise.resolve(),",
      ),
    )).join("\n"),
    /assembly must close exactly once, got 0/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => text.replace(
        "    const scheduleIntents = new DeferredScheduleIntentProducer({ intents });",
        "    const duplicateIntents = new DeferredGlobalIntentRepository({});\n    const scheduleIntents = new DeferredScheduleIntentProducer({ intents });",
      ),
    )).join("\n"),
    /expected exactly one bound local intent repository/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => text.replace(
        "new DeferredScheduleIntentProducer({ intents })",
        "new DeferredScheduleIntentProducer({ intents: otherIntents })",
      ),
    )).join("\n"),
    /DeferredScheduleIntentProducer must share the single local intent repository/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/anchor-scheduler-runtime.ts",
      (text) => text.replace('      mode: "anchor",', '      mode: "local",'),
    )).join("\n"),
    /anchor intent repository must use anchor mode/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => text.replace(
        "conversationAuthority: protocol.deferredIntentAuthority,",
        "conversationAuthority: driftedIntentAuthority,",
      ),
    )).join("\n"),
    /local intent repository conversationAuthority must bind protocol\.deferredIntentAuthority/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/anchor-scheduler-runtime.ts",
      (text) => text.replace(
        "conversationAuthority: options.protocol.deferredIntentAuthority,",
        "conversationAuthority: driftedIntentAuthority,",
      ),
    )).join("\n"),
    /anchor intent repository conversationAuthority must bind options\.protocol\.deferredIntentAuthority/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/conversation-protocol/runtime.ts",
      (text) => text.replace(
        "protocol.#journal(input.conversationId).transactDeferredIntent(input)",
        "driftedJournal.transactDeferredIntent(input)",
      ),
    )).join("\n"),
    /intent authority adapter must route the current conversation journal narrow transaction/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => `${text}\nconst publicDeferredIntent = deferSchedule;\n`,
    )).join("\n"),
    /deferred intent capability is exposed outside its internal owner seam/,
  );
  // 条件可选写法只对装配合同里可选、且非必需的单个具名属性成立；其余展开仍按匿名能力拒绝。
  const mutateBoth = (edits) => records.map((record) => {
    const transform = edits[record.relative];
    return transform ? { ...record, text: transform(record.text) } : record;
  });
  const foregroundLine =
    "    assignmentStaging: localExecutorBoundary.staging,\n    ...(input.foregroundActivity ? { foreground: input.foregroundActivity } : {}),\n";
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(foregroundLine, "    assignmentStaging: localExecutorBoundary.staging,\n    ...input,\n"),
    )).join("\n"),
    /local owner construction cannot use spread or anonymous properties/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        foregroundLine,
        "    assignmentStaging: localExecutorBoundary.staging,\n    ...(input.foregroundActivity ? { foreground: input.foregroundActivity, delivery: input.foregroundActivity } : {}),\n",
      ),
    )).join("\n"),
    /local owner construction cannot use spread or anonymous properties/,
  );
  for (const optionalOwnerContract of [false, true]) {
    const failures = inspectLocalConversationOwnerIsolation(mutateBoth({
      "packages/cli/src/serve/access-surfaces.ts": (text) =>
        text.replace("    owner: localOwner,\n", "    ...(localOwner ? { owner: localOwner } : {}),\n"),
      ...(optionalOwnerContract
        ? {
            "packages/cli/src/serve/local-conversation-owner.ts": (text) => text.replace(
              "  readonly owner: LocalConversationOwnerRuntimeStack;",
              "  readonly owner?: LocalConversationOwnerRuntimeStack;",
            ),
          }
        : {}),
    })).join("\n");
    assert.match(failures, /local owner construction cannot use spread or anonymous properties/);
    assert.match(failures, /local owner construction is missing owner/);
  }
  assert.match(
    inspectLocalConversationOwnerIsolation(mutateBoth({
      "packages/cli/src/serve/local-conversation-owner.ts": (text) => text.replace(
        "  readonly closeDrainBudgetMs?: number;",
        "  readonly closeDrainBudgetMs?: number;\n  readonly delivery?: unknown;",
      ),
      "packages/cli/src/serve/access-surfaces.ts": (text) => text.replace(
        "    trustRuleHits: input.trustRuleHits,\n",
        "    trustRuleHits: input.trustRuleHits,\n    ...(input.trustSediments ? { delivery: input.trustSediments } : {}),\n",
      ),
    })).join("\n"),
    /local owner construction has forbidden or duplicate capability delivery/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(foregroundLine, `${foregroundLine}    foreground: input.foregroundActivity,\n`),
    )).join("\n"),
    /local owner construction has forbidden or duplicate capability foreground/,
  );
  assert.match(
    inspectLocalConversationOwnerIsolation(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "conversationAuthority: inputAuthorityRuntime.conversationAuthority,",
        "conversationAuthority: conversationAuthority,",
      ),
    )).join("\n"),
    /local runtime dependency conversationAuthority must bind inputAuthorityRuntime\.conversationAuthority/,
  );
});

test("conversation dispatch application stays separate from the Host topology mechanism", async () => {
  const paths = [
    "packages/cli/src/serve/conversation-executor-dispatch.ts",
    ...CONVERSATION_PROTOCOL_CLUSTER_PATHS,
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/serve/local-conversation-owner.ts",
    "packages/cli/src/serve/mesh-runtime-assembly.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/anchor-scheduler-runtime.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );
  assert.deepEqual(inspectConversationExecutorDispatchBoundary(records), []);
  assert.match(
    inspectConversationExecutorDispatchBoundary(mutate(
      "packages/cli/src/serve/conversation-protocol/runtime.ts",
      (text) => text.replace(
        "readonly executorDispatch: ConversationExecutorDispatchApplication;",
        "readonly executorDispatch?: ConversationExecutorDispatchApplication;",
      ),
    )).join("\n"),
    /must be the required ConversationExecutorDispatchApplication/,
  );
  assert.match(
    inspectConversationExecutorDispatchBoundary(mutate(
      "packages/cli/src/serve/conversation-protocol-runtime.ts",
      (text) => `${text}\nconst leaked = bindRemoteExecution;\n`,
    )).join("\n"),
    /topology\/transport responsibility leaked/,
  );
  assert.match(
    inspectConversationExecutorDispatchBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "const localExecutorBoundary = createConversationExecutorHostBoundary({",
        "const localExecutorBoundary = createConversationExecutorDispatch({",
      ),
    )).join("\n"),
    /Host boundary construction exact-set drifted/,
  );
  assert.match(
    inspectConversationExecutorDispatchBoundary(mutate(
      "packages/cli/src/serve/conversation-executor-dispatch.ts",
      (text) => text.replace(
        "readonly directory: ConversationExecutorTopologyDirectory;",
        "readonly directory?: ConversationExecutorTopologyDirectory;",
      ),
    )).join("\n"),
    /must be the required ConversationExecutorTopologyDirectory/,
  );
  assert.match(
    inspectConversationExecutorDispatchBoundary(mutate(
      "packages/cli/src/serve/conversation-executor-dispatch.ts",
      (text) => text.replace(
        "export class ConversationExecutorTopologyAdapter {",
        "export class ConversationExecutorTopologyAdapter {\n  bindDirectory() {}",
      ),
    )).join("\n"),
    /static topology\/application ownership drifted|service-locator owner/,
  );
  assert.match(
    inspectConversationExecutorDispatchBoundary(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => `${text}\nconst lateBackfill = topology.bindDirectory(directory);\n`,
    )).join("\n"),
    /static topology\/application ownership drifted/,
  );
  assert.match(
    inspectConversationExecutorDispatchBoundary(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => text.replace(
        "executorDispatch: options.executorDispatch",
        "executorDispatch: createConversationExecutorHostBoundary({}).application",
      ),
    )).join("\n"),
    /application\/staging Host injection drifted/,
  );
  assert.match(
    inspectConversationExecutorDispatchBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nconst leakedLedger = conversationProtocol.executorLedger();\n`,
    )).join("\n"),
    /ledger escaped through a demand or dispatch accessor/,
  );
  assert.match(
    inspectConversationExecutorDispatchBoundary(mutate(
      "packages/cli/src/serve/conversation-executor-dispatch.ts",
      (text) => text.replace(
        "export class ConversationExecutorTopologyAdapter {",
        "export class ConversationExecutorTopologyAdapter {\n  localLedger() { return undefined; }",
      ),
    )).join("\n"),
    /service-locator owner|dispatch accessor/,
  );
  assert.match(
    inspectConversationExecutorDispatchBoundary(mutate(
      "packages/cli/src/serve/conversation-executor-dispatch.ts",
      (text) => text.replace(
        "export interface ConversationExecutorExecutionEffect {",
        "export interface ConversationExecutorExecutionEffect {\n  readonly ledger: ConversationAssignmentLedger;",
      ),
    )).join("\n"),
    /demand contract leaked concrete Executor implementation/,
  );
});

test("Workscene remote workspace probing uses one statically assembled topology port", async () => {
  const paths = [
    "packages/cli/src/serve/workscene-directory.ts",
    "packages/cli/src/serve/workscene-authority-projection.ts",
    "packages/cli/src/serve/workscene-remote-workspace-probe.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/mesh-runtime-assembly.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );
  assert.deepEqual(inspectWorksceneRemoteWorkspaceProbeTopologyBoundary(records), []);
  assert.match(
    inspectWorksceneRemoteWorkspaceProbeTopologyBoundary(mutate(
      "packages/cli/src/serve/workscene-authority-projection.ts",
      (text) => text.replace(
        "readonly remoteWorkspaceProbe: WorksceneRemoteWorkspaceProbePort;",
        "readonly remoteWorkspaceProbe?: WorksceneRemoteWorkspaceProbePort;",
      ),
    )).join("\n"),
    /not one required topology-neutral port/,
  );
  assert.match(
    inspectWorksceneRemoteWorkspaceProbeTopologyBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nconst meshRuntimeRef = { current: undefined };`,
    )).join("\n"),
    /does not publish one complete static Workscene probe topology/,
  );
  assert.match(
    inspectWorksceneRemoteWorkspaceProbeTopologyBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "        connections: meshConnections,",
        "",
      ),
    )).join("\n"),
    /does not publish one complete static Workscene probe topology/,
  );
  assert.match(
    inspectWorksceneRemoteWorkspaceProbeTopologyBoundary(mutate(
      "packages/cli/src/serve/workscene-remote-workspace-probe.ts",
      (text) => text.replace(
        "this.options.trust.current().members.find(",
        "this.initialTrust.members.find(",
      ),
    )).join("\n"),
    /lost static wiring or live trust\/connectivity/,
  );
  assert.match(
    inspectWorksceneRemoteWorkspaceProbeTopologyBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => `${text}\nconst duplicateConnections = new MeshConnectionRegistry({});`,
    )).join("\n"),
    /regained a second or late Workscene topology owner/,
  );
  assert.match(
    inspectWorksceneRemoteWorkspaceProbeTopologyBoundary(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => `${text}\nclass Drifted { workspaceProbeForDevice() {} }`,
    )).join("\n"),
    /regained a second or late Workscene topology owner/,
  );
});

test("owner-kernel retired session-state compatibility surfaces stay absent", () => {
  for (const source of [
    "export class AnchorSessionStateAdapter {}",
    "export interface AnchorSessionStateAdapterOptions {}",
  ]) {
    assert.match(
      inspectProductionSource(
        "packages/owner-kernel/src/session-state-adapter.ts",
        source,
      ).join("\n"),
      /retired token AnchorSessionStateAdapter/u,
    );
  }
  assert.match(
    inspectProductionSource(
      "packages/owner-kernel/src/types.ts",
      'export type { ManagedSessionInfo } from "./conversation-manager.js";',
    ).join("\n"),
    /duplicate ManagedSessionInfo compatibility export/u,
  );
});

test("Workscene product dependencies are statically complete before publication", async () => {
  const paths = [
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/access-surface.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/workscene-authority-projection.ts",
    "packages/cli/src/serve/workscene-directory.ts",
    "packages/cli/src/serve/workscene-session-owner.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectWorksceneAnchorProductStaticCompositionBoundary(records), []);
  for (const mutateCommand of [
    text => text.replace('await observeLogPhase(startupRecords, "prepare-authority"', 'observeLogPhase(startupRecords, "prepare-authority"'),
    text => `${text}\nsetupAuthorityRuntime({});`,
  ]) {
    assert.match(inspectWorksceneAnchorProductStaticCompositionBoundary(mutate(
      "packages/cli/src/serve/command.ts", mutateCommand,
    )).join("\n"), /late-bound or second Workscene product owner/);
  }
  assert.match(
    inspectWorksceneAnchorProductStaticCompositionBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nconst authorityRuntimeRef = { current: authorityRuntime };`,
    )).join("\n"),
    /late-bound or second Workscene product owner/,
  );
  assert.match(
    inspectWorksceneAnchorProductStaticCompositionBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace("await mcpRuntime.lifecycle.connect();", ""),
    )).join("\n"),
    /late-bound or second Workscene product owner/,
  );
  assert.match(
    inspectWorksceneAnchorProductStaticCompositionBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "readonly worksceneAuthority: AnchorWorksceneAuthorityProjection;",
        "readonly worksceneAuthority?: AnchorWorksceneAuthorityProjection;",
      ),
    )).join("\n"),
    /no longer requires the complete Workscene product projection/,
  );
  assert.match(
    inspectWorksceneAnchorProductStaticCompositionBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        /authority: input\.worksceneAuthority,\n(\s*)conversations: manager,/u,
        "authority: input.worksceneAuthority,\n$1conversations: () => manager,",
      ),
    )).join("\n"),
    /publishes a partial or late-bound Workscene product/,
  );
  assert.match(
    inspectWorksceneAnchorProductStaticCompositionBoundary(mutate(
      "packages/cli/src/serve/workscene-directory.ts",
      (text) => text.replace(
        "readonly conversations: ConversationManager;",
        "readonly conversations: () => ConversationManager;",
      ),
    )).join("\n"),
    /regained an optional getter or no-op fallback/,
  );
  assert.match(
    inspectWorksceneAnchorProductStaticCompositionBoundary(mutate(
      "packages/cli/src/serve/workscene-session-owner.ts",
      (text) => text.replace(
        "readonly #conversations: ConversationManager;",
        "readonly #conversations: () => ConversationManager;",
      ),
    )).join("\n"),
    /regained an optional getter or no-op fallback/,
  );
});

test("assignment data plane exposes finite local and Mesh ports to upper consumers", async () => {
  const paths = [
    "packages/cli/src/serve/executor-data-plane-runtime.ts",
    "packages/cli/src/serve/assignment-data-plane-topology.ts",
    "packages/cli/src/serve/lossless-data-plane-runtime.ts",
    "packages/cli/src/serve/lossless-data-plane-composition.ts",
    "packages/cli/src/serve/channel-interaction-coordinator.ts",
    ...CONVERSATION_PROTOCOL_CLUSTER_PATHS,
    "packages/cli/src/serve/mesh-runtime-assembly.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/serve/profile.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectAssignmentDataPlaneBoundary(records), []);
  assert.match(
    inspectAssignmentDataPlaneBoundary(mutate(
      "packages/cli/src/serve/assignment-data-plane-topology.ts",
      (text) => `${text}\ntype ConcreteLeak = ExecutorDataPlaneRuntime;\n`,
    )).join("\n"),
    /topology contract leaked a concrete mechanism/u,
  );
  assert.match(
    inspectAssignmentDataPlaneBoundary(mutate(
      "packages/cli/src/serve/lossless-data-plane-runtime.ts",
      (text) => `${text}\ntype ConcreteLeak = MeshRuntimeAssembly;\n`,
    )).join("\n"),
    /consumer bypassed its finite target port/u,
  );
  assert.match(
    inspectAssignmentDataPlaneBoundary(mutate(
      "packages/cli/src/serve/conversation-protocol-runtime.ts",
      (text) => `${text}\ntype ConcreteLeak = LosslessDataPlaneRuntime;\n`,
    )).join("\n"),
    /upper consumers depend on a concrete runtime/u,
  );
  assert.match(
    inspectAssignmentDataPlaneBoundary(mutate(
      "packages/cli/src/serve/conversation-protocol/contracts.ts",
      (text) => `${text}\ntype ConcreteLeak = LosslessDataPlaneRuntime;\n`,
    )).join("\n"),
    /upper consumers depend on a concrete runtime/u,
  );
  assert.match(
    inspectAssignmentDataPlaneBoundary(mutate(
      "packages/cli/src/serve/executor-data-plane-runtime.ts",
      (text) => text.replace(
        "readonly #spool: AssignmentStreamSpool;",
        "readonly spool: AssignmentStreamSpool;",
      ),
    )).join("\n"),
    /concrete spool\/ticket ownership escaped/u,
  );
  assert.match(
    inspectAssignmentDataPlaneBoundary(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "dataPlane.registerMeshServices({",
        "registerAssignmentStreamService(this.services, { spool: dataPlane.spool,",
      ),
    )).join("\n"),
    /Mesh assignment data-plane binding owns concrete storage/u,
  );
  assert.match(
    inspectAssignmentDataPlaneBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "targets: new AssignmentDataPlaneTopologyAdapter({",
        "targets: ctx.executorDataPlane,",
      ),
    )).join("\n"),
    /Host assignment\/data-plane pair composition/u,
  );
  assert.match(
    inspectAssignmentDataPlaneBoundary(mutate(
      "packages/cli/src/serve/executor-data-plane-runtime.ts",
      (text) => text.replace(
        "readonly #assignmentAuthority: ExecutorDataPlaneAssignmentAuthorityPort;",
        "#assignmentAuthority: ExecutorDataPlaneAssignmentAuthorityPort | undefined;",
      ),
    )).join("\n"),
    /mutable or partially bound assignment authority/u,
  );
  assert.match(
    inspectAssignmentDataPlaneBoundary(mutate(
      "packages/cli/src/serve/executor-data-plane-runtime.ts",
      (text) => `${text}\nfunction bindAssignmentAuthority() { return undefined; }\n`,
    )).join("\n"),
    /mutable or partially bound assignment authority/u,
  );
  assert.match(
    inspectAssignmentDataPlaneBoundary(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "createExecutorDataPlaneAssignmentPair(",
        "new ExecutorDataPlaneRuntime(",
      ),
    )).join("\n"),
    /Host assignment\/data-plane pair composition/u,
  );
  assert.match(
    inspectAssignmentDataPlaneBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => replaceOnce(
        text,
        dataPlaneStartLine,
        "return Object.freeze({ executorDataPlane: dataPlane });",
      ),
    )).join("\n"),
    /Host assignment\/data-plane pair composition/u,
  );
  // 经别名与阶段观测启动的必须是同一个 dataPlane；直接 await 启动是等价写法。
  for (const after of [
    dataPlaneStartLine.replace("const started = dataPlane;", "const started = otherDataPlane;"),
    dataPlaneStartLine.replace("const started", "let started"),
  ]) {
    assert.match(
      inspectAssignmentDataPlaneBoundary(mutate(
        "packages/cli/src/serve/access-surfaces.ts",
        (text) => replaceOnce(text, dataPlaneStartLine, after),
      )).join("\n"),
      /Host assignment\/data-plane pair composition/u,
    );
  }
  assert.deepEqual(
    inspectAssignmentDataPlaneBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => replaceOnce(text, dataPlaneStartLine, "if (dataPlane) await dataPlane.start();"),
    )),
    inspectAssignmentDataPlaneBoundary(records),
  );
  assert.match(
    inspectAssignmentDataPlaneBoundary(mutate(
      "packages/cli/src/serve/profile.ts",
      (text) => text.replace(
        '"mesh-control",',
        '"executor-data-plane",\n      "mesh-control",',
      ),
    )).join("\n"),
    /Host assignment\/data-plane pair composition/u,
  );
});

test("Advancement evidence selects local or Mesh only through one finite Host directory", async () => {
  const paths = [
    "packages/cli/src/serve/advancement-evidence-topology.ts",
    "packages/cli/src/serve/advancement-controller.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/access-surface.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/local-conversation-owner.ts",
    "packages/cli/src/serve/mesh-runtime-assembly.ts",
    "packages/cli/src/serve/evidence-mesh.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectAdvancementEvidenceTopologyBoundary(records), []);
  assert.match(
    inspectAdvancementEvidenceTopologyBoundary(mutate(
      "packages/cli/src/serve/advancement-evidence-topology.ts",
      (text) => `${text}\ntype ConcreteLeak = EvidenceMeshClient;\n`,
    )).join("\n"),
    /demand contract leaked a concrete mechanism/u,
  );
  assert.match(
    inspectAdvancementEvidenceTopologyBoundary(mutate(
      "packages/cli/src/serve/advancement-controller.ts",
      (text) => text.replace(
        "evidenceRuntime.targets.clientForExecutor(executorId)",
        "ctx.meshRuntime.evidenceForExecutor(executorId)",
      ),
    )).join("\n"),
    /application bypassed its finite target directory/u,
  );
  assert.match(
    inspectAdvancementEvidenceTopologyBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "evidenceRuntime: advancementEvidenceRuntime,",
        "evidenceRuntime: () => ctx.meshRuntime?.evidenceForExecutor(),",
      ),
    )).join("\n"),
    /command restored an AssemblyContext or Mesh evidence service-locator/u,
  );
  assert.match(
    inspectAdvancementEvidenceTopologyBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "targets: new AdvancementEvidenceTopologyAdapter({",
        "targets: ctx.meshRuntime!,",
      ),
    )).join("\n"),
    /Host Advancement evidence topology construction/u,
  );
  assert.match(
    inspectAdvancementEvidenceTopologyBoundary(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "  remoteEvidenceClient(executorId: string): EvidenceHandlerPort | undefined {\n    try {",
        "  remoteEvidenceClient(executorId: string): EvidenceHandlerPort | undefined {\n    if (executorId === this.options.authority.executorId && this.options.executor?.evidence) return this.options.executor.evidence;\n    try {",
      ),
    )).join("\n"),
    /Mesh evidence mechanism regained local selection/u,
  );
  assert.match(
    inspectAdvancementEvidenceTopologyBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nconst duplicateEvidenceClient = new EvidenceMeshClient(client, verifier);\n`,
    )).join("\n"),
    /Mesh client or service acquired a second production owner/u,
  );
  // 绑定步骤须被等待执行：阶段观测包装外层漏 await、同名调用放进变量闭包（注释里的同名串）都不算；
  // 直接 await 是等价写法。
  for (const after of [
    bindEvidenceHead.replace("await observeLogPhase", "void observeLogPhase"),
    `// ${bindEvidenceHead}\n  const deferredBind = () => observeLogPhase(startupRecords, "bind-advancement-evidence", () => bindAdvancementEvidenceTopology({`,
  ]) {
    assert.match(
      inspectAdvancementEvidenceTopologyBoundary(mutate(
        "packages/cli/src/serve/command.ts",
        (text) => replaceOnce(text, bindEvidenceHead, after),
      )).join("\n"),
      /Host Advancement evidence topology construction exact-set drifted/u,
    );
  }
  assert.deepEqual(
    inspectAdvancementEvidenceTopologyBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => replaceOnce(text, bindEvidenceHead, "await bindAdvancementEvidenceTopology({"),
    )),
    inspectAdvancementEvidenceTopologyBoundary(records),
  );
});

test("Assignment resources cross Conversation and Job through finite Correctness roles", async () => {
  const paths = [
    "packages/cli/src/serve/conversation-owner-runtime.ts",
    ...CONVERSATION_PROTOCOL_CLUSTER_PATHS,
    "packages/cli/src/serve/conversation-executor-dispatch.ts",
    "packages/cli/src/serve/conversation-executor-ledger.ts",
    "packages/cli/src/serve/conversation-assignment-worker.ts",
    "packages/cli/src/serve/job-assignment-worker.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/serve/mesh-runtime-assembly.ts",
    "packages/cli/src/setup-delivery.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectAssignmentResourcePortBoundary(records), []);
  assert.match(
    inspectAssignmentResourcePortBoundary(mutate(
      "packages/cli/src/serve/conversation-assignment-worker.ts",
      (text) => `${text}\ntype ConcreteLeak = ExecutorResourceGovernor;\n`,
    )).join("\n"),
    /demand boundary regained the concrete governor/u,
  );
  assert.match(
    inspectAssignmentResourcePortBoundary(mutate(
      "packages/cli/src/serve/conversation-owner-runtime.ts",
      (text) => text.replace(
        "readonly executionResources?: ResourceReservationPort;",
        "readonly executorResourceGovernor?: ResourceReservationPort;",
      ),
    )).join("\n"),
    /resource role exact-set or legacy aliases drifted/u,
  );
  assert.match(
    inspectAssignmentResourcePortBoundary(mutate(
      "packages/cli/src/serve/conversation-protocol/turn-execution.ts",
      (text) => text.replace(
        "this.#authority.executionResources",
        "this.#authority.executorResourceGovernor",
      ),
    )).join("\n"),
    /protocol bypassed its finite resource roles/u,
  );
  assert.match(
    inspectAssignmentResourcePortBoundary(mutate(
      "packages/cli/src/serve/job-assignment-worker.ts",
      (text) => text.replace(
        "readonly resources: ResourceReservationPort;",
        "readonly resourceGovernor: ResourceReservationPort;",
      ),
    )).join("\n"),
    /job worker bypassed its ResourceReservationPort/u,
  );
  assert.match(
    inspectAssignmentResourcePortBoundary(mutate(
      "packages/cli/src/serve/conversation-executor-ledger.ts",
      (text) => text.replace(
        "resources: options.authority.assignmentResources,",
        "resources: options.authority.assignmentResources as ExecutorResourceGovernor,",
      ),
    )).join("\n"),
    /ledger or dispatch bypassed its coordinator port/u,
  );
  assert.match(
    inspectAssignmentResourcePortBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "resources: input.authorityRuntime.executorResourceGovernor,",
        "resourceGovernor: input.authorityRuntime.executorResourceGovernor,",
      ),
    )).join("\n"),
    /Host Assignment resource role projection exact-set drifted/u,
  );
  assert.match(
    inspectAssignmentResourcePortBoundary([
      ...records,
      {
        relative: "packages/cli/src/serve/duplicate-resource-owner.ts",
        text: "const duplicate = new executorRuntime!.ExecutorResourceGovernor({});",
      },
    ]).join("\n"),
    /governor acquired a second production owner/u,
  );
});

test("P07 workspace probe physical persistence stays at one Host adapter", async () => {
  const paths = [
    "packages/core/src/environment/workspace-probe.ts",
    "packages/core/src/environment/workspace-probe-persistence.ts",
    "packages/core/src/environment/index.ts",
    "packages/cli/src/serve/workspace-probe-persistence.ts",
    "packages/cli/src/setup-delivery.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectWorkspaceProbePersistenceBoundary(records), []);
  assert.match(
    inspectWorkspaceProbePersistenceBoundary(mutate(
      "packages/core/src/environment/workspace-probe.ts",
      (text) => text.replace(
        "readonly persistence: WorkspaceProbePersistencePort;",
        "readonly persistence?: WorkspaceProbePersistencePort;",
      ),
    )).join("\n"),
    /demand persistence port exact-set drifted/u,
  );
  assert.match(
    inspectWorkspaceProbePersistenceBoundary(mutate(
      "packages/core/src/environment/workspace-probe.ts",
      (text) => `import path from "node:path";\n${text}`,
    )).join("\n"),
    /regained a path, filesystem or concrete log mechanism/u,
  );
  assert.match(
    inspectWorkspaceProbePersistenceBoundary(mutate(
      "packages/core/src/environment/index.ts",
      (text) => `${text}\nexport * from "./workspace-probe-persistence.js";\n`,
    )).join("\n"),
    /leaked through a Core barrel/u,
  );
  assert.match(
    inspectWorkspaceProbePersistenceBoundary(mutate(
      "packages/cli/src/setup-delivery.ts",
      (text) => text.replace(
        "authorityLog: executorLog!",
        "authorityLog: authorityLog!",
      ),
    )).join("\n"),
    /setupAuthorityRuntime workspace probe persistence binding drifted/u,
  );
  assert.match(
    inspectWorkspaceProbePersistenceBoundary(mutate(
      "packages/cli/src/serve/workspace-probe-persistence.ts",
      (text) => text.replace('"workspace-probes"', '"workspace-probe-cache"'),
    )).join("\n"),
    /adapter ownership or durability drifted/u,
  );
  assert.match(
    inspectWorkspaceProbePersistenceBoundary([
      ...records,
      {
        relative: "packages/cli/src/serve/duplicate-workspace-probe-persistence.ts",
        text: "class Duplicate implements WorkspaceProbePersistencePort {}",
      },
    ]).join("\n"),
    /acquired a second adapter or constructor/u,
  );
});

test("P07 workspace binding generation marker and WAL stay paired at one Host adapter", async () => {
  const paths = [
    "packages/core/src/environment/workspace-bindings.ts",
    "packages/core/src/environment/workspace-binding-catalog.ts",
    "packages/core/src/environment/workspace-binding-generation-persistence.ts",
    "packages/core/src/environment/index.ts",
    "packages/cli/src/serve/workspace-binding-generation-persistence.ts",
    "packages/cli/src/setup-delivery.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(
    inspectWorkspaceBindingGenerationPersistenceBoundary(records),
    [],
  );
  assert.match(
    inspectWorkspaceBindingGenerationPersistenceBoundary(mutate(
      "packages/core/src/environment/workspace-bindings.ts",
      (text) => text.replace(
        "readonly persistence: WorkspaceBindingGenerationPersistencePort;",
        "readonly persistence?: WorkspaceBindingGenerationPersistencePort;",
      ),
    )).join("\n"),
    /persistence port exact-set drifted/u,
  );
  assert.match(
    inspectWorkspaceBindingGenerationPersistenceBoundary(mutate(
      "packages/core/src/environment/workspace-bindings.ts",
      (text) => `${text}\nconst logPath = \"hidden\";\n`,
    )).join("\n"),
    /regained generation paths, marker I\/O or concrete WAL access/u,
  );
  assert.match(
    inspectWorkspaceBindingGenerationPersistenceBoundary(mutate(
      "packages/core/src/environment/index.ts",
      (text) => `${text}\nexport * from \"./workspace-binding-generation-persistence.js\";\n`,
    )).join("\n"),
    /source boundary drifted/u,
  );
  assert.match(
    inspectWorkspaceBindingGenerationPersistenceBoundary(mutate(
      "packages/cli/src/setup-delivery.ts",
      (text) => text.replace(
        "generation,\n                log",
        "generation,\n                initialWorkspaceBindingLog",
      ),
    )).join("\n"),
    /setupAuthorityRuntime workspace binding generation pairing drifted/u,
  );
  assert.match(
    inspectWorkspaceBindingGenerationPersistenceBoundary(mutate(
      "packages/cli/src/serve/workspace-binding-generation-persistence.ts",
      (text) => text.replace('"wx", 0o600', '"wx", 0o644'),
    )).join("\n"),
    /ownership or durability drifted/u,
  );
  assert.match(
    inspectWorkspaceBindingGenerationPersistenceBoundary([
      ...records,
      {
        relative: "packages/cli/src/serve/duplicate-workspace-binding-generation-persistence.ts",
        text: "class Duplicate implements WorkspaceBindingGenerationPersistencePort {}",
      },
    ]).join("\n"),
    /acquired a second adapter or factory/u,
  );
});

test("P07 workspace binding root manifest stays at one Host CAS adapter", async () => {
  const paths = [
    "packages/core/src/environment/workspace-binding-catalog.ts",
    "packages/core/src/environment/workspace-binding-catalog-persistence.ts",
    "packages/core/src/environment/index.ts",
    "packages/cli/src/serve/workspace-binding-catalog-persistence.ts",
    "packages/cli/src/setup-delivery.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(
    inspectWorkspaceBindingCatalogPersistenceBoundary(records),
    [],
  );
  assert.match(
    inspectWorkspaceBindingCatalogPersistenceBoundary(mutate(
      "packages/core/src/environment/workspace-binding-catalog.ts",
      (text) => text.replace(
        "readonly rootPersistence: WorkspaceBindingCatalogPersistencePort;",
        "readonly rootPersistence?: WorkspaceBindingCatalogPersistencePort;",
      ),
    )).join("\n"),
    /persistence port exact-set drifted/u,
  );
  assert.match(
    inspectWorkspaceBindingCatalogPersistenceBoundary(mutate(
      "packages/core/src/environment/workspace-binding-catalog.ts",
      (text) => `import path from \"node:path\";\n${text}`,
    )).join("\n"),
    /regained root paths, file CAS or physical maintenance identity/u,
  );
  assert.match(
    inspectWorkspaceBindingCatalogPersistenceBoundary(mutate(
      "packages/core/src/environment/index.ts",
      (text) => `${text}\nexport * from \"./workspace-binding-catalog-persistence.js\";\n`,
    )).join("\n"),
    /source boundary drifted/u,
  );
  assert.match(
    inspectWorkspaceBindingCatalogPersistenceBoundary(mutate(
      "packages/cli/src/setup-delivery.ts",
      (text) => text.replace(
        "rootPersistence: new FileWorkspaceBindingCatalogPersistence({\n            zhixingHome: options.zhixingHome,",
        "rootPersistence: new FileWorkspaceBindingCatalogPersistence({\n            zhixingHome: bindingRoot,",
      ),
    )).join("\n"),
    /setupAuthorityRuntime Workspace binding root CAS binding drifted/u,
  );
  assert.match(
    inspectWorkspaceBindingCatalogPersistenceBoundary(mutate(
      "packages/cli/src/serve/workspace-binding-catalog-persistence.ts",
      (text) => text.replace('"w", 0o600', '"w", 0o644'),
    )).join("\n"),
    /ownership or durability drifted/u,
  );
  assert.match(
    inspectWorkspaceBindingCatalogPersistenceBoundary([
      ...records,
      {
        relative: "packages/cli/src/serve/duplicate-workspace-binding-catalog-persistence.ts",
        text: "class Duplicate implements WorkspaceBindingCatalogPersistencePort {}",
      },
    ]).join("\n"),
    /acquired a second adapter or constructor/u,
  );
});

test("P09 Mesh bootstrap projections stay finite and required at Host edges", async () => {
  const paths = [
    "packages/cli/src/serve/mesh-bootstrap-projection.ts",
    "packages/cli/src/serve/mesh-bootstrap-store.ts",
    "packages/cli/src/serve/mesh-control-plane.ts",
    "packages/cli/src/serve/mesh-runtime-bootstrap.ts",
    "packages/cli/src/serve/mesh-runtime-assembly.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/runtime/surface-core-host-link.ts",
    "packages/cli/src/serve/mesh-pair-command.ts",
    "packages/cli/src/serve/backup-command.ts",
    "packages/cli/src/serve/disaster-recovery-command.ts",
    "packages/cli/src/serve/recovery-root-establishment-runtime.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectMeshBootstrapProjectionBoundary(records), []);
  assert.match(
    inspectMeshBootstrapProjectionBoundary(mutate(
      "packages/cli/src/serve/mesh-control-plane.ts",
      (text) => text.replace(
        "readonly endpointDirectory: MeshEndpointDirectoryPersistencePort;",
        "readonly endpointDirectory?: MeshEndpointDirectoryPersistencePort;",
      ),
    )).join("\n"),
    /concrete or optional bootstrap persistence/u,
  );
  assert.match(
    inspectMeshBootstrapProjectionBoundary(mutate(
      "packages/cli/src/serve/mesh-control-plane.ts",
      (text) => `import { FileMeshBootstrapStore } from "./mesh-bootstrap-store.js";\n${text}`,
    )).join("\n"),
    /concrete or optional bootstrap persistence/u,
  );
  assert.match(
    inspectMeshBootstrapProjectionBoundary(mutate(
      "packages/cli/src/serve/mesh-pair-command.ts",
      (text) => `${text}\nvoid input.store.markBootstrapComplete("peer", "offer");`,
    )).join("\n"),
    /Command Host Mesh bootstrap projection binding drifted/u,
  );
  assert.match(
    inspectMeshBootstrapProjectionBoundary(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "bootstrapProjection: bootstrap.mesh.bootstrapProjection,",
        "",
      ),
    )).join("\n"),
    /Persistent Host Mesh bootstrap projection binding drifted/u,
  );
  assert.match(
    inspectMeshBootstrapProjectionBoundary([
      ...records,
      {
        relative: "packages/cli/src/serve/duplicate-mesh-bootstrap-projection.ts",
        text: "class Duplicate implements\n    MeshEndpointDirectoryPersistencePort {}",
      },
    ]).join("\n"),
    /second factory or physical owner/u,
  );
  // 对端目录按成员键读写、清单端口只给灾备人工命令；成员可选性看成员自身，可选参数放行；Pick 只限 bootstrap 持久化。
  assertMutationTable(inspectMeshBootstrapProjectionBoundary, records, [
    [[["packages/cli/src/serve/mesh-bootstrap-projection.ts",
      "  readonly acceptTransportPeer: (peer: TrustedMeshPeer) => Promise<void>;\n",
      "  readonly acceptTransportPeer: (peer: TrustedMeshPeer) => Promise<void>;\n  readonly loadTransportPeers: () => Promise<readonly TrustedMeshPeer[]>;\n"]],
      /MeshTransportPeerDirectoryPersistencePort exact-set or dependency boundary drifted/],
    [[["packages/cli/src/serve/mesh-bootstrap-store.ts", 'path.join(distributedRoot, "mesh-peers")', 'path.join(distributedRoot, "mesh-peers.json")']],
      /File Mesh bootstrap projection ownership drifted/],
    [[["packages/cli/src/serve/mesh-control-plane.ts",
      "const peer = await this.options.transportPeerDirectory.transportPeer(deviceId);",
      "const peer = (await this.options.transportPeerDirectory.listTransportPeers()).find((item) => item.deviceId === deviceId);"]],
      /Mesh control plane regained concrete or optional bootstrap persistence/],
    [[["packages/cli/src/serve/access-surfaces.ts", "export async function createLocalConversationOwner(",
      "void inputBootstrap.bootstrapProjection.transportPeers.listTransportPeers();\nexport async function createLocalConversationOwner("]],
      /MeshTransportPeerInventoryPort escaped its manual recovery consumer/],
    [[["packages/cli/src/serve/mesh-bootstrap-projection.ts", "  readonly bootstrapCompleted: (\n", "  readonly bootstrapCompleted?: (\n"]],
      /MeshBootstrapCompletionPersistencePort exact-set or dependency boundary drifted/],
    [[["packages/cli/src/serve/mesh-bootstrap-projection.ts",
      "  readonly bootstrapCompleted: (\n    peerDeviceId: string,\n    offerId: string,\n  ) => Promise<boolean>;\n",
      "  bootstrapCompleted?(peerDeviceId: string, offerId: string): Promise<boolean>;\n"]],
      /MeshBootstrapCompletionPersistencePort exact-set or dependency boundary drifted/],
    [[["packages/cli/src/serve/mesh-control-plane.ts", "export const MESH_PAIRWISE_RENEGOTIATE_SERVICE_ID",
      'import type { MeshTransportPeerDirectoryPersistencePort as PeerPort } from "./mesh-bootstrap-projection.js";\ntype NarrowPeers = Pick<PeerPort, "transportPeer">;\nexport const MESH_PAIRWISE_RENEGOTIATE_SERVICE_ID']],
      /Mesh control plane regained concrete or optional bootstrap persistence/],
  ], [
    [["packages/cli/src/serve/mesh-bootstrap-projection.ts",
      "  readonly acceptTransportPeer: (peer: TrustedMeshPeer) => Promise<void>;\n",
      "  readonly acceptTransportPeer: (peer: TrustedMeshPeer, options?: { readonly reason?: string }) => Promise<void>;\n"]],
    [["packages/cli/src/serve/mesh-control-plane.ts", "export const MESH_PAIRWISE_RENEGOTIATE_SERVICE_ID",
      'type NarrowControl = Pick<ProductionMeshControlPlane, "authorizesPairwiseRenegotiation">;\nexport const MESH_PAIRWISE_RENEGOTIATE_SERVICE_ID']],
  ]);
});

test("P09 pairing continuation stays finite, durable, and required at command/Host edges", async () => {
  const paths = [
    // 启动引导的只读接续判定（第四个工厂消费者）
    "packages/cli/src/serve/mesh-runtime-bootstrap.ts",
    "packages/cli/src/serve/mesh-pairing-continuation-repository.ts",
    "packages/cli/src/serve/mesh-pairing-continuation.ts",
    "packages/cli/src/serve/mesh-pair-command.ts",
    "packages/cli/src/serve/mesh-runtime-assembly.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/serve/device-removal-cleanup.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectMeshPairingContinuationPersistenceBoundary(records), []);
  assert.match(
    inspectMeshPairingContinuationPersistenceBoundary(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "readonly pairingContinuations: MeshPairingContinuationRepository;",
        "readonly pairingContinuations?: MeshPairingContinuationRepository;",
      ),
    )).join("\n"),
    /optional or bypassed/u,
  );
  assert.match(
    inspectMeshPairingContinuationPersistenceBoundary(mutate(
      "packages/cli/src/serve/mesh-pair-command.ts",
      (text) => text.replace(
        "readonly continuations: MeshPairingContinuationRepository;",
        "readonly continuations: FileMeshPairingContinuationStore;",
      ),
    )).join("\n"),
    /Pair command bypasses/u,
  );
  assert.match(
    inspectMeshPairingContinuationPersistenceBoundary(mutate(
      "packages/cli/src/serve/mesh-pairing-continuation.ts",
      (text) => text.replace(
        "class FileMeshPairingContinuationStore",
        "export class FileMeshPairingContinuationStore",
      ),
    )).join("\n"),
    /durability contract drifted/u,
  );
  assert.match(
    inspectMeshPairingContinuationPersistenceBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        /\s*pairingContinuations: createFileMeshPairingContinuationRepository\(\s*input\.zhixingHome,?\s*\),/u,
        "",
      ),
    )).join("\n"),
    /optional or bypassed|second factory/u,
  );
  assert.match(
    inspectMeshPairingContinuationPersistenceBoundary(mutate(
      "packages/cli/src/serve/device-removal-cleanup.ts",
      (text) => `${text}\nvoid "mesh-pairing-continuation.json";`,
    )).join("\n"),
    /Device removal cleanup took ownership/u,
  );
  assert.match(
    inspectMeshPairingContinuationPersistenceBoundary([
      ...records,
      {
        relative: "packages/cli/src/serve/duplicate-pairing-continuation.ts",
        text: "class Duplicate implements MeshPairingContinuationRepository {}",
      },
    ]).join("\n"),
    /second factory or physical owner/u,
  );
  // 第四个工厂消费者只能是启动引导对同一 home 的立即 .load() 只读判定；写入或第五个消费者都拒。
  assertMutationTable(inspectMeshPairingContinuationPersistenceBoundary, records, [
    [[["packages/cli/src/serve/mesh-runtime-bootstrap.ts", "createFileMeshPairingContinuationRepository(zhixingHome).load()",
      'createFileMeshPairingContinuationRepository(zhixingHome).clear("offer")']],
      /bootstrap read acquired write or second-instance use/],
    [[["packages/cli/src/serve/device-removal-cleanup.ts", "export ", "void createFileMeshPairingContinuationRepository(home);\nexport "]],
      /second factory or physical owner/],
  ]);
});

test("P09 Surface asset staging stays finite and physical only at two composition entries", async () => {
  const paths = [
    // 第 4 组新检查读取的源文件
    "packages/cli/src/serve/home-asset-lifecycle.ts",
    "packages/cli/src/serve/home-authority-sources.ts",
    "packages/cli/src/setup-delivery.ts",
    "packages/core/src/authority/surface-asset-staging.ts",
    "packages/core/src/authority/surface-assets.ts",
    "packages/core/src/authority/artifact-lifecycle-index.ts",
    "packages/cli/src/serve/surface-asset-staging-infrastructure.ts",
    "packages/cli/src/serve/surface-asset-authority.ts",
    "packages/cli/src/serve/mesh-bootstrap-store.ts",
    "packages/cli/src/serve/device-removal-cleanup.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectSurfaceAssetStagingPersistenceBoundary(records), []);
  assert.match(
    inspectSurfaceAssetStagingPersistenceBoundary(mutate(
      "packages/core/src/authority/surface-assets.ts",
      (text) => text.replace(
        "readonly receiver: SurfaceAssetUploadStagingPort;",
        "readonly receiver: FileResumableArtifactReceiver;",
      ),
    )).join("\n"),
    /concrete or broad physical mechanism/u,
  );
  assert.match(
    inspectSurfaceAssetStagingPersistenceBoundary(mutate(
      "packages/core/src/authority/artifact-lifecycle-index.ts",
      (text) => text.replace(
        "readonly receiver: SurfaceAssetTemporaryRecoveryPort;",
        'readonly receiver: Pick<FileResumableArtifactReceiver, "progress">;',
      ),
    )).join("\n"),
    /concrete or broad physical mechanism/u,
  );
  assert.match(
    inspectSurfaceAssetStagingPersistenceBoundary(mutate(
      "packages/cli/src/serve/mesh-bootstrap-store.ts",
      (text) => text.replace("createSurfaceAssetStagingInfrastructure({", "missingStaging({"),
    )).join("\n"),
    /command-only composition|second physical root/u,
  );
  assert.match(
    inspectSurfaceAssetStagingPersistenceBoundary(mutate(
      "packages/cli/src/serve/mesh-bootstrap-store.ts",
      (text) => text.replace(
        "checkpointRetention(): ArtifactCheckpointRetentionPort",
        "checkpointRetention(): ArtifactLifecycleIndex",
      ),
    )).join("\n"),
    /command-only composition/u,
  );
  assert.match(
    inspectSurfaceAssetStagingPersistenceBoundary(mutate(
      "packages/cli/src/serve/surface-asset-authority.ts",
      (text) => `${text}\nvoid new FileResumableArtifactReceiver();`,
    )).join("\n"),
    /bypassed finite staging roles/u,
  );
  assert.match(
    inspectSurfaceAssetStagingPersistenceBoundary(mutate(
      "packages/cli/src/serve/device-removal-cleanup.ts",
      (text) => text.replace(
        'path.join(distributed, "surface-asset-partials"),',
        "",
      ),
    )).join("\n"),
    /current-device cleanup exact-set/u,
  );
  assert.match(
    inspectSurfaceAssetStagingPersistenceBoundary([
      ...records,
      {
        relative: "packages/cli/src/serve/duplicate-surface-staging.ts",
        text: 'void "surface-asset-temporary";',
      },
    ]).join("\n"),
    /second physical root/u,
  );
  // 第 4 组：生产写入路径只用同一 home 的共享资产生命周期；回退被无条件执行、漏传共享、换了根都拒；局部改名与注释不误报。
  const homeAssetLifecycle = "packages/cli/src/serve/home-asset-lifecycle.ts";
  const homeSources = "packages/cli/src/serve/home-authority-sources.ts";
  const sharedFailure = /Surface asset staging must come from the one shared home lifecycle on production write paths/;
  assertMutationTable(inspectSurfaceAssetStagingPersistenceBoundary, records, [
    [[["packages/cli/src/serve/surface-asset-authority.ts", "options.shared?.staging ?? createSurfaceAssetStagingInfrastructure({",
      "createSurfaceAssetStagingInfrastructure({"]], sharedFailure],
    [[["packages/cli/src/serve/mesh-bootstrap-store.ts", "shared?.assetLifecycle().lifecycle ?? (() => {", "(() => {"]], sharedFailure],
    [[["packages/cli/src/setup-delivery.ts", "          ownsLogs: false,\n          shared: sources.assetLifecycle(),\n",
      "          ownsLogs: false,\n"]], sharedFailure],
    [[[homeAssetLifecycle, "    distributedRoot: input.distributedRoot,\n    storageMaintenance: input.storageMaintenance,\n  });\n  const lifecycle",
      "    distributedRoot: otherRoot,\n    storageMaintenance: input.storageMaintenance,\n  });\n  const lifecycle"]], sharedFailure],
    [[[homeSources, "      distributedRoot: root,\n", '      distributedRoot: path.join(home, "elsewhere"),\n']], sharedFailure],
    // 生命周期另用一个同值根，与 CAS/WAL 的根不是同一绑定
    [[[homeSources, 'const root = path.join(home, "distributed-runtime");',
      'const root = path.join(home, "distributed-runtime");\n    const lifecycleRoot = path.join(home, "distributed-runtime");'],
      [homeSources, "      distributedRoot: root,\n", "      distributedRoot: lifecycleRoot,\n"]], sharedFailure],
  ], [
    [[homeAssetLifecycle, withinSegment("export function createHomeAssetLifecycle(", "\n}\n", renameAll(["staging", "temporaries"]))]],
    [["packages/cli/src/serve/mesh-bootstrap-store.ts", withinSegment("    const shared = options.sources",
      "        storageMaintenance: options.storageMaintenance,", renameAll(["shared", "sharedSources"]))]],
    [["packages/cli/src/serve/surface-asset-authority.ts", "  const staging = options.shared?.staging ?? ",
      "  // 共享优先\n  const staging = options.shared?.staging ?? "]],
  ]);
});

test("P09 assignment artifact partial receiver stays finite and Host-composed", async () => {
  const paths = [
    "packages/cli/src/serve/assignment-artifact-receiver.ts",
    "packages/cli/src/serve/assignment-artifact-receiver-infrastructure.ts",
    "packages/cli/src/serve/assignment-mesh-adapter.ts",
    "packages/cli/src/serve/assignment-mesh-composition.ts",
    "packages/cli/src/serve/mesh-runtime-assembly.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/serve/device-removal-cleanup.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectAssignmentArtifactReceiverBoundary(records), []);
  assert.match(
    inspectAssignmentArtifactReceiverBoundary(mutate(
      "packages/cli/src/serve/assignment-mesh-adapter.ts",
      (text) => text.replace(
        "readonly receiver: AssignmentArtifactReceiverPort;",
        "readonly receiver: FileResumableArtifactReceiver;",
      ),
    )).join("\n"),
    /concrete, broad, or optional receiver/u,
  );
  assert.match(
    inspectAssignmentArtifactReceiverBoundary(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "readonly assignmentArtifactReceiver: AssignmentArtifactReceiverPort;",
        "readonly assignmentArtifactReceiver?: AssignmentArtifactReceiverPort;",
      ),
    )).join("\n"),
    /concrete, broad, or optional receiver/u,
  );
  assert.match(
    inspectAssignmentArtifactReceiverBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "const receiver = createAssignmentArtifactReceiverInfrastructure({",
        "const receiver = missingAssignmentArtifactReceiver({",
      ),
    )).join("\n"),
    /Anchor Host|second Host entry/u,
  );
  assert.match(
    inspectAssignmentArtifactReceiverBoundary(mutate(
      "packages/cli/src/serve/device-removal-cleanup.ts",
      (text) => text.replace(
        'path.join(distributed, "mesh-artifact-partials"),',
        "",
      ),
    )).join("\n"),
    /current-device cleanup exact-set|second Host entry/u,
  );
  assert.match(
    inspectAssignmentArtifactReceiverBoundary([
      ...records,
      {
        relative: "packages/cli/src/serve/duplicate-assignment-receiver.ts",
        text: 'void "mesh-artifact-partials";',
      },
    ]).join("\n"),
    /second Host entry or physical root/u,
  );
});

test("conversation adoption stays bound to the two production roots and ordered recovery", async () => {
  const paths = [
    "packages/cli/src/serve/mesh-runtime-assembly.ts",
    "packages/cli/src/serve/conversation-transfer-staging-infrastructure.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/serve/planned-anchor-transfer.ts",
    "packages/cli/src/serve/disaster-recovery-target.ts",
    "packages/cli/src/serve/device-removal-cleanup.ts",
    "packages/cli/src/serve/conversation-evidence-authority.ts",
    // 已提交收编在首次触及时按键装入
    ...CONVERSATION_PROTOCOL_CLUSTER_PATHS,
    "packages/cli/src/serve/conversation-transfer-mesh.ts",
    "packages/cli/src/serve/first-party-conversation-mesh.ts",
    "packages/cli/src/serve/local-conversation-rpc.ts",
    "packages/cli/src/serve/local-conversation-directory-application.ts",
    "packages/cli/src/serve/post-adoption-review.ts",
    "packages/cli/src/serve/conversation-resume-binding.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/runtime/rpc-confirmation-broker.ts",
    "packages/cli/src/runtime/rpc-conversation-facade.ts",
    "packages/cli/src/runtime/conversation-controller.ts",
    "packages/cli/src/terminal/application.ts",
    "packages/cli/src/text-session.ts",
    "packages/core/src/conversation/application.ts",
    "packages/rpc/src/session-wire.ts",
    "packages/rpc/src/confirmation-bridge.ts",
    "packages/server/src/context.ts",
    "packages/server/src/server.ts",
    "packages/server/src/rpc/handlers.ts",
    "packages/server/src/rpc/methods/index.ts",
    "packages/server/src/rpc/methods/auth.ts",
    "packages/server/src/rpc/methods/schedule.ts",
    "packages/server/src/rpc/methods/server.ts",
    "packages/server/src/rpc/methods/session.ts",
    "packages/server/src/rpc/methods/confirmation.ts",
    "packages/owner-kernel/src/conversation-run-contracts.ts",
    "packages/owner-kernel/src/conversation-transfer.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  assert.deepEqual(inspectConversationAdoptionAssembly(records), []);
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace('this.#transferTarget = roles.has("anchor")', 'this.#transferTarget = roles.has("executor")'),
    )).join("\n"),
    /owned only by the active anchor role/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "storageMaintenance: options.authority.storageMaintenance,",
        "storageMaintenance: undefined,",
      ),
    )).join("\n"),
    /must use private staging and the authority governor\/lifecycle abort/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "conversationTransferStaging: createConversationTransferStagingInfrastructure({",
        "conversationTransferStaging: null ?? createConversationTransferStagingInfrastructure({",
      ),
    )).join("\n"),
    /required at Mesh composition and physically created only by the Anchor Host/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "readonly conversationTransferStaging: ConversationTransferStagingArea | null;",
        "readonly conversationTransferStaging?: ConversationTransferStagingArea;",
      ),
    )).join("\n"),
    /must use private staging and the authority governor\/lifecycle abort/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/owner-kernel/src/conversation-transfer.ts",
      (text) => `${text}\nclass FileConversationTransferStagingArea {}`,
    )).join("\n"),
    /demand ports, shared promotion and durable-abort cleanup/u,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/conversation-transfer-staging-infrastructure.ts",
      (text) => text.replace(
        "new FileResumableArtifactReceiver(",
        "new FileResumableArtifactReceiver(new FileArtifactStore(\"second\"),",
      ),
    )).join("\n"),
    /physical factory or finite frozen projection/u,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/device-removal-cleanup.ts",
      (text) => `${text}\nvoid "conversation-transfer-staging";`,
    )).join("\n"),
    /ownership escaped into another P12 lifecycle/u,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => replaceOnce(
        text,
        "      await this.#reviewPendingAdoptions();\n",
        "      await this.#startControl();\n      await this.#reviewPendingAdoptions();\n",
      ),
    )).join("\n"),
    /restore before mesh admission opens/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace("verifyCurrentOwner: createConversationEvidenceAuthorityVerifier({", "verifyCurrentOwner: async () => {"),
    )).join("\n"),
    /current-owner evidence verifier injection/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace("      conversationRpc,", "      conversationRpc: undefined,"),
    )).join("\n"),
    /first-party ownership composite injection/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/first-party-conversation-mesh.ts",
      (text) => text.replace(
        "readonly surface: CanonicalFirstPartyConversationSurface;",
        "readonly surface?: CanonicalFirstPartyConversationSurface;",
      ),
    )).join("\n"),
    /surface must be required by one registered lifecycle owner/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nvoid ctx.meshRuntime?.bindFirstPartyConversationSurface;`,
    )).join("\n"),
    /surface must be required by one registered lifecycle owner/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nvoid new FirstPartyConversationMeshTarget({ surface: duplicate });`,
    )).join("\n"),
    /surface must be required by one registered lifecycle owner/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replaceAll(
        "this.input.owner.currentAuthority(conversationId)",
        "this.input.owner.cachedAuthority(conversationId)",
      ),
    )).join("\n"),
    /must share current-owner resolution and canonical local dispatch/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replace(
        /(case "session\.compact": \{)\s*requireContinuationConsent\(params\);/u,
        "$1",
      ),
    )).join("\n"),
    /all limited-capability mutations must require one topology-neutral user decision/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/core/src/conversation/application.ts",
      (text) => text.replace(
        'capabilitySet: "complete";',
        'mode: "anchor";',
      ),
    )).join("\n"),
    /Conversation availability must expose only complete\/limited capabilities/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/rpc/src/session-wire.ts",
      (text) => text.replace(
        "readonly acceptLimitedCapabilities: true;",
        "readonly continueLocally: true;",
      ),
    )).join("\n"),
    /session wire must reuse the domain availability and carry one explicit topology-neutral continuation decision/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/local-conversation-directory-application.ts",
      (text) => text.replace(
        'capabilitySet: "limited",',
        'capabilitySet: "complete",',
      ),
    )).join("\n"),
    /Host topology adapter must project finite capability limits/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/runtime/rpc-conversation-facade.ts",
      (text) => text.replace(
        "      ...this.#continuationConsent(),",
        "      // continuation decision omitted",
      ),
    )).join("\n"),
    /Surface client must apply one capability confirmation fact to the nine mutation requests/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/runtime/conversation-controller.ts",
      (text) => text.replace(
        "pendingContinuationConfirmation",
        "requiresLocalContinuation",
      ),
    )).join("\n"),
    /initial selection must confirm explicit capability consequences/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replace(
        "if (LOCAL_METHODS.has(input.method)) return this.input.local.dispatch(input);",
        "if (false) return this.input.local.dispatch(input);",
      ),
    )).join("\n"),
    /method ownership exact-set drifted/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/first-party-conversation-mesh.ts",
      (text) => text.replaceAll("METHODS.has(command.method)", "true"),
    )).join("\n"),
    /must remain finite, peer-bound and single-generation/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/conversation-transfer-mesh.ts",
      (text) => text.replace(
        "result.requestId !== command.requestId || result.transferId !== command.transferId",
        "false",
      ),
    )).join("\n"),
    /strict originating-command correlation and signed abort facts/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/owner-kernel/src/conversation-transfer.ts",
      (text) => text.replace('{ obligation: "committed" }', '{ obligation: "cleanup" }'),
    )).join("\n"),
    /demand ports, shared promotion and durable-abort cleanup/,
  );
  // 证据核验的执行链：先验签绑定，再在顶层 await 共享当前权威谓词，声明字段全部取自已验结果。
  const verifyCall = "    await options.authority.conversationAuthority.verify(";
  const admitted = /must await the one current conversation authority predicate on every admission path/;
  const bound = /must bind signer identity and owner\/anchor epochs from the verified request/;
  const signed = /must bind the signature-verified request before authority admission/;
  for (const [from, to, expected] of [
    [verifyCall, "    options.authority.conversationAuthority.verify(", admitted],
    [verifyCall, "    if (false) await options.authority.conversationAuthority.verify(", admitted],
    [verifyCall, "    const later = async () => await options.authority.conversationAuthority.verify(", admitted],
    [verifyCall, `    if (verified.v === 2) return;\n${verifyCall}`, admitted],
    [
      `${verifyCall}{ conversationId: verified.conversationId, ownerEpoch: verified.ownerEpoch,\n      anchorEpoch: verified.anchorEpoch, signerDeviceId: verified.signature.keyId });\n`,
      "",
      admitted,
    ],
    ["signerDeviceId: verified.signature.keyId", "signerDeviceId: options.authority.deviceId", bound],
    ["ownerEpoch: verified.ownerEpoch,", "ownerEpoch: verified.ownerEpoch ?? options.authority.localOwnerEpoch,", bound],
    ["ownerEpoch: verified.ownerEpoch,", "ownerEpoch: request.ownerEpoch,", bound],
    [
      "const verified = await verifyProtocolStep(() => validateEvidenceRequest(request, options.authority.verifier));",
      "const verified = request;",
      signed,
    ],
    ["const verified = await verifyProtocolStep(", "const verified = verifyProtocolStep(", signed],
  ]) {
    const evidencePath = "packages/cli/src/serve/conversation-evidence-authority.ts";
    assert.equal(records.find((record) => record.relative === evidencePath).text.split(from).length, 2, from);
    assert.match(inspectConversationAdoptionAssembly(mutate(evidencePath, (text) => text.replace(from, to))).join("\n"), expected);
  }
  // 已验结果在当前权威核验前不得被重绑、改写或逃逸；核验之后的使用与无关语句不受限。
  const evidencePath = "packages/cli/src/serve/conversation-evidence-authority.ts";
  const sealed = /must preserve the verified request binding and prevent mutation or escape before authority admission/;
  for (const transform of [
    (text) => text.replace("const verified", "let verified").replace(verifyCall, `    verified = request;\n${verifyCall}`),
    (text) => text.replace(
      verifyCall,
      `    Object.assign(verified, { ownerEpoch: request.ownerEpoch, signature: request.signature });\n${verifyCall}`,
    ),
    (text) => text.replace("const verified", "let verified"),
    (text) => text.replace(verifyCall, `    verified.ownerEpoch = request.ownerEpoch;\n${verifyCall}`),
    (text) => text.replace(verifyCall, `    const alias = verified;\n    alias.signature = request.signature;\n${verifyCall}`),
    (text) => text.replace(verifyCall, `    normalize(verified);\n${verifyCall}`),
    (text) => text
      .replace(
        "  return async request => {\n",
        "  return async request => {\n    const tamper = () => Object.assign(verified, { ownerEpoch: 0 });\n",
      )
      .replace(verifyCall, `    tamper();\n${verifyCall}`),
    (text) => text.replace(verifyCall, `    record({ verified });\n${verifyCall}`),
  ]) {
    assert.match(inspectConversationAdoptionAssembly(mutate(evidencePath, transform)).join("\n"), sealed);
  }
  const cleanAdoption = inspectConversationAdoptionAssembly(records);
  for (const transform of [
    (text) => text.replaceAll("verified", "validated"),
    (text) => text.replace(verifyCall, `    const admittedAt = Date.now();\n${verifyCall}`),
    (text) => text.replace(
      "await verifyProtocolStep(() => validateEvidenceRequest(request, options.authority.verifier))",
      "validateEvidenceRequest(request, options.authority.verifier)",
    ),
    (text) => text.replace(
      "signerDeviceId: verified.signature.keyId });\n",
      "signerDeviceId: verified.signature.keyId });\n    void verified.requestId;\n",
    ),
  ]) {
    const changed = mutate(evidencePath, transform);
    assert.notEqual(changed.find((record) => record.relative === evidencePath).text,
      records.find((record) => record.relative === evidencePath).text);
    assert.deepEqual(inspectConversationAdoptionAssembly(changed), cleanAdoption);
  }
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/owner-kernel/src/conversation-run-contracts.ts",
      (text) => `${text}\ntype PostAdoptionMemory = unknown;\n`,
    )).join("\n"),
    /retired post-adoption memory production or durable record semantics must stay absent/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        /postAdoptionReviewLifecycle,\s*lifecycleAdmissionClosed:/u,
        "lifecycleAdmissionClosed:",
      ),
    )).join("\n"),
    /stable adoption review generation owner must precede Mesh recovery/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/conversation-resume-binding.ts",
      (text) => text.replace("input.adoptionReview.reviewForSurface", "Promise.resolve"),
    )).join("\n"),
    /public resume must reuse the authenticated anchor review coordinator/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "#postAdoptionReviewLifecycle!: PostAdoptionReviewLifecycleContribution;",
        "#postAdoptionReviewLifecycle?: PostAdoptionReviewLifecycleContribution;",
      ),
    )).join("\n"),
    /post-adoption review lifecycle must be installed before replaying durable commits/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replaceAll(
        "EXECUTOR_ONLY_POST_ADOPTION_REVIEW_LIFECYCLE",
        "undefined as never",
      ),
    )).join("\n"),
    /public resume must reuse the authenticated anchor review coordinator/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace("const observerAdded = manager.addObserver(", "const observerAdded = manager.getObserverCount("),
    )).join("\n"),
    /session resume must bind the authenticated observer before adoption review/,
  );
  for (const [relative, before, after, expected] of [
    ["packages/server/src/context.ts", "  conversation?: ServerConversationBinding;", "  conversations?: ConversationManager;", /demand must stay finite/],
    ["packages/server/src/context.ts", "  readonly serverInfoRuntime?: ServerInfoRuntimeBinding;", "  runtimeControl?: RuntimeControlAdapter;", /runtime status and history demand must stay handler-scoped/],
    ["packages/cli/src/serve/command.ts", "conversation: createServerConversationBinding(boundConversations!),", "conversation: ctx.conversations,", /escaped the finite Host bindings/],
    ["packages/cli/src/serve/executor-role-runtime.ts", "      conversationRpc,", "      conversation: leakedConversationOwner,\n      conversationRpc,", /escaped the finite Host bindings/],
    ["packages/server/src/rpc/methods/confirmation.ts", "server.confirmation", "server.confirmationHub", /escaped the finite Host bindings/],
  ]) {
    assert.match(
      inspectConversationAdoptionAssembly(mutate(
        relative,
        (text) => text.replace(before, after),
      )).join("\n"),
      expected,
    );
  }
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace("observerAdded &&\n          !alreadyObserved", "true"),
    )).join("\n"),
    /session resume must bind the authenticated observer before adoption review/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/cli/src/runtime/rpc-confirmation-broker.ts",
      (text) => text.replace(/(['"])confirmation\.list\1/gu, '"confirmation.missing"'),
    )).join("\n"),
    /must recover missed pending requests/,
  );
  assert.match(
    inspectConversationAdoptionAssembly(mutate(
      "packages/rpc/src/confirmation-bridge.ts",
      (text) => text.replace("origin.triggeredBy === conn.surfacePrincipal", "false"),
    )).join("\n"),
    /must follow the stable authenticated surface across reconnects/,
  );
  for (const relative of ["packages/cli/src/terminal/application.ts", "packages/cli/src/text-session.ts"]) {
    assert.match(inspectConversationAdoptionAssembly(mutate(relative, text => replaceExactlyOnce(
      text, /initial\.adoptionReview\.message/u, "'generic startup message'", `${relative}: adoption summary`,
    ))).join("\n"), /must present adoption summaries/);
    assert.match(inspectConversationAdoptionAssembly(mutate(relative, text =>
      text.replaceAll(/(?:this\.#confirmations|confirmations!?)\.refresh\(\)/gu, "Promise.resolve()"),
    )).join("\n"), /recover pending confirmations/);
  }
  assert.match(inspectConversationAdoptionAssembly(mutate("packages/cli/src/terminal/application.ts", text => replaceExactlyOnce(
    text, /message: capabilities\.join\('\\n'\)/u, "message: 'generic continuation'", "terminal exact capability consequences",
  ))).join("\n"), /exact capability consequences/);
  assert.match(inspectConversationAdoptionAssembly(mutate("packages/cli/src/text-session.ts", text => replaceExactlyOnce(
    text, /unavailable\.join\('；'\)/u, "'generic continuation'", "text exact capability consequences",
  ))).join("\n"), /exact capability consequences/);
  assert.match(inspectConversationAdoptionAssembly(mutate("packages/cli/src/text-session.ts", text => replaceExactlyOnce(
    text, /(confirmContinuation: async unavailable => \{[\s\S]*?)return false;/u, "$1return true;", "text must not auto-accept limitations",
  ))).join("\n"), /exact capability consequences/);
  // 启动只复核待决收编；其余收编在首次触及时经绑定的端口按 committedFor → prepare → publish 装入；现场提交先等待安装。
  assertMutationTable(inspectConversationAdoptionAssembly, records, [
    [[["packages/cli/src/serve/mesh-runtime-assembly.ts", "      await this.#reviewPendingAdoptions();\n", ""]],
      /committed transfers must restore before mesh admission opens/],
    [[["packages/cli/src/serve/mesh-runtime-assembly.ts",
      "await listPendingDeferredIntentConversations(this.options.authority.authorityLog)",
      "await listCommittedConversationIds(this.options.authority.authorityLog, this.options.authority.verifier)"]],
      /startup must review only pending adoptions before admission/],
    [[["packages/cli/src/serve/conversation-protocol/conversation-access.ts",
      "!scopeState.unavailableTransfers.has(conversationId)\n      ) continue;\n      prepared.publish();\n",
      "!scopeState.unavailableTransfers.has(conversationId)\n      ) continue;\n"]],
      /committed adoptions must install on first touch/],
    [[["packages/cli/src/serve/conversation-protocol/conversation-access.ts",
      "if (!this.#needsAdoption(conversationId)) return Promise.resolve();", "return Promise.resolve();"]],
      /committed adoptions must install on first touch/],
    [[["packages/cli/src/serve/mesh-runtime-assembly.ts",
      "this.#disposers.push(options.protocol.bindCommittedConversationTransfers({",
      "void (options.protocol.bindCommittedConversationTransfers({"]],
      /committed adoptions must install on first touch/],
    [[["packages/cli/src/serve/mesh-runtime-assembly.ts", "    await protocol.installCommittedConversationTransfer({",
      "    void protocol.installCommittedConversationTransfer({"]],
      /committed authority must install before deferred-intent review/],
  ], [
    [["packages/cli/src/serve/mesh-runtime-assembly.ts",
      "for (const conversationId of await listPendingDeferredIntentConversations(this.options.authority.authorityLog)) {\n      await lifecycle.review.reviewAfterAdoption(conversationId);",
      "for (const pending of await listPendingDeferredIntentConversations(this.options.authority.authorityLog)) {\n      await lifecycle.review.reviewAfterAdoption(pending);"]],
  ]);
  // 写法无关性回归（第 3 组返修）：按方法、绑定与真实调用判定首触装入与待决复核——局部改名、插入注释不误报；
  // 注释掉 publish、注释掉守卫或复核调用必须拒绝。
  const protocolRuntime = "packages/cli/src/serve/conversation-protocol/conversation-access.ts";
  const meshAssembly = "packages/cli/src/serve/mesh-runtime-assembly.ts";
  const firstTouchFailure = /committed adoptions must install on first touch/;
  assertMutationTable(inspectConversationAdoptionAssembly, records, [
    [[[protocolRuntime, withinSegment("  async #installAdoption(", "\n  }\n",
      (segment) => segment.replace("      prepared.publish();", "      // prepared.publish();"))]], firstTouchFailure],
    [[[protocolRuntime, "if (!this.#needsAdoption(conversationId)) return Promise.resolve();",
      "// if (!this.#needsAdoption(conversationId)) return Promise.resolve();"]], firstTouchFailure],
    [[[meshAssembly, withinSegment("  async #reviewPendingAdoptions(", "\n  }\n", (segment) => segment.replace(
      "      await lifecycle.review.reviewAfterAdoption(conversationId);",
      "      // await lifecycle.review.reviewAfterAdoption(conversationId);"))]],
      /startup must review only pending adoptions before admission/],
  ], [
    [[protocolRuntime, withinSegment("  async #installAdoption(", "\n  }\n",
      renameAll(["prepared", "installation"], ["port", "committedSource"]))]],
    [[protocolRuntime, withinSegment("  async #installAdoption(", "\n  }\n",
      (segment) => segment.replace("      let publication", "      // 逐个装入已提交的迁移\n      let publication"))]],
    [[meshAssembly, withinSegment("      // 收编会话按键就地装入：启动不遍历全部已提交收编", "      }));\n    }",
      renameAll(["target", "transferTarget"], ["log", "authorityLog"], ["conversationId", "id"]))]],
    [[meshAssembly, withinSegment("  async #reviewPendingAdoptions(", "\n  }\n",
      renameAll(["lifecycle", "adoption"], ["conversationId", "pending"]))]],
    [[meshAssembly, withinSegment("  async #installCommittedTransfer(", "\n  }\n",
      renameAll(["protocol", "owner"], ["lifecycle", "adoption"]))]],
  ]);
});

test("recovery backup stays bound to one current-anchor owner and finite paired receivers", async () => {
  const paths = [
    // 第 4 组新检查读取的源文件
    "packages/cli/src/serve/local-configuration-application.ts",
    // 灾备安装回执经共享的按键安装索引写入
    "packages/cli/src/serve/anchor-installation-index.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/backup-command.ts",
    "packages/cli/src/serve/backup-target-config.ts",
    "packages/cli/src/serve/backup-target-config-infrastructure.ts",
    "packages/cli/src/maintenance/doctor.ts",
    "packages/cli/src/index.ts",
    "packages/cli/src/runtime/server-status-presentation.ts",
    "packages/cli/src/terminal/application.ts",
    "packages/cli/src/text-session.ts",
    "packages/cli/src/runtime/rpc-management-facade.ts",
    "packages/core/src/backup-recovery/application.ts",
    "packages/cli/src/serve/mesh-bootstrap-store.ts",
    "packages/cli/src/serve/backup-runtime-owner.ts",
    "packages/cli/src/serve/mesh-runtime-bootstrap.ts",
    "packages/cli/src/serve/mesh-control-plane.ts",
    "packages/cli/src/serve/mesh-runtime-assembly.ts",
    "packages/cli/src/serve/mesh-pair-command.ts",
    "packages/cli/src/serve/disaster-recovery-candidate.ts",
    "packages/cli/src/serve/disaster-recovery-command.ts",
    "packages/cli/src/serve/disaster-recovery-installation.ts",
    "packages/cli/src/serve/disaster-recovery-target.ts",
    "packages/cli/src/serve/disaster-recovery-trust-evidence.ts",
    "packages/core/src/authority/artifact-retention.ts",
    "packages/core/src/authority/commit-log.ts",
    "packages/cli/src/serve/credential-exposure-authority.ts",
    "packages/cli/src/serve/credential-rotation-publication.ts",
    "packages/cli/src/runtime/startup-application.ts",
    "packages/cli/src/setup-delivery.ts",
    "packages/cli/src/serve/recovery-root-establishment-runtime.ts",
    "packages/cli/src/serve/recovery-root-activation.ts",
    "packages/cli/src/serve/paired-checkpoint-incoming-infrastructure.ts",
    "packages/cli/src/serve/paired-checkpoint-target.ts",
    "packages/cli/src/serve/paired-checkpoint-target-infrastructure.ts",
    "packages/cli/src/serve/published-checkpoint-target.ts",
    "packages/cli/src/serve/published-checkpoint-target-infrastructure.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/serve/device-removal-cleanup.ts",
    "packages/cli/src/serve/topology-command.ts",
    "packages/cli/src/serve/application-host.ts",
    "packages/cli/src/serve/role-topology.ts",
    "packages/mesh/src/checkpoint-service.ts",
    "packages/mesh/src/checkpoint-target.ts",
    "packages/mesh/src/checkpoint-owner.ts",
    "packages/mesh/src/paired-checkpoint-target.ts",
    "packages/server/src/context.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  assert.deepEqual(inspectRecoveryBackupAssembly(records), []);
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/backup-runtime-owner.ts",
      (text) => text.replace(
        "readonly publishedDirectoryTargets: ExistingPublishedCheckpointDirectorySessions;",
        "readonly publishedDirectoryTargets?: ExistingPublishedCheckpointDirectorySessions;",
      ),
    )).join("\n"),
    /published checkpoint filesystem target factory, bounded session or retention boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/published-checkpoint-target-infrastructure.ts",
      (text) => text.replace('"recovery-checkpoints"', '"recovery-checkpoints-v2"'),
    )).join("\n"),
    /published checkpoint filesystem target factory, bounded session or retention boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/backup-command.ts",
      (text) => `${text}\nimport { FileRecoveryCheckpointTarget } from "@zhixing-ai/mesh/checkpoint-target";`,
    )).join("\n"),
    /published checkpoint filesystem target factory, bounded session or retention boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/published-checkpoint-target-infrastructure.ts",
      (text) => `${text}\nconst forbidden = "PairedRecoveryCheckpointTarget";`,
    )).join("\n"),
    /published checkpoint filesystem target factory, bounded session or retention boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/mesh/src/checkpoint-service.ts",
      (text) => text.replace(
        "export interface RecoveryCheckpointTargetSession",
        "interface UnboundedRecoveryCheckpointTarget",
      ),
    )).join("\n"),
    /published checkpoint filesystem target factory, bounded session or retention boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/backup-runtime-owner.ts",
      (text) => text.replace(
        "readonly backupTargets: BackupTargetConfigurationRepository;",
        "readonly backupTargets?: BackupTargetConfigurationRepository;",
      ),
    )).join("\n"),
    /backup target configuration finite repository, physical factory or durability boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/backup-target-config-infrastructure.ts",
      (text) => text.replace('"recovery-backup-targets.json"', '"backup-targets-v2.json"'),
    )).join("\n"),
    /backup target configuration finite repository, physical factory or durability boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "const backupTargets = createBackupTargetConfigurationInfrastructure(zhixingHome);",
        "const backupTargets = undefined as never;",
      ),
    )).join("\n"),
    /backup target configuration finite repository, physical factory or durability boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/maintenance/doctor.ts",
      (text) => text.replace(
        "readonly backupTargets: BackupTargetConfigurationRepository;",
        "readonly backupTargets?: BackupTargetConfigurationRepository;",
      ),
    )).join("\n"),
    /backup target configuration finite repository, physical factory or durability boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/backup-target-config-infrastructure.ts",
      (text) => text.replace("await handle.sync();", "void handle;"),
    )).join("\n"),
    /backup target configuration finite repository, physical factory or durability boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly([
      ...records,
      {
        relative: "packages/cli/src/serve/backup-target-config-duplicate.ts",
        text: "class FileBackupTargetConfiguration {}",
      },
    ]).join("\n"),
    /backup target configuration finite repository, physical factory or durability boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/core/src/backup-recovery/application.ts",
      (text) => text.replace(
        "class BackupRecoveryAdministrationApplicationService",
        "class BackupRecoveryAdministrationCoordinator",
      ),
    )).join("\n"),
    /one Backup & Recovery application owner/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/core/src/backup-recovery/application.ts",
      (text) => text.replaceAll(
        '"restore-backup-connection"',
        '"start-authenticated-mesh"',
      ),
    )).join("\n"),
    /public unavailable actions must stay exact and topology-neutral/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/server/src/context.ts",
      (text) => text.replace(
        "recoveryBackupStatus?: () => Promise<BackupRecoveryPublicStatus>;",
        "recoveryBackupStatus?: () => Promise<{ readonly state: string; readonly nextAction?: string }>;",
      ),
    )).join("\n"),
    /public unavailable actions must stay exact and topology-neutral/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/runtime/server-status-presentation.ts",
      (text) => text.replace(
        "case 'restore-backup-connection':",
        "case 'check-backup-target':",
      ),
    )).join("\n"),
    /public unavailable actions must stay exact and topology-neutral/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/core/src/backup-recovery/application.ts",
      (text) => text.replaceAll(
        "`backup-setup:${binding.targetId}:${root.checkpointRevision}`",
        "`backup-setup:${binding.targetId}:latest`",
      ),
    )).join("\n"),
    /one Backup & Recovery application owner/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/backup-command.ts",
      (text) => text.replace(
        "createBackupRecoveryAdministration(context, options).verify()",
        "createService(context, context.trust, metadataOnlyTarget(\"latest\")).verify()",
      ),
    )).join("\n"),
    /one Backup & Recovery application owner/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "projectBackupRecoveryPublicStatus(authorityCheckpointOwner",
        "projectRecoveryBackupStatus(authorityCheckpointOwner",
      ),
    )).join("\n"),
    /one Backup & Recovery application owner/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/core/src/backup-recovery/application.ts",
      (text) => `${text}\ntype TestOnlyBackupSelector = { readonly pairedDeviceId?: string };`,
    )).join("\n"),
    /one Backup & Recovery application owner|candidate discovery and admission/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-command.ts",
      (text) => `${text}\nexport type DisasterRecoveryInventoryPort = unknown;`,
    )).join("\n"),
    /candidate discovery and admission must have one domain application owner/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/backup-runtime-owner.ts",
      (text) => text.replace("fullBackupReady: status.fullBackupReady", "fullBackupReady: false"),
    )).join("\n"),
    /durable recovery readiness projector or unavailable consumer drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/backup-command.ts",
      (text) => text.replace("prepared.checkpoint.envelope.recipientKeyId", '"temporary-recipient"'),
    )).join("\n"),
    /freeze package identity before target connection/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/paired-checkpoint-incoming-infrastructure.ts",
      (text) => text.replace("rootEstablishment: true", "rootEstablishment: false"),
    )).join("\n"),
    /signed activation replay must remain durably bound/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/application-host.ts",
      (text) => text.replace("await this.#dependencies.runRecoveryRoot({", "await this.#runRoleComponents({"),
    )).join("\n"),
    /finite pre-business topology/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/backup-command.ts",
      (text) => `${text}\nconst forbidden = "PairedRecoveryCheckpointTarget";`,
    )).join("\n"),
    /paired checkpoint target finite Infrastructure or lifecycle boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace('kind: "runtime-unavailable"', 'kind: "available"'),
    )).join("\n"),
    /paired checkpoint target finite Infrastructure or lifecycle boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/backup-runtime-owner.ts",
      (text) => text.replace(
        "readonly pairedTargets: BorrowedPairedCheckpointTargetSessions;",
        "readonly pairedTargets?: BorrowedPairedCheckpointTargetSessions;",
      ),
    )).join("\n"),
    /paired checkpoint target finite Infrastructure or lifecycle boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/paired-checkpoint-target-infrastructure.ts",
      (text) => text.replace(
        "close: once(input.closeControlPlane)",
        "close: input.closeControlPlane",
      ),
    )).join("\n"),
    /paired checkpoint target finite Infrastructure or lifecycle boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace("authorityCheckpointOwner?.start()", "void 0"),
    )).join("\n"),
    /one create\/start\/stop lifecycle/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/backup-runtime-owner.ts",
      (text) => text.replace("currentAnchor: true", "currentAnchor: false"),
    )).join("\n"),
    /missing owner boundary currentAnchor: true/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replaceAll('member.state === "active"', 'member.state === "revoked"'),
    )).join("\n"),
    /active paired backup receiver boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/paired-checkpoint-incoming-infrastructure.ts",
      (text) => text.replace(
        '"recovery-checkpoint-incoming"',
        '"recovery-checkpoint-incoming-v2"',
      ),
    )).join("\n"),
    /incoming physical factory, required Host ports or cleanup exact-set drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "createPersistentPairedCheckpointCommandReceiverInfrastructure({",
        "undefined /* missing paired checkpoint receiver */",
      ),
    )).join("\n"),
    /incoming physical factory, required Host ports or cleanup exact-set drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/mesh/src/paired-checkpoint-target.ts",
      (text) => text.replaceAll(
        "receiver: PairedCheckpointCommandReceiver,",
        "receiver: PairedCheckpointReceiver,",
      ),
    )).join("\n"),
    /incoming physical factory, required Host ports or cleanup exact-set drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/device-removal-cleanup.ts",
      (text) => text.replace(
        '"recovery-checkpoint-incoming"',
        '"recovery-checkpoints"',
      ),
    )).join("\n"),
    /incoming physical factory, required Host ports or cleanup exact-set drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/mesh-pair-command.ts",
      (text) => text.replace(
        "return createPairingSocketPublishedCheckpointTarget({",
        "return createUnboundedPairingTarget({",
      ),
    )).join("\n"),
    /onboarding checkpoint must precede business enrollment/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/mesh/src/checkpoint-owner.ts",
      (text) => text.replace('Object.freeze(["daily", "forced"])', 'Object.freeze(["daily", "daily"])'),
    )).join("\n"),
    /recovery owner descriptor exact-set or production binding drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/mesh/src/checkpoint-owner.ts",
      (text) => text.replace("RECOVERY_CHECKPOINT_OWNER_DESCRIPTOR.phases", "[].phases"),
    )).join("\n"),
    /recovery owner descriptor exact-set or production binding drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/mesh/src/paired-checkpoint-target.ts",
      (text) => text.replace('owner: "paired-target"', 'owner: "current-anchor"'),
    )).join("\n"),
    /paired receiver descriptor exact-set or production binding drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/mesh/src/paired-checkpoint-target.ts",
      (text) => text.replace(
        /    "checkpoint\.activate-root",\r?\n  \]\),/u,
        '    "checkpoint.activate-root",\n    "checkpoint.extra",\n  ]),',
      ),
    )).join("\n"),
    /paired receiver descriptor exact-set or production binding drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/paired-checkpoint-incoming-infrastructure.ts",
      (text) => text.replace("commitRootActivation:", "missingRootActivationCommit:"),
    )).join("\n"),
    /signed activation replay must remain durably bound/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/backup-command.ts",
      (text) => text.replace(
        "return context.store.loadRecoveryRootActivationReplay({",
        "await context.store.loadTrustEvents();\n  return undefined; // latest-head fallback",
      ),
    )).join("\n"),
    /originating commit and same-LSN historical trust tuple/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/mesh-bootstrap-store.ts",
      (text) => replaceOnce(
        text,
        "verifyHistoricalHomeTrustRecord(record, historical)",
        "verifyHistoricalHomeTrustRecord(record, current)",
      ),
    )).join("\n"),
    /originating commit and same-LSN historical trust tuple/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/mesh-bootstrap-store.ts",
      (text) => text.replace(
        "const event = plan.rootEvent;",
        "const event = (await this.loadTrustEvents()).at(-1)!;",
      ),
    )).join("\n"),
    /originating commit and same-LSN historical trust tuple/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-target.ts",
      (text) => text.replace('owner: "eligible-recovery-target"', 'owner: "unknown"'),
    )).join("\n"),
    /disaster recovery target owner, inventory, phase or public journey exact-set drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/core/src/backup-recovery/application.ts",
      (text) => text.replace(
        "const transferId = this.mechanism.deriveTransferId(transferInput)",
        'const transferId = "xfer-latest"',
      ),
    )).join("\n"),
    /candidate discovery and admission must have one domain application owner/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-command.ts",
      (text) => `${text}\nclass BackupRecoveryDisasterAdmissionApplicationService {}`,
    )).join("\n"),
    /candidate discovery and admission must have one domain application owner/,
  );
  assert.match(
    inspectRecoveryBackupAssembly([
      ...records,
      {
        relative: "packages/cli/src/serve/disaster-recovery-inventory.ts",
        text: "export function selectDisasterRecoveryCandidate() {}",
      },
    ]).join("\n"),
    /candidate discovery and admission must have one domain application owner/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-command.ts",
      (text) => text.replace(
        "return await application.admit(selection)",
        "return await selectDisasterRecoveryCandidate(selection)",
      ),
    )).join("\n"),
    /candidate discovery and admission must have one domain application owner/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/core/src/backup-recovery/application.ts",
      (text) => text.replace(
        "if (currentDeviceId === issuerDeviceId)",
        "if (false)",
      ),
    )).join("\n"),
    /install, continuation and finish must have one domain application owner/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/core/src/backup-recovery/application.ts",
      (text) => text.replace(
        "const disposition = await session.readTombstoneDisposition(transferId)",
        'const disposition = "eligible" as const',
      ),
    )).join("\n"),
    /install, continuation and finish must have one domain application owner/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/core/src/backup-recovery/application.ts",
      (text) => text.replace(
        "await fresh.abort(Object.freeze({",
        "await Promise.resolve(Object.freeze({",
      ),
    )).join("\n"),
    /install, continuation and finish must have one domain application owner/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/core/src/backup-recovery/application.ts",
      (text) => text.replace(
        "if (!input.userConfirmedOldDeviceIsolated)",
        "if (false)",
      ),
    )).join("\n"),
    /install, continuation and finish must have one domain application owner/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-command.ts",
      (text) => `${text}\nclass BackupRecoveryDisasterLifecycleApplicationService {}`,
    )).join("\n"),
    /install, continuation and finish must have one domain application owner/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "registerDisasterRecoveryTrustEvidenceService(",
        "registerUntrustedRecoveryEvidenceService(",
      ),
    )).join("\n"),
    /no-rollback evidence producer, authenticated cut or candidate binding drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-command.ts",
      (text) => text.replace(
        "const ready = createProductionAnchorReadySnapshot({",
        "const ready = createSyntheticAnchorReadySnapshot({",
      ),
    )).join("\n"),
    /shared production snapshot and exact candidate identity/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-target.ts",
      (text) => text.replace(
        'candidate.terminal(input.abort.transferId, "aborted", abort)',
        "Promise.resolve({ abort })",
      ),
    )).join("\n"),
    /pre-commit signal or authenticated candidate terminal order drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-command.ts",
      (text) => text.replace(
        "openInventoryTargets(context, targetSelection, signal)",
        "openInventoryTargets(context, targetSelection)",
      ),
    )).join("\n"),
    /pre-commit signal or authenticated candidate terminal order drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-target.ts",
      (text) => text.replace("if (claimed.verified) {", "if (false) {"),
    )).join("\n"),
    /verified replay, install decision or target-wide terminal order drifted/,
  );
  for (const newline of ["\n", "\r\n"]) {
    const newlineRecords = records.map((record) => ({
      ...record,
      text: record.text.replace(/\r?\n/gu, newline),
    }));
    const mutateNewlineRecords = (transform) => newlineRecords.map((record) =>
      record.relative === "packages/cli/src/serve/disaster-recovery-target.ts"
        ? { ...record, text: transform(record.text) }
        : record
    );
    assert.match(
      inspectRecoveryBackupAssembly(mutateNewlineRecords((text) => replaceExactlyOnce(
        text,
        /^([ \t]*)const activeKey = await loadActiveAnchorIssuerKey\(\r?\n([ \t]*)this\.options\.secretStore,/mu,
        (_match, indent, argumentIndent) =>
          `${indent}await candidate.terminal(transferId, "committed");${newline}` +
          `${indent}const activeKey = await loadActiveAnchorIssuerKey(${newline}` +
          `${argumentIndent}this.options.secretStore,`,
        "candidate-terminal-before-active-key",
      ))).join("\n"),
      /verified replay, install decision or target-wide terminal order drifted/,
    );
    assert.match(
      inspectRecoveryBackupAssembly(mutateNewlineRecords((text) => replaceExactlyOnce(
        text,
        /^([ \t]*)const activeKey = await loadActiveAnchorIssuerKey\(\r?\n([ \t]*)input\.secretStore,/mu,
        (_match, indent, argumentIndent) =>
          `${indent}await candidate.terminal(installation.transferId, "committed");${newline}` +
          `${indent}const activeKey = await loadActiveAnchorIssuerKey(${newline}` +
          `${argumentIndent}input.secretStore,`,
        "installation-terminal-before-active-key",
      ))).join("\n"),
      /verified replay, install decision or target-wide terminal order drifted/,
    );
  }
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-candidate.ts",
      (text) => text.replaceAll(
        "disaster-recovery-candidate-install-decided",
        "disaster-recovery-candidate-prepared",
      ),
    )).join("\n"),
    /verified replay, install decision or target-wide terminal order drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-candidate.ts",
      (text) => text.replaceAll("verifiedRef", "verifiedJson"),
    )).join("\n"),
    /verified replay, install decision or target-wide terminal order drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/core/src/authority/artifact-retention.ts",
      (text) => text.replaceAll(
        "DisasterRecoveryInstallDecision",
        "UnregisteredDisasterDecision",
      ),
    )).join("\n"),
    /verified replay, install decision or target-wide terminal order drifted/,
  );
  for (const version of [3, 4, 6]) {
    const changed = mutate("packages/core/src/authority/commit-log.ts", (text) => replaceExactlyOnce(
      text,
      /(projectionId:\s*RETAINED_REFERENCE_PROJECTION_ID,\s*reducerVersion:\s*)5,/u,
      (match, prefix) => "/* " + match + " */ " + prefix + version + ",",
      "retained-reference-reducer-version",
    ));
    assert.deepEqual(inspectRecoveryBackupAssembly(changed), [
      "authority retained-reference projection reducer version drifted",
    ]);
  }
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-target.ts",
      (text) => text.replace(
        "const transferKey = await loadAnchorIssuerKey(",
        "const transferKey = await Promise.resolve(null) || loadAnchorIssuerKey(",
      ),
    )).join("\n"),
    /pre-commit signal or authenticated candidate terminal order drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-target.ts",
      (text) => text.replace(
        /      await this\.#deleteFreshIssuerKeyIfAborted\(\{\r?\n        candidate,\r?\n        prepare: input\.prepare,\r?\n        issuerKey,\r?\n      \}\);/u,
        "      void candidate; // omitted creator terminal check",
      ),
    )).join("\n"),
    /pre-commit signal or authenticated candidate terminal order drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-target.ts",
      (text) => text.replace(
        "const decided = await candidate.decideInstall(input.transferId, {",
        'await candidate.terminal(input.transferId, "committed");\n' +
          "    const decided = await candidate.decideInstall(input.transferId, {",
      ),
    )).join("\n"),
    /verified replay, install decision or target-wide terminal order drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/core/src/backup-recovery/application.ts",
      (text) => text.replace('commands: Object.freeze(["rotate"', 'commands: Object.freeze(["bypass"'),
    )).join("\n"),
    /recovery root lifecycle application owner, confirmation priority, command exact-set or production binding drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/backup-command.ts",
      (text) => `${text}\nclass RecoveryRootLifecycleService {}`,
    )).join("\n"),
    /recovery root lifecycle application owner, confirmation priority, command exact-set or production binding drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/core/src/backup-recovery/application.ts",
      (text) => text.replace(
        /    if \(!input\.userConfirmed\) \{\r?\n      throw new BackupRecoveryRootLifecycleError\("reset-confirmation-required"\);\r?\n    \}\r?\n    const approval = freezeResetApproval\(input\.decodeApproval\(\)\);/u,
        '    const approval = freezeResetApproval(input.decodeApproval());\n' +
          '    if (!input.userConfirmed) {\n' +
          '      throw new BackupRecoveryRootLifecycleError("reset-confirmation-required");\n' +
          "    }",
      ),
    )).join("\n"),
    /recovery root lifecycle application owner, confirmation priority, command exact-set or production binding drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/mesh-pair-command.ts",
      (text) => text.replace('reenrollment: "reenroll"', 'reenrollment: "enroll"'),
    )).join("\n"),
    /pairing enroll and pending-reenroll exact-set drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/credential-exposure-authority.ts",
      (text) => text.replace('"webhook", ', ""),
    )).join("\n"),
    /credential exposure projection, guard or production read route exact-set drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "await publishRequiredCredentialRotations({",
        "await skipRequiredCredentialRotations({",
      ),
    )).join("\n"),
    /credential rotation read-back, service verification or production caller exact-set drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/backup-command.ts",
      (text) => text.replace(
        "await loadDeviceKey(secretStore, deviceId)",
        "await loadOrCreateDeviceKey(secretStore)",
      ),
    )).join("\n"),
    /reset approval minimum-privilege distinct co-signer boundary drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-installation.ts",
      (text) => replaceOnce(text, "recordAnchorInstallationCompletion(input.log, {", "Promise.resolve({"),
    )).join("\n"),
    /disaster installation completion, consumer recovery or public-open order drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-bootstrap.ts",
      (text) => text.replace(
        "disasterRecoveryPostInstall ?? plannedAnchorPostInstall",
        "plannedAnchorPostInstall",
      ),
    )).join("\n"),
    /disaster installation completion, consumer recovery or public-open order drifted/,
  );
  assert.match(
    inspectRecoveryBackupAssembly(mutate(
      "packages/cli/src/serve/disaster-recovery-command.ts",
      (text) => text.replace(
        "const context = await openRecoveryContext(options, false)",
        "const context = await openRecoveryContext(options)",
      ),
    )).join("\n"),
    /disaster installation completion, consumer recovery or public-open order drifted/,
  );
  for (const [relative, pattern] of [
    ["packages/cli/src/terminal/application.ts", /serverStatusSummary\(name, this\.#localView\.primaryModel, this\.#localView\.networkProxy, status\)/u],
    ["packages/cli/src/text-session.ts", /serverStatusLines\(activeController\.current\.name, local\.primaryModel, local\.networkProxy, await management\.serverInfo\(\)\.catch\(\(\) => null\)\)/u],
    ["packages/cli/src/runtime/server-status-presentation.ts", /formatRecoveryBackupState\(info\.recoveryBackup\)/u],
  ]) assert.match(inspectRecoveryBackupAssembly(mutate(relative, text => replaceExactlyOnce(
    text, pattern, "'generic status'", `${relative}: backup recovery projection`,
  ))).join("\n"), /public unavailable actions must stay exact and topology-neutral/);
  // 就绪候选按键读取后仍须代际全等；回执经共享安装索引并保留冲突检测；Mesh 准备三处共用同一暂存；
  // 根建立先回收再准备；状态逐行由摘要派生且含恢复备份；历史元组按版本核验。
  const reprepare = "      await this.#releaseCurrentMesh();\n      const reprepared = await this.#prepareMesh(\n";
  assertMutationTable(inspectRecoveryBackupAssembly, records, [
    [[["packages/mesh/src/checkpoint-service.ts", "canonicalize(created.generation) === canonicalize(generation)", "created.generation !== null"]],
      /durable recovery readiness projector or unavailable consumer drifted/],
    [[["packages/cli/src/serve/disaster-recovery-installation.ts", "recordAnchorInstallationCompletion(input.log, {",
      "appendPostInstallReceipt(input.log, {"]],
      /disaster installation completion, consumer recovery or public-open order drifted/],
    [[["packages/cli/src/serve/anchor-installation-index.ts", "throw new Error(input.conflictMessage);", "void input.conflictMessage;"]],
      /disaster installation completion, consumer recovery or public-open order drifted/],
    [[["packages/cli/src/serve/application-host.ts", reprepare,
      "      await this.#releaseCurrentMesh();\n      await this.#prepareMesh(deviceCapacity, plannedAnchorTransferStaging, disasterRecoveryStaging);\n      const reprepared = await this.#prepareMesh(\n"]],
      /root-establishment transport must stay stable/],
    [[["packages/cli/src/serve/application-host.ts", reprepare, "      const reprepared = await this.#prepareMesh(\n"]],
      /trusted-home root establishment must remain a finite pre-business topology/],
    [[["packages/cli/src/runtime/server-status-presentation.ts", "formatRecoveryBackupState(info.recoveryBackup)",
      "String(info.recoveryBackup.state)"]],
      /public unavailable actions must stay exact and topology-neutral/],
    [[["packages/cli/src/runtime/server-status-presentation.ts",
      "return serverStatusSummary(name, model, proxy, info).flatMap(summaryLines);", "return [name];"]],
      /public unavailable actions must stay exact and topology-neutral/],
    [[["packages/cli/src/serve/mesh-bootstrap-store.ts", "verifyHistoricalHomeTrustRecord(record, historical);",
      "verifyHomeTrustRecord(record, historical);"]],
      /same-LSN historical trust tuple/],
  ]);
  // 写法无关性回归（第 3 组返修）：状态派生、当前代际比较、历史元组、回执与冲突抛错、暂存身份按绑定与真实调用判定。
  const statusPresentation = "packages/cli/src/runtime/server-status-presentation.ts";
  const checkpointService = "packages/mesh/src/checkpoint-service.ts";
  const bootstrapStore = "packages/cli/src/serve/mesh-bootstrap-store.ts";
  const disasterInstallation = "packages/cli/src/serve/disaster-recovery-installation.ts";
  const installationIndex = "packages/cli/src/serve/anchor-installation-index.ts";
  const applicationHost = "packages/cli/src/serve/application-host.ts";
  assertMutationTable(inspectRecoveryBackupAssembly, records, [
    [[[statusPresentation, "  return serverStatusSummary(name, model, proxy, info).flatMap(summaryLines);",
      "  // return serverStatusSummary(name, model, proxy, info).flatMap(summaryLines);\n  return [];"]],
      /public unavailable actions must stay exact and topology-neutral/],
    [[[checkpointService, "canonicalize(created.generation) === canonicalize(generation)",
      "true /* canonicalize(created.generation) === canonicalize(generation) */"]],
      /durable recovery readiness projector or unavailable consumer drifted/],
    [[[bootstrapStore, "    verifyHistoricalHomeTrustRecord(record, historical);",
      "    // verifyHistoricalHomeTrustRecord(record, historical);"]], /same-LSN historical trust tuple/],
    [[[installationIndex, "throw new Error(input.conflictMessage);", "/* throw new Error(input.conflictMessage); */"]],
      /disaster installation completion, consumer recovery or public-open order drifted/],
    [[[applicationHost, "      await this.#releaseCurrentMesh();\n      const reprepared = await this.#prepareMesh(\n",
      "      await this.#releaseCurrentMesh();\n      const disasterRecoveryStaging = otherDisasterStaging;\n      const reprepared = await this.#prepareMesh(\n"]],
      /root-establishment transport must stay stable/],
  ], [
    [[statusPresentation, withinSegment("export function serverStatusLines(", "\n}\n",
      renameAll(["name", "label"], ["model", "primary"], ["proxy", "networkProxy"], ["info", "serverInfo"]))]],
    [[checkpointService, withinSegment("export async function projectDurableRecoveryBackupStatus(", "\n}\n",
      renameAll(["generation", "currentGeneration"]))]],
    [[bootstrapStore, withinSegment("  async loadRecoveryRootActivationReplay(input:", "\n  async ",
      renameAll(["historical", "historicalTrust"], ["historicalFold", "boundedFold"]))]],
    [[disasterInstallation, withinSegment("export async function recordDisasterRecoveryPostInstallReceipt(", "\n}\n",
      renameAll(["input", "request"]))]],
    [[installationIndex, withinSegment("export async function recordAnchorInstallationCompletion<", "\n}\n",
      renameAll(["existing", "prior"], ["input", "request"]))]],
    [[applicationHost, "      const reprepared = await this.#prepareMesh(\n        deviceCapacity,\n",
      "      const reprepared = await this.#prepareMesh(\n        // 同一组暂存\n        deviceCapacity,\n"]],
  ]);
  // 第 4 组：每次读配置都在实际读取链里挂凭据守卫（新鲜信任、拒绝即 false、finally 停止维护），内部密钥不可暴露，启动发布当前绑定。
  const configurationRead = "packages/cli/src/serve/local-configuration-application.ts";
  const exposureRoutes = "packages/cli/src/serve/credential-exposure-authority.ts";
  const exposureFailure = /credential exposure projection, guard or production read route exact-set drifted/;
  assertMutationTable(inspectRecoveryBackupAssembly, records, [
    [[[configurationRead, "...(exposure ? { authorizeCredentialRead:", "...(false ? { authorizeCredentialRead:"]], exposureFailure],
    [[[configurationRead, "catch { return false; }", "catch { return true; }"]], exposureFailure],
    [[[configurationRead, "} finally { await owner.stopStorageMaintenance(); }",
      "} finally { /* await owner.stopStorageMaintenance(); */ }"]], exposureFailure],
    [[[exposureRoutes, '"device-key", "authority-integrity", "terminal-route"', '"device-key", "authority-integrity"']], exposureFailure],
    [[[exposureRoutes, '"device-key", "authority-integrity", "terminal-route"', '"authority-integrity", "terminal-route"']], exposureFailure],
    [[["packages/cli/src/setup-delivery.ts", "}).ensureActiveBindings({", "}).projection({"]], exposureFailure],
    // 片段都在、只切断关系：守卫选项另存未用、先放行后核验、核验别的对象、日志或信任或收尾不属于本次打开的视图
    [[[configurationRead, "        return await loadConfigurationSnapshot({\n", "        const unusedGuardedOptions = {\n"],
      [configurationRead, "          } } : {}),\n        });\n      } finally", "          } } : {}),\n        };\n" +
        "        return await loadConfigurationSnapshot({ configPath: options.configPath, store: options.store, records: options.records, " +
        "processIdentityResolver: options.processIdentityResolver, legacyHomeDir: options.homeDir });\n      } finally"]], exposureFailure],
    [[[configurationRead, "try { await exposure.assertConfigurationRoute(kind, id); return true; }",
      "try { return true; await exposure.assertConfigurationRoute(kind, id); }"]], exposureFailure],
    [[[configurationRead, "await exposure.assertConfigurationRoute(kind, id)", "await otherExposure.assertConfigurationRoute(kind, id)"]], exposureFailure],
    [[[configurationRead, "log: owner.authorityLog()", "log: otherOwner.authorityLog()"]], exposureFailure],
    [[[configurationRead, "const guarded = deviceId && trust?.members.some(", "const guarded = deviceId && staleTrust?.members.some("]], exposureFailure],
    [[[configurationRead, "} finally { await owner.stopStorageMaintenance(); }", "} finally { await otherOwner.stopStorageMaintenance(); }"]],
      exposureFailure],
  ], [
    [[configurationRead, withinSegment("    async read(", "\n    },\n",
      renameAll(["owner", "bootstrapOwner"], ["exposure", "routeGuard"], ["guarded", "eligible"]))]],
    [[configurationRead, "        return await loadConfigurationSnapshot({\n", "        const loadOptions = {\n"],
      [configurationRead, "          } } : {}),\n        });\n      } finally",
        "          } } : {}),\n        };\n        return await loadConfigurationSnapshot(loadOptions);\n      } finally"]],
    [[configurationRead, "try { await exposure.assertConfigurationRoute(kind, id); return true; }",
      "try { await exposure.assertConfigurationRoute(kind, id); /* 已核验 */ return true; }"]],
  ]);
});

test("planned duty migration stays bound to two production roots and a finite owner/receiver exact-set", async () => {
  const paths = [
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/serve/mesh-runtime-assembly.ts",
    "packages/cli/src/serve/planned-duty-migration-lifecycle-contribution.ts",
    "packages/cli/src/serve/planned-anchor-transfer.ts",
    "packages/cli/src/serve/planned-anchor-transfer-mesh.ts",
    "packages/cli/src/serve/first-party-conversation-mesh.ts",
    "packages/cli/src/serve/connection-lifetime-obligation.ts",
    "packages/cli/src/serve/local-conversation-rpc.ts",
    "packages/cli/src/serve/mesh-runtime-bootstrap.ts",
    "packages/cli/src/serve/application-host.ts",
    "packages/cli/src/serve/planned-anchor-transfer-staging-infrastructure.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/channels.ts",
    ...CONVERSATION_PROTOCOL_CLUSTER_PATHS,
    "packages/cli/src/serve/surface-asset-authority.ts",
    "packages/cli/src/setup-delivery.ts",
    "packages/core/src/delivery/authority-pipeline.ts",
    "packages/core/src/authority/surface-assets.ts",
    "packages/cli/src/runtime/rpc-management-facade.ts",
    "packages/cli/src/runtime/duty-migration-command.ts",
    "packages/server/src/rpc/methods/server.ts",
    "packages/server/src/rpc/methods/index.ts",
    "packages/server/src/channels/inbound-router.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  assert.deepEqual(inspectPlannedAnchorTransferAssembly(records), []);
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => `${text}\nfunction bindPlannedAnchorLifecycle() {}`,
    )).join("\n"),
    /pre-bootstrap\/post-install completion closure drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "#plannedDutyMigrationLifecycle!: PlannedDutyMigrationLifecycleContribution",
        "#plannedDutyMigrationLifecycle?: PlannedDutyMigrationLifecycleContribution",
      ),
    )).join("\n"),
    /pre-bootstrap\/post-install completion closure drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace("plannedDutyMigrationLifecycle,", ""),
    )).join("\n"),
    /pre-bootstrap\/post-install completion closure drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "inbound.refuseNewMessages()",
        "ctx.inboundRouter?.refuseNewMessages()",
      ),
    )).join("\n"),
    /source quiesce or installed consumer read-back order drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "await this.#completePlannedAnchorPostInstall();",
        "await this.#startControl();\n      await this.#completePlannedAnchorPostInstall();",
      ),
    )).join("\n"),
    /pre-bootstrap\/post-install completion closure drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "EXECUTOR_ONLY_PLANNED_DUTY_MIGRATION_LIFECYCLE,",
        "undefined as never,",
      ),
    )).join("\n"),
    /pre-bootstrap\/post-install completion closure drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/planned-anchor-transfer-mesh.ts",
      (text) => text.replace('"anchor-only"', '"executor-only"'),
    )).join("\n"),
    /phase exact-set drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/planned-anchor-transfer.ts",
      (text) => `import path from "node:path";\n${text}`,
    )).join("\n"),
    /staging physical ownership or finite boundary drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/planned-anchor-transfer-staging-infrastructure.ts",
      (text) => text.replace('"anchor-transfer-staging"', '"disaster-recovery-staging"'),
    )).join("\n"),
    /staging physical ownership or finite boundary drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/application-host.ts",
      (text) => text.replace(
        "plannedAnchorTransferStaging,\n      disasterRecoveryStaging,",
        "this.#dependencies.createPlannedAnchorTransferStaging({ zhixingHome: this.#input.zhixingHome }),\n      disasterRecoveryStaging,",
      ),
    )).join("\n"),
    /Host\/bootstrap required instance flow drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/planned-anchor-transfer.ts",
      (text) => text.replace(
        "await context.cleanupTransfer();",
        "await context.cleanupTransferAndJournal();",
      ),
    )).join("\n"),
    /cleanup or lifecycle exact-set drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace("plannedAnchorIssuerKey: bootstrap.anchorIssuerKey", "missingIssuerKey: bootstrap.anchorIssuerKey"),
    )).join("\n"),
    /two production roots exact-set drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => `${text}\nvoid new PlannedAnchorTransferOwner({});`,
    )).join("\n"),
    /owner\/receiver topology exact-set drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "mesh?.currentAnchorDeviceId()",
        "bootstrap.trust.issuer.deviceId",
      ),
    )).join("\n"),
    /current-owner resolver exact-set drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "this.#plannedCommittedTargetDeviceId ??",
        "undefined ??",
      ),
    )).join("\n"),
    /current-owner resolver exact-set drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "conversationRpc: new CurrentAnchorFirstPartyRpcRouter({",
        "conversationRpc: undefined,",
      ),
    )).join("\n"),
    /first-party current-owner relay drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/first-party-conversation-mesh.ts",
      (text) => text.replace(
        "stopSignal: active.abort.signal,",
        "connectionClosed: Promise.resolve(),\n        stopSignal: active.abort.signal,",
      ),
    )).join("\n"),
    /first-party current-owner relay drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/connection-lifetime-obligation.ts",
      (text) => text.replace(
        "readonly connectionClosed?: Promise<unknown>;",
        "readonly connectionClosed: Promise<unknown>;",
      ),
    )).join("\n"),
    /first-party current-owner relay drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/first-party-conversation-mesh.ts",
      (text) => text.replace(
        "captureCurrentAnchorRelayMethods(),",
        '["dutyMigration.targets"],',
      ),
    )).join("\n"),
    /first-party current-owner relay drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/first-party-conversation-mesh.ts",
      (text) => text.replace(
        "fulfillConnectionLifetimeObligation({",
        "Promise.resolve({",
      ),
    )).join("\n"),
    /first-party current-owner relay drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/planned-anchor-transfer.ts",
      (text) => text.replace(
        "const candidate = await this.#candidates.claimCandidate(identity);",
        "const context = this.#context(identity.transferId);\n    const candidate = await this.#candidates.claimCandidate(identity);",
      ).replace(
        "    const context = this.#context(identity.transferId);\n    const existing = await context.journal.state(identity.transferId);",
        "    const existing = await context.journal.state(identity.transferId);",
      ),
    )).join("\n"),
    /candidate durable single-flight or claim-before-effect drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/planned-anchor-transfer.ts",
      (text) => text.replace(
        "const state = await this.#journal.prepareCandidate(preparedRecord(command));",
        "const state = await this.#journal.append(preparedRecord(command));",
      ),
    )).join("\n"),
    /terminal\/prepared durable ordering drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/planned-anchor-transfer.ts",
      (text) => text.replace(
        "readonly prepared?: PlannedAnchorPreparedRecord;",
        "readonly prepared?: true;",
      ),
    )).join("\n"),
    /signed abort or candidate terminal recovery drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/planned-anchor-transfer.ts",
      (text) => text.replace(
        "const decision = await this.#candidates.decideRemoteAbort(",
        "const decision = await this.#candidates.terminal(",
      ),
    )).join("\n"),
    /signed abort or candidate terminal recovery drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/planned-anchor-transfer.ts",
      (text) => replaceOnce(
        text,
        "for (const candidate of (await this.#candidates.unfinishedStates()).values())",
        "for (const candidate of [])",
      ),
    )).join("\n"),
    /signed abort or candidate terminal recovery drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/planned-anchor-transfer.ts",
      (text) => text.replace(
        "const phase = await context.journal.state(release.identity.transferId);",
        "const phase = undefined;",
      ),
    )).join("\n"),
    /terminal\/prepared durable ordering drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-bootstrap.ts",
      (text) => text.replace(
        "await completePlannedAnchorInstallationBeforeBootstrap({",
        "await Promise.resolve(undefined as never)({",
      ),
    )).join("\n"),
    /pre-bootstrap\/post-install completion closure drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/setup-delivery.ts",
      (text) => text.replace('  "delivery-authority",\n', ""),
    )).join("\n"),
    /installed authority generation rebind exact-set drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-bootstrap.ts",
      (text) => text.replace(
        "installedAuthorityGeneration: anchorPostInstall.installedGeneration",
        "installedAuthorityGeneration: undefined",
      ),
    )).join("\n"),
    /installed authority generation rebind exact-set drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "const receipt = await authority.rebindInstalledAuthority(generation);",
        "const receipt = { generation };",
      ),
    )).join("\n"),
    /installed authority generation rebind exact-set drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "await plannedDelivery.stack.quiesceForAuthorityTransfer();",
        "await plannedDelivery.stack.recoverInstalledAuthority();",
      ),
    )).join("\n"),
    /source quiesce or installed consumer read-back order drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace("return obligations;", "return [];"),
    )).join("\n"),
    /source quiesce or installed consumer read-back order drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "const readBack = await readBackPlannedAnchorPostInstallObligations({",
        "const readBack = await Promise.resolve([{",
      ),
    )).join("\n"),
    /source quiesce or installed consumer read-back order drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "isCurrentOwner: channelOwnership(input.meshBootstrap, input.meshRuntimePreparation),",
        "isCurrentOwner: () => true,",
      ),
    )).join("\n"),
    /channel current-owner connection or final guard drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "const isCurrentOwner = channelOwnership(input.meshBootstrap, input.meshRuntimePreparation);",
        "const isCurrentOwner = () => true;",
      ),
    )).join("\n"),
    /channel current-owner connection or final guard drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "if (!isCurrentOwner()) await preparedChannels.disconnectConfigured();",
        "// Regression: preserve connection intent after owner changes.",
      ),
    )).join("\n"),
    /channel current-owner connection or final guard drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/server/src/channels/inbound-router.ts",
      (text) => text.replace(
        "if (!this.isCurrentOwner())",
        "if (false)",
      ),
    )).join("\n"),
    /channel current-owner connection or final guard drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/channels.ts",
      (text) => text.replace(
        "await selected.onChallengeAction(action)",
        "await Promise.resolve(action)",
      ),
    )).join("\n"),
    /channel current-owner connection or final guard drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        'const roleEnabled = this.options.configuration.enabledRoles.includes("anchor")',
        'const roleEnabled = this.options.configuration.enabledRoles.includes("executor")',
      ),
    )).join("\n"),
    /owner\/receiver topology exact-set drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "await this.#plannedAnchorOwner?.recoverBeforeAdmission()",
        "void this.#plannedAnchorOwner?.recoverBeforeAdmission()",
      ),
    )).join("\n"),
    /recovery\/commit\/admission order drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "await this.#plannedTransferRuntime.run(async () => {\n              await this.#plannedAnchorOwner?.recoverBeforeAdmission();\n            });",
        "await this.#plannedAnchorOwner?.recoverBeforeAdmission();",
      ),
    )).join("\n"),
    /recovery\/commit\/admission order drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "await this.#plannedTransferRuntime.run(async () => {\n        await this.#plannedAnchorTarget?.recoverBeforeAdmission();\n        await this.#plannedAnchorOwner?.recoverBeforeAdmission();\n      });",
        "await this.#plannedAnchorTarget?.recoverBeforeAdmission();\n      await this.#plannedAnchorOwner?.recoverBeforeAdmission();",
      ),
    )).join("\n"),
    /recovery\/commit\/admission order drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "await this.#plannedAnchorTarget?.recoverBeforeAdmission()",
        "void this.#plannedAnchorTarget?.recoverBeforeAdmission()",
      ),
    )).join("\n"),
    /recovery\/commit\/admission order drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "await reconcilePlannedAnchorTrustFromPeer(",
        "await reconcileSomeOtherTrustFromPeer(",
      ),
    )).join("\n"),
    /recovery\/commit\/admission order drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/setup-delivery.ts",
      (text) => text.replace(
        "plannedAnchorReadiness: plannedAnchorReadiness.port",
        "plannedAnchorReadiness: plannedAnchorReadinessSnapshot",
      ),
    )).join("\n"),
    /readiness reservation assembly drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/planned-anchor-transfer-mesh.ts",
      (text) => text.replace(
        "options.lifecycle.run(() => target.summary())",
        "target.summary()",
      ),
    )).join("\n"),
    /readiness reservation assembly drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/runtime/rpc-management-facade.ts",
      (text) => text.replace('"dutyMigration.commit"', '"dutyMigration.unregistered"'),
    )).join("\n"),
    /public journey or canonical RPC exact-set drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "return this.#plannedTransferRuntime.run(async () => {",
        "return (async () => {",
      ),
    )).join("\n"),
    /stop gate or strict product identity drifted/,
  );
  assert.match(
    inspectPlannedAnchorTransferAssembly(mutate(
      "packages/cli/src/runtime/duty-migration-command.ts",
      (text) => text.replace(
        "return `xfer-${encoded}`;",
        "return `duty-${encoded}`;",
      ),
    )).join("\n"),
    /stop gate or strict product identity drifted/,
  );
  for (const label of ["值班设备迁移完成", "值班设备迁移已取消"]) {
    assert.match(
      inspectPlannedAnchorTransferAssembly(mutate(
        "packages/cli/src/runtime/duty-migration-command.ts",
        (text) => text.replace(label, "anchor 迁移"),
      )).join("\n"),
      /leaks internal topology terms/,
    );
  }
  // 连续信任前缀与实际校验入口绑定；日志只以两个方法签名索引出现；候选恢复只遍历未完成索引且中止先登记再清理；
  // 证据核验无锚点 fallback；认证信任追赶只挂在 installTrustCatchUp 并登记处置。
  assertMutationTable(inspectPlannedAnchorTransferAssembly, records, [
    [[["packages/cli/src/serve/planned-anchor-transfer-mesh.ts", 'trustReconciliation: "verified-contiguous-trust-prefix"',
      'trustReconciliation: "single-planned-issuer-transition"']],
      /owner\/receiver phase exact-set drifted/],
    [[["packages/cli/src/serve/planned-anchor-transfer-mesh.ts", "event.seq !== cursor.seq + 1 || ", ""]],
      /owner\/receiver phase exact-set drifted/],
    [[["packages/cli/src/serve/planned-anchor-transfer.ts", "export interface PlannedAnchorJournalStorage {",
      'declare const leakedLog: import("@zhixing-ai/core/authority").AuthorityCommitLog;\nexport interface PlannedAnchorJournalStorage {']],
      /staging physical ownership or finite boundary drifted/],
    [[["packages/cli/src/serve/planned-anchor-transfer.ts",
      'durableProjection: import("@zhixing-ai/core/authority").AuthorityCommitLog["durableProjection"];',
      'durableProjection: import("@zhixing-ai/core/authority").AuthorityCommitLog["append"];']],
      /staging physical ownership or finite boundary drifted/],
    [[["packages/cli/src/serve/planned-anchor-transfer.ts",
      '        await this.#candidates.terminal(identity, "aborted", state.abort!);\n        // 中止的清理可重复执行；确认后候选离开未完目录\n        await this.#cleanupAborted(context, state);\n',
      '        await this.#candidates.terminal(identity, "aborted", state.abort!);\n']],
      /signed abort or candidate terminal recovery drifted/],
    [[["packages/cli/src/serve/access-surfaces.ts", "export async function createLocalConversationOwner(",
      "const fallbackAnchor = () => inputMeshExecutorTopologyTrust!.currentAnchorDeviceId();\nexport async function createLocalConversationOwner("]],
      /current-owner resolver exact-set drifted/],
    [[["packages/cli/src/serve/mesh-runtime-assembly.ts",
      "this.#disposers.push(options.authority.conversationAuthority.installTrustCatchUp(",
      "void (options.authority.conversationAuthority.installTrustCatchUp("]],
      /recovery\/commit\/admission order drifted/],
  ], [
    [["packages/cli/src/serve/mesh-runtime-assembly.ts",
      "installTrustCatchUp(async (peerDeviceId) => {\n      const trust = await reconcilePlannedAnchorTrustFromPeer(this.connections.client(peerDeviceId), {",
      "installTrustCatchUp(async (peer) => {\n      const reconciled = await reconcilePlannedAnchorTrustFromPeer(this.connections.client(peer), {"],
     ["packages/cli/src/serve/mesh-runtime-assembly.ts", "      await this.#control.reconcileTrust(trust);\n    }));",
      "      await this.#control.reconcileTrust(reconciled);\n    }));"]],
  ]);
  // 写法无关性回归（第 3 组返修）：日志能力按类型结构与导入绑定判定（与引号无关），连续性守卫与候选恢复按真实调用判定。
  const plannedTransfer = "packages/cli/src/serve/planned-anchor-transfer.ts";
  const plannedMesh = "packages/cli/src/serve/planned-anchor-transfer-mesh.ts";
  const logSignature = 'import("@zhixing-ai/core/authority").AuthorityCommitLog["durableProjection"]';
  assertMutationTable(inspectPlannedAnchorTransferAssembly, records, [
    [[[plannedTransfer, (text) =>
      `import type { AuthorityCommitLog as CommitLog } from "@zhixing-ai/core/authority";\ndeclare const leaked: CommitLog;\n${text}`]],
      /staging physical ownership or finite boundary drifted/],
    [[[plannedMesh, "throw new TypeError('Trust reconciliation skips or conflicts with an event');",
      "/* throw new TypeError('Trust reconciliation skips or conflicts with an event'); */ void 0;"]],
      /owner\/receiver phase exact-set drifted/],
    [[[plannedTransfer, "        // 中止的清理可重复执行；确认后候选离开未完目录\n        await this.#cleanupAborted(context, state);\n",
      "        // 中止的清理可重复执行；确认后候选离开未完目录\n        // await this.#cleanupAborted(context, state);\n"]],
      /signed abort or candidate terminal recovery drifted/],
  ], [
    [[plannedTransfer, logSignature, "import('@zhixing-ai/core/authority').AuthorityCommitLog['durableProjection']"]],
    [[plannedTransfer, (text) =>
      `import type { AuthorityCommitLog as CommitLog } from "@zhixing-ai/core/authority";\n${replaceOnce(text, logSignature, 'CommitLog["durableProjection"]')}`]],
    [[plannedMesh, withinSegment("async function reconcileTrustFromPeer(", "\n}\n", renameAll(["cursor", "head"], ["event", "item"]))]],
    [[plannedTransfer, withinSegment(
      "  async recoverBeforeAdmission(): Promise<void> {\n    for (const candidate of (await this.#candidates.unfinishedStates()).values())",
      "\n  }\n", renameAll(["context", "ctx"], ["state", "journalState"], ["identity", "candidateIdentity"]))]],
    [["packages/cli/src/serve/mesh-runtime-assembly.ts", "installTrustCatchUp(async (peerDeviceId) => {\n",
      "installTrustCatchUp(async (peerDeviceId) => {\n      // 经认证连接追赶连续链段\n"]],
  ]);
});

test("managed host stays bound to the finite launch plans, triggers and one serve root", async () => {
  const paths = [
    "packages/cli/src/serve/managed-service-reconciler.ts",
    "packages/cli/src/serve/managed-service.ts",
    "packages/cli/src/serve/managed-service-runtime.ts",
    "packages/mesh/src/bootstrap.ts",
    "packages/cli/src/serve/mesh-pair-command.ts",
    "packages/cli/src/runtime/configuration-application.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/access-surface.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/assembly-lifecycle.ts",
    "packages/cli/src/serve/anchor-session-broadcast-lifecycle.ts",
    "packages/cli/src/serve/channels.ts",
    "packages/cli/src/serve/executor-role-lifecycle.ts",
    "packages/cli/src/serve/executor-server-lifecycle.ts",
    "packages/cli/src/serve/anchor-host-shell-lifecycle.ts",
    "packages/cli/src/serve/anchor-internal-stop.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/serve/executor-internal-stop.ts",
    "packages/cli/src/serve/topology-command.ts",
    "packages/cli/src/serve/application-host.ts",
    "packages/cli/src/serve/role-topology.ts",
    "packages/cli/src/runtime/core-host-connection.ts",
    "packages/cli/src/terminal/application.ts",
    "packages/cli/src/runtime/surface-core-host-link.ts",
    "packages/secrets/src/platform-secret-store.ts",
    "packages/cli/src/serve/status.ts",
    "packages/server/src/managed-host-status.ts",
    "packages/server/src/routes.ts",
    "packages/cli/src/serve/anchor-scheduler-runtime.ts",
    "packages/core/src/protocol/manifest.ts",
    "packages/server/src/context.ts",
    "packages/server/src/rpc/methods/server.ts",
    "packages/server/src/lifecycle.ts",
    "packages/server/src/server.ts",
    "packages/server/src/channels/inbound-router.ts",
    "packages/server/src/advancement/adapters.ts",
    "packages/server/src/index.ts",
    "packages/rpc/src/session-broadcast.ts",
    "packages/rpc/src/index.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  assert.deepEqual(inspectManagedHostAssembly(records), []);
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/managed-service-reconciler.ts",
      (text) => text.replace('"host-missing",', '"health-read",'),
    )).join("\n"),
    /descriptor exact-set drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        'input.lifecycleContributions.acquire("meshRuntime.stop"',
        'input.startupRollback.register("meshRuntime.stop"',
      ),
    )).join("\n"),
    /pre-server lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        'input.lifecycleContributions.acquire(\n    "confirmationBridge.dispose",',
        'registerCleanup(ctx.cleanup,\n    "confirmationBridge.dispose",',
      ),
    )).join("\n"),
    /Anchor activation-gate runtime lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        'input.lifecycleContributions.acquire(\n    "conversationProtocol.stopRecovery",\n    () => protocol.stopRecoveryLoop(),\n  );\n  protocol.startRecoveryLoop();',
        'protocol.startRecoveryLoop();\n  input.lifecycleContributions.acquire(\n    "conversationProtocol.stopRecovery",\n    () => protocol.stopRecoveryLoop(),\n  );',
      ),
    )).join("\n"),
    /Anchor activation-gate runtime lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        'lifecycleContributions.transferExactTo(registry, "activation", [',
        'lifecycleContributions.transferExactTo(registry, "runtime", [',
      ),
    )).join("\n"),
    /Anchor activation-gate runtime lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "      lifecycleContributions.assertTransferred();",
        '      registerCleanup(registry, { owner: "anchor-host", role: "runtime", id: "inboundRouter.refuseNew" }, () => undefined);\n      lifecycleContributions.assertTransferred();',
      ),
    )).join("\n"),
    /Anchor activation-gate runtime lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/assembly-lifecycle.ts",
      (text) => text.replace(
        "contribution.handle.run()",
        "Promise.resolve()",
      ),
    )).join("\n"),
    /pre-server lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "readonly sessionBroadcast: SessionBroadcast;",
        "readonly sessionBroadcastRef: { current: SessionBroadcast | null };",
      ),
    )).join("\n"),
    /Anchor session broadcast static activation ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/anchor-session-broadcast-lifecycle.ts",
      (text) => text.replace("    assertSessionBroadcastTransport(transport);\n", ""),
    )).join("\n"),
    /Anchor session broadcast static activation ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/anchor-session-broadcast-lifecycle.ts",
      (text) => text.replace(
        "if (this.#current === transport) this.#current = undefined",
        "this.#current = undefined",
      ),
    )).join("\n"),
    /Anchor session broadcast static activation ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "      sessionBroadcastLifecycle.install(sessionTransport);",
        "      // Regression: recovery starts without an installed broadcast.",
      ),
    )).join("\n"),
    /Anchor session broadcast static activation ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/rpc/src/session-broadcast.ts",
      (text) => text.replace(
        "activity: createActivityBroadcast(deps)",
        "activity: createObserverBroadcast(deps)",
      ),
    )).join("\n"),
    /Anchor session broadcast static activation ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/rpc/src/index.ts",
      (text) => `${text}\nexport { createSessionBroadcastTransport } from "./session-broadcast.js";\n`,
    )).join("\n"),
    /Anchor session broadcast static activation ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        '"executorDataPlane.close",',
        '"executorDataPlane.unowned",',
      ),
    )).join("\n"),
    /Executor non-Server lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "executorServerLifecycle.acquireBinding(localServerBinding)",
        "void localServerBinding",
      ),
    )).join("\n"),
    /Executor Server lifecycle ownership or failure isolation drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-server-lifecycle.ts",
      (text) => text.replace(
        "    if (endpointTerminal) {\n      await attempt(() => this.#stateFile?.markStopped(), failures);\n    }",
        "    await attempt(() => this.#stateFile?.markStopped(), failures);",
      ),
    )).join("\n"),
    /Executor Server lifecycle ownership or failure isolation drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "executorServerLifecycle.transferToRunningServer(openingRunner)",
        "void openingRunner",
      ),
    )).join("\n"),
    /Executor Server lifecycle ownership or failure isolation drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "  throwExecutorRoleFailures(roleFailure, cleanupFailures);",
        "  await localServerBinding?.close();\n  throwExecutorRoleFailures(roleFailure, cleanupFailures);",
      ),
    )).join("\n"),
    /Executor Server lifecycle ownership or failure isolation drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "    const jobOwnerLifecycle = new ExecutorJobOwnerLifecycle(",
        "    await Promise.resolve();\n    const jobOwnerLifecycle = new ExecutorJobOwnerLifecycle(",
      ),
    )).join("\n"),
    /Executor non-Server lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "  throwExecutorRoleFailures(roleFailure, cleanupFailures);",
        "  await dataPlane?.close();\n  throwExecutorRoleFailures(roleFailure, cleanupFailures);",
      ),
    )).join("\n"),
    /Executor non-Server lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-role-lifecycle.ts",
      (text) => text.replace(
        "this.#authorityRollback.owns(handle)",
        "handle.name.length > 0",
      ),
    )).join("\n"),
    /Executor non-Server lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/assembly-lifecycle.ts",
      (text) => text.replace(
        "if (!this.#rollback.owns(handle))",
        "if (false)",
      ),
    )).join("\n"),
    /pre-server lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/anchor-host-shell-lifecycle.ts",
      (text) => text.replace(
        "    if (endpointTerminal) {",
        "    if (true) {",
      ),
    )).join("\n"),
    /Anchor Host shell lifecycle ownership or truthful terminal drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/anchor-host-shell-lifecycle.ts",
      (text) => text
        .replace(
          "    await attempt(() => this.#releaseOwnedDiscovery(), failures);\n",
          "",
        )
        .replace(
          "    if (endpointTerminal) {",
          "    if (endpointTerminal) {\n      await attempt(() => this.#releaseOwnedDiscovery(), failures);",
        ),
    )).join("\n"),
    /Anchor Host shell lifecycle ownership or truthful terminal drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/server/src/server.ts",
      (text) => text.replace(
        "  activationGate?: (server: ZhixingServerInstance) => Promise<void>;",
        '  activationGate?: (server: ZhixingServerInstance) => Promise<void>;\n  activationFailureCleanupOwner?: "server" | "caller";',
      ),
    )).join("\n"),
    /entry-last activation or publication order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/server/src/server.ts",
      (text) => text.replace(
        "await activationFailureOwner.cleanupActivationFailure();",
        "await Promise.resolve();",
      ),
    )).join("\n"),
    /entry-last activation or publication order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/anchor-host-shell-lifecycle.ts",
      (text) => text.replace(
        "await this.#idleCheck?.catch(() => undefined);",
        "void this.#idleCheck;",
      ),
    )).join("\n"),
    /Anchor Host shell lifecycle ownership or truthful terminal drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace("    lifecycleOwner: hostShellLifecycle,\n", ""),
    )).join("\n"),
    /entry-last activation or publication order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/server/src/lifecycle.ts",
      (text) => text.replace(
        "await opts.lifecycleOwner.publishDiscovery(server);",
        "void server.port;",
      ),
    )).join("\n"),
    /entry-last activation or publication order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "      await hostShellLifecycle.markReady({",
        "      await stateFile.markReady({",
      ),
    )).join("\n"),
    /entry-last activation or publication order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "lifecycleContributions.assertTransferred();",
        "void lifecycleContributions;",
      ),
    )).join("\n"),
    /pre-server lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/topology-command.ts",
      (text) => text.replace('reconcile("host-missing")', 'Promise.resolve({})'),
    )).join("\n"),
    /production trigger exact-set drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/runtime/configuration-application.ts",
      (text) => text.replace(
        "const reconcile = input.launchSelectionChanged",
        "const reconcile = true",
      ),
    )).join("\n"),
    /production trigger exact-set drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/managed-service.ts",
      (text) => text.replace("<UserId>${osUser}</UserId>", "<UserId>other</UserId>"),
    )).join("\n"),
    /OS user or current-state intent exact-set drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/managed-service.ts",
      (text) => text.replace(
        'Buffer.from(spec.definition, "utf16le")',
        'Buffer.from(spec.definition, "utf8")',
      ),
    )).join("\n"),
    /Windows bytes, strict projection or HRESULT classifier drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/managed-service.ts",
      (text) => text.replace(
        "projection.enabled !== projection.settings.enabled",
        "false",
      ),
    )).join("\n"),
    /Windows bytes, strict projection or HRESULT classifier drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/managed-service-reconciler.ts",
      (text) => text.replace(
        "input.adapter.disableFuture(initial.spec, input.signal)",
        "input.adapter.disable(initial.spec, input.signal)",
      ),
    )).join("\n"),
    /accepted-work drain or generation-safe turnover order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "requestShutdown: () => anchorInternalStop.requestStop({",
        "requestShutdown: () => anchorInternalStop.current?.requestStop({",
      ),
    )).join("\n"),
    /internal stop durable owner drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace("beforeActivate: async (openingRunner) =>", "afterActivate: async (openingRunner) =>"),
    )).join("\n"),
    /entry-last activation or publication order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text
        .replace("boundDeliveryStack?.activate()", "void openingRunner.server.port")
        .replace(
          "publishReady: async (openingRunner) => {",
          "publishReady: async (openingRunner) => {\n      boundDeliveryStack?.activate();",
        ),
    )).join("\n"),
    /entry-last activation or publication order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/server/src/server.ts",
      (text) => text.replace(
        "await opts.activationGate?.(server);\n    boundServer.activate({",
        "boundServer.activate({\n      config, requestHandler, upgradeHandler, cleanup: cleanupActive,\n    });\n    await opts.activationGate?.(server);\n    boundServer.activate({",
      ),
    )).join("\n"),
    /entry-last activation or publication order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nconst shadowBinding = await bindServer({});`,
    )).join("\n"),
    /entry-last activation or publication order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "publishReady: async (openingRunner) =>",
        "publishBeforeActivate: async (openingRunner) =>",
      ),
    )).join("\n"),
    /entry-last activation or publication order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/anchor-internal-stop.ts",
      (text) => text.replace("await generation.prepare({", "void ({"),
    )).join("\n"),
    /internal stop durable owner drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-internal-stop.ts",
      (text) => text.replace("await generation.prepare({", "void ({"),
    )).join("\n"),
    /Executor trust\/idle durable stop owner drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace("onTrustApplied,", ""),
    )).join("\n"),
    /production trigger exact-set drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace("mesh!.connections.has(anchorDeviceId)", "false"),
    )).join("\n"),
    /Executor trust\/idle durable stop owner drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "beforeActivate: async (openingRunner) =>",
        "afterActivate: async (openingRunner) =>",
      ),
    )).join("\n"),
    /Executor entry-last activation or publication order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace("await onTrustApplied();", "void onTrustApplied();"),
    )).join("\n"),
    /Executor entry-last activation or publication order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "shutdown: (reason) => openingRunner.shutdown(reason)",
        "shutdown: (reason) => localConversationServer!.shutdown(reason)",
      ),
    )).join("\n"),
    /Executor entry-last activation or publication order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nconst duplicateAnchorInternalStopLifecycle = new AnchorInternalStopLifecycle();`,
    )).join("\n"),
    /internal stop durable owner drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/anchor-internal-stop.ts",
      (text) => text.replace(
        "if (this.#current === installed) this.#current = undefined;",
        "this.#current = undefined;",
      ),
    )).join("\n"),
    /internal stop durable owner drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "requestShutdown: () => executorInternalStop.requestStop({",
        "requestShutdown: () => executorInternalStop.current?.requestStop({",
      ),
    )).join("\n"),
    /Executor trust\/idle durable stop owner drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/executor-server-lifecycle.ts",
      (text) => text.replace(
        "await attempt(() => this.internalStopLifecycle.close(), failures);",
        "void this.internalStopLifecycle;",
      ),
    )).join("\n"),
    /Executor trust\/idle durable stop owner drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/managed-service.ts",
      (text) => text.replace('args: [...args, "/HRESULT"]', "args"),
    )).join("\n"),
    /Windows bytes, strict projection or HRESULT classifier drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/managed-service.ts",
      (text) => text.replace("hresult === 0x80070002", "hresult === 1"),
    )).join("\n"),
    /Windows bytes, strict projection or HRESULT classifier drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/managed-service.ts",
      (text) => text.replace("projection.triggers.length === 1", "projection.triggers.length > 0"),
    )).join("\n"),
    /Windows bytes, strict projection or HRESULT classifier drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/runtime/core-host-connection.ts",
      (text) => text
        .replace("    await opts.beforeTurnover?.();\n", "")
        .replace(
          "    await this.waitForEndpointTurnover(staleEndpoint, opts);\n",
          "    await this.waitForEndpointTurnover(staleEndpoint, opts);\n    await opts.beforeTurnover?.();\n",
        ),
    )).join("\n"),
    /accepted-work drain or generation-safe turnover order drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/status.ts",
      (text) => text.replace('loadCurrentManagedServiceState("inspect")', 'loadCurrentManagedServiceState("activate")'),
    )).join("\n"),
    /OS user or current-state intent exact-set drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "coordinateManagedHostTrustTransition({",
        "Promise.resolve({",
      ),
    )).join("\n"),
    /production trigger exact-set drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/application-host.ts",
      (text) => text.replace("await this.#runRoleComponents(", "await this.#runSecondRoleComponents("),
    )).join("\n"),
    /unique composition root drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/application-host.ts",
      (text) => `${text}\nvoid anchorRole.runServeCommand(`,
    )).join("\n"),
    /unique composition root drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/application-host.ts",
      (text) => text.replace('if (plan.host === "anchor-host")', 'if (plan.host === "executor-host")'),
    )).join("\n"),
    /unique composition root drifted/,
  );
  assert.match(
    inspectManagedHostAssembly([
      ...records,
      {
        relative: "packages/cli/src/serve/anchor-role.ts",
        text: 'export const run = () => import("./command.js");',
      },
    ]).join("\n"),
    /unique composition root drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/server/src/managed-host-status.ts",
      (text) => text.replace("export function projectManagedHostStatus(", "function projectRawHostStatus("),
    )).join("\n"),
    /public status or executor queue wake drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/runtime/surface-core-host-link.ts",
      (text) => text.replace("isCurrentAnchorRelayMethod(method)", "true"),
    )).join("\n"),
    /finite current-anchor surface relay drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/server/src/routes.ts",
      (text) => text.replace("managedHostPublicStatus?.()", "undefined"),
    )).join("\n"),
    /public status or executor queue wake drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/managed-service-reconciler.ts",
      (text) => text.replace(
        "return reconcileOrJoin(key, input, false);",
        "return reconcileOrJoin(key, input, true);",
      ),
    )).join("\n"),
    /bounded successor or start classifier drifted/,
  );
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/managed-service.ts",
      (text) => text.replace(
        "await this.requireCommand(startCommand(spec), signal);",
        "await this.command(startCommand(spec), signal);",
      ),
    )).join("\n"),
    /bounded successor or start classifier drifted/,
  );
  assert.match(inspectManagedHostAssembly(mutate("packages/cli/src/terminal/application.ts", text => replaceExactlyOnce(
    text, /reason: 'config-reload', strategy: 'drain'/u, "reason: 'config-reload', strategy: 'cancel'", "configuration reload drain",
  ))).join("\n"), /configuration turnover|turnover|managed host/i);
  assert.match(inspectManagedHostAssembly(mutate("packages/cli/src/terminal/application.ts", text => replaceExactlyOnce(
    text, /return prepareCurrentManagedServiceConfigTurnover\(undefined, this\.home\)/u, "return undefined", "managed service config turnover",
  ))).join("\n"), /configuration turnover|turnover|managed host/i);
  // 生命周期贡献按描述符精确登记：重复（单引号）、漏登记、多一个未列入的描述符都拒；引号互换是等价写法。
  const advancementStopAcquire =
    "  inputLifecycleContributions.acquire('advancementRecovery.stop', () => advancementRecovery.stop());\n";
  const prefetchDescriptor =
    "  { owner: 'anchor-host', role: 'runtime', id: 'startupHistoryPrefetch.close', stage: 'runtime' },\n";
  for (const [relative, after] of [
    ["packages/cli/src/serve/access-surfaces.ts", advancementStopAcquire + advancementStopAcquire],
    ["packages/cli/src/serve/access-surfaces.ts", ""],
  ]) {
    assert.match(
      inspectManagedHostAssembly(mutate(relative, (text) => replaceOnce(text, advancementStopAcquire, after))).join("\n"),
      /Anchor pre-server lifecycle contribution ownership drifted/,
    );
  }
  assert.match(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/assembly-lifecycle.ts",
      (text) => replaceOnce(
        text,
        prefetchDescriptor,
        `${prefetchDescriptor}  { owner: 'anchor-host', role: 'runtime', id: 'ghost.stop', stage: 'runtime' },\n`,
      ),
    )).join("\n"),
    /Anchor pre-server lifecycle contribution ownership drifted/,
  );
  assert.deepEqual(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => replaceOnce(text, "acquire('advancementRecovery.stop',", 'acquire("advancementRecovery.stop",'),
    )),
    inspectManagedHostAssembly(records),
  );
  // 停止入口委托唯一的停止协调器，并在 catch 里承担待结清工作的转换：吞错、改写委托实参、try 里不 await
  // （异步拒绝绕过 catch）、去掉转换、直接交出协调器都拒；参数与捕获变量改名是等价写法。
  for (const [from, to] of [
    ["          if (reason === undefined) throw error;\n", "          if (reason === undefined) return undefined as never;\n"],
    ["          return await stopCoordinator.prepare(input);\n", "          return await stopCoordinator.prepare({ ...input, force: true });\n"],
    ["          return await stopCoordinator.prepare(input);\n", "          return stopCoordinator.prepare(input);\n"],
    ['          throw new RpcAppError(RPC_ERROR_CODES.INTERNAL_ERROR, reason, {\n            action: "retry-same-request",\n          });\n',
      "          throw error;\n"],
    ["    lifecycleShutdown: {\n", "    lifecycleShutdown: stopCoordinator,\n    retiredShutdown: {\n"],
  ]) {
    assert.match(
      inspectManagedHostAssembly(mutate("packages/cli/src/serve/command.ts", (text) => replaceOnce(text, from, to))).join("\n"),
      /managed host accepted-work drain or generation-safe turnover order drifted/,
    );
  }
  const shutdownAdapterHead =
    "      prepare: async (input) => {\n        try {\n          return await stopCoordinator.prepare(input);\n" +
    "        } catch (error) {\n          const reason = hostStopPendingWorkReason(error);\n          if (reason === undefined) throw error;\n";
  assert.deepEqual(
    inspectManagedHostAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => replaceOnce(text, shutdownAdapterHead, shutdownAdapterHead
        .replace("async (input) =>", "async (request) =>")
        .replace("stopCoordinator.prepare(input)", "stopCoordinator.prepare(request)")
        .replace("catch (error)", "catch (failure)")
        .replace("hostStopPendingWorkReason(error)", "hostStopPendingWorkReason(failure)")
        .replace("throw error;", "throw failure;")),
    )),
    inspectManagedHostAssembly(records),
  );
});

test("device lifecycle stays on one journal, two production roots and local-only host control", async () => {
  const paths = [
    "packages/core/src/protocol/device-lifecycle.ts",
    "packages/core/src/authority/device-lifecycle-journal.ts",
    "packages/cli/src/serve/device-removal.ts",
    "packages/cli/src/serve/device-removal-lifecycle-contribution.ts",
    "packages/cli/src/serve/mesh-runtime-assembly.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/server/src/rpc/methods/index.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  assert.deepEqual(inspectDeviceLifecycleAssembly(records), []);
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );
  assert.match(
    inspectDeviceLifecycleAssembly(mutate(
      "packages/core/src/authority/device-lifecycle-journal.ts",
      (text) => text.replace('record.t === "advanced" || record.t === "terminal"', 'record.t === "advanced"'),
    )).join("\n"),
    /retained terminal evidence drifted/,
  );
  assert.match(
    inspectDeviceLifecycleAssembly(mutate(
      "packages/cli/src/serve/device-removal-lifecycle-contribution.ts",
      (text) => text.replace('  "onRemoved",\n', ""),
    )).join("\n"),
    /static lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectDeviceLifecycleAssembly(mutate(
      "packages/cli/src/serve/device-removal-lifecycle-contribution.ts",
      (text) => `${text}\ntype ConcreteHostLeak = LocalConversationOwnerAssembly;\n`,
    )).join("\n"),
    /static lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectDeviceLifecycleAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "      await this.#deviceRemovalTarget.resumeBeforeAdmission();\n      if (options.recoverAcceptedWork !== false) {",
        "      if (options.recoverAcceptedWork !== false) {",
      ),
    )).join("\n"),
    /static lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectDeviceLifecycleAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "  return preparation;",
        "  return mesh;",
      ),
    )).join("\n"),
    /static lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectDeviceLifecycleAssembly(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "const inbound = boundInboundRouter === undefined || boundInboundRouter === null",
        "const inbound = boundInboundRouter === undefined || boundInboundRouter === undefined",
      ),
    )).join("\n"),
    /static lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectDeviceLifecycleAssembly(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "  return preparation;",
        "  return preparation;\n    await mesh.start({});",
      ),
    )).join("\n"),
    /static lifecycle contribution ownership drifted/,
  );
  assert.match(
    inspectDeviceLifecycleAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace("const stopCoordinator = new HostStopCoordinator({", "const stopCoordinator = undefined; void ({"),
    )).join("\n"),
    /two-root recovery binding drifted/,
  );
  assert.match(
    inspectDeviceLifecycleAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace("await waitForExecutorRoleTerminal({", "await Promise.resolve({"),
    )).join("\n"),
    /two-root recovery binding drifted/,
  );
  assert.match(
    inspectDeviceLifecycleAssembly(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace("log: options.bootstrapStore.authorityLog(),", "log: options.authority.executorLog,"),
    )).join("\n"),
    /local lifecycle authority root/,
  );
  assert.match(
    inspectDeviceLifecycleAssembly(mutate(
      "packages/server/src/rpc/methods/index.ts",
      (text) => text.replace('"server.uninstall.status",', ""),
    )).join("\n"),
    /RPC ownership drifted/,
  );
});

test("retired entry, live writable Store and reverse package dependency mutations fail", () => {
  assert.match(
    inspectProductionSource("packages/orchestrator/src/mutation.ts", 'import { SkillStore } from "@zhixing-ai/core";')[0],
    /forbidden writable owner import SkillStore/,
  );
  assert.match(
    inspectProductionSource("packages/server/src/bad.ts", 'import "@zhixing-ai/executor";')[0],
    /server imports executor/,
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/serve/stop.ts",
      'client.request("session.notRegistered");',
    )[0],
    /CLI forwards to unknown RPC session\.notRegistered/,
  );
  assert.match(
    inspectProductionSource("packages/cli/src/bad.ts", 'const name = "LegacyDeliveryDrainer";')[0],
    /retired token LegacyDeliveryDrainer/,
  );
  assert.match(
    inspectProductionSource(
      "packages/server/src/perspectives/controller.ts",
      "export class ReplacementController {}",
    )[0],
    /retired Server-owned perspective application path/,
  );
  assert.match(
    inspectProductionSource(
      "packages/server/src/rpc/methods/session.ts",
      "manager.admitDurableTurn(request);",
    )[0],
    /Server bypasses Conversation perspective admission application/,
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/serve/perspectives.ts",
      "assemblePerspectiveExecutable(input);",
    )[0],
    /CLI redefines Conversation perspective application policy/,
  );
});

test("Device Administration reads, paired/current removal and duty migration have one application and pure RPC bindings", async () => {
  const paths = [
    "packages/core/src/device-administration/application.ts",
    "packages/core/src/backup-recovery/application.ts",
    "packages/server/src/context.ts",
    "packages/server/src/rpc/methods/server.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/mesh-runtime-assembly.ts",
    "packages/core/src/device-administration/correctness.ts",
    "packages/cli/src/serve/current-device-retirement-transaction.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  assert.deepEqual(inspectDeviceAdministrationReadOwnership(records), []);
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership([
      ...records,
      {
        relative: "packages/cli/src/serve/anchor-uninstall.ts",
        text: "export class AnchorUninstallCoordinator {}",
      },
    ]).join("\n"),
    /coordinator or product path selection returned/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/application.ts",
      (text) => text.replace("defineProductApiQuery<", "defineProductApiQueryBroken<"),
    )).join("\n"),
    /Query\/Product API exact-set drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "new DeviceAdministrationApplicationService({",
        "new DeviceAdministrationApplicationService({}); new DeviceAdministrationApplicationService({",
      ),
    )).join("\n"),
    /unique Host application composition drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/server/src/rpc/methods/server.ts",
      (text) => text.replace(
        "productApi.query(DEVICE_ADMINISTRATION_LIST_QUERY",
        "ctx.server.deviceLifecycle.remove(); productApi.query(DEVICE_ADMINISTRATION_LIST_QUERY",
      ),
    )).join("\n"),
    /RPC pure read binding drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/server/src/context.ts",
      (text) => text.replace(
        "productApi?: ProductApiDispatcher;",
        "productApi?: ProductApiDispatcher;\n  deviceLifecycle?: { remove(): Promise<void> };",
      ),
    )).join("\n"),
    /ServerContext owner returned/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/server/src/context.ts",
      (text) => text.replace(
        "productApi?: ProductApiDispatcher;",
        "productApi?: ProductApiDispatcher;\n  anchorUninstall?: { preflight(): Promise<void> };",
      ),
    )).join("\n"),
    /ServerContext owner returned/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/server/src/context.ts",
      (text) => text.replace(
        "productApi?: ProductApiDispatcher;",
        "productApi?: ProductApiDispatcher;\n  dutyMigration?: { prepare(): Promise<void> };",
      ),
    )).join("\n"),
    /ServerContext owner returned/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/server/src/rpc/methods/server.ts",
      (text) => text.replace(
        "productApi.command(DEVICE_ADMINISTRATION_PREPARE_DUTY_MIGRATION_COMMAND",
        "ctx.server.dutyMigration.prepare(); productApi.command(DEVICE_ADMINISTRATION_PREPARE_DUTY_MIGRATION_COMMAND",
      ),
    )).join("\n"),
    /RPC pure read binding drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/server/src/rpc/methods/server.ts",
      (text) => text.replace(
        "return productApi.query(DEVICE_ADMINISTRATION_CURRENT_REMOVAL_PREFLIGHT_QUERY",
        "ctx.server.anchorUninstall.preflight(); return productApi.query(DEVICE_ADMINISTRATION_CURRENT_REMOVAL_PREFLIGHT_QUERY",
      ),
    )).join("\n"),
    /RPC pure read binding drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => `${text}\nfunction beginDeviceRemoval() { return undefined; }`,
    )).join("\n"),
    /decision returned to Mesh runtime/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/application.ts",
      (text) => text.replace(
        "export interface DeviceAdministrationRemovalEffectPort<Accepted, Abort> {",
        "export interface DeviceAdministrationRemovalEffectPort<Accepted, Abort> {\n  isConnected(targetDeviceId: string): boolean;",
      ),
    )).join("\n"),
    /domain regained physical removal connectivity/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace("if (!this.connections.has(input.targetDeviceId)) {", "if (false) {"),
    )).join("\n"),
    /physical removal outcome adapter drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/application.ts",
      (text) => text.replace(
        "readonly currentDutyDeviceId: string;",
        "readonly currentDutyDeviceId: string;\n  readonly currentOwnerReady: boolean;",
      ),
    )).join("\n"),
    /duty migration regained physical lifecycle flags/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "dutyMigrationAdmission: meshRuntime!.dutyMigrationAdmission,",
        "dutyMigrationContext: { read: () => meshRuntime!.dutyMigrationCommandContext() },",
      ),
    )).join("\n"),
    /unique Host application composition drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/cli/src/serve/mesh-runtime-assembly.ts",
      (text) => text.replace(
        "currentOwnerReady: this.plannedCurrentOwnerReady(),",
        "currentOwnerReady: true,",
      ),
    )).join("\n"),
    /duty migration admission adapter drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/application.ts",
      (text) => text.replace("#assertDutyMigrationAdmission(true)", "#assertDutyMigrationAdmission(false)"),
    )).join("\n"),
    /duty migration product admission policy drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "removalEffects: meshRuntime!.deviceRemovalTargetEffects,",
        "removalEffects: { isConnected: (targetDeviceId) => ctx.meshRuntime!.isDeviceRemovalTargetConnected(targetDeviceId) },",
      ),
    )).join("\n"),
    /physical removal outcome adapter drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/correctness.ts",
      (text) => `${text}\nclass CurrentRemovalCoordinator { async acceptMigration() {} async acceptRecovery() {} }`,
    )).join("\n"),
    /coordinator or product path selection returned/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/correctness.ts",
      (text) => `${text}\ntype LegacyMigrationInput = { readonly targetName: string };`,
    )).join("\n"),
    /coordinator or product path selection returned/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/correctness.ts",
      (text) => `${text}\nfunction projectState() { return { nextAction: "continue" }; }`,
    )).join("\n"),
    /correctness regained product state/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/correctness.ts",
      (text) => `${text}\nclass LegacyMigrationDrive { #driveMigration() { return undefined; } }`,
    )).join("\n"),
    /migration lifecycle has a second phase owner/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/correctness.ts",
      (text) => `${text}\nclass LegacyRecoveryDrive { #driveRecovery() { return undefined; } }`,
    )).join("\n"),
    /recovery ownership drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/backup-recovery/application.ts",
      (text) => `${text}\ntype LeakedRecoveryFence = { readonly anchorEpoch: number };`,
    )).join("\n"),
    /domain regained a physical topology fence/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/application.ts",
      (text) => `${text}\ntype LeakedRemovalFence = { readonly anchorEpoch: number };`,
    )).join("\n"),
    /domain regained a physical topology fence/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/correctness.ts",
      (text) => text.replace(
        "checkpointGeneration: input.binding.checkpointBinding",
        "checkpointGeneration: input.binding.acceptedRecoveryBinding",
      ),
    )).join("\n"),
    /recovery ownership drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/correctness.ts",
      (text) => text.replace(
        "binding: binding.restore(operation.identity)",
        "binding: operation.identity",
      ),
    )).join("\n"),
    /recovery ownership drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "currentRemovalRecoveryBinding.assertCurrent({",
        "void currentRemovalRecoveryBinding; acceptChangedRecoveryBinding({",
      ),
    )).join("\n"),
    /physical recovery binding is not uniquely Host-composed/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/cli/src/serve/current-device-retirement-transaction.ts",
      (text) => text.replace("decideCurrentDeviceRetirementCredentialExposures({", "legacyExposureDecision({"),
    )).join("\n"),
    /recovery ownership drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/backup-recovery/application.ts",
      (text) => text.replaceAll("minimumUpToLsn?: number", "minimumLsn?: number"),
    )).join("\n"),
    /recovery ownership drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "effects: {\n          closeAdmission: closeAnchorUninstallAdmission,",
        "effects: {\n          leakedPhase: operation.phase,\n          closeAdmission: closeAnchorUninstallAdmission,",
      ),
    )).join("\n"),
    /migration lifecycle has a second phase owner/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/application.ts",
      (text) => text.replace('if (operation.phase === "transfer-committed")', "if (false)"),
    )).join("\n"),
    /Query\/Product API exact-set drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/application.ts",
      (text) => text.replace("assertCurrentRemovalCancellationEligible(lifecycle);", ""),
    )).join("\n"),
    /Query\/Product API exact-set drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "currentRemovalAdmission,",
        "currentRemovalAdmission: { read: async () => ({ recoveryBackupReady: true }) },",
      ),
    )).join("\n"),
    /unique Host application composition drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/application.ts",
      (text) => text.replace(
        "export interface DeviceAdministrationCurrentRemovalContext {",
        "export interface DeviceAdministrationCurrentRemovalContext {\n  readonly executorRemovalInProgress: boolean;",
      ),
    )).join("\n"),
    /current-removal regained physical lifecycle facts/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/application.ts",
      (text) => text.replace(
        'throw new TypeError("Current device removal admission outcome is invalid");',
        "return undefined as never;",
      ),
    )).join("\n"),
    /Query\/Product API exact-set drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/core/src/device-administration/correctness.ts",
      (text) => text.replace(
        "kind: authority.executorRemovalInProgress",
        "kind: false",
      ),
    )).join("\n"),
    /current-removal admission adapter drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "currentRemovalJournal.active()",
        "Promise.resolve([])",
      ),
    )).join("\n"),
    /current-removal admission adapter drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nconst secondCurrentRemovalReader = () => currentRemovalJournal.active();`,
    )).join("\n"),
    /current-removal admission adapter drifted/,
  );
  assert.match(
    inspectDeviceAdministrationReadOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "currentDeviceRemoval,",
        'currentDeviceRemoval: { ...currentDeviceRemoval, nextAction: "continue" },',
      ),
    )).join("\n"),
    /unique Host application composition drifted/,
  );
  // 移除效果适配器的第二参是执行端移除终态路由（参数名不限），构造恰好一次。
  assertMutationTable(inspectDeviceAdministrationReadOwnership, records, [
    [[["packages/cli/src/serve/mesh-runtime-assembly.ts", "(operationId) => this.#terminalRouteFor(operationId),",
      'async () => ({ kind: "unknown" }) as never,']],
      /physical removal outcome adapter drifted/],
  ], [
    [["packages/cli/src/serve/mesh-runtime-assembly.ts", "(operationId) => this.#terminalRouteFor(operationId),",
      "(id) => this.#terminalRouteFor(id),"]],
  ]);
  // 写法无关性回归（第 3 组返修）：适配器构造按语法树判定，参数之间插入注释不误报。
  assertMutationTable(inspectDeviceAdministrationReadOwnership, records, [], [
    [["packages/cli/src/serve/mesh-runtime-assembly.ts", "      this.connections,\n      (operationId) => this.#terminalRouteFor(operationId),\n",
      "      this.connections,\n      // 执行端移除终态路由\n      (operationId) => this.#terminalRouteFor(operationId),\n"]],
  ]);
});

test("Channel concrete runtime stays behind Host-owned demand ports", async () => {
  const paths = [
    "packages/cli/src/serve/channels.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/access-surface.ts",
    "packages/cli/src/serve/lossless-data-plane-composition.ts",
    "packages/cli/src/serve/channel-conversation-product-binding.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/conversation-run-control-binding.ts",
    "packages/core/src/conversation/application.ts",
    "packages/owner-kernel/src/conversation-agent-turn-admission.ts",
    "packages/server/src/context.ts",
    "packages/server/src/server.ts",
    "packages/server/src/channels/inbound-router.ts",
    "packages/server/src/confirmation/text-renderer.ts",
    "packages/core/src/delivery/channel-effect.ts",
    "packages/cli/src/serve/lossless-data-plane-runtime.ts",
    "packages/cli/src/serve/channel-interaction-coordinator.ts",
    ...CONVERSATION_PROTOCOL_CLUSTER_PATHS,
    "packages/cli/src/serve/local-conversation-owner.ts",
    "packages/cli/src/setup-delivery.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  assert.deepEqual(inspectChannelRuntimeBoundary(records), []);

  for (const [relative, before, after] of [
    ["packages/cli/src/serve/channels.ts", 'closed || !active || !ownerRequested || !consumers || !options.isCurrentOwner()',
      'closed || !ownerRequested || !consumers || !options.isCurrentOwner()'],
    ["packages/cli/src/serve/channels.ts", 'revision !== connectionRevision || closed', 'closed'],
    ["packages/cli/src/serve/channel-conversation-product-binding.ts", "assertBound(): void",
      "assertBoundLater(): void"],
    ["packages/cli/src/serve/command.ts",
      '      await observeLogPhase(startupRecords, "activate-anchor-runtime", () => startAnchorRuntime());',
      "      void startAnchorRuntime;"],
    ["packages/cli/src/serve/command.ts", "      sessionBroadcastLifecycle.install(sessionTransport);",
      "      await boundChannelConnections?.activate();\n      sessionBroadcastLifecycle.install(sessionTransport);"],
    ["packages/cli/src/serve/command.ts",
      '      await observeLogPhase(startupRecords, "activate-host-stop-recovery", () => recoverHostStop());',
      "      void recoverHostStop;"],
    // 推进恢复：块体回调只发起不等待、后台轮转早于读待办，都不算就绪顺序成立
    ["packages/cli/src/serve/command.ts", "async () => { await advancementRecovery?.prepare(); }",
      "async () => { advancementRecovery?.prepare(); }"],
    ["packages/cli/src/serve/command.ts", advancementPrepareLine + advancementStartBlock,
      advancementStartBlock + advancementPrepareLine],
  ]) {
    // 有的锚点按合同出现两次（只改第一处）：这里只要求替换确实生效，不变成空操作。
    const changed = records.map((record) => {
      if (record.relative !== relative) return record;
      const text = record.text.replace(before, after);
      assert.notEqual(text, record.text, `mutation anchor missing: ${before.slice(0, 80)}`);
      return { ...record, text };
    });
    assert.match(inspectChannelRuntimeBoundary(changed).join("\n"), /precede activation readiness/u);
  }
  // 后台轮转晚于 Channel 物理入口激活
  assert.match(
    inspectChannelRuntimeBoundary(records.map((record) => record.relative === "packages/cli/src/serve/command.ts"
      ? {
          ...record,
          text: replaceOnce(
            replaceOnce(record.text, advancementStartBlock, ""),
            channelActivationLine,
            channelActivationLine + advancementStartBlock,
          ),
        }
      : record)).join("\n"),
    /precede activation readiness/u,
  );

  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/channels.ts",
      (text) => text.replace(
        "  readonly delivery: ChannelDeliveryEffectSource;",
        "  readonly delivery: ChannelDeliveryEffectSource;\n  readonly inbound: InboundChannelPort;",
      ),
    )).join("\n"),
    /configured Channel inbound connection contract drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/channels.ts",
      (text) => text.replace(
        "    channels: options.channels,",
        "    channels: missingInbound,",
      ),
    )).join("\n"),
    /finite Host port assembly drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/server/src/channels/inbound-router.ts",
      (text) => `${text}\ntype ChannelRegistry = unknown;\n`,
    )).join("\n"),
    /concrete Channel registry or adapter escaped/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "const channelDelivery = preparedChannels.delivery",
        "const channelDelivery = preparedChannels.registry",
      ),
    )).join("\n"),
    /separate finite Channel ports/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/server/src/server.ts",
      (text) => `${text}\nvoid ctx.channels;\n`,
    )).join("\n"),
    /Server status, inbound or confirmation demand boundary drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/lossless-data-plane-runtime.ts",
      (text) => `${text}\ntype ChannelAdapter = unknown;\n`,
    )).join("\n"),
    /concrete Channel registry or adapter escaped/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/conversation-protocol/contracts.ts",
      (text) => `${text}\ntype ChannelAdapter = unknown;\n`,
    )).join("\n"),
    /concrete Channel registry or adapter escaped/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/server/src/channels/inbound-router.ts",
      (text) => text.replace(
        "this.conversation.admitAgentTurn({",
        "this.conversations.admitTurn({",
      ),
    )).join("\n"),
    /finite Conversation application boundary/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/channel-conversation-product-binding.ts",
      (text) => text.replace(
        "productApi.command(\n        CONVERSATION_ADMIT_AGENT_TURN_COMMAND,",
        "this.#manager.admitTurn(\n        CONVERSATION_ADMIT_AGENT_TURN_COMMAND,",
      ),
    )).join("\n"),
    /Product API binding or unique Host composition/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "boundChannelConversationProduct?.bind(productApi);",
        "void productApi;",
      ),
    )).join("\n"),
    /Product API binding or unique Host composition/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/owner-kernel/src/conversation-agent-turn-admission.ts",
      (text) => text.replaceAll(
        'request.source ?? "interactive"',
        '"interactive"',
      ),
    )).join("\n"),
    /admission or durable cancellation mechanism binding drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/core/src/conversation/application.ts",
      (text) => text.replace(
        '  readonly kind = "authoritative-response" as const;',
        '  readonly kind = "authoritative-response" as const;\n  readonly replyTarget: unknown;',
      ),
    )).join("\n"),
    /admission or durable cancellation mechanism binding drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/server/src/channels/inbound-router.ts",
      (text) => text.replace(
        "readonly deliveryOutbox: InboundDeliveryOutboxPort;",
        "deliveryOutbox: InboundDeliveryOutboxPort;",
      ),
    )).join("\n"),
    /Delivery Outbox static construction boundary drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/server/src/channels/inbound-router.ts",
      (text) => text.replace(
        "deliveryOutbox: InboundDeliveryOutboxPort;",
        "deliveryOutbox?: InboundDeliveryOutboxPort;",
      ),
    )).join("\n"),
    /Delivery Outbox static construction boundary drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/server/src/channels/inbound-router.ts",
      (text) => `${text}\nfunction setOutboxRegistry(): void {}\n`,
    )).join("\n"),
    /Delivery Outbox static construction boundary drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/server/src/channels/inbound-router.ts",
      (text) => text.replace(
        "const outbox = this.deliveryOutbox.of(target);",
        "return this.channels.send(target, content);",
      ),
    )).join("\n"),
    /Delivery Outbox static construction boundary drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/server/src/channels/inbound-router.ts",
      (text) => text.replace("commitToUser:", "missingCommitToUser:"),
    )).join("\n"),
    /Delivery Outbox static construction boundary drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "const router = createInboundChannelRouter({",
        "const router = createLateBoundInboundRouter({",
      ),
    )).join("\n"),
    /Delivery Outbox static construction boundary drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/channels.ts",
      (text) => `${text}\nvoid registry.connect("unowned", {} as never);`,
    )).join("\n"),
    /Delivery Outbox static construction boundary drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/lossless-data-plane-runtime.ts",
      (text) => `${text}\nfunction bindChannelChallenges(): void {}\n`,
    )).join("\n"),
    /signed-challenge demand boundary drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/lossless-data-plane-composition.ts",
      (text) => text.replace(
        "readonly channelChallenges: ChannelChallengeDeliveryProfile;",
        "readonly channelChallenges: () => ChannelChallengeDeliveryProfile;",
      ),
    )).join("\n"),
    /signed-challenge demand boundary drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => replaceOnce(
        text,
        "() => prepareChannel({",
        "() => retiredPrepareChannel({",
      ),
    )).join("\n"),
    /challenge static composition or physical callback drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/channels.ts",
      (text) => text.replace(
        "await selected.onChallengeAction(action)",
        "await Promise.resolve(action)",
      ),
    )).join("\n"),
    /challenge static composition or physical callback drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/conversation-protocol/runtime.ts",
      (text) => text.replace(
        "readonly #losslessDataPlane: ConversationLosslessDataPlaneTopology;",
        "readonly #losslessDataPlane: ConversationLosslessDataPlaneTopology | undefined;",
      ),
    )).join("\n"),
    /Conversation lossless data-plane required static assembly drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/conversation-protocol/contracts.ts",
      (text) => text.replace(
        'readonly reason: "executor-only";',
        'readonly reason: "optional";',
      ),
    )).join("\n"),
    /Conversation lossless data-plane required static assembly drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/conversation-protocol/runtime.ts",
      (text) => text.replace(
        "  readonly deferredIntentAuthority: DeferredIntentConversationAuthority;",
        "  bindLosslessDataPlane(): void {}\n  readonly deferredIntentAuthority: DeferredIntentConversationAuthority;",
      ),
    )).join("\n"),
    /Conversation lossless data-plane required static assembly drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "conversationLosslessDataPlane.assertComplete();",
        "",
      ),
    )).join("\n"),
    /Conversation lossless data-plane required static assembly drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\ncreateConversationLosslessDataPlaneAssemblyHandle();\n`,
    )).join("\n"),
    /Conversation lossless data-plane required static assembly drifted/u,
  );
  assert.match(
    inspectChannelRuntimeBoundary(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => text.replace(
        'reason: "executor-only",',
        'reason: "anchor",',
      ),
    )).join("\n"),
    /Conversation lossless data-plane required static assembly drifted/u,
  );
});

test("Kernel run input has one finite Envelope owner and both production bindings", async () => {
  const paths = [
    "packages/orchestrator/src/runtime/kernel-run-envelope.ts",
    "packages/orchestrator/src/runtime/session-services.ts",
    "packages/orchestrator/src/runtime/run-context.ts",
    "packages/orchestrator/src/runtime/index.ts",
    "packages/orchestrator/src/subagent/factory.ts",
    "packages/owner-kernel/src/types.ts",
    "packages/runtime-host/src/session-adapter.ts",
    "packages/runtime-host/src/runtime-host.ts",
    "packages/cli/src/serve/agent-job-runtime.ts",
    "packages/cli/src/serve/conversation-assignment-worker.ts",
    ...CONVERSATION_PROTOCOL_CLUSTER_PATHS,
    "packages/cli/src/serve/conversation-executor-dispatch.ts",
    "packages/cli/src/serve/job-assignment-worker.ts",
    "packages/cli/src/serve/execution-scheduler-facade.ts",
    "packages/cli/src/serve/assignment-global-state-ports.ts",
    "packages/cli/src/serve/workscene-runtime-projection.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectKernelRunEnvelopeOwnership(records), []);
  // control 分区是有限精确集：0b27b02c 的阶段回调在集合里，增删都拒
  assertMutationTable(inspectKernelRunEnvelopeOwnership, records, [
    [[["packages/orchestrator/src/runtime/kernel-run-envelope.ts", "    readonly modelProviderPhases?: ModelProviderPhases;\n", ""]],
      /Kernel Run Envelope control field exact-set drifted/],
    [[["packages/orchestrator/src/runtime/kernel-run-envelope.ts", "    readonly modelProviderPhases?: ModelProviderPhases;\n",
      "    readonly modelProviderPhases?: ModelProviderPhases;\n    readonly extraControl?: unknown;\n"]],
      /Kernel Run Envelope control field exact-set drifted/],
  ]);
  assert.deepEqual(
    inspectKernelRunEnvelopeOwnership(mutate(
      "packages/cli/src/serve/execution-scheduler-facade.ts",
      (text) => `${text}\n// catch (error) is not executable code`,
    )),
    [],
  );
  assert.deepEqual(
    inspectKernelRunEnvelopeOwnership(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => replaceExactlyOnce(
        text,
        /async run\(input: KernelRunEnvelope\): Promise<KernelRunCompletion> \{/u,
        "async run(\n      input: KernelRunEnvelope,\n    ): Promise<KernelRunCompletion> {",
        "equivalent-kernel-run-signature-format",
      ).replace(
        "const envelope = captureKernelRunEnvelope(input);",
        "const captured = captureKernelRunEnvelope(input);",
      ).replaceAll(/\benvelope\./gu, "captured."),
    )),
    [],
  );
  assert.match(
    inspectKernelRunEnvelopeOwnership(mutate(
      "packages/orchestrator/src/runtime/kernel-run-envelope.ts",
      (text) => text.replace(
        "readonly observation: {",
        "readonly observation?: {",
      ),
    )).join("\n"),
    /partition is not required, readonly and finite/,
  );
  assert.match(
    inspectKernelRunEnvelopeOwnership(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => `${text}\ninterface RunParams { messages: unknown[] }`,
    )).join("\n"),
    /retired RunParams contract remains/,
  );
  assert.match(
    inspectKernelRunEnvelopeOwnership(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => text.replace(
        "const envelope = captureKernelRunEnvelope(input);",
        "const envelope = input;",
      ),
    )).join("\n"),
    /does not expose one captured Kernel Run Envelope entry/,
  );
  assert.match(
    inspectKernelRunEnvelopeOwnership(mutate(
      "packages/orchestrator/src/runtime/kernel-run-envelope.ts",
      (text) => text.replace(
        "readonly assignmentMutations?: AssignmentMutationPort;",
        "readonly stageScheduleMutation?: AssignmentMutationPort;\n    readonly assignmentMutations?: AssignmentMutationPort;",
      ),
    )).join("\n"),
    /Schedule-specific mutation channel/,
  );
  assert.match(
    inspectKernelRunEnvelopeOwnership(mutate(
      "packages/cli/src/serve/execution-scheduler-facade.ts",
      (text) => text.replaceAll('domain: "global"', 'domain: "session"'),
    )).join("\n"),
    /generic fail-closed mutation port/,
  );
  assert.match(
    inspectKernelRunEnvelopeOwnership(mutate(
      "packages/cli/src/serve/conversation-protocol/turn-execution.ts",
      (text) => text.replace(
        "allowGlobal: this.#authority.globalPublishing",
        "allowGlobal: true",
      ),
    )).join("\n"),
    /generic fail-closed mutation port/,
  );
  assert.match(
    inspectKernelRunEnvelopeOwnership([
      ...records,
      {
        relative: "packages/cli/src/serve/assignment-schedule-stager.ts",
        text: "export function createAssignmentScheduleStager() {}",
      },
    ]).join("\n"),
    /Schedule-specific mutation channel/,
  );
  for (const relative of [
    "packages/runtime-host/src/session-adapter.ts",
    "packages/cli/src/serve/agent-job-runtime.ts",
  ]) {
    assert.match(
      inspectKernelRunEnvelopeOwnership(mutate(
        relative,
        (text) => text.replace("modelInput: {", "messages: {"),
      )).join("\n"),
      /production run binding bypasses/,
    );
  }
  assert.match(
    inspectKernelRunEnvelopeOwnership(mutate(
      "packages/runtime-host/src/runtime-host.ts",
      (text) => `${text}\nvoid assembleSession({} as never);`,
    )).join("\n"),
    /second Kernel assembly path/,
  );
});

test("Kernel run events have one finite owner and explicit two-sided projections", async () => {
  const paths = [
    "packages/orchestrator/src/runtime/kernel-run-event.ts",
    "packages/orchestrator/src/runtime/kernel-run-envelope.ts",
    "packages/runtime-host/src/host-execution.ts",
    "packages/orchestrator/src/runtime/index.ts",
    "packages/runtime-host/src/session-adapter.ts",
    "packages/cli/src/serve/agent-job-runtime.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectKernelRunEventOwnership(records), []);
  for (const [before, after] of [
    ['  | { readonly type: "progress_gap" }', ""],
    ["readonly offset?: number;", "readonly offset: number;"],
    ["readonly reply?: number;", "reply?: number;"],
    ["readonly text: string;", "readonly text?: string;"],
  ]) {
    assert.match(
      inspectKernelRunEventOwnership(mutate(
        "packages/orchestrator/src/runtime/kernel-run-event.ts",
        text => text.replace(before, after),
      )).join("\n"),
      /field exact-set drifted|not readonly/,
    );
  }
  assert.deepEqual(
    inspectKernelRunEventOwnership(mutate(
      "packages/runtime-host/src/host-execution.ts",
      (text) => replaceExactlyOnce(
        text,
        /projectAgentYieldToKernelRunEvent\(event\)/u,
        "projectAgentYieldToKernelRunEvent(\n              /* equivalent formatting */ event,\n            )",
        "equivalent-kernel-event-projector-format",
      ),
    )),
    [],
  );
  assert.match(
    inspectKernelRunEventOwnership(mutate(
      "packages/orchestrator/src/runtime/kernel-run-event.ts",
      (text) => text.replace(
        '  | { readonly type: "thinking_block_start" }\n',
        "",
      ),
    )).join("\n"),
    /variant or field exact-set drifted/,
  );
  assert.match(
    inspectKernelRunEventOwnership(mutate(
      "packages/runtime-host/src/host-execution.ts",
      (text) => text.replace(
        "projectAgentYieldToKernelRunEvent(event)",
        "value",
      ),
    )).join("\n"),
    /Loop to Kernel Event boundary is bypassed/,
  );
  assert.match(
    inspectKernelRunEventOwnership(mutate(
      "packages/runtime-host/src/host-execution.ts",
      (text) => replaceExactlyOnce(
        text,
        /projectAgentYieldToKernelRunEvent\(event\)/u,
        "value /* projectAgentYieldToKernelRunEvent(event) */",
        "comment-only-kernel-event-projector",
      ),
    )).join("\n"),
    /Loop to Kernel Event boundary is bypassed/,
  );
  assert.match(
    inspectKernelRunEventOwnership(mutate(
      "packages/runtime-host/src/host-execution.ts",
      (text) => replaceExactlyOnce(
        text,
        /await envelope\.observation\.onEvent\(projectAgentYieldToKernelRunEvent\(event\)\);/u,
        "void projectAgentYieldToKernelRunEvent(event);\n          await envelope.observation.onEvent(event);",
        "unrelated-kernel-event-projector",
      ),
    )).join("\n"),
    /Loop to Kernel Event boundary is bypassed/,
  );
  assert.match(
    inspectKernelRunEventOwnership(mutate(
      "packages/runtime-host/src/session-adapter.ts",
      (text) => text.replace("toRunEvent(event)", "event"),
    )).join("\n"),
    /product projection is not explicit and exhaustive/,
  );
  assert.match(
    inspectKernelRunEventOwnership(mutate(
      "packages/orchestrator/src/runtime/kernel-run-event.ts",
      (text) => text.replace("  assertKernelRunEvent(event);", ""),
    )).join("\n"),
    /product projection is not explicit and exhaustive/,
  );
  assert.match(
    inspectKernelRunEventOwnership(mutate(
      "packages/cli/src/serve/agent-job-runtime.ts",
      (text) => `${text}\ntype KernelRunEvent = { type: string };`,
    )).join("\n"),
    /second owner/,
  );
  assert.match(
    inspectKernelRunEventOwnership(mutate(
      "packages/orchestrator/src/runtime/kernel-run-event.ts",
      (text) => `${text}\ntype SessionEventProjection = unknown;`,
    )).join("\n"),
    /out-of-band protocol projection share an owner/,
  );
});

test("Kernel terminals have one finite owner, zero-copy artifact transfer and three product projections", async () => {
  const paths = [
    "packages/orchestrator/src/runtime/kernel-terminal.ts",
    "packages/orchestrator/src/runtime/session-services.ts",
    "packages/orchestrator/src/runtime/index.ts",
    "packages/runtime-host/src/session-adapter.ts",
    "packages/cli/src/serve/agent-job-runtime.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectKernelTerminalOwnership(records), []);
  assert.match(
    inspectKernelTerminalOwnership(mutate(
      "packages/orchestrator/src/runtime/kernel-terminal.ts",
      (text) => text.replace(
        "      readonly exitDelayMs?: number;\n",
        "",
      ),
    )).join("\n"),
    /variant or field exact-set drifted/,
  );
  assert.match(
    inspectKernelTerminalOwnership(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => text.replace(
        "projectAgentResultToKernelTerminal(result.agentResult)",
        "value",
      ),
    )).join("\n"),
    /Loop to Kernel Terminal boundary is bypassed/,
  );
  assert.match(
    inspectKernelTerminalOwnership(mutate(
      "packages/orchestrator/src/runtime/kernel-terminal.ts",
      (text) => text.replace(
        "artifacts: Object.freeze({ ...artifacts }),",
        "artifacts: cloneAndFreeze(artifacts),",
      ),
    )).join("\n"),
    /without deep cloning/,
  );
  assert.match(
    inspectKernelTerminalOwnership(mutate(
      "packages/runtime-host/src/session-adapter.ts",
      (text) => text.replace('    case "max_turns":', '    case "turn_limit":'),
    )).join("\n"),
    /product projection is not explicit and exhaustive/,
  );
  assert.match(
    inspectKernelTerminalOwnership(mutate(
      "packages/runtime-host/src/session-adapter.ts",
      (text) => text.replace(
        "newMessages: [...artifacts.newMessages]",
        "newMessages: artifacts.newMessages.map((message) => structuredClone(message))",
      ),
    )).join("\n"),
    /repeats the Kernel artifact object graph/,
  );
  assert.match(
    inspectKernelTerminalOwnership(mutate(
      "packages/cli/src/serve/agent-job-runtime.ts",
      (text) => text.replace("  assertKernelTerminal(terminal);", ""),
    )).join("\n"),
    /product projection is not explicit and exhaustive/,
  );
  assert.match(
    inspectKernelTerminalOwnership(mutate(
      "packages/cli/src/serve/agent-job-runtime.ts",
      (text) => `${text}\ntype KernelTerminal = { reason: string };`,
    )).join("\n"),
    /second owner/,
  );
});

test("Kernel Conformance covers four production bindings and freezes AgentRuntime API", async () => {
  const paths = [
    "packages/orchestrator/src/runtime/session-services.ts",
    "packages/orchestrator/src/runtime/index.ts",
    "packages/runtime-host/src/session-adapter.ts",
    "packages/cli/src/serve/agent-job-runtime.ts",
    "packages/executor/src/runtime-role.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/serve/__tests__/kernel-runtime-conformance.test.ts",
    "packages/cli/src/serve/assembly-lifecycle.ts",
    "packages/cli/src/serve/command.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectKernelConformanceAndAgentRuntimeBudget(records), []);
  assert.match(
    inspectKernelConformanceAndAgentRuntimeBudget(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => replaceExactlyOnce(
        text,
        /runOrchestrationV1: \(/u,
        "runOrchestrationV1?: (",
        "optional-agent-runtime-orchestration",
      ),
    )).join("\n"),
    /public member exact-set drifted/,
  );
  assert.match(
    inspectKernelConformanceAndAgentRuntimeBudget(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => text.replace(
        "export interface AgentRuntime {",
        "export interface AgentRuntime {\n  readonly metadata: unknown;",
      ),
    )).join("\n"),
    /public member exact-set drifted/,
  );
  assert.match(
    inspectKernelConformanceAndAgentRuntimeBudget(mutate(
      "packages/cli/src/serve/__tests__/kernel-runtime-conformance.test.ts",
      (text) => text.replace('    name: "remote Executor assignment",', '    name: "local alias",'),
    )).join("\n"),
    /does not cover the four real production bindings/,
  );
  assert.match(
    inspectKernelConformanceAndAgentRuntimeBudget(mutate(
      "packages/cli/src/serve/__tests__/kernel-runtime-conformance.test.ts",
      (text) => text.replace(
        "createInProcessAssignmentRuntimeFactory(role)",
        "createInProcessRuntimeFactory(role)",
      ),
    )).join("\n"),
    /does not cover the four real production bindings/,
  );
  assert.match(
    inspectKernelConformanceAndAgentRuntimeBudget(mutate(
      "packages/cli/src/serve/__tests__/kernel-runtime-conformance.test.ts",
      (text) => text.replace(
        "expect(binding.cancel(ABORT_REASON)).toBe(true);",
        "expect(binding.cancel(ABORT_REASON)).toBe(false);",
      ),
    )).join("\n"),
    /does not cover the four real production bindings/,
  );
  assert.match(
    inspectKernelConformanceAndAgentRuntimeBudget(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "executor.createInProcessAssignmentRuntimeFactory(role)",
        "executor.createInProcessRuntimeFactory(role)",
      ),
    )).join("\n"),
    /Kernel production binding is missing or duplicated/,
  );
  assert.match(
    inspectKernelConformanceAndAgentRuntimeBudget(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        'lifecycleContributions.acquire("ephemeralRuntime.dispose",',
        'void ("ephemeralRuntime.dispose" &&',
      ),
    )).join("\n"),
    /lacks one typed production lifecycle owner/,
  );
});

test("AgentRuntime keeps one internal security chain behind finite public ports", async () => {
  const paths = [
    "packages/orchestrator/src/runtime/session-services.ts",
    "packages/runtime-host/src/session-adapter.ts",
    "packages/runtime-host/src/runtime-host.ts",
    "packages/cli/src/serve/agent-job-runtime.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectAgentRuntimeSecurityEncapsulation(records), []);
  assert.match(
    inspectAgentRuntimeSecurityEncapsulation(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => text.replace(
        "  readonly confirmationBroker: IConfirmationBroker;",
        "  readonly securityPipeline: SecurityPipeline;\n  readonly confirmationBroker: IConfirmationBroker;",
      ),
    )).join("\n"),
    /exposes a security implementation/,
  );
  assert.match(
    inspectAgentRuntimeSecurityEncapsulation(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => text.replace(
        "\n    confirmationBroker,",
        "\n    permissionStore: permissionStorage,\n    confirmationBroker,",
      ),
    )).join("\n"),
    /returns a security implementation/,
  );
  assert.match(
    inspectAgentRuntimeSecurityEncapsulation(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => text.replace(
        "\n    confirmationBroker,",
        "\n    securityImplementation() { return securityPipeline; },\n    confirmationBroker,",
      ),
    )).join("\n"),
    /returns a security implementation/,
  );
  assert.match(
    inspectAgentRuntimeSecurityEncapsulation(mutate(
      "packages/runtime-host/src/session-adapter.ts",
      (text) => `${text}\nexport const leakedPipeline = (runtime: AgentRuntime) => runtime.securityPipeline;`,
    )).join("\n"),
    /external production code reads AgentRuntime security internals/,
  );
  assert.match(
    inspectAgentRuntimeSecurityEncapsulation(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => text.replace("      securityPipeline,", ""),
    )).join("\n"),
    /internal security chain is no longer single and shared/,
  );
});

test("AgentRuntime keeps workspace resolution internal while Anchor shares one host projection", async () => {
  const paths = [
    "packages/orchestrator/src/runtime/session-services.ts",
    "packages/runtime-host/src/session-adapter.ts",
    "packages/runtime-host/src/runtime-host.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/host-default-workspace.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectAgentRuntimeWorkspaceEncapsulation(records), []);
  assert.match(
    inspectAgentRuntimeWorkspaceEncapsulation(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => text.replace(
        "  readonly confirmationBroker: IConfirmationBroker;",
        "  readonly resolvedWorkspace: ResolvedWorkspace;\n  readonly confirmationBroker: IConfirmationBroker;",
      ),
    )).join("\n"),
    /exposes workspace resolution/,
  );
  assert.match(
    inspectAgentRuntimeWorkspaceEncapsulation(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => text.replace(
        "\n    confirmationBroker,",
        "\n    workspaceMetadata: workspace,\n    confirmationBroker,",
      ),
    )).join("\n"),
    /returns workspace resolution/,
  );
  assert.match(
    inspectAgentRuntimeWorkspaceEncapsulation(mutate(
      "packages/runtime-host/src/session-adapter.ts",
      (text) => `${text}\nexport const leakedWorkspace = (runtime: AgentRuntime) => runtime.resolvedWorkspace;`,
    )).join("\n"),
    /external production code reads AgentRuntime workspace internals/,
  );
  assert.match(
    inspectAgentRuntimeWorkspaceEncapsulation(mutate(
      "packages/cli/src/serve/host-default-workspace.ts",
      (text) => text.replace(
        "resolveWorkspace(configuration, { sessionType })",
        "{ path: configuration.workspace?.root ?? null }",
      ),
    )).join("\n"),
    /authority resolver/,
  );
  assert.match(
    inspectAgentRuntimeWorkspaceEncapsulation(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "hostDefaultWorkspace.hostInfoWorkspace",
        "ephemeralRuntime.resolvedWorkspace.path ?? undefined",
      ),
    )).join("\n"),
    /do not share the one default workspace projection/,
  );
});

test("TurnContext providers are fixed assembly input before every RuntimeHost issuance", async () => {
  const paths = [
    "packages/orchestrator/src/runtime/session-services.ts",
    "packages/runtime-host/src/runtime-host.ts",
    "packages/cli/src/runtime/turn-context-providers.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/serve/session-host.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectTurnContextProviderAssembly(records), []);
  assert.match(
    inspectTurnContextProviderAssembly(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => text.replace(
        "  drainLifecycleDiagnostics(): readonly AgentEventMap[\"lifecycle:warning\"][];",
        "  drainLifecycleDiagnostics(): readonly AgentEventMap[\"lifecycle:warning\"][];\n  registerTurnContextProvider(provider: TurnContextProvider): void;",
      ),
    )).join("\n"),
    /assembly-only|runtime-after-publication/,
  );
  assert.match(
    inspectTurnContextProviderAssembly(mutate(
      "packages/runtime-host/src/runtime-host.ts",
      (text) => text.replace(
        "const turnContextProviders = this.opts.turnContextProviders?.();",
        "const turnContextProviders = undefined;",
      ),
    )).join("\n"),
    /every issuance path/,
  );
  assert.match(
    inspectTurnContextProviderAssembly(mutate(
      "packages/runtime-host/src/runtime-host.ts",
      (text) => text.replace(
        "return this.assemble({ runtimeKind: \"ephemeral\", product: projection });",
        "return assembleSession({} as never);",
      ),
    )).join("\n"),
    /every issuance path/,
  );
  assert.match(
    inspectTurnContextProviderAssembly(mutate(
      "packages/cli/src/runtime/turn-context-providers.ts",
      (text) => text.replace("new SessionSchedule(", "new SessionTasks("),
    )).join("\n"),
    /frozen scheduler\/task-list sequence/,
  );
  assert.match(
    inspectTurnContextProviderAssembly(mutate(
      "packages/cli/src/serve/session-host.ts",
      (text) => text.replace("turnContextProviders: () =>", "providersAfterCreate: () =>"),
    )).join("\n"),
    /one CLI provider assembly factory/,
  );
  assert.match(
    inspectTurnContextProviderAssembly(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => `${text}\nconst turnContextProviders = [\"scheduler\"];`,
    )).join("\n"),
    /ExecutorRuntimeSubstrate/,
  );
  for (const missing of [
    "segmentDeps: createSessionSegmentDeps(live)",
    "decorateRunBus: feedback.decorateRunBus",
    "onSecurityBlocked: feedback.onSecurityBlocked",
    "createBlockedRenderer(writer)",
  ]) {
    assert.match(inspectTurnContextProviderAssembly(mutate(
      "packages/cli/src/serve/session-host.ts", text => {
        assert.ok(text.includes(missing), missing);
        return text.replace(missing, "skipped");
      },
    )).join("\n"), /ExecutorRuntimeSubstrate/);
  }
});

test("Kernel model providers are concrete only at the Host edge", async () => {
  const paths = [
    "packages/orchestrator/src/runtime/kernel-model-provider.ts",
    "packages/orchestrator/src/runtime/kernel-runtime-environment.ts",
    "packages/orchestrator/src/runtime/session-services.ts",
    "packages/orchestrator/src/runtime/index.ts",
    "packages/runtime-host/src/runtime-host.ts",
    "packages/cli/src/runtime/kernel-runtime-bindings.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/serve/session-host.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectKernelProviderDependencyInversion(records), []);
  assert.match(
    inspectKernelProviderDependencyInversion(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => `import { createProviderRoles } from "@zhixing-ai/providers";\n${text}`,
    )).join("\n"),
    /concrete Provider|concrete Provider\/configuration/,
  );
  assert.match(
    inspectKernelProviderDependencyInversion(mutate(
      "packages/runtime-host/src/runtime-host.ts",
      (text) => text.replace(
        "const modelProvider = this.opts.modelProvider.create({",
        "const modelProvider = { roles: {} }; // bypass\n    void ({",
      ),
    )).join("\n"),
    /every runtime through the Host-owned provider factories/,
  );
  assert.match(
    inspectKernelProviderDependencyInversion(mutate(
      "packages/cli/src/runtime/kernel-runtime-bindings.ts",
      (text) => text.replace("createProviderRoles({", "resolveProviderRoles({"),
    )).join("\n"),
    /concrete Provider\/configuration adapter owner/,
  );
  assert.match(
    inspectKernelProviderDependencyInversion(mutate(
      "packages/cli/src/runtime/kernel-runtime-bindings.ts",
      (text) => text.replace(
        /attention: \{\s*optimalMaxTokens: primaryModelCapability\.optimalMaxTokens,\s*riskMaxTokens: primaryModelCapability\.riskMaxTokens,\s*\}/u,
        "attention: primaryModelCapability",
      ),
    )).join("\n"),
    /concrete Provider\/configuration adapter owner/,
  );
  assert.match(
    inspectKernelProviderDependencyInversion(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "this.#host.createJobRuntime({",
        "alternateRuntime.createJobRuntime({",
      ),
    )).join("\n"),
    /Executor production issuance/,
  );
  for (const entry of ["new RuntimeHost(", "const execution = bindHostExecution(", "engineAuthority: execution.authority", "configuration: options.modelConfiguration,"]) {
    assert.match(inspectKernelProviderDependencyInversion(mutate(
      "packages/cli/src/serve/session-host.ts", text => text.replace(entry, "bypass"),
    )).join("\n"), /one concrete Kernel provider edge/);
  }
  for (const entry of ["createExecutorRole", "createAgentJobRuntimePort"]) {
    const broken = mutate("packages/cli/src/serve/command.ts", (text) => {
      const start = text.indexOf(entry + "({");
      assert.ok(start >= 0);
      return text.slice(0, start) + text.slice(start).replace(
        "engineAuthority,", "get engineAuthority() { return runtimeHost.engineAuthority; },",
      );
    });
    assert.match(inspectKernelProviderDependencyInversion(broken).join("\n"), /one concrete Kernel provider edge/);
  }
  assert.match(
    inspectProductionManifest("packages/orchestrator/package.json", {
      dependencies: { "@zhixing-ai/providers": "workspace:*" },
    }).join("\n"),
    /concrete Provider production dependency/,
  );
});

test("Kernel tool implementations are concrete only at the Host edge", async () => {
  const paths = [
    "packages/orchestrator/src/runtime/kernel-tool-implementation.ts",
    "packages/orchestrator/src/runtime/session-services.ts",
    "packages/orchestrator/src/runtime/index.ts",
    "packages/orchestrator/package.json",
    "packages/runtime-host/src/runtime-host.ts",
    "packages/runtime-host/src/host-tools.ts",
    "packages/runtime-host/src/foreground.ts",
    "packages/runtime-host/src/conversation-runtime-projection.ts",
    "packages/cli/src/runtime/kernel-tool-implementation.ts",
    "packages/cli/src/runtime/assignment-skill-adapter.ts",
    "packages/cli/src/serve/application-host.ts",
    "packages/cli/src/serve/role-topology.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/runtime/workspace-command.ts",
    "packages/core/src/conversation/application.ts",
    "packages/core/src/conversation/task-list-state.ts",
    "packages/core/src/conversation/__tests__/task-list-state.test.ts",
    "packages/core/src/workscene/application.ts",
    "packages/tools-builtin/src/task-list.ts",
    "packages/tools-builtin/src/__tests__/task-list.test.ts",
    "packages/tools-builtin/src/index.ts",
    "packages/cli/src/serve/conversation-task-list-application.ts",
    "packages/cli/src/runtime/task-list-stores.ts",
    "packages/cli/src/serve/conversation-storage-infrastructure.ts",
    "packages/cli/src/serve/access-surface.ts",
    "packages/cli/src/runtime/turn-context-providers.ts",
    "packages/cli/src/serve/segment-deps.ts",
    "packages/cli/src/serve/builtin-extra-tools.ts",
    "packages/cli/src/serve/workmode-tools.ts",
    "packages/cli/src/serve/workscene-application-adapter.ts",
    "packages/cli/src/serve/workscene-runtime-projection.ts",
    "packages/cli/src/serve/job-runtime-tool-selection.ts",
    "packages/orchestrator/src/tools/task.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectKernelToolImplementationDependencyInversion(records), []);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/cli/src/serve/workmode-tools.ts",
    text => text + "\nlet writes: AssignmentMutationPort;",
  )).join("\n"), /Workscene tools/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/runtime-host/src/host-tools.ts",
    text => text.replace("entry.inspection.execute(ctx, refuse, authorize)", "entry.inspection.execute(ctx, refuse)"),
  )).join("\n"), /parent controlled-effect chain/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/orchestrator/src/runtime/session-services.ts",
    (text) => `import { BUILTIN_TOOL_FACTORIES } from "@zhixing-ai/tools-builtin";\n${text}`,
  )).join("\n"), /demand-owned Tool port|concrete Tool package/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/orchestrator/src/runtime/kernel-tool-implementation.ts",
    (text) => text.replace(
      "readonly callText: (prompt: string, signal?: AbortSignal) => Promise<string>;",
      "readonly skillMode: SkillMode;",
    ),
  )).join("\n"), /finite, exact and concrete-free/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/runtime-host/src/runtime-host.ts",
    (text) => text.replace(
      "toolImplementation: runtimeTools.implementation,",
      "toolImplementation: fallbackToolImplementation,",
    ),
  )).join("\n"), /RuntimeHost/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/cli/src/serve/executor-role-runtime.ts",
    (text) => text.replace(
      "this.options.createToolImplementation(Object.freeze({",
      "createFallback(Object.freeze({",
    ),
  )).join("\n"), /Executor runtime issuance/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/orchestrator/src/runtime/session-services.ts",
    (text) => `${text}\nconst leakedSkillTools = createAssignmentSkillPorts(artifactStore);`,
  )).join("\n"), /demand-owned Tool port/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/cli/src/serve/workscene-runtime-projection.ts",
    (text) => text.replace(
      '    const product = runtimeProduct(\n      "work",',
      '    const product = runtimeProduct(\n      "main",',
    ),
  )).join("\n"), /Skill main\/work Tool selection/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/tools-builtin/src/task-list.ts",
    (text) => `${text}\nconst assignmentMutations = runContextStorage.getStore();`,
  )).join("\n"), /Conversation-owned command/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/core/src/conversation/task-list-state.ts",
    (text) => text.replace("export class TaskListService", "class TaskListService"),
  )).join("\n"), /task-list state, cache, subscription and Store port/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/tools-builtin/src/task-list.ts",
    (text) => `${text}\nexport interface TaskListStore { load(): Promise<unknown>; }`,
  )).join("\n"), /task-list state, cache, subscription and Store port/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/tools-builtin/src/index.ts",
    (text) => `${text}\nexport { TaskListService } from "./task-list.js";`,
  )).join("\n"), /task-list state, cache, subscription and Store port/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/cli/src/runtime/task-list-stores.ts",
    (text) => text.replace(
      'from "@zhixing-ai/core/conversation/application"',
      'from "@zhixing-ai/tools-builtin"',
    ),
  )).join("\n"), /task-list state, cache, subscription and Store port/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/tools-builtin/src/__tests__/task-list.test.ts",
    (text) => `${text}\nconst leakedStateOwner: TaskListService | TaskListStore = owner;`,
  )).join("\n"), /task-list state, cache, subscription and Store port or direct semantic tests/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/core/src/conversation/__tests__/task-list-state.test.ts",
    (text) => text.replace("service.acceptCommitted(", "service.set("),
  )).join("\n"), /task-list state, cache, subscription and Store port or direct semantic tests/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/cli/src/serve/workmode-tools.ts",
    (text) => `${text}\nconst assignmentMutations = runContextStorage.getStore();`,
  )).join("\n"), /Workscene tools/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/cli/src/serve/executor-role-runtime.ts",
    (text) => `${text}\nthrow new Error("Job requested unavailable tools:");`,
  )).join("\n"), /requested-tool policy/);
  assert.match(inspectKernelToolImplementationDependencyInversion(mutate(
    "packages/runtime-host/src/host-tools.ts",
    (text) => text.replace("security!.inspect(", "independent.inspect("),
  )).join("\n"), /parent controlled-effect chain/);
  assert.match(inspectProductionManifest("packages/orchestrator/package.json", {
    dependencies: { "@zhixing-ai/tools-builtin": "workspace:*" },
  }).join("\n"), /concrete Tool production dependency/);
});

test("Advancement model providers are concrete only at the Host edge", async () => {
  const paths = [
    "packages/orchestrator/src/advancement/model-provider.ts",
    "packages/orchestrator/src/advancement/index.ts",
    "packages/cli/src/runtime/advancement-model-provider.ts",
    "packages/cli/src/serve/advancement-controller.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/local-conversation-owner.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );
  assert.deepEqual(inspectAdvancementProviderDependencyInversion(records), []);
  assert.match(
    inspectAdvancementProviderDependencyInversion(mutate(
      "packages/cli/src/serve/advancement-controller.ts",
      (text) => `import { createProviderRoles } from "@zhixing-ai/providers";\n${text}`,
    )).join("\n"),
    /concrete Provider configuration/,
  );
  assert.match(
    inspectAdvancementProviderDependencyInversion(mutate(
      "packages/cli/src/runtime/advancement-model-provider.ts",
      (text) => text.replace(
        /capability: \{\s*optimalMaxTokens: resolvedAttention\.optimalMaxTokens,\s*riskMaxTokens: resolvedAttention\.riskMaxTokens,\s*\}/u,
        "capability: resolvedAttention",
      ),
    )).join("\n"),
    /finite Advancement Provider projection/,
  );
  assert.match(
    inspectAdvancementProviderDependencyInversion(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => text.replace(
        "readonly advancementModelProvider: AdvancementModelProviderFactory;",
        "readonly config: ZhixingConfig;",
      ),
    )).join("\n"),
    /production roots/,
  );
});

test("runtime secrets cross the Host boundary only as frozen purpose projections", async () => {
  const paths = [
    "packages/cli/src/runtime/runtime-secret-projections.ts",
    "packages/cli/src/runtime/startup-application.ts",
    "packages/cli/src/serve/role-topology.ts",
    "packages/cli/src/serve/application-host.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/runtime/workspace-command.ts",
    "packages/cli/src/serve/executor-readiness.ts",
    "packages/cli/src/serve/credential-rotation-publication.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectRuntimeSecretProjectionBoundary(records), []);
  assert.match(
    inspectRuntimeSecretProjectionBoundary(mutate(
      "packages/cli/src/runtime/runtime-secret-projections.ts",
      (text) => text.replace(
        "...(mcp === undefined ? {} : { mcp }),\n    }),\n    credentialRotationCredentials:",
        "...(mcp === undefined ? {} : { mcp }),\n      ...(channels === undefined ? {} : { channels }),\n    }),\n    credentialRotationCredentials:",
      ),
    )).join("\n"),
    /purpose exact-set/,
  );
  assert.match(
    inspectRuntimeSecretProjectionBoundary(mutate(
      "packages/cli/src/runtime/runtime-secret-projections.ts",
      (text) => text.replace("deepFreeze(structuredClone(value))", "value"),
    )).join("\n"),
    /frozen purpose exact-set/,
  );
  assert.match(
    inspectRuntimeSecretProjectionBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nconst leaked = bootstrap.startup.credentials;`,
    )).join("\n"),
    /Anchor role reconstructs or consumes aggregate credentials/,
  );
  assert.match(
    inspectRuntimeSecretProjectionBoundary(mutate(
      "packages/cli/src/serve/role-topology.ts",
      (text) => text.replace(
        "readonly credentialExposureCredentials: CredentialExposureSecretProjection;\n}",
        "readonly credentialExposureCredentials: CredentialExposureSecretProjection;\n  readonly channelCredentials: ChannelCredentialProjection;\n}",
      ),
    )).join("\n"),
    /topology isolation/,
  );
  assert.match(
    inspectRuntimeSecretProjectionBoundary(mutate(
      "packages/cli/src/serve/role-topology.ts",
      (text) => text.replace(
        "readonly credentialGeneration: string | null;",
        "readonly startup: StartupCheckResult;\n  readonly credentialGeneration: string | null;",
      ),
    )).join("\n"),
    /topology isolation/,
  );
});

test("validated configuration crosses composition roots as finite frozen projections", async () => {
  const paths = [
    "packages/cli/src/runtime/runtime-configuration-snapshot.ts",
    "packages/cli/src/runtime/runtime-configuration-projections.ts",
    "packages/cli/src/runtime/runtime-configuration-provider.ts",
    "packages/cli/src/runtime/repl-local-view.ts",
    "packages/cli/src/runtime/surface-core-host-link.ts",
    "packages/cli/src/terminal/application.ts",
    "packages/cli/src/text-session.ts",
    "packages/cli/src/terminal/information-commands.ts",
    "packages/cli/src/runtime/server-status-presentation.ts",
    "packages/cli/src/runtime/startup-application.ts",
    "packages/cli/src/serve/role-topology.ts",
    "packages/cli/src/serve/application-host.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/runtime/workspace-command.ts",
    "packages/cli/src/serve/access-surface.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/runtime/kernel-runtime-bindings.ts",
    "packages/cli/src/runtime/advancement-model-provider.ts",
    "packages/cli/src/serve/host-default-workspace.ts",
    "packages/cli/src/serve/trust-administration-adapter.ts",
    "packages/cli/src/serve/credential-rotation-publication.ts",
    "packages/cli/src/serve/local-configuration-application.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectRuntimeConfigurationProjectionBoundary(records), []);
  assert.match(
    inspectRuntimeConfigurationProjectionBoundary(mutate(
      "packages/cli/src/runtime/runtime-configuration-snapshot.ts",
      (text) => text.replace("structuredClone(configuration)", "configuration"),
    )).join("\n"),
    /uniquely cloned, branded and deeply frozen/,
  );
  assert.match(
    inspectRuntimeConfigurationProjectionBoundary(mutate(
      "packages/cli/src/runtime/startup-application.ts",
      (text) => text.replace(
        "runtimeConfiguration: RuntimeConfigurationSnapshot;",
        "config: ZhixingConfig;",
      ),
    )).join("\n"),
    /StartupCheckResult\.ready/,
  );
  assert.match(
    inspectRuntimeConfigurationProjectionBoundary(mutate(
      "packages/cli/src/runtime/runtime-configuration-projections.ts",
      (text) => text.replace(
        "const MCP_KEYS = [\"mcp\", \"network\"] as const;",
        "const MCP_KEYS = [\"mcp\", \"network\", \"agent\"] as const;",
      ),
    )).join("\n"),
    /MCP_KEYS: runtime configuration purpose exact-set drifted/,
  );
  assert.match(
    inspectRuntimeConfigurationProjectionBoundary(mutate(
      "packages/cli/src/runtime/runtime-configuration-projections.ts",
      (text) => text.replace(
        "structuredClone(configuration[key])",
        "configuration[key]",
      ),
    )).join("\n"),
    /purposes are not uniquely cloned/,
  );
  assert.match(
    inspectRuntimeConfigurationProjectionBoundary(mutate(
      "packages/cli/src/serve/application-host.ts",
      (text) => `${text}\nconst reloaded = loadConfig();`,
    )).join("\n"),
    /ApplicationHost does not perform/,
  );
  assert.match(
    inspectRuntimeConfigurationProjectionBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nconst leaked = bootstrap.config;`,
    )).join("\n"),
    /Anchor role can still consume/,
  );
  assert.match(
    inspectRuntimeConfigurationProjectionBoundary(mutate(
      "packages/cli/src/serve/role-topology.ts",
      (text) => text.replace(
        "readonly modelConfiguration: RuntimeModelConfigurationProjection;",
        "readonly config: ZhixingConfig;",
      ),
    )).join("\n"),
    /role bootstrap exposes an aggregate configuration path/,
  );
  assert.match(
    inspectRuntimeConfigurationProjectionBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "readonly channelConfiguration: RuntimeChannelConfigurationProjection;",
        "readonly config: ZhixingConfig;",
      ),
    )).join("\n"),
    /Anchor surfaces can still consume/,
  );
  assert.match(
    inspectRuntimeConfigurationProjectionBoundary(mutate(
      "packages/cli/src/serve/trust-administration-adapter.ts",
      (text) => replaceOnce(text,
        "readonly repository: TrustAdministrationRepository;",
        "readonly repository: TrustAdministrationRepository;\n  readonly config: ZhixingConfig;",
      ),
    )).join("\n"),
    /Trust Administration edge can still consume or reconstruct aggregate configuration/,
  );
  assert.match(
    inspectRuntimeConfigurationProjectionBoundary(mutate(
      "packages/cli/src/runtime/repl-local-view.ts",
      (text) => `${text}\nconst leaked = loadConfig();`,
    )).join("\n"),
    /REPL Surface regained|ordinary runtime Surface owns/,
  );
  assert.match(
    inspectRuntimeConfigurationProjectionBoundary(mutate(
      "packages/cli/src/runtime/surface-core-host-link.ts",
      (text) => `${text}\nconst leaked = loadConfig();`,
    )).join("\n"),
    /current-anchor Surface link bypasses|ordinary runtime Surface owns/,
  );
  assert.match(
    inspectRuntimeConfigurationProjectionBoundary(mutate(
      "packages/cli/src/runtime/runtime-configuration-provider.ts",
      (text) => text.replace(
        "return project(options).topology;",
        "return loadConfiguration(options);",
      ),
    )).join("\n"),
    /Configuration Provider does not publish only finite frozen Surface projections/,
  );
  for (const [relative, pattern] of [
    ["packages/cli/src/terminal/application.ts", /getPrimaryModel: \(\) => this\.#localView\.primaryModel/u],
    ["packages/cli/src/text-session.ts", /getPrimaryModel: \(\) => local\.primaryModel/u],
  ]) assert.match(inspectRuntimeConfigurationProjectionBoundary(mutate(relative, text => replaceExactlyOnce(
    text, pattern, "getPrimaryModel: () => loadConfig()", `${relative}: finite model projection`,
  ))).join("\n"), /Surface regained a raw or aggregate configuration path/);
  // 配置写入 helper 只在类型里引用 loadConfig 不算持有加载器；一旦调用就拒。
  const roleConfiguration = {
    relative: "packages/cli/src/serve/local-role-configuration.ts",
    text: await readFile("packages/cli/src/serve/local-role-configuration.ts", "utf8"),
  };
  assert.deepEqual(
    inspectRuntimeConfigurationProjectionBoundary([...records, roleConfiguration]),
    inspectRuntimeConfigurationProjectionBoundary(records),
  );
  // 受限的是导入的加载能力，不是拼写：别名、命名空间、动态导入（解构或整模块）后的调用都算持有；
  // 别名只作类型引用不算。
  const loadedConfigType = "type LoadedConfig = ReturnType<typeof loadConfig>;";
  const aliasImport = (text) => replaceOnce(
    replaceOnce(text, "import { loadConfig, writeConfig }", "import { loadConfig as readConfiguration, writeConfig }"),
    "typeof loadConfig",
    "typeof readConfiguration",
  );
  for (const transform of [
    (text) => replaceOnce(text, loadedConfigType, `${loadedConfigType}\nexport const loadNow = () => loadConfig();`),
    (text) => `${aliasImport(text)}\nexport async function unintendedLoad() { return readConfiguration(); }\n`,
    (text) => `${text}\nimport * as providerModule from "@zhixing-ai/providers";\nexport const viaNamespace = () => providerModule.loadConfig();\n`,
    (text) => `${text}\nexport async function viaDynamic() { const { loadConfig: read } = await import("@zhixing-ai/providers"); return read(); }\n`,
    (text) => `${text}\nexport async function viaModule() { const providerModule = await import("@zhixing-ai/providers"); return providerModule.loadConfig(); }\n`,
  ]) {
    assert.match(
      inspectRuntimeConfigurationProjectionBoundary([...records, { ...roleConfiguration, text: transform(roleConfiguration.text) }]).join("\n"),
      /local-role-configuration\.ts: ordinary runtime Surface owns a configuration loader/,
    );
  }
  assert.deepEqual(
    inspectRuntimeConfigurationProjectionBoundary([...records, { ...roleConfiguration, text: aliasImport(roleConfiguration.text) }]),
    inspectRuntimeConfigurationProjectionBoundary(records),
  );
});

test("Anchor tool and MCP projection is outside the one generic RuntimeHost issuance", async () => {
  const paths = [
    "packages/orchestrator/src/runtime/system-prompt.ts",
    "packages/orchestrator/src/profile/default-profiles.ts",
    "packages/orchestrator/src/profile/index.ts",
    "packages/cli/src/serve/workscene-agent-guidance.ts",
    "packages/runtime-host/src/runtime-host.ts",
    "packages/runtime-host/src/conversation-runtime-projection.ts",
    "packages/orchestrator/src/runtime/session-services.ts",
    "packages/cli/src/serve/builtin-extra-tools.ts",
    "packages/cli/src/serve/segment-deps.ts",
    "packages/cli/src/serve/workmode-tools.ts",
    "packages/cli/src/serve/workscene-port.ts",
    "packages/cli/src/serve/execution-scheduler-facade.ts",
    "packages/cli/src/serve/workscene-runtime-projection.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectWorksceneRuntimeProjectionBoundary(records), []);
  // 各模式投影的出口恰为一组：多出口或缺模式都拒，属性换序不影响
  const projectionProduct = "packages/cli/src/serve/workscene-runtime-projection.ts";
  assertMutationTable(inspectWorksceneRuntimeProjectionBoundary, records, [
    [[[projectionProduct, "    jobCapabilities,\n    capabilityCatalog:", "    jobCapabilities,\n    audit: () => undefined,\n    capabilityCatalog:"]],
      /Workscene product owner projection or capability exact-set drifted/],
    [[[projectionProduct, "    ephemeral,\n    job,\n", "    job,\n"]], /Workscene product owner projection or capability exact-set drifted/],
  ], [
    [[projectionProduct, "    main,\n    scene,\n    ephemeral,\n", "    scene,\n    main,\n    ephemeral,\n"]],
  ]);
  for (const [relative, transform] of [
    ["packages/orchestrator/src/runtime/system-prompt.ts", (text) => `${text}\nfunction renamedPolicy(tools) { return tools.some(t => t.name === "workmode_enter") ? "scene policy" : null; }`],
    ["packages/orchestrator/src/profile/default-profiles.ts", (text) => `${text}\nconst renamedProfile = { instructions: "Call workmode_exit when done" };`],
    ["packages/orchestrator/src/profile/index.ts", (text) => `${text}\nexport { powerProfile as sceneProfile } from "./default-profiles.js";`],
    ["packages/cli/src/serve/workmode-tools.ts", (text) => text.replace("name: WORKSCENE_PRODUCT_TOOL_IDS.enter,", "name: WORKSCENE_PRODUCT_TOOL_IDS.enter,\n    systemPromptGuidance: WORKING_MODE_TEXT,")],
    ["packages/cli/src/serve/executor-role-runtime.ts", (text) => text.replace('import { powerProfile } from "./workscene-agent-guidance.js"', 'import { powerProfile } from "@zhixing-ai/orchestrator/profile"')],
  ]) {
    assert.match(inspectWorksceneRuntimeProjectionBoundary(mutate(relative, transform)).join("\n"), /guidance must be product-owned/u);
  }
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/runtime-host/src/runtime-host.ts",
      (text) => `${text}\nconst worksceneDirectory = {};`,
    )).join("\n"),
    /RuntimeHost still owns/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/runtime-host/src/runtime-host.ts",
      (text) => text.replace("assertConversationRuntimeProjection(projection);", ""),
    )).join("\n"),
    /can bypass Workscene product projection/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/runtime-host/src/runtime-host.ts",
      (text) => text.replace("assertRuntimeProductProjection(projection);", ""),
    )).join("\n"),
    /can bypass Workscene product projection/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/runtime-host/src/runtime-host.ts",
      (text) => text.replace(
        "assertKernelWindowPromptProjectionPort(options.windowPrompt);",
        "",
      ),
    )).join("\n"),
    /can bypass Workscene product projection/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/runtime-host/src/conversation-runtime-projection.ts",
      (text) => `${text}\nconst sceneId = "host-owned";`,
    )).join("\n"),
    /generic conversation projection/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => `${text}\nconst sceneId = "kernel-owned";`,
    )).join("\n"),
    /Kernel assembly still interprets Workscene product identity/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/cli/src/serve/builtin-extra-tools.ts",
      (text) => text.replace(
        "scheduler: () => SchedulerFacade;",
        "scheduler: () => SchedulerFacade;\n  spec?: { kind: \"workscene\" };",
      ),
    )).join("\n"),
    /still selects Workscene product tools/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/runtime-host/src/runtime-host.ts",
      (text) => `${text}\nconst mcpHub = { catalog() { return []; } };`,
    )).join("\n"),
    /still owns Anchor Schedule, Task or MCP assembly/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary([
      ...records,
      {
        relative: "packages/runtime-host/src/workscene-port.ts",
        text: "export interface WorksceneToolDirectory {}",
      },
    ]).join("\n"),
    /retained a product implementation or consumer path/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nimport "@zhixing-ai/runtime-host/workmode-tools";`,
    )).join("\n"),
    /retained a product implementation or consumer path/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/runtime-host/src/conversation-runtime-projection.ts",
      (text) => text.replace("assertRuntimeToolProjection(input.runtimeTools);", ""),
    )).join("\n"),
    /finite, immutable and fail closed/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/cli/src/serve/workscene-runtime-projection.ts",
      (text) => text.replace(
        "    createWorksceneListTool(application, workscenes),",
        "",
      ),
    )).join("\n"),
    /capability exact-set drifted/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "capabilities: () => anchorRuntimeProjections.jobCapabilities()",
        "capabilities: runtimeHost.capabilityCatalog()",
      ),
    )).join("\n"),
    /production graph/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nvoid runtimeHost.createWorksceneRuntime({} as never);`,
    )).join("\n"),
    /production graph|retired Workscene RuntimeHost entry/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace("anchorRuntimeProjections.ephemeral()", "{} as never"),
    )).join("\n"),
    /production graph/,
  );
  assert.match(
    inspectWorksceneRuntimeProjectionBoundary(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => `${text}\nvoid createAnchorRuntimeProjectionAssembly;`,
    )).join("\n"),
    /ExecutorRuntimeSubstrate/,
  );
  // job 投影只经唯一 owner，实参按 create 回调参数的职责位置：第 0 位 instruction、第 2 位 capabilities、
  // 可选第 3 位 workspaceBinding（?? null）、可选第 4 位 modelSelection；结果须展开进 createJobRuntime。局部名与参数名不是义务。
  const jobProjection = "anchorRuntimeProjections.job(instruction, capabilities, workspaceBinding ?? null, modelSelection)";
  const projectionFailure = /Anchor production graph does not use the one Workscene projection owner/;
  for (const [from, to] of [
    [jobProjection, "anchorRuntimeProjections.job(instruction, capabilities, workspaceBinding ?? null, extra)"],
    [jobProjection, "anchorRuntimeProjections.job(instruction, capabilities, otherBinding, modelSelection)"],
    [jobProjection, "anchorRuntimeProjections.job(instruction, capabilities, workspaceBinding ?? defaultBinding, modelSelection)"],
    [jobProjection, `${jobProjection};\n          const second = anchorRuntimeProjections.job(instruction, capabilities)`],
    [jobProjection, "anchorRuntimeProjections.job(capabilities, instruction, workspaceBinding ?? null, modelSelection)"],
    [jobProjection, "anchorRuntimeProjections.job(instruction, confirmationBroker, workspaceBinding ?? null, modelSelection)"],
    ["            ...projection,\n", "            ...otherProjection,\n"],
  ]) {
    assert.match(
      inspectWorksceneRuntimeProjectionBoundary(mutate(
        "packages/cli/src/serve/command.ts",
        (text) => replaceOnce(text, from, to),
      )).join("\n"),
      projectionFailure,
    );
  }
  const jobCallbackHead =
    "        create: async (instruction, confirmationBroker, capabilities, workspaceBinding, modelSelection) => {\n" +
    "          await modelRuntimePort.ensureFreshBeforeAdmission();\n" +
    `          const projection = ${jobProjection};\n` +
    "          return runtimeHost.createJobRuntime({\n            confirmationBroker,\n            ...projection,\n";
  for (const transform of [
    (text) => replaceOnce(text, jobProjection, "anchorRuntimeProjections.job(instruction, capabilities)"),
    (text) => replaceOnce(text, jobProjection, "anchorRuntimeProjections.job(instruction, capabilities, workspaceBinding)"),
    (text) => replaceOnce(text, jobCallbackHead, jobCallbackHead.replaceAll(/\bprojection\b/gu, "runtimeProjection")),
    (text) => replaceOnce(text, jobCallbackHead, jobCallbackHead
      .replace("(instruction, confirmationBroker, capabilities, workspaceBinding, modelSelection) =>", "(jobInstruction, broker, jobCapabilities, binding, selection) =>")
      .replace(jobProjection, "anchorRuntimeProjections.job(jobInstruction, jobCapabilities, binding ?? null, selection)")
      .replace("            confirmationBroker,\n", "            confirmationBroker: broker,\n")),
  ]) {
    assert.deepEqual(
      inspectWorksceneRuntimeProjectionBoundary(mutate("packages/cli/src/serve/command.ts", transform)),
      inspectWorksceneRuntimeProjectionBoundary(records),
    );
  }
});

test("MCP runtime consumers use finite demand-owned ports behind one Host adapter", async () => {
  const paths = [
    "packages/cli/src/runtime/mcp-runtime-ports.ts",
    "packages/cli/src/runtime/mcp-runtime-adapter.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/access-surface.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/builtin-extra-tools.ts",
    "packages/cli/src/serve/workscene-runtime-projection.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/runtime/workspace-command.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectMcpRuntimeBoundary(records), []);
  assert.match(
    inspectMcpRuntimeBoundary(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => `${text}\nconst leaked = createMcpHub([]);`,
    )).join("\n"),
    /concrete Hub\/catalog\/mapping leaked/,
  );
  assert.match(
    inspectMcpRuntimeBoundary(mutate(
      "packages/cli/src/serve/workscene-runtime-projection.ts",
      (text) => text.replaceAll("const mcp = input.mcpTools.snapshot();", "const mcp = { tools: [], serverIds: [] };"),
    )).join("\n"),
    /bypasses the finite MCP runtime ports/,
  );
  assert.match(
    inspectMcpRuntimeBoundary(mutate(
      "packages/cli/src/runtime/mcp-runtime-ports.ts",
      (text) => `${text}\nexport interface LeakedHub { hub: McpHub; }`,
    )).join("\n"),
    /not finite or leak the concrete implementation/,
  );
  assert.match(
    inspectMcpRuntimeBoundary(mutate(
      "packages/cli/src/serve/builtin-extra-tools.ts",
      (text) => `${text}\nconst mcpHub = { catalog() { return []; } };`,
    )).join("\n"),
    /regained catalog\/configuration ownership/,
  );
});

test("MCP management consumes finite status, probe and discovery contracts behind one Host adapter", async () => {
  const paths = [
    "packages/core/src/mcp-management/ports.ts",
    "packages/core/src/mcp-management/application.ts",
    "packages/cli/src/serve/mcp-tools.ts",
    "packages/cli/src/runtime/mcp-management-adapter.ts",
    "packages/cli/src/runtime/mcp-config.ts",
    "packages/cli/src/runtime/mcp-runtime-adapter.ts",
    "packages/cli/src/runtime/mcp-probe-request.ts",
    "packages/core/src/mcp-management/setup.ts",
    "packages/core/src/mcp-management/discovery.ts",
    "packages/cli/src/config-editor/types.ts",
    "packages/cli/src/config-editor/model/mcp.ts",
    "packages/cli/src/config-editor/sections/mcp.ts",
    "packages/cli/src/runtime/configuration-application.ts",
    "packages/cli/src/terminal/application.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );

  assert.deepEqual(inspectMcpManagementBoundary(records), []);
  // 具体 MCP 导入只在 4 个 CLI 基础设施适配器（9b37de45 新增受管探测请求）
  assertMutationTable(inspectMcpManagementBoundary, records, [
    [[["packages/cli/src/serve/mcp-tools.ts", (text) => `import { probeServer } from "@zhixing-ai/mcp";\n${text}`]],
      /Concrete MCP imports escaped the finite CLI infrastructure adapters/],
  ]);
  assert.match(
    inspectMcpManagementBoundary(mutate(
      "packages/core/src/mcp-management/ports.ts",
      (text) => `${text}\nexport interface Leak { spec: McpServerSpec }`,
    )).join("\n"),
    /not finite or leaks infrastructure types/,
  );
  assert.match(
    inspectMcpManagementBoundary(mutate(
      "packages/cli/src/config-editor/model/mcp.ts",
      (text) => `${text}\nconst leaked = probeServer;`,
    )).join("\n"),
    /regained concrete MCP ownership/,
  );
  assert.match(
    inspectMcpManagementBoundary(mutate(
      "packages/core/src/mcp-management/setup.ts",
      (text) => text.replace("probe.probe({", "probeServer(toServerSpec("),
    )).join("\n"),
    /regained concrete MCP ownership|bypasses its finite adapter/,
  );
  assert.match(
    inspectMcpManagementBoundary(mutate(
      "packages/cli/src/runtime/mcp-management-adapter.ts",
      (text) => text.replace("{ ...draft.credentials }", "{}"),
    )).join("\n"),
    /does not own status decoding, spec conversion, probe and discovery/,
  );
  assert.match(
    inspectMcpManagementBoundary(mutate(
      "packages/cli/src/runtime/configuration-application.ts",
      (text) => `${text}\nvoid hub.applyConfig([]);`,
    )).join("\n"),
    /hot-applies config/,
  );
  assert.match(
    inspectMcpManagementBoundary(mutate(
      "packages/cli/src/config-editor/sections/mcp.ts",
      (text) => `import type { McpServerStatus } from "@zhixing-ai/mcp";\n${text}`,
    )).join("\n"),
    /regained concrete MCP ownership|Concrete MCP imports escaped/,
  );
});

test("Workspace Administration CRUD, reset, durable lifecycle and result delivery have one domain application boundary", async () => {
  const paths = [
    "packages/core/src/environment/workspace-administration.ts",
    "packages/core/src/environment/index.ts",
    "packages/cli/src/runtime/local-workspace-management-host.ts",
    "packages/cli/src/runtime/local-workspace-operation-outbox.ts",
    "packages/cli/src/runtime/local-workspace-durable-lifecycle-adapter.ts",
    "packages/cli/src/runtime/local-workspace-bootstrap.ts",
    "packages/cli/src/runtime/local-workspace-control.ts",
    "packages/cli/src/runtime/workspace-command.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/terminal/application.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  assert.deepEqual(inspectWorkspaceAdministrationOwnership(records), []);
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative
      ? { ...record, text: transform(record.text) }
      : record
  );
  // 领域应用不得以任何模块加载形式依赖 CLI 包 zhixing；同名普通字符串不是依赖。
  for (const dependency of [
    'import "zhixing";',
    'const cli = require("zhixing/dist/index.js");',
    'export type { Cli } from "zhixing";',
    'void import("zhixing");',
  ]) {
    assert.match(
      inspectWorkspaceAdministrationOwnership(mutate(
        "packages/core/src/environment/workspace-administration.ts",
        (text) => `${text}\n${dependency}`,
      )).join("\n"),
      /uniquely own CRUD/,
      dependency,
    );
  }
  assert.deepEqual(inspectWorkspaceAdministrationOwnership(mutate(
    "packages/core/src/environment/workspace-administration.ts",
    (text) => `${text}\nconst productCommand = "zhixing"; // repo/zhixing/packages`,
  )), []);

  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/local-workspace-management-host.ts",
      (text) => `${text}\nclass LocalWorkspaceFacade {}`,
    )).join("\n"),
    /second durable\/result-delivery lifecycle owner/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/core/src/environment/workspace-administration.ts",
      (text) => text.replace(
        "class WorkspaceAdministrationBusinessError",
        "class WorkspaceAdministrationPolicyError",
      ),
    )).join("\n"),
    /uniquely own CRUD/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/core/src/environment/index.ts",
      (text) => `${text}\nexport * from \"./workspace-administration.js\";`,
    )).join("\n"),
    /leaked through the environment source barrel/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/workspace-command.ts",
      (text) => `${text}\nconst selected = views.filter(({ name }) => name === sceneName);`,
    )).join("\n"),
    /still interprets Workspace Administration facts/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership([
      ...records,
      {
        relative: "packages/cli/src/runtime/local-workspace-recovery.ts",
        text: "export class LocalWorkspaceRecovery {}",
      },
    ]).join("\n"),
    /second durable\/result-delivery lifecycle owner/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/core/src/environment/workspace-administration.ts",
      (text) => text.replace("this.#recovery.beginReset(", "this.#recovery.prepareReset("),
    )).join("\n"),
    /uniquely own CRUD, reset, durable lifecycle and result delivery/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/local-workspace-management-host.ts",
      (text) => `${text}\nconst requestNonce = "host-owned-reset";`,
    )).join("\n"),
    /second durable\/result-delivery lifecycle owner/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/workspace-command.ts",
      (text) => `${text}\nconst WORKSPACE_CATALOG_RESET_IMPACT = "CLI-owned";`,
    )).join("\n"),
    /still interprets Workspace Administration facts or reset impact/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => text.replace(
        "createExecutorLocalWorkspaceHost({",
        "createOtherWorkspaceHost({",
      ),
    )).join("\n"),
    /three production roots/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/local-workspace-management-host.ts",
      (text) => text.replace(
        "return this.#lifecycle.pending(request.afterSeq);",
        "return this.#delivery.pending(request.afterSeq, 64);",
      ),
    )).join("\n"),
    /second durable\/result-delivery lifecycle owner/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/core/src/environment/workspace-administration.ts",
      (text) => text.replace(
        'readonly kind: "current"',
        'readonly kind: "lost-current-claim"',
      ),
    )).join("\n"),
    /does not uniquely own CRUD/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/core/src/environment/workspace-administration.ts",
      (text) => text.replace(
        "toView(await this.#bindingByName(displayName, control))",
        "toView((await this.#admin.list(control))[0])",
      ),
    )).join("\n"),
    /uniquely own CRUD/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/workspace-command.ts",
      (text) => text.replace(
        "created.workspace.workspaceBindingRevision",
        "created.scene.workspace?.workspaceBindingRevision",
      ),
    )).join("\n"),
    /still interprets Workspace Administration facts/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/workspace-command.ts",
      (text) => text.replace(
        "workspace: await workspace.viewByName(sceneName)",
        "workspace: (await workspace.list())[0]",
      ),
    )).join("\n"),
    /still interprets Workspace Administration facts/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/workspace-command.ts",
      (text) => text.replace(
        "deviceId: authorization.deviceId,",
        "...authorization,",
      ),
    )).join("\n"),
    /still interprets Workspace Administration facts/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/local-workspace-operation-outbox.ts",
      (text) => `${text}\ntype LocalWorkspaceWriteOperation = { kind: string };`,
    )).join("\n"),
    /outbox redefines the domain contract/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/local-workspace-management-host.ts",
      (text) => replaceOnce(
        text,
        "return retryMaintenanceAdmission(() => this.#lifecycle.acknowledge(request), options);",
        "return this.#lifecycle.acknowledge(request);",
      ),
    )).join("\n"),
    /second durable\/result-delivery lifecycle owner/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/local-workspace-management-host.ts",
      (text) => text.replace(
        "this.#lifecycle.prepare(request.input)",
        "this.#applications.create(request.input)",
      ),
    )).join("\n"),
    /second durable\/result-delivery lifecycle owner/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/core/src/environment/workspace-administration.ts",
      (text) => text.replace(
        "class WorkspaceAdministrationDurableLifecycleApplicationService",
        "class WorkspaceAdministrationDurableMechanismService",
      ),
    )).join("\n"),
    /uniquely own CRUD/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/local-workspace-management-host.ts",
      (text) => `${text}\nfunction #drainLoop() {}`,
    )).join("\n"),
    /second durable\/result-delivery lifecycle owner/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/local-workspace-durable-lifecycle-adapter.ts",
      (text) => `${text}\nsetTimeout(() => undefined, 50);`,
    )).join("\n"),
    /finite infrastructure-failure projection/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/local-workspace-operation-outbox.ts",
      (text) => text.replace(
        'recoveryOwner: "WorkspaceAdministrationDurableLifecycleApplicationService"',
        'recoveryOwner: "LocalWorkspaceManagementHost"',
      ),
    )).join("\n"),
    /owns lifecycle admission and settlement decisions/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/workspace-command.ts",
      (text) => text.replace(
        "workspaceAdministrationOperationTarget(operation.input)",
        "operation.input.kind",
      ),
    )).join("\n"),
    /still interprets Workspace Administration facts/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/local-workspace-control.ts",
      (text) => `import type { ExecutorResourceGovernor } from "@zhixing-ai/executor";\n${text}`,
    )).join("\n"),
    /resource admission escaped its required finite Host projection/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/local-workspace-management-host.ts",
      (text) => text.replace(
        "readonly resources: Pick<",
        "readonly resources?: Pick<",
      ),
    )).join("\n"),
    /resource admission escaped its required finite Host projection/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "resources: authorityRuntime.executorResourceGovernor,",
        "resources: authorityRuntime.resourceGovernor,",
      ),
    )).join("\n"),
    /Workspace resource port must be projected once/,
  );
  assert.match(
    inspectWorkspaceAdministrationOwnership(mutate(
      "packages/cli/src/runtime/workspace-command.ts",
      (text) => `${text}\nnew ExecutorWorkspaceAdministrationControl({});`,
    )).join("\n"),
    /resource admission escaped its required finite Host projection/,
  );
  // 第 4 组：资源准入端口恰为 4 个 Pick 成员加 reclaimExpired；成员顺序与引号不影响，多成员或多方法都拒。
  const workspaceControl = "packages/cli/src/runtime/local-workspace-control.ts";
  const managementHost = "packages/cli/src/runtime/local-workspace-management-host.ts";
  const resourceMembers = '"acquireRoot" | "settle" | "release" | "inspectImmediateRoot"';
  const finiteFailure = /Workspace resource admission escaped its required finite Host projection/;
  const hostResources = `    readonly resources: Pick<\n      ResourceReservationPort,\n      ${resourceMembers}\n    > & { reclaimExpired(): Promise<number> };\n`;
  assertMutationTable(inspectWorkspaceAdministrationOwnership, records, [
    [[[workspaceControl, resourceMembers, `${resourceMembers} | "reserve"`]], finiteFailure],
    [[[workspaceControl, "> & { reclaimExpired(): Promise<number> };",
      "> & { reclaimExpired(): Promise<number>; drainAll(): Promise<void> };"]], finiteFailure],
    // 有限类型还在、只是没被实际消费：构造参数或私有字段放宽、字段取自别的对象、Host 入参放宽或传了别的资源
    [[[workspaceControl, "    readonly resources: ControlResources;\n  }) {",
      "    readonly resources: ResourceReservationPort & { reclaimExpired(): Promise<number> };\n  }) {"]], finiteFailure],
    [[[workspaceControl, "  readonly #resources: ControlResources;", "  readonly #resources: ResourceReservationPort;"]], finiteFailure],
    [[[workspaceControl, "this.#resources = input.resources;", "this.#resources = wideInput.resources;"]], finiteFailure],
    [[[managementHost, hostResources, "    readonly resources: ResourceReservationPort & { reclaimExpired(): Promise<number> };\n"],
      [managementHost, (text) => `type UnusedFinite = Pick<ResourceReservationPort, ${resourceMembers}> & { reclaimExpired(): Promise<number> };\n${text}`]],
      finiteFailure],
    [[[managementHost, "    resources: input.management.resources,", "    resources: input.wideResources,"]], finiteFailure],
  ], [
    [[workspaceControl, resourceMembers, "'release' | 'inspectImmediateRoot' | 'acquireRoot' | 'settle'"]],
    [[workspaceControl, (text) => text.replace(/\bControlResources\b/gu, "FiniteResources")]],
    [[managementHost, hostResources, "    readonly resources: ManagementResources;\n"],
      [managementHost, (text) => `type ManagementResources = Pick<ResourceReservationPort, ${resourceMembers}> & { reclaimExpired(): Promise<number> };\n${text}`]],
  ]);
});

test("Trust Administration management has one domain application and Product API boundary", async () => {
  const paths = [
    "packages/core/src/trust-administration/application.ts",
    "packages/core/src/trust-administration/execution.ts",
    "packages/core/src/security/trust-administration-adapter.ts",
    "packages/core/src/security/security-pipeline.ts",
    "packages/core/src/product-api/catalog.ts",
    "packages/server/src/rpc/methods/trust.ts",
    "packages/server/src/context.ts",
    "packages/server/src/index.ts",
    "packages/cli/src/serve/trust-administration-adapter.ts",
    "packages/cli/src/serve/permission-storage-infrastructure.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/runtime/workspace-command.ts",
    "packages/runtime-host/src/runtime-host.ts",
    "packages/cli/src/runtime/rpc-management-facade.ts",
    "packages/cli/src/security/commands.ts",
    "packages/cli/src/security/trust-rule-arg-provider.ts",
    "packages/orchestrator/src/security/secure-executor.ts",
    "packages/orchestrator/src/runtime/session-services.ts",
    "packages/orchestrator/src/runtime/kernel-security-execution.ts",
    "packages/orchestrator/src/tools/task.ts",
    "packages/orchestrator/src/subagent/factory.ts",
    "packages/orchestrator/src/subagent/child-run.ts",
    "packages/orchestrator/src/orchestration/agent-node-executor.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  assert.deepEqual(inspectTrustAdministrationOwnership(records), []);
  // Agent runtime 只从组合出的 securityExecution 取规则；权限物理机制只有一份持久存储，内存视图都接它
  const agentRuntimeSource = "packages/orchestrator/src/runtime/session-services.ts";
  const permissionInfrastructureSource = "packages/cli/src/serve/permission-storage-infrastructure.ts";
  const permissionFailure = /Permission file mechanism is not confined to the one Host infrastructure adapter/;
  assertMutationTable(inspectTrustAdministrationOwnership, records, [
    [[[agentRuntimeSource, "  const securityExecution = assembleKernelSecurityExecution(",
      "  const detachedRules = createDetachedRules();\n  const securityExecution = assembleKernelSecurityExecution("],
      [agentRuntimeSource, "securityExecution.executionPermissionRules(scope)", "detachedRules.executionPermissionRules(scope)"]],
      /Agent runtime does not compose the one Trust application and readonly Security projection/],
    [[[permissionInfrastructureSource, "  const effects = hostPersistentApprovals ? new ExplicitApprovalEffects(durable) : undefined;",
      "  const effects = hostPersistentApprovals ? new ExplicitApprovalEffects(durable) : undefined;\n" +
        "  const shadow = new DurablePermissionRuleStore(path.join(input.zhixingHome, \"permissions-shadow\"));"]], permissionFailure],
    [[[permissionInfrastructureSource, "      const store = new PermissionStore({ durable });", "      const store = new PermissionStore({});"]], permissionFailure],
    [[[permissionInfrastructureSource, '    path.join(input.zhixingHome, "permissions"),', '    path.join(input.zhixingHome, "permissions-v2"),']],
      permissionFailure],
  ], [
    [[permissionInfrastructureSource, '    path.join(input.zhixingHome, "permissions"),', "    path.join(input.zhixingHome, 'permissions'),"]],
  ]);

  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );
  assert.match(
    inspectTrustAdministrationOwnership(mutate(
      "packages/core/src/trust-administration/application.ts",
      (text) => `${text}\nimport type { PermissionRule } from "../security/index.js";`,
    )).join("\n"),
    /does not uniquely own context, visibility, revoke, and committed fact semantics/,
  );
  assert.match(
    inspectTrustAdministrationOwnership(mutate(
      "packages/server/src/rpc/methods/trust.ts",
      (text) => text.replace(
        ".query(\n        TRUST_ADMINISTRATION_LIST_QUERY",
        ".trust.list(\n        TRUST_ADMINISTRATION_LIST_QUERY",
      ),
    )).join("\n"),
    /bypasses the Product API dispatcher/,
  );
  assert.match(
    inspectTrustAdministrationOwnership(mutate(
      "packages/server/src/context.ts",
      (text) => text.replace(
        "productApi?: ProductApiDispatcher;",
        "trust?: TrustDirectory;\n  productApi?: ProductApiDispatcher;",
      ),
    )).join("\n"),
    /retains the retired TrustDirectory application path/,
  );
  assert.match(
    inspectTrustAdministrationOwnership(mutate(
      "packages/cli/src/serve/trust-administration-adapter.ts",
      (text) => `${text}\nconst leakedDecision = rules.filter((rule) => rule.scope !== "builtin");`,
    )).join("\n"),
    /bridge owns product context or visibility semantics/,
  );
  assert.match(
    inspectTrustAdministrationOwnership(mutate(
      "packages/cli/src/serve/trust-administration-adapter.ts",
      (text) => `${text}\nconst leakedStore = new PermissionStore();`,
    )).join("\n"),
    /bridge owns product context|not confined to the one Host infrastructure adapter/,
  );
  assert.match(
    inspectTrustAdministrationOwnership(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => `${text}\nconst fallbackStore = new PermissionStore();`,
    )).join("\n"),
    /internal security chain|not confined to the one Host infrastructure adapter/,
  );
  assert.match(
    inspectTrustAdministrationOwnership(mutate(
      "packages/runtime-host/src/runtime-host.ts",
      (text) => `${text}\nconst permissionStorage = {};`,
    )).join("\n"),
    /bypasses the one Host permission storage adapter/,
  );
  assert.match(
    inspectTrustAdministrationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "createTrustAdministrationProductApiContribution(trustAdministration),",
        "",
      ),
    )).join("\n"),
    /does not compose Trust Administration/,
  );
  assert.match(
    inspectTrustAdministrationOwnership([
      ...records,
      {
        relative: "packages/server/src/runtime/management-directories.ts",
        text: "export interface TrustDirectory {}",
      },
    ]).join("\n"),
    /retains the retired TrustDirectory application path/,
  );
  assert.match(
    inspectTrustAdministrationOwnership(mutate(
      "packages/core/src/trust-administration/execution.ts",
      (text) => `${text}\nimport { PermissionStore } from "../security/permission-store.js";`,
    )).join("\n"),
    /does not uniquely own explicit rules, contributions, sedimentation, and execution projections/,
  );
  assert.match(
    inspectTrustAdministrationOwnership(mutate(
      "packages/orchestrator/src/security/secure-executor.ts",
      (text) => `${text}\nPermissionStore.createRule({});`,
    )).join("\n"),
    /retains Trust rule creation or sedimentation ownership/,
  );
  assert.match(
    inspectTrustAdministrationOwnership(mutate(
      "packages/core/src/security/security-pipeline.ts",
      (text) => `${text}\ngetPermissionStore() { return undefined; }`,
    )).join("\n"),
    /retains mutable Trust Administration state or writer access/,
  );
  assert.match(
    inspectTrustAdministrationOwnership(mutate(
      "packages/orchestrator/src/subagent/child-run.ts",
      (text) => text.replace(
        "securityApproval: opts.securityApproval,",
        "",
      ),
    )).join("\n"),
    /child execution can bypass the one Trust application/,
  );
  assert.match(
    inspectTrustAdministrationOwnership([
      ...records,
      {
        relative: "packages/core/src/security/confirmation-tracker.ts",
        text: "export class ConfirmationTracker {}",
      },
    ]).join("\n"),
    /retired Trust tracker, helper, or temporary store bridge remains reachable/,
  );
});

test("Advancement whole-domain exact-set has one application/mechanism owner per family", async () => {
  const paths = [
    "packages/core/src/advancement/application.ts",
    "packages/core/src/advancement/store.ts",
    "packages/core/src/conversation/application.ts",
    "packages/core/src/advancement/index.ts",
    "packages/owner-services/src/advancement/controller.ts",
    "packages/owner-services/src/advancement/evidence.ts",
    "packages/owner-services/src/advancement/session-store.ts",
    "packages/owner-services/src/advancement/review-external-mechanism.ts",
    "packages/owner-services/src/advancement/proxy-scheduler.ts",
    "packages/owner-services/src/advancement/review-attempt-correctness.ts",
    "packages/owner-services/src/advancement/recovery-maintenance.ts",
    "packages/owner-services/src/advancement/index.ts",
    "packages/server/src/rpc/methods/session.ts",
    "packages/server/src/context.ts",
    "packages/server/src/system-handlers.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/access-surface.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/local-conversation-owner.ts",
    ...CONVERSATION_PROTOCOL_CLUSTER_PATHS,
    "packages/cli/src/serve/conversation-delete-binding.ts",
    "packages/cli/src/serve/advancement-original-task-application.ts",
    "packages/cli/src/serve/advancement-controller.ts",
    "packages/server/src/advancement/adapters.ts",
    "packages/owner-kernel/src/conversation-manager.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  assert.deepEqual(inspectAdvancementDetailApplicationOwnership(records), []);
  // 唯一的 Product API 应用与生命周期应用：游离定义、生命周期类换名都拒；精确集换序不影响
  const advancementApplication = "packages/core/src/advancement/application.ts";
  const advancementFailure =
    /Advancement detail\/rubric lacks one Product API application or conversation lifecycle lacks one independent application owner/;
  assertMutationTable(inspectAdvancementDetailApplicationOwnership, records, [
    [[[advancementApplication, "export class AdvancementConversationLifecycleApplicationService",
      "export class AdvancementConversationLifecycleService"]], advancementFailure],
    [[["packages/owner-services/src/advancement/recovery-maintenance.ts", "this.options.reviews.reconcileConversation(",
      "this.options.reconcileConversation("]], advancementFailure],
    [[["packages/cli/src/serve/conversation-protocol/contracts.ts", "createConversationAuxiliaryRecoveryAssemblyHandle()",
      "createConversationAuxiliaryRecoveryHandle()"]], advancementFailure],
  ], [
    [[advancementApplication, "    ADVANCEMENT_ACTIVE_STATE_QUERY,\n    ADVANCEMENT_DETAIL_QUERY,\n",
      "    ADVANCEMENT_DETAIL_QUERY,\n    ADVANCEMENT_ACTIVE_STATE_QUERY,\n"]],
  ]);
  assert.deepEqual(
    ADVANCEMENT_APPLICATION_OWNER_EXACT_SET.map(({ family }) => family),
    [
      "active-state",
      "detail",
      "rubric-lifecycle/publication",
      "original-task-admission",
      "active-user-turn",
      "conversation-retirement",
      "accepted-turn",
      "review-attempt/outcome",
      "review-result-projection",
      "recovery",
      "proxy-scheduling",
      "evidence",
      "persistence-correctness",
    ],
  );

  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );
  const failure = /Advancement detail\/rubric lacks one Product API application or conversation lifecycle lacks one independent application owner/;
  const closureFailure = /Advancement whole-domain exact-set has a second active-state, proxy-settlement, ServerContext, legacy Store export, or Store-write owner/;

  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "rubricCancellation: {",
        "rubricCancellation: advancementDetailController,\n          retiredRubricCancellation: {",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "advancementDetailController.loadRubricCancellationSession(",
        "ctx.advancementReviews.loadRubricCancellationSession(",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => replaceOnce(text,
        "return Object.freeze({ controller, reviews, lifecycle, proposals });",
        "return Object.freeze({ controller, reviews, lifecycle, proposals, retired: reviews });",
      ),
    )).join("\n"),
    failure,
  );

  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace("activeState: advancementReviews,", ""),
    )).join("\n"),
    closureFailure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/recovery-maintenance.ts",
      (text) => text.replace(
        "this.options.reviews.settleProxyRun({",
        "this.options.advancement.settleProxyMessage({",
      ),
    )).join("\n"),
    closureFailure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/server/src/context.ts",
      (text) => `${text}\ninterface Regression { readonly advancement?: AdvancementController }`,
    )).join("\n"),
    closureFailure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nvoid store.cancelSession(conversationId, sessionId);`,
    )).join("\n"),
    closureFailure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/index.ts",
      (text) => `${text}\nexport { AdvancementStore } from "./store.js";`,
    )).join("\n"),
    closureFailure,
  );

  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "productApi.query(ADVANCEMENT_DETAIL_QUERY",
        "ctx.server.advancement.loadLatestSession",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/application.ts",
      (text) => text.replace(
        "if (!catchUpProvedContinuous(catchUp.status)) return;",
        "void catchUp;",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/application.ts",
      (text) => text.replace(
        "this.#mechanism.prepareEvidence({",
        "mechanism.prepareEvidence({",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/controller.ts",
      (text) => `${text}\nafterTurnCommitted() { return undefined; }`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
          "review: advancementReviews,",
        "review: createSecondReviewApplication(),",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "advancementAcceptedTurns.acceptCommittedTurn(info)",
        "void ctx.advancement?.afterTurnCommitted(info)",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => text.replace(
        "managerAssembly.complete(manager);",
        "void manager;",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace("turnMaintenance(info);", "void info;"),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/conversation-protocol/runtime.ts",
      (text) => text.replace(
        "readonly manager: () => ConversationManager;",
        "readonly manager?: () => ConversationManager;",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/conversation-protocol/runtime.ts",
      (text) => text.replace(
        "  bindMutationPublisher(",
        "  bindManager(manager: ConversationManager) { void manager; }\n\n  bindMutationPublisher(",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/conversation-protocol/runtime.ts",
      (text) => text.replace(
        "readonly recoverAuxiliary: (conversationId: string) => Promise<void>;",
        "readonly recoverAuxiliary?: (conversationId: string) => Promise<void>;",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/conversation-protocol/recovery-scheduler.ts",
      (text) => text.replace(
        "await this.#recoverAuxiliary(conversationId);",
        "await this.#recoverAuxiliary?.(conversationId);",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/conversation-protocol/runtime.ts",
      (text) => text.replace(
        "  bindMutationPublisher(",
        "  bindAuxiliaryRecovery(recover: (conversationId: string) => Promise<void>) { void recover; }\n\n  bindMutationPublisher(",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace("manager: managerAssembly.resolve,", ""),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "recoverAuxiliary: auxiliaryRecoveryAssembly.resolve,",
        "",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => text.replace(
        "auxiliaryRecoveryAssembly.complete(async (conversationId) =>",
        "void (async (conversationId: string) =>",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/server/src/advancement/adapters.ts",
      (text) => text.replace(
        "readonly manager: ConversationManager;",
        "readonly manager: ConversationManager | (() => ConversationManager);",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "committedTurnListenerAssembly.complete((info) =>",
        "void ((info) =>",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => text.replace(
        "onTurnCommitted: committedTurnListenerAssembly.notify,",
        "",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-kernel/src/conversation-manager.ts",
      (text) => text.replace(
        "private readonly onTurnCommitted?:",
        "private onTurnCommitted?:",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-kernel/src/conversation-manager.ts",
      (text) => text.replace(
        "if (this.durableTurnExecutorCb && !this.onTurnCommitted)",
        "if (false)",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-kernel/src/conversation-manager.ts",
      (text) => text.replace(
        "  durableTurnExecutor():",
        "  bindTurnCommittedListener() {}\n\n  durableTurnExecutor():",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/review-external-mechanism.ts",
      (text) => text.replace(
        "options.evidence.collect({",
        "transitionReviewAttempt({",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership([
      ...records,
      {
        relative: "packages/owner-services/src/advancement/review-application-bridge.ts",
        text: "export function createAdvancementAcceptedTurnReviewMechanism() {}",
      },
    ]).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/recovery-maintenance.ts",
      (text) => text.replace(
        "this.options.reviewResults.projectReviewResult({",
        "dispatchAdvancementReviewResult({",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership([
      ...records,
      {
        relative: "packages/cli/src/serve/advancement-review-maintenance.ts",
        text: "export function createAdvancementReviewMaintenance() {}",
      },
    ]).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "productApi.command(\n          ADVANCEMENT_CONFIRM_RUBRIC_COMMAND",
        "ctx.server.advancement.confirmRubric(\n          ADVANCEMENT_CONFIRM_RUBRIC_COMMAND",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/advancement-original-task-application.ts",
      (text) => text.replace(
        "await conversations.admitAgentTurn({",
        "await retiredConversationBypass({",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/index.ts",
      (text) => `${text}\nexport * from "./application.js";`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "createAdvancementProductApiContribution(",
        "createRetiredAdvancementDetailBypass(",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "const admissionError = sessionAgentTurnAdmissionRpcError(",
        "const admissionError = sessionTurnIdentityRpcError(",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/application.ts",
      (text) => text.replace("defineProductApiQuery<", "defineProductApiCommand<"),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "productApi.command(\n            ADVANCEMENT_REVISE_RUBRIC_COMMAND",
        "ctx.server.advancement.reviseRubricDraft(\n            ADVANCEMENT_REVISE_RUBRIC_COMMAND",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/application.ts",
      (text) => text.replaceAll(
        "ADVANCEMENT_CONTRACT_CANCELLED_FACT_EVENT,",
        "",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/application.ts",
      (text) => text.replace(
        "const committedDraft = updated.pendingRubricDraft",
        "const committedDraft = revisedDraft",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "productApi.command(\n          ADVANCEMENT_CANCEL_RUBRIC_COMMAND",
        "ctx.server.advancement.cancelRubric(\n          ADVANCEMENT_CANCEL_RUBRIC_COMMAND",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/application.ts",
      (text) => text.replace(
        "await command.fact.publish(decision.fact);",
        "void command.fact.publish(decision.fact);",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "if (newTaskNotApplicable) {\n            const racedActiveResponse = projectActiveAdvancementPreparation(\n              await dispatchActiveAdvancementUserTurn(),",
        "if (newTaskNotApplicable) {\n            const racedActiveResponse = null;\n            void dispatchActiveAdvancementUserTurn();",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/application.ts",
      (text) => text.replace(
        "const interruption = await this.#activeUserTurnRuntime.interruptProxy({",
        "const interruption = void this.#activeUserTurnRuntime.interruptProxy({",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/controller.ts",
      (text) => `${text}\nasync prepareUserTurn(input: unknown) { return input; }`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "activeUserTurn: advancementDetailController,",
        "",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/controller.ts",
      (text) => `${text}\nasync cancelRubric(input: unknown) { return input; }`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "rubricRevision: advancementDetailController,",
        "",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/controller.ts",
      (text) => `${text}\nasync reviseRubricDraft(input: unknown) { return input; }`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/controller.ts",
      (text) => `${text}\nasync confirmRubric(input: unknown) { return input; }`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "rubricConfirmation: advancementDetailController,",
        "",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/advancement-original-task-application.ts",
      (text) => text.replace(
        "throw new AdvancementOriginalTaskAdmissionError(reason, error);",
        "throw error;",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/application.ts",
      (text) => text.replace(
        "decideAwaitingRubricAdmission({",
        "decideRetiredAwaitingRubricBypass({",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "return await productApi.command(\n                ADVANCEMENT_CONTROL_AWAITING_RUBRIC_COMMAND,",
        "return await productApi.command(\n                ADVANCEMENT_CANCEL_RUBRIC_COMMAND,",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "if (id) {\n          const productApi",
        "if (id) {\n          void hasAwaitingAdvancementConfirmation;\n          const productApi",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/controller.ts",
      (text) => `${text}\ntype RetiredAwaiting = { readonly kind: "await-existing-confirmation" };`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "awaitingRubricAdmission: advancementDetailController,",
        "",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "return await productApi.command(\n                ADVANCEMENT_PREPARE_NEW_TASK_COMMAND,",
        "return await ctx.server.advancement.prepareUserTurn(\n                ADVANCEMENT_PREPARE_NEW_TASK_COMMAND,",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/controller.ts",
      (text) => `${text}\ntype RetiredNewTask = { readonly kind: "run-direct" };`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/advancement-controller.ts",
      (text) => replaceOnce(text, "return Object.freeze({ controller, reviews, proposals });", "return Object.freeze({ controller, reviews });"),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/application.ts",
      (text) => `${text}\nexport const ADVANCEMENT_STRAY_QUERY = defineProductApiQuery<"advancement.query.stray", void, null>("advancement.query.stray");`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/controller.ts",
      (text) => `${text}\nasync cancelOpenConversationSession() { return null; }`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/session-store.ts",
      (text) => `${text}\nasync sweepOrphanDirs() { return { scanned: 0, removed: 0, warnings: [] }; }`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/conversation/application.ts",
      (text) => text.replace(
        "const outcome = await input.projection.deleteRuntimeAndStorage({",
        `await input.projection.cancelDependentLifecycle!(input.conversationId);
  const outcome = await input.projection.deleteRuntimeAndStorage({`,
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/application.ts",
      (text) => text.replace(
        "export class AdvancementApplicationService implements AdvancementApplication {",
        `export class AdvancementApplicationService implements AdvancementApplication {
  async cancelConversationLifecycle(): Promise<void> {}`,
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nlet advancementLifecycleApplication;`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "runSweep: () => advancementConversationLifecycle.sweepOrphanData()",
        "runSweep: () => advancementDetailController.sweepOrphanData()",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
          "advancementConversationLifecycle.cancelConversationLifecycle(",
        "advancementDetailController.cancelOpenConversationSession(conversationId)",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/application.ts",
      (text) => text.replace(
        "export class AdvancementReviewAttemptApplicationService",
        "class RetiredReviewAttemptApplicationService",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/controller.ts",
      (text) => `${text}\nvoid resources.inspectImmediateRoot;`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/review-attempt-correctness.ts",
      (text) => `${text}\nif (attempt.phase === "invoking") throw new Error();`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/index.ts",
      (text) => `${text}\nexport { createAdvancementReviewAttemptApplication } from "./review-attempt-correctness.js";`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/advancement-controller.ts",
      (text) => text.replace(
        "createAdvancementReviewAttemptApplication({",
        "createRetiredReviewAttemptBypass({",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/application.ts",
      (text) => text.replace(
        "  resolveRootBinding(\n",
        "  prepareEligibility(): Promise<void>;\n  resolveRootBinding(\n",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/application.ts",
      (text) => `${text}\nexport interface AdvancementReviewRootTarget { readonly executorId: string; readonly ownerEpoch: number; }`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/core/src/advancement/application.ts",
      (text) => `${text}\nfunction retiredRawRoot(target: { executorId: string; ownerEpoch: number }) { return target.executorId + target.ownerEpoch; }`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/review-external-mechanism.ts",
      (text) => text.replace(
        'isExactRecord(scope, ["conversationId", "kind", "ownerEpoch"])',
        "Boolean(scope)",
      ),
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/controller.ts",
      (text) => `${text}\nvoid controller.persistReviewOutcome;`,
    )).join("\n"),
    failure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/review-attempt-correctness.ts",
      (text) => text.replace(
        "options.store.appendTerminalRunReview(",
        "options.store.retiredTerminalWrite(",
      ),
    )).join("\n"),
    failure,
  );
  const compositionFailure =
    /Advancement application must be statically composed from bound Conversation ports/;
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "sessionState: input.sessionState,",
        "sessionState: () => ctx.conversationProtocol?.sessionState,",
      ),
    )).join("\n"),
    compositionFailure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "sessionState: protocol.sessionState,",
        "sessionState: ctx.conversationProtocol?.sessionState,",
      ),
    )).join("\n"),
    compositionFailure,
  );
  assert.match(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/owner-services/src/advancement/session-store.ts",
      (text) => text.replace(
        "readonly port: SessionStatePort;",
        "readonly port: () => SessionStatePort;",
      ),
    )).join("\n"),
    compositionFailure,
  );
  // 已受理轮次的补审必须经同文件绑定的恢复维护并带 beforeRunIndex：丢轮次、绕开恢复维护、断开、固定轮次都拒。
  const anchorCatchUp =
    "advancementRecovery.recoverConversation(conversationId, {\n            beforeRunIndex,\n          }),";
  const localCatchUp = "recovery.recoverConversation(conversationId, { beforeRunIndex }),";
  const catchUpFailure = /Advancement accepted-turn catch-up must route through the bound recovery maintenance with beforeRunIndex/;
  for (const [relative, from, to] of [
    ["packages/cli/src/serve/access-surfaces.ts", anchorCatchUp, "advancementRecovery.recoverConversation(conversationId),"],
    ["packages/cli/src/serve/access-surfaces.ts", anchorCatchUp,
      anchorCatchUp.replace("advancementRecovery.recoverConversation", "otherRecovery.recoverConversation")],
    ["packages/cli/src/serve/access-surfaces.ts", anchorCatchUp, 'Promise.resolve({ status: "continuous" as const }),'],
    ["packages/cli/src/serve/local-conversation-owner.ts", localCatchUp,
      "recovery.recoverConversation(conversationId, { beforeRunIndex: 0 }),"],
  ]) {
    assert.match(
      inspectAdvancementDetailApplicationOwnership(mutate(relative, (text) => replaceOnce(text, from, to))).join("\n"),
      catchUpFailure,
    );
  }
  assert.deepEqual(
    inspectAdvancementDetailApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => replaceOnce(text, localCatchUp, "recovery.recoverConversation(conversationId, { beforeRunIndex: beforeRunIndex }),"),
    )),
    inspectAdvancementDetailApplicationOwnership(records),
  );
});

test("Skill Catalog management, load, save, admission and Kernel projection have one domain application boundary", async () => {
  const paths = [
    "packages/core/src/skills/catalog-application.ts",
    "packages/core/src/skills/package-pagination.ts",
    "packages/core/src/skills/catalog-save-service.ts",
    "packages/core/src/skills/catalog-load-service.ts",
    "packages/core/src/skills/catalog-admission-service.ts",
    "packages/core/src/skills/catalog-management-correctness.ts",
    "packages/core/src/workscene/application.ts",
    "packages/core/src/conversation/application.ts",
    "packages/core/src/conversation/perspectives-application.ts",
    "packages/core/src/conversation/index.ts",
    "packages/core/src/scheduler/application.ts",
    "packages/core/src/scheduler/runtime-policy.ts",
    "packages/core/src/scheduler/facade.ts",
    "packages/core/src/delivery/application.ts",
    "packages/core/src/delivery/authority.ts",
    "packages/core/src/delivery/delivery-authority.ts",
    "packages/core/src/delivery/authority-pipeline.ts",
    "packages/core/src/delivery/channel-effect.ts",
    "packages/core/src/delivery/lifecycle-policy.ts",
    "packages/core/src/delivery/outbox.ts",
    "packages/core/src/delivery/types.ts",
    "packages/core/src/delivery/index.ts",
    "packages/core/src/product-api/catalog.ts",
    "packages/core/src/skills/global-state-adapter.ts",
    "packages/core/src/skills/index.ts",
    "packages/rpc/src/session-wire.ts",
    "packages/rpc/src/skill-catalog-client.ts",
    "packages/server/src/rpc/methods/skill.ts",
    "packages/server/src/rpc/methods/workscene.ts",
    "packages/server/src/index.ts",
    "packages/server/src/rpc/methods/schedule.ts",
    "packages/server/src/rpc/methods/server.ts",
    "packages/server/src/rpc/methods/auth.ts",
    "packages/server/src/context.ts",
    "packages/server/src/server.ts",
    "packages/server/src/lifecycle.ts",
    "packages/rpc/src/event-bridge.ts",
    "packages/cli/src/serve/command.ts",
    ...CONVERSATION_PROTOCOL_CLUSTER_PATHS,
    "packages/cli/src/serve/conversation-perspectives-correctness.ts",
    "packages/cli/src/serve/conversation-clear-binding.ts",
    "packages/cli/src/serve/conversation-resume-binding.ts",
    "packages/cli/src/serve/conversation-run-control-binding.ts",
    "packages/cli/src/serve/conversation-task-list-application.ts",
    "packages/cli/src/serve/conversation-compact-application.ts",
    "packages/cli/src/serve/conversation-usage-application.ts",
    "packages/cli/src/serve/conversation-security-application.ts",
    "packages/cli/src/serve/conversation-delete-binding.ts",
    "packages/cli/src/serve/conversation-directory.ts",
    "packages/cli/src/serve/workscene-directory.ts",
    "packages/cli/src/serve/workmode-tools.ts",
    "packages/cli/src/serve/workscene-runtime-projection.ts",
    "packages/cli/src/serve/workscene-application-adapter.ts",
    "packages/cli/src/serve/workscene-port.ts",
    "packages/cli/src/serve/workscene-session-owner.ts",
    "packages/cli/src/serve/local-conversation-directory-application.ts",
    "packages/cli/src/serve/local-conversation-rpc.ts",
    "packages/cli/src/serve/local-conversation-owner.ts",
    "packages/server/src/rpc/methods/session.ts",
    "packages/cli/src/serve/anchor-scheduler-runtime.ts",
    "packages/cli/src/serve/execution-scheduler-facade.ts",
    "packages/cli/src/runtime/rpc-scheduler-facade.ts",
    "packages/cli/src/runtime/rpc-management-facade.ts",
    "packages/cli/src/terminal/application.ts",
    "packages/cli/src/text-session.ts",
    "packages/cli/src/terminal/tasks.ts",
    "packages/cli/src/skills/manager-controller.ts",
    "packages/cli/src/terminal/skills.ts",
    "packages/cli/src/terminal/skill-commands.ts",
    "packages/cli/src/commands/skill-command-source.ts",
    "packages/cli/src/setup-delivery.ts",
    "packages/cli/src/serve/access-surface.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/owner-kernel/src/delivery-control.ts",
    "packages/owner-kernel/src/delivery-obligation-correctness.ts",
    "packages/owner-kernel/src/delivery-participant.ts",
    "packages/owner-kernel/src/delivery.ts",
    "packages/owner-kernel/src/conversation-agent-turn-admission.ts",
    "packages/owner-kernel/src/conversation-control.ts",
    "packages/owner-kernel/src/conversation-assignment.ts",
    "packages/owner-kernel/src/conversation-journal/submission/prepared-submission.ts",
    "packages/owner-kernel/src/conversation-journal/journal.ts",
    "packages/owner-kernel/src/job-assignment.ts",
    "packages/owner-kernel/src/job-journal/transaction/coordinator.ts",
    "packages/owner-kernel/src/job-journal/submission/prepared-submission.ts",
    "packages/owner-kernel/src/job-journal/operations/task-schedule.ts",
    "packages/owner-kernel/src/scheduler-user-notices.ts",
    "packages/owner-kernel/src/scheduler-global-state.ts",
    "packages/owner-kernel/src/scheduler-authority.ts",
    "packages/cli/src/serve/trust-administration-adapter.ts",
    "packages/cli/src/runtime/assignment-skill-adapter.ts",
    "packages/cli/src/runtime/skill-catalog-window-projection.ts",
    "packages/orchestrator/src/runtime/kernel-window-prompt.ts",
    "packages/runtime-host/src/conversation-runtime-projection.ts",
    "packages/runtime-host/src/runtime-host.ts",
    "packages/cli/src/runtime/kernel-tool-implementation.ts",
    "packages/core/src/protocol/assignment-mutation.ts",
    "packages/cli/src/serve/assignment-global-state-ports.ts",
    "packages/orchestrator/src/runtime/session-services.ts",
    "packages/core/src/protocol/execution-asset-snapshot.ts",
    "packages/cli/src/serve/execution-asset-cache.ts",
    "packages/tools-builtin/src/skill.ts",
    "packages/tools-builtin/src/skill-v2.ts",
    "packages/tools-builtin/src/schedule.ts",
    "packages/tools-builtin/src/factories.ts",
    "packages/tools-builtin/src/index.ts",
    "packages/cli/src/logging/local-query.ts",
    "packages/cli/src/logging/access.ts",
    "packages/cli/src/logging/command.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  assert.deepEqual(inspectSkillCatalogApplicationOwnership(records), []);
  // Delivery：应用只以 type-only 取事务句柄并原样转交；事务方法只归 DeliveryAuthority；参与者在已锁定事务里准备
  const deliveryApplicationSource = "packages/core/src/delivery/application.ts";
  const deliveryAuthoritySource = "packages/core/src/delivery/delivery-authority.ts";
  const authorityImport = 'import type { ProjectionTransactionContext } from "../authority/index.js";';
  assertMutationTable(inspectSkillCatalogApplicationOwnership, records, [
    [[[deliveryApplicationSource, authorityImport, 'import { ProjectionTransactionContext } from "../authority/index.js";']],
      /Delivery application source ownership drifted/],
    [[[deliveryApplicationSource, authorityImport,
      'import type { ProjectionTransactionContext, DurableProjectionReadContext } from "../authority/index.js";']],
      /Delivery application source ownership drifted/],
    [[[deliveryApplicationSource, "      ), transaction, candidates);", "      ), transaction, candidates, transaction.lastLsn);"]],
      /Delivery application source ownership drifted/],
    [[["packages/core/src/delivery/authority.ts", (text) =>
      `${text}\nexport class RetiredAuthority { async transactDeliveryLifecycle<Value>() { return undefined as Value; } }\n`]],
      /attempt lifecycle does not have one domain application/],
    [[["packages/core/src/delivery/authority.ts", (text) =>
      `${text}\nexport class RetiredAuthority { async transactDeliveryAdmission<Value>() { return undefined as Value; } }\n`]],
      /accepted-work lifecycle does not have one domain application/],
    [[["packages/owner-kernel/src/delivery-participant.ts",
      "const decision = await this.#application.prepare(inputs, commitAt, transaction, candidates);",
      "const decision = await this.#application.prepare(inputs, commitAt, await this.#openTransaction(), candidates);"]],
      /Delivery obligations do not have one domain decision and one narrow Correctness adapter/],
    [[[deliveryAuthoritySource, '"Delivery lifecycle admission projection"', '"Delivery admission projection"']],
      /Delivery obligations do not have one domain decision and one narrow Correctness adapter/],
  ], [
    [[deliveryApplicationSource, (text) => replaceOnce(text, authorityImport,
      'import type { ProjectionTransactionContext as LockedTransaction } from "../authority/index.js";')
      .replaceAll("transaction: ProjectionTransactionContext", "transaction: LockedTransaction")]],
    [[deliveryAuthoritySource, '"Delivery lifecycle admission projection"', "'Delivery lifecycle admission projection'"]],
    [["packages/owner-kernel/src/job-journal/transaction/coordinator.ts", "  scheduleFailurePolicyForCount,\n", "  scheduleFailurePolicyForCount as countBasedFailurePolicy,\n"],
      ["packages/owner-kernel/src/job-journal/transaction/coordinator.ts", "policy = scheduleFailurePolicyForCount({", "policy = countBasedFailurePolicy({"]],
  ]);

  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );
  // Skill RPC 绑定不得依赖 CLI 包 zhixing；同名普通字符串不是依赖。
  for (const dependency of ['import "zhixing";', 'const cli = require("zhixing");']) {
    assert.match(
      inspectSkillCatalogApplicationOwnership(mutate(
        "packages/rpc/src/skill-catalog-client.ts",
        (text) => `${text}\n${dependency}`,
      )).join("\n"),
      /Skill RPC client binding is not uniquely RPC-owned/,
      dependency,
    );
  }
  assert.deepEqual(inspectSkillCatalogApplicationOwnership(mutate(
    "packages/rpc/src/skill-catalog-client.ts",
    (text) => `${text}\nconst productCommand = "zhixing";`,
  )), []);
  assert.match(
    inspectSkillCatalogApplicationOwnership([
      ...records,
      {
        relative: "packages/orchestrator/src/runtime/assignment-skill-port.ts",
        text: "export function createAssignmentSkillPorts() {}",
      },
    ]).join("\n"),
    /assignment adapter returned to the Kernel package/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/workscene.ts",
      (text) => text.replace(
        "requireWorksceneApplication(ctx.server).query(",
        "requireWorkscenes(ctx.server).list(",
      ),
    )).join("\n"),
    /Workscene management and entry lack one domain application and Product API owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/workscene.ts",
      (text) => text.replace(
        "const entered = dispatch.result;",
        "const entered = dispatch.result;\n      await ctx.server.advancementRecovery?.recoverConversation(entered.conversationId);",
      ),
    )).join("\n"),
    /Workscene management and entry lack one domain application and Product API owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/workscene/application.ts",
      (text) => text.replace(
        "await this.advancement.recoverConversation(conversationId);",
        "void conversationId;",
      ),
    )).join("\n"),
    /Workscene management and entry lack one domain application and Product API owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/workscene-application-adapter.ts",
      (text) => text.replace(
        "dependencies.recovery.recoverConversation(conversationId)",
        "Promise.resolve(conversationId)",
      ),
    )).join("\n"),
    /Workscene management and entry lack one domain application and Product API owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/context.ts",
      (text) => text.replace(
        "export interface ServerContext {",
        "export interface ServerContext {\n  advancementRecovery?: unknown;",
      ),
    )).join("\n"),
    /Workscene management and entry lack one domain application and Product API owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/workscene-runtime-projection.ts",
      (text) => text.replace(
        "input.projectConversationRuntime({ conversationId: sessionId })",
        "input.getScene(sessionId)",
      ),
    )).join("\n"),
    /Workscene management and entry lack one domain application and Product API owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "const modelConfiguration = bootstrap.modelConfiguration;",
        "const modelConfiguration = bootstrap.modelConfiguration;\n  void worksceneDirectory.get(\"runtime-bypass\");",
      ),
    )).join("\n"),
    /Workscene management and entry lack one domain application and Product API owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/context.ts",
      (text) => text.replace(
        "export interface ServerContext {",
        "export interface ServerContext {\n  workscenes?: unknown;",
      ),
    )).join("\n"),
    /Workscene management and entry lack one domain application and Product API owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/index.ts",
      (text) => `${text}\nexport * from "./runtime/workscene-directory.js";`,
    )).join("\n"),
    /Workscene management and entry lack one domain application and Product API owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/workscene-port.ts",
      (text) => text.replace(
        "export interface WorksceneToolDirectory {",
        "export interface WorksceneToolDirectory {\n  rename(): Promise<void>;",
      ),
    )).join("\n"),
    /Workscene management and entry lack one domain application and Product API owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/workmode-tools.ts",
      (text) => text.replace(
        "export function createWorksceneRenameCurrentTool(\n  scene: WorksceneCurrentToolContext,",
        'export function createWorksceneRenameCurrentTool(\n  _workscenes: Pick<WorksceneToolDirectory, "rename">,\n  scene: WorksceneCurrentToolContext,',
      ),
    )).join("\n"),
    /Workscene management and entry lack one domain application and Product API owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/workscene-directory.ts",
      (text) => text.replace(
        "export type AnchorWorksceneDirectory = WorksceneToolDirectory & {",
        "export type AnchorWorksceneDirectory = WorksceneDirectory & WorksceneToolDirectory & {",
      ),
    )).join("\n"),
    /Workscene management and entry lack one domain application and Product API owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/workscene/application.ts",
      (text) => text.replace(
        "export const WORKSCENE_ENTRY_EXIT_COMMAND = defineProductApiCommand<",
        "export const WORKSCENE_ENTRY_EXIT_COMMAND = defineProductApiQuery<",
      ),
    )).join("\n"),
    /Workscene management and entry lack one domain application and Product API owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/conversation/index.ts",
      (text) => `${text}\nexport * from "./application.js";`,
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/rpc/src/session-wire.ts",
      (text) => text.replace(
        "export type SessionSecurityResult = ConversationSecurityResult",
        "export type SessionSecurityResult = RuntimeSecuritySnapshot",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/conversation/application.ts",
      (text) =>
        `import type { AdvancementReviewDecision } from "../advancement/types.js";\n${text}`,
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/conversation/application.ts",
      (text) => text.replace(
        "resolutionFence: ConversationResolutionFence;",
        "ownerEpoch: number;",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "resolutionFence: createConversationResolutionFence(params.ownerEpoch)",
        "ownerEpoch: params.ownerEpoch",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "productApi.command(\n      CONVERSATION_ADMIT_PERSPECTIVE_TURN_COMMAND",
        "input.manager.admitDurableTurn(\n      CONVERSATION_ADMIT_PERSPECTIVE_TURN_COMMAND",
      ),
    )).join("\n"),
    /Conversation perspectives lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership([
      ...records,
      {
        relative: "packages/server/src/perspectives/controller.ts",
        text: "export class RenamedPerspectiveApplication {}",
      },
    ]).join("\n"),
    /Conversation perspectives lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/conversation-run-control-binding.ts",
      (text) => text.replace(
        "ownerEpoch: parseConversationResolutionFence(resolutionFence)",
        "ownerEpoch: 0",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replace(
        "resolutionFence: createConversationResolutionFence(value.ownerEpoch)",
        "ownerEpoch: value.ownerEpoch",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-owner.ts",
      (text) => text.replace(
        "ownerEpoch: parseConversationResolutionFence(input.resolutionFence)",
        "ownerEpoch: 0",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/conversation/application.ts",
      (text) => text.replace(
        "readonly taskList: TaskListState;\n}\n\nexport interface ConversationTaskListUpdateOutcome",
        "readonly taskList: TaskListState;\n  readonly fact?: ConversationTaskListChangedFact;\n}\n\nexport interface ConversationTaskListUpdateOutcome",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "const fact = dispatch.facts[0];",
        "const fact = dispatch.result.fact;",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replace("return outcome.result;", "return outcome;"),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership([
      ...records,
      {
        relative: "packages/server/src/runtime/conversation-directory.ts",
        text: "export interface ConversationDirectory { list(): Promise<unknown[]>; }",
      },
    ]).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => `${text}\nvoid input.owner.createConversation();`,
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/conversation/application.ts",
      (text) => text.replace('factEmission: "subset"', 'factEmission: "exact"'),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/context.ts",
      (text) => text.replace(
        "productApi?: ProductApiDispatcher;",
        "taskListUpdate?: () => Promise<unknown>;\n  productApi?: ProductApiDispatcher;",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replace(
        "this.#application.updateTaskList({",
        "this.input.owner.mutateSession({",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "taskLists: createAnchorConversationTaskListPort({",
        "taskLists: undefined,",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "security: createAnchorConversationSecurityProjectionPort({",
        "security: undefined,",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "usage: createAnchorConversationUsageProjectionPort({",
        "usage: undefined,",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "result = await productApi.query(\n          CONVERSATION_CONTEXT_BUDGET_QUERY,",
        "result = await manager.inspectContextBudgetExisting(\n          conversationId,",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "result = await productApi.query(CONVERSATION_SECURITY_QUERY, {",
        "result = await manager.inspectSecurityExisting(conversationId, {",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replace(
        "return await this.#application.queryUsage({",
        "throw RpcErrors.busy(\"usage unavailable\");\n          return await Promise.resolve({",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replace(
        "return await this.#application.querySecurity({",
        "throw RpcErrors.busy(\"security unavailable\");\n          return await Promise.resolve({",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "compact: createAnchorConversationCompactPort({",
        "compact: undefined,",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "const dispatch = await productApi.command(\n          CONVERSATION_COMPACT_COMMAND,",
        "const dispatch = await requireConversations(ctx.server).compactExisting(\n          conversationId,",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replace(
        "return await this.#application.compact({",
        "throw RpcErrors.busy(\"compact unavailable\");\n        return await Promise.resolve({",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership([
      ...records,
      {
        relative: "packages/cli/src/runtime/task-list-actions.ts",
        text: "export function applyTaskListAction() {}",
      },
    ]).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "productApi.command(\n      CONVERSATION_ADMIT_AGENT_TURN_COMMAND",
        "input.manager.admitTurn(\n      CONVERSATION_ADMIT_AGENT_TURN_COMMAND",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "const turnIdentity = await prepareSessionSendTurnIdentity(",
        "const turnIdentity = await Promise.resolve(",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "const manager = requireConversations(ctx.server);",
        "const manager = requireConversations(ctx.server);\n      if (manager.usesDurableTurnProtocol()) void 0;",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => {
        const target = "turnIdentity: input.turnIdentity,";
        const index = text.lastIndexOf(target);
        return index < 0
          ? text
          : `${text.slice(0, index)}turnIdentitySource: "provided",\n        turnId: input.turnIdentity.turnId,${text.slice(index + target.length)}`;
      },
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replace(
        "this.#application.admitAgentTurn({",
        "this.input.owner.admitTurn({",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/owner-kernel/src/conversation-agent-turn-admission.ts",
      (text) => text.replace(
        "input.manager.admitDurableTurn({",
        "input.manager.writeDurableTurn({",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => `${text}\nvoid requireConversations(ctx.server).cancelDurableRuns({});`,
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => `${text}\nvoid this.input.owner.cancelConversationRuns({});`,
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/conversation/application.ts",
      (text) => text.replace(
        "async resolveUncertain(",
        "async resolvePending(",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "const dispatch = await productApi.command(CONVERSATION_RESUME_COMMAND, {",
        "await requireDirectory(ctx.server).touch(params.conversationId);\n        const dispatch = await productApi.command(CONVERSATION_RESUME_COMMAND, {",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace("observerAdded &&\n          !alreadyObserved", "true"),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replace(
        'case "session.resume": {',
        'case "session.resume": {\n        await this.input.owner.listConversations();',
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/context.ts",
      (text) => text.replace(
        "productApi?: ProductApiDispatcher;",
        "conversationAdoptionReview?: () => Promise<unknown>;\n  productApi?: ProductApiDispatcher;",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/context.ts",
      (text) => `${text}\ninterface LeakedConversationContext { conversationDirectory?: unknown; }`,
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => text.replace(
        "const observerAdded = manager.addObserver(",
        "const observerAdded = manager.getObserverCount(",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replace(
        "await this.#application.delete({",
        "await this.#mutate(conversationId, operationId, { kind: \"conversation-delete\" });\n          await this.#application.delete({",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => `${text}\nvoid ctx.server.conversationDirectory.ensure(id);`,
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/session.ts",
      (text) => `${text}\nvoid requireConversations(ctx.server).delete(id);`,
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/conversation-delete-binding.ts",
      (text) => text.replace(
        "!deletionAlreadyCommitted ||",
        "deletionAlreadyCommitted &&",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/workscene-directory.ts",
      (text) => `${text}\nvoid deps.conversationStorageProjectionCleanup.removeCommittedProjection({ sceneId: "scene", conversationId: "ws:scene:second" });`,
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/conversation-delete-binding.ts",
      (text) => `${text}\nexport interface ConversationWorksceneDeleteProjectionBridge { deleteConversationStorageProjection(id: string): Promise<boolean>; }`,
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/workscene-session-owner.ts",
      (text) => text.replace(
        "await this.#authority.deleteWorksceneSession({",
        "await this.#conversationStorageProjectionCleanup.removeCommittedProjection({ sceneId, conversationId });\n      await this.#authority.deleteWorksceneSession({",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/workscene-session-owner.ts",
      (text) => `${text}\nvoid this.#directory.deleteStoredConversation("direct-delete");`,
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/conversation-clear-binding.ts",
      (text) => text.replace(
        "clearStoredView: (id) => input.directory.clearStoredView(id),",
        "clearStoredView: async (id) => { await input.directory.ensure(id); return input.directory.clearStoredView(id); },",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/conversation/application.ts",
      (text) => text.replaceAll(
        "CONVERSATION_ENSURE_SHELL_COMMAND",
        "RETIRED_SHELL_COMMAND",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "readonly conversationIdentityLifecycle: ConversationIdentityLifecycleApplication;",
        "readonly conversationDirectory: AnchorConversationDirectoryMechanism;",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => text.replace(
        "inputConversationIdentityLifecycle.identityExists(conversationId)",
        "ctx.conversationDirectory.exists(conversationId)",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/conversation/application.ts",
      (text) => text.replace(
        'parseConversationId(conversationId).scope.kind === "workscene"',
        'parseConversationId(conversationId).scope.kind === "user"',
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/conversation-directory.ts",
      (text) => `${text}\nexport interface AnchorConversationDirectoryMechanism { exists(id: string): Promise<boolean>; }`,
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replace(
        "const cleared = await this.#application.clear({",
        "await this.#mutate(conversationId, operationId, { kind: \"window-op\", op: \"clear\" });\n          const cleared = await this.#application.clear({",
      ),
    )).join("\n"),
    /Conversation directory management lacks one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/scheduler/application.ts",
      (text) => text.replace("draft.enabled ?? true", "draft.enabled!"),
    )).join("\n"),
    /Schedule definition management lacks one domain application owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/runtime/rpc-scheduler-facade.ts",
      (text) => text.replace("function exactRecord(", "function looseRecord("),
    )).join("\n"),
    /Schedule consumers do not converge on the one management application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/terminal/tasks.ts",
      (text) => text.replace(
        "const tasks = await this.options.scheduler.list();",
        "const tasks = (await this.options.scheduler.list()).filter((task) => !task.system);",
      ),
    )).join("\n"),
    /Schedule consumers do not converge on the one management application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/scheduler/application.ts",
      (text) => text.replace(
        "handler(projectScheduleRuntimeEvent(signal));",
        "handler(signal);",
      ),
    )).join("\n"),
    /Schedule runtime and lifecycle lack one finite domain application boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/scheduler/application.ts",
      (text) => `${text}\ninterface LeakedScheduleTopology { readonly anchorEpoch: number }`,
    )).join("\n"),
    /Schedule runtime and lifecycle lack one finite domain application boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/anchor-scheduler-runtime.ts",
      (text) => text.replace(
        "current.installedAnchorEpoch === input.currentAnchorEpoch",
        "true",
      ),
    )).join("\n"),
    /Schedule physical generation replacement escaped its Host boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/conversation-protocol/conversation-access.ts",
      (text) => text.replace(
        "  /** Installs a committed immutable source prefix before exposing the adopted session. */",
        "  beginInstalledAuthorityGeneration(): void {\n    this.#mutationPublisher = undefined;\n  }\n\n  /** Installs a committed immutable source prefix before exposing the adopted session. */",
      ),
    )).join("\n"),
    /Schedule physical generation replacement escaped its Host boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\nconversationProtocol.bindMutationPublisher(replacementPublisher);`,
    )).join("\n"),
    /Schedule physical generation replacement escaped its Host boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/anchor-scheduler-runtime.ts",
      (text) => text.replace(
        "await input.prepare(replacement);",
        "await current.stop();",
      ),
    )).join("\n"),
    /Schedule physical generation replacement escaped its Host boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/anchor-scheduler-runtime.ts",
      (text) => text.replace(
        "replacementBindingRelease = input.bind(replacement);",
        "void replacement;",
      ),
    )).join("\n"),
    /Schedule physical generation replacement escaped its Host boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/anchor-scheduler-runtime.ts",
      (text) => text.replace(
        "this.#product = replacementProductBoundary.product;",
        "void replacementProductBoundary.product;",
      ),
    )).join("\n"),
    /Schedule physical generation replacement escaped its Host boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/anchor-scheduler-runtime.ts",
      (text) => text.replace(
        "const replacementProductBoundary = replacement.createProductBoundary();\n      currentBindingRelease();",
        "currentBindingRelease();\n      const replacementProductBoundary = replacement.createProductBoundary();",
      ),
    )).join("\n"),
    /Schedule physical generation replacement escaped its Host boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/anchor-scheduler-runtime.ts",
      (text) => text.replace(
        "input.activate(replacement);",
        "await current.stop();\n      input.activate(replacement);",
      ),
    )).join("\n"),
    /Schedule physical generation replacement escaped its Host boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/anchor-scheduler-runtime.ts",
      (text) => text.replace(
        "currentBindingRelease();",
        "input.activate(replacement);\n      currentBindingRelease();",
      ),
    )).join("\n"),
    /Schedule physical generation replacement escaped its Host boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/anchor-scheduler-runtime.ts",
      (text) => text.replace(
        "this.#bindingRelease = input.bind(current);",
        "void current;",
      ),
    )).join("\n"),
    /Schedule physical generation replacement escaped its Host boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/setup-delivery.ts",
      (text) => text.replace(
        "if (schedulerGlobalState === state) schedulerGlobalState = undefined;",
        "schedulerGlobalState = undefined;",
      ),
    )).join("\n"),
    /Schedule physical generation replacement escaped its Host boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/anchor-scheduler-runtime.ts",
      (text) => text.replace(
        "this.#options = options;",
        "this.#options = options;\n    options.jobStatus.registerScheduler(this.schedulerNotices);",
      ),
    )).join("\n"),
    /Schedule physical generation replacement escaped its Host boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/scheduler/application.ts",
      (text) => text.replace(
        "await mechanism.pauseAndSettle();",
        'if (input.strategy !== "immediate") await mechanism.pauseAndSettle();',
      ),
    )).join("\n"),
    /Schedule runtime and lifecycle lack one finite domain application boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/scheduler/runtime-policy.ts",
      (text) => text.replace(
        "export function decideScheduleTrigger(",
        "export function decideTimedTrigger(",
      ),
    )).join("\n"),
    /Schedule timing, offline and failure policy escaped its domain owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/owner-kernel/src/scheduler-authority.ts",
      (text) => `${text}\nconst offlineMiss = true;`,
    )).join("\n"),
    /Schedule timing, offline and failure policy escaped its domain owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/owner-kernel/src/job-journal/transaction/coordinator.ts",
      (text) => `${text}\nfunction frozenFailureNextFire() { return undefined; }`,
    )).join("\n"),
    /Schedule timing, offline and failure policy escaped its domain owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/owner-kernel/src/job-journal/transaction/coordinator.ts",
      (text) => replaceOnce(text, "policy = scheduleFailurePolicyForCount({", "policy = localFailurePolicy({"),
    )).join("\n"),
    /Schedule timing, offline and failure policy escaped its domain owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/owner-kernel/src/job-journal/submission/prepared-submission.ts",
      (text) => replaceOnce(text, "prepareJobCommit(", "bypassPrepareJobCommit("),
    )).join("\n"),
    /Delivery producer bypasses the obligation participant/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        'await observeLogPhase(startupRecords, "prepare-scheduler", () => schedulerGenerationOwner.installInitial({',
        'await observeLogPhase(startupRecords, "prepare-scheduler", () => Promise.resolve({',
      ),
    )).join("\n"),
    /Schedule runtime and lifecycle lack one finite domain application boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "const schedulerFacade = schedulerGenerationOwner.facade;",
        "let schedulerFacadeRef = schedulerGenerationOwner.facade;\n  const schedulerFacade = schedulerFacadeRef;",
      ),
    )).join("\n"),
    /Schedule runtime and lifecycle lack one finite domain application boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "scheduler: schedulerFacade,",
        "scheduler: () => schedulerGenerationOwner.facade,",
      ),
    )).join("\n"),
    /Schedule physical generation replacement escaped its Host boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "schedulerGenerationOwner.recoverInstalledAuthority({",
        "schedulerApplication.recoverInstalledAuthority();\n        void ({",
      ),
    )).join("\n"),
    /Schedule runtime and lifecycle lack one finite domain application boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "currentAnchorEpoch: authority.anchorEpoch",
        "currentAnchorEpoch: 1",
      ),
    )).join("\n"),
    /Schedule runtime and lifecycle lack one finite domain application boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/anchor-scheduler-runtime.ts",
      (text) => text.replace(
        "readonly #scheduler: AnchorScheduler;",
        "readonly scheduler: AnchorScheduler;",
      ),
    )).join("\n"),
    /Schedule runtime and lifecycle lack one finite domain application boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "runtime.activate();",
        "schedulerRuntime?.activate();",
      ),
    )).join("\n"),
    /Schedule runtime and lifecycle lack one finite domain application boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/context.ts",
      (text) => `${text}\ninterface LegacyScheduleOwner { scheduler?: SchedulerBackend }`,
    )).join("\n"),
    /Host, Server or Surface retains a raw Schedule runtime decision path/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/rpc/src/event-bridge.ts",
      (text) => `${text}\nconst rawEvent = \"scheduler:task-failed\";`,
    )).join("\n"),
    /Host, Server or Surface retains a raw Schedule runtime decision path/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/schedule.ts",
      (text) => `${text}\nserver.scheduler.createTask({});`,
    )).join("\n"),
    /Schedule RPC management binding bypasses its Product API application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/schedule.ts",
      (text) => `${text}\nserver.scheduler.runTask("task");`,
    )).join("\n"),
    /Schedule RPC management binding bypasses its Product API application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/schedule.ts",
      (text) => text.replace(
        /case "system-task":\s*return error;/u,
        'case "system-task":\n      return RpcErrors.invalidParams(error.message);',
      ),
    )).join("\n"),
    /Schedule RPC management binding bypasses its Product API application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/schedule.ts",
      (text) => text.replace(
        'method === "schedule.create"',
        'method.startsWith("schedule.")',
      ),
    )).join("\n"),
    /Schedule RPC management binding bypasses its Product API application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/scheduler/application.ts",
      (text) => text.replace(
        'requireString(command.taskId, "Schedule task id")',
        'nonEmpty(command.taskId, "Schedule task id")',
      ),
    )).join("\n"),
    /Schedule definition management lacks one domain application owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/execution-scheduler-facade.ts",
      (text) => `${text}\nthrow new Error("Cannot modify system task");`,
    )).join("\n"),
    /Schedule facades or Correctness adapter retain a second management decision path/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/scheduler/facade.ts",
      (text) => text.replace(
        "return result.result;",
        "return this.scheduler.runTask(id);",
      ),
    )).join("\n"),
    /Schedule facades or Correctness adapter retain a second management decision path/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/scheduler/application.ts",
      (text) => text.replace(
        "    SCHEDULE_MANUAL_ABORT_COMMAND,",
        "",
      ),
    )).join("\n"),
    /Schedule definition management lacks one domain application owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/catalog-application.ts",
      (text) => text.replaceAll(
        "entry.mode === mode && !entry.disabled",
        "entry.mode === mode",
      ),
    )).join("\n"),
    /projection rules lack one immutable domain application owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/protocol/execution-asset-snapshot.ts",
      (text) => text.replace(
        "skills: [...input.skills],",
        'skills: [...input.skills].sort((left, right) => left.id.localeCompare(right.id, "en-US")),',
      ),
    )).join("\n"),
    /do not preserve Skill Authority order/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/execution-asset-cache.ts",
      (text) => text.replace(
        "await assertReadableSkills(snapshot.skills, this.artifacts)",
        "await filterReadableSkills(snapshot.skills, this.artifacts)",
      ),
    )).join("\n"),
    /partial or corrupt Skill catalog/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/execution-asset-cache.ts",
      (text) => text.replace(
        "nextRevision < current.skillCatalogRevision",
        "false",
      ),
    )).join("\n"),
    /do not reject Skill rollback or same-revision equivocation/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/execution-asset-cache.ts",
      (text) => `${text}\nconst duplicateProjection = renderSkillIndex([]);`,
    )).join("\n"),
    /became a second Skill projection owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership([
      ...records,
      {
        relative: "packages/orchestrator/src/runtime/assignment-skill-projection.ts",
        text: "export function createAssignmentSkillProjectionApplication() {}",
      },
    ]).join("\n"),
    /window projection returned to the Kernel package/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/runtime/skill-catalog-window-projection.ts",
      (text) => text.replaceAll('kind: "skill-catalog"', 'kind: "skill-get"'),
    )).join("\n"),
    /Product Skill window projection interprets catalog fields or omits the domain\/query boundary/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => text.replace(
        "entryInstanceEpoch === instanceEpoch",
        "true",
      ),
    )).join("\n"),
    /can regress the immutable product prompt/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => `${text}\nimport { SkillCatalogKernelProjectionApplicationService } from "@zhixing-ai/core/skills/catalog";`,
    )).join("\n"),
    /reconstructs Skill projection/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/orchestrator/src/runtime/kernel-window-prompt.ts",
      (text) => text.replace(
        "readonly segment: DataDrivenSegment;",
        "readonly contributions: readonly unknown[];",
      ),
    )).join("\n"),
    /window prompt contract is product-aware or not finite\/fail-closed/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/orchestrator/src/runtime/session-services.ts",
      (text) => text.replace(
        "target[projection.segment] = projection.content;",
        "for (const contribution of projection.contributions) target[contribution.segment] = contribution.content;",
      ),
    )).join("\n"),
    /window prompt contract is product-aware or not finite\/fail-closed/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/runtime-host/src/runtime-host.ts",
      (text) => text.replace("windowPrompt: product.windowPrompt,", ""),
    )).join("\n"),
    /runtime issuance does not bind the one product-owned Skill window projection/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/trust-administration-adapter.ts",
      (text) => `${text}\nexport const createSkillDirectory = () => undefined;`,
    )).join("\n"),
    /retired parallel Skill management application owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/skill.ts",
      (text) => `${text}\nconst bypass = { kind: "skill-archive" };`,
    )).join("\n"),
    /binding writes Skill GlobalState directly/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/catalog-load-service.ts",
      (text) => text.replaceAll(
        "await this.correctness.stageUsage(`${request.operationId}:usage`,",
        "await this.correctness.stageUsage(request.operationId,",
      ),
    )).join("\n"),
    /load and usage invariants lack one domain application owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/runtime/assignment-skill-adapter.ts",
      (text) => `${text}\nexport interface SkillTextLoader { loadText(): void; }`,
    )).join("\n"),
    /retired parallel Skill load application owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/runtime/assignment-skill-adapter.ts",
      (text) => text.replace(
        "new SkillCatalogLoadApplicationService(",
        "createLegacySkillLoader(",
      ),
    )).join("\n"),
    /omits the domain adapter/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/runtime/assignment-skill-adapter.ts",
      (text) => text.replace(
        "const run = requireRunSkillContext();",
        'const run = optionalRunSkillContext();\n      if (!run) return { kind: "builtin-only" };',
      ),
    )).join("\n"),
    /retains Skill load business orchestration or omits the domain adapter/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/tools-builtin/src/skill.ts",
      (text) => text.replace("await application.load({", "await loader.loadText({"),
    )).join("\n"),
    /load_skill binding must consume only the Skill-owned application contract/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/runtime/kernel-tool-implementation.ts",
      (text) => text.replace(
        "skillCatalogLoad: skillPorts.loadApplication",
        "skillLoader: skillPorts.loader",
      ),
    )).join("\n"),
    /Skill load application binding|retired parallel Skill load application owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/catalog-application.ts",
      (text) => text.replace(
        "const committed = await this.#correctness.commit(mutation);",
        "const committed = await bypassSkillCommit(mutation);",
      ),
    )).join("\n"),
    /fact must use the exact revision returned after authority commit/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/catalog-application.ts",
      (text) => text.replace(
        "export interface SkillCatalogManagementCorrectnessPort {",
        "export interface SkillCatalogManagementCorrectnessPort {\n  readonly anchorEpoch: number;",
      ),
    )).join("\n"),
    /management application is not topology-neutral/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/catalog-management-correctness.ts",
      (text) => text.replace(
        'typeof options.anchorEpoch === "function"',
        "false",
      ),
    )).join("\n"),
    /topology fence lacks one current-generation Correctness adapter/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "createAnchorSkillCatalogManagementCorrectnessPort({",
        "bypassSkillCatalogCorrectness({",
      ),
    )).join("\n"),
    /install one Product API dispatcher with Skill and Delivery contributions/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/index.ts",
      (text) => `${text}\nexport * from "./catalog-management-correctness.js";`,
    )).join("\n"),
    /application contract leaked into its source barrel/,
  );
  // 技能目录变化的事实出口：只由提交成功后的目录拥有者经同一中继与事件桥送达已认证连接，方法层没有重复出口
  const skillAuthoritySource = "packages/core/src/skills/global-state-adapter.ts";
  for (const [relative, transform, label] of [
    ["packages/server/src/rpc/methods/skill.ts",
      (text) => `${text}\nconst restored = (server, fact) => broadcastChanged(server, fact);\n`, "方法层恢复广播"],
    ["packages/server/src/rpc/methods/skill.ts",
      (text) => `${text}\nconst direct = (conn) => conn.notify("skill.changed", {});\n`, "方法层直接通知"],
    [skillAuthoritySource, (text) => replaceOnce(
      replaceOnce(text, 'if (mutation.kind !== "skill-usage") await this.#observeCatalog();', ""),
      "const transaction = await this.#log.transactDurableProjection<",
      "await this.#observeCatalog();\n    const transaction = await this.#log.transactDurableProjection<",
    ), "管理提交前就观察"],
    [skillAuthoritySource, (text) => replaceOnce(
      text, 'if (input.mutation.kind !== "skill-usage") await this.#observeCatalog();', ""), "物化确认不再补偿观察"],
    ["packages/owner-kernel/src/conversation-journal/journal.ts", (text) => replaceOnce(
      text, "await this.#publisher?.afterGlobalCommit?.({", "void ({"), "运行提交后不通知目录拥有者"],
    ["packages/cli/src/serve/conversation-protocol/conversation-access.ts", (text) => replaceOnce(
      text, "await this.#requiredMutationPublisher().afterGlobalCommit?.(input);", "void input;"), "代理不转发"],
    // 两处构造（首次与换代）各注入一次；只去掉首次那一处
    ["packages/cli/src/setup-delivery.ts", (text) => text.replace(
      "catalogChanges: skillCatalogEvents,", ""), "一处适配器构造未注入中继"],
    ["packages/cli/src/serve/command.ts", (text) => replaceOnce(
      text, "skillCatalogEvents: authorityRuntime.skillCatalogEvents,", ""), "组合根不把中继交给 Server"],
    ["packages/server/src/server.ts", (text) => replaceOnce(
      text, "skillCatalogEvents: opts.skillCatalogEvents,", ""), "Server 不把中继交给事件桥"],
    ["packages/rpc/src/event-bridge.ts", (text) => replaceOnce(
      text, "if (!conn.authenticated || conn.closed) continue;", "if (conn.closed) continue;"), "事件桥推给未认证连接"],
  ]) {
    assert.match(
      inspectSkillCatalogApplicationOwnership(mutate(relative, transform)).join("\n"),
      /Skill catalog change facts must leave only the committed catalog owner through the authenticated event bridge/,
      label,
    );
  }
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/skill.ts",
      (text) => text.replace(
        "requireProductApi(ctx.server).query(SKILL_CATALOG_LIST_QUERY",
        "ctx.server.skillCatalog.query(",
      ),
    )).join("\n"),
    /bypasses the Product API dispatcher/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/context.ts",
      (text) => text.replace(
        "productApi?: ProductApiDispatcher",
        "skillCatalog?: SkillCatalogApplication",
      ),
    )).join("\n"),
    /expose only the Product API dispatcher binding/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "new ProductApiDispatcher(",
        "new ProductApiDispatcher(\n      // duplicate construction mutation\n      new ProductApiDispatcher(",
      ),
    )).join("\n"),
    /exactly one Product API dispatcher construction|install one Product API dispatcher/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/server.ts",
      (text) => text.replace(
        "productApi.command(DELIVERY_RESOLVE_UNCERTAIN_COMMAND",
        "ctx.server.runtimeControl.resolveDelivery(",
      ),
    )).join("\n"),
    /delivery\.resolve bypasses the Product API dispatcher/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/context.ts",
      (text) => text.replace(
        "productApi?: ProductApiDispatcher;",
        "resolveDelivery?: (input: unknown) => Promise<unknown>;\n  productApi?: ProductApiDispatcher;",
      ),
    )).join("\n"),
    /expose only the Product API dispatcher binding/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "createDeliveryResolutionProductApiContribution(",
        "createSkillCatalogProductApiContribution(",
      ),
    )).join("\n"),
    /Skill and Delivery contributions/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/delivery/index.ts",
      (text) => `${text}\nexport * from "./application.js";`,
    )).join("\n"),
    /Delivery application source ownership drifted/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership([
      ...records,
      {
        relative: "packages/core/src/delivery/resolution-application.ts",
        text: 'export * from "./application.js";',
      },
    ]).join("\n"),
    /resolution-only source path/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/delivery/application.ts",
      (text) => `${text}\nimport { AuthorityStorageError } from "../authority/index.js";`,
    )).join("\n"),
    /Delivery application source ownership drifted/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/owner-kernel/src/delivery-obligation-correctness.ts",
      (text) => text.replace(
        'new AuthorityStorageError("commit-log-corrupt", error.message',
        'new Error(error.message',
      ),
    )).join("\n"),
    /one narrow Correctness transaction/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/delivery/application.ts",
      (text) => `${text}\ninterface LeakedTopologyFence { readonly anchorEpoch: number }`,
    )).join("\n"),
    /uncertain-resolution application command/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/owner-kernel/src/delivery-control.ts",
      (text) => text.replace(
        "requestedAnchorEpoch !== input.authority.anchorEpoch",
        "false",
      ),
    )).join("\n"),
    /Correctness adapter or application ownership drifted/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/server.ts",
      (text) => text.replace(
        "resolutionFence: createDeliveryResolutionFence(params.anchorEpoch)",
        "anchorEpoch: params.anchorEpoch",
      ),
    )).join("\n"),
    /delivery.resolve bypasses the Product API dispatcher/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/delivery/authority-pipeline.ts",
      (text) => text.replace("this.#application.claim(", "this.#authority.claim("),
    )).join("\n"),
    /attempt lifecycle does not have one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/delivery/authority-pipeline.ts",
      (text) => `${text}\ninterface LegacyPipeline { readonly sender: DeliverySender }`,
    )).join("\n"),
    /send effect is not uniquely domain-owned/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/delivery/channel-effect.ts",
      (text) => `${text}\nconst leakedAuthority: DeliveryAuthority | undefined = undefined;`,
    )).join("\n"),
    /send effect is not uniquely domain-owned/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/delivery/channel-effect.ts",
      (text) => text.replace(
        'kind: "unverified"',
        'kind: "manual-resolution"',
      ),
    )).join("\n"),
    /send effect is not uniquely domain-owned/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/delivery/outbox.ts",
      (text) => `${text}\nconst authorityOrigin = true;`,
    )).join("\n"),
    /send effect is not uniquely domain-owned/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/setup-delivery.ts",
      (text) => text.replace(
        '@zhixing-ai/core/delivery/channel-effect',
        '@zhixing-ai/core',
      ),
    )).join("\n"),
    /send effect is not uniquely domain-owned/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/delivery/index.ts",
      (text) => `${text}\nexport * from "./channel-effect.js";`,
    )).join("\n"),
    /Channel effect leaked through the Delivery source barrel/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/delivery/delivery-authority.ts",
      (text) => replaceOnce(text, "async transactDeliveryLifecycle<Value>(", "async claim<Value>("),
    )).join("\n"),
    /attempt lifecycle does not have one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/delivery/authority.ts",
      (text) => `${text}\nasync function installLifecycleAdmission() {}`,
    )).join("\n"),
    /accepted-work lifecycle does not have one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/delivery/authority-pipeline.ts",
      (text) => `${text}\nfunction settleAcceptedWorkForLifecycle() { return "immediate"; }`,
    )).join("\n"),
    /accepted-work lifecycle does not have one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "boundDeliveryStack?.lifecycle.install({",
        "boundDeliveryStack?.authority.installLifecycleAdmission({",
      ),
    )).join("\n"),
    /accepted-work lifecycle does not have one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/executor-role-runtime.ts",
      (text) => `${text}\nvoid authority.authority.installLifecycleAdmission({});`,
    )).join("\n"),
    /accepted-work lifecycle does not have one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/owner-kernel/src/delivery-obligation-correctness.ts",
      (text) => text.replace(
        "authority.transactDeliveryLifecycle<DeliveryLifecycleCommit<Value>>",
        "authority.claim",
      ),
    )).join("\n"),
    /attempt lifecycle does not have one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/delivery/lifecycle-policy.ts",
      (text) => text.replace(
        "deliveryUnknownOutcomeDisposition",
        "legacyUnknownOutcomeDisposition",
      ),
    )).join("\n"),
    /attempt lifecycle does not have one domain application/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/owner-kernel/src/delivery-participant.ts",
      (text) => `${text}\nvoid deliveryAuthority.prepareEnqueues([]);`,
    )).join("\n"),
    /one domain decision and one narrow Correctness adapter/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/owner-kernel/src/conversation-journal/submission/prepared-submission.ts",
      (text) => text.replace(
        "prepareConversationCommit(",
        "prepareEnqueues(",
      ),
    )).join("\n"),
    /Delivery producer bypasses the obligation participant/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/owner-kernel/src/scheduler-user-notices.ts",
      (text) => text.replace(
        "prepareSchedulerNotices?.(",
        "prepareEnqueues(",
      ),
    )).join("\n"),
    /Delivery producer bypasses the obligation participant/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/product-api/catalog.ts",
      (text) => `${text}\nconst leakedSkillRule = { skillId: "x", disabled: true };`,
    )).join("\n"),
    /domain-neutral/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/index.ts",
      (text) => `${text}\nexport * from "./catalog-application.js";`,
    )).join("\n"),
    /leaked into its source barrel/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/context.ts",
      (text) => text.replace(
        '@zhixing-ai/core/product-api',
        '@zhixing-ai/core',
      ),
    )).join("\n"),
    /expose only the Product API dispatcher binding/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/server/src/rpc/methods/skill.ts",
      (text) => text.replace(
        "throw error;",
        "throw RpcErrors.busy(error.message);",
      ),
    )).join("\n"),
    /changed the pre-migration conflict wire contract/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/index.ts",
      (text) => `${text}\nexport { runSkillSavePipeline } from "./save-pipeline.js";`,
    )).join("\n"),
    /retired parallel Skill save application owner|leaked into its source barrel/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/tools-builtin/src/skill.ts",
      (text) => text.replaceAll(
        '@zhixing-ai/core/skills/catalog',
        '@zhixing-ai/core',
      ),
    )).join("\n"),
    /bypasses its domain subpath|leaked back through core root import/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/runtime/assignment-skill-adapter.ts",
      (text) => `${text}\nconst bypass = scrubSecrets("draft");`,
    )).join("\n"),
    /retains Skill save business orchestration/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/runtime/kernel-tool-implementation.ts",
      (text) => text.replace(
        "skillCatalogSave: skillPorts.saveApplication",
        "skillSaver: skillPorts.saver",
      ),
    )).join("\n"),
    /Skill save application binding/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/catalog-save-service.ts",
      (text) => text.replace(
        /await this\.correctness\.stage\(\s*stagedOperationId!,/u,
        "await bypassSkillSaveStage(",
      ),
    )).join("\n"),
    /stage one stable operation only after content artifact creation/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/catalog-save-service.ts",
      (text) => text.replace(
        "record.recordSeq >= replayRecordSeq",
        "false",
      ),
    )).join("\n"),
    /does not exclude its own durable operation/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/catalog-save-service.ts",
      (text) => text.replace(
        "sameSkillSaveDraft(replayMutation, candidate)",
        "false",
      ),
    )).join("\n"),
    /does not exclude its own durable operation/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/serve/assignment-global-state-ports.ts",
      (text) => text.replace(
        "const requestId = assignmentMutationRequestId({",
        "const requestId = legacyAssignmentMutationRequestId({",
      ),
    )).join("\n"),
    /identity is not shared with the durable assignment mutation ledger/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/catalog-admission-service.ts",
      (text) => text.replace(
        "candidate.digest !== pending.report.candidateDigest",
        "false",
      ),
    )).join("\n"),
    /admission lifecycle lacks one domain application owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/tools-builtin/src/skill.ts",
      (text) => `${text}\nexport interface SkillAdmissionPort { admit(): Promise<void>; }`,
    )).join("\n"),
    /retired parallel Skill admission application owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/runtime/assignment-skill-adapter.ts",
      (text) => text.replace(
        "new SkillCatalogAdmissionApplicationService(",
        "createLegacyAdmissionApplication(",
      ),
    )).join("\n"),
    /does not provide the path-free Skill admission adapter/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/runtime/kernel-tool-implementation.ts",
      (text) => text.replace(
        "skillCatalogAdmission: skillPorts.admissionApplication",
        "skillAdmission: skillPorts.admission",
      ),
    )).join("\n"),
    /Skill admission application binding/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/global-state-adapter.ts",
      (text) => `${text}\nconst revived = "intent:skill-materialization";`,
    )).join("\n"),
    /legacy directory import or filesystem materialization/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/global-state-adapter.ts",
      (text) => text.replace(
        "await this.#assertCommittedMutation(",
        "await Promise.resolve(",
      ),
    )).join("\n"),
    /does not validate committed Authority replay/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/setup-delivery.ts",
      (text) => `${text}\nconst revived = new SkillStore(getSkillsRoot());`,
    )).join("\n"),
    /constructs the retired filesystem Skill owner/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/core/src/skills/index.ts",
      (text) => `${text}\nexport { SkillStore } from "./store.js";`,
    )).join("\n"),
    /source barrel exposes retired filesystem storage/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership([
      ...records,
      {
        relative: "packages/core/src/skills/store.ts",
        text: "export class SkillStore {}",
      },
    ]).join("\n"),
    /retired filesystem Skill owner remains reachable/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/rpc/src/skill-catalog-client.ts",
      (text) => text.replace("requireExactKeys(value, [\"structuralVersion\"]);", "void value;"),
    )).join("\n"),
    /RPC client binding is not uniquely RPC-owned, domain-bound or strict fail-closed/,
  );
  for (const dependency of ["@zhixing-ai/server", "zhixing"]) {
    assert.match(
      inspectSkillCatalogApplicationOwnership(mutate(
        "packages/rpc/src/skill-catalog-client.ts",
        (text) => `${text}\nimport type { Forbidden } from "${dependency}";`,
      )).join("\n"),
      /RPC client binding is not uniquely RPC-owned, domain-bound or strict fail-closed/,
    );
  }
  assert.match(
    inspectSkillCatalogApplicationOwnership([
      ...records,
      {
        relative: "packages/cli/src/runtime/skill-catalog-rpc-client.ts",
        text: 'const revived = "skill.list";',
      },
    ]).join("\n"),
    /leaked back into the CLI Surface package|wire escaped/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/terminal/application.ts",
      (text) => replaceExactlyOnce(text, /client: binding\.client/u, "listAll: async () => []", "shared terminal Skill client"),
    )).join("\n"),
    /does not share one Skill client/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership(mutate(
      "packages/cli/src/runtime/rpc-management-facade.ts",
      (text) => `${text}\nconst revived = \"skill.list\";`,
    )).join("\n"),
    /parallel Skill client mainline|wire escaped/,
  );
  assert.match(
    inspectSkillCatalogApplicationOwnership([
      ...records,
      {
        relative: "packages/channels/feishu/src/skill-surface.ts",
        text: 'const method = "skill.list";',
      },
    ]).join("\n"),
    /unauthorized empty Skill Product API Surface/,
  );
  for (const [relative, pattern, replacement] of [
    ["packages/cli/src/text-session.ts", /client: new SkillCatalogRpcClient\(connection\)/u, "client: {}"],
    ["packages/cli/src/text-session.ts", /skills\?\.dispose\(\)/u, "void skills"],
    ["packages/cli/src/terminal/application.ts", /this\.#skillCommands\?\.dispose\(\)/u, "void this.#skillCommands"],
    ["packages/cli/src/terminal/skill-commands.ts", /options\.client\.onFact\(/u, "otherClient.onFact("],
    ["packages/cli/src/terminal/skill-commands.ts", /this\.#unsubscribe\(\); this\.#unregister\(\);/u, "this.#unsubscribe();"],
  ]) assert.match(inspectSkillCatalogApplicationOwnership(mutate(relative, text => replaceExactlyOnce(
    text, pattern, replacement, `${relative}: shared Skill client lifecycle`,
  ))).join("\n"), /does not share one Skill client/);
});

test("finite dependency syntax and manifests cannot bypass owner or role isolation", () => {
  const guarded = "packages/orchestrator/src/mutation.ts";
  for (const source of [
    'import { SkillStore as Alias } from "@zhixing-ai/core";',
    'export { SkillStore as Alias } from "@zhixing-ai/core";',
    'import * as core from "@zhixing-ai/core";',
    'export * from "@zhixing-ai/core";',
    'const core = await import("@zhixing-ai/core");',
    'const core = require("@zhixing-ai/core");',
    'import core = require("@zhixing-ai/core");',
  ]) {
    assert.match(inspectProductionSource(guarded, source).join("\n"), /forbidden writable owner/);
  }
  assert.match(
    inspectProductionSource(
      "packages/server/src/bad-owner.ts",
      'import { SkillStore } from "@zhixing-ai/core";',
    ).join("\n"),
    /forbidden writable owner import SkillStore/,
  );
  assert.match(
    inspectProductionSource(guarded, "const core = await import(target);").join("\n"),
    /non-literal production module load/,
  );
  assert.deepEqual(
    inspectProductionSource(
      guarded,
      'import type { SchedulerFacade } from "@zhixing-ai/core";',
    ),
    [],
  );
  assert.match(
    inspectProductionSource(
      "packages/server/src/bad.ts",
      'const executor = await import("@zhixing-ai/executor");',
    ).join("\n"),
    /server imports executor/,
  );
  assert.match(
    inspectProductionManifest("packages/server/package.json", {
      dependencies: { "@zhixing-ai/executor": "workspace:*" },
    }).join("\n"),
    /production dependency on executor/,
  );
  assert.deepEqual(
    inspectProductionManifest("packages/server/package.json", {
      devDependencies: { "@zhixing-ai/executor": "workspace:*" },
    }),
    [],
  );
  assert.match(
    inspectProductionManifest("packages/runtime-host/package.json", {
      dependencies: { "@zhixing-ai/mcp": "workspace:*" },
    }).join("\n"),
    /runtime-host declares product dependency/,
  );
});

test("workspace re-export aliases resolve back to the writable owner", async () => {
  const records = [
    {
      relative: "packages/core/src/store.ts",
      text: "export class SkillStore {}",
    },
    {
      relative: "packages/core/src/index.ts",
      text: 'export { SkillStore } from "./store.js";',
    },
    {
      relative: "packages/bridge/src/index.ts",
      text: 'import { SkillStore as LocalStore } from "@zhixing-ai/core"; export { LocalStore as WritableSkill };',
    },
  ];
  const resolver = await buildWorkspaceOwnerExposure(records, new Map([
    ["@zhixing-ai/core", "packages/core/src/index.ts"],
    ["@test/bridge", "packages/bridge/src/index.ts"],
  ]));
  assert.match(
    inspectProductionSource(
      "packages/orchestrator/src/bad.ts",
      'import { WritableSkill as Alias } from "@test/bridge";',
      { resolveOwnerExposure: resolver },
    ).join("\n"),
    /SkillStore as Alias/,
  );
});

test("all public CLI RPC calls are canonical and dynamic forwarders are closed", async () => {
  const stop = await readFile("packages/cli/src/serve/stop.ts", "utf8");
  assert.deepEqual(inspectProductionSource("packages/cli/src/serve/stop.ts", stop), []);
  assert.match(
    inspectProductionSource(
      "packages/cli/src/serve/stop.ts",
      stop.replace('"server.shutdown"', '"server.notRegistered"'),
    ).join("\n"),
    /unknown RPC server\.notRegistered/,
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/runtime/rpc-conversation-facade.ts",
      "client.request(method);",
    ).join("\n"),
    /non-canonical dynamic RPC method/,
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/serve/aliased-client.ts",
      'import { createRpcClient as connect } from "@zhixing-ai/server"; const client = connect({}); client.request(method);',
    ).join("\n"),
    /raw RPC capability createRpcClient acquired outside owner/,
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/runtime/rpc-conversation-facade.ts",
      'class PublicFacade { request(method) { return this.client.request(method); } call() { return this.request("session.send"); } }',
    ).join("\n"),
    /non-canonical dynamic RPC method/,
  );
  const conversation = await readFile(
    "packages/cli/src/runtime/rpc-conversation-facade.ts",
    "utf8",
  );
  assert.deepEqual(
    inspectProductionSource(
      "packages/cli/src/runtime/rpc-conversation-facade.ts",
      conversation,
    ),
    [],
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/runtime/raw-wrapper.ts",
      'import type { CoreHostRpcLink } from "./core-host-connection.js"; export function leak(link: CoreHostRpcLink) { return link; }',
    ).join("\n"),
    /raw RPC capability CoreHostRpcLink acquired outside owner|raw RPC capability returned/,
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/runtime/rpc-leak.ts",
      'export { CoreHostRpcLink as PublicLink } from "./core-host-connection.js";',
    ).join("\n"),
    /raw RPC capability CoreHostRpcLink re-exported/,
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/runtime/rpc-extra.ts",
      'import type { CoreHostRpcLink } from "./core-host-connection.js"; class Extra { constructor(private readonly link: CoreHostRpcLink) {} async read() { return this.link.getClient(); } }',
    ).join("\n"),
    /raw RPC capability CoreHostRpcLink acquired outside owner/,
  );
  const eventBus = await readFile(
    "packages/cli/src/runtime/rpc-event-bus.ts",
    "utf8",
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/runtime/rpc-event-bus.ts",
      eventBus.replaceAll("CoreHostNotificationLink", "CoreHostRpcLink"),
    ).join("\n"),
    /raw RPC capability CoreHostRpcLink acquired outside owner/,
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/runtime/rpc-conversation-facade.ts",
      conversation.replace(
        "constructor(private readonly link: CoreHostRpcLink)",
        "constructor(public readonly link: CoreHostRpcLink)",
      ),
    ).join("\n"),
    /raw RPC capability exposed on parameter property/,
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/runtime/rpc-dynamic.ts",
      'const server = await import("@zhixing-ai/server"); server.createRpcClient({});',
    ).join("\n"),
    /raw RPC namespace capability loaded dynamically/,
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/runtime/rpc-import-equals.ts",
      'import server = require("@zhixing-ai/server"); server.createRpcClient({});',
    ).join("\n"),
    /raw RPC namespace capability import/,
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/runtime/connection-leak.ts",
      'import { CoreHostConnection } from "./core-host-connection.js"; new CoreHostConnection({});',
    ).join("\n"),
    /raw RPC capability CoreHostConnection acquired outside owner/,
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/runtime/rpc-conversation-facade.ts",
      'import type { CoreHostRpcLink } from "./core-host-connection.js"; declare const link: CoreHostRpcLink; export = link;',
    ).join("\n"),
    /raw RPC capability exported from assignment/,
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/runtime/rpc-conversation-facade.ts",
      'import type { CoreHostRpcLink } from "./core-host-connection.js"; export function leak(link: CoreHostRpcLink) { return { link }; }',
    ).join("\n"),
    /raw RPC capability returned from function/,
  );
  assert.match(
    inspectProductionSource(
      "packages/cli/src/runtime/rpc-conversation-facade.ts",
      'import type { CoreHostRpcLink } from "./core-host-connection.js"; export class Leak { constructor(private readonly raw: CoreHostRpcLink) {} readonly value = { raw: this.raw }; }',
    ).join("\n"),
    /raw RPC capability exposed on instance member/,
  );
  const rpcResolver = await buildWorkspaceSymbolExposure([
    {
      relative: "packages/cli/src/runtime/core-host-connection.ts",
      text: "export interface CoreHostRpcLink { getClient(): unknown }",
    },
    {
      relative: "packages/cli/src/runtime/raw-bridge.ts",
      text: 'import type { CoreHostRpcLink as Local } from "./core-host-connection.js"; export type { Local as ForwardedLink };',
    },
    {
      relative: "packages/cli/src/runtime/consumer.ts",
      text: 'import type { ForwardedLink } from "./raw-bridge.js";',
    },
  ], new Set(["CoreHostRpcLink"]));
  assert.match(
    inspectProductionSource(
      "packages/cli/src/runtime/consumer.ts",
      'import type { ForwardedLink } from "./raw-bridge.js"; class Consumer { constructor(private readonly link: ForwardedLink) {} }',
      { resolveRpcExposure: rpcResolver },
    ).join("\n"),
    /raw RPC capability CoreHostRpcLink acquired outside owner/,
  );
  for (const compositionOwner of [
    "packages/cli/src/terminal/application.ts",
    "packages/cli/src/text-session.ts",
    "packages/cli/src/runtime/workspace-command.ts",
  ]) {
    assert.deepEqual(
      inspectProductionSource(
        compositionOwner,
        await readFile(compositionOwner, "utf8"),
      ),
      [],
    );
  }
  const presenter = await readFile(
    "packages/cli/src/runtime/publish-result-presenter.ts",
    "utf8",
  );
  assert.deepEqual(
    inspectProductionSource(
      "packages/cli/src/runtime/publish-result-presenter.ts",
      presenter,
    ),
    [],
  );
  const mesh = await readFile(
    "packages/cli/src/serve/assignment-mesh-adapter.ts",
    "utf8",
  );
  assert.deepEqual(
    inspectProductionSource(
      "packages/cli/src/serve/assignment-mesh-adapter.ts",
      mesh,
    ),
    [],
  );
});

test("scheduler current section freezes old retirement and new AuthorityDelivery", async () => {
  const scheduler = await readFile(
    "research/design/drafts/scheduler-architecture.md",
    "utf8",
  );
  validateSchedulerCurrentArchitecture(scheduler);
  assert.throws(
    () => validateSchedulerCurrentArchitecture(
      scheduler.replace("已整体退役", "只允许一次性排空迁移，排空后删除"),
    ),
    /missing retirement fact|stale migration wording/,
  );
});

test("Conversation directory ordering stays topology-neutral behind one Host collector", async () => {
  const paths = [
    "packages/core/src/conversation/application.ts",
    "packages/cli/src/serve/local-conversation-rpc.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, update) => records.map((record) =>
    record.relative === relative ? { ...record, text: update(record.text) } : record);

  assert.deepEqual(inspectConversationDirectoryTopologyBoundary(records), []);
  assert.match(
    inspectConversationDirectoryTopologyBoundary(mutate(
      "packages/core/src/conversation/application.ts",
      (text) => `${text}\nexport function mergeConversationDirectoryViews(local, remoteEntries) { return { local, remoteEntries }; }`,
    )).join("\n"),
    /topology-shaped Conversation directory helper returned/,
  );
  assert.match(
    inspectConversationDirectoryTopologyBoundary(mutate(
      "packages/core/src/conversation/application.ts",
      (text) => text.replace(
        "readonly entries: readonly ConversationDirectoryEntry[];",
        "readonly remote: readonly ConversationDirectoryEntry[];",
      ),
    )).join("\n"),
    /input is not one finite homogeneous entry projection|learned Host topology/,
  );
  assert.match(
    inspectConversationDirectoryTopologyBoundary(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replace(
        "const merged = mergeConversationDirectoryEntries({",
        "collectedEntries.sort(() => 0);\n    const merged = mergeConversationDirectoryEntries({",
      ),
    )).join("\n"),
    /copied Conversation directory ordering policy/,
  );
  assert.match(
    inspectConversationDirectoryTopologyBoundary(mutate(
      "packages/cli/src/serve/local-conversation-rpc.ts",
      (text) => text.replace(
        ".filter((item) => ids.has(item.conversationId))",
        ".filter(() => true)",
      ),
    )).join("\n"),
    /grouping or authority filtering drifted/,
  );
  assert.match(
    inspectConversationDirectoryTopologyBoundary([
      ...records,
      {
        relative: "packages/cli/src/serve/second-directory-owner.ts",
        text: "mergeConversationDirectoryEntries({ entries: [] });",
      },
    ]).join("\n"),
    /not consumed once by the unique Host collector/,
  );
});

test("Conversation storage implementations stay behind one finite Host adapter", async () => {
  const paths = [
    "packages/cli/src/serve/conversation-storage-infrastructure.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/access-surface.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/conversation-directory.ts",
    "packages/cli/src/runtime/read-only-conversation-query.ts",
    "packages/core/src/context/bootstrap/build-startup-bootstrap.ts",
    "packages/core/src/conversation/application.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, update) => records.map((record) =>
    record.relative === relative ? { ...record, text: update(record.text) } : record);

  assert.deepEqual(inspectConversationStorageBoundary(records), []);
  assert.match(
    inspectConversationStorageBoundary(mutate(
      "packages/cli/src/serve/access-surfaces.ts",
      (text) => `${text}\nimport { ShardedTranscriptStore } from "@zhixing-ai/core/transcript";`,
    )).join("\n"),
    /concrete Conversation storage ShardedTranscriptStore escaped/,
  );
  assert.match(
    inspectConversationStorageBoundary(mutate(
      "packages/cli/src/serve/conversation-directory.ts",
      (text) => text.replace(
        "routeConversation(conversationId: string)",
        "routeConversation?(conversationId: string)",
      ),
    )).join("\n"),
    /directory routing can recreate a concrete fallback owner/,
  );
  assert.match(
    inspectConversationStorageBoundary(mutate(
      "packages/cli/src/runtime/read-only-conversation-query.ts",
      (text) => `${text}\nimport fs from "node:fs/promises";`,
    )).join("\n"),
    /Surface reads concrete storage or physical paths/,
  );
  assert.match(
    inspectConversationStorageBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => `${text}\ncreateConversationStorageInfrastructure({});`,
    )).join("\n"),
    /Host does not compose the single finite Conversation storage boundary/,
  );
  assert.match(
    inspectConversationStorageBoundary([
      ...records,
      {
        relative: "packages/cli/src/serve/advancement-gc.ts",
        text: "export const revived = true;",
      },
    ]).join("\n"),
    /retired physical Conversation liveness bypass returned/,
  );
});

test("Workscene cleanup cursor and walker stay behind finite Host effects", async () => {
  const paths = [
    "packages/cli/src/serve/workscene-storage-cleanup.ts",
    "packages/cli/src/serve/workscene-storage-removal.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/conversation-storage-infrastructure.ts",
    "packages/cli/src/serve/conversation-directory.ts",
    "packages/cli/src/serve/workscene-directory.ts",
    "packages/cli/src/serve/workscene-session-owner.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, update) => records.map((record) =>
    record.relative === relative ? { ...record, text: update(record.text) } : record);

  assert.deepEqual(inspectWorksceneStorageCleanupBoundary(records), []);
  assert.match(
    inspectWorksceneStorageCleanupBoundary(mutate(
      "packages/cli/src/serve/workscene-directory.ts",
      (text) => `${text}\ncreateWorksceneStorageCleanupInfrastructure({ zhixingHome: "foreign" });`,
    )).join("\n"),
    /not constructed once at the Host edge/,
  );
  assert.match(
    inspectWorksceneStorageCleanupBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "createWorksceneStorageCleanupInfrastructure({\n    zhixingHome,",
        "createWorksceneStorageCleanupInfrastructure({",
      ),
    )).join("\n"),
    /not constructed once at the Host edge/,
  );
  assert.match(
    inspectWorksceneStorageCleanupBoundary(mutate(
      "packages/cli/src/serve/workscene-session-owner.ts",
      (text) => `${text}\nimport path from "node:path"; const cursorDirectory = path.join("workscenes", ".cleanup");`,
    )).join("\n"),
    /regained P03 paths, cursor, walker or concrete cleanup/,
  );
  assert.match(
    inspectWorksceneStorageCleanupBoundary(mutate(
      "packages/cli/src/serve/workscene-session-owner.ts",
      (text) => `${text}\ncreateWorksceneStorageCleanup({});`,
    )).join("\n"),
    /Retired Workscene cleanup constructor or fallback returned/,
  );
  // 场景删除适配器须在方法体顶层恰好一次等待唯一清理机制：不委托、委托两次、放进吞错的 try、只发起不等待都拒。
  const sceneRemoval = "        await worksceneStorageCleanup.scenes.removeScene(sceneId);\n";
  for (const after of [
    "        await conversationStorage.forgetScene(sceneId);\n",
    sceneRemoval + sceneRemoval,
    "        try { await worksceneStorageCleanup.scenes.removeScene(sceneId); } catch {}\n",
    "        worksceneStorageCleanup.scenes.removeScene(sceneId);\n",
  ]) {
    assert.match(
      inspectWorksceneStorageCleanupBoundary(mutate(
        "packages/cli/src/serve/command.ts",
        (text) => replaceOnce(text, sceneRemoval, after),
      )).join("\n"),
      /not constructed once at the Host edge/,
    );
  }
});

test("non-topology storage mechanisms stay behind finite Infrastructure edges", async () => {
  const paths = [
    // 第 4 组新检查读取的源文件
    "packages/cli/src/serve/home-authority-sources.ts",
    "packages/providers/src/config-loader.ts",
    "packages/providers/src/credentials-loader.ts",
    "packages/secrets/src/platform-secret-store.ts",
    "packages/secrets/src/vault-secret-store.ts",
    "packages/cli/src/runtime/assignment-skill-adapter.ts",
    "packages/core/src/skills/catalog-application.ts",
    "packages/core/src/skills/package-pagination.ts",
    "packages/core/src/skills/catalog-save-service.ts",
    "packages/core/src/skills/catalog-load-service.ts",
    "packages/core/src/skills/catalog-admission-service.ts",
    "packages/core/src/advancement/application.ts",
    "packages/cli/src/serve/advancement-rubric-library.ts",
    "packages/cli/src/serve/advancement-controller.ts",
    "packages/cli/src/setup-delivery.ts",
    "packages/core/src/authority/artifact-store.ts",
    "packages/core/src/authority/commit-log.ts",
    "packages/core/src/authority/durable-projection-index.ts",
    "packages/core/src/authority/artifact-lifecycle-index.ts",
    "packages/cli/src/serve/status.ts",
    "packages/cli/src/serve/token.ts",
    "packages/cli/src/serve/command.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/serve/anchor-host-shell-lifecycle.ts",
    "packages/cli/src/serve/executor-server-lifecycle.ts",
    "packages/server/src/server-state.ts",
    "packages/server/src/process-lock.ts",
    "packages/cli/src/serve/managed-service.ts",
    "packages/cli/src/logging/runtime.ts",
    "packages/cli/src/logging/bootstrap.ts",
    "packages/cli/src/command-entry.ts",
    "packages/cli/src/terminal/application.ts",
    "packages/core/src/logging/storage.ts",
    "packages/cli/src/runtime/configuration-application.ts",
    "packages/cli/src/runtime/surface-core-host-link.ts",
    "packages/cli/src/runtime/workspace-command.ts",
    "packages/cli/src/serve/backup-command.ts",
    "packages/cli/src/serve/disaster-recovery-command.ts",
    "packages/cli/src/serve/managed-service-runtime.ts",
    "packages/cli/src/serve/mesh-pair-command.ts",
    "packages/cli/src/serve/topology-command.ts",
    "packages/cli/src/runtime/startup-application.ts",
    "packages/runtime-host/src/runtime-host.ts",
    "packages/core/src/conversation/application.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: await readFile(relative, "utf8"),
  })));
  const mutate = (relative, update) => records.map((record) =>
    record.relative === relative ? { ...record, text: update(record.text) } : record);

  assert.deepEqual(inspectStorageRemainderBoundary(records), []);
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/core/src/skills/catalog-application.ts",
      (text) => `${text}\ncreatePlatformSecretStore({ homeDir: "domain" });`,
    )).join("\n"),
    /P01 SecretStore concrete factory production multiplicity|mechanism returned to a demand owner/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/cli/src/runtime/configuration-application.ts",
      (text) => `${text}\ncreatePlatformSecretStore({ homeDir: "duplicate" });`,
    )).join("\n"),
    /P01 SecretStore concrete factory production multiplicity/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/core/src/skills/catalog-application.ts",
      (text) => `${text}\nconst admissionRoot = "zhixing-skill-admission";`,
    )).join("\n"),
    /P05 admission temp escaped|mechanism returned to a demand owner/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/cli/src/runtime/workspace-command.ts",
      (text) => `${text}\nnew AssignmentSkillAdmissionCorrectnessPort({});`,
    )).join("\n"),
    /P05 admission temp adapter production multiplicity/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/runtime-host/src/runtime-host.ts",
      (text) => `${text}\nconst leaked = new FileArtifactStore("authority");`,
    )).join("\n"),
    /P06 file concrete escaped|mechanism returned to a demand owner/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/cli/src/serve/advancement-rubric-library.ts",
      (text) => `${text}\ntype LeakedRubricArtifacts = FileArtifactStore;`,
    )).join("\n"),
    /P06 Advancement Rubric artifact demand boundary drifted/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/cli/src/serve/command.ts",
      (text) => text.replace(
        "artifacts: authorityRuntime.rubricArtifacts,",
        "artifacts: authorityRuntime.artifacts,",
      ),
    )).join("\n"),
    /P06 Advancement Rubric artifact demand boundary drifted/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/cli/src/setup-delivery.ts",
      (text) => text.replace(
        "readonly rubricArtifacts: AdvancementRubricArtifactPort;",
        "readonly rubricArtifacts?: AdvancementRubricArtifactPort;",
      ),
    )).join("\n"),
    /P06 Advancement Rubric artifact demand boundary drifted/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/cli/src/serve/status.ts",
      (text) => `${text}\nexport class FileArtifactStore {}`,
    )).join("\n"),
    /P06 FileArtifactStore definition production multiplicity/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/cli/src/serve/status.ts",
      (text) => `${text}\nconst writer = new ServerStateFile();`,
    )).join("\n"),
    /P13 discovery\/auth\/state\/log ownership|P13 ServerStateFile constructor production multiplicity/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/cli/src/runtime/workspace-command.ts",
      (text) => `${text}\nconst secondWriter = new ServerStateFile();`,
    )).join("\n"),
    /P13 ServerStateFile constructor production multiplicity/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/cli/src/runtime/workspace-command.ts",
      (text) => `${text}\nvoid readServerStateSnapshot();`,
    )).join("\n"),
    /P13 read-only state projection definition\/consumer production multiplicity/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/cli/src/serve/status.ts",
      (text) => `${text}\nconst managed = new NodeManagedServiceAdapter({});`,
    )).join("\n"),
    /P14 NodeManagedServiceAdapter constructor production multiplicity/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/core/src/conversation/application.ts",
      (text) => `${text}\nconst forensic = "llm-error";`,
    )).join("\n"),
    /mechanism returned to a demand owner/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/cli/src/serve/status.ts",
      (text) => `${text}\nconst duplicateLogRoot = path.join(home, "logs", "llm-error");`,
    )).join("\n"),
    /P15 retired private log writer returned/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/core/src/conversation/application.ts",
      (text) => text + '\nimport { LocalLogStore } from "@zhixing-ai/core/logging/storage";',
    )).join("\n"),
    /P15 producer depends on a log reader or store/,
  );
  assert.match(
    inspectStorageRemainderBoundary(mutate(
      "packages/core/src/conversation/application.ts",
      (text) => `${text}\nclass StorageFacade {}`,
    )).join("\n"),
    /unified Storage facade returned/,
  );
  // Anchor 令牌只经一次被等待的本 home 加载（阶段观测包装是等价写法）：换路径实参、重复加载都拒。
  const anchorTokenLoad = "() => loadOrCreateToken(getDefaultTokenPath(zhixingHome)));";
  for (const after of [
    "() => loadOrCreateToken(getDefaultTokenPath(otherHome)));",
    `${anchorTokenLoad}\n  await loadOrCreateToken(getDefaultTokenPath(zhixingHome));`,
  ]) {
    assert.match(
      inspectStorageRemainderBoundary(mutate(
        "packages/cli/src/serve/command.ts",
        (text) => replaceOnce(text, anchorTokenLoad, after),
      )).join("\n"),
      /P13 discovery\/auth\/state\/log ownership or read-only demand boundary drifted/,
    );
  }
  // 第 4 组：备份的平台秘密存储注入优先且同一 home；主 CAS/WAL 只在统一 home 来源的同一根下构造。
  const backupCommand = "packages/cli/src/serve/backup-command.ts";
  const authoritySources = "packages/cli/src/serve/home-authority-sources.ts";
  const preflight = (transform) => withinSegment("async function inspectSetupPreconditions(", "\n}\n", transform);
  assertMutationTable(inspectStorageRemainderBoundary, records, [
    [[[backupCommand, preflight((segment) => segment.replace(
      "options.secretStore ?? createPlatformSecretStore({ homeDir: home })", "createPlatformSecretStore({ homeDir: home })"))]],
      /P01 SecretStore fallback must prefer the injected store for the same home/],
    [[[backupCommand, preflight((segment) => segment.replace(
      "createPlatformSecretStore({ homeDir: home })", "createPlatformSecretStore({ homeDir: otherHome })"))]],
      /P01 SecretStore fallback must prefer the injected store for the same home/],
    [[[authoritySources, 'path.join(root, "executor-authority")', 'path.join(root, "executor")']],
      /P06 CAS\/WAL\/projection physical owner exact-set drifted/],
    [[[authoritySources, 'const root = path.join(home, "distributed-runtime");', 'const root = path.join(home, "other-runtime");']],
      /P06 CAS\/WAL\/projection physical owner exact-set drifted/],
    // 根不来自本构造器的 home
    [[[authoritySources, 'const root = path.join(home, "distributed-runtime");', 'const root = path.join("wrong-home", "distributed-runtime");']],
      /P06 CAS\/WAL\/projection physical owner exact-set drifted/],
    [[[authoritySources, 'const root = path.join(home, "distributed-runtime");', 'const root = path.join(otherHome, "distributed-runtime");']],
      /P06 CAS\/WAL\/projection physical owner exact-set drifted/],
    [[["packages/cli/src/setup-delivery.ts", (text) =>
      `${text}\nexport const strayLog = new FileAuthorityCommitLog(path.join(authorityRoot, "authority"), artifacts);\n`]],
      /P06 CAS\/WAL\/projection physical owner exact-set drifted/],
  ], [
    [[backupCommand, preflight(renameAll(["home", "homeDir"], ["secretStore", "store"]))]],
    [[authoritySources, withinSegment('    const root = path.join(home, "distributed-runtime");',
      "storageMaintenance: options.storageMaintenance,\n    });", renameAll(["root", "distributedRoot"]))]],
  ]);
});

test("disaster-recovery staging keeps one physical adapter and required Host flow", async () => {
  const paths = [
    "packages/cli/src/serve/disaster-recovery-staging.ts",
    "packages/cli/src/serve/disaster-recovery-staging-infrastructure.ts",
    "packages/cli/src/serve/disaster-recovery-target.ts",
    "packages/cli/src/serve/disaster-recovery-authority.ts",
    "packages/cli/src/serve/disaster-recovery-candidate.ts",
    "packages/cli/src/serve/disaster-recovery-installation.ts",
    "packages/cli/src/serve/disaster-recovery-command.ts",
    "packages/cli/src/serve/mesh-runtime-bootstrap.ts",
    "packages/cli/src/serve/mesh-runtime-assembly.ts",
    "packages/cli/src/serve/application-host.ts",
    "packages/cli/src/serve/access-surfaces.ts",
    "packages/cli/src/serve/executor-role-runtime.ts",
    "packages/cli/src/serve/device-removal-cleanup.ts",
  ];
  const records = await Promise.all(paths.map(async (relative) => ({
    relative,
    text: (await readFile(relative, "utf8")).replaceAll("\r\n", "\n"),
  })));
  assert.deepEqual(inspectDisasterRecoveryStagingBoundary(records), []);
  const mutate = (relative, transform) => records.map((record) =>
    record.relative === relative ? { ...record, text: transform(record.text) } : record
  );
  assert.match(
    inspectDisasterRecoveryStagingBoundary(mutate(
      "packages/cli/src/serve/disaster-recovery-target.ts",
      (text) => `import path from "node:path";\n${text}`,
    )).join("\n"),
    /demand-side finite staging boundary drifted/,
  );
  assert.match(
    inspectDisasterRecoveryStagingBoundary(mutate(
      "packages/cli/src/serve/disaster-recovery-staging-infrastructure.ts",
      (text) => text.replace('"disaster-recovery-staging"', '"anchor-transfer-staging"'),
    )).join("\n"),
    /unique physical ownership drifted/,
  );
  assert.match(
    inspectDisasterRecoveryStagingBoundary(mutate(
      "packages/cli/src/serve/application-host.ts",
      (text) => replaceOnce(
        text,
        '        disasterRecoveryStaging,\n      );\n      if (prepared.mode === "removal-retrieval") {',
        '        this.#dependencies.createDisasterRecoveryStaging({ zhixingHome: this.#input.zhixingHome }),\n      );\n      if (prepared.mode === "removal-retrieval") {',
      ),
    )).join("\n"),
    /Host\/bootstrap required instance flow drifted/,
  );
  assert.match(
    inspectDisasterRecoveryStagingBoundary(mutate(
      "packages/cli/src/serve/mesh-runtime-bootstrap.ts",
      (text) => text.replace(
        "readonly disasterRecoveryStaging: DisasterRecoveryStagingArea;",
        "readonly disasterRecoveryStaging?: DisasterRecoveryStagingArea;",
      ),
    )).join("\n"),
    /demand-side finite staging boundary drifted|Host\/bootstrap required instance flow drifted/,
  );
  assert.match(
    inspectDisasterRecoveryStagingBoundary(mutate(
      "packages/cli/src/serve/disaster-recovery-target.ts",
      (text) => text.replace("await context.cleanupTransfer();", "await context.close();"),
    )).join("\n"),
    /demand-side finite staging boundary drifted|exact cleanup ownership drifted/,
  );
  assert.match(
    inspectDisasterRecoveryStagingBoundary(mutate(
      "packages/cli/src/serve/device-removal-cleanup.ts",
      (text) => text.replace(
        "await input.disasterRecoveryStaging.cleanupCurrentDevice(input.signal);",
        "await input.disasterRecoveryStaging.close();",
      ),
    )).join("\n"),
    /exact cleanup ownership drifted/,
  );
  // 三种 bootstrap 变体都携带输入里的同一灾备暂存；Host 三处准备都传入托管的那一个实例。
  assertMutationTable(inspectDisasterRecoveryStagingBoundary, records, [
    [[["packages/cli/src/serve/mesh-runtime-bootstrap.ts",
      "      disasterRecoveryStaging: input.disasterRecoveryStaging,\n      trustedIdentities: [],\n", "      trustedIdentities: [],\n"]],
      /Host\/bootstrap required instance flow drifted/],
    [[["packages/cli/src/serve/application-host.ts", "        disasterRecoveryStaging,\n      );\n      if (reprepared.mode",
      "        otherDisasterStaging,\n      );\n      if (reprepared.mode"]],
      /Host\/bootstrap required instance flow drifted/],
  ]);
});

test("runtime logging P15 rejects reverse reader dependencies and private writers", async () => {
  const paths = ["packages/cli/src/logging/runtime.ts", "packages/core/src/logging/storage.ts", "packages/core/src/conversation/application.ts", "packages/cli/src/logging/bootstrap.ts", "packages/cli/src/command-entry.ts"];
  const records = await Promise.all(paths.map(async relative => ({ relative, text: await readFile(relative, "utf8") })));
  const inspect = (input) => inspectStorageRemainderBoundary(input).filter(failure => failure.includes("P15"));
  assert.deepEqual(inspect(records), []);
  const append = text => records.map(record => record.relative === paths[2] ? { ...record, text: record.text + text } : record);
  assert.match(inspect(append('\nimport { LocalLogStore } from "@zhixing-ai/core/logging/storage";')).join("\n"), /producer depends on a log reader or store/);
  assert.match(inspect(append('\nconst privateRoot = path.join(home, "logs", "llm-error");')).join("\n"), /retired private log writer returned/);
  assert.match(inspect(append('\nnew LogRecorder(store, {});')).join("\n"), /production recorder.*multiplicity/);
  assert.match(inspect(records.map(record => record.relative === paths[0]
    ? { ...record, text: record.text.replace("takeEntryLogging() ?? createBootstrapLogging(mode)", "createBootstrapLogging(mode)") }
    : record)).join("\n"), /unique runtime log owner/);
});

test("S7 behavior evidence is declared in its files and run by s7:lint", async () => {
  assert.deepEqual(await inspectBehaviorEvidence(), []);
  const entry = { responsibility: "r", file: "packages/x.test.ts", test: "does it" };
  const files = new Map([
    ["packages/x.test.ts", 'describe("d", () => { it("does it", () => {}); });'],
    ["package.json", JSON.stringify({ scripts: { "s7:lint": "node scripts/s7-behavior.mjs" } })],
  ]);
  const read = (overrides = {}) => async (relative) => {
    const text = overrides[relative] ?? files.get(relative);
    if (text === undefined) throw new Error(`missing ${relative}`);
    return text;
  };
  // 引号写法与 test/it 别名不影响
  assert.deepEqual(await inspectBehaviorEvidence([entry], read({ "packages/x.test.ts": "test('does it', () => {});" })), []);
  assert.deepEqual(await inspectBehaviorEvidence([entry], read()), []);
  for (const overrides of [
    { "packages/x.test.ts": 'it("does it differently", () => {});' },
    { "packages/x.test.ts": '// it("does it", () => {});' },
    { "packages/x.test.ts": 'const name = "does it";' },
  ]) {
    assert.match((await inspectBehaviorEvidence([entry], read(overrides))).join("\n"), /S7 behavior evidence is missing: does it/);
  }
  assert.match((await inspectBehaviorEvidence([{ ...entry, file: "packages/gone.test.ts" }], read())).join("\n"),
    /S7 behavior evidence is missing/);
  assert.match(
    (await inspectBehaviorEvidence([entry], read({ "package.json": JSON.stringify({ scripts: { "s7:lint": "node x.mjs" } }) }))).join("\n"),
    /s7:lint does not run the S7 behavior evidence/,
  );
  // 参数化声明按模板认；空登记、空 cases 都拒
  const each = { ...entry, test: "does %s", cases: ["does a", "does b"] };
  assert.deepEqual(await inspectBehaviorEvidence([each], read({ "packages/x.test.ts": 'it.each(["a", "b"])("does %s", () => {});' })), []);
  assert.match((await inspectBehaviorEvidence([], read())).join("\n"), /S7 behavior evidence registry is empty/);
  assert.match((await inspectBehaviorEvidence([{ ...each, cases: [] }], read({ "packages/x.test.ts": 'it.each(["a"])("does %s", () => {});' }))).join("\n"),
    /S7 behavior evidence has empty cases/);
});

test("S7 behavior evidence passes only when each registered case was collected once and passed", () => {
  const root = path.resolve("/repo");
  const file = "packages/x.test.ts";
  const report = (...results) => ({ testResults: [{ name: path.join(root, file), assertionResults: results }] });
  const result = (title, status = "passed") => ({ title, status, fullName: title, ancestorTitles: [] });
  const entry = { responsibility: "r", file, test: "does it" };
  const each = { responsibility: "r", file, test: "does %s", cases: ["does a", "does b"] };
  assert.deepEqual(behaviorEvidenceFailures(report(result("does it"), result("other", "skipped")), root, [entry]), []);
  assert.deepEqual(behaviorEvidenceFailures(report(result("does a"), result("does b")), root, [each]), []);
  for (const [name, input, evidence, expected] of [
    ["空登记", report(result("does it")), [], /registry is empty/],
    ["空结果", { testResults: [] }, [entry], /was not collected: does it/],
    ["名字不符（运行器把它当作被过滤而跳过）", report(result("does it again", "skipped")), [entry], /was not collected: does it/],
    ["跳过", report(result("does it", "skipped")), [entry], /did not pass \(skipped\)/],
    ["todo", report(result("does it", "todo")), [entry], /did not pass \(todo\)/],
    ["失败", report(result("does it", "failed")), [entry], /did not pass \(failed\)/],
    ["同名多例", report(result("does it"), result("does it")), [entry], /ambiguous \(2 cases\)/],
    ["参数化缺一例", report(result("does a")), [each], /was not collected: does b/],
    ["别的文件里的同名用例", { testResults: [{ name: path.join(root, "packages/y.test.ts"), assertionResults: [result("does it")] }] }, [entry],
      /was not collected: does it/],
  ]) {
    assert.match(behaviorEvidenceFailures(input, root, evidence).join("\n"), expected, name);
  }
});
