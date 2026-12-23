import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ChiefHost } from "../host/port";
import type { createCore } from "./core";
import type { createSweep } from "./sweep";
import type { createSettingsRuntime } from "./settings";
import type { createChiefs } from "./chiefs";
import type { createDelegation } from "./delegation";
import type { createNextAction } from "./nextAction";
import type { createCheckout } from "./checkout";
import type { createCleanup } from "./cleanup";
import type { createCompletion } from "./completion";
import type { createAlerts } from "./alerts";
import type { createForgeWiring } from "./forgeWiring";
import type { createArtifacts } from "./artifacts";
import type { createDecisions } from "./decisions";
import type { createLifecycle } from "./lifecycle";
import type { createRoster } from "./roster";
import type { createEscalations } from "./escalations";
import type { createInspect } from "./inspect";
import type { createResearchWiring } from "./researchWiring";
import type { createToolRegistry } from "../tools/register";
import type { createObserve } from "../observe/events";
import type { createCompletionSnapshot } from "../observe/completionSnapshot";

/** Mutable state the plugin closure kept in `let`s and Maps. One object per plugin invocation: read and write it as ctx.state.x, never through a copy. */
export interface State {
  pendingReady: boolean; // set once the state the sweep reads is initialised
  // The cleanupApproved setting, cached so chief_complete never reads settings: false until the first read, which fails closed.
  cleanupActive: boolean;
  rulesCache: Map<string, string>;
  alertDeliveries: Map<string, Promise<boolean>>;
  sweeping: Promise<void> | null;
  /** A sweep requested while a flight ran: `independent` when a caller without a signal asked, else the last abandonable tick's signal. */
  sweepAgain: { independent: boolean; signal?: AbortSignal } | null;
  sectionEnsuring: Promise<string> | null;
  chiefStarts: Map<string, Promise<{ threadId: string; created: boolean }>>;
  // ponytail: one delegation at a time, so a second call on the same branch sees the first
  // one's row in the holder check below; per-branch queues if parallel spawns get slow.
  delegating: Promise<unknown>;
  dataDirs: Map<string, string | null>;
  forgeRuns: Promise<unknown>;
  /** Per decisions.md owner: the tail of its write chain, so two writes to one file never interleave. */
  decisionWrites: Map<string, Promise<unknown>>;
}

export const createState = (): State => ({
  pendingReady: false,
  cleanupActive: false,
  rulesCache: new Map(),
  alertDeliveries: new Map(),
  sweeping: null,
  sweepAgain: null,
  sectionEnsuring: null,
  chiefStarts: new Map(),
  delegating: Promise.resolve(),
  dataDirs: new Map(),
  forgeRuns: Promise.resolve(),
  decisionWrites: new Map(),
});

/** Everything the factories share. Each factory returns its functions into this one object; a function from a later factory is read at call time, so a factory that needs one at construction passes a thunk.
 * An interface with lazily resolved members: an intersection of the factory return types would be circular. */
