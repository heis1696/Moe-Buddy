param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('windows', 'tray-command', 'tray-handle', 'window-handle', 'close-window', 'process-info', 'resize-window', 'window-rect')]
  [string]$Action,
  [Parameter(Mandatory = $true)]
  [int]$RootPid,
  [int]$MenuId,
  [int]$Width,
  [int]$Height,
  [string]$WindowTitle = 'Moe Buddy'
)

Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class MoeNativeWindow {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SendMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
}
"@

function Get-AppWindows {
  $result = New-Object System.Collections.ArrayList
  $callback = {
    param([IntPtr]$hWnd, [IntPtr]$lParam)
    $pidValue = 0
    [MoeNativeWindow]::GetWindowThreadProcessId($hWnd, [ref]$pidValue) | Out-Null
    if ($pidValue -eq $RootPid) {
      $class = New-Object System.Text.StringBuilder 256
      [MoeNativeWindow]::GetClassNameW($hWnd, $class, 256) | Out-Null
      if ($class.ToString() -eq 'Tauri Window') {
        $title = New-Object System.Text.StringBuilder 256
        [MoeNativeWindow]::GetWindowTextW($hWnd, $title, 256) | Out-Null
        [void]$result.Add([pscustomobject]@{
          handle = $hWnd.ToInt64()
          title = $title.ToString()
          visible = [MoeNativeWindow]::IsWindowVisible($hWnd)
        })
      }
    }
    return $true
  }
  [MoeNativeWindow]::EnumWindows($callback, [IntPtr]::Zero) | Out-Null
  return @($result)
}

function Get-MainWindow {
  $script:mainHandle = [IntPtr]::Zero
  $callback = {
    param([IntPtr]$hWnd, [IntPtr]$lParam)
    $pidValue = 0
    [MoeNativeWindow]::GetWindowThreadProcessId($hWnd, [ref]$pidValue) | Out-Null
    if ($pidValue -eq $RootPid) {
      $class = New-Object System.Text.StringBuilder 256
      [MoeNativeWindow]::GetClassNameW($hWnd, $class, 256) | Out-Null
      if ($class.ToString() -eq 'Tauri Window') {
        $title = New-Object System.Text.StringBuilder 256
        [MoeNativeWindow]::GetWindowTextW($hWnd, $title, 256) | Out-Null
        if ($title.ToString() -eq $WindowTitle) {
          $script:mainHandle = $hWnd
        }
      }
    }
    return $true
  }
  [MoeNativeWindow]::EnumWindows($callback, [IntPtr]::Zero) | Out-Null
  return $script:mainHandle
}

function Get-TrayWindow {
  $script:trayHandle = [IntPtr]::Zero
  $callback = {
    param([IntPtr]$hWnd, [IntPtr]$lParam)
    $pidValue = 0
    [MoeNativeWindow]::GetWindowThreadProcessId($hWnd, [ref]$pidValue) | Out-Null
    if ($pidValue -eq $RootPid) {
      $class = New-Object System.Text.StringBuilder 256
      [MoeNativeWindow]::GetClassNameW($hWnd, $class, 256) | Out-Null
      if ($class.ToString() -eq 'tray_icon_app') {
        $script:trayHandle = $hWnd
      }
    }
    return $true
  }
  [MoeNativeWindow]::EnumWindows($callback, [IntPtr]::Zero) | Out-Null
  return $trayHandle
}

