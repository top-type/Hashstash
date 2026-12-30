// Compile with the built-in .NET Framework C# compiler (see scripts/build-desktop.py).
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Hashstash")]
[assembly: AssemblyProduct("Hashstash")]

internal static class Hashstash
{
    private const string Dashboard = "http://127.0.0.1:8442/";
#if REHEARSAL
    private const string NodeArgs = "src/desktop-main.js --launch --tray";
    private const string Instance = @"Local\Hashstash.Rehearsal.v040.";
    private const string Product = "Hashstash rehearsal";
#else
    private const string NodeArgs = "src/desktop-main.js --tray";
    // Avoid reopening an older network's tray instance when the new app starts.
    private const string Instance = @"Local\Hashstash.v050.";
    private const string Product = "Hashstash";
#endif
    private static volatile bool ready;
    private static volatile string error;
    private static bool quiet;

    private static int Fail(string message)
    {
        if (!quiet && Environment.UserInteractive)
            MessageBox.Show(message, Product, MessageBoxButtons.OK, MessageBoxIcon.Error);
        return 1;
    }

    private static void Open()
    {
        try
        {
            // Only the constant local URL goes to the system browser.
            using (Process.Start(new ProcessStartInfo(Dashboard) { UseShellExecute = true })) {}
        }
        catch (Exception)
        {
            Fail("Open " + Dashboard + " in your browser to use your node.");
        }
    }

    private static Process Node()
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        var info = new ProcessStartInfo {
            FileName = Path.Combine(root, "runtime", "node.exe"),
            WorkingDirectory = root,
            Arguments = NodeArgs,
            CreateNoWindow = true,
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        foreach (string key in new[] { "NODE_OPTIONS", "NODE_PATH", "NODE_COMPILE_CACHE", "NODE_REDIRECT_WARNINGS" })
            info.EnvironmentVariables.Remove(key);
        if (!File.Exists(info.FileName) || !File.Exists(Path.Combine(root, "src", "desktop-main.js")))
            throw new IOException("Extract the whole Hashstash ZIP before opening Hashstash.exe.");

        var child = new Process { StartInfo = info };
        child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
            if (e.Data == "READY " + Dashboard) ready = true;
        };
        child.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) {
            if (!String.IsNullOrWhiteSpace(e.Data)) error = e.Data.Substring(0, Math.Min(600, e.Data.Length));
        };
        return child;
    }

    private static int Run(EventWaitHandle show, EventWaitHandle stop)
    {
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        Application.EnableVisualStyles();
        using (var child = Node())
        using (var icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath))
        using (var menu = new ContextMenuStrip())
        using (var tray = new NotifyIcon { Icon = icon, ContextMenuStrip = menu, Text = Product + " - Starting node" })
        using (var poll = new System.Windows.Forms.Timer { Interval = 300 })
        {
            bool requested = !quiet;
            var open = menu.Items.Add("Open dashboard", null, delegate { requested = true; });
            open.Enabled = false;
            menu.Items.Add("Quit " + Product, null, delegate { Application.ExitThread(); });
            tray.DoubleClick += delegate { requested = true; };
            poll.Tick += delegate {
                if (child.HasExited || stop.WaitOne(0)) {
                    Application.ExitThread();
                    return;
                }
                if (show.WaitOne(0)) requested = true;
                if (!ready) return;
                if (!open.Enabled) {
                    open.Enabled = true;
                    tray.Text = Product + " - Node running";
                }
                if (requested) {
                    requested = false;
                    Open();
                }
            };

            tray.Visible = true;
            child.Start();
            try
            {
                child.BeginOutputReadLine();
                child.BeginErrorReadLine();
                poll.Start();
                Application.Run();
            }
            finally
            {
                // The node flushes its own ledger. If the launcher is terminated
                // unexpectedly, the pipe closes and the child sees EOF instead.
                try { child.StandardInput.Write("stop\n"); }
                catch (IOException) {}
                try { child.StandardInput.Close(); }
                catch (IOException) {}
                child.WaitForExit();
            }
            if (child.ExitCode != 0) return Fail(error ?? "The node closed unexpectedly.");
            return 0;
        }
    }

    [STAThread]
    public static int Main(string[] args)
    {
        bool quit = args.Length == 1 && args[0] == "--quit";
        quiet = quit || (args.Length == 1 && args[0] == "--no-browser");
        if (args.Length > 0 && !quiet) return 2;
        try
        {
            string key = Instance + WindowsIdentity.GetCurrent().User.Value;
            using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, key + ".show"))
            using (var stop = new EventWaitHandle(false, EventResetMode.AutoReset, key + ".stop"))
            using (var instance = new Mutex(false, key + ".instance"))
            {
                bool owner;
                try { owner = instance.WaitOne(0); }
                catch (AbandonedMutexException) { owner = true; }
                if (!owner) {
                    if (quit) stop.Set();
                    else if (!quiet) show.Set();
                    return 0;
                }
                try { return quit ? 0 : Run(show, stop); }
                finally { instance.ReleaseMutex(); }
            }
        }
        catch (Exception ex) { return Fail(ex.Message); }
    }
}
