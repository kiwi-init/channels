param([string]$Setup, [string]$Out)
$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force $Out | Out-Null
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace Kiwi -Name Probe -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr SendMessageTimeoutW(IntPtr h, uint m, IntPtr w, IntPtr l, uint f, uint ms, out IntPtr r);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr LoadImageW(IntPtr i, string n, uint t, int w, int h, uint f);
[DllImport("shell32.dll", CharSet = CharSet.Unicode)] public static extern void SHChangeNotify(int e, uint f, string a, IntPtr b);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
'@
[Kiwi.Probe]::SetProcessDPIAware() | Out-Null
$sizes = 16, 20, 24, 32, 40, 48, 64, 96, 128, 256
$sources = @{ exe = 60; window = 140; link = 220 }
$ages = @{ old = 10; new = 130 }
foreach ($source in $sources.Keys) { foreach ($age in $ages.Keys) {
  $dir = Join-Path $Out "$source-$age"; New-Item -ItemType Directory -Force $dir | Out-Null
  for ($i = 0; $i -lt $sizes.Count; $i++) {
    $b = New-Object System.Drawing.Bitmap $sizes[$i], $sizes[$i]; $g = [System.Drawing.Graphics]::FromImage($b)
    $g.Clear([System.Drawing.Color]::FromArgb(255, $sources[$source], 20 + 22 * $i, $ages[$age])); $g.Dispose()
    $b.Save((Join-Path $dir "$($sizes[$i])x$($sizes[$i]).png"), [System.Drawing.Imaging.ImageFormat]::Png); $b.Dispose()
  }
} }
function Put([string]$Set, [string]$Kind, [string]$File) { bun (Join-Path $PSScriptRoot "probe-icon.ts") (Join-Path $Out $Set) $Kind $File; if ($LASTEXITCODE) { throw "couldn't write $Set into $File" } }
$shots = 0
function Look([string]$What) {
  Start-Sleep -Seconds 4
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $s = New-Object System.Drawing.Bitmap $b.Width, $b.Height; $g = [System.Drawing.Graphics]::FromImage($s)
  $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size); $g.Dispose()
  $script:shots++; $s.Save((Join-Path $Out ("{0:d2}.png" -f $script:shots)))
  $seen = @{}
  for ($y = $b.Height - 48; $y -lt $b.Height; $y++) { for ($x = 0; $x -lt $b.Width; $x++) {
    $p = $s.GetPixel($x, $y)
    foreach ($source in $sources.Keys) { if ([math]::Abs($p.R - $sources[$source]) -gt 5) { continue }
      foreach ($age in $ages.Keys) { if ([math]::Abs($p.B - $ages[$age]) -gt 5) { continue }
        $i = [math]::Round(($p.G - 20) / 22)
        if ($i -ge 0 -and $i -lt $sizes.Count -and [math]::Abs($p.G - 20 - 22 * $i) -le 5) { $seen["$source-$age $($sizes[$i])px"]++ }
    } }
  } }
  $s.Dispose()
  $top = $seen.GetEnumerator() | Where-Object { $_.Value -ge 60 } | Sort-Object Value -Descending | ForEach-Object { "$($_.Key) ($($_.Value) pixels)" }
  Write-Output ("look {0:d2}: {1}: {2}" -f $script:shots, $What, $(if ($top) { $top -join ", " } else { "none of the test icons" }))
}
$root = Join-Path $env:LOCALAPPDATA "com.kiwiinit.channels\stable"
$bin = Join-Path $root "app\bin"; $launcher = Join-Path $bin "launcher.exe"
function Stop-App { Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 3 }
function Find-Window { Get-Process | Where-Object { $_.MainWindowTitle -eq "Channels" } | Select-Object -First 1 }
function Start-App { Start-Process -FilePath $launcher -WorkingDirectory $bin | Out-Null; for ($i = 0; $i -lt 90 -and -not (Find-Window); $i++) { Start-Sleep -Milliseconds 500 }; if (-not (Find-Window)) { throw "no window" }; Start-Sleep -Seconds 5 }
function Tell([int]$Event, [string[]]$Files) { if ($Files) { foreach ($f in $Files) { [Kiwi.Probe]::SHChangeNotify($Event, 0x1005, $f, [IntPtr]::Zero) } } else { [Kiwi.Probe]::SHChangeNotify($Event, 0x1000, $null, [IntPtr]::Zero) } }
function Set-Link([string]$Icon) { $l = (New-Object -ComObject WScript.Shell).CreateShortcut($link); $l.IconLocation = $Icon; $l.Save() }
$stage = Join-Path $Out "setup"; Expand-Archive -LiteralPath $Setup -DestinationPath $stage
$env:ELECTROBUN_INSTALLER_UI_AUTOCLOSE = "1"
$installer = Start-Process -FilePath (Join-Path $stage "Channels-Setup.exe") -WorkingDirectory $stage -PassThru
for ($i = 0; $i -lt 240 -and -not (Test-Path -LiteralPath $launcher); $i++) { Start-Sleep -Milliseconds 500 }
$installer | Wait-Process -Timeout 120 -ErrorAction SilentlyContinue
Start-Sleep -Seconds 10
$link = Join-Path ([Environment]::GetFolderPath("Programs")) "Channels.lnk"
if (-not (Find-Window)) { Start-App }
$ico = (Get-ChildItem -LiteralPath (Join-Path $root "app") -Recurse -Filter channels.ico | Select-Object -First 1).FullName
Write-Output "icon file: $ico; shortcut: $((New-Object -ComObject WScript.Shell).CreateShortcut($link).IconLocation)"
Look "the app as installed"
Stop-App; Put "exe-old" exe $launcher; Put "window-old" ico $ico; Start-App
Look "both icons swapped to old, app started again, Windows told nothing"
Tell 0x2000 @($launcher, $link); Look "after UPDATEITEM for the launcher and the shortcut"
Stop-App; Start-App; Look "after the app starts again"
Tell 0x08000000 @(); Look "after ASSOCCHANGED"
Stop-App; Start-App; Look "after the app starts again"
Stop-App; Put "exe-new" exe $launcher; Put "window-new" ico $ico; Start-App
Look "both icons swapped to new, app started again, Windows told nothing"
Tell 0x2000 @($launcher, $link); Look "after UPDATEITEM"
Stop-App; Start-App; Look "after the app starts again"
$other = Join-Path $root "app\bin\channels-link.ico"; Put "link-old" ico $other; Set-Link "$other,0"
Look "shortcut's icon at another path, Windows told nothing"
Tell 0x2000 @($link); Look "after UPDATEITEM for the shortcut"
Stop-App; Start-App; Look "after the app starts again"
$h = [Kiwi.Probe]::LoadImageW([IntPtr]::Zero, (Join-Path $other "..\channels-link.ico"), 1, 24, 24, 0x10); $r = [IntPtr]::Zero
Write-Output "a 24 px icon handle: $h"
[Kiwi.Probe]::SendMessageTimeoutW((Find-Window).MainWindowHandle, 0x80, [IntPtr]1, $h, 2, 5000, [ref]$r) | Out-Null
Look "the window's big icon is the 24 px one (link colours)"
Stop-App
