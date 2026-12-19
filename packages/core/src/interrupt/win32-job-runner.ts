import { watchDeadline } from "./deadline.js";
import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import * as fsSync from "node:fs";
import fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Embedded Win32 native Job Object + NTFS mandatory-lock CAS helper compiled once per host
 * into a content-addressed `.exe` via the OS-bundled .NET Framework `csc.exe` (zero npm deps):
 *
 * Modes:
 *   1. Default foreground managed command (`--cwd --proof --grace-ms --command-b64`):
 *      - Creates Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (no breakaway);
 *      - Spawns child via `CreateProcessW(CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW)`;
 *      - Calls `AssignProcessToJobObject` BEFORE `ResumeThread`; if Job Object setup or assignment
 *        fails, NEVER calls `ResumeThread` (terminates suspended child immediately -> `effectNotStarted: true`);
 *      - Requests parent GO while suspended. KILL or EOF terminates the job at any stage;
 *      - Verifies root exit AND `QueryInformationJobObject(ActiveProcesses == 0)` within grace.
 *   2. Detached background Job Object (`--detached-bg --state-dir --cwd --grace-ms --exe-b64 --args-b64`):
 *      - Creates a Job Object owned only by the detached watcher (independent of parent stdio), spawns suspended,
 *        binds BEFORE `ResumeThread` (failing closed if bind fails), writes `ready.json`, polls `kill.signal`
 *        and `ActiveProcesses`, calls `TerminateJobObject` on kill, and writes real `ActiveProcesses == 0` proof.
 *   3. NTFS kernel-mandatory CAS file write (`--cas-write --target --expected-sha256 --staged --result`):
 *      - Opens existing target via `CreateFileW(GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ, OPEN_EXISTING)`
 *        (zero write/delete sharing so unmanaged external writers are kernel-blocked with SHARING_VIOLATION!);
 *      - Computes SHA-256 while holding the kernel lock -> if mismatch closes with 0 bytes written;
 *      - Writes the checked inode, or atomically replaces the checked entry within an NTFS transaction.
 */
