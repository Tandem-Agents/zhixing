/** 取消信号、流式看门狗和受管进程。 */
export {
  abortWithReason,
  createInterruptController,
  forkController,
  getAbortReason,
} from "./controller.js";

export { waitForRead, wrapStreamWithAbortRace } from "./stream-race.js";

export { wrapStreamWithWatchdog } from "./watchdog.js";

export { windowsProcessPlan } from "./windows-process-plan.js";
export { gracefulKill } from "./graceful-kill.js";
export {
  UnverifiedProcessTerminationError,
  Win32JobBindFailedError,
  execManagedCommand,
  spawnManagedStdio,
  isPidAlive,
  spawnDetachedBackgroundProcess,
  spawnDetachedBackgroundProcessAsync,
} from "./managed-process.js";
export {
  ensureWin32JobRunnerExe,
  runWin32KernelCasWrite,
} from "./win32-job-runner.js";
export { PROCESS_LOG_SOURCE } from "./logging.js";
export type { GracefulKillOptions } from "./graceful-kill.js";
export type {
  DetachedBackgroundProcessHandle,
  ExecManagedCommandOptions,
  ManagedCommandResult,
  ProcessStopReason,
  ProcessTreeExitProof,
} from "./managed-process.js";
export type { Win32JobRunnerProof, Win32KernelCasWriteResult } from "./win32-job-runner.js";


export {
  DEFAULT_WATCHDOG_POLICY,
  createWatchdogPolicy,
} from "./types.js";

export type {
  AbortReason,
  ExternalSignalReason,
  IdleTimeoutReason,
  ParentAbortReason,
  UserCancelReason,
  WatchdogPolicy,
} from "./types.js";
