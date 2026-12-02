param(
  [Parameter(Mandatory = $true)][string]$Path,
  [double]$Volume = 1.0
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[System.Threading.Thread]::CurrentThread.CurrentCulture = [Globalization.CultureInfo]::InvariantCulture

try {
  Add-Type -AssemblyName PresentationCore
  Add-Type -AssemblyName WindowsBase
  if (-not (Test-Path -LiteralPath $Path)) { throw "audio not found: $Path" }
} catch {
  Write-Output "ERROR $($_.Exception.Message)"
  exit 1
}

$state = @{ opened = $false; failed = $false; error = '' }
$player = New-Object System.Windows.Media.MediaPlayer
$player.Volume = [Math]::Max(0.0, [Math]::Min(1.0, $Volume))
$player.add_MediaOpened({ $state.opened = $true })
$player.add_MediaFailed({
  param($sender, $event)
  $state.failed = $true
  $state.error = "$($event.ErrorException)"
})

function Pump {
  [System.Windows.Threading.Dispatcher]::CurrentDispatcher.Invoke(
    [System.Action] { }, [System.Windows.Threading.DispatcherPriority]::Background)
}

try {
  $player.Open([uri]$Path)
} catch {
  Write-Output "ERROR $($_.Exception.Message)"
  exit 1
}

$timeout = [System.Diagnostics.Stopwatch]::StartNew()
while (-not $state.opened -and -not $state.failed -and $timeout.Elapsed.TotalSeconds -lt 20) {
  Pump
  Start-Sleep -Milliseconds 10
}
if ($state.failed) { Write-Output "ERROR $($state.error)"; exit 1 }
if (-not $state.opened) { Write-Output 'ERROR timeout opening media'; exit 1 }

$duration = $player.NaturalDuration.TimeSpan.TotalSeconds
Write-Output ("DURATION {0:F3}" -f $duration)

$player.Play()
Write-Output ("READY {0}" -f [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
[Console]::Out.Flush()

while ($true) {
  Pump
  $position = $player.Position.TotalSeconds
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  Write-Output ("POS {0} {1:F4}" -f $now, $position)
  if ($duration -gt 0 -and $position -ge ($duration - 0.05)) { break }
  Start-Sleep -Milliseconds 100
}

$player.Stop()
$player.Close()
Write-Output 'DONE'
