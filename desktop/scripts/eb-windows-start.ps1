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
$bundled = Join-Path $root "app\Resources\app\assets\channels.ico"
$icon = if (Test-Path -LiteralPath $bundled) { Join-Path $root ("icons\channels-" + (Get-FileHash -LiteralPath $bundled -Algorithm SHA256).Hash.ToLower().Substring(0, 12) + ".ico") } else { "" }
if (-not $icon) { $problems += "the app has no $bundled" } elseif (-not (Test-Path -LiteralPath $icon)) { $problems += "the app didn't keep its icon as $icon, the name that changes when the icon does" }
if ($win) {
  foreach ($want in @(@("identity", 5, $appId), @("command to open it again", 2, "`"$launcher`""), @("name", 4, "Channels"), @("icon when pinned", 3, "$icon,0"))) {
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
  if ($link.IconLocation -ne "$icon,0") { $problems += "the Start menu shortcut has the icon '$($link.IconLocation)', not $icon,0: the taskbar draws the shortcut's icon, and keeps an old one until its file has another name" }
}
$signature = (Get-AuthenticodeSignature -LiteralPath (Join-Path $root "app\bin\bun.exe")).Status
Write-Output "bun.exe's signature: $signature"
if ($signature -ne "Valid") { $problems += "bun.exe's signature is $signature, not Valid" }
Add-Type -TypeDefinition @'
using System;
namespace Kiwi {
  public static class Taskbar {
    public static double[] Nearest(byte[] screen, int width, int height, int strip, byte[] want, int size) {
      double best = double.MaxValue; int left = 0, top = 0;
      for (int y = height - strip; y + size <= height; y++) for (int x = 0; x + size <= width; x++) {
        double sum = 0; int n = 0;
        for (int j = 0; j < size; j++) for (int i = 0; i < size; i++) {
          int w = (j * size + i) * 4, s = ((y + j) * width + x + i) * 4;
          if (want[w + 3] != 255) continue;
          for (int c = 0; c < 3; c++) { double d = screen[s + c] - want[w + c]; sum += d * d; }
          n += 3;
        }
        double off = Math.Sqrt(sum / n);
        if (off < best) { best = off; left = x; top = y; }
      }
      return new double[] { best, left, top };
    }
  }
}
'@
function Get-Pixels($Bitmap) {
  $data = $Bitmap.LockBits((New-Object System.Drawing.Rectangle 0, 0, $Bitmap.Width, $Bitmap.Height), [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $bytes = New-Object byte[] ($data.Stride * $Bitmap.Height)
  [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $bytes.Length)
  $Bitmap.UnlockBits($data)
  , $bytes
}
function Get-Screen {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
  $g.Dispose()
  $bmp
}
function Test-Taskbar($Screen, [string]$File) {
  $picture = New-Object System.Drawing.Bitmap ((Resolve-Path $File).Path)
  $found = [Kiwi.Taskbar]::Nearest((Get-Pixels $Screen), $Screen.Width, $Screen.Height, 48, (Get-Pixels $picture), $picture.Width)
  $picture.Dispose()
  , $found
}
function Wait-Taskbar([string]$File, [double]$Within) {
  for ($i = 0; $i -lt 20; $i++) {
    if ($script:screen) { $script:screen.Dispose() }
    $script:screen = Get-Screen
    $found = Test-Taskbar $script:screen $File
    if ($found[0] -le $Within) { break }
    Start-Sleep -Milliseconds 500
  }
  , $found
}
function New-PlainIcon([string]$File, [string]$Picture, [System.Drawing.Color]$Tint) {
  $sizes = 16, 32, 48, 256
  $plain = { param($size)
    $bitmap = New-Object System.Drawing.Bitmap $size, $size
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.Clear($Tint)
    $graphics.Dispose()
    $bitmap
  }
  $images = @($sizes | ForEach-Object {
    $bitmap = & $plain $_
    $bytes = New-Object System.IO.MemoryStream
    $bitmap.Save($bytes, [System.Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()
    , $bytes.ToArray()
  })
  $out = New-Object System.IO.MemoryStream
  $writer = New-Object System.IO.BinaryWriter $out
  $writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]$sizes.Count)
  $at = 6 + 16 * $sizes.Count
  for ($i = 0; $i -lt $sizes.Count; $i++) {
    $writer.Write([byte]($sizes[$i] % 256)); $writer.Write([byte]($sizes[$i] % 256)); $writer.Write([byte]0); $writer.Write([byte]0)
    $writer.Write([uint16]1); $writer.Write([uint16]32); $writer.Write([uint32]$images[$i].Length); $writer.Write([uint32]$at)
    $at += $images[$i].Length
  }
  foreach ($image in $images) { $writer.Write([byte[]]$image) }
  $writer.Flush()
  [System.IO.File]::WriteAllBytes($File, $out.ToArray())
  $small = & $plain 24
  $small.Save($Picture, [System.Drawing.Imaging.ImageFormat]::Png)
  $small.Dispose()
}
function Open-With([string]$Icon) {
  & $ours | Stop-Process -Force -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 40 -and (& $ours); $i++) { Start-Sleep -Milliseconds 250 }
  Copy-Item -LiteralPath $Icon -Destination $bundled -Force
  Start-Process -FilePath $launcher -WorkingDirectory (Split-Path $launcher) | Out-Null
  $window = $null
  for ($i = 0; $i -lt 90 -and -not $window; $i++) { Start-Sleep -Milliseconds 500; $window = & $find }
  $window
}
$script:screen = $null
$found = $null
$shown = Join-Path $PSScriptRoot "../build/icons-windows/24x24.png"
if ($win) {
  $found = Wait-Taskbar $shown 3
  Write-Output ("icon: the taskbar, 24 pixels at {0},{1}, differs from the original reduced to 24 by {2:n1} of 255" -f $found[1], $found[2], $found[0])
  if ($found[0] -gt 3) { $problems += ("the taskbar doesn't show the Channels icon as the original reduced to 24 pixels: its nearest 24 pixels differ by {0:n1} of 255" -f $found[0]) }
}
if ($Shot) {
  if (-not $script:screen) { $script:screen = Get-Screen }
  $script:screen.Save($Shot, [System.Drawing.Imaging.ImageFormat]::Png)
  Write-Output "screenshot: $Shot"
}
function Get-LinkIcon { (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath("Programs")) "Channels.lnk")).IconLocation }
function Save-Shot([string]$Named) {
  if (-not $Shot -or -not $script:screen) { return }
  $file = Join-Path (Split-Path $Shot) ([System.IO.Path]::GetFileNameWithoutExtension($Shot) + "-$Named.png")
  $script:screen.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  Write-Output "screenshot: $file"
}
if ($found -and $found[0] -le 3 -and $icon) {
  $kept = Join-Path $stage "channels.ico"
  Copy-Item -LiteralPath $bundled -Destination $kept
  foreach ($tint in "Magenta", "Cyan", "Orange") {
    $other = Join-Path $stage "$tint.ico"
    $otherShown = Join-Path $stage "$tint-24.png"
    New-PlainIcon $other $otherShown ([System.Drawing.Color]::$tint)
    $win = Open-With $other
    $before = Wait-Taskbar $otherShown 8
    Write-Output ("icon: as a version with a $tint icon, the taskbar shows that icon within {0:n1} of 255; the Start menu shortcut has the icon {1}" -f $before[0], (Get-LinkIcon))
    Save-Shot "as-$tint"
    if (-not $win) { $problems += "no window titled Channels within 45 s of opening a version with a $tint icon" }
    elseif ($before[0] -gt 8) { $problems += ("a version with a $tint icon didn't get it onto the taskbar: the nearest 24 pixels differ from it by {0:n1} of 255" -f $before[0]) }
    $win = Open-With $kept
    $after = Wait-Taskbar $shown 3
    Write-Output ("icon: after the update from the $tint version to this one, the taskbar differs from the original reduced to 24 by {0:n1} of 255; the Start menu shortcut has the icon {1}" -f $after[0], (Get-LinkIcon))
    Save-Shot "after-$tint"
    if (-not $win) { $problems += "no window titled Channels within 45 s of opening the app after the update from the $tint version" }
    elseif ($after[0] -gt 3) { $problems += ("after an update the taskbar kept the icon of the $tint version before: its nearest 24 pixels differ from this version's by {0:n1} of 255" -f $after[0]) }
    if ((Get-LinkIcon) -ne "$icon,0") { $problems += "after the update from the $tint version the Start menu shortcut has the icon '$(Get-LinkIcon)', not $icon,0" }
  }
}
Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Write-Output "process: $($_.ProcessName) pid $($_.Id) window $($_.MainWindowHandle) titled '$($_.MainWindowTitle)'" }
$logs = @(@($root, (Join-Path $env:APPDATA "com.kiwiinit.channels"), (Join-Path $env:LOCALAPPDATA "com.kiwiinit.channels")) | Where-Object { Test-Path -LiteralPath $_ } | ForEach-Object { Get-ChildItem -LiteralPath $_ -Recurse -Include *.log -ErrorAction SilentlyContinue } | Sort-Object FullName -Unique)
@($logs) + @(Get-ChildItem -LiteralPath $stage -Include app.out, app.err -Recurse -ErrorAction SilentlyContinue) | ForEach-Object { Write-Output "--- $($_.FullName)"; Get-Content $_.FullName -Tail 80 }
Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue
if ($problems.Count) { $problems | ForEach-Object { Write-Output "problem: $_" }; exit 1 }
Write-Output "Channels installed, started on Windows and kept its window"
