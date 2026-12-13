<#
.SYNOPSIS
  Builds GitDriveContextMenu.dll (Windows 11 modern context-menu COM server)
  into src-tauri\resources\ so Tauri bundles it next to gitdrive.exe.
#>
param([string]$OutDir = "")

$ErrorActionPreference = "Stop"

if (-not $OutDir) {
    $OutDir = Join-Path $PSScriptRoot "..\src-tauri\resources"
}

$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
if (-not (Test-Path $vswhere)) { throw "vswhere.exe not found; install Visual Studio Build Tools (C++ workload)." }
$vsPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vsPath) { throw "No Visual Studio install with C++ tools found via vswhere." }

$vcvars = Join-Path $vsPath "VC\Auxiliary\Build\vcvarsall.bat"
if (-not (Test-Path $vcvars)) { throw "vcvarsall.bat not found at $vcvars" }

New-Item -ItemType Directory -Force $OutDir | Out-Null
$src = Join-Path $PSScriptRoot "GitDriveContextMenu.cpp"
$outDll = Join-Path $OutDir "GitDriveContextMenu.dll"

$def = Join-Path $PSScriptRoot "GitDriveContextMenu.def"
$cmdLine = "`"$vcvars`" x64 && cl /nologo /EHsc /O2 /std:c++17 /LD `"$src`" `"$def`" /Fe:`"$outDll`" ole32.lib uuid.lib shell32.lib oleaut32.lib"
& cmd.exe /c $cmdLine
if ($LASTEXITCODE -ne 0) { throw "cl.exe failed with exit code $LASTEXITCODE" }

Write-Host "Built $outDll"
