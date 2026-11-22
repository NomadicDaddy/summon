using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

// Read-only cleanup preflight. Inventory checks must use this same instance and held root.
public sealed partial class ScratchExpiry
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path,
        uint capacity, uint flags);

    [StructLayout(LayoutKind.Sequential)]
    private struct AttributeTagInformation { public uint Attributes, ReparseTag; }

    [DllImport("kernel32.dll", EntryPoint = "GetFileInformationByHandleEx", SetLastError = true)]
    private static extern bool GetCleanupFileInformationByHandleEx(SafeFileHandle file,
        int informationClass, out AttributeTagInformation buffer, uint size);

    private const uint MountPointTag = 0xA0000003, SymbolicLinkTag = 0xA000000C;
    private const uint ReadOnlyAttribute = 1;

    private SortedDictionary<string, Snapshot> cleanupInventory;
    private string cleanupTarget;

    public int HoldCleanupInventory(string target)
    {
        if (chain.Count != 0) throw new InvalidOperationException("A path is already held.");
        if (target.Length < 4 || target.Length > 32000 || target.Contains('/') ||
            !String.Equals(Path.GetFullPath(target), target, StringComparison.Ordinal))
            throw new IOException("Cleanup requires a canonical literal candidate path.");
        if (Hold(target) != "present") throw new IOException("Cleanup target is not an ordinary directory.");
        CheckCleanupChain(target);
        cleanupInventory = ReadCleanupInventory();
        CheckCleanupChain(target);
        cleanupTarget = target;
        return cleanupInventory.Count - 1; // The root is included in comparisons, not the entry count.
    }

    private void CheckCleanupChain(string target)
    {
        var components = target.Substring(3).Split('\\');
        var expected = target.Substring(0, 3);
        if (chain.Count != components.Length + 1)
            throw new IOException("The held path does not match the cleanup target.");
        for (int index = 0; index < chain.Count; index++)
        {
            if (index > 0) expected = Path.Join(expected, components[index - 1]);
            CheckOpenedCleanupName(chain[index], expected);
            RefuseCleanupGitMarker(chain[index]);
        }
    }

    private static void RefuseCleanupGitMarker(SafeFileHandle directory)
    {
        int status = OpenChild(directory, ".git", ReadAttributes | Synchronize, ShareAll,
            OpenOptions, out var marker);
        marker?.Dispose();
        if (status != unchecked((int)0xC0000034) && status != unchecked((int)0xC000003A))
            throw new IOException("A cleanup ancestor contains Git metadata or could not be checked.");
    }

    private static void CheckOpenedCleanupName(SafeFileHandle handle, string expected)
    {
        var actual = new StringBuilder(32768);
        uint length = GetFinalPathNameByHandleW(handle, actual, (uint)actual.Capacity, 0);
        if (length == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
        string path = actual.ToString();
        if (length >= actual.Capacity || !path.StartsWith(@"\\?\", StringComparison.Ordinal) ||
            path.Length < 7 || Char.ToUpperInvariant(path[4]) != Char.ToUpperInvariant(expected[0]) ||
            !String.Equals(path.Substring(5), expected.Substring(1), StringComparison.Ordinal))
            throw new IOException("An opened cleanup component uses a different or aliased path.");
    }

    public void ValidateCleanupInventory()
    {
        if (cleanupInventory == null) throw new InvalidOperationException("No cleanup inventory is held.");
        CheckCleanupChain(cleanupTarget);
        var current = ReadCleanupInventory();
        CheckCleanupChain(cleanupTarget);
        if (current.Count != cleanupInventory.Count)
            throw new IOException("The cleanup inventory changed.");
        foreach (var entry in cleanupInventory)
        {
            if (!current.TryGetValue(entry.Key, out var next) || !SameCleanupEntry(entry.Value, next))
                throw new IOException("The cleanup inventory changed.");
        }
    }

    public string CleanupInventoryDigest()
    {
        if (cleanupInventory == null) throw new InvalidOperationException("No cleanup inventory is held.");
        using var hash = SHA256.Create();
        using var stream = new CryptoStream(Stream.Null, hash, CryptoStreamMode.Write);
        using var writer = new BinaryWriter(stream);
        writer.Write("summon-cleanup-inventory-v1");
        WriteCleanupPath(writer, cleanupTarget);
        writer.Write(cleanupInventory.Count);
        foreach (var entry in cleanupInventory)
        {
            WriteCleanupPath(writer, entry.Key);
            var snapshot = entry.Value;
            writer.Write(snapshot.Volume);
            writer.Write(snapshot.IndexHigh);
            writer.Write(snapshot.IndexLow);
            writer.Write(snapshot.Attributes);
            writer.Write(snapshot.Links);
            writer.Write(snapshot.CleanupTag);
            writer.Write(snapshot.Size);
            writer.Write(snapshot.Write);
            writer.Write(snapshot.Change);
        }
        writer.Flush();
        stream.FlushFinalBlock();
        return Convert.ToHexString(hash.Hash).ToLowerInvariant();
    }

    private static void WriteCleanupPath(BinaryWriter writer, string path)
    {
        writer.Write(path.Length);
        foreach (char unit in path) writer.Write((ushort)unit);
    }

    private static bool SameCleanupEntry(Snapshot previous, Snapshot current) =>
        current.Unchanged(previous) && current.Links == previous.Links &&
            current.CleanupTag == previous.CleanupTag;

    private SortedDictionary<string, Snapshot> ReadCleanupInventory()
    {
        if (root == null || root.IsClosed) throw new InvalidOperationException("Cleanup root is not held.");
        var entries = new SortedDictionary<string, Snapshot>(StringComparer.Ordinal);
        ReadCleanupFolder(root, "", 0, entries);
        return entries;
    }

    private static void CheckCleanupEntry(SafeFileHandle handle, ref Snapshot entry)
    {
        if ((entry.Attributes & ReadOnlyAttribute) != 0)
            throw new IOException("Cleanup inventory contains a read-only entry.");
        if (!entry.Directory && entry.Links != 1)
            throw new IOException("Cleanup inventory contains a multiply linked file.");
        if (!entry.Reparse) return;
        const int fileAttributeTagInfo = 9;
        if (!GetCleanupFileInformationByHandleEx(handle, fileAttributeTagInfo, out AttributeTagInformation tag,
            (uint)Marshal.SizeOf<AttributeTagInformation>()))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        if (tag.Attributes != entry.Attributes ||
            (tag.ReparseTag != MountPointTag && tag.ReparseTag != SymbolicLinkTag))
            throw new IOException("Cleanup inventory contains an unknown or changed reparse tag.");
        entry.CleanupTag = tag.ReparseTag;
    }

    private static void ReadCleanupFolder(SafeFileHandle directory, string relative, int depth,
        SortedDictionary<string, Snapshot> entries)
    {
        if (depth >= DepthLimit) throw new IOException("Cleanup inventory exceeds the directory depth limit.");
        var before = Read(directory);
        if (!before.Directory || before.Reparse) throw new IOException("Cleanup inventory folder is redirected.");
        CheckCleanupEntry(directory, ref before);
        entries.Add(relative, before);
        foreach (string name in Names(directory))
        {
            if (String.Equals(name, ".git", StringComparison.OrdinalIgnoreCase))
                throw new IOException("Cleanup inventory contains Git metadata.");
            string path = relative.Length == 0 ? name : relative + "\\" + name;
            int status = OpenChild(directory, name, GenericRead, ShareReadWrite, OpenOptions, out var child);
            if (status < 0) throw new Win32Exception(status);
            using (child)
            {
                var seen = Read(child);
                if (seen.Directory && !seen.Reparse) ReadCleanupFolder(child, path, depth + 1, entries);
                else
                {
                    CheckCleanupEntry(child, ref seen);
                    entries.Add(path, seen);
                }
            }
        }
        if (!SameCleanupEntry(before, Read(directory)))
            throw new IOException("A folder changed while reading the cleanup inventory.");
    }
}
