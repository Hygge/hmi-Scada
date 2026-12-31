$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '../..')
try {
    dotnet publish apps/opcua -c Release -o target/ua
    if ($LASTEXITCODE -ne 0) { throw 'OPC UA client build failed' }
    foreach ($out in 'target/release','target/debug') {
        New-Item -ItemType Directory -Path $out -Force | Out-Null
        Copy-Item -LiteralPath 'target/ua/scada-opcua.exe','target/ua/OPC-LICENSE.txt' -Destination $out
    }
} finally {
    Pop-Location
}
