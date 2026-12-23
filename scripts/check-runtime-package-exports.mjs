import { access, glob, readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const requireFromCore = createRequire(
  new URL("../packages/core/package.json", import.meta.url),
);
const {
  ScriptKind,
  ScriptTarget,
  createSourceFile,
  isExportDeclaration,
  isStringLiteral,
} = requireFromCore("typescript");

const [
  coreRoot,
  coreTypes,
  coreEvents,
  coreConversationApplication,
  coreAdvancementApplication,
  coreSkillCatalog,
  coreSkillCatalogCorrectness,
  coreScheduleApplication,
  coreDeliveryApplication,
  coreChannelDeliveryEffect,
  coreDeviceAdministrationApplication,
  coreProductApi,
  coreTrustAdministration,
  coreAuthority,
  corePersistence,
  coreProtocol,
  coreWorkspaceAdministration,
  orchestratorRuntime,
  orchestratorAdvancement,
  rpcRoot,
  rpcSkillCatalogClient,
  ownerKernelDelivery,
  ownerKernelConversationControl,
  ownerKernelControlAdmission,
  ownerKernelConversationAssignment,
  ownerKernelSessionStateAdapter,
  server,
  runtimeHost,
  runtimeHostSessionAdapter,
  runtimeHostConversationProjection,
  executor,
  executorRuntimeRole,
  executorAssignmentLedger,
  mesh,
  meshHandshake,
  meshPairing,
  meshTransport,
  meshDeviceKeyStore,
  meshDeviceReadiness,
  meshCredentialExposure,
  secrets,
] = await Promise.all([
  import("../packages/core/dist/index.js"),
  import("../packages/core/dist/types/index.js"),
  import("../packages/core/dist/events/index.js"),
  import("../packages/core/dist/conversation/application.js"),
  import("../packages/core/dist/advancement/application.js"),
  import("../packages/core/dist/skills/catalog-application.js"),
  import("../packages/core/dist/skills/catalog-management-correctness.js"),
  import("../packages/core/dist/scheduler/application.js"),
  import("../packages/core/dist/delivery/application.js"),
  import("../packages/core/dist/delivery/channel-effect.js"),
  import("../packages/core/dist/device-administration/application.js"),
  import("../packages/core/dist/product-api/catalog.js"),
  import("../packages/core/dist/trust-administration/application.js"),
  import("../packages/core/dist/authority/index.js"),
  import("../packages/core/dist/persistence/index.js"),
  import("../packages/core/dist/protocol/index.js"),
  import("../packages/core/dist/environment/workspace-administration.js"),
  import("../packages/orchestrator/dist/runtime/index.js"),
  import("../packages/orchestrator/dist/advancement/index.js"),
  import("../packages/rpc/dist/index.js"),
  import("../packages/rpc/dist/skill-catalog-client.js"),
  import("../packages/owner-kernel/dist/delivery.js"),
  import("../packages/owner-kernel/dist/conversation-control.js"),
  import("../packages/owner-kernel/dist/control-admission.js"),
  import("../packages/owner-kernel/dist/conversation-assignment.js"),
  import("../packages/owner-kernel/dist/session-state-adapter.js"),
  import("../packages/server/dist/index.js"),
  import("../packages/runtime-host/dist/index.js"),
  import("../packages/runtime-host/dist/session-adapter.js"),
  import("../packages/runtime-host/dist/conversation-runtime-projection.js"),
  import("../packages/executor/dist/index.js"),
  import("../packages/executor/dist/runtime-role.js"),
  import("../packages/executor/dist/assignment-ledger.js"),
  import("../packages/mesh/dist/index.js"),
  import("../packages/mesh/dist/handshake.js"),
  import("../packages/mesh/dist/pairing-public.js"),
  import("../packages/mesh/dist/transport.js"),
  import("../packages/mesh/dist/device-key-store.js"),
  import("../packages/mesh/dist/device-readiness.js"),
  import("../packages/mesh/dist/credential-exposure.js"),
  import("../packages/secrets/dist/index.js"),
]);

const retiredServerCompatibilityValues = [
  "ConfirmationHub",
  "ConversationManager",
  "EphemeralRunBuffer",
  "WorksceneBusyError",
  "generateConversationId",
  "runTurnWithCommit",
  "CONFIRMATION_NOTIFICATIONS",
  "SESSION_NOTIFICATIONS",
  "createActivityBroadcast",
  "createConfirmationBridge",
  "createControlSessionEventEnvelope",
  "createEventBridge",
  "createObserverBroadcast",
  "createRunEventForwarder",
  "toWireAgentResult",
  "TrustDirectory",
];

const ownerServiceCanonicalValues = [
  "AdvancementController",
  "ProxyMessageScheduler",
  "buildAdvancementProxyMessage",
  "createAdvancementRecoveryMaintenance",
  "dispatchAdvancementReviewResult",
  "renderRecentContextFromMessages",
];

const ownerKernelControlAdmissionValues = [
  "ControlAdmissionJournal",
  "channelSurfacePrincipal",
  "createConversationControlEnvelope",
  "createInitialControlEnvelope",
];

const ownerKernelConversationAssignmentValues = [
  "ConversationRunJournal",
  "InProcessConversationDispatcher",
];

retiredServerCompatibilityValues.push(
  ...ownerServiceCanonicalValues,
  "DEFAULT_SESSION_TOKEN_BUDGET",
);

const runtimeHostCanonicalValues = {
  createOwnerRuntimeAdapter: runtimeHostSessionAdapter,
};

const runtimeHostLegacyNames = [
  "CliSegmentDeps",
  "CliSegmentDepsInput",
  "RuntimeFactoryOptions",
  "createCliRuntimeFactory",
  "createCliSegmentDeps",
  "createServeSegmentDeps",
  "createServerRuntimeAdapter",
  "createRuntimeHostFactory",
];

const executorCanonicalValues = [
  "createExecutorRole",
  "createInProcessRuntimeFactory",
];

const executorAssignmentLedgerValues = [
  "ConversationAssignmentLedger",
  "InProcessAssignmentSubmission",
];

const meshCanonicalValues = {
  connectAuthenticatedMesh: meshHandshake,
  createAuthenticatedMeshServer: meshHandshake,
  SecureMeshConnection: meshTransport,
  persistDeviceKey: meshDeviceKeyStore,
  loadDeviceKey: meshDeviceKeyStore,
  deleteDeviceKey: meshDeviceKeyStore,
  evaluateDeviceReadiness: meshDeviceReadiness,
  assertDeviceReadyForRole: meshDeviceReadiness,
  nextDeviceOnboardingStep: meshDeviceReadiness,
  createCredentialExposureRecord: meshCredentialExposure,
  projectDeviceCredentialRevocation: meshCredentialExposure,
};

const migrationPackageSurfaces = [
  {
    packageName: "orchestrator",
    rootAbsent: true,
    entries: [
      ["./runtime", "runtime/index", "assembleSession"],
      ["./security", "security/index", "createToolSecurity"],
      ["./profile", "profile/index", "mainProfile"],
      ["./subagent", "subagent/index", "runChildAgent"],
      ["./confirmation", "confirmation/index", "resolveSubAgentResolver"],
      ["./tools", "tools/index", "createTaskTool"],
      ["./orchestration", "orchestration/index", "OrchestrationRunnerV1"],
      ["./advancement", "advancement/index", "createAdvancementRuntime"],
    ],
  },
  {
    packageName: "core",
    retired: [["./delivery/resolution-application", "delivery/resolution-application"], ["./loop", "loop/index"], ["./tool-loop", "tool-loop/index"]],
    entries: [
      ["./skills/catalog", "skills/catalog-application", "SkillCatalogApplicationService"],
      [
        "./skills/catalog-correctness",
        "skills/catalog-management-correctness",
        "createAnchorSkillCatalogManagementCorrectnessPort",
      ],
      ["./product-api", "product-api/catalog", "ProductApiDispatcher"],
      ["./types", "types/index"],
      ["./test-support/mock-provider", "test-support/mock-provider", "MockLLMProvider"],
      ["./confirmation", "confirmation/index"],
      ["./channels", "channels/index"],
      ["./identity", "identity/index"],
      ["./interrupt", "interrupt/index"],
      ["./paths", "paths"],
      ["./typeahead", "typeahead/index", "DefaultTypeaheadBroker"],
      ["./skills/admission", "skills/admission"],
      ["./skills/archive", "skills/archive", "encodeSkillPackageArchive"],
      [
        "./skills/global-state",
        "skills/global-state-adapter",
        "AnchorSkillGlobalStateAdapter",
      ],
      ["./skills/id", "skills/id"],
      ["./workscene", "workscene/index", "AnchorWorksceneGlobalStateAdapter"],
      ["./workscene/types", "workscene/types"],
      [
        "./trust-administration",
        "trust-administration/application",
        "TrustAdministrationApplicationService",
      ],
      [
        "./scheduler/application",
        "scheduler/application",
        "ScheduleManagementApplicationService",
      ],
      [
        "./conversation/application",
        "conversation/application",
        "ConversationDirectoryApplicationService",
      ],
      ["./advancement/application", "advancement/application", "AdvancementApplicationService"],
      ["./workscene/application", "workscene/application", "WorksceneApplicationService"],
      [
        "./delivery/application",
        "delivery/application",
        "DeliveryUncertainResolutionApplicationService",
      ],
      ["./delivery/channel-effect", "delivery/channel-effect", "createChannelDeliveryEffect"],
      [
        "./device-administration/application",
        "device-administration/application",
        "DeviceAdministrationApplicationService",
      ],
      [
        "./device-administration/correctness",
        "device-administration/correctness",
        "createDeviceAdministrationCurrentRemovalAdmissionPort",
      ],
      [
        "./backup-recovery/application",
        "backup-recovery/application",
        "BackupRecoveryAdministrationApplicationService",
      ],
      [
        "./environment/workspace-administration",
        "environment/workspace-administration",
        "WorkspaceAdministrationApplicationService",
      ],
      [
        "./environment/workspace-probe-persistence",
        "environment/workspace-probe-persistence",
        "WorkspaceProbePersistencePort",
      ],
      [
        "./environment/workspace-binding-generation-persistence",
        "environment/workspace-binding-generation-persistence",
        "WorkspaceBindingGenerationPersistencePort",
      ],
      [
        "./environment/workspace-binding-catalog-persistence",
        "environment/workspace-binding-catalog-persistence",
        "WorkspaceBindingCatalogPersistencePort",
      ],
    ],
  },
  {
    packageName: "owner-kernel",
    rootAbsent: true,
    entries: [
      ["./conversation-owner-authority", "conversation-owner-authority"],
      ["./startup-definitions", "startup-definitions"],
      ["./types", "types", "SessionRuntime"],
      ["./runtime", "runtime", "ConversationManager"],
      ["./conversation-manager", "conversation-manager", "ConversationManager"],
      [
        "./conversation-agent-turn-admission",
        "conversation-agent-turn-admission",
        "createConversationAgentTurnAdmissionPort",
      ],
      [
        "./conversation-control",
        "conversation-control",
        "createConversationResolutionFence",
      ],
      ["./run-turn", "run-turn", "runTurnWithCommit"],
      ["./ephemeral-run-buffer", "ephemeral-run-buffer", "EphemeralRunBuffer"],
      ["./confirmation-hub", "confirmation-hub", "ConfirmationHub"],
      ["./control-admission", "control-admission", "ControlAdmissionJournal"],
      [
        "./conversation-assignment",
        "conversation-assignment",
        "ConversationRunJournal",
      ],
      ["./job-assignment", "job-assignment", "JobJournal"],
      ["./job-run-state-index", "job-run-state-index"],
      ["./delivery", "delivery", "createOwnerDeliveryParticipant"],
      ["./resource-governor", "resource-governor", "AnchorResourceGovernor"],
      ["./scheduler-authority", "scheduler-authority", "AnchorScheduler"],
      [
        "./scheduler-global-state",
        "scheduler-global-state",
        "AnchorSchedulerGlobalStateAdapter",
      ],
      [
        "./conversation-assignment-authority",
        "conversation-assignment-authority",
        "ConversationAssignmentAuthority",
      ],
      [
        "./job-assignment-authority",
        "job-assignment-authority",
        "JobAssignmentAuthority",
      ],
      [
        "./scheduler-job-commit",
        "scheduler-job-commit",
        "SchedulerJobCommitParticipant",
      ],
      [
        "./scheduler-conversation-publisher",
        "scheduler-conversation-publisher",
        "SchedulerConversationMutationPublisher",
      ],
      [
        "./scheduler-user-notices",
        "scheduler-user-notices",
        "SchedulerUserNoticeJournal",
      ],
      [
        "./global-mutation-commit-coordinator",
        "global-mutation-commit-coordinator",
        "GlobalMutationCommitCoordinator",
      ],
      [
        "./global-mutation-participant",
        "global-mutation-participant",
        "GlobalMutationCommitParticipant",
      ],
      [
        "./deferred-global-intent-review",
        "deferred-global-intent-review",
        "DeferredGlobalIntentAnchorReviewService",
      ],
      [
        "./deferred-global-intents",
        "deferred-global-intents",
        "DeferredGlobalIntentRepository",
      ],
      [
        "./channel-challenge-outbox",
        "channel-challenge-outbox",
        "ChannelChallengeOutbox",
      ],
      [
        "./conversation-transfer",
        "conversation-transfer",
        "ConversationTransferSource",
      ],
      [
        "./session-state-adapter",
        "session-state-adapter",
        "ConversationSessionStateAdapter",
      ],
      [
        "./test-support/s7-durable",
        "test-support/s7-durable",
        "createOwnerKernelS7DurableScenarios",
      ],
    ],
  },
  {
    packageName: "owner-services",
    rootAbsent: true,
    retired: [
      ["./advancement/review-dispatch", "advancement/review-dispatch"],
      [
        "./advancement/review-application-bridge",
        "advancement/review-application-bridge",
      ],
      ["./advancement/proxy-content", "advancement/proxy-content"],
    ],
    entries: [
      ["./advancement", "advancement/index", "AdvancementController"],
      [
        "./advancement/controller",
        "advancement/controller",
        "AdvancementController",
      ],
      [
        "./advancement/proxy-scheduler",
        "advancement/proxy-scheduler",
        "ProxyMessageScheduler",
      ],
      [
        "./advancement/recovery-maintenance",
        "advancement/recovery-maintenance",
        "createAdvancementRecoveryMaintenance",
      ],
      [
        "./advancement/review-external-mechanism",
        "advancement/review-external-mechanism",
        "createAdvancementReviewExternalMechanism",
      ],
      [
        "./advancement/review-attempt-correctness",
        "advancement/review-attempt-correctness",
        "createAdvancementReviewAttemptApplication",
      ],
      [
        "./deferred-schedule-intent",
        "deferred-schedule-intent",
        "DeferredScheduleIntentProducer",
      ],
    ],
  },
  {
    packageName: "rpc",
    entries: [["./skill-catalog-client", "skill-catalog-client", "SkillCatalogRpcClient"]],
  },
  {
    packageName: "runtime-host",
    entries: [
      [
        "./conversation-runtime-projection",
        "conversation-runtime-projection",
        "ConversationRuntimeProjection",
      ],
    ],
  },
];

const CORE_RESTRICTED_ROOT_SOURCES = new Set([
  "./events/index.js",
  "./types/index.js",
]);

const failures = [];
await verifyCoreRestrictedRoot(failures);
await verifyAgentEnginePackageBoundary(failures);
await verifyMigrationPackageSurfaces(failures);
await verifyCorePackageExports(failures);
await verifyOwnerKernelConversationControlExport(failures);
await verifyOwnerKernelRetiredCompatibilitySurface(failures);
await verifyRpcSkillCatalogClientExport(failures);
await verifyRuntimeHostProductBoundary(failures);
if (typeof orchestratorRuntime.assembleSession !== "function") {
  failures.push("orchestrator-agent-runtime:invalid-runtime-boundary");
}

async function verifyCoreRestrictedRoot(failures) {
  const packageRoot = new URL("../packages/core/", import.meta.url);
  const rootSource = await readFile(new URL("src/index.ts", packageRoot), "utf8");
  if (!isRestrictedCoreRootSource(rootSource)) {
    failures.push("core-exports:root:invalid-restricted-surface");
  }

  const expectedRuntime = new Set([
    ...Object.keys(coreTypes),
    ...Object.keys(coreEvents),
  ]);
  const actualRuntime = Object.keys(coreRoot);
  if (typeof coreTypes.buildRunRecord !== "function" || typeof coreRoot.buildRunRecord !== "function") {
    failures.push("core-exports:./types:missing-run-record-builder");
  }
  if (
    actualRuntime.length !== expectedRuntime.size ||
    actualRuntime.some((name) => !expectedRuntime.has(name))
  ) {
    failures.push("core-exports:root:runtime-exact-set-drift");
  }

  const equivalentSourceFixture = `
// Formatting and comments do not change the restricted export contract.
export * from './types/index.js'
export * from './events/index.js';
`;
  if (!isRestrictedCoreRootSource(equivalentSourceFixture)) {
    failures.push("core-exports:root:equivalent-source-counterexample-rejected");
  }
  const forbiddenValueFixture = `
export * from "./types/index.js";
export * from "./events/index.js";
export * from "./security/index.js";
`;
  if (isRestrictedCoreRootSource(forbiddenValueFixture)) {
    failures.push("core-exports:root:illegal-value-reexport-undetected");
  }
  const forbiddenTypeFixture = `
export * from "./types/index.js";
export * from "./events/index.js";
export type * from "./security/index.js";
`;
  if (isRestrictedCoreRootSource(forbiddenTypeFixture)) {
    failures.push("core-exports:root:illegal-type-reexport-undetected");
  }
}

function isRestrictedCoreRootSource(source) {
  const sourceFile = createSourceFile(
    "packages/core/src/index.ts",
    source,
    ScriptTarget.ESNext,
    true,
    ScriptKind.TS,
  );
  if (
    sourceFile.parseDiagnostics.length > 0 ||
    sourceFile.statements.length !== CORE_RESTRICTED_ROOT_SOURCES.size
  ) {
    return false;
  }

  const seen = new Set();
  for (const statement of sourceFile.statements) {
    if (
      !isExportDeclaration(statement) ||
      statement.isTypeOnly ||
      statement.exportClause !== undefined ||
      !statement.moduleSpecifier ||
      !isStringLiteral(statement.moduleSpecifier)
    ) {
      return false;
    }
    const sourceName = statement.moduleSpecifier.text;
    if (
      !CORE_RESTRICTED_ROOT_SOURCES.has(sourceName) ||
      seen.has(sourceName)
    ) {
      return false;
    }
    seen.add(sourceName);
  }
  return seen.size === CORE_RESTRICTED_ROOT_SOURCES.size;
}

async function verifyMigrationPackageSurfaces(failures) {
  const packageRoots = {
    core: coreRoot,
    rpc: rpcRoot,
    "runtime-host": runtimeHost,
  };
  for (const {
    packageName,
    entries,
    retired = [],
    rootAbsent = false,
  } of migrationPackageSurfaces) {
    const packageRoot = new URL(`../packages/${packageName}/`, import.meta.url);
    const [manifestText, build] = await Promise.all([
      readFile(new URL("package.json", packageRoot), "utf8"),
      readFile(new URL("tsup.config.ts", packageRoot), "utf8"),
    ]);
    const manifest = JSON.parse(manifestText);
    const rootSource = rootAbsent
      ? ""
      : await readFile(new URL("src/index.ts", packageRoot), "utf8");
    const rootRuntime = packageRoots[packageName] ?? {};
    if (rootAbsent) {
      const expectedSubpaths = new Set(entries.map(([subpath]) => subpath));
      const actualSubpaths = Object.keys(manifest.exports ?? {});
      if (
        Object.hasOwn(manifest, "types") ||
        actualSubpaths.length !== expectedSubpaths.size ||
        actualSubpaths.some((subpath) => !expectedSubpaths.has(subpath)) ||
        build.includes('"src/index.ts"')
      ) {
        failures.push(`${packageName}-exports:root:retired-surface`);
      }
      for (const relative of [
        "src/index.ts",
        "dist/index.d.ts",
        "dist/index.js",
      ]) {
        try {
          await access(new URL(relative, packageRoot));
          failures.push(`${packageName}-exports:root:retired-target:${relative}`);
        } catch {
          // A fresh build must not recreate the retired package root.
        }
      }
      await verifyNoProductionBarePackageImport(
        `@zhixing-ai/${packageName}`,
        failures,
      );
    }
    for (const [subpath, target, rootLeakToken] of entries) {
      const conditions = manifest.exports?.[subpath];
      const expectedTypes = `./dist/${target}.d.ts`;
      const expectedImport = `./dist/${target}.js`;
      if (
        conditions?.types !== expectedTypes ||
        conditions?.import !== expectedImport
      ) {
        failures.push(
          `${packageName}-exports:${subpath}:invalid-canonical-subpath`,
        );
      }
      for (const [candidate, candidateConditions] of Object.entries(
        manifest.exports ?? {},
      )) {
        if (
          candidate !== subpath &&
          candidateConditions &&
          typeof candidateConditions === "object" &&
          (candidateConditions.types === conditions?.types ||
            candidateConditions.import === conditions?.import)
        ) {
          failures.push(`${packageName}-exports:${candidate}:duplicate:${subpath}`);
        }
      }
      const sourceEntry = `"src/${target}.ts"`;
      if (build.split(sourceEntry).length - 1 !== 1) {
        failures.push(`${packageName}-exports:${subpath}:invalid-build-entry`);
      }
      const rootSourcePath = `./${target}.js`;
      if (
        !rootAbsent &&
        rootLeakToken !== undefined &&
        (rootSource.includes(rootSourcePath) ||
          rootSource.includes(rootLeakToken) ||
          Object.hasOwn(rootRuntime, rootLeakToken))
      ) {
        failures.push(`${packageName}-exports:${subpath}:root-leak`);
      }
      for (const targetPath of [expectedTypes, expectedImport]) {
        try {
          await access(new URL(targetPath.slice(2), packageRoot));
        } catch {
          failures.push(
            `${packageName}-exports:${subpath}:${targetPath}:missing-fresh-target`,
          );
        }
      }
    }
    for (const [subpath, target] of retired) {
      if (
        subpath in (manifest.exports ?? {}) ||
        build.includes(`"src/${target}.ts"`) ||
        rootSource.includes(target)
      ) {
        failures.push(`${packageName}-exports:${subpath}:retired-surface`);
      }
      for (const suffix of [".d.ts", ".js"]) {
        try {
          await access(new URL(`dist/${target}${suffix}`, packageRoot));
          failures.push(
            `${packageName}-exports:${subpath}:retired-target:dist/${target}${suffix}`,
          );
        } catch {
          // Fresh builds must not recreate retired package-surface artifacts.
        }
      }
    }
  }
}

async function verifyNoProductionBarePackageImport(packageName, failures) {
  const repositoryRoot = new URL("../", import.meta.url);
  const escapedPackageName = packageName.replace(
    /[.*+?^${}()|[\]\\]/gu,
    "\\$&",
  );
  const bareImport = new RegExp(
    `(?:\\bfrom\\s*|\\bimport\\s*(?:\\(\\s*)?|\\brequire\\s*\\(\\s*)["']${escapedPackageName}["']`,
    "u",
  );
  for await (const relative of glob("packages/**/src/**/*.ts", {
    cwd: repositoryRoot,
    exclude: [
      "packages/**/__tests__/**",
      "packages/**/*.test.ts",
      "packages/**/*.spec.ts",
    ],
  })) {
    const source = await readFile(
      new URL(relative.replaceAll("\\", "/"), repositoryRoot),
      "utf8",
    );
    if (bareImport.test(source)) {
      failures.push(`${packageName}-exports:root:production-consumer:${relative}`);
    }
  }
}

async function verifyOwnerKernelConversationControlExport(failures) {
  const packageRoot = new URL("../packages/owner-kernel/", import.meta.url);
  const manifest = JSON.parse(
    await readFile(new URL("package.json", packageRoot), "utf8"),
  );
  const canonical = manifest.exports?.["./conversation-control"];
  if (
    canonical?.types !== "./dist/conversation-control.d.ts" ||
    canonical?.import !== "./dist/conversation-control.js" ||
    typeof ownerKernelConversationControl.createConversationResolutionFence !==
      "function" ||
    typeof ownerKernelConversationControl.parseConversationResolutionFence !==
      "function"
  ) {
    failures.push(
      "owner-kernel-exports:conversation-control:invalid-runtime-boundary",
    );
  }
  for (const [subpath, conditions] of Object.entries(manifest.exports ?? {})) {
    if (
      subpath !== "./conversation-control" &&
      conditions &&
      typeof conditions === "object" &&
      (conditions.types === canonical?.types || conditions.import === canonical?.import)
    ) {
      failures.push(
        `owner-kernel-exports:${subpath}:duplicate-conversation-control-entry`,
      );
    }
  }
}

async function verifyOwnerKernelRetiredCompatibilitySurface(failures) {
  const packageRoot = new URL("../packages/owner-kernel/", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("package.json", packageRoot), "utf8"));
  if (manifest.exports?.["./publish-result-product-language"]) {
    failures.push("owner-kernel-exports:retired:publish-result-product-language");
  }
  const [
    sessionStateDeclaration,
    typesDeclaration,
    conversationManagerDeclaration,
    runtimeDeclaration,
  ] =
    await Promise.all([
      readFile(new URL("dist/session-state-adapter.d.ts", packageRoot), "utf8"),
      readFile(new URL("dist/types.d.ts", packageRoot), "utf8"),
      readFile(new URL("dist/conversation-manager.d.ts", packageRoot), "utf8"),
      readFile(new URL("dist/runtime.d.ts", packageRoot), "utf8"),
    ]);
  if (
    typeof ownerKernelSessionStateAdapter.ConversationSessionStateAdapter !== "function" ||
    !sessionStateDeclaration.includes("ConversationSessionStateAdapterOptions")
  ) {
    failures.push("owner-kernel-exports:session-state-adapter:missing-canonical-surface");
  }
  for (const retired of [
    "AnchorSessionStateAdapter",
    "AnchorSessionStateAdapterOptions",
  ]) {
    if (
      retired in ownerKernelSessionStateAdapter ||
      sessionStateDeclaration.includes(retired)
    ) {
      failures.push(`owner-kernel-exports:session-state-adapter:retired:${retired}`);
    }
  }
  if (/\bManagedSessionInfo\b/u.test(typesDeclaration)) {
    failures.push("owner-kernel-exports:types:retired:ManagedSessionInfo");
  }
  if (
    !conversationManagerDeclaration.includes("ManagedSessionInfo") ||
    !runtimeDeclaration.includes("interface ManagedSessionInfo")
  ) {
    failures.push("owner-kernel-exports:conversation-manager:missing:ManagedSessionInfo");
  }
}
if (
  typeof orchestratorRuntime.assertKernelRunEvent !== "function"
) {
  failures.push("orchestrator-kernel-run-event:invalid-runtime-boundary");
}
if (
  typeof orchestratorRuntime.assertKernelTerminal !== "function" ||
  typeof orchestratorRuntime.projectAgentResultToKernelTerminal !== "function"
) {
  failures.push("orchestrator-kernel-terminal:invalid-runtime-boundary");
}
if (
  typeof orchestratorRuntime.assembleKernelSecurityExecution !== "function" ||
  "createKernelRuntimeIdentityContribution" in orchestratorRuntime ||
  "assertKernelRuntimeIdentityContribution" in orchestratorRuntime
) {
  failures.push("orchestrator-kernel-security-execution:invalid-runtime-boundary");
}
for (const name of [
  "createKernelWindowPromptProjection",
  "assertKernelWindowPromptProjection",
  "assertKernelWindowPromptProjectionPort",
]) {
  if (typeof orchestratorRuntime[name] !== "function") {
    failures.push(`orchestrator-kernel-window-prompt:${name}:invalid-runtime-boundary`);
  }
}
for (const name of [
  "createKernelModelProviderBinding",
  "assertKernelModelProviderBinding",
  "createKernelRuntimeEnvironment",
  "assertKernelRuntimeEnvironment",
]) {
  if (typeof orchestratorRuntime[name] !== "function") {
    failures.push(`orchestrator-kernel-provider:${name}:invalid-runtime-boundary`);
  }
}
for (const name of [
  "createAdvancementModelProviderBinding",
  "assertAdvancementModelProviderBinding",
]) {
  if (
    typeof orchestratorAdvancement[name] !== "function" ||
    name in orchestratorRuntime
  ) {
    failures.push(`orchestrator-advancement-provider:${name}:invalid-subpath`);
  }
}
for (const name of [
  "assertConversationRuntimeProjection",
  "createConversationRuntimeProjection",
  "assertRuntimeProductProjection",
  "createRuntimeProductProjection",
]) {
  if (
    typeof runtimeHostConversationProjection[name] !== "function" ||
    name in runtimeHost
  ) {
    failures.push(`runtime-host-conversation-projection:${name}:invalid-subpath`);
  }
}
if (
  typeof rpcSkillCatalogClient.SkillCatalogRpcClient !== "function" ||
  "SkillCatalogRpcClient" in rpcRoot
) {
  failures.push("rpc-skill-catalog-client:invalid-runtime-boundary");
}
for (const name of [
  "SkillCatalogApplicationError",
  "SkillCatalogApplicationService",
  "SkillCatalogAdmissionApplicationService",
  "SkillCatalogKernelProjectionApplicationService",
  "SkillCatalogLoadApplicationService",
  "SkillCatalogSaveApplicationService",
]) {
  if (typeof coreSkillCatalog[name] !== "function") {
    failures.push(`core-skill-catalog:${name}:missing`);
  }
  if (name in coreRoot) failures.push(`core-root-skill-catalog-leak:${name}`);
}
if ("assignmentMutationRequestId" in coreRoot) {
  failures.push("core-root-assignment-mutation-identity-leak");
}
for (const [moduleName, module, names] of [
  ["core-authority", coreAuthority, ["FileArtifactStore", "FileAuthorityCommitLog"]],
  [
    "core-persistence",
    corePersistence,
    ["acquireFileLock", "ensureDurableDirectory", "syncDirectory"],
  ],
  [
    "core-protocol",
    coreProtocol,
    [
      "advanceAssignmentLedger",
      "advanceInteractionMirrorDigest",
      "applyValidatedAssignmentEntry",
      "assignmentActivationDigest",
      "assignmentLedgerSeed",
      "assignmentMutationRequestId",
      "buildConversationActivationPayload",
      "buildConversationActivationPayloadFromBinding",
      "byteDigest",
      "canonicalize",
      "conversationBundleRoots",
      "createConversationSealedBundle",
      "createAssignmentLedgerValidationState",
      "createMutationBatch",
      "createSignedConversationInteractionMirrorBatch",
      "createSignedConversationEnvelope",
      "dispatchEnvelopeArtifact",
      "dispatchEnvelopeDigest",
      "interactionMirrorBatchDigest",
      "interactionMirrorSeed",
      "mutationBatchArtifact",
      "permissionSnapshotLeaseDigest",
      "protocolBytes",
      "protocolDigest",
      "signCancelProof",
      "signConversationActivation",
      "signDispatchConflictProof",
      "signSupersedeProof",
      "sealedBundleArtifact",
      "validateAssignmentEntry",
      "validateAssignmentTerminationProof",
      "validateCancelProof",
      "validateChannelResponderRef",
      "validateConversationActivation",
      "validateConversationEnvelope",
      "validateConversationInteractionMirrorEntry",
      "validateConversationInteractionMirrorBatch",
      "validateConversationInteractionOutcome",
      "validateDispatchConflictProof",
      "validateDispatchRejectionProof",
      "validateDispatchResult",
      "validateLedgerEvidencePage",
      "validateLedgerSnapshot",
      "validateIngressContext",
      "validateEnvironmentRequirement",
      "validateMessage",
      "validateMessages",
      "validateNonEmptyUserTurnInput",
      "validateUserTurnInput",
      "validateConversationSealedBundle",
      "validateMutationBatch",
      "validateStagedMutationRecord",
      "validateSupersedeProof",
      "validateTranscriptRunRecord",
    ],
  ],
]) {
  for (const name of names) {
    if (typeof module[name] !== "function") failures.push(`${moduleName}:${name}`);
  }
}
for (const name of [
  "EncryptedVaultSecretStore",
  "createPlatformSecretStore",
  "getPlatformSecretStoreProtectedPaths",
]) {
  if (typeof secrets[name] !== "function") failures.push(`secrets:${name}`);
}
for (const name of ownerKernelControlAdmissionValues) {
  if (typeof ownerKernelControlAdmission[name] !== "function") {
    failures.push(`owner-kernel-control-admission:${name}`);
  }
}
for (const name of ownerKernelConversationAssignmentValues) {
  if (typeof ownerKernelConversationAssignment[name] !== "function") {
    failures.push(`owner-kernel-conversation-assignment:${name}`);
  }
}
for (const name of retiredServerCompatibilityValues) {
  if (name in server) failures.push(`server-retired-compatibility:${name}`);
}
for (const [name, subpath] of Object.entries(runtimeHostCanonicalValues)) {
  if (runtimeHost[name] !== subpath[name]) failures.push(`runtime-host:${name}`);
}
for (const name of executorCanonicalValues) {
  if (executor[name] !== executorRuntimeRole[name]) failures.push(`executor:${name}`);
}
for (const name of executorAssignmentLedgerValues) {
  if (executor[name] !== executorAssignmentLedger[name]) {
    failures.push(`executor-assignment-ledger:${name}`);
  }
}
for (const [name, subpath] of Object.entries(meshCanonicalValues)) {
  if (mesh[name] !== subpath[name]) failures.push(`mesh:${name}`);
}
for (const name of Object.keys(meshPairing)) {
  if (name in mesh) failures.push(`mesh-pairing-root-leak:${name}`);
}

