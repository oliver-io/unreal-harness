# Launch the Unreal Editor for a project. Generic - no project is hardcoded.
#
# Resolves the engine from UNREAL_ENGINE_ROOT and the project from
# UNREAL_PROJECT_ROOT (or -Project). Opens the GUI editor by default; pass
# -Headless to boot UnrealEditor-Cmd with -nullrhi (full editor boot, no GPU -
# the MCP bridge still comes up, so this is the mode for unattended MCP driving).
#
# Launches with -AutoDeclinePackageRecovery so an unclean prior shutdown doesn't
# block startup on the modal "Restore Packages" dialog. Note: that DISCARDS
# unsaved auto-save recovery data (stock UE has no no-prompt restore path).
#
#   scripts/launch-editor.ps1
#   scripts/launch-editor.ps1 -Headless
#   scripts/launch-editor.ps1 -Project C:\path\to\MyGame
#   scripts/launch-editor.ps1 -LogFile MyGame.log     # keep UE's default log name
#   scripts/launch-editor.ps1 -Focus                  # foreground the editor window when it appears
#   scripts/launch-editor.ps1 -Unattended             # unattended mode (docs/USAGE.md 1.15): never throttled,
#                                                     # PIE window never activated; refuses -Focus
#   scripts/launch-editor.ps1 -ExtraArgs '-MySwitch -MyKey="a b"'   # extra engine command-line arguments
#
# Env:
#   UNREAL_ENGINE_ROOT   engine root (dir containing Engine/)            [required]
#   UNREAL_PROJECT_ROOT  project root (dir containing the .uproject)     [required unless -Project]
#   UNREAL_MCP_UNATTENDED=1  same as -Unattended (the editor plugin reads it at startup)

param(
    [string]$Project = $env:UNREAL_PROJECT_ROOT,
    [switch]$Headless,
    # Editor log (-AbsLog). A bare filename lands in <project>\Saved\Logs\; a rooted
    # path is used as-is. Default: editor-gui.log (GUI) / editor-headless.log (-Headless).
    [string]$LogFile,
    # GUI only: block (up to 5 min) until the editor's main window exists, then bring
    # it to the foreground. Off by default so unattended/fleet launches never steal focus.
    [switch]$Focus,
    # Unattended mode (docs/USAGE.md 1.15): the editor is launched with -MCPUnattended and
    # UNREAL_MCP_UNATTENDED=1, so the plugin turns the mode on at startup - no background CPU
    # throttle, PIE windows shown without activation. Also on when UNREAL_MCP_UNATTENDED is
    # already set to a true value. Refuses -Focus (it would steal the foreground).
    [switch]$Unattended,
    # Extra engine command-line arguments, as ONE string appended verbatim to the editor's
    # command line (after the launcher's own flags). It is a raw command-line fragment:
    # separate arguments with spaces and quote a value that contains spaces the way the
    # engine expects it, e.g. -ExtraArgs '-MySwitch -MyKey="a b"'. One string (not an
    # array) on purpose: under `powershell -File` a second dash-prefixed token would be
    # bound as a launcher parameter (-log would prefix-match -LogFile). From bash, prefer
    # launch-editor.sh's `-- <arg>...` form, which builds this string for you.
    [string]$ExtraArgs
)

$ErrorActionPreference = "Stop"

function Resolve-UProject([string]$p) {
    if (-not $p) { Write-Host "error: no project - set UNREAL_PROJECT_ROOT or pass -Project."; exit 1 }
    if ($p -like "*.uproject") {
        if (-not (Test-Path $p)) { Write-Host "error: uproject not found: $p"; exit 1 }
        return (Resolve-Path $p).Path
    }
    if (-not (Test-Path $p)) { Write-Host "error: project path not found: $p"; exit 1 }
    $found = @(Get-ChildItem -Path $p -Filter *.uproject -File)
    if ($found.Count -eq 0) { Write-Host "error: no .uproject in $p"; exit 1 }
    if ($found.Count -gt 1) { Write-Host "error: multiple .uproject in $p - pass -Project <file>"; exit 1 }
    return $found[0].FullName
}

