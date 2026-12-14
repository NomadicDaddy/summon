using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

internal static class SlotExitStartup
{
    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public ushort Show, ExtraSize;
        public IntPtr Extra, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedStartup
    {
        public StartupInfo Info;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct Child
    {
        public IntPtr Process, Thread;
        public int Pid, ThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public ulong ReadCount, WriteCount, OtherCount, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits data, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value,
        IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(string app, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd,
        ref ExtendedStartup startup, out Child child);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess,
        out IntPtr target, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static Win32Exception Failure(string action) => new Win32Exception(Marshal.GetLastWin32Error(), action);

    internal static void KillOnClose(IntPtr job, bool enabled)
    {
        var limits = new ExtendedLimits { Basic = new BasicLimits { Flags = enabled ? 0x2000u : 0 } };
        if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf<ExtendedLimits>()))
            throw Failure("Set startup job lifetime");
    }

    private static IntPtr InheritStandardHandle(int id)
    {
        IntPtr current = GetCurrentProcess();
        if (!DuplicateHandle(current, GetStdHandle(id), current, out IntPtr result, 0, true, 2))
            throw Failure("Duplicate workload standard handle");
        return result;
    }

    internal static Child CreateSuspended(IntPtr job, string executable, StringBuilder command, string cwd)
    {
        var startup = new ExtendedStartup
        {
            Info = new StartupInfo { Size = (uint)Marshal.SizeOf<ExtendedStartup>(), Flags = 0x100 }
        };
        IntPtr size = IntPtr.Zero, stdio = IntPtr.Zero, jobs = IntPtr.Zero;
        bool initialized = false;
        try
        {
            startup.Info.Input = InheritStandardHandle(-10);
            startup.Info.Output = InheritStandardHandle(-11);
            startup.Info.Error = InheritStandardHandle(-12);
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
            if (size == IntPtr.Zero) throw Failure("Size process startup attributes");
            startup.Attributes = Marshal.AllocHGlobal(size);
            if (!InitializeProcThreadAttributeList(startup.Attributes, 2, 0, ref size))
                throw Failure("Initialize process startup attributes");
            initialized = true;
            stdio = Marshal.AllocHGlobal(3 * IntPtr.Size);
            Marshal.WriteIntPtr(stdio, 0, startup.Info.Input);
            Marshal.WriteIntPtr(stdio, IntPtr.Size, startup.Info.Output);
            Marshal.WriteIntPtr(stdio, 2 * IntPtr.Size, startup.Info.Error);
            jobs = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobs, job);
            // Retain both buffers through CreateProcessW. Only stdio handles are inherited.
            if (!UpdateProcThreadAttribute(startup.Attributes, 0, new IntPtr(0x00020002), stdio,
                    new IntPtr(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero) ||
                !UpdateProcThreadAttribute(startup.Attributes, 0, new IntPtr(0x0002000D), jobs,
                    new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero))
                throw Failure("Set process stdio and job attributes");
            if (!CreateProcessW(executable, command, IntPtr.Zero, IntPtr.Zero, true, 0x00080004,
                    IntPtr.Zero, cwd, ref startup, out Child child))
                throw Failure("Create suspended workload in its startup job");
            return child;
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(startup.Attributes);
            Marshal.FreeHGlobal(startup.Attributes);
            Marshal.FreeHGlobal(jobs);
            Marshal.FreeHGlobal(stdio);
            if (startup.Info.Input != IntPtr.Zero) CloseHandle(startup.Info.Input);
            if (startup.Info.Output != IntPtr.Zero) CloseHandle(startup.Info.Output);
            if (startup.Info.Error != IntPtr.Zero) CloseHandle(startup.Info.Error);
        }
    }
}