const runtimeHostDeclarations = await Promise.all([
  readFile(
    new URL("../packages/runtime-host/dist/index.d.ts", import.meta.url),
    "utf8",
  ),
  readFile(
    new URL("../packages/runtime-host/dist/session-adapter.d.ts", import.meta.url),
    "utf8",
  ),
  readFile(
    new URL("../packages/runtime-host/dist/runtime-host.d.ts", import.meta.url),
    "utf8",
  ),
  readFile(
    new URL(
      "../packages/runtime-host/dist/conversation-runtime-projection.d.ts",
      import.meta.url,
    ),
    "utf8",
  ),
]);
const [orchestratorRuntimeDeclarations, orchestratorAdvancementDeclarations] =
  await Promise.all([
    readFile(
      new URL(
        "../packages/orchestrator/dist/runtime/index.d.ts",
        import.meta.url,
      ),
      "utf8",
    ),
    readFile(
      new URL(
        "../packages/orchestrator/dist/advancement/index.d.ts",
        import.meta.url,
      ),
      "utf8",
    ),
  ]);
const runtimeHostRootDeclaration = runtimeHostDeclarations[0] ?? "";
if (
  !orchestratorRuntimeDeclarations.includes("KernelRunEvent") ||
  !orchestratorRuntimeDeclarations.includes("assertKernelRunEvent")
) {
  failures.push("orchestrator-kernel-run-event:invalid-declaration-boundary");
}
if (
  !orchestratorRuntimeDeclarations.includes("RuntimeExecution") ||
  !orchestratorRuntimeDeclarations.includes("KernelTerminal") ||
  !orchestratorRuntimeDeclarations.includes("KernelRunCompletion") ||
  !orchestratorRuntimeDeclarations.includes("assertKernelTerminal") ||
  !orchestratorRuntimeDeclarations.includes("projectAgentResultToKernelTerminal")
) {
  failures.push("orchestrator-kernel-terminal:invalid-declaration-boundary");
}
const agentRuntimeDeclaration = orchestratorRuntimeDeclarations.match(
  /interface AgentRuntime \{(?<body>[\s\S]*?)\n\}/u,
)?.groups?.body;
const assembleSessionOptionsDeclaration = orchestratorRuntimeDeclarations.match(
  /interface SessionServicesOptions \{(?<body>[\s\S]*?)\n\}/u,
)?.groups?.body;
if (
  !agentRuntimeDeclaration ||
  !orchestratorRuntimeDeclarations.includes("assembleSession")
) {
  failures.push("orchestrator-agent-runtime:invalid-declaration-boundary");
}
const expectedAgentRuntimeMembers = [
  "engineAuthority",
  "withRunObservation",
  "run",
  "estimateConversationRequestBudget",
  "estimateMessagesTokens",
  "forceCompact",
  "callText",
  "callTextWithUsage",
  "runOrchestrationV1",
  "subAgentUsages",
  "securitySnapshot",
  "executionPermissionRules",
  "executionProfile",
  "calibrationFactor",
  "confirmationBroker",
  "drainLifecycleDiagnostics",
  "dispose",
  "onAttentionWindowChange",
];
const actualAgentRuntimeMembers = agentRuntimeDeclaration
  ? agentRuntimeDeclaration
      .split("\n")
      .map((line) =>
        line.match(/^ {4}(?:readonly\s+)?(?<name>[A-Za-z_$][\w$]*)\??(?:<[^>]*>)?\s*(?::|\()/u)
          ?.groups?.name,
      )
      .filter(Boolean)
  : [];
if (
  JSON.stringify(actualAgentRuntimeMembers) !==
  JSON.stringify(expectedAgentRuntimeMembers)
) {
  failures.push("orchestrator-agent-runtime:public-member-exact-set-drift");
}
if (
  !agentRuntimeDeclaration || !/run:\s*\(envelope: KernelRunEnvelope\) => Promise<KernelRunCompletion>/.test(agentRuntimeDeclaration) ||
  /\b(?:securityPipeline|permissionStore|SecurityPipeline|IPermissionStore)\b/u.test(
    agentRuntimeDeclaration,
  )
) {
  failures.push("orchestrator-agent-runtime:security-implementation-leak");
}
if (
  !agentRuntimeDeclaration ||
  /\b(?:resolvedWorkspace|workspaceDirStatus|ResolvedWorkspace|WorkspaceDirStatus)\b/u.test(
    agentRuntimeDeclaration,
  ) ||
  /\bworkspace(?:Resolution|DirectoryStatus|Metadata|Info)\b/iu.test(
    agentRuntimeDeclaration,
  )
) {
  failures.push("orchestrator-agent-runtime:workspace-implementation-leak");
}
if (
  !agentRuntimeDeclaration ||
  /registerTurnContextProvider|turnContextProviders/u.test(agentRuntimeDeclaration) ||
  !assembleSessionOptionsDeclaration ||
  !/readonly turnContextProviders\?: readonly TurnContextProvider\[\]/u.test(
    assembleSessionOptionsDeclaration,
  ) ||
  runtimeHostDeclarations.some((text) =>
    /registerTurnContextProvider|onRuntimeCreated/u.test(text)
  ) ||
  !runtimeHostDeclarations.some((text) =>
    /readonly turnContextProviders\?: \(\) => TurnContextProvidersOption/u.test(text)
  )
) {
  failures.push("orchestrator-agent-runtime:turn-context-assembly-boundary");
}
if (
  !assembleSessionOptionsDeclaration ||
  !/readonly modelProvider: KernelModelProviderBinding;/u.test(
    assembleSessionOptionsDeclaration,
  ) ||
  !/readonly runtimeEnvironment: KernelRuntimeEnvironment;/u.test(
    assembleSessionOptionsDeclaration,
  ) ||
  !/readonly toolImplementation: KernelToolImplementationPort;/u.test(
    assembleSessionOptionsDeclaration,
  ) ||
  !/readonly windowPrompt: KernelWindowPromptProjectionPort;/u.test(
    assembleSessionOptionsDeclaration,
  ) ||
  /providerConfiguration|ZhixingConfig|ProviderCredential/u.test(
    assembleSessionOptionsDeclaration,
  ) ||
  !orchestratorRuntimeDeclarations.includes("KernelModelProviderFactory") ||
  !orchestratorRuntimeDeclarations.includes("KernelRuntimeEnvironmentFactory")
  || !orchestratorRuntimeDeclarations.includes("KernelToolImplementationPort") ||
  !orchestratorRuntimeDeclarations.includes("KernelWindowPromptProjectionPort")
) {
  failures.push("orchestrator-kernel-provider:invalid-declaration-boundary");
}
if (
  !orchestratorAdvancementDeclarations.includes(
    "AdvancementModelProviderBinding",
  ) ||
  !orchestratorAdvancementDeclarations.includes(
    "AdvancementModelProviderFactory",
  ) ||
  /AdvancementModelProvider/u.test(orchestratorRuntimeDeclarations)
) {
  failures.push("orchestrator-advancement-provider:invalid-declaration-boundary");
}
const runtimeHostDeclaration = runtimeHostDeclarations.find((text) =>
  text.includes("declare class RuntimeHost"),
);
const conversationProjectionDeclaration = runtimeHostDeclarations.find((text) =>
  text.includes("interface ConversationRuntimeProjection"),
);
if (
  !runtimeHostDeclaration ||
  /BuiltinExtraToolsAssembly|SchedulerFacade|ExecutionSchedulerFacade|JobExecutionInstruction|TaskListService|McpHub/u.test(
    runtimeHostDeclaration,
  ) ||
  /\b(?:WorksceneDto|WorksceneToolDirectory|powerProfile|createWorksceneRuntime|worksceneDirectory|capabilityCatalog)\b/iu.test(
    runtimeHostDeclaration,
  ) ||
  !/createConversationRuntime\(projection: ConversationRuntimeProjection\)/u.test(
    runtimeHostDeclaration,
  ) ||
  !/createEphemeralRuntime\(projection: RuntimeProductProjection\)/u.test(
    runtimeHostDeclaration,
  ) ||
  !runtimeHostDeclaration.includes("readonly runtimeTools: RuntimeToolProjection") ||
  !runtimeHostDeclaration.includes("readonly windowPrompt: RuntimeProductProjection") ||
  !runtimeHostDeclaration.includes("readonly securityExecution: RuntimeProductProjection") ||
  !conversationProjectionDeclaration ||
  !conversationProjectionDeclaration.includes("createConversationRuntimeProjection") ||
  !conversationProjectionDeclaration.includes("interface RuntimeToolProjection") ||
  !conversationProjectionDeclaration.includes("interface RuntimeProductProjection") ||
  !conversationProjectionDeclaration.includes("createRuntimeProductProjection") ||
  !conversationProjectionDeclaration.includes("assertRuntimeProductProjection") ||
  !conversationProjectionDeclaration.includes("createRuntimeToolProjection") ||
  !conversationProjectionDeclaration.includes("assertRuntimeToolProjection") ||
  !conversationProjectionDeclaration.includes("readonly runtimeTools: RuntimeToolProjection") ||
  !conversationProjectionDeclaration.includes("readonly windowPrompt: KernelWindowPromptProjectionPort") ||
  !conversationProjectionDeclaration.includes("readonly securityExecution: KernelSecurityExecutionFactory") ||
  conversationProjectionDeclaration.includes("readonly productTools") ||
  /\bsceneId\b/u.test(runtimeHostDeclaration) ||
  /\bsceneId\b/u.test(conversationProjectionDeclaration) ||
  runtimeHostRootDeclaration.includes("ConversationRuntimeProjection") ||
  /\bworksceneIdentity\b|KernelRuntimeIdentityContribution|createKernelRuntimeIdentityContribution|assertKernelRuntimeIdentityContribution/u.test(
    orchestratorRuntimeDeclarations,
  ) ||
  /runtimeIdentity|\bsceneId\b/u.test(assembleSessionOptionsDeclaration ?? "") ||
  !/securityExecution: KernelSecurityExecutionFactory;/u.test(
    assembleSessionOptionsDeclaration ?? "",
  )
) {
  failures.push("runtime-host:workscene-product-projection-boundary");
}
for (const name of runtimeHostLegacyNames) {
  if (
    name in runtimeHost ||
    runtimeHostDeclarations.some((text) => text.includes(name))
  ) {
    failures.push(`runtime-host-legacy:${name}`);
  }
}

if (failures.length > 0) {
  throw new Error(`Runtime package export checks failed: ${failures.join(", ")}`);
}

async function verifyRuntimeHostProductBoundary(failures) {
  const packageRoot = new URL("../packages/runtime-host/", import.meta.url);
  const manifest = JSON.parse(
    await readFile(new URL("package.json", packageRoot), "utf8"),
  );
  const retired = [
    "builtin-extra-tools",
    "segment-deps",
    "workmode-tools",
    "workscene-port",
  ];
  for (const name of retired) {
    if (`./${name}` in (manifest.exports ?? {})) {
      failures.push(`runtime-host:${name}:retired-product-subpath`);
    }
    for (const relative of [
      `src/${name}.ts`,
      `dist/${name}.js`,
      `dist/${name}.d.ts`,
    ]) {
      try {
        await access(new URL(relative, packageRoot));
        failures.push(`runtime-host:${relative}:retired-product-file`);
      } catch {}
    }
  }
  for (const dependency of ["@zhixing-ai/mcp", "@zhixing-ai/tools-builtin"]) {
    if (dependency in (manifest.dependencies ?? {})) {
      failures.push(`runtime-host:${dependency}:retired-product-dependency`);
    }
  }
  const [rootSource, buildConfig] = await Promise.all([
    readFile(new URL("src/index.ts", packageRoot), "utf8"),
    readFile(new URL("tsup.config.ts", packageRoot), "utf8"),
  ]);
  if (retired.some((name) => rootSource.includes(name))) {
    failures.push("runtime-host:retired-product-root-export");
  }
  if (retired.some((name) => buildConfig.includes(name))) {
    failures.push("runtime-host:retired-product-build-entry");
  }
}

async function verifyCorePackageExports(failures) {
  const packageRoot = new URL("../packages/core/", import.meta.url);
  const manifest = JSON.parse(
    await readFile(new URL("package.json", packageRoot), "utf8"),
  );
  if (!manifest.exports || typeof manifest.exports !== "object" || Array.isArray(manifest.exports)) {
    failures.push("core-exports:invalid-manifest");
    return;
  }

  if ("./memory" in manifest.exports) {
    failures.push("core-exports:retired-memory-subpath");
  }

  const conversationApplicationConditions =
    manifest.exports["./conversation/application"];
  if (
    !conversationApplicationConditions ||
    conversationApplicationConditions.types !==
      "./dist/conversation/application.d.ts" ||
    conversationApplicationConditions.import !==
      "./dist/conversation/application.js" ||
    typeof coreConversationApplication.ConversationDirectoryApplicationService !==
      "function" ||
    typeof coreConversationApplication.createConversationDirectoryProductApiContribution !==
      "function" ||
    ["projectPublishConflicts", "projectPublishResults", "publishConflictProductCopy",
      "decideConversationStatusNotification", "decideConversationControlResponse",
      "conversationControlResponseText"].some((name) =>
      typeof coreConversationApplication[name] !== "function" || name in coreRoot) ||
    "ConversationDirectoryApplicationService" in coreRoot
  ) {
    failures.push(
      "core-exports:conversation-application:invalid-runtime-boundary",
    );
  }

  const advancementApplicationConditions =
    manifest.exports["./advancement/application"];
  if (
    !advancementApplicationConditions ||
    advancementApplicationConditions.types !==
      "./dist/advancement/application.d.ts" ||
    advancementApplicationConditions.import !==
      "./dist/advancement/application.js" ||
    typeof coreAdvancementApplication.AdvancementApplicationService !==
      "function" ||
    typeof coreAdvancementApplication.createAdvancementProductApiContribution !==
      "function" ||
    typeof coreAdvancementApplication.ADVANCEMENT_REVISE_RUBRIC_COMMAND !==
      "object" ||
    typeof coreAdvancementApplication.ADVANCEMENT_CONTRACT_DRAFT_REVISED_FACT_EVENT !==
      "object" ||
    "AdvancementApplicationService" in coreRoot ||
    "createAdvancementProductApiContribution" in coreRoot ||
    "ADVANCEMENT_REVISE_RUBRIC_COMMAND" in coreRoot ||
    "ADVANCEMENT_CONTRACT_DRAFT_REVISED_FACT_EVENT" in coreRoot
  ) {
    failures.push(
      "core-exports:advancement-application:invalid-runtime-boundary",
    );
  }

  const skillCatalogConditions = manifest.exports["./skills/catalog"];
  if (
    !skillCatalogConditions ||
    skillCatalogConditions.types !== "./dist/skills/catalog-application.d.ts" ||
    skillCatalogConditions.import !== "./dist/skills/catalog-application.js"
  ) {
    failures.push("core-exports:skill-catalog:invalid-canonical-subpath");
  }
  const skillCatalogCorrectnessConditions =
    manifest.exports["./skills/catalog-correctness"];
  if (
    !skillCatalogCorrectnessConditions ||
    skillCatalogCorrectnessConditions.types !==
      "./dist/skills/catalog-management-correctness.d.ts" ||
    skillCatalogCorrectnessConditions.import !==
      "./dist/skills/catalog-management-correctness.js" ||
    typeof coreSkillCatalogCorrectness
      .createAnchorSkillCatalogManagementCorrectnessPort !== "function" ||
    "createAnchorSkillCatalogManagementCorrectnessPort" in coreRoot ||
    "createAnchorSkillCatalogManagementCorrectnessPort" in coreSkillCatalog
  ) {
    failures.push(
      "core-exports:skill-catalog-correctness:invalid-canonical-subpath",
    );
  }
  const productApiConditions = manifest.exports["./product-api"];
  if (
    !productApiConditions ||
    productApiConditions.types !== "./dist/product-api/catalog.d.ts" ||
    productApiConditions.import !== "./dist/product-api/catalog.js"
  ) {
    failures.push("core-exports:product-api:invalid-canonical-subpath");
  }
  if (
    typeof coreProductApi.ProductApiDispatcher !== "function" ||
    "ProductApiDispatcher" in coreRoot ||
    "ProductApiDispatcher" in coreSkillCatalog
  ) {
    failures.push("core-exports:product-api:invalid-runtime-boundary");
  }
  const scheduleApplicationConditions = manifest.exports["./scheduler/application"];
  if (
    !scheduleApplicationConditions ||
    scheduleApplicationConditions.types !== "./dist/scheduler/application.d.ts" ||
    scheduleApplicationConditions.import !== "./dist/scheduler/application.js" ||
    typeof coreScheduleApplication.ScheduleManagementApplicationService !== "function" ||
    typeof coreScheduleApplication.createScheduleManagementProductApiContribution !== "function" ||
    ["decideScheduleCapabilityGap", "decideScheduleCapabilityGapClosure",
      "projectSchedulePublishNotices", "decideScheduleMissedSummary",
      "decideScheduleStatusNotification"].some((name) =>
      typeof coreScheduleApplication[name] !== "function" || name in coreRoot) ||
    "ScheduleManagementApplicationService" in coreRoot
  ) {
    failures.push("core-exports:schedule-application:invalid-runtime-boundary");
  }
  const trustAdministrationConditions = manifest.exports["./trust-administration"];
  if (
    !trustAdministrationConditions ||
    trustAdministrationConditions.types !==
      "./dist/trust-administration/application.d.ts" ||
    trustAdministrationConditions.import !==
      "./dist/trust-administration/application.js" ||
    typeof coreTrustAdministration.TrustAdministrationApplicationService !==
      "function" ||
    typeof coreTrustAdministration.createTrustAdministrationProductApiContribution !==
      "function" ||
    "TrustAdministrationApplicationService" in coreRoot ||
    "TrustAdministrationApplicationService" in coreProductApi
  ) {
    failures.push("core-exports:trust-administration:invalid-runtime-boundary");
  }
  const workspaceAdministrationConditions =
    manifest.exports["./environment/workspace-administration"];
  if (
    !workspaceAdministrationConditions ||
    workspaceAdministrationConditions.types !==
      "./dist/environment/workspace-administration.d.ts" ||
    workspaceAdministrationConditions.import !==
      "./dist/environment/workspace-administration.js" ||
    typeof coreWorkspaceAdministration.WorkspaceAdministrationApplicationService !==
      "function" ||
    typeof coreWorkspaceAdministration.WorkspaceAdministrationBusinessError !==
      "function" ||
    "WorkspaceAdministrationApplicationService" in coreRoot ||
    "WorkspaceAdministrationBusinessError" in coreRoot
  ) {
    failures.push(
      "core-exports:workspace-administration:invalid-runtime-boundary",
    );
  }
  const deliveryApplicationConditions = manifest.exports["./delivery/application"];
  if (
    !deliveryApplicationConditions ||
    deliveryApplicationConditions.types !==
      "./dist/delivery/application.d.ts" ||
    deliveryApplicationConditions.import !==
      "./dist/delivery/application.js" ||
    typeof coreDeliveryApplication.DeliveryUncertainResolutionApplicationService !==
      "function" ||
    typeof coreDeliveryApplication.DeliveryObligationApplicationService !==
      "function" ||
    typeof coreDeliveryApplication.DeliveryLifecycleApplicationService !==
      "function" ||
    typeof coreDeliveryApplication.DeliveryProjectionInvariantError !== "function" ||
    typeof coreDeliveryApplication.createDeliveryResolutionProductApiContribution !==
      "function" ||
    "DeliveryUncertainResolutionApplicationService" in coreRoot ||
    "DeliveryObligationApplicationService" in coreRoot ||
    "DeliveryLifecycleApplicationService" in coreRoot ||
    "DeliveryProjectionInvariantError" in coreRoot ||
    "createDeliveryResolutionProductApiContribution" in coreRoot
  ) {
    failures.push("core-exports:delivery-application:invalid-runtime-boundary");
  }
  const channelEffectConditions = manifest.exports["./delivery/channel-effect"];
  if (
    !channelEffectConditions ||
    channelEffectConditions.types !== "./dist/delivery/channel-effect.d.ts" ||
    channelEffectConditions.import !== "./dist/delivery/channel-effect.js" ||
    typeof coreChannelDeliveryEffect.createChannelDeliveryEffect !== "function" ||
    "createChannelDeliveryEffect" in coreRoot ||
    "createChannelDeliveryEffect" in coreDeliveryApplication
  ) {
    failures.push("core-exports:delivery-channel-effect:invalid-runtime-boundary");
  }
  const deviceAdministrationConditions =
    manifest.exports["./device-administration/application"];
  if (
    !deviceAdministrationConditions ||
    deviceAdministrationConditions.types !==
      "./dist/device-administration/application.d.ts" ||
    deviceAdministrationConditions.import !==
      "./dist/device-administration/application.js" ||
    typeof coreDeviceAdministrationApplication.DeviceAdministrationApplicationService !==
      "function" ||
    typeof coreDeviceAdministrationApplication.createDeviceAdministrationProductApiContribution !==
      "function" ||
    "DeviceAdministrationApplicationService" in coreRoot ||
    "createDeviceAdministrationProductApiContribution" in coreRoot
  ) {
    failures.push(
      "core-exports:device-administration-application:invalid-runtime-boundary",
    );
  }
  for (const retiredTarget of [
    "dist/delivery/resolution-application.d.ts",
    "dist/delivery/resolution-application.js",
  ]) {
    try {
      await access(new URL(retiredTarget, packageRoot));
      failures.push(`core-exports:delivery-application:retired-target:${retiredTarget}`);
    } catch {
      // A fresh build must leave no resolution-only compatibility artifact.
    }
  }
  if (
    typeof ownerKernelDelivery.createOwnerDeliveryParticipant !== "function" ||
    typeof ownerKernelDelivery.createOwnerDeliveryLifecycleBinding !== "function"
  ) {
    failures.push("owner-kernel-exports:delivery-obligation:invalid-runtime-boundary");
  }
  for (const [subpath, conditions] of Object.entries(manifest.exports)) {
    if (
      subpath !== "./conversation/application" &&
      conditions &&
      typeof conditions === "object" &&
      (conditions.types === conversationApplicationConditions?.types ||
        conditions.import === conversationApplicationConditions?.import)
    ) {
      failures.push(
        `core-exports:${subpath}:duplicate-conversation-application-entry`,
      );
    }
  }
  for (const [subpath, conditions] of Object.entries(manifest.exports)) {
    if (
      subpath !== "./advancement/application" &&
      conditions &&
      typeof conditions === "object" &&
      (conditions.types === advancementApplicationConditions?.types ||
        conditions.import === advancementApplicationConditions?.import)
    ) {
      failures.push(
        `core-exports:${subpath}:duplicate-advancement-application-entry`,
      );
    }
  }
  for (const [subpath, conditions] of Object.entries(manifest.exports)) {
    if (
      subpath !== "./scheduler/application" &&
      conditions &&
      typeof conditions === "object" &&
      (conditions.types === scheduleApplicationConditions?.types ||
        conditions.import === scheduleApplicationConditions?.import)
    ) {
      failures.push(`core-exports:${subpath}:duplicate-schedule-application-entry`);
    }
  }
  for (const [subpath, conditions] of Object.entries(manifest.exports)) {
    if (
      subpath !== "./trust-administration" &&
      conditions &&
      typeof conditions === "object" &&
      (conditions.types === trustAdministrationConditions?.types ||
        conditions.import === trustAdministrationConditions?.import)
    ) {
      failures.push(`core-exports:${subpath}:duplicate-trust-administration-entry`);
    }
  }
  for (const [subpath, conditions] of Object.entries(manifest.exports)) {
    if (
      subpath !== "./environment/workspace-administration" &&
      conditions &&
      typeof conditions === "object" &&
      (conditions.types === workspaceAdministrationConditions?.types ||
        conditions.import === workspaceAdministrationConditions?.import)
    ) {
      failures.push(
        `core-exports:${subpath}:duplicate-workspace-administration-entry`,
      );
    }
  }
  for (const [subpath, conditions] of Object.entries(manifest.exports)) {
    if (
      subpath !== "./product-api" &&
      conditions &&
      typeof conditions === "object" &&
      (conditions.types === productApiConditions?.types ||
        conditions.import === productApiConditions?.import)
    ) {
      failures.push(`core-exports:${subpath}:duplicate-product-api-entry`);
    }
  }
  for (const [subpath, conditions] of Object.entries(manifest.exports)) {
    if (
      subpath !== "./delivery/channel-effect" &&
      conditions &&
      typeof conditions === "object" &&
      (conditions.types === channelEffectConditions?.types ||
        conditions.import === channelEffectConditions?.import)
    ) {
      failures.push(`core-exports:${subpath}:duplicate-delivery-channel-effect-entry`);
    }
  }
  for (const [subpath, conditions] of Object.entries(manifest.exports)) {
    if (
      subpath !== "./device-administration/application" &&
      conditions &&
      typeof conditions === "object" &&
      (conditions.types === deviceAdministrationConditions?.types ||
        conditions.import === deviceAdministrationConditions?.import)
    ) {
      failures.push(
        `core-exports:${subpath}:duplicate-device-administration-application-entry`,
      );
    }
  }
  for (const [subpath, conditions] of Object.entries(manifest.exports)) {
    if (
      subpath !== "./delivery/application" &&
      conditions &&
      typeof conditions === "object" &&
      (conditions.types === deliveryApplicationConditions?.types ||
        conditions.import === deliveryApplicationConditions?.import)
    ) {
      failures.push(`core-exports:${subpath}:duplicate-delivery-application-entry`);
    }
  }
  for (const [subpath, conditions] of Object.entries(manifest.exports)) {
    if (
      subpath !== "./skills/catalog" &&
      conditions &&
      typeof conditions === "object" &&
      (conditions.types === skillCatalogConditions?.types ||
        conditions.import === skillCatalogConditions?.import)
    ) {
      failures.push(`core-exports:${subpath}:duplicate-skill-catalog-entry`);
    }
  }
  for (const [subpath, conditions] of Object.entries(manifest.exports)) {
    if (
      subpath !== "./skills/catalog-correctness" &&
      conditions &&
      typeof conditions === "object" &&
      (conditions.types === skillCatalogCorrectnessConditions?.types ||
        conditions.import === skillCatalogCorrectnessConditions?.import)
    ) {
      failures.push(
        `core-exports:${subpath}:duplicate-skill-catalog-correctness-entry`,
      );
    }
  }

  for (const [subpath, conditions] of Object.entries(manifest.exports)) {
    if (!conditions || typeof conditions !== "object" || Array.isArray(conditions)) {
      failures.push(`core-exports:${subpath}:invalid-conditions`);
      continue;
    }
    for (const condition of ["types", "import"]) {
      const target = conditions[condition];
      if (typeof target !== "string" || !target.startsWith("./dist/")) {
        failures.push(`core-exports:${subpath}:${condition}:invalid-target`);
        continue;
      }
      const targetUrl = new URL(target.slice(2), packageRoot);
      try {
        await access(targetUrl);
      } catch {
        failures.push(`core-exports:${subpath}:${condition}:missing-target`);
        continue;
      }
      if (condition === "import") {
        try {
          const exported = await import(targetUrl.href);
          if (
            subpath !== "./conversation/application" &&
            "ConversationDirectoryApplicationService" in exported
          ) {
            failures.push(
              `core-exports:${subpath}:conversation-application-runtime-leak`,
            );
          }
          if (
            subpath !== "./advancement/application" &&
            ("AdvancementApplicationService" in exported ||
              "createAdvancementProductApiContribution" in exported ||
              "ADVANCEMENT_REVISE_RUBRIC_COMMAND" in exported ||
              "ADVANCEMENT_CONTRACT_DRAFT_REVISED_FACT_EVENT" in exported)
          ) {
            failures.push(
              `core-exports:${subpath}:advancement-application-runtime-leak`,
            );
          }
          if (
            subpath === "." &&
            ("SkillStore" in exported || "getSkillsRoot" in exported)
          ) {
            failures.push("core-exports:root:retired-skill-storage-runtime-leak");
          }
          if (
            subpath !== "./skills/catalog" &&
            ("SkillCatalogApplicationError" in exported ||
              "SkillCatalogApplicationService" in exported ||
              "SkillCatalogAdmissionApplicationService" in exported ||
              "SkillCatalogKernelProjectionApplicationService" in exported ||
              "SkillCatalogLoadApplicationService" in exported ||
              "SkillCatalogSaveApplicationService" in exported)
          ) {
            failures.push(`core-exports:${subpath}:skill-catalog-runtime-leak`);
          }
          if (
            subpath !== "./skills/catalog-correctness" &&
            "createAnchorSkillCatalogManagementCorrectnessPort" in exported
          ) {
            failures.push(
              `core-exports:${subpath}:skill-catalog-correctness-runtime-leak`,
            );
          }
          if (
            subpath !== "./environment/workspace-administration" &&
            ("WorkspaceAdministrationApplicationService" in exported ||
              "WorkspaceAdministrationBusinessError" in exported)
          ) {
            failures.push(
              `core-exports:${subpath}:workspace-administration-runtime-leak`,
            );
          }
          if (
            subpath !== "./device-administration/application" &&
            ("DeviceAdministrationApplicationService" in exported ||
              "createDeviceAdministrationProductApiContribution" in exported)
          ) {
            failures.push(
              `core-exports:${subpath}:device-administration-application-runtime-leak`,
            );
          }
        } catch {
          failures.push(`core-exports:${subpath}:${condition}:unloadable-target`);
        }
      } else if (
        subpath !== "./skills/catalog" &&
        subpath !== "./skills/catalog-correctness"
      ) {
        const declaration = await readFile(targetUrl, "utf8");
        if (
          subpath !== "./conversation/application" &&
          /ConversationDirectoryApplication(?:Service)?/u.test(declaration)
        ) {
          failures.push(
            `core-exports:${subpath}:conversation-application-type-leak`,
          );
        }
        if (
          subpath === "." &&
          /\b(?:SkillStore|getSkillsRoot)\b/u.test(declaration)
        ) {
          failures.push("core-exports:root:retired-skill-storage-type-leak");
        }
        if (
          /SkillCatalog(?:Save|Admission|Load|KernelProjection)?Application/u.test(declaration) ||
          declaration.includes("catalog-application") ||
          /catalog-(?:save|load|admission)-service|package-pagination/u.test(declaration)
        ) {
          failures.push(`core-exports:${subpath}:skill-catalog-type-leak`);
        }
        if (
          subpath !== "./device-administration/application" &&
          /DeviceAdministrationApplication(?:Service)?/u.test(declaration)
        ) {
          failures.push(
            `core-exports:${subpath}:device-administration-application-type-leak`,
          );
        }
      }
    }
  }
}

async function verifyRpcSkillCatalogClientExport(failures) {
  const packageRoot = new URL("../packages/rpc/", import.meta.url);
  const manifest = JSON.parse(
    await readFile(new URL("package.json", packageRoot), "utf8"),
  );
  if (!manifest.exports || typeof manifest.exports !== "object" || Array.isArray(manifest.exports)) {
    failures.push("rpc-exports:invalid-manifest");
    return;
  }
  const canonical = manifest.exports["./skill-catalog-client"];
  if (
    canonical?.types !== "./dist/skill-catalog-client.d.ts" ||
    canonical?.import !== "./dist/skill-catalog-client.js"
  ) {
    failures.push("rpc-exports:skill-catalog-client:invalid-canonical-subpath");
  }
  for (const [subpath, conditions] of Object.entries(manifest.exports)) {
    if (
      subpath !== "./skill-catalog-client" &&
      conditions &&
      typeof conditions === "object" &&
      (conditions.types === canonical?.types || conditions.import === canonical?.import)
    ) {
      failures.push(`rpc-exports:${subpath}:duplicate-skill-catalog-client-entry`);
    }
  }
  for (const condition of ["types", "import"]) {
    const target = canonical?.[condition];
    if (typeof target !== "string" || !target.startsWith("./dist/")) {
      failures.push(`rpc-exports:skill-catalog-client:${condition}:invalid-target`);
      continue;
    }
    try {
      await access(new URL(target.slice(2), packageRoot));
    } catch {
      failures.push(`rpc-exports:skill-catalog-client:${condition}:missing-target`);
    }
  }
  const rootDeclaration = await readFile(
    new URL("dist/index.d.ts", packageRoot),
    "utf8",
  );
  if (
    rootDeclaration.includes("SkillCatalogRpcClient") ||
    rootDeclaration.includes("skill-catalog-client")
  ) {
    failures.push("rpc-exports:root:skill-catalog-client-type-leak");
  }
}

async function verifyAgentEnginePackageBoundary(failures) {
  // Shared declaration chunks carry public JSDoc as well as the entry files.
  const retiredApi = /\b(?:AsyncGenerator Agent Loop|AgentLoopDeps|runAgentLoop|drainAgentLoop|runToolLoop|runSubAgentLoop|createAgentRuntime|create-agent-runtime|createSecureExecuteTool|createToolAwareExtractor|tool-executor)\b/u;
  for (const name of ["core", "orchestrator", "runtime-host", "mcp"]) {
    const root = new URL("../packages/" + name + "/", import.meta.url);
    const { description } = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
    if (retiredApi.test(description)) failures.push(name + "-exports:retired-runtime-description");
    for await (const file of glob("dist/**/*.d.ts", { cwd: root })) {
      const declaration = await readFile(new URL(file.replaceAll("\\", "/"), root), "utf8");
      if (retiredApi.test(declaration)) failures.push(name + "-exports:retired-runtime-api:" + file);
    }
  }
  const packageRoot = new URL("../packages/agent-engine/", import.meta.url);
  const manifest = JSON.parse(
    await readFile(new URL("package.json", packageRoot), "utf8"),
  );
  const deps = manifest.dependencies ?? {};
  if (Object.keys(deps).length > 0) {
    failures.push("agent-engine:zero-runtime-dependencies-violated");
  }
  const requiredEntries = [
    [".", "index"],
    ["./contracts", "contracts"],
    ["./durable", "durable"],
    ["./strategies", "strategies"],
    ["./schema", "schema-validator"],
    ["./file-lock", "file-lock"],
  ];
  for (const [subpath, target] of requiredEntries) {
    const cond = manifest.exports?.[subpath];
    if (
      cond?.types !== `./dist/${target}.d.ts` ||
      cond?.import !== `./dist/${target}.js`
    ) {
      failures.push(`agent-engine-exports:${subpath}:invalid-canonical-subpath`);
      continue;
    }
    for (const file of [`dist/${target}.d.ts`, `dist/${target}.js`]) {
      try {
        await access(new URL(file, packageRoot));
      } catch {
        failures.push(`agent-engine-exports:${subpath}:missing:${file}`);
      }
    }
  }
  try {
    const [engineMod, contractsMod, strategiesMod, durableMod] = await Promise.all([
      import("../packages/agent-engine/dist/index.js"),
      import("../packages/agent-engine/dist/contracts.js"),
      import("../packages/agent-engine/dist/strategies.js"),
      import("../packages/agent-engine/dist/durable.js"),
    ]);
    if (
      typeof engineMod.createAgentEngine !== "function" ||
      engineMod.createAgentEngine !== durableMod.createAgentEngine ||
      typeof durableMod.FileTransactionalJournal !== "function" ||
      typeof durableMod.FileArtifactSpillStore !== "function" ||
      typeof engineMod.runAgent !== "function" ||
      typeof contractsMod.resolveTerminalStatus !== "function" ||
      typeof strategiesMod.createOnDemandToolSearchStrategy !== "function"
    ) {
      failures.push("agent-engine-exports:missing-core-runtime-exports");
    }
  } catch {
    failures.push("agent-engine-exports:unloadable-dist");
  }

  for await (const relative of glob("src/**/*.ts", {
    cwd: packageRoot,
    exclude: ["src/__tests__/**", "src/**/*.test.ts", "src/**/*.spec.ts"],
  })) {
    const source = await readFile(
      new URL(relative.replaceAll("\\", "/"), packageRoot),
      "utf8",
    );
    if (/\bAsyncLocalStorage\b/u.test(source)) {
      failures.push(`agent-engine:forbidden-async-local-storage:${relative}`);
    }
    if (/(?:from|import\s*\()\s*["']@zhixing-ai\//u.test(source)) {
      failures.push(`agent-engine:forbidden-workspace-import:${relative}`);
    }
  }
}
