<#
  Starts the local test environment: Immich + Mailpit in Docker, then the
  portal from source. Stop the portal with Ctrl+C; dev/stop.ps1 stops Docker.

    .\dev\start.ps1            build and start
    .\dev\start.ps1 -NoBuild   start without rebuilding
#>
param([switch]$NoBuild)

$ErrorActionPreference = 'Stop'
$dev = $PSScriptRoot
$app = Join-Path (Split-Path $dev) 'app'

docker info *> $null
if ($LASTEXITCODE -ne 0) { throw 'Docker is not running. Start Docker Desktop and try again.' }

docker compose -f (Join-Path $dev 'docker-compose.yml') up -d
if ($LASTEXITCODE -ne 0) { throw 'docker compose up failed' }

node (Join-Path $dev 'setup.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Setup failed (see above)' }

Push-Location $app
try {
  if (-not (Test-Path 'node_modules')) { npm ci; if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' } }
  if (-not $NoBuild) { npm run build; if ($LASTEXITCODE -ne 0) { throw 'Build failed' } }

  # Only dev/.env.dev is read; app/.env (real secrets) stays untouched
  $env:DOTENV_CONFIG_PATH = Join-Path $dev '.env.dev'

  Write-Host ''
  Write-Host 'Portal (guests)   http://localhost:3200' -ForegroundColor Green
  Write-Host '                  weinwanderung-4827          view only'
  Write-Host '                  weinwanderung-4827-upload   view + Add photos'
  Write-Host '                  sommerfest-5150-upload      upload share without a view-only link'
  Write-Host 'Admin             http://localhost:3201   password eg-dev-admin' -ForegroundColor Green
  Write-Host 'Immich            http://localhost:2285   admin@example.com / eg-dev-admin' -ForegroundColor Green
  Write-Host 'Mailpit (e-mail)  http://localhost:8025' -ForegroundColor Green
  Write-Host 'Stop the portal with Ctrl+C.'
  Write-Host ''

  # The marker lets scripts find (and stop) exactly this process
  node dist/index.js --eg-dev-portal
} finally {
  Remove-Item Env:DOTENV_CONFIG_PATH -ErrorAction SilentlyContinue
  Pop-Location
}
