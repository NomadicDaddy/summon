using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public sealed partial class ScratchExpiry
{
    private sealed class CleanupEntry
    {
        public string Path, Name;
        public SafeFileHandle Handle, Parent;
        public CleanupEntry ParentEntry;
        public Snapshot Expected;
    }

    public bool RemoveCleanupInventory(string manifestDirectory, Guid runId, string seat)
    {
        if (!cleanupCanRemove) throw new InvalidOperationException("Cleanup target is not held for removal.");
        cleanupCanRemove = false;
        using var manifest = BeginCleanupManifest(manifestDirectory, runId, seat);
        var entries = new List<CleanupEntry>();
        try
        {
            try
            {
                ValidateCleanupInventory();
                string targetName = cleanupTarget.Substring(cleanupTarget.LastIndexOf('\\') + 1);
                HoldCleanupEntries(root, chain[chain.Count - 2], targetName, "", null, entries);
                if (entries.Count != cleanupInventory.Count)
                    throw new IOException("The cleanup inventory changed before removal.");
                CheckCleanupChain(cleanupTarget);
            }
            catch (Exception failure) when (failure is IOException || failure is Win32Exception)
            {
                manifest.Finish(false, failure.Message);
                return false;
            }

            // The inventory is pinned before the first mutation. Process children before their
            // parent. If a new child appears, the empty check and Windows both refuse removal.
            for (int index = entries.Count - 1; index >= 0; index--)
            {
                var entry = entries[index];
                manifest.Intent(entry.Path);
                string result = RemoveCleanupEntry(entry);
                manifest.Outcome(result);
                if (result != "removed")
                {
                    manifest.Finish(false, result);
                    return false;
                }
            }

            manifest.Finish(true, null);
            return true;
        }
        finally
        {
            foreach (var entry in entries)
                if (entry.Handle != root) entry.Handle.Dispose();
        }
    }

    private void HoldCleanupEntries(SafeFileHandle handle, SafeFileHandle parent, string name,
        string relative, CleanupEntry parentEntry, List<CleanupEntry> entries)
    {
        var item = new CleanupEntry
        {
            Handle = handle, Parent = parent, Name = name, Path = relative, ParentEntry = parentEntry
        };
        entries.Add(item);
        var snapshot = Read(handle);
        CheckCleanupEntry(handle, ref snapshot);
        if (!cleanupInventory.TryGetValue(relative, out item.Expected) || !SameCleanupEntry(item.Expected, snapshot))
            throw new IOException("The cleanup inventory changed before removal.");
        if (!snapshot.Directory || snapshot.Reparse) return;

        foreach (string childName in Names(handle))
        {
            if (String.Equals(childName, ".git", StringComparison.OrdinalIgnoreCase))
                throw new IOException("The cleanup inventory contains Git metadata.");
            string childPath = relative.Length == 0 ? childName : relative + "\\" + childName;
            int status = OpenChild(handle, childName, GenericRead | Delete, 0, OpenOptions, out var child);
            if (status < 0) throw new IOException("Cleanup entry could not be held (NTSTATUS 0x" + status.ToString("X8") + ").");
            HoldCleanupEntries(child, handle, childName, childPath, item, entries);
        }
    }

    private string RemoveCleanupEntry(CleanupEntry entry)
    {
        try
        {
            Stop("cleanup-dispose", entry.Path);
            CheckCleanupChain(cleanupTarget);
            for (var ancestor = entry.ParentEntry; ancestor?.ParentEntry != null; ancestor = ancestor.ParentEntry)
                RefuseCleanupGitMarker(ancestor.Handle);
            var current = Read(entry.Handle);
            CheckCleanupEntry(entry.Handle, ref current);
            if (current.Directory && !current.Reparse)
            {
                if (!current.Same(entry.Expected) || current.Attributes != entry.Expected.Attributes)
                    return "changed";
                if (Names(entry.Handle).Any()) return "not-empty";
            }
            else if (!SameCleanupEntry(entry.Expected, current)) return "changed";

            byte dispose = 1;
            if (!SetFileInformationByHandle(entry.Handle, 4, ref dispose, 1))
            {
                int error = Marshal.GetLastWin32Error();
                return error == 145 ? "not-empty" : "disposition-failed-" + error;
            }

            entry.Handle.Dispose();
            int status = OpenChild(entry.Parent, entry.Name, ReadAttributes | Synchronize, ShareAll,
                OpenOptions, out var check);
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