export interface Ctx {
  bb: BbPluginApi;
  host: ChiefHost;
  state: State;
  activeChiefForProject: ReturnType<typeof createCore>["activeChiefForProject"];
  anyCooldown: ReturnType<typeof createCore>["anyCooldown"];
  chiefCountForProject: ReturnType<typeof createCore>["chiefCountForProject"];
  closedTodosForProject: ReturnType<typeof createCore>["closedTodosForProject"];
  cooldownFor: ReturnType<typeof createCore>["cooldownFor"];
  db: ReturnType<typeof createCore>["db"];
  insertTodo: ReturnType<typeof createCore>["insertTodo"];
  chainOwner: ReturnType<typeof createCore>["chainOwner"];
  chainStarted: ReturnType<typeof createCore>["chainStarted"];
  planBase: ReturnType<typeof createCore>["planBase"];
  planBaseOf: ReturnType<typeof createCore>["planBaseOf"];
  stackSources: ReturnType<typeof createCore>["stackSources"];
  coexists: ReturnType<typeof createCore>["coexists"];
  isDesignWave: ReturnType<typeof createCore>["isDesignWave"];
  latestSideWriter: ReturnType<typeof createCore>["latestSideWriter"];
  latestWorker: ReturnType<typeof createCore>["latestWorker"];
  latestChiefForProject: ReturnType<typeof createCore>["latestChiefForProject"];
  ledger: ReturnType<typeof createCore>["ledger"];
  onSpecChain: ReturnType<typeof createCore>["onSpecChain"];
  pendingAlerts: ReturnType<typeof createCore>["pendingAlerts"];
  planWavesFor: ReturnType<typeof createCore>["planWavesFor"];
  planReview: ReturnType<typeof createCore>["planReview"];
  plans: ReturnType<typeof createCore>["plans"];
  progress: ReturnType<typeof createCore>["progress"];
  reviewTargetsFor: ReturnType<typeof createCore>["reviewTargetsFor"];
  reviewerFails: ReturnType<typeof createCore>["reviewerFails"];
  roleModelPoolRows: ReturnType<typeof createCore>["roleModelPoolRows"];
  roleModelRow: ReturnType<typeof createCore>["roleModelRow"];
  schedule: ReturnType<typeof createCore>["schedule"];
  settings: ReturnType<typeof createCore>["settings"];
  sideLane: ReturnType<typeof createCore>["sideLane"];
  specWave: ReturnType<typeof createCore>["specWave"];
  specWriters: ReturnType<typeof createCore>["specWriters"];
  store: ReturnType<typeof createCore>["store"];
  taskWriters: ReturnType<typeof createCore>["taskWriters"];
  todoById: ReturnType<typeof createCore>["todoById"];
  todosForProject: ReturnType<typeof createCore>["todosForProject"];
  updateTodo: ReturnType<typeof createCore>["updateTodo"];
  upsertCooldown: ReturnType<typeof createCore>["upsertCooldown"];
  writerPending: ReturnType<typeof createCore>["writerPending"];
  observe: ReturnType<typeof createObserve>["observe"];
  snapshotCompletion: ReturnType<typeof createCompletionSnapshot>["snapshotCompletion"];
  sweep: ReturnType<typeof createSweep>["sweep"];
  toManaged: ReturnType<typeof createSweep>["toManaged"];
  catalogReader: ReturnType<typeof createSettingsRuntime>["catalogReader"];
  chiefForProject: ReturnType<typeof createSettingsRuntime>["chiefForProject"];
  chiefPermissionMode: ReturnType<typeof createSettingsRuntime>["chiefPermissionMode"];
  cooldownError: ReturnType<typeof createSettingsRuntime>["cooldownError"];
  defaultHostId: ReturnType<typeof createSettingsRuntime>["defaultHostId"];
  discover: ReturnType<typeof createSettingsRuntime>["discover"];
  ensureSection: ReturnType<typeof createSettingsRuntime>["ensureSection"];
  environmentHostId: ReturnType<typeof createSettingsRuntime>["environmentHostId"];
  execution: ReturnType<typeof createSettingsRuntime>["execution"];
  hasAlternatePoolModel: ReturnType<typeof createSettingsRuntime>["hasAlternatePoolModel"];
  hostFallback: ReturnType<typeof createSettingsRuntime>["hostFallback"];
  lifecycleOwner: ReturnType<typeof createSettingsRuntime>["lifecycleOwner"];
  metaValue: ReturnType<typeof createSettingsRuntime>["metaValue"];
  owningChief: ReturnType<typeof createSettingsRuntime>["owningChief"];
  permissionModeFor: ReturnType<typeof createSettingsRuntime>["permissionModeFor"];
  pickPoolModels: ReturnType<typeof createSettingsRuntime>["pickPoolModels"];
  refundPoolModels: ReturnType<typeof createSettingsRuntime>["refundPoolModels"];
  projectHost: ReturnType<typeof createSettingsRuntime>["projectHost"];
  projectHostId: ReturnType<typeof createSettingsRuntime>["projectHostId"];
  projectName: ReturnType<typeof createSettingsRuntime>["projectName"];
  projectPath: ReturnType<typeof createSettingsRuntime>["projectPath"];
  readRoleModel: ReturnType<typeof createSettingsRuntime>["readRoleModel"];
  readRoleModelPool: ReturnType<typeof createSettingsRuntime>["readRoleModelPool"];
  readRules: ReturnType<typeof createSettingsRuntime>["readRules"];
  spawnExecution: ReturnType<typeof createSettingsRuntime>["spawnExecution"];
  storedSectionId: ReturnType<typeof createSettingsRuntime>["storedSectionId"];
  usableSelection: ReturnType<typeof createSettingsRuntime>["usableSelection"];
  writeRoleModel: ReturnType<typeof createSettingsRuntime>["writeRoleModel"];
  writeRoleModelPool: ReturnType<typeof createSettingsRuntime>["writeRoleModelPool"];
  assertNoOpenEscalation: ReturnType<typeof createEscalations>["assertNoOpenEscalation"];
  escalationAlertBanner: ReturnType<typeof createEscalations>["escalationAlertBanner"];
  escalationHoldLine: ReturnType<typeof createEscalations>["escalationHoldLine"];
  escalationPendingLine: ReturnType<typeof createEscalations>["escalationPendingLine"];
  openEscalation: ReturnType<typeof createEscalations>["openEscalation"];
  openEscalationsForChief: ReturnType<typeof createEscalations>["openEscalationsForChief"];
  openEscalationsForGate: ReturnType<typeof createEscalations>["openEscalationsForGate"];
  openEscalationsForProject: ReturnType<typeof createEscalations>["openEscalationsForProject"];
  openEscalationsForThread: ReturnType<typeof createEscalations>["openEscalationsForThread"];
  openEscalationsForThreads: ReturnType<typeof createEscalations>["openEscalationsForThreads"];
  reviewThreadIds: ReturnType<typeof createEscalations>["reviewThreadIds"];
  requireOpenEscalation: ReturnType<typeof createEscalations>["requireOpenEscalation"];
  resolveEscalation: ReturnType<typeof createEscalations>["resolveEscalation"];
  resolvePlannerWaitingEscalations: ReturnType<typeof createEscalations>["resolvePlannerWaitingEscalations"];
  createChief: ReturnType<typeof createChiefs>["createChief"];
  ensureChief: ReturnType<typeof createChiefs>["ensureChief"];
  replaceChief: ReturnType<typeof createChiefs>["replaceChief"];
  handOver: ReturnType<typeof createChiefs>["handOver"];
  adoptPendingHandovers: ReturnType<typeof createChiefs>["adoptPendingHandovers"];
  handoffSection: ReturnType<typeof createChiefs>["handoffSection"];
  managedSpawn: ReturnType<typeof createChiefs>["managedSpawn"];
  unpinPendingTab: ReturnType<typeof createChiefs>["unpinPendingTab"];
  appendPlanLog: ReturnType<typeof createDelegation>["appendPlanLog"];
  continueThread: ReturnType<typeof createDelegation>["continueThread"];
  delegate: ReturnType<typeof createDelegation>["delegate"];
  planLog: ReturnType<typeof createDelegation>["planLog"];
  stallCapNote: ReturnType<typeof createDelegation>["stallCapNote"];
  startConsult: ReturnType<typeof createDelegation>["startConsult"];
  startPlan: ReturnType<typeof createDelegation>["startPlan"];
  boundFacts: ReturnType<typeof createDelegation>["boundFacts"];
  launchModes: ReturnType<typeof createDelegation>["launchModes"];
  plannerFacts: ReturnType<typeof createDelegation>["plannerFacts"];
  snapshot: ReturnType<typeof createDelegation>["snapshot"];
  epicSnapshot: ReturnType<typeof createDelegation>["epicSnapshot"];
  busyRejection: ReturnType<typeof createNextAction>["busyRejection"];
  nextAction: ReturnType<typeof createNextAction>["nextAction"];
  gateLine: ReturnType<typeof createNextAction>["gateLine"];
  gateOf: ReturnType<typeof createNextAction>["gateOf"];
  planReviewRefusal: ReturnType<typeof createNextAction>["planReviewRefusal"];
  startBranchReview: ReturnType<typeof createNextAction>["startBranchReview"];
  startReview: ReturnType<typeof createNextAction>["startReview"];
  waitIdleAfterReport: ReturnType<typeof createNextAction>["waitIdleAfterReport"];
  waveWaitLine: ReturnType<typeof createNextAction>["waveWaitLine"];
  workerReadyNextStep: ReturnType<typeof createNextAction>["workerReadyNextStep"];
  checkoutHostSkip: ReturnType<typeof createCheckout>["checkoutHostSkip"];
  freshenChiefCheckout: ReturnType<typeof createCheckout>["freshenChiefCheckout"];
  reportStamp: ReturnType<typeof createCheckout>["reportStamp"];
  researchBase: ReturnType<typeof createCheckout>["researchBase"];
  syncChiefCheckout: ReturnType<typeof createCheckout>["syncChiefCheckout"];
  syncTaskBranch: ReturnType<typeof createCheckout>["syncTaskBranch"];
  CLEANUP_READ_MS: ReturnType<typeof createCleanup>["CLEANUP_READ_MS"];
  observeCleanup: ReturnType<typeof createCleanup>["observeCleanup"];
  cleanupLine: ReturnType<typeof createCompletion>["cleanupLine"];
  markComplete: ReturnType<typeof createCompletion>["markComplete"];
  readyPullRequest: ReturnType<typeof createCompletion>["readyPullRequest"];
  recordOwnerApproval: ReturnType<typeof createCompletion>["recordOwnerApproval"];
  stopThread: ReturnType<typeof createCompletion>["stopThread"];
  alertChief: ReturnType<typeof createAlerts>["alertChief"];
  alertCoordinator: ReturnType<typeof createAlerts>["alertCoordinator"];
  alertSelf: ReturnType<typeof createAlerts>["alertSelf"];
  baselineDone: ReturnType<typeof createAlerts>["baselineDone"];
  needYouAt: ReturnType<typeof createAlerts>["needYouAt"];
  insertAlert: ReturnType<typeof createAlerts>["insertAlert"];
  deliverAlert: ReturnType<typeof createAlerts>["deliverAlert"];
  enqueueAlert: ReturnType<typeof createAlerts>["enqueueAlert"];
  recordFailure: ReturnType<typeof createAlerts>["recordFailure"];
  retryAlerts: ReturnType<typeof createAlerts>["retryAlerts"];
  writeAlert: ReturnType<typeof createAlerts>["writeAlert"];
  enqueueBlockedComment: ReturnType<typeof createForgeWiring>["enqueueBlockedComment"];
  enqueueCompletionComment: ReturnType<typeof createForgeWiring>["enqueueCompletionComment"];
  enqueueVerdictComments: ReturnType<typeof createForgeWiring>["enqueueVerdictComments"];
  forgeComments: ReturnType<typeof createForgeWiring>["forgeComments"];
  forgeText: ReturnType<typeof createForgeWiring>["forgeText"];
  readArtifact: ReturnType<typeof createArtifacts>["readArtifact"];
  readArtifactIfPresent: ReturnType<typeof createArtifacts>["readArtifactIfPresent"];
  persistBrief: ReturnType<typeof createArtifacts>["persistBrief"];
  resumeBriefs: ReturnType<typeof createArtifacts>["resumeBriefs"];
  writeArtifact: ReturnType<typeof createArtifacts>["writeArtifact"];
  writePlan: ReturnType<typeof createArtifacts>["writePlan"];
  writeStorageFile: ReturnType<typeof createArtifacts>["writeStorageFile"];
  readStorageFile: ReturnType<typeof createArtifacts>["readStorageFile"];
  readStorageFileIfPresent: ReturnType<typeof createArtifacts>["readStorageFileIfPresent"];
  retryWhileProvisioning: ReturnType<typeof createArtifacts>["retryWhileProvisioning"];
  publishHeavy: ReturnType<typeof createArtifacts>["publishHeavy"];
  publishGuard: ReturnType<typeof createArtifacts>["publishGuard"];
  markGuarded: ReturnType<typeof createArtifacts>["markGuarded"];
  guardReadOnly: ReturnType<typeof createArtifacts>["guardReadOnly"];
  writeDecisions: ReturnType<typeof createDecisions>["writeDecisions"];
  recordDecision: ReturnType<typeof createDecisions>["recordDecision"];
  copyDecisions: ReturnType<typeof createDecisions>["copyDecisions"];
  intake: ReturnType<typeof createLifecycle>["intake"];
  lifecycle: ReturnType<typeof createLifecycle>["lifecycle"];
  managedRow: ReturnType<typeof createLifecycle>["managedRow"];
  reconcile: ReturnType<typeof createLifecycle>["reconcile"];
  reconcileThread: ReturnType<typeof createLifecycle>["reconcileThread"];
  turnMissingReport: ReturnType<typeof createLifecycle>["turnMissingReport"];
  belongsToChief: ReturnType<typeof createRoster>["belongsToChief"];
  chiefStats: ReturnType<typeof createRoster>["chiefStats"];
  controlledTarget: ReturnType<typeof createRoster>["controlledTarget"];
  controlsThread: ReturnType<typeof createRoster>["controlsThread"];
  isActiveChief: ReturnType<typeof createRoster>["isActiveChief"];
  isCoordinator: ReturnType<typeof createRoster>["isCoordinator"];
  isLinkedChild: ReturnType<typeof createRoster>["isLinkedChild"];
  liveCoordinatorId: ReturnType<typeof createRoster>["liveCoordinatorId"];
  compatibleSuccessor: ReturnType<typeof createRoster>["compatibleSuccessor"];
  pendingBlock: ReturnType<typeof createRoster>["pendingBlock"];
  pendingLines: ReturnType<typeof createRoster>["pendingLines"];
  replacesCall: ReturnType<typeof createRoster>["replacesCall"];
  requireChiefCaller: ReturnType<typeof createRoster>["requireChiefCaller"];
  rerouteSteps: ReturnType<typeof createRoster>["rerouteSteps"];
  resolveTarget: ReturnType<typeof createRoster>["resolveTarget"];
  rosterFor: ReturnType<typeof createRoster>["rosterFor"];
  rosterForChief: ReturnType<typeof createRoster>["rosterForChief"];
  rosterRowLines: ReturnType<typeof createRoster>["rosterRowLines"];
  statsText: ReturnType<typeof createRoster>["statsText"];
  taskReviews: ReturnType<typeof createRoster>["taskReviews"];
  todoLine: ReturnType<typeof createRoster>["todoLine"];
  todoLines: ReturnType<typeof createRoster>["todoLines"];
  inspect: ReturnType<typeof createInspect>["inspect"];
  lastOutput: ReturnType<typeof createInspect>["lastOutput"];
  lastProviderError: ReturnType<typeof createInspect>["lastProviderError"];
  noteCooldown: ReturnType<typeof createInspect>["noteCooldown"];
  recordedCommands: ReturnType<typeof createInspect>["recordedCommands"];
  research: ReturnType<typeof createResearchWiring>["research"];
  chiefCaller: ReturnType<typeof createToolRegistry>["chiefCaller"];
  registerChiefTool: ReturnType<typeof createToolRegistry>["registerChiefTool"];
  touchCallerChief: ReturnType<typeof createToolRegistry>["touchCallerChief"];
}
