param(
  [Parameter(Mandatory = $true)][long]$Hwnd
)
# Read a console window's visible text through UI Automation.
#
# Why a separate PowerShell process instead of doing it in dshell.exe:
# this machine has no COM registration for "UIAutomationClient.CUIAutomation"
# (Type.GetTypeFromProgID returns null), so the .NET helper's reflection path
# into UIA yields nothing. The same assemblies ARE loadable from PowerShell
# (Add-Type -AssemblyName UIAutomationClient), and a console window exposes its
# screen text as a TextPattern on a child Document element. Verified: an
# injected "echo" shows up in the returned text.
#
# Trade-off, reported honestly to callers: this returns the console's *screen*
# layout (space padded rows), not a clean stdout stream. Callers that need
# exact output use the pipe backend instead.
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 writes its own stdout through the OEM code page (936
# here) when the stream is redirected, which turned every Chinese character in
# the JSON into replacement bytes on the Node side. Pin the encoding instead of
# letting the host locale decide, so what comes back is real UTF-8.
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
if ($null -eq $root) {
  Write-Output '{"ok":false,"code":"no-element"}'
  exit 1
}

$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$queue = New-Object System.Collections.Queue
$queue.Enqueue($root)
$visited = 0
$text = $null
while ($queue.Count -gt 0 -and $visited -lt 400 -and $null -eq $text) {
  $node = $queue.Dequeue()
  $visited++
  try {
    foreach ($p in $node.GetSupportedPatterns()) {
      if ($p.Id -eq 10014) {
        $tp = $node.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
        $text = $tp.DocumentRange.GetText(-1)
        break
      }
    }
  } catch { }
  if ($null -ne $text) { break }
  try {
    $child = $walker.GetFirstChild($node)
    while ($null -ne $child) {
      $queue.Enqueue($child)
      $child = $walker.GetNextSibling($child)
    }
  } catch { }
}

if ($null -eq $text) {
  Write-Output ('{"ok":false,"code":"no-text-pattern","visited":' + $visited + '}')
  exit 2
}

$rows = $text -split "`r?`n" | ForEach-Object { $_.TrimEnd() } | Where-Object { $_.Trim().Length -gt 0 }
$payload = @{ ok = $true; visited = $visited; text = $text; rows = $rows }
$payload | ConvertTo-Json -Compress -Depth 4
