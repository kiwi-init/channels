param([Parameter(Mandatory = $true)][string]$Setup, [string]$Shot = "")
$ErrorActionPreference = "Stop"
$stage = Join-Path $env:RUNNER_TEMP ("channels-setup-" + [guid]::NewGuid())
Expand-Archive -LiteralPath $Setup -DestinationPath $stage
$root = Join-Path $env:LOCALAPPDATA "com.kiwiinit.channels\stable"
$launcher = Join-Path $root "app\bin\launcher.exe"
$env:ELECTROBUN_INSTALLER_UI_AUTOCLOSE = "1"
$port = 9333
$flags = "HKLM:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments"
New-Item -Path $flags -Force | Out-Null
New-ItemProperty -Path $flags -Name "*" -Value "--remote-debugging-port=$port" -Force | Out-Null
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
if ($startup) { Write-Output $startup.Line; if ($startup.Line -notmatch "uiReady") { $problems += "the page never reached the app: no uiReady in the startup line" } } else { Write-Output "no startup line in $mainLog yet" }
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
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
namespace Kiwi {
  [StructLayout(LayoutKind.Sequential)] public struct Box { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct Spot { public int X, Y; }
  public static class Hands {
    [DllImport("user32.dll")] public static extern IntPtr GetMenu(IntPtr h);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetStyle(IntPtr h, int i);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Box r);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref Spot p);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int t, uint f);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint f, int x, int y, uint d, UIntPtr e);
    [DllImport("user32.dll")] static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowW(string c, string t);
    delegate bool Each(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, Each f, IntPtr l);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Box r);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
    public static string Page(IntPtr h) {
      string found = "";
      EnumChildWindows(h, (c, l) => {
        var name = new StringBuilder(64); GetClassNameW(c, name, 64);
        if (found == "" && name.ToString().StartsWith("Chrome_WidgetWin")) { var r = Rect(c); found = (r.Right - r.Left) + "x" + (r.Bottom - r.Top); }
        return true;
      }, IntPtr.Zero);
      return found;
    }
    public static string Client(IntPtr h) { Box r; GetClientRect(h, out r); return r.Right + "x" + r.Bottom; }
    public static Box Rect(IntPtr h) { Box r; GetWindowRect(h, out r); return r; }
    public static int PageTop(IntPtr h) { var p = new Spot(); ClientToScreen(h, ref p); return p.Y; }
    public static bool MenuOpen() { var h = FindWindowW("#32768", null); return h != IntPtr.Zero && IsWindowVisible(h); }
    static void Button(uint f) { mouse_event(f, 0, 0, 0, UIntPtr.Zero); }
    public static void Click(int x, int y, int times) {
      SetCursorPos(x, y); Thread.Sleep(150);
      for (int i = 0; i < times; i++) { Button(2); Thread.Sleep(30); Button(4); Thread.Sleep(60); }
    }
    public static void Drag(int x, int y, int dx, int dy) {
      SetCursorPos(x, y); Thread.Sleep(150); Button(2); Thread.Sleep(300);
      for (int i = 1; i <= 10; i++) { SetCursorPos(x + dx * i / 10, y + dy * i / 10); Thread.Sleep(40); }
      Thread.Sleep(150); Button(4);
    }
    public static void Rest(int x, int y) {
      SetCursorPos(x - 40, y + 60); Thread.Sleep(200);
      for (int i = 0; i < 20; i++) { mouse_event(1, 2, -3, 0, UIntPtr.Zero); Thread.Sleep(25); }
      SetCursorPos(x, y); Thread.Sleep(50);
      for (int i = 0; i < 6; i++) { mouse_event(1, i % 2 == 0 ? 1 : -1, 0, 0, UIntPtr.Zero); Thread.Sleep(120); }
    }
    public static void Press(params byte[] keys) {
      foreach (var k in keys) { keybd_event(k, 0, 0, UIntPtr.Zero); Thread.Sleep(40); }
      for (int i = keys.Length - 1; i >= 0; i--) { keybd_event(keys[i], 0, 2, UIntPtr.Zero); Thread.Sleep(40); }
    }
  }
}
'@
function Wait-For([scriptblock]$Ok, [int]$Tries = 20) {
  for ($n = 0; $n -lt $Tries; $n++) { if (& $Ok) { return $true }; Start-Sleep -Milliseconds 150 }
  $false
}
function Test-Hand([string]$What, [scriptblock]$Do, [scriptblock]$Ok) {
  for ($try = 1; $try -le 3; $try++) {
    [Kiwi.Hands]::ShowWindow($h, 9) | Out-Null
    [Kiwi.Hands]::SetWindowPos($h, [IntPtr](-1), 60, 80, 860, 560, 0x40) | Out-Null
    [Kiwi.Hands]::SetForegroundWindow($h) | Out-Null
    Start-Sleep -Milliseconds 500
    $script:was = [Kiwi.Hands]::Rect($h)
    & $Do
    if (Wait-For $Ok) { Write-Host "hand: $What works (try $try)"; return }
  }
  $r = [Kiwi.Hands]::Rect($h)
  Write-Host "hand: $What does NOT work; the window went from $($was.Left),$($was.Top),$($was.Right),$($was.Bottom) to $($r.Left),$($r.Top),$($r.Right),$($r.Bottom)"
  "$What doesn't work"
}
if ($win) {
  $h = $win.MainWindowHandle
  if ([Kiwi.Hands]::GetMenu($h) -ne [IntPtr]::Zero) { $problems += "the window has a menu bar" } else { Write-Output "the window has no menu bar" }
  $style = [Kiwi.Hands]::GetStyle($h, -16).ToInt64()
  Write-Output ("the window's style: 0x{0:X8}" -f $style)
  foreach ($box in @(@("maximize", 0x10000), @("minimize", 0x20000), @("system menu", 0x80000))) { if (-not ($style -band $box[1])) { $problems += "the window lacks the $($box[0]) style" } }
  $problems += @(Test-Hand "the page starting at the window's top" {} { [Kiwi.Hands]::PageTop($h) -eq [Kiwi.Hands]::Rect($h).Top })
  foreach ($size in @(@(700, 500), @(900, 620))) {
    $problems += @(Test-Hand "the page filling a window of $($size[0])x$($size[1])" { [Kiwi.Hands]::SetWindowPos($h, [IntPtr](-1), 60, 80, $size[0], $size[1], 0x40) | Out-Null } { [Kiwi.Hands]::Page($h) -eq [Kiwi.Hands]::Client($h) })
    Write-Output "the page is $([Kiwi.Hands]::Page($h)) in a client area of $([Kiwi.Hands]::Client($h))"
  }
  $problems += @(Test-Hand "dragging the top" { [Kiwi.Hands]::Drag($was.Left + 200, $was.Top + 22, 70, 50) } { $r = [Kiwi.Hands]::Rect($h); [math]::Abs($r.Left - $was.Left - 70) -le 12 -and [math]::Abs($r.Top - $was.Top - 50) -le 12 })
  $problems += @(Test-Hand "a double click on the top" { [Kiwi.Hands]::Click($was.Left + 200, $was.Top + 22, 2) } { [Kiwi.Hands]::IsZoomed($h) })
  $problems += @(Test-Hand "dragging the top edge" { [Kiwi.Hands]::Drag($was.Left + 300, $was.Top + 2, 0, 40) } { $r = [Kiwi.Hands]::Rect($h); [math]::Abs($r.Top - $was.Top - 40) -le 12 -and $r.Bottom -eq $was.Bottom })
  $problems += @(Test-Hand "the maximize button" { [Kiwi.Hands]::Click($was.Right - 69 - 8, $was.Top + 20, 1) } { [Kiwi.Hands]::IsZoomed($h) })
  $problems += @(Test-Hand "the minimize button" { [Kiwi.Hands]::Click($was.Right - 115 - 8, $was.Top + 20, 1) } { [Kiwi.Hands]::IsIconic($h) })
  $maximize = { [Kiwi.Hands]::ShowWindow($h, 3) | Out-Null; Start-Sleep -Milliseconds 800; $script:full = [Kiwi.Hands]::Rect($h) }
  $normal = { -not [Kiwi.Hands]::IsZoomed($h) -and -not [Kiwi.Hands]::IsIconic($h) }
  $problems += @(Test-Hand "a double click on the top of a maximized window" { & $maximize; [Kiwi.Hands]::Click(300, $full.Top + 30, 2) } $normal)
  $problems += @(Test-Hand "the restore button of a maximized window" { & $maximize; [Kiwi.Hands]::Click($full.Right - 69 - 8, $full.Top + 28, 1) } $normal)
  $problems += @(Test-Hand "dragging the top of a maximized window" { & $maximize; [Kiwi.Hands]::Drag(300, $full.Top + 30, 60, 120) } $normal)
  $problems += @(Test-Hand "Ctrl+M" { [Kiwi.Hands]::Click($was.Left + 100, $was.Bottom - 60, 1); [Kiwi.Hands]::Press(0x11, 0x4D) } { [Kiwi.Hands]::IsIconic($h) })
  $problems += @(Test-Hand "Alt+Space" { [Kiwi.Hands]::Press(0x12, 0x20) } { [Kiwi.Hands]::MenuOpen() })
  [Kiwi.Hands]::Press(0x1B)
  $screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $problems += @(Test-Hand "F11" { [Kiwi.Hands]::Click($was.Left + 100, $was.Bottom - 60, 1); [Kiwi.Hands]::Press(0x7A) } { $r = [Kiwi.Hands]::Rect($h); $r.Top -le 0 -and $r.Bottom -ge $screen.Height })
  [Kiwi.Hands]::Press(0x7A)
  Start-Sleep -Seconds 1
  if ([Kiwi.Hands]::GetMenu($h) -ne [IntPtr]::Zero) { $problems += "the menu bar came back" }
  [Kiwi.Hands]::SetWindowPos($h, [IntPtr](-2), 40, 40, 940, 640, 0x40) | Out-Null
  Start-Sleep -Milliseconds 800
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
function Save-Shot([string]$To) {
  $bmp = Get-Screen
  $bmp.Save($To, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  Write-Output "screenshot: $To"
}
$script:screen = $null
$found = $null
$shown = Join-Path $PSScriptRoot "../build/icons-windows/24x24.png"
if ($win) {
  $found = Wait-Taskbar $shown 3
  Write-Output ("icon: the taskbar, 24 pixels at {0},{1}, differs from the original reduced to 24 by {2:n1} of 255" -f $found[1], $found[2], $found[0])
  if ($found[0] -gt 3) { $problems += ("the taskbar doesn't show the Channels icon as the original reduced to 24 pixels: its nearest 24 pixels differ by {0:n1} of 255" -f $found[0]) }
}
function Ask-Page([string]$Expression) {
  $said = (bun (Join-Path $PSScriptRoot "eb-windows-page.ts") $port $Expression) -join ""
  if ($LASTEXITCODE) { throw "the app's page didn't answer: $Expression" }
  $said
}
function Test-Filled([string]$What, [string]$Named) {
  foreach ($after in 0, 300, 700, 2000, 3000) { Start-Sleep -Milliseconds $after; Write-Output "snap: after $What and $after ms more, the page is $([Kiwi.Hands]::Page($h)) in a client area of $([Kiwi.Hands]::Client($h)); inner $(Ask-Page 'innerWidth + "x" + innerHeight + " at " + devicePixelRatio')" }
  Save-Shot ($Shot -replace "\.png$", "-filled-$Named.png")
}
function Say-Rect([string]$What) { $r = [Kiwi.Hands]::Rect($h); Write-Output "snap: $What leaves the window at $($r.Left),$($r.Top),$($r.Right),$($r.Bottom)" }
if ($win -and $Shot) {
  $area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  Write-Output "snap: the work area is $($area.Width)x$($area.Height)"
  $tall = { $r = [Kiwi.Hands]::Rect($h); $r.Top -le 4 -and $r.Bottom -ge $area.Height - 4 -and -not [Kiwi.Hands]::IsZoomed($h) }
  $atLeft = { (& $tall) -and [Kiwi.Hands]::Rect($h).Left -le 4 }
  $atRight = { (& $tall) -and [Kiwi.Hands]::Rect($h).Right -ge $area.Width - 4 }
  $problems += @(Test-Hand "Win+Left" { [Kiwi.Hands]::Press(0x5B, 0x25) } $atLeft); Say-Rect "Win+Left"; Test-Filled "Win+Left" "win-left"; [Kiwi.Hands]::Press(0x1B)
  $problems += @(Test-Hand "Win+Right" { [Kiwi.Hands]::Press(0x5B, 0x27) } $atRight); Say-Rect "Win+Right"; Test-Filled "Win+Right" "win-right"; [Kiwi.Hands]::Press(0x1B)
  $problems += @(Test-Hand "Win+Up" { [Kiwi.Hands]::Press(0x5B, 0x26) } { [Kiwi.Hands]::IsZoomed($h) })
  $problems += @(Test-Hand "Win+Down" { [Kiwi.Hands]::Press(0x5B, 0x28) } { [Kiwi.Hands]::IsIconic($h) })
  $problems += @(Test-Hand "dragging to the left side" { [Kiwi.Hands]::Drag($was.Left + 200, $was.Top + 22, -($was.Left + 200), 200) } $atLeft); Say-Rect "dragging to the left side"; Test-Filled "dragging to the left side" "drag-left"; Save-Shot ($Shot -replace "\.png$", "-snap-left.png"); [Kiwi.Hands]::Press(0x1B)
  $problems += @(Test-Hand "dragging to the right side" { [Kiwi.Hands]::Drag($was.Left + 200, $was.Top + 22, $area.Width - 1 - $was.Left - 200, 200) } $atRight); Say-Rect "dragging to the right side"; Test-Filled "dragging to the right side" "drag-right"; [Kiwi.Hands]::Press(0x1B)
  $button = Wait-Taskbar $shown 3
  $problems += @(Test-Hand "minimizing from the taskbar" { [Kiwi.Hands]::Click($button[1] + 12, $button[2] + 12, 1) } { [Kiwi.Hands]::IsIconic($h) })
  $problems += @(Test-Hand "coming back from the taskbar" { [Kiwi.Hands]::Click($button[1] + 12, $button[2] + 12, 1); Start-Sleep -Seconds 1; $script:down = [Kiwi.Hands]::IsIconic($h); [Kiwi.Hands]::Click($button[1] + 12, $button[2] + 12, 1) } { $script:down -and -not [Kiwi.Hands]::IsIconic($h) })
  Test-Hand "nothing, before resting on maximize" {} { $true } | Out-Null
  [Kiwi.Hands]::Click($was.Left + 200, $was.Bottom - 30, 1)
  [Kiwi.Hands]::Rest($was.Right - 77, $was.Top + 20)
  Start-Sleep -Seconds 3
  Save-Shot ($Shot -replace "\.png$", "-rest-channels.png")
  [Kiwi.Hands]::Press(0x5B, 0x5A)
  Start-Sleep -Seconds 2
  Save-Shot ($Shot -replace "\.png$", "-win-z-channels.png")
  [Kiwi.Hands]::Press(0x1B)
  [Kiwi.Hands]::ShowWindow($h, 6) | Out-Null
  $mine = $h
  Start-Process explorer.exe "C:\Windows"
  $folder = $null
  for ($n = 0; $n -lt 40 -and -not $folder; $n++) { Start-Sleep -Milliseconds 500; $folder = (New-Object -ComObject Shell.Application).Windows() | Select-Object -First 1 }
  if ($folder) {
    $script:h = [IntPtr]$folder.HWND
    Test-Hand "nothing, before resting on File Explorer's maximize" {} { $true } | Out-Null
    [Kiwi.Hands]::Rest($was.Right - 77, $was.Top + 16)
    Start-Sleep -Seconds 3
    Save-Shot ($Shot -replace "\.png$", "-rest-explorer.png")
    $folder.Quit()
    $script:h = $mine
  } else { Write-Output "snap: File Explorer didn't open" }
  [Kiwi.Hands]::ShowWindow($h, 9) | Out-Null
  [Kiwi.Hands]::SetWindowPos($h, [IntPtr](-2), 40, 40, 940, 640, 0x40) | Out-Null
}
if ($Shot) {
  Start-Sleep -Seconds 3
  Save-Shot $Shot
  if ($win) {
    [Kiwi.Hands]::ShowWindow($h, 3) | Out-Null
    Start-Sleep -Seconds 4
    Save-Shot ($Shot -replace "\.png$", "-maximized.png")
  }
}
function Stop-App {
  Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue
  for ($n = 0; $n -lt 40 -and (& $ours); $n++) { Start-Sleep -Milliseconds 250 }
  Start-Sleep -Seconds 2
}
function Open-Again {
  Stop-App
  Start-Process -FilePath $launcher -WorkingDirectory (Split-Path $launcher) | Out-Null
  $again = $null
  for ($n = 0; $n -lt 90 -and -not $again; $n++) { Start-Sleep -Milliseconds 500; $again = & $find }
  if (-not $again) { throw "Channels didn't open again" }
  $script:h = $again.MainWindowHandle
  Start-Sleep -Seconds 6
}
function Test-Buttons([string]$When) {
  Test-Hand "the minimize button $When" { [Kiwi.Hands]::Click($was.Right - 115 - 8, $was.Top + 20, 1) } { [Kiwi.Hands]::IsIconic($h) }
  Test-Hand "the maximize button $When" { [Kiwi.Hands]::Click($was.Right - 69 - 8, $was.Top + 20, 1) } { [Kiwi.Hands]::IsZoomed($h) }
  Test-Hand "the close button $When" { [Kiwi.Hands]::Click($was.Right - 23 - 8, $was.Top + 20, 1) } { -not [Kiwi.Hands]::IsWindowVisible($h) }
}
if ($win) {
  $problems += @(Test-Hand "the close button" { [Kiwi.Hands]::Click($was.Right - 23 - 8, $was.Top + 20, 1) } { -not [Kiwi.Hands]::IsWindowVisible($h) })
  Ask-Page "localStorage.setItem('ui.onboarded', '1')" | Out-Null
  Ask-Page "globalThis.beforeReload = true" | Out-Null
  Ask-Page "window.kiwi.setRelayUrl(window.kiwi.relayUrl); 1" | Out-Null
  Start-Sleep -Seconds 4
  if ((Ask-Page "String(globalThis.beforeReload)") -ne "undefined") { $problems += "the page didn't reload" }
  $problems += @(Test-Buttons "after the page reloads")
  Open-Again
  if ((Ask-Page "String(!!document.querySelector('.onb'))") -ne "false") { $problems += "the welcome screen came back" }
  $problems += @(Test-Hand "dragging the space before the channels" { [Kiwi.Hands]::Drag($was.Left + 220, $was.Top + 22, 70, 50) } { $r = [Kiwi.Hands]::Rect($h); [math]::Abs($r.Left - $was.Left - 70) -le 12 -and [math]::Abs($r.Top - $was.Top - 50) -le 12 })
  if ($Shot) { Save-Shot ($Shot -replace "\.png$", "-sign-in.png") }
  $problems += @(Test-Buttons "on the sign-in screen")
  Stop-App
  foreach ($copy in "kiwi-store-v2.bin", "kiwi-store-v2.bin.bak") { Set-Content -LiteralPath (Join-Path $root $copy) -Value "not a store" }
  Open-Again
  if ((Ask-Page "String(!!document.querySelector('main[role=alert]'))") -ne "true") { $problems += "no warning page for a store Channels can't read" }
  if ($Shot) { Save-Shot ($Shot -replace "\.png$", "-warning.png") }
  $problems += @(Test-Buttons "on a warning page")
}
function Get-LinkIcon { (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath("Programs")) "Channels.lnk")).IconLocation }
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
    if ($Shot) { Save-Shot ($Shot -replace "\.png$", "-as-$tint.png") }
    if (-not $win) { $problems += "no window titled Channels within 45 s of opening a version with a $tint icon" }
    elseif ($before[0] -gt 8) { $problems += ("a version with a $tint icon didn't get it onto the taskbar: the nearest 24 pixels differ from it by {0:n1} of 255" -f $before[0]) }
    $win = Open-With $kept
    $after = Wait-Taskbar $shown 3
    Write-Output ("icon: after the update from the $tint version to this one, the taskbar differs from the original reduced to 24 by {0:n1} of 255; the Start menu shortcut has the icon {1}" -f $after[0], (Get-LinkIcon))
    if ($Shot) { Save-Shot ($Shot -replace "\.png$", "-after-$tint.png") }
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
