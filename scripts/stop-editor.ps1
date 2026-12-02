# Stop the Unreal Editor and its helper processes. Generic -- no project hardcoded.
#
# Scope: MACHINE-WIDE, not per project. Every process whose image name is unique to
# Unreal Engine is killed, whichever project or engine install it belongs to (the
# editor, UnrealEditor-Cmd, CrashReportClient / CrashReportClientEditor,
# ShaderCompileWorker, UnrealLightmass, InterchangeWorker) -- under any
# "-<Platform>-<Configuration>" suffix too, e.g. CrashReportClientEditor-Win64-Development
# (GAP-121; matching rules in _ue-processes.ps1). Image names that other apps also use
# (EpicWebHelper, crashpad_handler) are killed ONLY when the executable lives under
# UNREAL_ENGINE_ROOT, so this never whacks Chrome / Discord / the Epic Games Launcher.
#
# The MCP server (scripts/run-server) is INTENTIONALLY left running -- it's a
# long-lived listener on 127.0.0.1:8765 that survives editor restarts by design.
# Stop it explicitly with scripts/stop-server.ps1.
#
#   scripts/stop-editor.ps1
#
# Env:
#   UNREAL_ENGINE_ROOT   engine root; used to path-filter shared image names. If
#                        unset, shared images are left alone (only UE-unique
#                        images are killed).

$ErrorActionPreference = "Stop"

. (Join-Path $PSScriptRoot "_ue-processes.ps1")

$engine = $env:UNREAL_ENGINE_ROOT
$killed = 0

Write-Host "=== Stopping Unreal Engine processes ==="

$all = @(Get-Process -ErrorAction SilentlyContinue)

$all | Where-Object { Test-UnrealUniqueImageName $_.ProcessName } | ForEach-Object {
    Write-Host "  stopping $($_.ProcessName) (pid $($_.Id))"
    Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
    $killed++
}

if ($engine) {
    $all | Where-Object { Test-UnrealSharedImageName $_.ProcessName } | Where-Object {
        try { Test-PathUnderEngineRoot -Path $_.Path -EngineRoot $engine }
        catch { $false }
    } | ForEach-Object {
        Write-Host "  stopping $($_.ProcessName) (pid $($_.Id), UE-owned)"
        Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
        $killed++
    }
}

if ($killed -eq 0) { Write-Host "=== No Unreal Engine processes found ===" }
else { Write-Host "=== Stopped $killed process(es); MCP server left running ===" }
