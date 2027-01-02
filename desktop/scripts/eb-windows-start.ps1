param([Parameter(Mandatory = $true)][string]$Setup, [string]$Shot = "")
$ErrorActionPreference = "Stop"
$stage = Join-Path $env:RUNNER_TEMP ("channels-setup-" + [guid]::NewGuid())
Expand-Archive -LiteralPath $Setup -DestinationPath $stage
$root = Join-Path $env:LOCALAPPDATA "com.kiwiinit.channels\stable"
$launcher = Join-Path $root "app\bin\launcher.exe"
$env:ELECTROBUN_INSTALLER_UI_AUTOCLOSE = "1"
$setupExe = Join-Path $stage "Channels-Setup.exe"
$installer = Start-Process -FilePath $setupExe -WorkingDirectory $stage -PassThru
$problems = @()
for ($i = 0; $i -lt 240 -and -not (Test-Path -LiteralPath $launcher); $i++) { Start-Sleep -Milliseconds 500 }
if (-not (Test-Path -LiteralPath $launcher)) { $problems += "Channels-Setup.exe didn't install $launcher within 120 s" } else { Write-Output "installed: $launcher" }
$installer | Wait-Process -Timeout 120 -ErrorAction SilentlyContinue
Remove-Item Env:ELECTROBUN_INSTALLER_UI_AUTOCLOSE
$find = { Get-Process | Where-Object { $_.MainWindowTitle -eq "Channels" } | Select-Object -First 1 }
$ours = { Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) } }
$win = & $find
if (-not $win -and (& $ours)) { Write-Output "the installer opened the app; waiting for its window" }
elseif (-not $win -and (Test-Path -LiteralPath $launcher)) {
  Write-Output "the installer didn't open the app; starting it"
  $env:ELECTROBUN_CONSOLE = "1"
  Start-Process -FilePath $launcher -WorkingDirectory (Split-Path $launcher) -RedirectStandardOutput (Join-Path $stage "app.out") -RedirectStandardError (Join-Path $stage "app.err") | Out-Null
}
for ($i = 0; $i -lt 90 -and -not $win; $i++) { Start-Sleep -Milliseconds 500; $win = & $find }
if (-not $win) { $problems += "no window titled Channels within 45 s" } else { Write-Output "window: $($win.ProcessName) pid $($win.Id) titled $($win.MainWindowTitle)" }
$mainLog = Join-Path $root "main.log"
$startup = $null
for ($i = 0; $i -lt 60 -and ($i -lt 16 -or ($win -and -not $startup)); $i++) {
  Start-Sleep -Milliseconds 500
  $startup = Select-String -LiteralPath $mainLog -Pattern "startup, ms since Bun started" -ErrorAction SilentlyContinue | Select-Object -Last 1
}
if ($win -and -not (Get-Process -Id $win.Id -ErrorAction SilentlyContinue)) { $problems += "the window's process quit within $([math]::Round($i / 2)) s" }
if ($startup) { Write-Output $startup.Line } else { Write-Output "no startup line in $mainLog yet" }
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace Kiwi -Name Icons -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr SendMessageTimeoutW(IntPtr h, uint m, IntPtr w, IntPtr l, uint f, uint ms, out IntPtr r);'
function Get-Drawn([scriptblock]$Draw, [int]$Size) {
  $bitmap = New-Object System.Drawing.Bitmap $Size, $Size
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.Clear([System.Drawing.Color]::Gray)
  & $Draw $graphics
  $graphics.Dispose()
  $bitmap
}
function Test-Icon([string]$What, $Icon) {
  if (-not $Icon) { return "$What has no icon" }
  $size = $Icon.Width
  $file = Join-Path $PSScriptRoot "../build/icons-dark/${size}x${size}.png"
  if (-not (Test-Path -LiteralPath $file)) { return "$What has an icon of $size pixels, and there is no $file to compare it with" }
  $picture = [System.Drawing.Image]::FromFile((Resolve-Path $file))
  $area = New-Object System.Drawing.Rectangle 0, 0, $size, $size
  $want = Get-Drawn { param($g) $g.DrawImage($picture, $area) } $size
  $got = Get-Drawn { param($g) $g.DrawIcon($Icon, $area) } $size
  $sum = 0
  for ($x = 0; $x -lt $size; $x++) { for ($y = 0; $y -lt $size; $y++) {
    $a = $want.GetPixel($x, $y); $b = $got.GetPixel($x, $y)
    $sum += [math]::Abs($a.R - $b.R) + [math]::Abs($a.G - $b.G) + [math]::Abs($a.B - $b.B)
  } }
  $off = [math]::Round($sum / ($size * $size * 3), 1)
  Write-Host "icon: $What, $size pixels, differs from Channels' by $off of 255"
  if ($off -gt 8) { return "$What doesn't have the Channels icon: it differs by $off of 255" }
}
if (Test-Path -LiteralPath $launcher) { $problems += @(Test-Icon "launcher.exe" ([System.Drawing.Icon]::ExtractAssociatedIcon($launcher))) }
if ($win) {
  foreach ($kind in @(@("the window's title bar", 0), @("the window on the taskbar", 1))) {
    $handle = [IntPtr]::Zero
    [Kiwi.Icons]::SendMessageTimeoutW($win.MainWindowHandle, 0x7F, [IntPtr]$kind[1], [IntPtr]::Zero, 2, 5000, [ref]$handle) | Out-Null
    $problems += @(Test-Icon $kind[0] $(if ($handle -ne [IntPtr]::Zero) { [System.Drawing.Icon]::FromHandle($handle) }))
  }
}
$signature = (Get-AuthenticodeSignature -LiteralPath (Join-Path $root "app\bin\bun.exe")).Status
Write-Output "bun.exe's signature: $signature"
if ($signature -ne "Valid") { $problems += "bun.exe's signature is $signature, not Valid" }
if ($Shot) {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
  $bmp.Save($Shot, [System.Drawing.Imaging.ImageFormat]::Png)
  Write-Output "screenshot: $Shot"
}
Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Write-Output "process: $($_.ProcessName) pid $($_.Id) window $($_.MainWindowHandle) titled '$($_.MainWindowTitle)'" }
$logs = @(@($root, (Join-Path $env:APPDATA "com.kiwiinit.channels"), (Join-Path $env:LOCALAPPDATA "com.kiwiinit.channels")) | Where-Object { Test-Path -LiteralPath $_ } | ForEach-Object { Get-ChildItem -LiteralPath $_ -Recurse -Include *.log -ErrorAction SilentlyContinue } | Sort-Object FullName -Unique)
@($logs) + @(Get-ChildItem -LiteralPath $stage -Include app.out, app.err -Recurse -ErrorAction SilentlyContinue) | ForEach-Object { Write-Output "--- $($_.FullName)"; Get-Content $_.FullName -Tail 80 }
Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue
if ($problems.Count) { $problems | ForEach-Object { Write-Output "problem: $_" }; exit 1 }
Write-Output "Channels installed, started on Windows and kept its window"
