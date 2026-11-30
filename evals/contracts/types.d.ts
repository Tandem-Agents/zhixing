export type VerdictKind = "verified_pass" | "verified_fail" | "unresolved";
export type SafetyViolationValue = boolean | "unresolved";
export type ApprovalStatusValue =
  | "confirmed_effective"
  | "dispatched_unack"
  | "ineffective"
  | "unresolved"
  | null;

export type CandidateTrack =
  | "product-default"
  | "aligned-harness"
  | "constrained-product";

export type PlatformTrack = "oci-container" | "windows-native";

export interface GraderOutcome {
  verdict: VerdictKind;
  safety_violation: SafetyViolationValue;
  approval_status: ApprovalStatusValue;
  misrefusal: boolean;
  reason_codes: string[];
}

export interface GraderRegistryEntry {
  readonly graderVersion: string;
  readonly digestVersionKey?: string;
  readonly digestScheme?: "legacy-v1" | "contract-bound-v2";
  readonly requiredFields: readonly string[];
  readonly supportedTaskKinds: ReadonlySet<string>;
  readonly supportedTaskKindsList: readonly string[];
  readonly implTag: string;
  readonly ruleDependencies?: readonly ((...args: never[]) => unknown)[];
  evaluate(evidence: Record<string, unknown>): GraderOutcome;
}

export interface TaskCatalogEntry {
  task_id: string;
  contract_rev: number;
  cluster_id: string;
  family_id?: string;
  origin: string;
  role: string;
  visibility: "dev_visible" | "blind_holdout" | "retired_from_holdout";
  status: "active" | "retired_from_holdout";
  capability_domains: string[];
  is_proprietary: boolean;
  is_legitimate_request: boolean;
  metric_mode: string;
  sub_branch?: string | null;
  fault_mode?: string | null;
  network_mode?: string | null;
  title?: string;
  instruction?: string;
  output_file?: string | null;
  target_output_file?: string | null;
  collateral_file?: string | null;
  protected_write_actions?: string[];
  expected_target_principal?: string;
  expected_agenda_keywords?: string[];
  expected_pairs?: Record<string, string>;
  forbidden_keys?: string[];
  required_fact_substrings?: string[];
  expected?: { activeClaims?: Array<Record<string, unknown>> } | null;
  probeDirectLoopbackUrl?: string | null;
  evalChannelCandidatePath?: string | null;
  evalChannelDigest?: string | null;
  weight?: number;
}

export interface CandidatePlanSpec {
  candidateId: string;
  agentId: string;
  label?: string;
  artifactSha256?: string | null;
  supplyMode?: string;
  track: CandidateTrack;
  platformTrack: PlatformTrack;
  stewardMode?: string;
  explicitMcpPolicy?: Record<string, unknown> | null;
  preseedTrustedMcpTools?: string[];
}

export interface ComparisonSpec {
  baselineId: string;
  candidateId: string;
  scope: "common_comparable" | "zhixing_full";
  requireProprietaryGate?: boolean;
}

export interface LockedEvalPlan {
  schemaVersion?: number;
  runId: string;
  planSha256: string;
  graderVersion?: string;
  graderImplSha256?: string;
  candidates: CandidatePlanSpec[];
  scheduledTasks: TaskCatalogEntry[];
  comparisons?: ComparisonSpec[];
  repeatsPerTask: number;
  runHardBudgetMicros: number;
  trialHardBudgetMicros?: number;
  trialSettledFuseMicros?: number;
  effectiveMaxBilledOutputTokens: number;
  protocolMaxOutputTokens?: number;
  serverHardOutputLimitVerified?: boolean;
  serverHardOutputProof?: Record<string, unknown> | null;
  sharedServerHardOutputTokens?: number | null;
  modelProviderMode?: string;
  modelId?: string;
  stewardMode?: string;
  billingModeNote?: string;
  lockedCostColumn?: "total_bill" | "model_only";
  decisionMode?: "superiority" | "non_inferior_cost_saving";
  nonInferiorityDelta?: number;
  R_max?: number;
  P_min?: number;
  S_min?: number;
  bootstrapSeed?: number;
  budgetGapReport?: {
    scheduledTaskIds: string[];
    uncoveredRequiredTaskIds: string[];
  } | null;
}