$engine = $env:UNREAL_ENGINE_ROOT
if (-not $engine) { Write-Host "error: UNREAL_ENGINE_ROOT is not set - run the onboard skill."; exit 1 }
if (-not (Test-Path (Join-Path $engine "Engine"))) {
    Write-Host "error: UNREAL_ENGINE_ROOT=$engine has no Engine/ - not an engine root."; exit 1
}

$unattendedEnv = "$env:UNREAL_MCP_UNATTENDED".Trim().ToLowerInvariant()
if ($unattendedEnv -in @("1", "true", "yes", "on")) { $Unattended = [switch]$true }
if ($Unattended -and $Focus) {
    Write-Host "error: -Focus brings the editor to the foreground; unattended mode never does. Drop one of them."; exit 1
}

$uproject = Resolve-UProject $Project
$binDir = Join-Path $engine "Engine\Binaries\Win64"
$logDir = Join-Path (Split-Path $uproject -Parent) "Saved\Logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$common = @("-AutoDeclinePackageRecovery")
if ($Headless) {
    $exe = Join-Path $binDir "UnrealEditor-Cmd.exe"
    $launchArgs = @($uproject, "-nullrhi", "-nosound", "-unattended", "-nopause", "-nosplash") + $common
    $logPath = Join-Path $logDir "editor-headless.log"
} else {
    $exe = Join-Path $binDir "UnrealEditor.exe"
    $launchArgs = @($uproject) + $common
    $logPath = Join-Path $logDir "editor-gui.log"
}
if ($LogFile) {
    if ([IO.Path]::IsPathRooted($LogFile)) { $logPath = $LogFile }
    else { $logPath = Join-Path $logDir $LogFile }
}
if (-not (Test-Path $exe)) {
    Write-Host "error: editor binary not found: $exe (build the engine/editor target first - scripts/build-editor.ps1)"; exit 1
}

$launchArgs += @("-stdout", "-FullStdOutLogOutput", "-AbsLog=$logPath")
if ($Unattended) {
    # Both: the switch shows in the editor's command line (and its log); the variable is what
    # survives a relaunch by a tool that does not pass switches through.
    $env:UNREAL_MCP_UNATTENDED = "1"
    $launchArgs += "-MCPUnattended"
}
# Start-Process joins -ArgumentList with single spaces and adds no quoting, so the
# -ExtraArgs fragment reaches the engine exactly as written.
$extra = "$ExtraArgs".Trim()
if ($extra) { $launchArgs += $extra }

Write-Host "=== Launching $(Split-Path $exe -Leaf) ==="
Write-Host "    project: $uproject"
if ($extra) { Write-Host "    extra args: $extra" }
if ($Unattended) { Write-Host "    unattended mode: no background CPU throttle, PIE windows shown without activation (the engine still shows its main window normally at launch)" }
$proc = Start-Process -FilePath $exe -ArgumentList $launchArgs -PassThru
Write-Host "    pid $($proc.Id); log: $logPath"
Write-Host "    The MCP bridge accepts commands once the editor finishes booting (poll mcp_status)."

if ($Focus -and -not $Headless) {
    if (-not ("UnrealHarness.Win32Focus" -as [type])) {
        Add-Type -Namespace UnrealHarness -Name Win32Focus -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
'@
    }
    Write-Host "    waiting for the editor window to focus it (-Focus)..."
    $deadline = (Get-Date).AddMinutes(5)
    while (-not $proc.HasExited -and $proc.MainWindowHandle -eq [IntPtr]::Zero -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        $proc.Refresh()
    }
    if (-not $proc.HasExited -and $proc.MainWindowHandle -ne [IntPtr]::Zero) {
        [void][UnrealHarness.Win32Focus]::ShowWindow($proc.MainWindowHandle, 5)
        [void][UnrealHarness.Win32Focus]::SetForegroundWindow($proc.MainWindowHandle)
    }
}
