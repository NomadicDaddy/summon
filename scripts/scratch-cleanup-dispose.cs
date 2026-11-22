using System;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;

public sealed partial class ScratchExpiry
{
    public bool RemoveEmptyCleanupDirectory(string manifestDirectory, Guid runId, string seat)
    {
        if (!cleanupCanRemove) throw new InvalidOperationException("Cleanup target is not held for removal.");
        cleanupCanRemove = false;
        using var manifest = BeginCleanupManifest(manifestDirectory, runId, seat);
        if (cleanupInventory.Count != 1)
        {
            manifest.Finish(false, "not-empty");
            return false;
        }

        manifest.Intent("");
        string result = DisposeHeldCleanupRoot();
        manifest.Outcome(result);
        bool removed = result == "removed";
        manifest.Finish(removed, removed ? null : result);
        return removed;
    }

    private string DisposeHeldCleanupRoot()
    {
        try
        {
            Stop("cleanup-dispose", "");
            CheckCleanupChain(cleanupTarget);
            if (Names(root).Any()) return "not-empty";
            var current = Read(root);
            CheckCleanupEntry(root, ref current);
            if (!current.Directory || current.Reparse || !SameCleanupEntry(cleanupInventory[""], current))
                return "changed";

            byte dispose = 1;
            if (!SetFileInformationByHandle(root, 4, ref dispose, 1))
            {
                int error = Marshal.GetLastWin32Error();
                return error == 145 ? "not-empty" : "disposition-failed-" + error;
            }

            root.Dispose();
            string name = cleanupTarget.Substring(cleanupTarget.LastIndexOf('\\') + 1);
            int status = OpenChild(chain[chain.Count - 2], name, ReadAttributes | Synchronize,
                ShareAll, OpenOptions, out var check);
            check?.Dispose();
            if (status == unchecked((int)0xC0000056)) return "delete-pending";
            if (Missing(status)) return "removed";
            return status >= 0 ? "name-still-present" : "verification-failed-" + status;
        }
        catch (Exception failure) when (failure is IOException || failure is Win32Exception)
        {
            return failure.Message;
        }
    }
}
