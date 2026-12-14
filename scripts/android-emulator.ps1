<#
.SYNOPSIS
  Boots the local Android emulator (AVD "gitdrive"), parks its window on the
  second monitor when one exists, waits for boot, and optionally installs +
  launches a GitDrive APK.

.EXAMPLE
  .\scripts\android-emulator.ps1
  .\scripts\android-emulator.ps1 -ApkPath .\path\to\GitDrive-android-arm64.apk

.NOTES
  One-time setup (already done on the dev box; see README "Android emulator"):
  JDK 17 + Android SDK cmdline-tools/platform-tools/platform-34/build-tools/
  emulator/system-image installed under %LOCALAPPDATA%\Android\Sdk with
  JAVA_HOME / ANDROID_HOME set as user environment variables.
#>
param(
    [string]$ApkPath = "",
    [string]$AvdName = "gitdrive",
    [int]$BootTimeoutSec = 300
)

$ErrorActionPreference = "Continue"

if (-not $env:JAVA_HOME) { $env:JAVA_HOME = [Environment]::GetEnvironmentVariable("JAVA_HOME", "User") }
if (-not $env:ANDROID_HOME) { $env:ANDROID_HOME = [Environment]::GetEnvironmentVariable("ANDROID_HOME", "User") }
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$adb = Join-Path $env:ANDROID_HOME "platform-tools\adb.exe"
$emuExe = Join-Path $env:ANDROID_HOME "emulator\emulator.exe"
$avdMgr = Join-Path $env:ANDROID_HOME "cmdline-tools\latest\bin\avdmanager.bat"

if (-not (Test-Path $adb)) { throw "adb not found at $adb — run the Android SDK setup in README first." }

# Create the AVD if missing (x86_64 google_apis image; no custom hardware profile).
$avds = & $avdMgr list avd 2>$null | Out-String
if ($avds -notmatch [regex]::Escape($AvdName)) {
    "no" | & $avdMgr create avd -n $AvdName -k "system-images;android-34;google_apis;x86_64" --device "pixel_6" --force | Out-Null
    "created AVD $AvdName"
}

& $adb start-server 2>$null | Out-Null
function Find-EmulatorSerial {
    $dev = & $adb devices 2>$null | Out-String
    $m = [regex]::Match($dev, '(?m)^(emulator-\d+)\s+device\s*$')
    if ($m.Success) { return $m.Groups[1].Value }
    return $null
}
$serial = Find-EmulatorSerial
for ($i = 0; $i -lt 6 -and -not $serial; $i++) { Start-Sleep -Seconds 5; $serial = Find-EmulatorSerial }
$qemuRunning = Get-Process "qemu-system-x86_64" -ErrorAction SilentlyContinue
if (-not $serial -and -not $qemuRunning) {
    "starting emulator $AvdName..."
    Start-Process $emuExe -ArgumentList "-avd", $AvdName, "-no-snapshot-save"
    for ($i = 0; $i -lt 12 -and -not $serial; $i++) { Start-Sleep -Seconds 5; $serial = Find-EmulatorSerial }
}
if (-not $serial -and $qemuRunning) {
    "emulator process is running but adb serial not ready yet — boot wait will keep polling"
}

# Park the emulator window on the second monitor (when present).
try {
    Add-Type -AssemblyName System.Windows.Forms
    $screens = [System.Windows.Forms.Screen]::AllScreens
    if ($screens.Count -gt 1) {
        $src = @'
using System;
using System.Runtime.InteropServices;
public class EmuWin {
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int ht, bool repaint);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public struct RECT { public int Left, Top, Right, Bottom; }
}
'@
        Add-Type -TypeDefinition $src -ErrorAction SilentlyContinue
        $qemu = Get-Process "qemu-system-x86_64" -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($qemu -and $qemu.MainWindowHandle -ne [IntPtr]::Zero) {
            $rect = New-Object EmuWin+RECT
            [void][EmuWin]::GetWindowRect($qemu.MainWindowHandle, [ref]$rect)
            $w = $rect.Right - $rect.Left; $h = $rect.Bottom - $rect.Top
            $target = $screens | Where-Object { -not $_.Primary } | Select-Object -First 1
            $wa = $target.WorkingArea
            $x = $wa.X + [Math]::Max(0, ($wa.Width - $w) / 2)
            $y = $wa.Y + [Math]::Max(0, ($wa.Height - $h) / 2)
            [void][EmuWin]::MoveWindow($qemu.MainWindowHandle, $x, $y, $w, $h, $true)
            "moved emulator to monitor $($target.DeviceName) at $x,$y"
        }
    } else {
        "single monitor detected — leaving emulator window where it is"
    }
} catch {
    "could not move emulator window: $($_.Exception.Message)"
}

"waiting for boot (serial: $serial)..."
$deadline = (Get-Date).AddSeconds($BootTimeoutSec)
$booted = $false
while ((Get-Date) -lt $deadline) {
    if (-not $serial) { $serial = Find-EmulatorSerial }
    if ($serial) {
        $state = (& $adb -s $serial shell getprop sys.boot_completed 2>$null | Select-Object -First 1)
        if ($state -eq "1") { $booted = $true; break }
    }
    Start-Sleep -Seconds 10
}
if (-not $booted) { throw "emulator did not finish booting within $BootTimeoutSec}s" }
"booted: $serial"

if ($ApkPath) {
    if (-not (Test-Path $ApkPath)) { throw "APK not found: $ApkPath" }
    $inst = & $adb -s $serial install -r $ApkPath 2>&1
    if ($inst -notmatch "Success") {
        # Signature mismatch (e.g. CI debug key vs local debug key): reinstall fresh.
        & $adb -s $serial uninstall com.gitdrive.app 2>$null | Out-Null
        $inst = & $adb -s $serial install -r $ApkPath 2>&1
    }
    $inst
    & $adb -s $serial shell monkey -p com.gitdrive.app -c android.intent.category.LAUNCHER 1 2>$null | Out-Null
    "launched com.gitdrive.app"
}
& $adb devices 2>$null
