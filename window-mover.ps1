param([int]$ParentProcessId = 0)

# Moves the terminal window on "jitter" commands read from stdin.
# Finds a Windows Terminal window (CASCADIA_HOSTING_WINDOW_CLASS); falls back
# to this console's window when no WT window is around.
# stdin is read with a blocking ReadLine on purpose: when node exits the pipe
# closes and ReadLine returns null, so this process always terminates.
$ErrorActionPreference = 'Stop'

Add-Type -Namespace Win32 -Name W -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder name, int max);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
'@
Add-Type -AssemblyName System.Windows.Forms

$script:target = [IntPtr]::Zero
$enum = [Win32.W+EnumWindowsProc]{
    param($h, $l)
    if ([Win32.W]::IsWindowVisible($h)) {
        $name = New-Object System.Text.StringBuilder 256
        [Win32.W]::GetClassName($h, $name, 256) | Out-Null
        if ($name.ToString() -eq 'CASCADIA_HOSTING_WINDOW_CLASS') {
            $script:target = $h
            return $false
        }
    }
    return $true
}
[Win32.W]::EnumWindows($enum, [IntPtr]::Zero) | Out-Null
if ($script:target -eq [IntPtr]::Zero) { $script:target = [Win32.W]::GetConsoleWindow() }
if ($script:target -eq [IntPtr]::Zero) { exit 0 }

$hwnd = $script:target
$rect = New-Object Win32.W+RECT
[Win32.W]::GetWindowRect($hwnd, [ref]$rect) | Out-Null
$width = $rect.Right - $rect.Left
$height = $rect.Bottom - $rect.Top
$work = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$flags = 0x0001 -bor 0x0004 -bor 0x0010  # NOSIZE | NOZORDER | NOACTIVATE

function Move-To([int]$x, [int]$y) {
    [Win32.W]::SetWindowPos($hwnd, [IntPtr]::Zero, $x, $y, 0, 0, $flags) | Out-Null
}

# 演出一开始先把窗口摆到屏幕正中；之后抖动都从这个位置出发
$startX = [int](($work.Left + $work.Right - $width) / 2)
$startY = [int](($work.Top + $work.Bottom - $height) / 2)
Move-To $startX $startY

$running = $true
while ($running) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    switch ($line.Trim()) {
        'jitter' {
            # 每一跳都从原始位置出发，跳完一定回到原位，窗口不会一路飘走
            $dx = Get-Random -Minimum -60 -Maximum 61
            $dy = Get-Random -Minimum -40 -Maximum 41
            $x = [Math]::Min([Math]::Max($startX + $dx, $work.Left), $work.Right - $width)
            $y = [Math]::Min([Math]::Max($startY + $dy, $work.Top), $work.Bottom - $height)
            Move-To ([int]$x) ([int]$y)
            Start-Sleep -Milliseconds 40
            Move-To $startX $startY
        }
        'restore' { Move-To $startX $startY }
        'stop' { $running = $false }
    }
}
Move-To $startX $startY
