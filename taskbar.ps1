# dsh-badge-notify — taskbar overlay helper.
#
# The DSH host plugin runs in its own process, so it cannot call Electron's
# setOverlayIcon on the window that owns the taskbar button. Windows lets any
# process draw that overlay through ITaskbarList3 as long as it has the HWND,
# which is what this script does.
#
# Protocol: line-based commands on stdin and state reports on stdout.
#   sync <completed> <acknowledged> <asking>  restore the host's current state
#   add          increment the count and redraw the overlay
#   ask          show a question mark instead of the count, until askoff
#   askoff       drop the question mark and fall back to the count
#   tick         clear the count when the window has just come to the foreground
#   tick keep-count  redraw when a window appears and preserve the unread count
#   clear        drop the count and remove the overlay
#   color <hex>  change the disc colour and redraw a visible overlay
#   quit         clear and exit
# stdin closing also exits, so the helper dies with its host. A restarted host
# cannot adopt an older helper, and an orphan would keep painting the colour it
# started with, so -ParentPid lets the helper notice the host is gone and quit.

param(
    [string]$WindowMatch = 'DeepSeek Harness',
    [string]$BadgeColor = '#f5455c',
    [int]$ParentPid = 0
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::ASCII

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

[ComImport, Guid("56FDF344-FD6D-11d0-958A-006097C9A090")]
public class TaskbarList { }

[ComImport, Guid("ea1afb91-9e28-4b86-90e9-9e9f8a5eefaf"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ITaskbarList3
{
    void HrInit();
    void AddTab(IntPtr hwnd);
    void DeleteTab(IntPtr hwnd);
    void ActivateTab(IntPtr hwnd);
    void SetActiveAlt(IntPtr hwnd);
    void MarkFullscreenWindow(IntPtr hwnd, [MarshalAs(UnmanagedType.Bool)] bool fFullscreen);
    void SetProgressValue(IntPtr hwnd, ulong ullCompleted, ulong ullTotal);
    void SetProgressState(IntPtr hwnd, int tbpFlags);
    void RegisterTab(IntPtr hwndTab, IntPtr hwndMDI);
    void UnregisterTab(IntPtr hwndTab);
    void SetTabOrder(IntPtr hwndTab, IntPtr hwndInsertBefore);
    void SetTabActive(IntPtr hwndTab, IntPtr hwndInsertBefore, uint dwReserved);
    void ThumbBarAddButtons(IntPtr hwnd, uint cButtons, IntPtr pButtons);
    void ThumbBarUpdateButtons(IntPtr hwnd, uint cButtons, IntPtr pButtons);
    void ThumbBarSetImageList(IntPtr hwnd, IntPtr himl);
    void SetOverlayIcon(IntPtr hwnd, IntPtr hIcon, [MarshalAs(UnmanagedType.LPWStr)] string pszDescription);
    void SetThumbnailTooltip(IntPtr hwnd, [MarshalAs(UnmanagedType.LPWStr)] string pszTip);
    void SetThumbnailClip(IntPtr hwnd, IntPtr prcClip);
}

public static class Native
{
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool DestroyIcon(IntPtr hIcon);

    public static void SetOverlay(IntPtr hwnd, IntPtr hIcon, string description)
    {
        var list = (ITaskbarList3)new TaskbarList();
        list.HrInit();
        list.SetOverlayIcon(hwnd, hIcon, description);
    }
}
'@

Add-Type -AssemblyName System.Drawing

$script:completed = 0L
$script:acknowledged = 0L
$script:ask = $false
$script:hwnd = [IntPtr]::Zero
$script:paintedWindow = [IntPtr]::Zero
$script:icon = [IntPtr]::Zero
$script:wasForeground = $false
$script:beats = 0

# The disc colour comes from the plugin config; a malformed value falls back to
# the red the badge ships with rather than failing the helper. Components are
# returned rather than a Color struct: passing the struct through a function
# return hands New-Object a string and the brush constructor rejects it.
function Get-BadgeRgb([string]$hex) {
    $clean = ($hex -replace '[^0-9a-fA-F]', '')
    if ($clean.Length -eq 3) {
        $clean = $clean[0].ToString() + $clean[0].ToString() + $clean[1].ToString() + $clean[1].ToString() + $clean[2].ToString() + $clean[2].ToString()
    }
    if ($clean.Length -ne 6) { return @(245, 69, 92) }
    try {
        return @(
            [Convert]::ToInt32($clean.Substring(0, 2), 16),
            [Convert]::ToInt32($clean.Substring(2, 2), 16),
            [Convert]::ToInt32($clean.Substring(4, 2), 16)
        )
    } catch {
        return @(245, 69, 92)
    }
}

$script:badgeRgb = Get-BadgeRgb $BadgeColor

function Test-ParentAlive {
    if ($ParentPid -le 0) { return $true }
    return $null -ne (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)
}

function Find-TargetWindow {
    $process = Get-Process -Name $WindowMatch -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowHandle -ne 0 } |
        Select-Object -First 1
    if ($process) { return [IntPtr]$process.MainWindowHandle }
    return [IntPtr]::Zero
}

function Get-TargetWindow {
    if ($script:hwnd -ne [IntPtr]::Zero -and [Native]::IsWindow($script:hwnd)) {
        return $script:hwnd
    }
    $script:hwnd = Find-TargetWindow
    return $script:hwnd
}

function New-BadgeIcon([string]$text) {
    $size = 32

    $bitmap = New-Object System.Drawing.Bitmap $size, $size
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.Clear([System.Drawing.Color]::Transparent)

    $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, $script:badgeRgb[0], $script:badgeRgb[1], $script:badgeRgb[2]))
    $font = New-Object System.Drawing.Font('Segoe UI', $(if ($text.Length -gt 1) { 13 } else { 16 }), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $format = New-Object System.Drawing.StringFormat
    $rect = New-Object System.Drawing.RectangleF 0, 0, $size, $size
    try {
        $graphics.FillEllipse($brush, 0, 0, $size - 1, $size - 1)
        $format.Alignment = [System.Drawing.StringAlignment]::Center
        $format.LineAlignment = [System.Drawing.StringAlignment]::Center
        $graphics.DrawString($text, $font, [System.Drawing.Brushes]::White, $rect, $format)
        $handle = $bitmap.GetHicon()
    } finally {
        # The helper outlives hundreds of turns; undisposed GDI objects would
        # accumulate one font and one brush per repaint.
        $format.Dispose()
        $font.Dispose()
        $brush.Dispose()
        $graphics.Dispose()
        $bitmap.Dispose()
    }
    return $handle
}

function Publish {
    $count = $script:completed - $script:acknowledged
    $visible = $count -gt 0 -or $script:ask

    $window = Get-TargetWindow
    if ($window -eq [IntPtr]::Zero) {
        $script:paintedWindow = [IntPtr]::Zero
        Write-Output "state=no-window count=$count asking=$([int]$script:ask)"
        return
    }

    if (-not $visible) {
        if ($script:icon -ne [IntPtr]::Zero) {
            [Native]::SetOverlay($window, [IntPtr]::Zero, '')
            [void][Native]::DestroyIcon($script:icon)
            $script:icon = [IntPtr]::Zero
        }
        $script:paintedWindow = [IntPtr]::Zero
        Write-Output "state=cleared count=0 hwnd=$window"
        return
    }

    $label = if ($script:ask) { '?' } elseif ($count -gt 99) { '99' } else { [string]$count }
    $description = if ($script:ask) { 'question' } else { [string]$count }
    $next = New-BadgeIcon -text $label
    try {
        [Native]::SetOverlay($window, $next, $description)
    } catch {
        [void][Native]::DestroyIcon($next)
        throw
    }
    if ($script:icon -ne [IntPtr]::Zero) { [void][Native]::DestroyIcon($script:icon) }
    $script:icon = $next
    if ($script:paintedWindow -ne $window) {
        $script:wasForeground = [Native]::GetForegroundWindow() -eq $window
        $script:paintedWindow = $window
    }
    if ($script:ask) { Write-Output "state=asked hwnd=$window count=$count" }
    else { Write-Output "state=shown count=$count hwnd=$window" }
}

function Sync-Foreground([bool]$ClearOnFocus = $true) {
    $hasUnread = $script:completed -gt $script:acknowledged
    if (-not $hasUnread -and -not $script:ask) { return }

    $window = Get-TargetWindow
    if ($window -eq [IntPtr]::Zero) {
        $script:paintedWindow = [IntPtr]::Zero
        return
    }
    if ($script:paintedWindow -ne $window) {
        Publish
        return
    }

    $foreground = [Native]::GetForegroundWindow() -eq $window
    if ($ClearOnFocus -and $foreground -and -not $script:wasForeground -and $hasUnread) {
        $script:acknowledged = $script:completed
        Write-Output "state=acknowledged through=$script:acknowledged"
        Publish
    }
    $script:wasForeground = $foreground
}

function Clear-Badge {
    $script:acknowledged = $script:completed
    $script:ask = $false
    Publish
}

Write-Output "state=ready pid=$PID"

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }

    # Checking the parent costs a process lookup, so it runs every tenth
    # command rather than on every beat.
    $script:beats++
    if ($script:beats % 10 -eq 0 -and -not (Test-ParentAlive)) {
        Clear-Badge
        Write-Output 'state=parent-gone'
        exit 0
    }

    $command = $line.Trim()
    $lower = $command.ToLowerInvariant()

    try {
        switch ($lower) {
            { $_.StartsWith('sync ') } {
                if ($lower -notmatch '^sync (\d+) (\d+) ([01])$') { break }
                $incomingCompleted = [long]$Matches[1]
                $incomingAcknowledged = [long]$Matches[2]
                if ($incomingAcknowledged -gt $incomingCompleted -or $incomingCompleted -lt $script:completed) { break }
                $script:completed = $incomingCompleted
                $script:acknowledged = [Math]::Max($incomingAcknowledged, $script:acknowledged)
                $script:ask = $Matches[3] -eq '1'
                Publish
            }
            { $_.StartsWith('color ') } {
                $script:badgeRgb = Get-BadgeRgb $command.Substring(6)
                if ($script:completed -gt $script:acknowledged -or $script:ask) { Publish }
                else { Write-Output 'state=color-only' }
            }
            'add' {
                $script:completed++
                Publish
            }
            'ask' {
                $script:ask = $true
                Publish
            }
            'askoff' {
                if (-not $script:ask) { Write-Output 'state=no-ask'; break }
                $script:ask = $false
                Publish
            }
            'tick' {
                Sync-Foreground
            }
            'tick keep-count' {
                Sync-Foreground -ClearOnFocus $false
            }
            'clear' {
                Clear-Badge
            }
            'quit' {
                Clear-Badge
                Write-Output 'state=bye'
                exit 0
            }
            '' { }
            default {
                Write-Output 'state=unknown-command'
            }
        }
    } catch {
        # A drawing or window error must not take the helper down: the next
        # command can still succeed, and a dead helper loses the overlay.
        Write-Output "state=error $($_.Exception.Message)"
    }
    [Console]::Out.Flush()
}

# stdin closed: the host went away, drop the overlay so nothing is left behind.
try { Clear-Badge } catch { }
