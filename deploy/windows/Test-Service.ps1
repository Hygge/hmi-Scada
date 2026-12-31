#Requires -RunAsAdministrator
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$service = Get-CimInstance Win32_Service -Filter "Name='ScadaServer'"
if (-not $service) { throw 'ScadaServer is not installed.' }
$service | Select-Object Name, State, StartMode, StartName, ProcessId
if ($service.StartMode -ne 'Auto' -or $service.State -ne 'Running') {
    throw 'Expected an automatic, running service.'
}
if ($service.StartName -ne 'NT SERVICE\ScadaServer') { throw 'Unexpected service account.' }
$private = Join-Path $env:ProgramFiles 'SCADA Server\private'
$settings = Get-Content -LiteralPath (Join-Path $private 'server.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$endpoint = [Uri]("http://" + $settings.bind)
if ($endpoint.Host -ne '127.0.0.1') { throw 'This smoke test requires loopback IPv4.' }
$listener = Get-NetTCPConnection -State Listen -LocalPort $endpoint.Port -LocalAddress $endpoint.Host
if ($listener.OwningProcess -ne $service.ProcessId) { throw 'Port belongs to another process.' }
$operator = $settings.users | Where-Object { $_.role -eq 'operator' } | Select-Object -First 1
if (-not $operator) { throw 'No service operator in server.json.' }
$health = Invoke-RestMethod -Uri ([Uri]::new($endpoint, '/api/health')) -Headers @{
    Authorization = 'Bearer ' + $operator.token
} -TimeoutSec 5 -MaximumRedirection 0
if ($health.status -ne 'ok') { throw 'Health check failed.' }
$health | Select-Object status, storageBackend, uptimeSecs, activeWsClients, tagCount
& "$env:SystemRoot\System32\sc.exe" qfailure ScadaServer
if ($LASTEXITCODE -ne 0) { throw 'Could not query failure recovery configuration.' }
