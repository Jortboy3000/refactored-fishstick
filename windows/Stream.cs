// Stream for Windows: a small tray app that runs Stream's server in the background (no console
// window), opens it in the browser, starts it again if it stops, and installs updates.
// Built by .github/workflows/windows.yml with the C# compiler that comes with Windows.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

static class Program
{
    const int Port = 8090;
    const string Url = "http://127.0.0.1:8090";
    const string Releases = "https://api.github.com/repos/Jortboy3000/refactored-fishstick/releases/latest";
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

    static readonly string Dir = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string DataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Stream", "data");
    static readonly string LogFile = Path.Combine(DataDir, "stream.log");
    static string version = "";

    static NotifyIcon tray;
    static Control ui;
    static ToolStripMenuItem updateItem, autostartItem;
    static Process node;
    static StreamWriter log;
    static readonly object logLock = new object();
    static bool quitting;
    static int restarts;
    static DateTime firstRestart;
    static string updateUrl, updateVersion;

    [STAThread]
    static void Main(string[] args)
    {
        bool background = Array.IndexOf(args, "--background") >= 0;
        bool first;
        var mutex = new Mutex(true, @"Local\StreamTrayApp", out first);
        if (!first) { if (!background) Open(Url); return; } // already running: just open it

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
        try { version = File.ReadAllText(Path.Combine(Dir, "version.txt")).Trim(); } catch { }
        Directory.CreateDirectory(DataDir);

        ui = new Control();
        var unused = ui.Handle; // so other threads can reach the tray

        tray = new NotifyIcon { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath), Text = "Stream", Visible = true };
        var menu = new ContextMenuStrip();
        var openItem = new ToolStripMenuItem("Open Stream", null, (s, e) => Open(Url));
        openItem.Font = new Font(openItem.Font, FontStyle.Bold);
        menu.Items.Add(openItem);
        menu.Items.Add("Use it on your phone…", null, (s, e) => Open(Url + "/phone"));
        menu.Items.Add(new ToolStripSeparator());
        autostartItem = new ToolStripMenuItem("Start with Windows", null, (s, e) => SetAutostart(!autostartItem.Checked));
        autostartItem.Checked = AutostartOn();
        menu.Items.Add(autostartItem);
        menu.Items.Add("Show log", null, (s, e) => { FlushLog(); Open(LogFile); });
        menu.Items.Add("Open data folder", null, (s, e) => Open(DataDir));
        updateItem = new ToolStripMenuItem("Install update", null, (s, e) => InstallUpdate()) { Visible = false };
        menu.Items.Add(updateItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(version != "" ? "Stream " + version : "Stream").Enabled = false;
        menu.Items.Add("Quit Stream", null, (s, e) => Quit());
        tray.ContextMenuStrip = menu;
        tray.DoubleClick += (s, e) => Open(Url);
        tray.BalloonTipClicked += (s, e) => { if (updateUrl != null && updateItem.Visible) InstallUpdate(); };

        if (PortOpen())
        {
            // An older Stream (started with start-windows.bat) is still running
            MessageBox.Show("Another copy of Stream is already running, probably the old one started with start-windows.bat.\n\n" +
                "Close that window (or end \"Node.js JavaScript Runtime\" in Task Manager), then open Stream again.",
                "Stream", MessageBoxButtons.OK, MessageBoxIcon.Information);
            tray.Visible = false;
            return;
        }

        StartServer();
        if (!background) new Thread(() => { if (WaitForServer(90)) Open(Url); }) { IsBackground = true }.Start();

        var timer = new System.Windows.Forms.Timer { Interval = 6 * 60 * 60 * 1000 };
        timer.Tick += (s, e) => CheckForUpdate(false);
        timer.Start();
        new Thread(() => { Thread.Sleep(20000); CheckForUpdate(true); }) { IsBackground = true }.Start();

        Application.Run();
        GC.KeepAlive(mutex);
    }