try {
  switch ($Action) {
    'windows' {
      @{ ok = $true; windows = @(Get-AppWindows) } | ConvertTo-Json -Compress -Depth 5
    }
    'window-rect' {
      $handle = Get-MainWindow
      if ($null -eq $handle -or $handle -eq [IntPtr]::Zero) {
        @{ ok = $false; error = "window not found: $WindowTitle" } | ConvertTo-Json -Compress
        exit 1
      }
      $rect = New-Object MoeNativeWindow+RECT
      if (-not [MoeNativeWindow]::GetWindowRect($handle, [ref]$rect)) {
        @{ ok = $false; error = 'GetWindowRect failed' } | ConvertTo-Json -Compress
        exit 1
      }
      @{
        ok = $true
        visible = [MoeNativeWindow]::IsWindowVisible($handle)
        x = $rect.Left
        y = $rect.Top
        width = $rect.Right - $rect.Left
        height = $rect.Bottom - $rect.Top
      } | ConvertTo-Json -Compress
    }
    'window-handle' {
      $handle = Get-MainWindow
      if ($null -eq $handle -or $handle -eq [IntPtr]::Zero) {
        @{ ok = $false; error = 'main window not found' } | ConvertTo-Json -Compress
        exit 1
      }
      @{ ok = $true; handle = $handle.ToInt64() } | ConvertTo-Json -Compress
    }
    'close-window' {
      $handle = Get-MainWindow
      if ($null -eq $handle -or $handle -eq [IntPtr]::Zero) {
        @{ ok = $false; error = 'main window not found' } | ConvertTo-Json -Compress
        exit 1
      }
      # Post native WM_CLOSE so the host CloseRequested coordination runs.
      $posted = [MoeNativeWindow]::PostMessageW([IntPtr]$handle.ToInt64(), 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
      $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
      if (-not $posted) {
        Start-Sleep -Milliseconds 200
        $posted = [MoeNativeWindow]::PostMessageW([IntPtr]$handle.ToInt64(), 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
        $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
      }
      @{ ok = [bool]$posted; handle = $handle.ToInt64(); err = $err } | ConvertTo-Json -Compress
    }
    'resize-window' {
      if ($Width -lt 320 -or $Height -lt 240) {
        @{ ok = $false; error = 'requested window size is below minimum'; width = $Width; height = $Height } | ConvertTo-Json -Compress
        exit 1
      }
      $handle = Get-MainWindow
      if ($null -eq $handle -or $handle -eq [IntPtr]::Zero) {
        @{ ok = $false; error = 'main window not found'; pid = $RootPid; title = $WindowTitle } | ConvertTo-Json -Compress
        exit 1
      }
      # SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE; the smoke reads innerWidth afterward.
      $flags = 0x0002 -bor 0x0004 -bor 0x0010
      $resized = [MoeNativeWindow]::SetWindowPos([IntPtr]$handle.ToInt64(), [IntPtr]::Zero, 0, 0, $Width, $Height, [uint32]$flags)
      if (-not $resized) {
        @{ ok = $false; error = 'SetWindowPos failed'; pid = $RootPid; handle = $handle.ToInt64(); width = $Width; height = $Height } | ConvertTo-Json -Compress
        exit 1
      }
      @{ ok = $true; pid = $RootPid; handle = $handle.ToInt64(); requestedWidth = $Width; requestedHeight = $Height } | ConvertTo-Json -Compress
    }
    'tray-handle' {
      $tray = Get-TrayWindow
      if ($null -eq $tray -or $tray -eq [IntPtr]::Zero) {
        @{ ok = $false; error = 'tray window not found' } | ConvertTo-Json -Compress
        exit 1
      }
      @{ ok = $true; handle = $tray.ToInt64() } | ConvertTo-Json -Compress
    }
    'process-info' {
      # Verify PID executable path and command line before cleanup so unrelated processes are never touched.
      $process = Get-CimInstance Win32_Process -Filter "ProcessId=$RootPid" -ErrorAction Stop
      if ($null -eq $process) {
        @{ ok = $false; error = 'process not found'; pid = $RootPid } | ConvertTo-Json -Compress
        exit 1
      }
      @{
        ok = $true
        pid = [int]$process.ProcessId
        executablePath = $process.ExecutablePath
        commandLine = $process.CommandLine
      } | ConvertTo-Json -Compress -Depth 5
    }
    'tray-command' {
      if (-not $PSBoundParameters.ContainsKey('MenuId')) {
        @{ ok = $false; error = 'MenuId is required' } | ConvertTo-Json -Compress
        exit 1
      }
      $script:trayHandle = [IntPtr]::Zero
      $trayCallback = {
        param([IntPtr]$hWnd, [IntPtr]$lParam)
        $pidValue = 0
        [MoeNativeWindow]::GetWindowThreadProcessId($hWnd, [ref]$pidValue) | Out-Null
        if ($pidValue -eq $RootPid) {
          $class = New-Object System.Text.StringBuilder 256
          [MoeNativeWindow]::GetClassNameW($hWnd, $class, 256) | Out-Null
          if ($class.ToString() -eq 'tray_icon_app') { $script:trayHandle = $hWnd }
        }
        return $true
      }
      [MoeNativeWindow]::EnumWindows($trayCallback, [IntPtr]::Zero) | Out-Null
      $tray = $script:trayHandle
      if ($null -eq $tray -or $tray -eq [IntPtr]::Zero) {
        @{ ok = $false; error = 'tray window not found' } | ConvertTo-Json -Compress
        exit 1
      }
      # Low 16 bits of WM_COMMAND carry the menu item ID; this is the native tray menu event path.
      # Explicitly normalize to IntPtr so script-scope wrappers do not affect P/Invoke marshaling.
      $tray = [IntPtr]$tray.ToInt64()
      $posted = [MoeNativeWindow]::PostMessageW($tray, 0x0111, [IntPtr]$MenuId, [IntPtr]::Zero)
      @{ ok = [bool]$posted; handle = $tray.ToInt64(); menuId = $MenuId } | ConvertTo-Json -Compress
    }
  }
} catch {
  @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
  exit 1
}
