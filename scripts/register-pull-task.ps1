#Requires -Version 5.1
<#
.SYNOPSIS
  Register a Windows Scheduled Task that periodically runs sync-plugins.ps1.
.NOTES
  It only pulls Git commits. DSH must still recompose the plugins (toggle in Plugins,
  call plugin_manager set_plugin, or restart DSH) before new code is active.
#>
param(
  [int]$IntervalMinutes = 30,
  [string]$TaskName = 'DSHWorkspacePluginsSync'
)

$ErrorActionPreference = 'Stop'
if ($IntervalMinutes -lt 1) { throw 'IntervalMinutes must be >= 1.' }
$sync = Join-Path $PSScriptRoot 'sync-plugins.ps1'
if (-not (Test-Path -LiteralPath $sync)) { throw "Missing script: $sync" }
$command = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + $sync + '"'
& schtasks /Create /TN $TaskName /SC MINUTE /MO $IntervalMinutes /TR $command /F
if ($LASTEXITCODE -ne 0) { throw "schtasks failed with exit code $LASTEXITCODE" }
Write-Output "Scheduled task '$TaskName' created: every $IntervalMinutes minutes."
Write-Output "It pulls the plugin repository only; reload DSH separately (Plugins toggle, plugin_manager set_plugin, or restart)."