    // ------------------------------------------------------------------ the server
    static void StartServer()
    {
        OpenLog();
        var nodeExe = Path.Combine(Dir, "node", "node.exe");
        var appDir = Path.Combine(Dir, "app");
        var psi = new ProcessStartInfo(nodeExe, "\"" + Path.Combine(appDir, "server.js") + "\"")
        {
            WorkingDirectory = appDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        psi.EnvironmentVariables["DATA_DIR"] = DataDir;
        psi.EnvironmentVariables["STREAM_PARENT_PID"] = Process.GetCurrentProcess().Id.ToString();
        psi.EnvironmentVariables["STREAM_VERSION"] = version;
        psi.EnvironmentVariables["STREAM_APP"] = "windows";
        var ff = Path.Combine(Dir, "ffmpeg");
        if (File.Exists(Path.Combine(ff, "ffmpeg.exe")))
        {
            psi.EnvironmentVariables["FFMPEG"] = Path.Combine(ff, "ffmpeg.exe");
            psi.EnvironmentVariables["FFPROBE"] = Path.Combine(ff, "ffprobe.exe");
            psi.EnvironmentVariables["PATH"] = ff + ";" + psi.EnvironmentVariables["PATH"];
        }
        try
        {
            node = new Process { StartInfo = psi, EnableRaisingEvents = true };
            node.OutputDataReceived += (s, e) => Log(e.Data);
            node.ErrorDataReceived += (s, e) => Log(e.Data);
            node.Exited += (s, e) => ui.BeginInvoke((Action)ServerStopped);
            node.Start();
            node.BeginOutputReadLine();
            node.BeginErrorReadLine();
            Log("--- Stream " + version + " started " + DateTime.Now);
        }
        catch (Exception ex)
        {
            MessageBox.Show("Stream couldn't start: " + ex.Message, "Stream", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Quit();
        }
    }

    static void ServerStopped()
    {
        if (quitting) return;
        if (DateTime.Now - firstRestart > TimeSpan.FromMinutes(5)) { firstRestart = DateTime.Now; restarts = 0; }
        if (++restarts <= 3)
        {
            Log("--- stopped (code " + SafeExitCode() + "), starting again");
            StartServer();
            return;
        }
        tray.ShowBalloonTip(10000, "Stream stopped", "It stopped several times in a row. Right-click the tray icon and choose Show log to see why.", ToolTipIcon.Error);
    }

    static string SafeExitCode() { try { return node.ExitCode.ToString(); } catch { return "?"; } }

    static bool PortOpen()
    {
        try { using (var c = new TcpClient()) { var r = c.BeginConnect("127.0.0.1", Port, null, null); return r.AsyncWaitHandle.WaitOne(500) && c.Connected; } }
        catch { return false; }
    }

    static bool WaitForServer(int seconds)
    {
        for (int i = 0; i < seconds * 2; i++) { if (PortOpen()) return true; Thread.Sleep(500); }
        return false;
    }

    // ------------------------------------------------------------------ log
    static void OpenLog()
    {
        lock (logLock)
        {
            if (log != null) return;
            try
            {
                if (File.Exists(LogFile) && new FileInfo(LogFile).Length > 5000000) File.Delete(LogFile);
                log = new StreamWriter(new FileStream(LogFile, FileMode.Append, FileAccess.Write, FileShare.ReadWrite)) { AutoFlush = true };
            }
            catch { }
        }
    }
    static void Log(string line) { if (line == null) return; lock (logLock) { try { if (log != null) log.WriteLine(line); } catch { } } }
    static void FlushLog() { lock (logLock) { try { if (log != null) log.Flush(); } catch { } } }

    // ------------------------------------------------------------------ start with Windows
    static bool AutostartOn()
    {
        using (var k = Registry.CurrentUser.OpenSubKey(RunKey)) return k != null && k.GetValue("Stream") != null;
    }
    static void SetAutostart(bool on)
    {
        using (var k = Registry.CurrentUser.CreateSubKey(RunKey))
        {
            if (on) k.SetValue("Stream", "\"" + Application.ExecutablePath + "\" --background");
            else k.DeleteValue("Stream", false);
        }
        autostartItem.Checked = AutostartOn();
    }

    // ------------------------------------------------------------------ updates
    static void CheckForUpdate(bool quiet)
    {
        new Thread(() =>
        {
            try
            {
                string json;
                using (var w = new WebClient())
                {
                    w.Headers[HttpRequestHeader.UserAgent] = "Stream-Windows";
                    w.Headers[HttpRequestHeader.Accept] = "application/vnd.github+json";
                    json = w.DownloadString(Releases);
                }
                var tag = Regex.Match(json, "\"tag_name\"\\s*:\\s*\"v?([0-9.]+)\"");
                var asset = Regex.Match(json, "\"browser_download_url\"\\s*:\\s*\"([^\"]+Stream-Setup[^\"]*\\.exe)\"");
                if (!tag.Success || !asset.Success || version == "") return;
                if (new Version(tag.Groups[1].Value) <= new Version(version)) return;
                ui.BeginInvoke((Action)(() =>
                {
                    bool fresh = updateVersion != tag.Groups[1].Value;
                    updateUrl = asset.Groups[1].Value;
                    updateVersion = tag.Groups[1].Value;
                    updateItem.Text = "Install update (" + updateVersion + ")";
                    updateItem.Visible = true;
                    if (fresh) tray.ShowBalloonTip(10000, "Stream update ready", "Version " + updateVersion + " is out. Click here, or right-click the tray icon, to install it.", ToolTipIcon.Info);
                }));
            }
            catch { }
        }) { IsBackground = true }.Start();
    }

    static void InstallUpdate()
    {
        if (updateUrl == null) return;
        updateItem.Enabled = false;
        updateItem.Text = "Downloading update…";
        var url = updateUrl;
        var file = Path.Combine(Path.GetTempPath(), "Stream-Setup-" + updateVersion + ".exe");
        new Thread(() =>
        {
            try
            {
                using (var w = new WebClient())
                {
                    w.Headers[HttpRequestHeader.UserAgent] = "Stream-Windows";
                    w.DownloadFile(url, file);
                }
                ui.BeginInvoke((Action)(() =>
                {
                    Process.Start(new ProcessStartInfo(file, "/SILENT /NOCANCEL /SUPPRESSMSGBOXES /NORESTART") { UseShellExecute = true });
                    Quit();
                }));
            }
            catch (Exception ex)
            {
                ui.BeginInvoke((Action)(() =>
                {
                    updateItem.Enabled = true;
                    updateItem.Text = "Install update (" + updateVersion + ")";
                    tray.ShowBalloonTip(8000, "Update didn't download", ex.Message, ToolTipIcon.Warning);
                }));
            }
        }) { IsBackground = true }.Start();
    }

    // ------------------------------------------------------------------ misc
    static void Open(string target)
    {
        try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); } catch { }
    }

    static void Quit()
    {
        quitting = true;
        try { if (node != null && !node.HasExited) { node.Kill(); node.WaitForExit(5000); } } catch { }
        FlushLog();
        if (tray != null) tray.Visible = false;
        Application.Exit();
        Environment.Exit(0);
    }
}