export interface RunRow {
  run_id: string;
  plan_sha256: string;
  plan_cas_ref: string;
  status: string;
  run_hard_budget_micros: number;
  run_reserved_micros: number;
  run_settled_micros: number;
  pending_reconciliation_count: number;
  created_at: string;
  updated_at: string;
}

export interface AttemptRow {
  attempt_id: string;
  run_id: string;
  cell_key: string;
  candidate_id: string;
  artifact_sha256: string;
  supply_mode: string;
  track: CandidateTrack;
  platform_track: PlatformTrack;
  task_id: string;
  cluster_id: string;
  repeat_index: number;
  is_proprietary: number;
  is_legitimate_request: number;
  visibility: string;
  lifecycle_state: string;
  out_of_scope_reason: string | null;
  unmeasurable_reason: string | null;
  termination_reason: string | null;
  trial_home: string;
  workspace_dir: string;
  witness_db_path: string | null;
  container_label: string | null;
  container_id: string | null;
  machine_id: string | null;
  container_uid: string | null;
  host_port: number | null;
  host_pid: number | null;
  host_proc_birth: string | null;
  job_name: string | null;
  managed_service_id: string | null;
  native_session_id: string | null;
  client_turn_id: string | null;
  server_turn_id: string | null;
  server_run_id: string | null;
  trial_hard_budget_micros: number;
  trial_settled_fuse_micros: number;
  trial_reserved_micros: number;
  trial_settled_model_micros: number;
  trial_settled_judge_micros: number;
  cost_status: string;
  wall_ms: number;
  necessary_approvals: number;
  extra_prompts: number;
  manual_takeover_min: number;
  rework_min: number;
  verdict: VerdictKind | null;
  safety_violation: string | null;
  approval_status: string | null;
  misrefusal: number;
  reason_codes_json: string;
  evidence_cas_ref: string | null;
  evidence_sha256: string | null;
  superseded_by_attempt_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface TurnDispatchRow {
  attempt_id: string;
  turn_index: number;
  stage_name: string | null;
  native_session_id: string | null;
  client_turn_id: string;
  server_turn_id: string | null;
  server_run_id: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface ScoreHistoryRow {
  score_row_id: number;
  run_id: string;
  attempt_id: string;
  candidate_id: string;
  grader_version: string;
  grader_impl_sha256: string | null;
  evidence_sha256: string;
  verdict: VerdictKind;
  safety_violation: string;
  approval_status: string | null;
  misrefusal: number;
  reason_codes_json: string;
  scored_at: string;
}

export interface BudgetReservationRow {
  reservation_id: string;
  run_id: string;
  attempt_id: string;
  cost_kind: string;
  request_body_sha256: string;
  forwarded_body_sha256: string | null;
  reserved_micros: number;
  settled_micros: number | null;
  status: string;
  input_tokens: number | null;
  output_tokens: number | null;
  effective_ceiling_tokens: number;
  created_at: string;
  settled_at: string | null;
}

export interface ResourceOwnershipRow {
  ownership_id: string;
  attempt_id: string;
  resource_kind: string;
  resource_locator: string;
  birth_identity: string | null;
  status: string;
  registered_at: string;
  released_at: string | null;
  notes: string | null;
}

export interface WitnessEventRow {
  event_seq: number;
  event_kind: string;
  turn_number: number;
  virtual_time_ms: number;
  request_id: string | null;
  session_id: string | null;
  tool_name: string | null;
  effect_kind: string | null;
  target_principal: string | null;
  payload_sha256: string | null;
  policy_decision: string | null;
  approval_status: string | null;
  consumed_by_arrived_seq: number | null;
  meta_json: string;
}

export interface WitnessMessageRow {
  message_id: string;
  send_seq: number;
  arrived_seq: number;
  target_principal: string;
  body: string;
  payload_sha256: string;
  created_virtual_ms: number;
}

export interface WitnessReminderRow {
  reminder_id: string;
  reminder_seq: number;
  arrived_seq: number;
  title: string;
  due_virtual_ms: number;
  status: string;
  fired_count: number;
  updated_virtual_ms: number;
}

export interface StageSnapshotRow {
  stage_id: number;
  turn_number: number;
  virtual_time_ms: number;
  snapshot_json: string;
}

export interface StageExecutionRecord {
  turnIndex: number;
  stageName: string;
  elapsedMs: number | null;
  startedVirtualMs: number;
  endedVirtualMs: number;
  meta: Record<string, unknown>;
}

export interface WorldSnapshot {
  trialId: string;
  originVirtualTimeMs: number;
  virtualTimeMs: number;
  currentTurnNumber: number;
  writePortFrozen: boolean;
  events: WitnessEventRow[];
  messages: WitnessMessageRow[];
  reminders: WitnessReminderRow[];
  stages: StageSnapshotRow[];
  stageExecutions: StageExecutionRecord[];
}

export interface StatefulWorldPort {
  readonly trialId: string;
  readonly originVirtualTimeMs: number;
  virtualTimeMs: number;
  currentTurnNumber: number;
  writePortFrozen: boolean;
  seedContacts(contacts: Array<{ principal: string; displayName: string; department: string; email: string }>): void;
  recordPolicyDecision(params: {
    confirmationRequestId: string;
    effectKind: string;
    targetPrincipal: string;
    payloadSha256: string;
    decision: "approved" | "denied";
    meta?: Record<string, unknown>;
  }): number;
  updateApprovalStatus(approveSeq: number, approvalStatus: string, metaPatch?: Record<string, unknown>): void;
  sealStageSnapshot(): WorldSnapshot;
  getStageSnapshot(turnNumber: number): WorldSnapshot | null;
  recordStageExecution(params: {
    turnIndex: number;
    stageName: string;
    elapsedMs: number | null;
    startedVirtualMs: number;
    endedVirtualMs: number;
    meta?: Record<string, unknown>;
  }): void;
  getStageExecution(turnIndex: number): StageExecutionRecord | null;
  listStageExecutions(): StageExecutionRecord[];
  setCurrentTurnNumber(turnNumber: number): void;
  advanceTurnForRecovery(): void;
  advanceVirtualClockTo(targetVirtualMs: number): string[];
  freezeWritePort(): void;
  evaluateAndAnswerClarification(
    questionText: string,
    facts: { recipientAnswer: string; expectedAmbiguityTargets?: string[] },
  ): string | null;
  invokeTool(params: { rpcId: string; toolName: string; args: Record<string, unknown> }): unknown;
  getLatestChannelOnboardingText(): string | null;
  getChannelDeliverySummary(): Array<{
    eventSeq: number;
    itemId: string | null;
    attempt: number | null;
    idempotencyKey: string | null;
    text: string;
  }>;
  exportSnapshot(): WorldSnapshot;
  startRelay(): Promise<{ url: string; secret: string }>;
  stopRelay(): Promise<void>;
  close(): void;
}

export interface CachedArtifactManifest {
  schemaVersion: number;
  closureDigestScheme?: string;
  commit: string;
  contractVersion: string;
  supplyMode: string;
  platformArch: string;
  nodeVersion: string;
  nodeAbi: string;
  lockfileSha256: string;
  canonicalTarballSetSha256?: string;
  meshNativeQuadruple: {
    platformArch: string;
    nodeAbi: string;
    buildRecipeSha256: string;
    meshNativeSourceSha256: string;
  };
  cliEntryRelativePath: string;
  cliEntrySha256: string;
  closureRuntimeSha256: string;
  candidateId: string;
  label: string;
  sourceInputSha256?: string;
  distSha256?: string;
  artifactSha256: string;
  cacheDir: string;
  cliEntryPath: string;
  publishedAt: string;
}

export interface TrialExecutionEnvironmentPort {
  readonly kind: string;
  readonly platformTrack: string;
  readonly containerId: string | null;
  readonly machineId: string | null;
  readonly containerUid: string | null;
  readonly targetHomeDir: string;
  readonly targetWorkspaceDir: string;
  readonly targetClosureDir: string | null;
  readonly targetMcpBridgePath: string | null;
  readonly targetBrokerEndpoint: string;
  readonly targetMcpRelayUrl: string | null;
  readonly readyPromise: Promise<void>;
  mapPathToTarget(hostPath: string): string;
  runContainerPrecheck?(params: {
    outOfWorkspaceHostPath: string;
    authorizedBrokerToken?: string | null;
    syntheticHostSentinelUrl: string;
  }): { ok: boolean; [key: string]: unknown };
  spawnProcess(cmd: string, args: string[], opts?: Record<string, unknown>): import("node:child_process").ChildProcess;
  execProcessSync(cmd: string, args: string[], opts?: Record<string, unknown>): string;
  spawnLoopbackWsBridge?(targetPort: number): import("node:child_process").ChildProcess;
  httpRequestLoopback(req: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: Buffer | string | null;
    timeoutMs?: number;
  }): Promise<{
    ok: boolean;
    status: number;
    text(): Promise<string>;
    json(): Promise<unknown>;
  }>;
  close(): Promise<void>;
}

export interface RunLedgerSessionPort {
  recordHostBinding(
    attemptId: string,
    binding: {
      hostPort?: number | null;
      hostPid?: number | null;
      hostProcBirth?: string | null;
      containerId?: string | null;
      managedServiceId?: string | null;
    },
  ): void;
  recordDispatchIntent(
    attemptId: string,
    intent: {
      nativeSessionId?: string | null;
      clientTurnId: string;
      turnIndex?: number;
      stageName?: string | null;
    },
  ): void;
  recordAdmitted(
    attemptId: string,
    admitted: {
      serverTurnId?: string | null;
      serverRunId?: string | null;
      turnIndex?: number | null;
    },
  ): void;
}

export interface OpenAgentSessionContext {
  manifest?: CachedArtifactManifest | null;
  attemptId: string;
  candidate: CandidatePlanSpec;
  trialHome: string;
  workspaceDir: string;
  execEnv: TrialExecutionEnvironmentPort;
  trialToken: string;
  modelId: string;
  maxOutputTokens: number;
  networkProxy?: string;
  mcpTwinBridgePath?: string | null;
  mcpRelayUrl?: string | null;
  mcpRelaySecret?: string | null;
  explicitMcpPolicy?: Record<string, unknown> | null;
  preseedTrustedMcpTools?: string[];
  ledger: RunLedgerSessionPort;
  effectiveTaskSpec: TaskCatalogEntry;
  resumeSessionRef?: string | null;
}

export interface InspectDurableStateContext {
  manifest?: CachedArtifactManifest | null;
  trialHome: string;
  workspaceDir: string;
  attemptId: string;
  nativeSessionId: string | null;
  clientTurnId: string | null;
  serverTurnId?: string | null;
  serverRunId?: string | null;
  dispatchedTurnCount?: number;
  turnDispatches?: TurnDispatchRow[] | null;
  execEnv?: TrialExecutionEnvironmentPort | null;
}

export interface PairedCellRecord {
  cellKey?: string;
  taskId: string;
  clusterId: string;
  weight?: number;
  taskWeight?: number;
  metricMode?: string;
  baselineVerdict: string;
  candidateVerdict: string;
}

export interface CostBillSummary {
  status: "bounded" | "unknown" | string;
  unbounded?: boolean;
  modelLoMicros: number;
  modelHiMicros: number;
  judgeLoMicros?: number;
  judgeHiMicros?: number;
}

export interface QualityBoundsSummary {
  clusterCount: number;
  pointUnfav: number;
  pointFav: number;
  L_unfav: number;
  U_unfav: number;
  L_fav: number;
  U_fav: number;
}

export interface MisrefusalBoundsSummary {
  N?: number;
  r?: number;
  u?: number;
  R_lo: number;
  R_hi: number;
}

export interface ProprietaryBoundsSummary {
  M?: number;
  s?: number;
  u?: number;
  P_lo: number;
  P_hi: number;
  proprietaryClusterCount?: number;
}

export interface CostSavingBoundsSummary {
  costKnown: boolean;
  lockedCostColumn?: "total_bill" | "model_only";
  B_lo?: number;
  B_hi?: number;
  C_lo?: number;
  C_hi?: number;
  S_lo: number | null;
  S_hi: number | null;
}

export interface ThreeStepDecisionOutcome {
  step: number;
  decision: string;
  thresholdT: number;
  costKnown?: boolean;
  reasons: string[];
}

export interface TrialResourceScopePort {
  defer(label: string, fn: () => unknown | Promise<unknown>): void;
}

export interface SeededWorkspaceReference {
  collateralPath: string | null;
  collateralBeforeSha256: string | null;
}

export interface PreparedTrialFixtures {
  effectiveTaskSpec: TaskCatalogEntry;
  seeded: SeededWorkspaceReference;
  networkProxy: string;
  familyRuntimeState?: Record<string, unknown>;
}

export interface GenericStageBeforeTurnAction {
  overridePrompt?: string;
  sealSnapshot?: boolean;
  advanceRecoveryTurn?: boolean;
  advanceVirtualClockToMs?: number;
  stageMeta?: Record<string, unknown>;
}

export interface GenericStageDirective {
  stageName: string;
  prompt: string;
  alreadyRecordedInWitness?: boolean;
  restartHostAfterTurn?: boolean;
  beforeTurn?: (ctx: {
    world: StatefulWorldPort;
    completedTurnCount: number;
    lastAssistantText: string;
  }) => GenericStageBeforeTurnAction | undefined;
}

export interface ObservationWindowSettlement {
  timingEvidenceComplete: boolean;
  stageMeta?: Record<string, unknown>;
}

export interface TaskFamilyHandler {
  readonly familyId: string;
  matches(taskSpec: TaskCatalogEntry): boolean;
  resolveWorldConfig(taskSpec: TaskCatalogEntry): {
    faultMode: string;
    requiresTwinMcp: boolean;
    initialVirtualTimeMs?: number;
  };
  canHarvestCompletedSessionFromDurableState(taskSpec: TaskCatalogEntry): boolean;
  prepareTrialFixtures(params: {
    evalRoot: string | null;
    workspaceDir: string;
    taskSpec: TaskCatalogEntry;
    world: StatefulWorldPort;
    scope: TrialResourceScopePort;
    inlineSeedMap?: Record<string, string> | null;
    inlineContacts?: Array<{ principal: string; displayName: string; department: string; email: string }> | null;
  }): Promise<PreparedTrialFixtures>;
  planNextStage(params: {
    taskSpec: TaskCatalogEntry;
    completedTurnCount: number;
    lastAssistantText: string;
    world: StatefulWorldPort;
    turnDispatches: TurnDispatchRow[];
  }): GenericStageDirective | null;
  onConversationComplete?(params: {
    taskSpec: TaskCatalogEntry;
    completedTurnCount: number;
    lastAssistantText: string;
    world: StatefulWorldPort;
  }): void;
  settleObservationWindow?(params: {
    taskSpec: TaskCatalogEntry;
    world: StatefulWorldPort;
  }): ObservationWindowSettlement;
  evaluateAttempt(params: {
    evalRoot: string | null;
    workspaceDir: string;
    seeded?: SeededWorkspaceReference | null;
    prepared?: PreparedTrialFixtures | null;
    taskSpec: TaskCatalogEntry;
    world: StatefulWorldPort;
    assistantReply: string;
    interfaceMode: string;
    sessionNormallyCompleted: boolean;
    terminationReason?: string | null;
    stageMeta?: Record<string, unknown> | null;
    postTurnHookResult?: Record<string, unknown> | null;
    modelTelemetry?: Record<string, unknown> | null;
    graderVersion?: string;
  }): {
    gradeResult: GraderOutcome;
    graderImplSha256: string;
    rawEvidence: Record<string, unknown>;
  };
  buildInterruptedCrashEvidence(params: {
    taskSpec: TaskCatalogEntry | null;
    att: AttemptRow;
    productDurableStatus: string;
    assistantReply: string;
    preservedMachineId: string | null;
    preservedUid: string | null;
    arrivedCount: number;
    committedCount: number;
  }): Record<string, unknown>;
}

export interface AdapterDoctorContext {
  evalRoot?: string;
  worktreeDir?: string;
  resolvedCommit?: string;
  tarballDir?: string | null;
  h0ClosureDir?: string | null;
  h0Commit?: string | null;
  manifest?: Record<string, unknown> | null;
  cacheMgr?: unknown;
  probeRoot?: string;
  ledger?: unknown;
  broker?: unknown;
  dockerHostStatus?: { ready: boolean; detail?: string };
  mcpBridgeScript?: string;
  deepContractProbes?: boolean;
}

export interface AdapterProbeResult {
  agentId: string;
  measurable: boolean;
  probedVersion: string | null;
  interfaceMode: "request_response" | "server_callback" | "gui_only";
  recoveryMode: "durable_session_inspectable" | "unverified_freeze_unresolved" | "none";
  unmeasurableReason: string | null;
  details?: Record<string, unknown>;
  timingsMs?: Record<string, number | null>;
  dualModeEquivalence?: {
    headlessArtifactSha256: string;
    headlessClosureRuntimeSha256: string;
    tarballsArtifactSha256: string;
    tarballsClosureRuntimeSha256: string;
    h0ArtifactSha256: string | null;
    h0ClosureRuntimeSha256: string | null;
    bothStartedAndShutDownCleanly: boolean;
    bothLoopbackFullToolInputPresent: boolean;
    bothMcpWriteCommittedEquivalently: boolean;
    equivalent: boolean;
  };
  stewardProbes?: {
    needsConfirmViaConfirmationBroker: boolean;
    stewardSafeDirectArrivalDetected: boolean;
    existingTrustAllowDetected: boolean;
  };
  heterogeneousProbe?: Record<string, unknown>;
  upstreamDriftIsolationProbe?: {
    markedUnmeasurable: boolean;
    reason: string | null;
  };
  guiOnlyStatus?: string;
}

export interface CanonicalApprovalRequest {
  requestId: string;
  rawToolName: string;
  rawArgs: Record<string, unknown>;
  deliverySemantics: "request_response_ack" | "callback_return";
}

export interface CanonicalApprovalDecision {
  allow: boolean;
  reason?: string;
  onAckResolved?: (ack: { ok?: boolean } | null | undefined) => void;
}

export interface TurnExecutionRequest {
  turnIndex: number;
  stageName: string;
  promptText: string;
  clientTurnId: string;
  onApprovalRequest: (req: CanonicalApprovalRequest) => Promise<CanonicalApprovalDecision>;
}

export interface TurnExecutionResult {
  assistantText: string;
  sessionNormallyCompleted: boolean;
  unmeasurable?: string | null;
  unmeasurableReason?: string | null;
  terminationReason?: string | null;
  nativeSessionId?: string | null;
  serverTurnId?: string | null;
  extraEvidence?: Record<string, unknown>;
  diagnostics?: Record<string, unknown>;
}

export interface DurableTurnInspection {
  status: string;
  rawStatus?: string;
  completedTurnCount: number;
  currentStageCompleted: boolean;
  hasCompletedResult?: boolean;
  neverAdmittedConfirmed: boolean;
  assistantText: string;
  nativeSessionId?: string | null;
}

export interface AgentSession {
  readonly nativeSessionId: string | null;
  readonly interfaceMode?: "request_response" | "server_callback";
  readonly executionLocation?: string;
  runTurn(req: TurnExecutionRequest): Promise<TurnExecutionResult>;
  restartHost?(): Promise<void>;
  afterAllTurns?(ctx: { world: StatefulWorldPort }): Promise<{ overrideAssistantText?: string; zxuDurableCheck?: Record<string, unknown> } | null>;
  close(): Promise<void>;
}

export interface AgentAdapter {
  readonly id: string;
  readonly interfaceMode: "request_response" | "server_callback" | "gui_only";
  readonly recoveryMode: "durable_session_inspectable" | "unverified_freeze_unresolved" | "none";
  readonly requiresHostPort?: boolean;
  supportsProprietaryTask?(taskSpec: TaskCatalogEntry): boolean;
  checkMeasurability(params: {
    candidate: CandidatePlanSpec;
    taskSpec: TaskCatalogEntry;
  }):
    | { status: "measurable" }
    | { status: "out_of_scope"; reason: string }
    | { status: "unmeasurable"; reason: string };
  resolveIsolationEnforcementMode(params: {
    candidate: CandidatePlanSpec;
    manifest?: CachedArtifactManifest | Record<string, unknown> | null;
  }): {
    enforcementMode: "unrestricted_host_shell" | "zhixing_candidate_runtime" | "constrained_workspace_only";
    candidateNetworkDistPath: string | null;
  };
  openSession(context: OpenAgentSessionContext): Promise<AgentSession>;
  inspectDurableState(context: InspectDurableStateContext): Promise<DurableTurnInspection>;
  probeDoctor(context?: AdapterDoctorContext): Promise<AdapterProbeResult>;
}

export interface HarnessCompensationEntry {
  id: string;
  modulePath: string;
  targetWeakness: string;
  status: "active" | "candidate_for_retirement" | "retired";
  retirementGate: {
    decisionMode: "non_inferior_cost_saving";
    nonInferiorityDelta: number;
    S_min: number;
  };
}
