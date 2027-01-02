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
  $file = Join-Path $PSScriptRoot "../build/icons-windows/${size}x${size}.png"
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
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace Kiwi {
  [StructLayout(LayoutKind.Sequential)] public struct Key { public Guid Set; public uint Id; }
  [StructLayout(LayoutKind.Sequential)] public struct Value { public ushort Type; public ushort A, B, C; public IntPtr Data; public IntPtr More; }
  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IStore { void GetCount(out uint n); void GetAt(uint i, out Key k); void GetValue(ref Key k, out Value v); void SetValue(ref Key k, ref Value v); void Commit(); }
  public static class Window {
    [DllImport("shell32.dll", PreserveSig = false)] static extern void SHGetPropertyStoreForWindow(IntPtr h, ref Guid i, out IStore s);
    public static string Read(IntPtr window, uint id) {
      var i = typeof(IStore).GUID; IStore s; SHGetPropertyStoreForWindow(window, ref i, out s);
      var k = new Key { Set = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), Id = id }; Value v; s.GetValue(ref k, out v);
      return v.Type == 31 ? Marshal.PtrToStringUni(v.Data) : "";
    }
  }
}
'@
$appId = "com.kiwiinit.channels"
if ($win) {
  foreach ($want in @(@("identity", 5, $appId), @("command to open it again", 2, "`"$launcher`""), @("name", 4, "Channels"), @("icon when pinned", 3, "$launcher,0"))) {
    $has = [Kiwi.Window]::Read($win.MainWindowHandle, $want[1])
    Write-Output "the window's $($want[0]): '$has'"
    if ($has -ne $want[2]) { $problems += "the window's $($want[0]) is '$has', not '$($want[2])'" }
  }
  $app = $null
  for ($i = 0; $i -lt 60 -and -not $app; $i++) {
    $app = (New-Object -ComObject Shell.Application).NameSpace("shell:AppsFolder").Items() | Where-Object { $_.Path -eq $appId } | Select-Object -First 1
    if (-not $app) { Start-Sleep -Milliseconds 500 }
  }
  if ($app) { Write-Output "the Start menu's app with that identity: $($app.Name)" } else { $problems += "no app in the Start menu has the identity $appId, so another taskbar can't tell the window is Channels" }
  $link = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath("Programs")) "Channels.lnk"))
  Write-Output "the Start menu shortcut opens $($link.TargetPath) with the icon $($link.IconLocation)"
  if ($link.TargetPath -ne $launcher) { $problems += "the Start menu shortcut opens '$($link.TargetPath)', not $launcher" }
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