const WIN32_JOB_RUNNER_CS = String.raw`
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

internal static class ZhixingWin32JobRunner {
  private const uint CREATE_SUSPENDED = 0x00000004;
  private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
  private const uint CREATE_NO_WINDOW = 0x08000000;
  private const uint STARTF_USESTDHANDLES = 0x00000100;
  private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  private const uint JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x00000400;
  private const int JobObjectBasicAccountingInformation = 1;
  private const int JobObjectExtendedLimitInformation = 9;
  private const int STD_OUTPUT_HANDLE = -11;
  private const int STD_ERROR_HANDLE = -12;
  private const uint GENERIC_READ = 0x80000000;
  private const uint GENERIC_WRITE = 0x40000000;
  private const uint FILE_SHARE_READ = 0x00000001;
  private const uint FILE_SHARE_WRITE = 0x00000002;
  private const uint OPEN_EXISTING = 3;
  private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
  private const uint INFINITE = 0xFFFFFFFF;
  private const uint WAIT_OBJECT_0 = 0;
  private const uint FILE_BEGIN = 0;

  [StructLayout(LayoutKind.Sequential)]
  private struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    [MarshalAs(UnmanagedType.Bool)]
    public bool bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public uint dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public uint dwProcessId;
    public uint dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
    public long TotalUserTime;
    public long TotalKernelTime;
    public long ThisPeriodTotalUserTime;
    public long ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount;
    public uint TotalProcesses;
    public uint ActiveProcesses;
    public uint TotalTerminatedProcesses;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetInformationJobObject(
    IntPtr hJob,
    int infoClass,
    IntPtr lpJobObjectInfo,
    uint cbJobObjectInfoLength
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool QueryInformationJobObject(
    IntPtr hJob,
    int infoClass,
    IntPtr lpJobObjectInfo,
    uint cbJobObjectInfoLength,
    out uint lpReturnLength
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool CreateProcessW(
    string lpApplicationName,
    StringBuilder lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFO lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr GetStdHandle(int nStdHandle);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateFileW(
    string lpFileName,
    uint dwDesiredAccess,
    uint dwShareMode,
    ref SECURITY_ATTRIBUTES lpSecurityAttributes,
    uint dwCreationDisposition,
    uint dwFlagsAndAttributes,
    IntPtr hTemplateFile
  );

  [DllImport("ktmw32.dll", SetLastError = true)]
  private static extern IntPtr CreateTransaction(IntPtr security, IntPtr id, uint opts, uint isolation, uint flags, uint timeout, IntPtr description);
  [DllImport("ktmw32.dll", SetLastError = true)]
  private static extern bool CommitTransaction(IntPtr transaction);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateFileTransactedW(string name, uint access, uint share, IntPtr security, uint disposition,
    uint flags, IntPtr template, IntPtr transaction, IntPtr context, IntPtr miniVersion);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool MoveFileTransactedW(string from, string to, IntPtr callback, IntPtr data, uint flags, IntPtr transaction);

  [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateFileWDirect(
    string lpFileName,
    uint dwDesiredAccess,
    uint dwShareMode,
    IntPtr lpSecurityAttributes,
    uint dwCreationDisposition,
    uint dwFlagsAndAttributes,
    IntPtr hTemplateFile
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool ReadFile(
    IntPtr hFile,
    byte[] lpBuffer,
    uint nNumberOfBytesToRead,
    out uint lpNumberOfBytesRead,
    IntPtr lpOverlapped
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool WriteFile(
    IntPtr hFile,
    byte[] lpBuffer,
    uint nNumberOfBytesToWrite,
    out uint lpNumberOfBytesWritten,
    IntPtr lpOverlapped
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetFilePointerEx(
    IntPtr hFile,
    long liDistanceToMove,
    out long lpNewFilePointer,
    uint dwMoveMethod
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool SetEndOfFile(IntPtr hFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool FlushFileBuffers(IntPtr hFile);

  private static string EscapeJson(string s) {
    return (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "").Replace("\n", " ");
  }

  private static void AtomicWriteText(string destPath, string content) {
    if (string.IsNullOrEmpty(destPath)) return;
    string tmp = destPath + ".tmp-" + Guid.NewGuid().ToString("N");
    File.WriteAllText(tmp, content, new UTF8Encoding(false));
    if (File.Exists(destPath)) {
      try { File.Delete(destPath); } catch {}
    }
    File.Move(tmp, destPath);
  }

  private static uint QueryActiveProcesses(IntPtr hJob, out bool ok) {
    int size = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
    IntPtr ptr = Marshal.AllocHGlobal(size);
    try {
      uint retLen;
      ok = QueryInformationJobObject(hJob, JobObjectBasicAccountingInformation, ptr, (uint)size, out retLen);
      if (!ok) return 1;
      var info = (JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)Marshal.PtrToStructure(ptr, typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
      return info.ActiveProcesses;
    } finally {
      Marshal.FreeHGlobal(ptr);
    }
  }

  private static void WriteProof(
    string proofPath,
    bool jobObjectBound,
    bool suspendedSpawn,
    bool effectNotStarted,
    uint rootPid,
    int exitCode,
    bool rootExited,
    bool descendantsExited,
    uint activeProcessesRemaining,
    bool killRequested,
    string errorMessage
  ) {
    if (string.IsNullOrEmpty(proofPath)) return;
    string json = "{"
      + "\"jobObjectBound\":" + (jobObjectBound ? "true" : "false") + ","
      + "\"suspendedSpawn\":" + (suspendedSpawn ? "true" : "false") + ","
      + "\"effectNotStarted\":" + (effectNotStarted ? "true" : "false") + ","
      + "\"rootPid\":" + rootPid + ","
      + "\"exitCode\":" + exitCode + ","
      + "\"rootExited\":" + (rootExited ? "true" : "false") + ","
      + "\"descendantsExited\":" + (descendantsExited ? "true" : "false") + ","
      + "\"activeProcessesRemaining\":" + activeProcessesRemaining + ","
      + "\"killRequested\":" + (killRequested ? "true" : "false") + ","
      + "\"error\":\"" + EscapeJson(errorMessage) + "\""
      + "}";
    AtomicWriteText(proofPath, json);
  }

  private static string BytesToHex(byte[] bytes) {
    var sb = new StringBuilder(bytes.Length * 2);
    for (int i = 0; i < bytes.Length; i++) {
      sb.Append(bytes[i].ToString("x2"));
    }
    return sb.ToString();
  }

  // Only the runner writes to stdout before the suspended command is resumed.
  private static bool ParentAllows(char phase, bool stdio = false) {
    try {
      Stream output = Console.OpenStandardOutput();
      output.WriteByte((byte)phase);
      output.Flush();
      // Do not let a text reader prefetch the first bytes of a binary protocol.
      return stdio ? Console.OpenStandardInput().ReadByte() == 'G' : Console.In.ReadLine() == "GO";
    } catch {
      return false;
    }
  }

  private static int RunCasWrite(string[] args) {
    string targetPath = "";
    string expectedSha256 = "";
    string stagedPath = "";
    string resultPath = "";
    for (int i = 0; i < args.Length; i++) {
      if (args[i] == "--target" && i + 1 < args.Length) targetPath = args[++i];
      else if (args[i] == "--expected-sha256" && i + 1 < args.Length) expectedSha256 = args[++i].ToLowerInvariant();
      else if (args[i] == "--staged" && i + 1 < args.Length) stagedPath = args[++i];
      else if (args[i] == "--result" && i + 1 < args.Length) resultPath = args[++i];
    }

    byte[] newBytes = File.ReadAllBytes(stagedPath);
    string newSha256;
    using (var sha = SHA256.Create()) {
      newSha256 = BytesToHex(sha.ComputeHash(newBytes));
    }

    // Directory-entry replacement cannot use the in-place hard-link writer.
    // NTFS retains write/delete exclusion after CloseHandle up to commit.
    IntPtr tx = IntPtr.Zero;
    if (Array.IndexOf(args, "--replace-entry") >= 0) {
      tx = CreateTransaction(IntPtr.Zero, IntPtr.Zero, 0, 0, 0, 0, IntPtr.Zero);
      if (tx == IntPtr.Zero || tx == new IntPtr(-1)) {
        AtomicWriteText(resultPath, "{\"ok\":false,\"reason\":\"open_error\",\"mutated\":false}");
        return 2;
      }
    }
    try { return CommitFile(targetPath, expectedSha256, stagedPath, resultPath, newBytes, newSha256, tx); }
    finally { if (tx != IntPtr.Zero) CloseHandle(tx); }
  }

  private static int CommitFile(string targetPath, string expectedSha256, string stagedPath, string resultPath,
    byte[] newBytes, string newSha256, IntPtr tx) {
    int[] shareRetryDelaysMs = new int[] { 5, 10, 20, 40, 80 };
    IntPtr hFile = IntPtr.Zero;
    int openErr = 0;
    for (int attempt = 0; attempt <= shareRetryDelaysMs.Length; attempt++) {
      if (!ParentAllows('O')) {
        AtomicWriteText(resultPath, "{\"ok\":false,\"reason\":\"aborted_before_open\",\"mutated\":false}");
        return 2;
      }
      hFile = tx == IntPtr.Zero
        ? CreateFileWDirect(targetPath, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ, IntPtr.Zero,
            OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero)
        : CreateFileTransactedW(targetPath, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ, IntPtr.Zero,
            OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero, tx, IntPtr.Zero, IntPtr.Zero);
      if (hFile != IntPtr.Zero && hFile != new IntPtr(-1)) {
        break;
      }
      openErr = Marshal.GetLastWin32Error();
      if ((openErr == 32 || openErr == 33) && attempt < shareRetryDelaysMs.Length) {
        Thread.Sleep(shareRetryDelaysMs[attempt]);
        continue;
      }
      break;
    }
    if (hFile == IntPtr.Zero || hFile == new IntPtr(-1)) {
      string reason = (openErr == 2 || openErr == 3) ? "absent" : (openErr == 32 || openErr == 33 ? "sharing_violation" : "open_error");
      AtomicWriteText(resultPath, "{\"ok\":false,\"reason\":\"" + reason + "\",\"mutated\":false,\"win32Error\":" + openErr + "}");
      return 2;
    }

    try {
      string actualSha256;
      using (var sha = SHA256.Create()) {
        byte[] buf = new byte[65536];
        uint read = 0;
        while (true) {
          if (!ReadFile(hFile, buf, (uint)buf.Length, out read, IntPtr.Zero)) {
            AtomicWriteText(resultPath, "{\"ok\":false,\"reason\":\"io_error\",\"mutated\":false}");
            return 4;
          }
          if (read == 0) break;
          sha.TransformBlock(buf, 0, (int)read, null, 0);
        }
        sha.TransformFinalBlock(new byte[0], 0, 0);
        actualSha256 = BytesToHex(sha.Hash);
      }

      if (!string.Equals(actualSha256, expectedSha256, StringComparison.OrdinalIgnoreCase)) {
        AtomicWriteText(
          resultPath,
          "{\"ok\":false,\"reason\":\"cas_mismatch\",\"mutated\":false,\"actualVersion\":\"sha256:" + actualSha256 + "\"}"
        );
        return 3;
      }

      long newPos;
      if (!SetFilePointerEx(hFile, 0, out newPos, FILE_BEGIN)) {
        int err = Marshal.GetLastWin32Error();
        AtomicWriteText(resultPath, "{\"ok\":false,\"reason\":\"seek_error\",\"mutated\":false,\"win32Error\":" + err + "}");
        return 4;
      }

      if (!ParentAllows('W')) {
        AtomicWriteText(resultPath, "{\"ok\":false,\"reason\":\"aborted_before_write\",\"mutated\":false}");
        return 2;
      }
      if (tx != IntPtr.Zero) {
        CloseHandle(hFile);
        hFile = IntPtr.Zero;
        if (!MoveFileTransactedW(stagedPath, targetPath, IntPtr.Zero, IntPtr.Zero, 1, tx) || !CommitTransaction(tx)) {
          AtomicWriteText(resultPath, "{\"ok\":false,\"reason\":\"write_error\",\"mutated\":true}");
          return 5;
        }
      } else {
        int offset = 0;
        while (offset < newBytes.Length) {
          int chunkLen = Math.Min(65536, newBytes.Length - offset);
          byte[] slice = new byte[chunkLen];
          Buffer.BlockCopy(newBytes, offset, slice, 0, chunkLen);
          uint written;
          if (!WriteFile(hFile, slice, (uint)chunkLen, out written, IntPtr.Zero) || written != (uint)chunkLen) {
            int err = Marshal.GetLastWin32Error();
            AtomicWriteText(resultPath, "{\"ok\":false,\"reason\":\"write_error\",\"mutated\":true,\"win32Error\":" + err + "}");
            return 5;
          }
          offset += chunkLen;
        }

        if (!SetEndOfFile(hFile)) {
          int err = Marshal.GetLastWin32Error();
          AtomicWriteText(resultPath, "{\"ok\":false,\"reason\":\"truncate_error\",\"mutated\":true,\"win32Error\":" + err + "}");
          return 6;
        }

        if (!FlushFileBuffers(hFile)) {
          int err = Marshal.GetLastWin32Error();
          AtomicWriteText(resultPath, "{\"ok\":false,\"reason\":\"flush_error\",\"mutated\":true,\"win32Error\":" + err + "}");
          return 7;
        }
      }
      AtomicWriteText(
        resultPath,
        "{\"ok\":true,\"beforeVersion\":\"sha256:" + actualSha256 + "\",\"afterVersion\":\"sha256:" + newSha256 + "\"}"
      );
      return 0;
    } finally {
      if (hFile != IntPtr.Zero) CloseHandle(hFile);
    }
  }

  private static int RunDetachedBg(string[] args) {
    string stateDir = "";
    string cwd = Environment.CurrentDirectory;
    string cmdLineB64 = "";
    int graceMs = 1500;
    for (int i = 0; i < args.Length; i++) {
      if (args[i] == "--state-dir" && i + 1 < args.Length) stateDir = args[++i];
      else if (args[i] == "--cwd" && i + 1 < args.Length) cwd = args[++i];
      else if (args[i] == "--cmdline-b64" && i + 1 < args.Length) cmdLineB64 = args[++i];
      else if (args[i] == "--grace-ms" && i + 1 < args.Length) {
        int parsed;
        if (int.TryParse(args[++i], out parsed) && parsed >= 0) graceMs = parsed;
      }
    }

    Directory.CreateDirectory(stateDir);
    string readyPath = Path.Combine(stateDir, "ready.json");
    string killPath = Path.Combine(stateDir, "kill.signal");
    string proofPath = Path.Combine(stateDir, "proof.json");
    string fullCmdLine = Encoding.UTF8.GetString(Convert.FromBase64String(cmdLineB64));

    IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);
    bool jobConfigured = false;
    if (hJob != IntPtr.Zero) {
      var limitInfo = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      limitInfo.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
      int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
      IntPtr ptr = Marshal.AllocHGlobal(size);
      try {
        Marshal.StructureToPtr(limitInfo, ptr, false);
        jobConfigured = SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ptr, (uint)size);
      } finally {
        Marshal.FreeHGlobal(ptr);
      }
    }

    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));

    PROCESS_INFORMATION pi;
    bool created = CreateProcessW(
      null,
      new StringBuilder(fullCmdLine),
      IntPtr.Zero,
      IntPtr.Zero,
      false,
      CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
      IntPtr.Zero,
      cwd,
      ref si,
      out pi
    );
    if (!created) {
      int errCode = Marshal.GetLastWin32Error();
      if (hJob != IntPtr.Zero) CloseHandle(hJob);
      AtomicWriteText(readyPath, "{\"ok\":false,\"rootPid\":0,\"error\":\"CreateProcessW failed: " + errCode + "\"}");
      WriteProof(proofPath, false, true, true, 0, 1, true, true, 0, false, "CreateProcessW failed: " + errCode);
      return 1;
    }

    bool jobBound = jobConfigured && hJob != IntPtr.Zero && AssignProcessToJobObject(hJob, pi.hProcess);
    if (!jobBound) {
      int errCode = Marshal.GetLastWin32Error();
      TerminateProcess(pi.hProcess, 1);
      WaitForSingleObject(pi.hProcess, 1000);
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
      if (hJob != IntPtr.Zero) CloseHandle(hJob);
      AtomicWriteText(readyPath, "{\"ok\":false,\"rootPid\":" + pi.dwProcessId + ",\"error\":\"AssignProcessToJobObject failed: " + errCode + "\"}");
      WriteProof(proofPath, false, true, true, pi.dwProcessId, 1, true, true, 0, false, "AssignProcessToJobObject failed: " + errCode);
      return 1;
    }

    if (File.Exists(killPath) || ResumeThread(pi.hThread) == uint.MaxValue) {
      TerminateJobObject(hJob, 137);
      WaitForSingleObject(pi.hProcess, 1000);
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
      CloseHandle(hJob);
      AtomicWriteText(readyPath, "{\"ok\":false,\"error\":\"Background startup stopped\"}");
      return 1;
    }
    CloseHandle(pi.hThread);
    AtomicWriteText(readyPath, "{\"ok\":true,\"rootPid\":" + pi.dwProcessId + ",\"jobBound\":true}");

    bool killRequested = false;
    uint activeProcs = 1;
    while (true) {
      if (!killRequested && File.Exists(killPath)) {
        killRequested = true;
        TerminateJobObject(hJob, 137);
        break;
      }
      bool qOk;
      activeProcs = QueryActiveProcesses(hJob, out qOk);
      if (qOk && activeProcs == 0) {
        break;
      }
      Thread.Sleep(20);
    }

    int waited = 0;
    bool descendantsExited = false;
    while (true) {
      bool qOk;
      activeProcs = QueryActiveProcesses(hJob, out qOk);
      if (qOk && activeProcs == 0) {
        descendantsExited = true;
        break;
      }
      if (waited >= graceMs) {
        descendantsExited = false;
        break;
      }
      Thread.Sleep(15);
      waited += 15;
    }

    // The job's active count can reach zero before its root handle is signalled.
    // Spend only the unused part of the same shutdown grace waiting for the root.
    bool rootExited = WaitForSingleObject(pi.hProcess, (uint)Math.Max(0, graceMs - waited)) == WAIT_OBJECT_0;
    uint rawExit;
    if (!GetExitCodeProcess(pi.hProcess, out rawExit)) rawExit = 1;

    WriteProof(
      proofPath,
      true,
      true,
      false,
      pi.dwProcessId,
      unchecked((int)rawExit),
      rootExited,
      descendantsExited,
      activeProcs,
      killRequested,
      ""
    );

    CloseHandle(pi.hProcess);
    CloseHandle(hJob);
    return 0;
  }

  public static int Main(string[] args) {
    for (int i = 0; i < args.Length; i++) {
      if (args[i] == "--cas-write") return RunCasWrite(args);
      if (args[i] == "--detached-bg") return RunDetachedBg(args);
    }

    string cwd = Environment.CurrentDirectory;
    string proofPath = "";
    string commandB64 = "";
    int graceMs = 1500;
    bool simulateBindFailure = false;
    bool stdio = false;

    for (int i = 0; i < args.Length; i++) {
      if (args[i] == "--cwd" && i + 1 < args.Length) {
        cwd = args[++i];
      } else if (args[i] == "--proof" && i + 1 < args.Length) {
        proofPath = args[++i];
      } else if (args[i] == "--command-b64" && i + 1 < args.Length) {
        commandB64 = args[++i];
      } else if (args[i] == "--grace-ms" && i + 1 < args.Length) {
        int parsed;
        if (int.TryParse(args[++i], out parsed) && parsed >= 0) graceMs = parsed;
      } else if (args[i] == "--simulate-bind-failure") {
        simulateBindFailure = true;
      } else if (args[i] == "--stdio") {
        stdio = true;
      }
    }

    string command = Encoding.UTF8.GetString(Convert.FromBase64String(commandB64));
    string comspec = Environment.GetEnvironmentVariable("COMSPEC");
    if (string.IsNullOrEmpty(comspec)) comspec = "cmd.exe";
    string fullCmdLine = stdio ? command : "\"" + comspec + "\" /d /s /c \"" + command + "\"";

    IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);
    bool jobConfigured = false;
    if (hJob != IntPtr.Zero) {
      var limitInfo = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      limitInfo.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
      int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
      IntPtr ptr = Marshal.AllocHGlobal(size);
      try {
        Marshal.StructureToPtr(limitInfo, ptr, false);
        jobConfigured = SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ptr, (uint)size);
      } finally {
        Marshal.FreeHGlobal(ptr);
      }
    }

    var sa = new SECURITY_ATTRIBUTES {
      nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)),
      lpSecurityDescriptor = IntPtr.Zero,
      bInheritHandle = true
    };
    // Only the command inherits this read end. EOF from the parent closes it
    // gracefully; the same Job still owns descendants after the root exits.
    var input = stdio ? new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable) : null;
    IntPtr hNul = stdio ? IntPtr.Zero : CreateFileW("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
    IntPtr hOut = GetStdHandle(STD_OUTPUT_HANDLE);
    IntPtr hErr = GetStdHandle(STD_ERROR_HANDLE);

    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = stdio ? input.ClientSafePipeHandle.DangerousGetHandle() : hNul;
    si.hStdOutput = hOut;
    si.hStdError = hErr;

    PROCESS_INFORMATION pi;
    bool created = CreateProcessW(
      null,
      new StringBuilder(fullCmdLine),
      IntPtr.Zero,
      IntPtr.Zero,
      true,
      CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
      IntPtr.Zero,
      cwd,
      ref si,
      out pi
    );

    if (stdio) input.DisposeLocalCopyOfClientHandle();
    if (hNul != IntPtr.Zero && hNul != new IntPtr(-1)) {
      CloseHandle(hNul);
    }

    if (!created) {
      int errCode = Marshal.GetLastWin32Error();
      if (hJob != IntPtr.Zero) CloseHandle(hJob);
      WriteProof(proofPath, false, true, true, 0, 1, true, true, 0, false, "CreateProcessW failed: " + errCode);
      return 1;
    }

    bool jobBound = false;
    string bindError = "";
    if (!simulateBindFailure && jobConfigured && hJob != IntPtr.Zero) {
      jobBound = AssignProcessToJobObject(hJob, pi.hProcess);
      if (!jobBound) {
        bindError = "AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error();
      }
    } else {
      bindError = simulateBindFailure ? "Simulated JobObject bind failure" : "JobObject creation/configuration failed";
    }

    // Fail-closed: NEVER resume the suspended process if Job Object binding failed!
    if (!jobBound) {
      TerminateProcess(pi.hProcess, 1);
      WaitForSingleObject(pi.hProcess, 1000);
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
      if (hJob != IntPtr.Zero) CloseHandle(hJob);
      WriteProof(proofPath, false, true, true, pi.dwProcessId, 1, true, true, 0, false, bindError);
      return 1;
    }

    bool started = ParentAllows('R', stdio) && ResumeThread(pi.hThread) != uint.MaxValue;
    CloseHandle(pi.hThread);
    if (!started) TerminateJobObject(hJob, 137);

    int killFlag = started ? 0 : 1;
    int doneFlag = 0;
    var controlThread = new Thread(() => {
      try {
        if (stdio) {
          try { Console.OpenStandardInput().CopyTo(input, 8192); }
          finally { input.Dispose(); }
          if (WaitForSingleObject(pi.hProcess, (uint)graceMs) == WAIT_OBJECT_0) return;
        } else {
          string line;
          while ((line = Console.In.ReadLine()) != null) {
            if (line.Trim().Equals("KILL", StringComparison.OrdinalIgnoreCase)) break;
          }
        }
      } catch {
        // Parent closed stdin or crashed -> terminate job immediately.
      }
      if (Interlocked.CompareExchange(ref doneFlag, 0, 0) == 0) {
        Interlocked.Exchange(ref killFlag, 1);
        TerminateJobObject(hJob, 137);
      }
    });
    controlThread.IsBackground = true;
    if (started) controlThread.Start();

    bool rootExited = WaitForSingleObject(pi.hProcess, INFINITE) == WAIT_OBJECT_0;
    Interlocked.Exchange(ref doneFlag, 1);

    bool killRequested = Interlocked.CompareExchange(ref killFlag, 0, 0) == 1;
    uint rawExit = 1;
    if (!GetExitCodeProcess(pi.hProcess, out rawExit)) rawExit = 1;

    // Wait within bounded grace for ALL managed descendants in Job Object to finish exiting.
    uint activeProcs = 0;
    bool descendantsExited = false;
    if (killRequested) {
      TerminateJobObject(hJob, 137);
    }
    int waited = 0;
    while (true) {
      bool qOk;
      activeProcs = QueryActiveProcesses(hJob, out qOk);
      if (qOk && activeProcs == 0) {
        descendantsExited = true;
        break;
      }
      if (waited >= graceMs) {
        descendantsExited = false;
        break;
      }
      Thread.Sleep(10);
      waited += 10;
    }

    // Foreground Job carries JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, so CloseHandle(hJob) below would
    // terminate remaining descendants anyway. Terminate & verify BEFORE WriteProof so natural-exit
    // commands never persist a stale descendantsExited=false proof right before Job teardown!
    if (!descendantsExited) {
      TerminateJobObject(hJob, 137);
      int postKillWaited = 0;
      const int postKillGraceMs = 500;
      while (true) {
        bool qOk2;
        activeProcs = QueryActiveProcesses(hJob, out qOk2);
        if (qOk2 && activeProcs == 0) {
          descendantsExited = true;
          break;
        }
        if (postKillWaited >= postKillGraceMs) {
          descendantsExited = false;
          break;
        }
        Thread.Sleep(10);
        postKillWaited += 10;
      }
    }

    WriteProof(
      proofPath,
      true,
      true,
      !started,
      pi.dwProcessId,
      unchecked((int)rawExit),
      rootExited,
      descendantsExited,
      activeProcs,
      killRequested,
      ""
    );

    CloseHandle(pi.hProcess);
    CloseHandle(hJob);
    return unchecked((int)rawExit);
  }
}
`;

