<#
.SYNOPSIS
  Packages GitDrive as a signed .msix (full-trust desktop app) next to the
  NSIS/MSI installers Tauri already produces.

.DESCRIPTION
  Tauri does not emit MSIX natively. This script:
    1. (optional) builds the Tauri release app + context-menu DLL
    2. Stages gitdrive.exe, GitDriveContextMenu.dll, logos and
       AppxManifest.xml (version token substituted from tauri.conf.json)
    3. Generates a local self-signed dev certificate on first run
       (packaging\devcert.pfx/.cer — gitignored, never commit these)
    4. Runs makeappx pack + signtool sign (Windows SDK tools)

  Installing the resulting .msix additionally requires trusting the dev
  certificate (below). For public distribution, submit the unsigned package
  to the Microsoft Store instead — the Store signs it for you.

.PARAMETER SkipTauriBuild
  Reuse the existing src-tauri\target\release\gitdrive.exe build.

.EXAMPLE
  .\packaging\build-msix.ps1
  .\packaging\build-msix.ps1 -SkipTauriBuild

.INSTALL (one-time, on the target machine)
  # Trust the dev certificate (elevated PowerShell):
  Import-Certificate -FilePath .\packaging\devcert.cer -CertStoreLocation Cert:\LocalMachine\TrustedPeople
  # then:
  Add-AppxPackage .\src-tauri\target\msix\output\GitDrive_0.4.0.0_x64.msix
#>
param(
    [switch]$SkipTauriBuild,
    [string]$VersionOverride = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent

function Find-SdkTool([string]$Name) {
    $hits = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\$Name" -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending
    if ($hits) { return $hits[0].FullName }
    return $null
}

$makeappx = Find-SdkTool "makeappx.exe"
$signtool = Find-SdkTool "signtool.exe"
if (-not $makeappx) { throw "makeappx.exe not found — install the Windows 10/11 SDK." }
if (-not $signtool) { throw "signtool.exe not found — install the Windows 10/11 SDK." }

if (-not $VersionOverride) {
    $conf = Get-Content (Join-Path $root "src-tauri\tauri.conf.json") -Raw | ConvertFrom-Json
    $VersionOverride = "$($conf.version).0"
}

Push-Location $root
try {
    if (-not $SkipTauriBuild) {
        & .\native-context-menu\build.ps1
        if ($LASTEXITCODE -ne 0) { throw "native-context-menu build failed" }
        npm run tauri build
        if ($LASTEXITCODE -ne 0) { throw "tauri build failed" }
    }
} finally {
    Pop-Location
}

$stage = Join-Path $root "src-tauri\target\msix\stage"
$outDir = Join-Path $root "src-tauri\target\msix\output"
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force $stage, $outDir, (Join-Path $stage "Assets") | Out-Null

$exe = Join-Path $root "src-tauri\target\release\gitdrive.exe"
$dll = Join-Path $root "src-tauri\resources\GitDriveContextMenu.dll"
if (-not (Test-Path $exe)) { throw "App exe not found: $exe (build first or drop -SkipTauriBuild)" }
if (-not (Test-Path $dll)) {
    Write-Host "Context-menu DLL missing — building it..."
    & (Join-Path $root "native-context-menu\build.ps1")
}
Copy-Item $exe $stage
Copy-Item $dll $stage
foreach ($logo in @("Square44x44Logo.png", "Square150x150Logo.png")) {
    Copy-Item (Join-Path $root "src-tauri\icons\$logo") (Join-Path $stage "Assets\$logo")
}

$manifest = (Get-Content (Join-Path $PSScriptRoot "AppxManifest.xml") -Raw) -replace "__VERSION__", $VersionOverride
Set-Content (Join-Path $stage "AppxManifest.xml") $manifest -Encoding UTF8

$certPfx = Join-Path $PSScriptRoot "devcert.pfx"
$certCer = Join-Path $PSScriptRoot "devcert.cer"
$certPassword = "gitdrive-dev"
if (-not (Test-Path $certPfx)) {
    Write-Host "Generating local MSIX dev certificate (CN=GitDrive Dev)..."
    $cert = New-SelfSignedCertificate -Type Custom -Subject "CN=GitDrive Dev" -KeyUsage DigitalSignature `
        -FriendlyName "GitDrive Dev" -CertStoreLocation Cert:\CurrentUser\My `
        -TextExtension @("2.5.29.37={text}1.3.6.1.5.5.7.3.3")
    $pwd = ConvertTo-SecureString -String $certPassword -Force -AsPlainText
    Export-PfxCertificate -Cert $cert -FilePath $certPfx -Password $pwd | Out-Null
    Export-Certificate -Cert $cert -FilePath $certCer | Out-Null
}

$msix = Join-Path $outDir "GitDrive_${VersionOverride}_x64.msix"
if (Test-Path $msix) { Remove-Item $msix -Force }
& $makeappx pack /d $stage /p $msix /o
if ($LASTEXITCODE -ne 0) { throw "makeappx pack failed ($LASTEXITCODE)" }

# Sign (timestamped; fall back to untimestamped if the timestamp server is unreachable)
& $signtool sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 /f $certPfx /p $certPassword $msix
if ($LASTEXITCODE -ne 0) {
    Write-Warning "Timestamped signing failed — retrying without timestamp."
    & $signtool sign /fd SHA256 /f $certPfx /p $certPassword $msix
    if ($LASTEXITCODE -ne 0) { throw "signtool sign failed ($LASTEXITCODE)" }
}

Write-Host ""
Write-Host "Built: $msix"
Write-Host "To install (one-time cert trust, elevated PowerShell):"
Write-Host "  Import-Certificate -FilePath `"$certCer`" -CertStoreLocation Cert:\LocalMachine\TrustedPeople"
Write-Host "  Add-AppxPackage `"$msix`""
