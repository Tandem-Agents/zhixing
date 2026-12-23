import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { endpointProcessMayBeOldHost, ownsCurrentSuccessorEndpoint, parseWindowsProcessBirth } from "./startup-server-owner.js";

describe("production startup server ownership", () => {
  it("installs consumers before startup recovery and opens Channel transport only after recovery", async () => {
    const source = await readSource("command.ts");
    const gate = source.slice(location(source, "beforeActivate: async (openingRunner) =>"),
      location(source, "beforePublish: async (openingServer) =>"));
    const order = [
      "sessionBroadcastLifecycle.install(sessionTransport)",
      "await observeLogPhase(startupRecords, \"activate-confirmation-bridge\", () => installConfirmationBridge({",
      "boundChannelConversationProduct?.assertBound()",
      "await observeLogPhase(startupRecords, \"activate-anchor-runtime\", () => startAnchorRuntime())",
      "await observeLogPhase(startupRecords, \"activate-host-stop-recovery\", () => recoverHostStop())",
      "await currentRemovalMigrationApplication?.resumeActive()",
      "await currentRemovalRecoveryApplication?.resumeActive()",
      "anchorInternalStopLifecycle.assertServerStartAllowed()",
      "await advancementRecovery?.prepare()",
      "anchorInternalStopLifecycle.install({",
      "await observeLogPhase(startupRecords, \"start-conversation-recovery\", () => startConversationRecovery({",
      "if (boundChannelConnections) await observeLogPhase(startupRecords, \"activate-channel-connections\", () => boundChannelConnections.activate())",
      "startupRollback.commit()",
    ].map((token) => location(gate, token));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(location(source, "boundChannelConversationProduct?.bind(productApi)"))
      .toBeLessThan(location(source, "runner = await runServer({"));
    const stopRecovery = source.slice(location(source, "const recoverHostStop = async"),
      location(source, "async function cleanupLocalDevice()"));
    expect(stopRecovery).toContain("await observeLogPhase(startupRecords, \"stop-recovery-advancement-work\", () => recoverAdvancementAcceptedWork())");
    expect(stopRecovery).toContain("startupLifecycle = undefined");
    const surfaces = await readSource("access-surfaces.ts");
    expect(surfaces).toContain('if (channelMechanism.kind === "absent") return;');
    expect(surfaces).toContain("channelConversationProduct.assertBound()");
  });

  it("uses the same finite inbound lifecycle for no-channel removal and planned migration", async () => {
    const source = await readSource("command.ts");
    const mesh = source.slice(source.indexOf("if (preparedMesh) {"), source.indexOf("if (preparedMesh) {") + 18000);
    const guard = mesh.slice(0, mesh.indexOf("const inbound ="));
    expect(guard).not.toMatch(/!boundInboundRouter|!plannedInbound/u);
    expect(guard).toContain("!conversationProtocol");
    expect(mesh).toContain("? EMPTY_INBOUND_LIFECYCLE");
    expect(mesh).toContain("inbound.refuseNewMessages()");
    expect(mesh).toContain("await inbound.drainAcceptedMessages()");
    expect(mesh).toContain("inbound.resumeNewMessages()");
    expect(mesh).not.toContain("plannedInbound.");
    const empty = source.slice(source.indexOf("const EMPTY_INBOUND_LIFECYCLE"), source.indexOf("const EMPTY_REMOVAL_JOB_OWNER"));
    expect(empty).toContain("refuseNewMessages: () => undefined");
    expect(empty).toContain("drainAcceptedMessages: async () => undefined");
    expect(empty).toContain("resumeNewMessages: () => undefined");
  });

  it("requires PID, old port, current port and the live handle to agree", () => {
    const owner = { ownsEndpoint: (port: number) => port === 3210 };
    const current = endpoint(41, 3210);

    expect(ownsCurrentSuccessorEndpoint(owner, endpoint(41, 3210), current, 41)).toBe(true);
    expect(ownsCurrentSuccessorEndpoint(owner, endpoint(41, 3211), current, 41)).toBe(false);
    expect(ownsCurrentSuccessorEndpoint(owner, endpoint(42, 3210), current, 41)).toBe(false);
    expect(ownsCurrentSuccessorEndpoint({ ownsEndpoint: () => false }, current, current, 41))
      .toBe(false);
  });

  it("composes one sealed Skill, Delivery, Trust, Schedule, Workscene, and Advancement Product API dispatcher at the Anchor Host boundary", async () => {
    const source = await readSource("command.ts");
    const surfaces = await readSource("access-surfaces.ts");
    expect(source.match(/new ProductApiDispatcher\(/gu)).toHaveLength(1);
    expect(source.match(/createSkillCatalogProductApiContribution\(/gu)).toHaveLength(1);
    expect(source.match(/createDeliveryResolutionProductApiContribution\(/gu)).toHaveLength(1);
    expect(source.match(/createTrustAdministrationProductApiContribution\(/gu)).toHaveLength(1);
    expect(source.match(/createScheduleRuntimeProductApiContribution\(/gu)).toHaveLength(1);
    expect(source.match(/createWorksceneProductApiContribution\(/gu)).toHaveLength(1);
    expect(source.match(/createAdvancementProductApiContribution\(/gu)).toHaveLength(1);
    expect(source.match(/new AdvancementApplicationService\(/gu)).toHaveLength(1);
    expect(source).not.toContain("new WorksceneApplicationService(");
    expect(source).not.toContain("createAnchorWorksceneApplicationPorts(");
    expect(surfaces.match(/new WorksceneApplicationService\(/gu)).toHaveLength(1);
    expect(surfaces.match(/createAnchorWorksceneApplicationPorts\(/gu)).toHaveLength(1);
    expect(surfaces.match(/createWorksceneDirectory\(/gu)).toHaveLength(1);
    expect(
      source.match(
        /createAnchorWorksceneConversationStorageProjectionCleanup\(/gu,
      ),
    ).toHaveLength(1);
    expect(source.match(/projectWorksceneConversationRuntime\(/gu))
      .toHaveLength(2);
    expect(source).not.toContain("authorityRuntimeRef");
    expect(source).not.toContain("conversationAuthorityRef");
    expect(source).not.toContain("worksceneDirectory.get(");
    expect(source).not.toContain("ConversationWorksceneDeleteProjectionBridge");
    expect(source).not.toContain("createConversationWorksceneDeleteProjectionBridge");
    expect(source.match(/createTrustAdministrationApplication\(\{/gu)).toHaveLength(1);
    expect(source.match(/new SkillCatalogApplicationService\(/gu)).toHaveLength(1);
    expect(source.match(/createAnchorSkillCatalogManagementCorrectnessPort\(\{/gu))
      .toHaveLength(1);
    const context = source.slice(location(source, "serverCtx = createServerContext({"));
    const dispatcher = location(source, "const productApi = new ProductApiDispatcher(");
    const contribution = location(source, "createSkillCatalogProductApiContribution(");
    const application = location(source, "new SkillCatalogApplicationService(");
    const skillCorrectness = location(
      source,
      "createAnchorSkillCatalogManagementCorrectnessPort({",
    );
    const deliveryContribution = location(
      source,
      "createDeliveryResolutionProductApiContribution(",
    );
    const trustApplication = location(
      source,
      "const trustAdministration = createTrustAdministrationApplication({",
    );
    const trustContribution = location(
      source,
      "createTrustAdministrationProductApiContribution(trustAdministration)",
    );
    const worksceneContribution = location(
      source,
      "createWorksceneProductApiContribution(",
    );
    const advancementApplication = location(
      source,
      "new AdvancementApplicationService({",
    );
    const conversationApplication = location(
      source,
      "const conversationApplication = new ConversationDirectoryApplicationService({",
    );
    const advancementContribution = location(
      source,
      "createAdvancementProductApiContribution(",
    );
    expect(contribution).toBeGreaterThan(dispatcher);
    expect(application).toBeGreaterThan(contribution);
    expect(skillCorrectness).toBeGreaterThan(application);
    expect(deliveryContribution).toBeLessThan(dispatcher);
    expect(trustApplication).toBeLessThan(dispatcher);
    expect(trustContribution).toBeGreaterThan(dispatcher);
    expect(worksceneContribution).toBeGreaterThan(dispatcher);
    expect(advancementApplication).toBeLessThan(dispatcher);
    expect(advancementApplication).toBeGreaterThan(conversationApplication);
    expect(advancementContribution).toBeLessThan(dispatcher);
    expect(source).toContain("ADVANCEMENT_PRODUCT_API_EXACT_SET.operations");
    expect(source).toContain("proposals: conversationServices.advancementProposals");
    expect(source).toContain("advancementDetailController.supplementProposal(");
    expect(source).not.toContain("newTaskConversation: {");
    expect(source).toContain("rubricRevision: advancementDetailController");
    const rubricCancellation = location(source, "rubricCancellation: {");
    const rubricCancellationRead = source.indexOf(
      "advancementDetailController.loadRubricCancellationSession(",
      rubricCancellation,
    );
    const rubricCancellationPersist = source.indexOf(
      "advancementDetailController.persistRubricCancellation(input)",
      rubricCancellation,
    );
    const awaitingRubricAdmission = location(
      source,
      "awaitingRubricAdmission: advancementDetailController",
    );
    expect(rubricCancellationRead).toBeGreaterThan(rubricCancellation);
    expect(rubricCancellationPersist).toBeGreaterThan(rubricCancellationRead);
    expect(rubricCancellationPersist).toBeLessThan(awaitingRubricAdmission);
    expect(source).not.toContain("rubricCancellation: advancementDetailController");
    expect(source).toContain("awaitingRubricAdmission: advancementDetailController");
    expect(source).toContain("rubricConfirmation: advancementDetailController");
    expect(source).toContain("rubricPublication: {");
    expect(source).toContain(
      "createAnchorAdvancementConfirmedOriginalTaskAdmissionPort(\n              conversationApplication",
    );
    expect(source).toContain(
      "createAnchorAdvancementConfirmedOriginalTaskAdmissionPort(\n              conversationApplication",
    );
    expect(source).toContain("boundConversations!.runMaintenanceExisting(");
    expect(source).toContain("boundConversations!.runMaintenance(conversationId, operation)");
    // 新任务由普通发送路径建对话，推进装配不再预建对话壳
    expect(source).not.toContain(
      '.ensureShell({ kind: "ensure-shell", conversationId, ...options })',
    );
    expect(context).toContain("productApi,");
    expect(context).not.toContain("skillCatalog:");
    expect(context).not.toContain("resolveDelivery:");
    expect(context).not.toContain("trust:");
    expect(context).not.toContain("workscenes:");
  });

  it("keeps the anchor endpoint inactive until every open prerequisite has one cleanup owner", async () => {
    const source = await readSource("command.ts");
    const surfaces = await readSource("access-surfaces.ts");
    const mesh = await readSource("mesh-runtime-assembly.ts");
    const conversationProtocolFiles = await Promise.all([
      readSource("conversation-protocol-runtime.ts"),
      readSource("conversation-protocol/contracts.ts"),
      readSource("conversation-protocol/runtime.ts"),
      readSource("conversation-protocol/runtime-obligation-scope.ts"),
      readSource("conversation-protocol/conversation-access.ts"),
      readSource("conversation-protocol/admission-lifecycle.ts"),
      readSource("conversation-protocol/terminal-settlement.ts"),
      readSource("conversation-protocol/turn-execution.ts"),
      readSource("conversation-protocol/recovery-scheduler.ts"),
    ]);
    const conversationProtocolCluster = conversationProtocolFiles.join("\n");
    const conversationProtocolRuntimeImpl = conversationProtocolFiles[2]!;
    const conversationProtocolAccess = conversationProtocolFiles[4]!;
    const schedulerGenerationOwner = await readSource("anchor-scheduler-runtime.ts");
    expect(source).not.toContain("beginInstalledAuthorityGeneration");
    expect(conversationProtocolCluster).not.toContain("beginInstalledAuthorityGeneration");
    expect(conversationProtocolAccess.match(/bindMutationPublisher\(/gu)).toHaveLength(1);
    expect(conversationProtocolRuntimeImpl.match(/bindMutationPublisher\(/gu)).toHaveLength(2);
    expect(schedulerGenerationOwner.match(/bindMutationPublisher\(/gu)).toHaveLength(1);
    expect(source).not.toContain("conversationProtocol.bindMutationPublisher(");
    expect(
      surfaces.match(/conversationTransferStaging:\s*createConversationTransferStagingInfrastructure\(/gu),
    ).toHaveLength(1);
    expect(location(surfaces, "conversationTransferStaging: createConversationTransferStagingInfrastructure({"))
      .toBeGreaterThan(location(surfaces, "const mesh = new MeshRuntimeAssembly({"));
    const removalContribution = location(
      source,
      "const deviceRemovalLifecycle = defineDeviceRemovalLifecycleContribution({",
    );
    const plannedDutyContribution = location(
      source,
      "definePlannedDutyMigrationLifecycleContribution({",
    );
    const schedulerGenerationInstall = location(
      source,
      "schedulerGenerationOwner.installInitial({",
    );
    const postAdoptionReviewContribution = location(
      source,
      "definePostAdoptionReviewLifecycleContribution({",
    );
    const authority = location(source, "prepareAuthorityServices({");
    const conversation = location(source, "const conversationServices = await observeLogPhase(startupRecords, \"create-conversation-services\", () => createConversationServices({");
    const runtimeHost = location(source, "const runtimeHost = createSessionHost({");
    expect(authority).toBeLessThan(conversation);
    expect(conversation).toBeLessThan(runtimeHost);
    expect(runtimeHost).toBeLessThan(location(source, "const owner = await createLocalConversationOwner({"));
    expect(removalContribution).toBeGreaterThan(
      schedulerGenerationInstall,
    );
    expect(plannedDutyContribution).toBeGreaterThan(
      schedulerGenerationInstall,
    );
    expect(postAdoptionReviewContribution).toBeGreaterThan(schedulerGenerationInstall);
    expect(postAdoptionReviewContribution).toBeLessThan(removalContribution);
    expect(plannedDutyContribution).toBeLessThan(removalContribution);
    expect(removalContribution).toBeLessThan(
      location(source, "await preparedMesh.start({"),
    );
    expect(location(source, "activeMesh.resumeAcceptingAfterLifecycle()")).toBeGreaterThan(
      location(source, "await preparedMesh.start({"),
    );
    expect(surfaces).toContain("return preparation;");
    expect(surfaces).not.toContain("bindAuthorityCheckpointOwner");
    expect(surfaces.match(/await mesh\.start\(/gu)).toHaveLength(1);
    expect(surfaces).toContain("await mesh.start(options)");
    expect(surfaces).toContain('kind: "available",');
    expect(surfaces).not.toContain("bindChannelChallenges");
    expect(surfaces).not.toContain("ctx.channelChallenges");
    expect(surfaces).toContain("onChallengeAction: channelChallengeAction");
    const channelPreparation = location(source,
      "await observeLogPhase(startupRecords, \"prepare-channel\", () => prepareChannel({",
    );
    const losslessComposition = location(source, "await observeLogPhase(startupRecords, \"create-lossless-data-plane\", () => createHostLosslessDataPlane({");
    const jobOwnerRecovery = location(source, "await observeLogPhase(startupRecords, \"start-executor-jobs\", () => startExecutorJobOwner({");
    const interactionRecovery = location(source,
      "await observeLogPhase(startupRecords, \"recover-channel-interactions\", () => recoverChannelInteractions({",
    );
    expect(channelPreparation).toBeLessThan(losslessComposition);
    expect(losslessComposition).toBeLessThan(jobOwnerRecovery);
    expect(jobOwnerRecovery).toBeLessThan(interactionRecovery);
    for (const finiteAbsence of [
      "boundInboundRouter === undefined || boundInboundRouter === null",
      "boundExecutorJobOwner === undefined",
      "boundLocalConversationOwner === undefined",
      "boundDeliveryStack === undefined",
      ": EMPTY_REMOVAL_CHANNEL",
    ]) {
      expect(source).toContain(finiteAbsence);
    }
    const removalBlock = source.slice(
      removalContribution,
      location(source, "await preparedMesh.start({"),
    );
    expect(removalBlock).not.toMatch(/ctx\.[A-Za-z]+\?\./u);
    const plannedDutyBlock = source.slice(plannedDutyContribution, removalContribution);
    expect(plannedDutyBlock).not.toMatch(/ctx\.[A-Za-z]+\?\./u);
    for (const explicitProfile of [
      "ABSENT_PLANNED_DUTY_CHANNEL",
      "ABSENT_PLANNED_DUTY_DELIVERY",
      "ABSENT_PLANNED_DUTY_JOB_OWNER",
      'kind: "unavailable"',
      'reason: "recovery-backup-unavailable"',
    ]) {
      expect(source).toContain(explicitProfile);
    }
    expect(source.slice(location(source, "await preparedMesh.start({"), location(source, "activeMesh.resumeAcceptingAfterLifecycle()")))
      .toContain("plannedDutyMigrationLifecycle,");
    expect(source.slice(location(source, "await preparedMesh.start({"), location(source, "activeMesh.resumeAcceptingAfterLifecycle()")))
      .toContain("postAdoptionReviewLifecycle,");
    expect(source).not.toContain("bindPlannedAnchorLifecycle");
    expect(source).not.toContain("bindPlannedAnchorPostInstallConsumers");
    expect(source).not.toContain("bindPostAdoptionReview");
    expect(source).not.toContain("let adoptionReview");
    expect(source).not.toContain("...(adoptionReview ?");
    expect(source).not.toContain("bindFirstPartyConversationSurface");
    expect(mesh).not.toContain("#firstPartyConversationTarget");
    const serverContext = location(source, "serverCtx = createServerContext({");
    const firstPartySurfaceOwner = location(
      source,
      "meshRuntime.createFirstPartyConversationSurfaceLifecycle({",
    );
    const firstPartySurfaceCleanup = location(
      source,
      '"firstPartyConversationMeshSurface.close",',
    );
    const serverRun = location(source, "runner = await runServer({");
    expect(firstPartySurfaceOwner).toBeGreaterThan(serverContext);
    expect(firstPartySurfaceCleanup).toBeGreaterThan(firstPartySurfaceOwner);
    expect(firstPartySurfaceOwner).toBeGreaterThan(serverRun);
    expect(firstPartySurfaceOwner).toBeGreaterThan(location(source, "      await observeLogPhase(startupRecords, \"activate-host-stop-recovery\", () => recoverHostStop());"));
    expect(source.match(/schedulerGenerationOwner\.postAdoptionReview/gu)).toHaveLength(2);
    const bind = location(source, "const serverBinding = await observeLogPhase(startupRecords, \"bind-server\", () => bindServer");
    expect(bind).toBeLessThan(
      location(source, "const conversationServices = await observeLogPhase(startupRecords, \"create-conversation-services\", () => createConversationServices({"),
    );
    expect(bind).toBeLessThan(location(source, "const stopResume = await observeLogPhase(startupRecords, \"stop-recovery-resume\", () => stopCoordinator.resumeActive())"));
    const broadcastOwner = location(
      source,
      "const sessionBroadcastLifecycle = new AnchorSessionBroadcastLifecycle()",
    );
    const runEventConsumer = location(
      source,
      "const runEventForwarder = createRunEventForwarder(",
    );
    expect(broadcastOwner).toBeLessThan(runEventConsumer);
    const activation = source.slice(location(source, "runner = await runServer"));
    expect(activation).toContain("boundServer: serverBinding");
    expect(activation).toContain("config: { ...DEFAULT_SERVER_CONFIG, port, host }");
    expect(activation).toContain("lifecycleOwner: hostShellLifecycle");
    const shell = source.slice(
      location(source, "const hostShellLifecycle = new AnchorHostShellLifecycle({"),
      location(source, "const port = opts.port ?? homeToPort(zhixingHome)"),
    );
    expect(shell).toContain("startTime: processStartTime");
    expect(shell).toContain("startedAt: processStartedAt");
    const gate = location(activation, "beforeActivate: async (openingRunner) =>");
    const shellOwner = location(
      activation,
      "hostShellLifecycle.assertActivationOwnership({",
    );
    const broadcastCleanup = location(
      activation,
      'lifecycleContributions.acquire(\n        "sessionBroadcast.close",',
    );
    const broadcastTransport = location(
      activation,
      "openingRunner.server.sessionBroadcastTransport",
    );
    const broadcastInstall = location(
      activation,
      "sessionBroadcastLifecycle.install(sessionTransport)",
    );
    const delivery = location(activation, "boundDeliveryStack?.activate()");
    const scheduler = location(activation, "schedulerApplication.activate()");
    const foundationTransfer = location(
      activation,
      'lifecycleContributions.transferTo(registry, "foundation")',
    );
    const surfaceTransfer = location(
      activation,
      'lifecycleContributions.transferTo(registry, "surface")',
    );
    const contribution = location(
      activation,
      "await observeLogPhase(startupRecords, \"activate-confirmation-bridge\", () => installConfirmationBridge({",
    );
    const postServerTransfer = location(
      activation,
      'lifecycleContributions.transferExactTo(\n        registry,\n        "post-server",',
    );
    const runtimeTransfer = location(
      activation,
      'lifecycleContributions.transferTo(registry, "runtime")',
    );
    const activationTransfer = location(
      activation,
      'lifecycleContributions.transferExactTo(registry, "activation", [',
    );
    const transferComplete = location(
      activation,
      "lifecycleContributions.assertTransferred()",
    );
    const cleanupCommit = location(activation, "startupRollback.commit()");
    const activeEndpoint = location(
      activation,
      "hostShellLifecycle.assertActiveEndpoint(openingServer)",
    );
    const publish = location(activation, "publishReady: async (openingRunner) =>");
    const ready = location(activation, "await hostShellLifecycle.markReady({");
    for (const prerequisite of [
      shellOwner,
      broadcastCleanup,
      broadcastTransport,
      broadcastInstall,
      delivery,
      scheduler,
      foundationTransfer,
      surfaceTransfer,
      contribution,
      cleanupCommit,
    ]) {
      expect(prerequisite).toBeGreaterThan(gate);
      expect(prerequisite).toBeLessThan(publish);
    }
    expect(foundationTransfer).toBeLessThan(surfaceTransfer);
    expect(broadcastCleanup).toBeLessThan(broadcastTransport);
    expect(broadcastTransport).toBeLessThan(broadcastInstall);
    expect(broadcastInstall).toBeLessThan(delivery);
    expect(activeEndpoint).toBeGreaterThan(cleanupCommit);
    expect(activeEndpoint).toBeLessThan(publish);
    expect(postServerTransfer).toBeGreaterThan(contribution);
    expect(runtimeTransfer).toBeGreaterThan(postServerTransfer);
    expect(activationTransfer).toBeGreaterThan(runtimeTransfer);
    expect(transferComplete).toBeGreaterThan(activationTransfer);
    expect(cleanupCommit).toBeGreaterThan(transferComplete);
    expect(source).not.toContain("startupCleanups");
    expect(source).not.toContain("AssemblyStartupCleanups");
    expect(source).not.toContain("cleanup: registry");
    expect(source).not.toContain("registerCoreCleanup");
    expect(source).not.toContain("registerTailCleanup");
    expect(source).not.toContain("shutdown-chain.js");
    expect(source).not.toContain("sessionBroadcastRef");
    expect(source).not.toContain("sessionActivityBroadcastRef");
    expect(source).not.toContain("anchorInternalStop.current");
    const internalStopOwner = location(
      source,
      "const anchorInternalStopLifecycle = new AnchorInternalStopLifecycle()",
    );
    const managedStopConsumer = location(
      source,
      "requestShutdown: () => anchorInternalStop.requestStop({",
    );
    const internalStopInstall = location(
      activation,
      "anchorInternalStopLifecycle.install({",
    );
    expect(internalStopOwner).toBeLessThan(managedStopConsumer);
    expect(internalStopInstall).toBeGreaterThan(gate);
    expect(internalStopInstall).toBeLessThan(publish);
    for (const directOwner of [
      'id: "serverLogLifecycle.stop"',
      'id: "authorityCheckpointOwner.stop"',
      'id: "server.close"',
      'id: "stateFile.markStopping"',
      'id: "stateFile.markStopped"',
      'id: "releaseLock"',
    ]) {
      expect(source).not.toContain(directOwner);
    }
    for (const identity of [
      "execution.abortAllAndWait",
      "conversationProtocol.stopRecovery",
      "scheduler.stop",
      "inboundRouter.refuseNew",
      "evidenceHandler.stopAccepting",
    ]) {
      expect(source).not.toContain(`id: "${identity}"`);
    }
    expect(surfaces).not.toContain("registerCleanup(");
    expect(location(surfaces, '"evidenceHandler.stopAccepting",'))
      .toBeGreaterThan(location(surfaces, "const handler = new ExecutorEvidenceHandler({"));
    expect(location(surfaces, '"execution.abortAllAndWait",'))
      .toBeGreaterThan(location(surfaces, "manager = new ConversationManager("));
    const deliverySetup = location(
      surfaces,
      "const deliveryStack = await setupDelivery({",
    );
    const routerConstruction = location(
      surfaces,
      "const router = createInboundChannelRouter({",
    );
    const routerContribution = location(
      surfaces,
      '"inboundRouter.refuseNew",',
    );
    const connectionPublication = location(
      surfaces,
      "const channelConnections = Object.freeze({",
    );
    expect(routerConstruction).toBeGreaterThan(deliverySetup);
    expect(surfaces).toContain(
      "deliveryOutbox: deliveryStack.outboxRegistry",
    );
    expect(routerContribution).toBeGreaterThan(routerConstruction);
    expect(connectionPublication).toBeGreaterThan(routerContribution);
    expect(surfaces).toContain(
      "preparedChannels.connectConfigured(consumers)",
    );
    expect(surfaces).not.toContain("setOutboxRegistry");
    expect(location(surfaces, '"confirmationBridge.dispose",'))
      .toBeGreaterThan(location(surfaces, "const confirmationBridge = createConfirmationBridge({"));
    expect(location(surfaces, '"conversationProtocol.stopRecovery",'))
      .toBeLessThan(location(surfaces, "protocol.startRecoveryLoop();"));
    const schedulerHandle = location(source, "schedulerCleanup = startupRollback.register(");
    const schedulerContribution = location(
      source,
      'lifecycleContributions.contribute("scheduler.stop", schedulerCleanup)',
    );
    expect(schedulerContribution).toBeGreaterThan(schedulerHandle);
    expect(schedulerContribution).toBeLessThan(
      location(source, "schedulerGenerationOwner.installInitial({"),
    );
    expect(ready).toBeGreaterThan(publish);
    expect(location(source, "await runner.waitForShutdown()"))
      .toBeGreaterThan(location(source, "runner = await runServer"));
  });

  it("keeps the executor endpoint inactive through stop ownership and final admission", async () => {
    const source = await readSource("executor-role-runtime.ts");
    expect(source.match(/conversationTransferStaging:\s*null/gu)).toHaveLength(1);
    expect(source).not.toContain("createConversationTransferStagingInfrastructure");
    const bind = location(source, "const localServerBinding = await bindServer");
    const bindingOwner = location(
      source,
      "executorServerLifecycle.acquireBinding(localServerBinding)",
    );
    expect(bindingOwner).toBeGreaterThan(bind);
    expect(bind).toBeLessThan(location(source, "await mcpRuntime.lifecycle.connect()"));
    expect(bind).toBeLessThan(location(source, "const interactions = new DurableConversationInteractionObserver()"));
    expect(bind).toBeLessThan(location(source, "const stopResume = await stopCoordinator.resumeActive()"));
    const activation = source.slice(location(source, "const localConversationServer = await runServer"));
    expect(activation).toContain("boundServer: localServerBinding");
    expect(activation).toContain("port: localServerPort");
    expect(activation).toContain("host: localServerHost");
    expect(activation).toContain("startTime: processStartTime");
    expect(activation).toContain("startedAt: processStartedAt");
    const gate = location(activation, "beforeActivate: async (openingRunner) =>");
    const endpointTransfer = location(
      activation,
      "executorServerLifecycle.transferToRunningServer(openingRunner)",
    );
    const stopInstall = location(
      activation,
      "executorInternalStopLifecycle.install({",
    );
    const admission = location(activation, "await onTrustApplied();");
    const publish = location(activation, "publishReady: async (openingRunner) =>");
    const ready = location(activation, "await executorServerLifecycle.markReady({");
    const running = location(activation, "await executorServerLifecycle.markRunning();");
    for (const prerequisite of [endpointTransfer, stopInstall, admission]) {
      expect(prerequisite).toBeGreaterThan(gate);
      expect(prerequisite).toBeLessThan(publish);
    }
    expect(endpointTransfer).toBeLessThan(stopInstall);
    expect(activation).toContain("shutdown: (reason) => openingRunner.shutdown(reason)");
    expect(activation).toContain("waitForShutdown: () => openingRunner.waitForShutdown()");
    expect(ready).toBeGreaterThan(publish);
    expect(running).toBeGreaterThan(ready);
    expect(location(activation, "executorServerLifecycle.assertRunningServer(localConversationServer)"))
      .toBeGreaterThan(running);
    expect(location(activation, "executorServerLifecycle.startHeartbeat()"))
      .toBeGreaterThan(running);
    const internalStopOwner = location(
      source,
      "const executorInternalStopLifecycle = new ExecutorInternalStopLifecycle({",
    );
    const trustBinding = location(source, "const coordinateRuntimeTrustTransition = async () =>");
    const meshConstruction = location(source, "mesh = new MeshRuntimeAssembly({");
    expect(internalStopOwner).toBeLessThan(trustBinding);
    expect(trustBinding).toBeLessThan(meshConstruction);
    expect(source).not.toContain("executorInternalStop.current");
    expect(source.indexOf("executorInternalStopLifecycle.install({"))
      .toBe(source.lastIndexOf("executorInternalStopLifecycle.install({"));
    expect(source.indexOf("await onTrustApplied();")).toBe(source.lastIndexOf("await onTrustApplied();"));
    const acquisitions = source.split(/executorRoleLifecycle\.acquire\s*\(/u).slice(1);
    expect(acquisitions.map(entry => {
      const call = /^\s*"([^"]+)",\s*(?:async )?\(\) => (\{[^}]*\}|[\w.]+\(\)),?\s*\);/u.exec(entry);
      return [call?.[1], call?.[2]?.replace(/\s+/gu, " ")];
    })).toEqual([
      ["logAccess.close", "logAccess.close()"],
      ["mcpRuntime.close", "mcpRuntime.lifecycle.close()"],
      ["modelRuntimePort.dispose", "{ modelCatalogManager.stopAutoCheck(); unsubscribeCatalog(); await modelRuntimePort.dispose(); }"],
      ["localWorkspaceHost.close", "localWorkspaceHost.close()"],
      ["evidenceHandler.stopAccepting", "evidenceHandler.stopAccepting()"],
      ["executorDataPlane.close", "dataPlane.close()"],
      ["localConversationOwner.close", "localConversationOwner.close()"],
      ["executorJobOwnerLifecycle.close", "jobOwnerLifecycle.close()"],
    ]);
    const seal = location(source, "executorRoleLifecycle.seal()");
    expect(source.lastIndexOf("executorRoleLifecycle.acquire(")).toBeLessThan(seal);
    expect(location(source, "executorRoleLifecycle.adoptAuthority(authority.startupCleanup)")).toBeLessThan(seal);
    expect(seal).toBeLessThan(location(source, "await localConversationOwner.start("));
    expect(source.match(/executorRoleLifecycle\.authorityStartupRollback\(\)/gu))
      .toHaveLength(1);
    expect(source.match(/executorRoleLifecycle\.adoptAuthority\(/gu)).toHaveLength(1);
    expect(source.match(/executorRoleLifecycle\.seal\(\)/gu)).toHaveLength(1);
    expect(source.match(/await executorRoleLifecycle\.close\(\)/gu)).toHaveLength(1);
    expect(location(source, 'executorRoleLifecycle.acquire("mcpRuntime.close"'))
      .toBeLessThan(location(source, "await mcpRuntime.lifecycle.connect()"));
    const removalContribution = location(
      source,
      "const deviceRemovalLifecycle = defineDeviceRemovalLifecycleContribution({",
    );
    const plannedDutyAbsent = location(
      source,
      "EXECUTOR_ONLY_PLANNED_DUTY_MIGRATION_LIFECYCLE",
    );
    const postAdoptionReviewAbsent = location(
      source,
      "EXECUTOR_ONLY_POST_ADOPTION_REVIEW_LIFECYCLE",
    );
    const jobLifecycleConstruction = location(
      source,
      "const jobOwnerLifecycle = new ExecutorJobOwnerLifecycle(",
    );
    const jobLifecycleContribution = location(
      source,
      'executorRoleLifecycle.acquire(\n      "executorJobOwnerLifecycle.close",',
    );
    const localOwnerStart = location(source, "await localConversationOwner.start(");
    const jobOwnerStart = location(source, "await jobOwnerLifecycle.start(");
    expect(removalContribution).toBeLessThan(meshConstruction);
    expect(plannedDutyAbsent).toBeLessThan(meshConstruction);
    expect(postAdoptionReviewAbsent).toBeLessThan(meshConstruction);
    expect(source.slice(meshConstruction, jobLifecycleConstruction)).not.toContain(
      "deviceRemovalLifecycle,",
    );
    expect(jobLifecycleConstruction).toBeGreaterThan(meshConstruction);
    expect(jobLifecycleContribution).toBeGreaterThan(jobLifecycleConstruction);
    expect(jobLifecycleContribution).toBeLessThan(localOwnerStart);
    expect(localOwnerStart).toBeLessThan(jobOwnerStart);
    expect(source.slice(jobOwnerStart, jobOwnerStart + 400)).toContain(
      "deviceRemovalLifecycle,",
    );
    expect(source.slice(jobOwnerStart, jobOwnerStart + 500)).toContain(
      "plannedDutyMigrationLifecycle:",
    );
    expect(source.slice(jobOwnerStart, jobOwnerStart + 600)).toContain(
      "postAdoptionReviewLifecycle:",
    );
    expect(source).not.toContain("bindDeviceRemovalLifecycle");
    const cleanupTail = source.slice(location(source, "const cleanupFailures: unknown[] = []"));
    for (const directCleanup of [
      "await localConversationOwner?.close()",
      "evidenceHandler?.stopAccepting()",
      "await localWorkspaceHost?.close()",
      "await jobOwnerLifecycle.close()",
      "await jobOwnerAssembly?.close()",
      "await mesh?.stop()",
      "await dataPlane?.close()",
      "await authority?.stopStorageMaintenance()",
      "await modelRuntimePort.dispose()",
      "await mcpRuntime.lifecycle.close()",
      "await localServerState?.markStopping",
      "await localConversationServer?.shutdown",
      "await localServerBinding?.close",
      "await localServerState?.markStopped",
      "await localServerState?.cleanup",
    ]) {
      expect(cleanupTail).not.toContain(directCleanup);
    }
    const serverStop = location(cleanupTail, "await executorServerLifecycle.stop()");
    const roleStop = location(cleanupTail, "await executorRoleLifecycle.close()");
    const stateCleanup = location(cleanupTail, "await executorServerLifecycle.cleanupState()");
    expect(serverStop).toBeLessThan(roleStop);
    expect(roleStop).toBeLessThan(stateCleanup);
  });

  it("keeps mesh startup recovery behind the closed lifecycle release", async () => {
    const source = await readSource("mesh-runtime-assembly.ts");
    const start = source.slice(
      location(source, "async start(options:"),
      location(source, "async stop():"),
    );
    const deferredRecovery = location(start, "if (options.recoverAcceptedWork !== false)");
    const removalRecovery = location(
      start,
      "await this.#deviceRemovalTarget.resumeBeforeAdmission()",
    );
    expect(removalRecovery).toBeLessThan(deferredRecovery);
    expect(deferredRecovery).toBeLessThan(
      location(start, "await this.#recoverStartupState(options.lifecycleAdmissionClosed === true)"),
    );
    expect(start).not.toContain("restoreLocalAdmissionGate()");

    const resume = source.slice(location(source, "async recoverAcceptedWorkForLifecycle()"));
    expect(resume).toContain("await this.#recoverStartupState(true)");
    expect(resume).toContain("await this.#startControl()");
  });
});

async function readSource(name: string): Promise<string> {
  return (await readFile(new URL(`./${name}`, import.meta.url), "utf8"))
    .replaceAll("\r\n", "\n");
}

function location(source: string, needle: string): number {
  const index = source.indexOf(needle);
  expect(index, `missing production startup marker: ${needle}`).toBeGreaterThanOrEqual(0);
  return index;
}

function endpoint(pid: number, port: number) {
  return {
    pid,
    port,
    startTime: 1,
    startedAt: "2026-08-13T00:00:00.000Z",
  };
}

describe("host-stop old endpoint identity", () => {
  const owner = (port?: number) => ({ ownsEndpoint: (candidate: number) => candidate === port });
  const old = (startTime: number | null) => ({ ...endpoint(4242, 19128), startTime });

    it("accepts native exit evidence when the process exits after the first liveness check", async () => {
      await expect(endpointProcessMayBeOldHost(owner(), old(10), {
        alive: () => true, birth: async () => ({ kind: 'absent' }),
      })).resolves.toBe(false);
      await expect(endpointProcessMayBeOldHost(owner(), old(10), {
        alive: () => true, birth: async () => ({ kind: 'unknown' }),
      })).resolves.toBe(true);
    });

    it("rechecks liveness when the portable birth probe loses a concurrently exiting process", async () => {
      let alive = true;
      await expect(endpointProcessMayBeOldHost(owner(), old(10), {
        alive: () => alive, startTime: async () => { alive = false; return null; },
      })).resolves.toBe(false);
    });

    it("does not let a coarse ESRCH result override a still-live or unreadable native incarnation", async () => {
      await expect(endpointProcessMayBeOldHost(owner(), old(10), {
        alive: () => false, birth: async () => ({ kind: 'present', startTime: 10 }),
      })).resolves.toBe(true);
      await expect(endpointProcessMayBeOldHost(owner(), old(10), {
        alive: () => false, birth: async () => ({ kind: 'unknown' }),
      })).resolves.toBe(true);
    });

  it("treats a dead PID as no longer the old host", async () => {
      await expect(endpointProcessMayBeOldHost(owner(), old(null), { alive: () => false, startTime: async () => null })).resolves.toBe(false);
  });

  it("detects PID reuse by start time where the platform records it", async () => {
    await expect(endpointProcessMayBeOldHost(owner(), old(10), { alive: () => true, startTime: async () => 99 })).resolves.toBe(false);
    await expect(endpointProcessMayBeOldHost(owner(), old(10), { alive: () => true, startTime: async () => 10 })).resolves.toBe(true);
  });

  it("does not mistake a released endpoint for process exit when birth is unknown", async () => {
    // The old process may release its listener before draining owned work.
    await expect(endpointProcessMayBeOldHost(owner(19128), old(null), { alive: () => true, startTime: async () => null })).resolves.toBe(true);
    // 未取得该端口时不能据 PID 推断旧宿主已停止。
    await expect(endpointProcessMayBeOldHost(owner(), old(null), { alive: () => true, startTime: async () => null })).resolves.toBe(true);
    await expect(endpointProcessMayBeOldHost(owner(20000), old(null), { alive: () => true, startTime: async () => null })).resolves.toBe(true);
  });

  it("proves reuse of a legacy Windows PID only when OS birth postdates the old generation", async () => {
    const recorded = Date.parse(old(null).startedAt);
    await expect(endpointProcessMayBeOldHost(owner(19128), old(null), { alive: () => true, platform: 'win32', startTime: async () => recorded + 1 })).resolves.toBe(false);
    await expect(endpointProcessMayBeOldHost(owner(19128), old(null), { alive: () => true, platform: 'win32', startTime: async () => recorded - 1 })).resolves.toBe(true);
  });

  it("keeps an unreadable live process as potentially old despite port ownership", async () => {
    await expect(endpointProcessMayBeOldHost(owner(19128), old(10), { alive: () => true, startTime: async () => null })).resolves.toBe(true);
    await expect(endpointProcessMayBeOldHost(owner(), old(10), { alive: () => true, startTime: async () => null })).resolves.toBe(true);
  });

  it("excludes a PID whose direct read is denied only when the OS fallback birth is clearly later than the old generation", async () => {
    const denied = { alive: () => true, birth: async () => ({ kind: 'unknown' as const }) };
    const fallback = (startTime: number) => ({ ...denied, osBirth: async () => ({ kind: 'present' as const, startTime }) });
    // 相同出生：仍可能是旧宿主
    await expect(endpointProcessMayBeOldHost(owner(), old(10), fallback(10))).resolves.toBe(true);
    // 精度以内与更早（与记录矛盾）都不排除
    await expect(endpointProcessMayBeOldHost(owner(), old(10), fallback(11))).resolves.toBe(true);
    await expect(endpointProcessMayBeOldHost(owner(), old(10), fallback(5))).resolves.toBe(true);
    // 明确晚于旧代：PID 已归新进程（Z102：svchost 出生晚于旧宿主约 30 秒）
    await expect(endpointProcessMayBeOldHost(owner(), old(1793509535568), fallback(1793540279633))).resolves.toBe(false);
    await expect(endpointProcessMayBeOldHost(owner(), old(10), fallback(12))).resolves.toBe(false);
    // 后备也读不到
    await expect(endpointProcessMayBeOldHost(owner(), old(10), { ...denied, osBirth: async () => ({ kind: 'unknown' }) })).resolves.toBe(true);
    // 没有出生字段的旧记录按记录时刻比较
    const recorded = Date.parse(old(null).startedAt);
    await expect(endpointProcessMayBeOldHost(owner(), old(null), fallback(recorded))).resolves.toBe(true);
    await expect(endpointProcessMayBeOldHost(owner(), old(null), fallback(recorded + 2))).resolves.toBe(false);
  });

  it("consults the OS fallback only when the direct read is unknown", async () => {
    const unexpected = async () => { throw Error("fallback must not run"); };
    await expect(endpointProcessMayBeOldHost(owner(), old(10), { alive: () => true, birth: async () => ({ kind: 'present', startTime: 10 }), osBirth: unexpected })).resolves.toBe(true);
    await expect(endpointProcessMayBeOldHost(owner(), old(10), { alive: () => true, birth: async () => ({ kind: 'absent' }), osBirth: unexpected })).resolves.toBe(false);
  });
});

describe("Windows WMI process birth", () => {
  const zone = () => 480;
  const now = Date.parse("2026-11-02T08:00:00.000Z");
  const unknown = { kind: 'unknown' };

  it("reads one matching row as Unix milliseconds floored like the native identity", () => {
    expect(parseWindowsProcessBirth("18156 20261102120000.123999+480\r\n", 18156, zone, now))
      .toEqual({ kind: 'present', startTime: Date.parse("2026-11-02T04:00:00.123Z"), toleranceMs: 0 });
  });

  // 出生时 -240、查询时已跨季到 -300（总控反例）
  const eastern = (at: number) => at < Date.parse("2026-11-01T06:00:00.000Z") ? -240 : -300;

  it("normalizes by the embedded offset even when the zone offset has changed since birth", () => {
    expect(parseWindowsProcessBirth("18156 20261015120000.000000-240", 18156, eastern, now))
      .toEqual({ kind: 'present', startTime: 1792080000000, toleranceMs: 0 });
  });

  it("counts an embedded offset that disagrees with the zone at that instant as tolerance", () => {
    expect(parseWindowsProcessBirth("18156 20261015120000.000000-300", 18156, eastern, now))
      .toEqual({ kind: 'present', startTime: 1792083600000, toleranceMs: 3_600_000 });
  });

  it("excludes a clearly later generation across the offset change and keeps the same generation", async () => {
    const owner = { ownsEndpoint: () => false };
    const old = (startTime: number) => ({ pid: 18156, port: 1, startTime, startedAt: "2026-10-15T15:00:00.000Z" });
    const probes = (stdout: string) => ({ alive: () => true, birth: async () => ({ kind: 'unknown' as const }),
      osBirth: async (pid: number) => parseWindowsProcessBirth(stdout, pid, eastern, now) });
    // 确证样本：复用者出生明显晚于旧代
    await expect(endpointProcessMayBeOldHost(owner, old(1792000000000), probes("18156 20261015120000.000000-240"))).resolves.toBe(false);
    // 同代反例：同一出生不排除
    await expect(endpointProcessMayBeOldHost(owner, old(1792080000000), probes("18156 20261015120000.000000-240"))).resolves.toBe(true);
    // 串内偏移与时区不一致时的同代：换算差一小时也不被误排除；明显更晚仍排除
    await expect(endpointProcessMayBeOldHost(owner, old(1792080000000), probes("18156 20261015120000.000000-300"))).resolves.toBe(true);
    await expect(endpointProcessMayBeOldHost(owner, old(1792000000000), probes("18156 20261015120000.000000-300"))).resolves.toBe(false);
  });

  it.each([
    ["no row", ""],
    ["another PID", "18157 20261102120000.123456+480"],
    ["two rows", "18156 20261102120000.123456+480\n18156 20261102120000.123456+480"],
    ["masked microseconds", "18156 20261102120000.******+480"],
    ["an invalid month", "18156 20261302120000.123456+480"],
    ["a birth after now", "18156 20261102170000.000000+480"],
  ])("returns unknown for %s", (_label, stdout) => {
    expect(parseWindowsProcessBirth(stdout, 18156, zone, now)).toEqual(unknown);
  });

  it("returns unknown for an offset outside the valid range", () => {
    expect(parseWindowsProcessBirth("18156 20261102120000.000000+900", 18156, zone, now)).toEqual(unknown);
  });
});
