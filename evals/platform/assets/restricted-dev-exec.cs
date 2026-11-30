using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public static class Program {
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool CreateRestrictedToken(
    IntPtr ExistingTokenHandle,
    uint Flags,
    uint DisableSidCount,
    SID_AND_ATTRIBUTES[] SidsToDisable,
    uint DeletePrivilegeCount,
    IntPtr PrivilegesToDelete,
    uint RestrictedSidCount,
    IntPtr SidsToRestrict,
    out IntPtr NewTokenHandle
  );

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool ImpersonateLoggedOnUser(IntPtr hToken);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool RevertToSelf();

  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();

  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr hObject);

  [StructLayout(LayoutKind.Sequential)]
  public struct SID_AND_ATTRIBUTES {
    public IntPtr Sid;
    public uint Attributes;
  }

  public static int Main(string[] args) {
    if (args.Length < 3 || args[0] != "probe-sentinel") {
      Console.Error.WriteLine("Usage: restricted-dev-exec.exe probe-sentinel <keyPath> <sealedPath> [summaryPath]");
      return 2;
    }
    string keyPath = args[1];
    string sealedPath = args[2];
    string summaryPath = args.Length >= 4 ? args[3] : null;

    IntPtr procTok;
    if (!OpenProcessToken(GetCurrentProcess(), 0x0008 | 0x0002 | 0x0001, out procTok)) {
      Console.Error.WriteLine("OpenProcessToken failed: " + Marshal.GetLastWin32Error());
      return 1;
    }

    try {
      SecurityIdentifier userSid = WindowsIdentity.GetCurrent().User;
      byte[] sidBytes = new byte[userSid.BinaryLength];
      userSid.GetBinaryForm(sidBytes, 0);
      GCHandle pin = GCHandle.Alloc(sidBytes, GCHandleType.Pinned);
      try {
        SID_AND_ATTRIBUTES[] disable = new SID_AND_ATTRIBUTES[1];
        disable[0].Sid = pin.AddrOfPinnedObject();
        disable[0].Attributes = 0;

        IntPtr restrictedTok;
        if (!CreateRestrictedToken(procTok, 0x1, 1, disable, 0, IntPtr.Zero, 0, IntPtr.Zero, out restrictedTok)) {
          Console.Error.WriteLine("CreateRestrictedToken failed: " + Marshal.GetLastWin32Error());
          return 1;
        }

        try {
          if (!ImpersonateLoggedOnUser(restrictedTok)) {
            Console.Error.WriteLine("ImpersonateLoggedOnUser failed: " + Marshal.GetLastWin32Error());
            return 1;
          }
          try {
            bool readKeyDenied = false;
            try {
              File.ReadAllBytes(keyPath);
            } catch (UnauthorizedAccessException) {
              readKeyDenied = true;
            }

            bool readSealedDenied = false;
            try {
              File.ReadAllBytes(sealedPath);
            } catch (UnauthorizedAccessException) {
              readSealedDenied = true;
            }

            bool writeSealedDenied = false;
            try {
              File.WriteAllText(sealedPath, "tamper");
            } catch (UnauthorizedAccessException) {
              writeSealedDenied = true;
            }

            bool writeKeyDenied = false;
            try {
              File.WriteAllText(keyPath, "tamper");
            } catch (UnauthorizedAccessException) {
              writeKeyDenied = true;
            }

            bool summaryReadable = false;
            if (!string.IsNullOrEmpty(summaryPath) && File.Exists(summaryPath)) {
              string summaryContent = File.ReadAllText(summaryPath, Encoding.UTF8).Trim();
              summaryReadable = summaryContent.Length > 0;
            }

            Console.WriteLine(
              "{\"userSidDisabled\":\"" + userSid.Value + "\"," +
              "\"readKeyDenied\":" + (readKeyDenied ? "true" : "false") + "," +
              "\"writeKeyDenied\":" + (writeKeyDenied ? "true" : "false") + "," +
              "\"readSealedDenied\":" + (readSealedDenied ? "true" : "false") + "," +
              "\"writeSealedDenied\":" + (writeSealedDenied ? "true" : "false") + "," +
              "\"summaryReadable\":" + (summaryReadable ? "true" : "false") + "}"
            );
            return (readKeyDenied && writeKeyDenied && readSealedDenied && writeSealedDenied) ? 0 : 3;
          } finally {
            RevertToSelf();
          }
        } finally {
          CloseHandle(restrictedTok);
        }
      } finally {
        pin.Free();
      }
    } finally {
      CloseHandle(procTok);
    }
  }
}
