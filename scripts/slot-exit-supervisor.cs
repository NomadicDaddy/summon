using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class SlotExitSupervisor
{
    public sealed class StartupAborted : Exception
    {
        internal StartupAborted(Exception error) : base(error.Message, error) { }
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct Accounting
    {
        public long TotalUser, TotalKernel, PeriodUser, PeriodKernel;
        public uint PageFaults, TotalProcesses, ActiveProcesses, LimitTerminations;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CompletionAssociation
    {
        public IntPtr Key, Port;
    }

    public sealed class Identity
    {
        public int pid { get; set; }
        public string creationFileTime { get; set; }
    }

    public sealed class Proof
    {
        public Identity root { get; set; }
        public Identity[] exited { get; set; }
        public uint lifetimeCount { get; set; }
        public uint activeCount { get; set; }
        public uint rootExitCode { get; set; }
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr port, IntPtr key, uint concurrency);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref CompletionAssociation data, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetQueuedCompletionStatus(IntPtr port, out uint message,
        out IntPtr key, out IntPtr value, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited,
        out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting data,
        int size, out int returned);
    [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)]
    private static extern bool QueryProcessIds(IntPtr job, int kind, IntPtr data,
        int size, out int returned);

    private static Win32Exception Failure(string action)
    {
        return new Win32Exception(Marshal.GetLastWin32Error(), action);
    }

    private static Accounting GetAccounting(IntPtr job)
    {
        if (!QueryInformationJobObject(job, 1, out Accounting result, Marshal.SizeOf<Accounting>(), out _))
            throw Failure("Job basic accounting");
        return result;
    }

    private static int[] GetProcessIds(IntPtr job)
    {
        int capacity = 64;
        while (true)
        {
            int size = checked(8 + capacity * IntPtr.Size);
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try
            {
                if (QueryProcessIds(job, 3, buffer, size, out _))
                {
                    int count = Marshal.ReadInt32(buffer, 4);
                    if (count < 0 || count > capacity)
                        throw new InvalidOperationException("Unexpected job membership length.");
                    int[] ids = new int[count];
                    for (int i = 0; i < count; i++)
                        ids[i] = Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt32();
                    return ids;
                }
                if (Marshal.GetLastWin32Error() != 234) throw Failure("Job membership");
                capacity = checked(capacity * 2);
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
    }

    private static bool Exited(IntPtr process)
    {
        uint state = WaitForSingleObject(process, 0);
        if (state == 0) return true;
        if (state == 258) return false;
        throw Failure("Process wait");
    }

    private static Identity Identify(IntPtr job, IntPtr process, int pid)
    {
        return IsProcessInJob(process, job, out bool member) && member &&
            GetProcessTimes(process, out long created, out _, out _, out _) && created > 0
            ? new Identity { pid = pid, creationFileTime = created.ToString(CultureInfo.InvariantCulture) }
            : null;
    }

    private static string Key(Identity identity) => identity.pid + ":" + identity.creationFileTime;

    private static void ObserveMember(IntPtr job, int pid, Dictionary<string, (IntPtr handle, Identity identity)> open,
        Dictionary<string, Identity> exited)
    {
        IntPtr process = OpenProcess(0x00101000, false, pid);
        if (process == IntPtr.Zero) return;
        Identity identity = Identify(job, process, pid);
        if (identity != null && !exited.ContainsKey(Key(identity)) &&
            open.TryAdd(Key(identity), (process, identity)))
        {
            return;
        }
        CloseHandle(process);
    }

    private static void Collect(IntPtr port, IntPtr job, int rootPid,
        Dictionary<string, (IntPtr handle, Identity identity)> open, Dictionary<string, Identity> exited)
    {
        uint timeout = 20;
        while (GetQueuedCompletionStatus(port, out uint message, out IntPtr key, out IntPtr value, timeout))
        {
            timeout = 0;
            if (key != job) throw new InvalidOperationException("Unexpected job completion key.");
            if (message != 6 && message != 7 && message != 8) continue;
            int pid = value.ToInt32();
            if (pid != rootPid) ObserveMember(job, pid, open, exited);
        }
        if (Marshal.GetLastWin32Error() != 258) throw Failure("Read job completion port");
    }

    // Quote argv using the Windows CRT rule for quotes and trailing backslashes.
    private static string Quote(string value)
    {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value)
        {
            if (c == '\\') { slashes++; continue; }
            result.Append('\\', c == '"' ? slashes * 2 + 1 : slashes).Append(c);
            slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    public static Proof Run(string executable, string[] args, string directory,
        Action<Identity> authorizeRoot, Action<Identity[]> recordMembers, bool collectNotifications)
    {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new StartupAborted(Failure("Create private job"));
        IntPtr port = IntPtr.Zero;
        SlotExitStartup.Child child = default;
        var open = new Dictionary<string, (IntPtr handle, Identity identity)>();
        var exited = new Dictionary<string, Identity>();
        var published = new HashSet<string>();
        bool resumed = false;
        uint rootExitCode = 0;
        try
        {
            port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, IntPtr.Zero, 1);
            if (port == IntPtr.Zero) throw Failure("Create job completion port");
            var association = new CompletionAssociation { Key = job, Port = port };
            if (!SetInformationJobObject(job, 7, ref association, Marshal.SizeOf<CompletionAssociation>()))
                throw Failure("Associate private job with completion port");
            // This process holds the only handle of the job. When it ends for whatever reason, Windows
            // ends every program of the run, so a supervisor that is gone proves that nothing is left.
            SlotExitStartup.KillOnClose(job);
            var command = new StringBuilder(string.Join(" ", new[] { executable }.Concat(args).Select(Quote)));
            child = SlotExitStartup.CreateSuspended(job, executable, command, directory);
            Identity root = Identify(job, child.Process, child.Pid);
            if (root == null) throw new InvalidOperationException("Could not verify the root process identity.");
            authorizeRoot(root);
            if (ResumeThread(child.Thread) == uint.MaxValue)
                throw Failure("Resume workload");
            resumed = true;
            CloseHandle(child.Thread);
            child.Thread = IntPtr.Zero;
            while (true)
            {
                if (collectNotifications) Collect(port, job, child.Pid, open, exited);
                else Thread.Sleep(20);
                foreach (int pid in GetProcessIds(job))
                    if (pid != child.Pid || child.Process == IntPtr.Zero) ObserveMember(job, pid, open, exited);
                Identity[] newlyObserved = open.Values.Where(member => published.Add(Key(member.identity)))
                    .Select(member => member.identity).ToArray();
                if (newlyObserved.Length != 0) recordMembers(newlyObserved);
                if (child.Process != IntPtr.Zero && Exited(child.Process))
                {
                    if (!GetExitCodeProcess(child.Process, out rootExitCode)) throw Failure("Read root exit code");
                    exited.Add(Key(root), root);
                    CloseHandle(child.Process);
                    child.Process = IntPtr.Zero;
                }

                foreach (var member in new List<string>(open.Keys))
                {
                    var observed = open[member];
                    if (!Exited(observed.handle)) continue;
                    CloseHandle(observed.handle);
                    exited.Add(member, observed.identity);
                    open.Remove(member);
                }

                Accounting accounting = GetAccounting(job);
                if (child.Process == IntPtr.Zero && open.Count == 0 && accounting.ActiveProcesses == 0)
                    return new Proof {
                        root = root, exited = exited.Values.ToArray(), rootExitCode = rootExitCode,
                        lifetimeCount = accounting.TotalProcesses, activeCount = accounting.ActiveProcesses
                    };
            }
        }
        catch (Exception error) when (!resumed)
        {
            if (child.Process == IntPtr.Zero)
            {
                if (GetAccounting(job).ActiveProcesses == 0) throw new StartupAborted(error);
            }
            else if ((Exited(child.Process) || TerminateProcess(child.Process, 1)) &&
                WaitForSingleObject(child.Process, 5000) == 0)
                throw new StartupAborted(error);
            throw;
        }
        finally
        {
            foreach (var process in open.Values) CloseHandle(process.handle);
            if (child.Thread != IntPtr.Zero) CloseHandle(child.Thread);
            if (child.Process != IntPtr.Zero) CloseHandle(child.Process);
            CloseHandle(job);
            if (port != IntPtr.Zero) CloseHandle(port);
        }
    }
}
