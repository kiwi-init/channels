param([Parameter(Mandatory = $true)][string]$Setup, [Parameter(Mandatory = $true)][string]$Results)
$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force $Results | Out-Null
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace Kiwi {
  [StructLayout(LayoutKind.Sequential)] public struct Key { public Guid Set; public uint Id; }
  [StructLayout(LayoutKind.Sequential)] public struct Value { public ushort Type; public ushort A, B, C; public IntPtr Data; public IntPtr More; }
  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IStore { void GetCount(out uint n); void GetAt(uint i, out Key k); void GetValue(ref Key k, out Value v); void SetValue(ref Key k, ref Value v); void Commit(); }
  public static class Probe {
    [DllImport("shell32.dll", PreserveSig = false)] static extern void SHGetPropertyStoreForWindow(IntPtr h, ref Guid i, out IStore s);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)] public static extern void SHChangeNotify(int e, uint f, string a, IntPtr b);
    public static string Read(IntPtr window, uint id) {
      var i = typeof(IStore).GUID; IStore s; SHGetPropertyStoreForWindow(window, ref i, out s);
      var k = new Key { Set = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), Id = id }; Value v; s.GetValue(ref k, out v);
      return v.Type == 31 ? Marshal.PtrToStringUni(v.Data) : "";
    }
    public static double[] Nearest(byte[] screen, int width, int height, int strip, byte[] want, int size) {
      int counted = 0;
      for (int p = 0; p < size * size; p++) if (want[p * 4 + 3] == 255) counted += 3;
      double best = double.MaxValue; int left = 0, top = 0;
      for (int y = height - strip; y + size <= height; y++) for (int x = 0; x + size <= width; x++) {
        double sum = 0;
        for (int j = 0; j < size && sum < best; j++) for (int i = 0; i < size; i++) {
          int w = (j * size + i) * 4, s = ((y + j) * width + x + i) * 4;
          if (want[w + 3] != 255) continue;
          for (int c = 0; c < 3; c++) { double d = screen[s + c] - want[w + c]; sum += d * d; }
        }
        if (sum < best) { best = sum; left = x; top = y; }
      }
      return new double[] { Math.Sqrt(best / counted), left, top };
    }
  }
}
'@
$tints = [ordered]@{
  magenta = @(255, 0, 255); cyan = @(0, 200, 255); orange = @(255, 140, 0); green = @(0, 220, 0); yellow = @(255, 230, 0)
  violet = @(140, 0, 255); red = @(255, 0, 0); pink = @(255, 120, 180); teal = @(0, 160, 140)
}
function Get-Pixels($Bitmap) {
  $data = $Bitmap.LockBits((New-Object System.Drawing.Rectangle 0, 0, $Bitmap.Width, $Bitmap.Height), [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $bytes = New-Object byte[] ($data.Stride * $Bitmap.Height)
  [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $bytes.Length)
  $Bitmap.UnlockBits($data)
  , $bytes
}
function New-Plain([int]$Size, [int[]]$Tint) {
  $bitmap = New-Object System.Drawing.Bitmap $Size, $Size
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.Clear([System.Drawing.Color]::FromArgb(255, $Tint[0], $Tint[1], $Tint[2]))
  $graphics.Dispose()
  $bitmap
}
function New-PlainIcon([string]$File, [int[]]$Tint) {
  $sizes = 16, 32, 48, 256
  $images = @($sizes | ForEach-Object {
    $bitmap = New-Plain $_ $Tint
    $bytes = New-Object System.IO.MemoryStream
    $bitmap.Save($bytes, [System.Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()
    , $bytes.ToArray()
  })
  $whole = New-Object System.IO.MemoryStream
  $writer = New-Object System.IO.BinaryWriter $whole
  $writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]$sizes.Count)
  $at = 6 + 16 * $sizes.Count
  for ($i = 0; $i -lt $sizes.Count; $i++) {
    $writer.Write([byte]($sizes[$i] % 256)); $writer.Write([byte]($sizes[$i] % 256)); $writer.Write([byte]0); $writer.Write([byte]0)
    $writer.Write([uint16]1); $writer.Write([uint16]32); $writer.Write([uint32]$images[$i].Length); $writer.Write([uint32]$at)
    $at += $images[$i].Length
  }
  foreach ($image in $images) { $writer.Write([byte[]]$image) }
  $writer.Flush()
  [System.IO.File]::WriteAllBytes($File, $whole.ToArray())
}
function Get-Name([string]$File) { if (Test-Path -LiteralPath $File) { (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLower().Substring(0, 12) } else { "" } }
$root = Join-Path $env:LOCALAPPDATA "com.kiwiinit.channels\stable"
$launcher = Join-Path $root "app\bin\launcher.exe"
$bundled = Join-Path $root "app\Resources\app\assets\channels.ico"
$shortcut = Join-Path ([Environment]::GetFolderPath("Programs")) "Channels.lnk"
$mainLog = Join-Path $root "main.log"
$wanted = [ordered]@{}
$real = New-Object System.Drawing.Bitmap ((Resolve-Path (Join-Path $PSScriptRoot "../build/icons-windows/24x24.png")).Path)
$wanted["channels"] = Get-Pixels $real
$real.Dispose()
$called = @{}
foreach ($tint in $tints.Keys) {
  $small = New-Plain 24 $tints[$tint]
  $wanted[$tint] = Get-Pixels $small
  $small.Dispose()
  $file = Join-Path $Results "$tint.ico"
  New-PlainIcon $file $tints[$tint]
  $called[(Get-Name $file)] = $tint
}
function Get-Called([string]$Text) { if ($Text -match "channels-([0-9a-f]{12})\.ico") { if ($called[$Matches[1]]) { $called[$Matches[1]] } else { "channels" } } elseif ($Text) { "another file" } else { "none" } }
function Find-Window { Get-Process | Where-Object { $_.MainWindowTitle -eq "Channels" } | Select-Object -First 1 }
function Get-Ours { Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) } }
function Stop-App {
  Get-Ours | Stop-Process -Force -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 40 -and (Get-Ours); $i++) { Start-Sleep -Milliseconds 250 }
}
function Start-App([string]$Way) {
  $env:CHANNELS_ICON_PROBE = $Way
  Start-Process -FilePath $launcher -WorkingDirectory (Split-Path $launcher) | Out-Null
  for ($i = 0; $i -lt 180 -and -not (Find-Window); $i++) { Start-Sleep -Milliseconds 250 }
  if (-not (Find-Window)) { throw "no window titled Channels within 45 s" }
  $script:opened = Get-Date
}
$script:looks = 0
$script:lines = @()
function Look([string]$What, [string]$Wants, [double]$After) {
  $wait = $After - ((Get-Date) - $script:opened).TotalSeconds
  if ($wait -gt 0) { Start-Sleep -Milliseconds ([int]($wait * 1000)) }
  $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $screen = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
  $graphics = [System.Drawing.Graphics]::FromImage($screen)
  $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
  $graphics.Dispose()
  $script:looks++
  $screen.Save((Join-Path $Results ("{0:d2}.png" -f $script:looks)), [System.Drawing.Imaging.ImageFormat]::Png)
  $pixels = Get-Pixels $screen
  $shows = "nothing known"; $off = 12.0; $place = ""
  foreach ($name in $wanted.Keys) {
    $found = [Kiwi.Probe]::Nearest($pixels, $screen.Width, $screen.Height, 48, $wanted[$name], 24)
    if ($found[0] -lt $off) { $off = $found[0]; $shows = $name; $place = "$($found[1]),$($found[2])" }
  }
  $screen.Dispose()
  $window = Find-Window
  $says = if ($window) { Get-Called ([Kiwi.Probe]::Read($window.MainWindowHandle, 3)) } else { "no window" }
  $link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
  $kept = @(Get-ChildItem -LiteralPath (Join-Path $root "icons") -ErrorAction SilentlyContinue | ForEach-Object { Get-Called $_.Name }) -join ","
  $line = "look {0:d2}: {1}, {2} s after the window: taskbar shows {3} ({4:n1}) at {5}; wanted {6}: {7}; shortcut's icon: {8}; window's icon when pinned: {9}; the app's folder has: {10}; kept: {11}" -f $script:looks, $What, $After, $shows, $off, $place, $Wants, $(if ($shows -eq $Wants) { "YES" } else { "NO" }), (Get-Called $link.IconLocation), $says, $(if ($called[(Get-Name $bundled)]) { $called[(Get-Name $bundled)] } else { "channels" }), $kept
  $script:lines += $line
  Write-Output $line
}
function Watch([string]$What, [string]$Wants) {
  foreach ($after in 2, 6, 12) { Look $What $Wants $after }
  Get-Content -LiteralPath $mainLog -Tail 40 -ErrorAction SilentlyContinue | Where-Object { $_ -match "probe|Error|refused" } | Select-Object -Last 6 | ForEach-Object { Write-Output "  main.log: $_" }
}
function Step([string]$What, [string]$Tint, [string]$Way) {
  Stop-App
  Copy-Item -LiteralPath (Join-Path $Results "$Tint.ico") -Destination $bundled -Force
  Start-App $Way
  Watch "$What ($Tint)" $Tint
}
$stage = Join-Path $Results "setup"
Expand-Archive -LiteralPath $Setup -DestinationPath $stage
$env:ELECTROBUN_INSTALLER_UI_AUTOCLOSE = "1"
$installer = Start-Process -FilePath (Join-Path $stage "Channels-Setup.exe") -WorkingDirectory $stage -PassThru
for ($i = 0; $i -lt 240 -and -not (Test-Path -LiteralPath $launcher); $i++) { Start-Sleep -Milliseconds 500 }
if (-not (Test-Path -LiteralPath $launcher)) { throw "Channels-Setup.exe didn't install $launcher within 120 s" }
$installer | Wait-Process -Timeout 120 -ErrorAction SilentlyContinue
Remove-Item Env:ELECTROBUN_INSTALLER_UI_AUTOCLOSE
Start-Sleep -Seconds 10
Stop-App
Start-App "a"
Watch "as installed" "channels"
Step "A, as the app is today" "magenta" "a"
Stop-App; Start-App "a"; Watch "E, the same version opened a second time (magenta)" "magenta"
Step "B, Windows told with FLUSH" "cyan" "b"
Step "C, FLUSH and 2 s before the window shows" "orange" "c:2000"
Step "D, shortcut changed before the window gets its identity" "green" "d"
Step "G, the window taken off the taskbar and put back 3 s later" "yellow" "g:3000"
Step "H, the window's identity changed and put back 3 s later" "violet" "h:3000"
Step "J, the window taken off the taskbar and put back 1 s later" "pink" "g:1000"
Stop-App
$red = Join-Path $Results "red.ico"
Copy-Item -LiteralPath $red -Destination $bundled -Force
$kept = Join-Path $root ("icons\channels-" + (Get-Name $red) + ".ico")
Copy-Item -LiteralPath $red -Destination $kept -Force
$link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut); $link.IconLocation = "$kept,0"; $link.Save()
[Kiwi.Probe]::SHChangeNotify(0x2000, 0x1005, $shortcut, [IntPtr]::Zero)
Start-App "a"
Watch "F, shortcut changed with the app closed, then opened (red)" "red"
Stop-App; Start-App "a"; Watch "F again, opened a second time (red)" "red"
Stop-App
Write-Output "---- summary"
$script:lines | ForEach-Object { Write-Output (($_ -split "; shortcut's icon")[0]) }
