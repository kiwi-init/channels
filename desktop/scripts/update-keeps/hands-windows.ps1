$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
Add-Type -Namespace Kiwi -Name Mouse -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, System.UIntPtr e); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);'
[Kiwi.Mouse]::SetProcessDPIAware() | Out-Null
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$any = [System.Windows.Automation.Condition]::TrueCondition
$scope = [System.Windows.Automation.TreeScope]
$control = [System.Windows.Automation.ControlType]
$valuePattern = [System.Windows.Automation.ValuePattern]::Pattern
$togglePattern = [System.Windows.Automation.TogglePattern]::Pattern
$keys = @{ enter = "{ENTER}"; paste = "^v" }

function Get-Seen {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $named = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, "Channels")
  $out = [System.Collections.Generic.List[object]]::new()
  foreach ($window in $root.FindAll($scope::Children, $named)) {
    foreach ($e in $window.FindAll($scope::Descendants, $any)) {
      try {
        $c = $e.Current
        $b = $c.BoundingRectangle
        $kind = if ($c.ControlType -eq $control::Button) { "button" } elseif ($c.ControlType -eq $control::Edit) { "field" } else { "other" }
        if ($b.IsEmpty -or ($kind -eq "other" -and -not $c.Name)) { continue }
        $value = ""
        $pattern = $null
        if ($kind -eq "field" -and $e.TryGetCurrentPattern($valuePattern, [ref]$pattern)) { $value = $pattern.Current.Value }
        $toggle = $null
        $on = $kind -eq "button" -and $e.TryGetCurrentPattern($togglePattern, [ref]$toggle) -and $toggle.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On
        $out.Add(@{ kind = $kind; name = $c.Name; value = $value; on = $on; x = [int]$b.X; y = [int]$b.Y; w = [int]$b.Width; h = [int]$b.Height })
      } catch [System.Windows.Automation.ElementNotAvailableException] { continue }
    }
  }
  , $out
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
  $ask = $line | ConvertFrom-Json
  $said = $null
  switch ($ask.do) {
    "look" { $said = Get-Seen }
    "click" {
      [Kiwi.Mouse]::SetCursorPos($ask.x, $ask.y) | Out-Null
      foreach ($f in 2, 4) { Start-Sleep -Milliseconds 50; [Kiwi.Mouse]::mouse_event($f, 0, 0, 0, [UIntPtr]::Zero) }
    }
    "type" { foreach ($ch in $ask.text.ToCharArray()) { [System.Windows.Forms.SendKeys]::SendWait([string]$ch); Start-Sleep -Milliseconds 20 } }
    "key" { [System.Windows.Forms.SendKeys]::SendWait($keys[$ask.key]) }
    "copy" { $img = [System.Drawing.Image]::FromFile($ask.file); [System.Windows.Forms.Clipboard]::SetImage($img); $img.Dispose() }
    "shot" {
      $s = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      $bmp = [System.Drawing.Bitmap]::new($s.Width, $s.Height)
      [System.Drawing.Graphics]::FromImage($bmp).CopyFromScreen($s.Location, [System.Drawing.Point]::Empty, $s.Size)
      $bmp.Save($ask.file, [System.Drawing.Imaging.ImageFormat]::Png)
    }
  }
  [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 4 -InputObject @{ ok = $said }))
  [Console]::Out.Flush()
}
