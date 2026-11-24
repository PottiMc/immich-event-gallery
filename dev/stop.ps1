<#
  Stops the Docker part of the local test environment.

    .\dev\stop.ps1          stop, keep Immich data
    .\dev\stop.ps1 -Reset   stop and delete everything (Immich, photos, portal data)
#>
param([switch]$Reset)

$ErrorActionPreference = 'Stop'
$dev = $PSScriptRoot
$compose = Join-Path $dev 'docker-compose.yml'

if ($Reset) {
  docker compose -f $compose down -v
  Remove-Item -Recurse -Force (Join-Path $dev 'data') -ErrorAction SilentlyContinue
  Remove-Item -Force (Join-Path $dev '.env.dev') -ErrorAction SilentlyContinue
  Write-Host 'Local test environment removed.'
} else {
  docker compose -f $compose down
  Write-Host 'Stopped. Data is kept; .\dev\start.ps1 starts it again.'
}
