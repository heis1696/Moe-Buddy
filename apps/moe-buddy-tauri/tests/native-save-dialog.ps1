param(
  [Parameter(Mandatory = $true)][ValidateSet('save', 'cancel')][string]$Action,
  [Parameter(Mandatory = $true)][int]$RootPid,
  [string]$TargetPath = ''
)

if ($Action -eq 'save' -and [string]::IsNullOrWhiteSpace($TargetPath)) {
  throw 'TargetPath is required for save'
}

Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class MoeSaveDialog {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr arg);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, System.Text.StringBuilder text, int max);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int command);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWnd, EnumWindowsProc cb, IntPtr arg);
  [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr hWnd, int id);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, System.Text.StringBuilder text, int max);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageW(IntPtr hWnd, uint message, IntPtr wParam, string text);
  [DllImport("user32.dll", EntryPoint="SendMessageW", CharSet=CharSet.Unicode)] public static extern IntPtr ReadTextMessage(IntPtr hWnd, uint message, IntPtr capacity, System.Text.StringBuilder text);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hWnd, uint message, IntPtr wParam, IntPtr lParam);
}
"@

$script:dialogs = New-Object System.Collections.ArrayList
$callback = {
  param([IntPtr]$hWnd, [IntPtr]$lParam)
  $pidValue = 0
  [MoeSaveDialog]::GetWindowThreadProcessId($hWnd, [ref]$pidValue) | Out-Null
  $className = New-Object System.Text.StringBuilder 128
  [MoeSaveDialog]::GetClassNameW($hWnd, $className, 128) | Out-Null
  if ($pidValue -eq $RootPid -and [MoeSaveDialog]::IsWindowVisible($hWnd) -and $className.ToString() -eq '#32770') {
    [void]$script:dialogs.Add($hWnd)
  }
  return $true
}

$deadline = [DateTime]::UtcNow.AddSeconds(20)
while ([DateTime]::UtcNow -lt $deadline -and $script:dialogs.Count -eq 0) {
  [MoeSaveDialog]::EnumWindows($callback, [IntPtr]::Zero) | Out-Null
  if ($script:dialogs.Count -eq 0) { Start-Sleep -Milliseconds 100 }
}
if ($script:dialogs.Count -ne 1) {
  throw "expected one visible dialog owned by test PID $RootPid, got $($script:dialogs.Count)"
}

$dialog = [IntPtr]$script:dialogs[0]
[MoeSaveDialog]::ShowWindow($dialog, 9) | Out-Null
[MoeSaveDialog]::SetForegroundWindow($dialog) | Out-Null
Start-Sleep -Milliseconds 250
$actionId = if ($Action -eq 'cancel') { 2 } else { 1 }
if ($Action -eq 'save') {
  $allowedRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../../target')) + [System.IO.Path]::DirectorySeparatorChar
  $resolvedTarget = [System.IO.Path]::GetFullPath($TargetPath)
  if (-not $resolvedTarget.StartsWith($allowedRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'Save fixtures must stay within the repository target directory'
  }
  # GetSaveFileNameW's filename edit is control 1001. The first UIA Edit can be
  # SearchEditBox and must not receive the path.
  $script:fileEdits = New-Object System.Collections.ArrayList
  $editCallback = {
    param([IntPtr]$hWnd, [IntPtr]$unused)
    $className = New-Object System.Text.StringBuilder 128
    [MoeSaveDialog]::GetClassNameW($hWnd, $className, 128) | Out-Null
    if ([MoeSaveDialog]::GetDlgCtrlID($hWnd) -eq 1001 -and $className.ToString() -eq 'Edit') {
      [void]$script:fileEdits.Add($hWnd)
    }
    return $true
  }
  [MoeSaveDialog]::EnumChildWindows($dialog, $editCallback, [IntPtr]::Zero) | Out-Null
  if ($script:fileEdits.Count -ne 1) { throw 'Expected exactly one native file name edit control' }
  $edit = [IntPtr]$script:fileEdits[0]
  [MoeSaveDialog]::SendMessageW($edit, 0x000C, [IntPtr]::Zero, $resolvedTarget) | Out-Null
  $actual = New-Object System.Text.StringBuilder 32768
  [MoeSaveDialog]::ReadTextMessage($edit, 0x000D, [IntPtr]32768, $actual) | Out-Null
  if ($actual.ToString() -ne $resolvedTarget) { throw 'Native filename field did not accept the test path' }
}
$button = [MoeSaveDialog]::GetDlgItem($dialog, $actionId)
if ($button -eq [IntPtr]::Zero) { throw 'Native dialog action button was not found' }
if (-not [MoeSaveDialog]::PostMessageW($button, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'Native button click failed' }
$closedDeadline = [DateTime]::UtcNow.AddSeconds(8)
while ([MoeSaveDialog]::IsWindow($dialog) -and [MoeSaveDialog]::IsWindowVisible($dialog)) {
  if ([DateTime]::UtcNow -gt $closedDeadline) { throw 'Native dialog did not close after the requested action' }
  Start-Sleep -Milliseconds 50
}
@{ ok = $true; action = $Action; ownerPid = $RootPid; handle = $dialog.ToInt64(); controlInvoked = $true; dialogClosed = $true } | ConvertTo-Json -Compress
