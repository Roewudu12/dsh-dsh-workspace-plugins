#Requires -Version 5.1
<#
.SYNOPSIS
  Pull the latest DSH workspace plugins from the current Git remote.
.DESCRIPTION
  Runs `git pull --ff-only` in the repository that contains this script and reports
  whether HEAD moved. It never edits or deletes workspace files. Reload DSH afterwards
  (toggle the two plugins in Plugins, call plugin_manager set_plugin, or restart DSH).
#>
param(
  [string]$RepoDir = (Split-Path -Parent $PSScriptRoot)
)

$ErrorActionPreference = 'Stop'
$repo = [System.IO.Path]::GetFullPath($RepoDir)
if (-not (Test-Path -LiteralPath (Join-Path $repo '.git'))) {
  throw "Not a Git repository: $repo"
}

$before = (& git -C $repo rev-parse HEAD 2>$null)
if ($LASTEXITCODE -ne 0) { throw "git rev-parse HEAD failed in $repo" }
& git -C $repo pull --ff-only
if ($LASTEXITCODE -ne 0) {
  throw "git pull --ff-only failed in $repo; resolve local changes/conflicts first."
}
$after = (& git -C $repo rev-parse HEAD 2>$null)
if ($before -eq $after) {
  Write-Output "Already up to date ($after)."
} else {
  Write-Output "Updated: $before -> $after"
  Write-Output 'Reload DSH: toggle both plugins in Plugins, call plugin_manager set_plugin(include:workspace-memory / include:workspace-tidy, enabled=true), or restart DSH.'
}
