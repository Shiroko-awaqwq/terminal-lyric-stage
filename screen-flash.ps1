param([int]$ParentProcessId = 0)

# Fullscreen flash overlay.
# A borderless, topmost, click-through window covers every monitor. Commands
# arrive on stdin as "flash <r> <g> <b> <ms> <opacity>", "clear" or "stop".
#
# Everything runs inside the embedded C# program below. A background thread
# reads stdin and marshals each command to the UI thread; the UI thread only
# pumps a WinForms message loop. A PowerShell scriptblock delegate must NOT be
# used from a background thread: PowerShell has no runspace there, so the call
# throws and is silently swallowed -- that is why earlier versions never
# showed the overlay at all.
$ErrorActionPreference = 'Stop'

$source = @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public class DesktopFlashOverlay
{
    private class OverlayForm : Form
    {
        public readonly Rectangle ScreenBounds;

        public OverlayForm(Rectangle screenBounds)
        {
            ScreenBounds = screenBounds;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            DoubleBuffered = true;
            BackColor = Color.Black;
            Bounds = screenBounds;
        }

        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= 0x08000000 | 0x00000080 | 0x00000020;
                return cp;
            }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == 0x0084) { m.Result = (IntPtr)(-1); return; }
            base.WndProc(ref m);
        }
    }

    private static List<OverlayForm> forms = new List<OverlayForm>();
    private static System.Windows.Forms.Timer hideTimer;
    private static System.Windows.Forms.Timer watchdog;
    private static int parentPid;

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    public static void Run(int pid)
    {
        parentPid = pid;
        // WinForms otherwise reports virtualized coordinates on scaled displays.
        // Declare DPI awareness before touching Screen so Bounds are real pixels.
        try { SetProcessDPIAware(); } catch { }
        Application.EnableVisualStyles();

        foreach (Screen screen in Screen.AllScreens)
        {
            OverlayForm overlay = new OverlayForm(screen.Bounds);
            forms.Add(overlay);
            IntPtr forced = overlay.Handle;
            GC.KeepAlive(forced);
        }

        hideTimer = new System.Windows.Forms.Timer();
        hideTimer.Interval = 50;
        hideTimer.Tick += delegate { hideTimer.Stop(); ClearAll(); };

        watchdog = new System.Windows.Forms.Timer();
        watchdog.Interval = 300;
        watchdog.Tick += delegate
        {
            if (parentPid <= 0) return;
            try
            {
                if (System.Diagnostics.Process.GetProcessById(parentPid).HasExited)
                    Application.ExitThread();
            }
            catch { Application.ExitThread(); }
        };
        watchdog.Start();

        try { Console.Out.WriteLine("READY " + forms.Count); Console.Out.Flush(); } catch { }

        Thread reader = new Thread(ReadLoop);
        reader.IsBackground = true;
        reader.Start();

        Application.Run();

        hideTimer.Stop();
        watchdog.Stop();
        foreach (OverlayForm overlay in forms)
        {
            try { overlay.Hide(); overlay.Dispose(); } catch { }
        }
    }

    private static void ReadLoop()
    {
        try
        {
            while (true)
            {
                string line = Console.In.ReadLine();
                if (line == null) break;
                line = line.Trim();
                if (line.Length == 0) continue;
                if (line == "stop") { PostExit(); return; }
                if (line == "clear") { PostClear(); continue; }

                string[] parts = line.Split(new char[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length < 6 || parts[0] != "flash") continue;
                int r, g, b, ms;
                double opacity;
                if (!int.TryParse(parts[1], out r)) continue;
                if (!int.TryParse(parts[2], out g)) continue;
                if (!int.TryParse(parts[3], out b)) continue;
                if (!int.TryParse(parts[4], out ms)) continue;
                if (!double.TryParse(parts[5], NumberStyles.Float, CultureInfo.InvariantCulture, out opacity)) continue;

                ms = Math.Max(20, Math.Min(400, ms));
                opacity = Math.Max(0.05, Math.Min(0.85, opacity));
                Color color = Color.FromArgb(Clamp(r), Clamp(g), Clamp(b));
                PostFlash(color, ms, opacity);
            }
        }
        catch { }
        PostExit();
    }

    private static int Clamp(int value)
    {
        if (value < 0) return 0;
        if (value > 255) return 255;
        return value;
    }

    private static void PostClear()
    {
        Post(new Action(ClearAll));
    }

    private static void PostExit()
    {
        Post(new Action(Exit));
    }

    private static void PostFlash(Color color, int ms, double opacity)
    {
        Post(new Action(delegate { ApplyAll(color, ms, opacity); }));
    }

    private static void Post(Action action)
    {
        try
        {
            if (forms.Count > 0 && forms[0].IsHandleCreated && !forms[0].IsDisposed)
                forms[0].BeginInvoke(action);
        }
        catch { }
    }

    private static void Exit()
    {
        Application.ExitThread();
    }

    private static void ClearAll()
    {
        if (hideTimer != null) hideTimer.Stop();
        foreach (OverlayForm overlay in forms)
        {
            if (!overlay.IsDisposed) overlay.Hide();
        }
    }

    private static void ApplyAll(Color color, int ms, double opacity)
    {
        hideTimer.Stop();
        foreach (OverlayForm overlay in forms)
        {
            if (overlay.IsDisposed) continue;
            overlay.BackColor = color;
            overlay.Opacity = opacity;
            overlay.Bounds = overlay.ScreenBounds;
            if (!overlay.Visible) overlay.Show();
        }
        hideTimer.Interval = ms;
        hideTimer.Start();
    }
}
'@

Add-Type -TypeDefinition $source -ReferencedAssemblies System.Windows.Forms, System.Drawing
[DesktopFlashOverlay]::Run($ParentProcessId)
