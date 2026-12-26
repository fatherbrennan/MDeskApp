using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;

static class Portable {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool CreateDirectory(string path, IntPtr security);

    static void Extract(string resource, string folder) {
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(resource))
        using (var archive = new ZipArchive(stream, ZipArchiveMode.Read)) {
            archive.ExtractToDirectory(folder);
        }
    }

    static int Main(string[] args) {
        string folder = Path.Combine(Path.GetTempPath(), "mdesk-electron-" + Guid.NewGuid().ToString("N"));
        if (!CreateDirectory(folder, IntPtr.Zero)) return 1;
        try {
            Extract("runtime.zip", folder);
            File.Move(Path.Combine(folder, "electron.exe"), Path.Combine(folder, "MDeskApp.exe"));
            File.Delete(Path.Combine(folder, "resources", "default_app.asar"));
            Extract("app.zip", folder);

            var start = new ProcessStartInfo(Path.Combine(folder, "MDeskApp.exe")) {
                WorkingDirectory = folder, UseShellExecute = false
            };
            start.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
            foreach (var arg in args) {
                if ((arg.StartsWith("--proxy-server=", StringComparison.Ordinal) ||
                     arg.StartsWith("--host-resolver-rules=", StringComparison.Ordinal)) &&
                    !arg.Contains("\"") && !arg.EndsWith("\\")) {
                    start.Arguments += " \"" + arg + "\"";
                }
            }
            using (var app = Process.Start(start)) {
                app.WaitForExit();
                return app.ExitCode;
            }
        } catch {
            return 1;
        } finally {
            // Chromium children can hold a DLL briefly after the main process exits.
            for (int i = 0; i < 40 && Directory.Exists(folder); i++) {
                try { Directory.Delete(folder, true); break; }
                catch (IOException) { Thread.Sleep(100); }
                catch (UnauthorizedAccessException) { Thread.Sleep(100); }
            }
        }
    }
}