export interface Win32JobRunnerProof {
  readonly jobObjectBound: boolean;
  readonly suspendedSpawn: boolean;
  readonly effectNotStarted?: boolean;
  readonly rootPid: number;
  readonly exitCode: number;
  readonly rootExited: boolean;
  readonly descendantsExited: boolean;
  readonly activeProcessesRemaining: number;
  readonly killRequested: boolean;
  readonly error?: string;
}

export type Win32KernelCasWriteResult =
  | {
      readonly ok: true;
      readonly beforeVersion: string;
      readonly afterVersion: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "cas_mismatch"
        | "absent"
        | "sharing_violation"
        | "open_error"
        | "aborted_before_open"
        | "aborted_before_write"
        | "seek_error"
        | "write_error"
        | "truncate_error"
        | "flush_error"
        | "result_unreadable"
        | "io_error";
      readonly mutated?: boolean;
      readonly helperAlive?: boolean;
      readonly actualVersion?: string;
      readonly win32Error?: number;
    };

const RUNNER_SOURCE_HASH = crypto
  .createHash("sha256")
  .update(WIN32_JOB_RUNNER_CS, "utf8")
  .digest("hex")
  .slice(0, 16);

let compiledExePromise: Promise<string> | undefined;

function getWindowsCscCandidates(): string[] {
  const winDir = process.env.WINDIR ?? process.env.SystemRoot ?? "C:\\Windows";
  return [
    path.join(winDir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(winDir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
}

async function findWindowsCscExe(): Promise<string> {
  const candidates = getWindowsCscCandidates();
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // try next
    }
  }
  throw new Error(
    `Windows .NET Framework csc.exe not found in ${candidates.join(" or ")}; cannot build Win32 Job Object runner.`,
  );
}

function findWindowsCscExeSync(): string {
  const candidates = getWindowsCscCandidates();
  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Windows .NET Framework csc.exe not found in ${candidates.join(" or ")}; cannot build Win32 Job Object runner.`,
  );
}

/**
 * Compiles (once per host/version) and caches the native Win32 suspended-spawn Job Object + CAS helper `.exe`.
 */
export async function ensureWin32JobRunnerExe(): Promise<string> {
  if (compiledExePromise) {
    return compiledExePromise;
  }
  compiledExePromise = (async () => {
    const cacheDir = path.join(os.tmpdir(), "zhixing-win32-job-runner");
    await fs.mkdir(cacheDir, { recursive: true });
    const finalExePath = path.join(cacheDir, `job-runner-${RUNNER_SOURCE_HASH}.exe`);
    try {
      await fs.access(finalExePath);
      return finalExePath;
    } catch {
      // Compile into process-unique temp files and atomically rename into place.
    }

    const cscExe = await findWindowsCscExe();
    const uid = `${process.pid}-${crypto.randomUUID()}`;
    const srcPath = path.join(cacheDir, `job-runner-${uid}.cs`);
    const tmpExePath = path.join(cacheDir, `job-runner-${uid}.exe`);

    await fs.writeFile(srcPath, WIN32_JOB_RUNNER_CS, "utf8");
    try {
      await execFileAsync(
        cscExe,
        ["/nologo", "/optimize+", "/target:exe", `/out:${tmpExePath}`, srcPath],
        { windowsHide: true, timeout: 30_000 },
      );
      try {
        await fs.rename(tmpExePath, finalExePath);
      } catch {
        await fs.access(finalExePath);
        await fs.unlink(tmpExePath).catch(() => undefined);
      }
      return finalExePath;
    } catch (err) {
      await fs.unlink(tmpExePath).catch(() => undefined);
      compiledExePromise = undefined;
      throw err;
    } finally {
      await fs.unlink(srcPath).catch(() => undefined);
    }
  })();

  return compiledExePromise;
}

/** A caller can stop waiting without cancelling another caller's shared compilation. */
export async function prepareWin32Runner(signal?: AbortSignal, timeoutMs?: number): Promise<string | undefined> {
  if (signal?.aborted) return undefined;
  let clearDeadline: (() => void) | undefined;
  let stop!: () => void;
  const cancelled = new Promise<undefined>(resolve => {
    stop = () => resolve(undefined);
    signal?.addEventListener("abort", stop, { once: true });
    if (timeoutMs !== undefined) clearDeadline = watchDeadline(Date.now() + timeoutMs, stop);
  });
  try {
    return await Promise.race([ensureWin32JobRunnerExe(), cancelled]);
  } finally {
    signal?.removeEventListener("abort", stop);
    clearDeadline?.();
  }
}

/** Synchronous variant used by `spawnDetachedBackgroundProcess` on Windows. */
export function ensureWin32JobRunnerExeSync(): string {
  const cacheDir = path.join(os.tmpdir(), "zhixing-win32-job-runner");
  fsSync.mkdirSync(cacheDir, { recursive: true });
  const finalExePath = path.join(cacheDir, `job-runner-${RUNNER_SOURCE_HASH}.exe`);
  if (fsSync.existsSync(finalExePath)) {
    return finalExePath;
  }
  const cscExe = findWindowsCscExeSync();
  const uid = `${process.pid}-${crypto.randomUUID()}`;
  const srcPath = path.join(cacheDir, `job-runner-${uid}.cs`);
  const tmpExePath = path.join(cacheDir, `job-runner-${uid}.exe`);
  fsSync.writeFileSync(srcPath, WIN32_JOB_RUNNER_CS, "utf8");
  try {
    execFileSync(
      cscExe,
      ["/nologo", "/optimize+", "/target:exe", `/out:${tmpExePath}`, srcPath],
      { windowsHide: true, timeout: 30_000 },
    );
    try {
      fsSync.renameSync(tmpExePath, finalExePath);
    } catch {
      if (!fsSync.existsSync(finalExePath)) {
        throw new Error(`Failed to finalize Win32 runner exe at "${finalExePath}".`);
      }
      try {
        fsSync.unlinkSync(tmpExePath);
      } catch {
        // ignore
      }
    }
    return finalExePath;
  } finally {
    try {
      fsSync.unlinkSync(srcPath);
    } catch {
      // ignore
    }
  }
}

function isWin32HelperPidAlive(pid: number | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Executes a kernel-locked NTFS CAS overwrite on an existing file (`FILE_SHARE_READ` ONLY,
 * blocking all unmanaged external writers while verifying SHA-256 and writing + flushing).
 * Uses parent acknowledgement for each open and final write so the caller can persist the native helper PID
 * BEFORE the helper opens `targetPath`, and NEVER downgrades a post-go unreadable result file into
 * a clean pre-effect error (`mutated: true`, `reason: "result_unreadable"`).
 */
export async function runWin32KernelCasWrite(input: {
  readonly targetPath: string;
  readonly expectedSha256Hex: string;
  readonly stagedContentPath: string;
  readonly replaceEntry?: boolean;
  readonly signal?: AbortSignal;
  readonly beforeCommit?: () => Promise<void>;
  readonly onHelperReadyBeforeOpen?: (helperPid: number) => Promise<void> | void;
  readonly readResultTextForTest?: (resultPath: string) => Promise<string>;
}): Promise<Win32KernelCasWriteResult> {
  const cancelled = { ok: false, reason: "aborted_before_open", mutated: false } as const;
  const runnerExe = await prepareWin32Runner(input.signal);
  if (!runnerExe || input.signal?.aborted) return cancelled;
  const resultPath = path.join(
    os.tmpdir(),
    `zhixing-cas-res-${process.pid}-${crypto.randomUUID()}.json`,
  );
  let goSent = false;
  let helperPid: number | undefined;
  try {
    const child = spawn(
      runnerExe,
      [
        "--cas-write",
        ...(input.replaceEntry ? ["--replace-entry"] : []),
        "--target",
        input.targetPath,
        "--expected-sha256",
        input.expectedSha256Hex,
        "--staged",
        input.stagedContentPath,
        "--result",
        resultPath,
      ],
      {
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      },
    );

    child.stdin.on("error", () => { /* final evidence comes from the result file */ });
    const exitPromise = new Promise<void>(resolve => {
      child.once("error", () => resolve());
      child.once("close", () => resolve());
    });
    helperPid = child.pid;
    if (!helperPid) return { ok: false, reason: "open_error", mutated: false };

    try {
      await input.onHelperReadyBeforeOpen?.(helperPid);
      input.signal?.throwIfAborted();
    } catch {
      child.stdin.end();
    }
    // O asks to open (also on sharing retries). W asks to mutate after
    // the native hash check, while the mandatory lock is still held.
    child.stdout.on("data", async (chunk: Buffer) => {
      if (child.stdin.writableEnded) return;
      try {
        const phase = chunk.toString("ascii");
        if (phase !== "O" && phase !== "W") throw new Error("Invalid CAS handshake.");
        await input.beforeCommit?.();
        input.signal?.throwIfAborted();
        if (!child.stdin.writable || child.stdin.writableEnded) return;
        if (phase === "W") {
          goSent = true;
          child.stdin.end("GO\n");
        } else {
          child.stdin.write("GO\n");
        }
      } catch {
        child.stdin.end();
      }
    });

    const timedOut = await new Promise<boolean>((resolve) => {
      let finished = false;
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        child.stdin.destroy();
        try {
          child.kill();
        } catch {
          // ignore
        }
        resolve(true);
      }, 15_000);
      timer.unref?.();
      void exitPromise.then(() => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve(false);
      });
    });

    if (timedOut) {
      await Promise.race([
        exitPromise,
        new Promise<void>(resolve => setTimeout(resolve, 250).unref()),
      ]);
      child.unref();
      child.stdout.destroy();
    }

    try {
      const raw = input.readResultTextForTest
        ? await input.readResultTextForTest(resultPath)
        : await fs.readFile(resultPath, "utf8");
      const parsed = JSON.parse(raw) as Win32KernelCasWriteResult;
      if (parsed?.ok === true && goSent && parsed.beforeVersion === `sha256:${input.expectedSha256Hex}` &&
          /^sha256:[0-9a-f]{64}$/u.test(parsed.afterVersion)) return parsed;
      if (parsed?.ok === false && (!goSent || parsed.mutated === true)) return parsed;
    } catch {
      // Without the final GO no write is possible. After it, retain uncertain evidence.
    }
    return { ok: false, reason: "result_unreadable", mutated: goSent, helperAlive: isWin32HelperPidAlive(helperPid) };
  } catch {
    if (goSent) {
      return {
        ok: false,
        reason: "result_unreadable",
        mutated: true,
        helperAlive: isWin32HelperPidAlive(helperPid),
      };
    }
    return {
      ok: false,
      reason: "open_error",
      mutated: false,
      helperAlive: isWin32HelperPidAlive(helperPid),
    };
  } finally {
    await fs.unlink(resultPath).catch(() => undefined);
  }
}
