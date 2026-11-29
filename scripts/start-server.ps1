# Start the MCP server (Bun) DETACHED, with its output in a log file, and return as
# soon as it is listening. The daemon form of run-server.ps1 - use this from
# wrappers, hooks and anything else that must not block on (or be blocked by) the
# server process.
#
#   scripts/start-server.ps1                          # start if not already listening
#   scripts/start-server.ps1 -Restart                 # stop the current listener first
#   scripts/start-server.ps1 -LogFile C:\proj\tmp\mcp-server.log
#
# Why not `run-server ... > log 2>&1 &`: when the backgrounding shell was itself
# started by a native program whose output is a pipe - the common case being a
# package script, `bun run mcp:start | tail`, or an agent harness capturing output -
# the backgrounded server keeps that pipe's write end open for as long as it lives,
# so the reader never sees end-of-file and the caller hangs although the start script
# has long exited. (Measured: `bun run <script>` -> bash -> `nohup ... > log 2>&1 &`
# holds the pipe for the server's whole lifetime; the same line run from an
# interactive Git Bash does not.) Redirecting the server's own stdout to a file does
# not help - on Windows a child receives every inheritable handle of its parent, not
# just its three standard streams, and the leaked handle is one of those.
# This script launches the server through the Windows shell (Start-Process with a
# window style => ShellExecuteEx), which creates the process WITHOUT handle
# inheritance, and lets that detached process open the log file itself.
#
# Exit codes: 0 = a server is listening on the port (started now, or already up and
# -Restart not given); 1 = it did not come up (the log tail is printed).
#
# Environment is inherited by the server as usual: UNREAL_PROJECT_ROOT,
# UNREAL_ENGINE_ROOT, UNREAL_MCP_PORT, UNREAL_MCP_SURFACE, ... (see run-server.ps1).

param(
    # Where the server's stdout+stderr go. Truncated on every start.
    # Default: <repo>\tmp\mcp-server.log (gitignored).
    [string]$LogFile,
    # Stop whatever is listening on the port first, then start.
    [switch]$Restart,
    # How long to wait for the port to start listening.
    [int]$TimeoutSec = 60,
    # The command the detached shell runs from the repo root. Override to run a
    # compiled server binary instead of `bun run mcp`.
    [string]$ServerCommand = "bun run mcp"
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$Port = if ($env:UNREAL_MCP_PORT) { [int]$env:UNREAL_MCP_PORT } else { 8765 }

if (-not $LogFile) { $LogFile = Join-Path $RepoRoot "tmp\mcp-server.log" }
if (-not [System.IO.Path]::IsPathRooted($LogFile)) { $LogFile = Join-Path (Get-Location).Path $LogFile }
$LogFile = [System.IO.Path]::GetFullPath($LogFile)

function Get-Listener {
    Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
}

if (Get-Listener) {
    if (-not $Restart) {
        Write-Host "MCP server already listening on 127.0.0.1:$Port - nothing to do (pass -Restart to replace it)"
        exit 0
    }
    Get-Listener | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object {
        Write-Host "stopping pid $_"
        Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue
    }
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Listener) -and ((Get-Date) -lt $deadline)) { Start-Sleep -Milliseconds 250 }
    if (Get-Listener) {
        Write-Host "error: port $Port is still bound after stopping its owner - not starting a second server"
        exit 1
    }
}

if ($ServerCommand -eq "bun run mcp") {
    if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
        Write-Host "error: 'bun' not found on PATH - install from https://bun.sh"
        exit 1
    }
    if (-not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
        Push-Location $RepoRoot
        try { & bun install } finally { Pop-Location }
    }
}

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $LogFile) | Out-Null

# cmd /s /c "<line>" strips exactly the outer pair of quotes and runs the rest
# verbatim, so the inner quoted paths survive spaces. The redirection is performed by
# the DETACHED cmd.exe - nothing of this script's own handles is involved.
$cmdLine = '/d /s /c "cd /d "{0}" && {1} > "{2}" 2>&1"' -f $RepoRoot, $ServerCommand, $LogFile
$proc = Start-Process -FilePath $env:ComSpec -ArgumentList $cmdLine -WindowStyle Hidden -PassThru

$deadline = (Get-Date).AddSeconds($TimeoutSec)
while ((Get-Date) -lt $deadline) {
    $listener = Get-Listener
    if ($listener) {
        $serverPid = $listener | Select-Object -ExpandProperty OwningProcess -Unique | Select-Object -First 1
        Write-Host "MCP server up on 127.0.0.1:$Port (pid $serverPid) - log: $LogFile"
        exit 0
    }
    if ($proc.HasExited) { break }
    Start-Sleep -Milliseconds 250
}

if ($proc.HasExited) {
    Write-Host "error: the server process exited before listening on $Port (exit code $($proc.ExitCode)) - log: $LogFile"
} else {
    Write-Host "error: nothing listening on $Port after ${TimeoutSec}s - the server may still be starting; log: $LogFile"
}
if (Test-Path $LogFile) {
    Write-Host "--- last log lines ---"
    Get-Content -Path $LogFile -Tail 20 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host $_ }
}
exit 1
