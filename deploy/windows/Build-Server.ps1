[CmdletBinding()]
param([string]$MakeNSIS)
$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '../..')
try {
    if (-not $MakeNSIS) {
        $nsis = Get-Command makensis.exe -ErrorAction SilentlyContinue
        if ($nsis) {
            $MakeNSIS = $nsis.Source
        } else {
            $MakeNSIS = Get-ChildItem -Path "$env:LOCALAPPDATA/tauri/NSIS*/makensis.exe" -File -ErrorAction SilentlyContinue |
                Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
        }
    }
    if (-not $MakeNSIS) { throw 'Install NSIS 3 or specify -MakeNSIS <path to makensis.exe>.' }
    & (Join-Path $PSScriptRoot 'Build-OpcUa.ps1')
    cargo build --release -p scada-server
    if ($LASTEXITCODE -ne 0) { throw 'Server build failed' }
    New-Item -ItemType Directory -Force -Path 'target/SCADA-Windows-x64' | Out-Null
    & $MakeNSIS /V3 /INPUTCHARSET UTF8 'deploy/windows/server.nsi'
    if ($LASTEXITCODE -ne 0) { throw 'NSIS build failed' }
} finally {
    Pop-Location
}
