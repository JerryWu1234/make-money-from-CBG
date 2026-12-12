// Built by the Windows .NET Framework compiler. Keep this file compatible with C# 5.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal static class Runtime {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll")]
    static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, uint length);
    [DllImport("kernel32.dll")]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    // Assign the launcher before spawning. Its non-inherited job handle remains open until exit.
    // Terminating the SDK wrapper or disconnecting Chrome also terminates all its descendants.
    static void OwnChildren() {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, x64. LimitFlags follows two LARGE_INTEGERs.
        byte[] info = new byte[144];
        BitConverter.GetBytes(0x2000).CopyTo(info, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        var buffer = GCHandle.Alloc(info, GCHandleType.Pinned);
        try {
            if (IntPtr.Size != 8 || job == IntPtr.Zero ||
                !SetInformationJobObject(job, 9, buffer.AddrOfPinnedObject(), (uint)info.Length) ||
                !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle))
                throw new InvalidOperationException("Cannot own child processes");
        } finally { buffer.Free(); }
    }

    // CommandLineToArgvW quoting. No cmd.exe, shell expansion or concatenated user commands.
    static string Quote(string value) {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            result.Append('\\', c == '"' ? slashes * 2 + 1 : slashes);
            result.Append(c);
            slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    static int Forward(string node, string entry, IEnumerable<string> args) {
        if (!Path.IsPathRooted(node) || !Path.IsPathRooted(entry) ||
            !String.Equals(Path.GetFileName(node), "node.exe", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException();
        OwnChildren();
        var command = new ProcessStartInfo(node, String.Join(" ", new[] { entry }.Concat(args).Select(Quote))) {
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        command.EnvironmentVariables.Remove("CBG_NODE");
        command.EnvironmentVariables.Remove("CBG_CODEX_ENTRY");
        using (var child = Process.Start(command)) {
            // Pass bytes through unchanged, including native messaging's little endian length.
            var output = child.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput());
            var errors = child.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
            Task.Run(async delegate {
                try { await Console.OpenStandardInput().CopyToAsync(child.StandardInput.BaseStream); }
                finally { child.StandardInput.BaseStream.Close(); }
            });
            child.WaitForExit();
            Task.WaitAll(output, errors);
            return child.ExitCode;
        }
    }

    static void Inspect(string root, List<string> busy) {
        if ((File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Refusing redirected directory");
        foreach (string file in Directory.EnumerateFileSystemEntries(root)) {
            var attributes = File.GetAttributes(file);
            if ((attributes & FileAttributes.ReparsePoint) != 0) throw new IOException("Refusing redirected file");
            if ((attributes & FileAttributes.Directory) != 0) { Inspect(file, busy); continue; }
            try { using (File.Open(file, FileMode.Open, FileAccess.Read, FileShare.None)) {} }
            catch (IOException ex) {
                int error = ex.HResult & 0xffff;
                if (error != 32 && error != 33) throw;
                busy.Add(file);
            }
        }
    }

    static int Main(string[] args) {
        try {
            Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true });
            var json = new JavaScriptSerializer { MaxJsonLength = 16777216 };
            if (args.Length == 1 && args[0] == "--self-test") {
                return IntPtr.Size == 8 && Quote("a b\\") == "\"a b\\\\\"" && Quote("a\"b") == "\"a\\\"b\"" ? 0 : 1;
            }
            if (args.Length == 2 && args[0] == "--lock") {
                try {
                    using (File.Open(args[1], FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None)) {
                        Console.WriteLine("LOCKED");
                        Console.Out.Flush();
                        while (Console.OpenStandardInput().ReadByte() >= 0) {}
                    }
                } catch (IOException ex) {
                    if ((ex.HResult & 0xffff) == 32) return 75;
                    throw;
                }
                return 0;
            }
            if (args.Length == 2 && args[0] == "--writers") {
                var busy = new List<string>();
                Inspect(args[1], busy);
                Console.WriteLine(json.Serialize(busy));
                return 0;
            }
            if (args.Length > 0 && Regex.IsMatch(args[0], @"^chrome-extension://[a-p]{32}/$")) {
                string home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CBGAccess");
                var config = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(home, "host.json")));
                if (args[0] != "chrome-extension://" + config["extensionId"] + "/") return 2;
                return Forward((string)config["node"], Path.Combine(home, "host.mjs"), new[] { args[0] });
            }
            if (args.Length > 0 && (args[0] == "app-server" || args[0] == "exec")) {
                if (args[0] == "exec") {
                    if (args.Contains("resume")) return 2;
                    args = new[] { "exec", "--ephemeral" }.Concat(args.Skip(1)).ToArray();
                }
                return Forward(Environment.GetEnvironmentVariable("CBG_NODE"), Environment.GetEnvironmentVariable("CBG_CODEX_ENTRY"), args);
            }
            return 2;
        } catch (Exception ex) {
            Console.Error.WriteLine("CBG Windows runtime: " + ex.GetType().Name);
            return 1;
        }
    }
}
