# Build an Unreal project's editor target. Generic -- no project is hardcoded.
#
# Resolves the engine from UNREAL_ENGINE_ROOT and the project from
# UNREAL_PROJECT_ROOT (or -Project). Builds <ProjectName>Editor by default.
# Building compiles the project module plus every enabled plugin (including the
# UnrealMCP plugin loaded from this repo), which is what makes the C++ loadable.
#
#   scripts/build-editor.ps1
#   scripts/build-editor.ps1 -Project C:\path\to\MyGame
#   scripts/build-editor.ps1 -Target MyGame -Configuration Shipping
#   scripts/build-editor.ps1 -CommitPerActionGB 3 -CommitReserveGB 4    # bound parallel compiles by free commit
#   scripts/build-editor.ps1 -CommitPerActionGB 3 -CommitReserveGB 4 -PlanOnly   # print the choice, build nothing
#
# Env:
#   UNREAL_ENGINE_ROOT   engine root (dir containing Engine/)              [required]
#   UNREAL_PROJECT_ROOT  project root (dir containing the .uproject)       [required unless -Project]
# Set these via the `onboard` skill.

param(
    [string]$Project = $env:UNREAL_PROJECT_ROOT,
    [string]$Target,
    [string]$Configuration = "Development",
    # UBA (Unreal Build Accelerator) kills compile workers when system COMMIT charge
    # nears the commit limit ("Killed process ... Low on memory (131.2gb/137.4gb),
    # kill threshold 130.5gb"). NOTE (corrected 2026-07-20): that check is CORRECT,
    # not buggy — this box has ~32 GB RAM plus a large pagefile, and a leaked bun MCP
    # server holding 58 GB of COMMIT (with a 60 MB working set, so it hides from any
    # RAM/working-set check) really had it at the limit. Bouncing the server dropped
    # commit 126 GB -> 68 GB. So: if UBA starts killing workers, FIRST check
    # `Get-Process bun | Select PrivateMemorySize64` and bounce run-server.ps1 —
    # do not assume UBA is lying. -NoUBA stays the default because UBA's parallelism
    # is a poor fit for 32 GB regardless; pass -UseUBA to opt back in.
    [switch]$UseUBA,
    # Parallel compile bound. UnrealBuildTool sizes its parallel actions from free PHYSICAL
    # memory at 1.5 GB an action (ParallelExecutor.MemoryPerActionBytes), one per physical
    # core. A machine whose limit is COMMIT (RAM + page file), with unity compiles that
    # commit more than that each, runs out mid-build: cl.exe "C1076 / paging file too small",
    # compiles lost, or the whole machine at commit 0.
    #   -MaxParallelActions N   passed to UBT as -MaxParallelActions=N (BuildConfiguration.cs;
    #                           an absolute count). 0 = not passed: UBT's own default.
    #   -CommitPerActionGB G    what one compile of THIS project commits at its peak (measure
    #                           it: the largest cl.exe private bytes of a build). When > 0 and
    #                           -MaxParallelActions is 0, the count is taken from free commit
    #                           at launch: floor((free - CommitReserveGB) / G), at least 1.
    #                           A count at or over the physical core count is not passed
    #                           (UBT's default is already that), so a machine with room
    #                           builds exactly as before. 0 = no bound (the default).
    #   -CommitReserveGB R      commit left alone by that sum (linker, the rest of the machine).
    #   -PlanOnly               print the free commit and the count that would be used; no
    #                           lock, no build; exit 0.
    [int]$MaxParallelActions = 0,
    [double]$CommitPerActionGB = 0,
    [double]$CommitReserveGB = 0,
    [switch]$PlanOnly
)

$ErrorActionPreference = "Stop"

function Resolve-UProject([string]$p) {
    if (-not $p) { Write-Host "error: no project -- set UNREAL_PROJECT_ROOT or pass -Project."; exit 1 }
    if ($p -like "*.uproject") {
        if (-not (Test-Path $p)) { Write-Host "error: uproject not found: $p"; exit 1 }
        return (Resolve-Path $p).Path
    }
    if (-not (Test-Path $p)) { Write-Host "error: project path not found: $p"; exit 1 }
    $found = @(Get-ChildItem -Path $p -Filter *.uproject -File)
    if ($found.Count -eq 0) { Write-Host "error: no .uproject in $p"; exit 1 }
    if ($found.Count -gt 1) { Write-Host "error: multiple .uproject in $p -- pass -Project <file>"; exit 1 }
    return $found[0].FullName
}

$engine = $env:UNREAL_ENGINE_ROOT
if (-not $engine) { Write-Host "error: UNREAL_ENGINE_ROOT is not set -- run the onboard skill."; exit 1 }
if (-not (Test-Path (Join-Path $engine "Engine"))) {
    Write-Host "error: UNREAL_ENGINE_ROOT=$engine has no Engine/ -- not an engine root."; exit 1
}

$uproject = Resolve-UProject $Project
$projName = [IO.Path]::GetFileNameWithoutExtension($uproject)
if (-not $Target) { $Target = "${projName}Editor" }

$buildBat = Join-Path $engine "Engine\Build\BatchFiles\Build.bat"
if (-not (Test-Path $buildBat)) { Write-Host "error: Build.bat not found at $buildBat"; exit 1 }

# GAP-058: UBT outputs the modules of an "external" plugin (one referenced via
# AdditionalPluginDirectories, i.e. NOT under the project's own Plugins/ folder) into the PROJECT's
# Binaries and lists them in the project's UnrealEditor.modules. The editor loads a module from the
# directory of whichever .modules manifest lists it (docs/DEBUGGING.md section 7):
#   - NO manifest in the plugin's Binaries (the normal by-reference state), or one whose BuildId
#     differs from the project's -> the PROJECT's copy loads: the one UBT just wrote. Nothing to sync.
#   - a manifest in the plugin's Binaries with the SAME BuildId -> the PLUGIN-dir copy loads, and it
#     is stale unless synced. That is the only state in which a good rebuild "has no effect".
# The sync below exists for that last case: after a good build it brings each plugin module DLL+PDB
# in the plugin's Binaries in step with the project's and re-stamps a plugin-owned manifest's
# BuildId, so the plugin-dir copy can never be the stale one that gets loaded.
#
# Which DLLs belong to a plugin: its own UnrealEditor.modules when it has one, otherwise the module
# names declared in its .uplugin (the normal case -- an external plugin's Binaries dir carries only
# the .dll/.pdb, and the PROJECT's UnrealEditor.modules governs the load). The project's
# UnrealEditor.modules is NEVER copied into the plugin dir (a duplicate manifest makes the editor
# refuse the module); a plugin-owned manifest, if one exists, only gets its BuildId re-stamped.
# Files already identical to the project's copy are left untouched, so building a non-editor target
# while the editor is open (plugin DLL locked, but unchanged) stays quiet.
function Test-SameFileContent([string]$A, [string]$B) {
    if (-not (Test-Path $A) -or -not (Test-Path $B)) { return $false }
    if ((Get-Item $A).Length -ne (Get-Item $B).Length) { return $false }
    return ((Get-FileHash $A -Algorithm SHA256).Hash -eq (Get-FileHash $B -Algorithm SHA256).Hash)
}

function Sync-ExternalPluginBinaries([string]$Uproject) {
    try {
        $projBin = Join-Path (Split-Path $Uproject -Parent) "Binaries\Win64"
        $projModules = Join-Path $projBin "UnrealEditor.modules"
        $pluginRoot = Join-Path $PSScriptRoot "..\src\Plugin"
        if (-not (Test-Path $projBin) -or -not (Test-Path $pluginRoot)) { return }
        $projBuildId = ""
        if (Test-Path $projModules) {
            $projBuildId = ([regex]::Match((Get-Content $projModules -Raw), '"BuildId"\s*:\s*"([^"]+)"')).Groups[1].Value
        }
        foreach ($pdir in (Get-ChildItem -Path $pluginRoot -Directory)) {
            $pBin = Join-Path $pdir.FullName "Binaries\Win64"
            $pModules = Join-Path $pBin "UnrealEditor.modules"
            $hasManifest = Test-Path $pModules

            $dlls = @()
            if ($hasManifest) {
                foreach ($mp in [regex]::Matches((Get-Content $pModules -Raw), '"[^"]+"\s*:\s*"([^"]+\.dll)"')) {
                    $dlls += $mp.Groups[1].Value
                }
            } else {
                foreach ($up in @(Get-ChildItem -Path $pdir.FullName -Filter *.uplugin -File)) {
                    $desc = Get-Content $up.FullName -Raw | ConvertFrom-Json
                    foreach ($m in @($desc.Modules)) {
                        if (-not $m.Name) { continue }
                        # UnrealEditor-<Module>.dll (Development) or UnrealEditor-<Module>-Win64-<Config>.dll
                        $rx = '^UnrealEditor-' + [regex]::Escape($m.Name) + '(-Win64-[A-Za-z]+)?\.dll$'
                        foreach ($f in @(Get-ChildItem -Path $projBin -Filter "UnrealEditor-$($m.Name)*.dll" -File)) {
                            if ($f.Name -match $rx) { $dlls += $f.Name }
                        }
                    }
                }
            }

            $matched = @()
            $copied = @()
            foreach ($dll in $dlls) {
                $src = Join-Path $projBin $dll
                if (-not (Test-Path $src)) { continue }    # UBT didn't put this module in the project Binaries -> leave plugin copy
                $matched += $dll
                foreach ($name in @($dll, [IO.Path]::ChangeExtension($dll, ".pdb"))) {
                    $from = Join-Path $projBin $name
                    $to = Join-Path $pBin $name
                    if (-not (Test-Path $from)) { continue }
                    if (Test-SameFileContent $from $to) { continue }
                    New-Item -ItemType Directory -Force -Path $pBin | Out-Null
                    Copy-Item $from $to -Force
                    $copied += $name
                }
            }
            if ($hasManifest -and $matched.Count -gt 0 -and $projBuildId) {
                (Get-Content $pModules -Raw) -replace '("BuildId"\s*:\s*")[^"]+(")', ('${1}' + $projBuildId + '${2}') |
                    Set-Content $pModules -NoNewline -Encoding utf8
            }
            if ($copied.Count -gt 0) {
                Write-Host "    plugin-sync ($($pdir.Name)): $($copied -join ', ')  [BuildId $projBuildId]"
            } elseif ($matched.Count -gt 0) {
                Write-Host "    plugin-sync ($($pdir.Name)): already up to date"
            }
        }
    } catch {
        Write-Host "    plugin-sync WARNING: $($_.Exception.Message)"  # never fail the build over a sync hiccup
        Write-Host "    plugin-sync WARNING: the editor may load a STALE plugin DLL -- close the editor and re-run the build (docs/DEBUGGING.md section 7)."
    }
}

# The parallel-action count for this build: @{ Count; Line }. Count 0 = pass nothing to UBT.
function Get-ParallelActionPlan([int]$Explicit, [double]$PerActionGB, [double]$ReserveGB) {
    if ($Explicit -gt 0) {
        return @{ Count = $Explicit; Line = "parallel actions: $Explicit (-MaxParallelActions given)" }
    }
    if ($PerActionGB -le 0) {
        return @{ Count = 0; Line = "parallel actions: UnrealBuildTool's default (no -CommitPerActionGB)" }
    }
    $freeGB = $null; $cores = 0
    try {
        $freeGB = [math]::Round((Get-CimInstance Win32_OperatingSystem).FreeVirtualMemory / 1MB, 1)
        $cores = [int](Get-CimInstance Win32_Processor | Measure-Object NumberOfCores -Sum).Sum
    } catch { }
    if ($null -eq $freeGB -or $cores -le 0) {
        return @{ Count = 0; Line = "parallel actions: UnrealBuildTool's default (free commit / core count could not be read)" }
    }
    $fit = [int][math]::Max(1, [math]::Floor(($freeGB - $ReserveGB) / $PerActionGB))
    $sum = "free commit $freeGB GB, $PerActionGB GB an action, $ReserveGB GB kept, $cores physical cores"
    if ($fit -ge $cores) {
        return @{ Count = 0; Line = "parallel actions: UnrealBuildTool's default ($sum -> room for $fit)" }
    }
    return @{ Count = $fit; Line = "parallel actions: $fit of $cores ($sum)" }
}

$plan = Get-ParallelActionPlan -Explicit $MaxParallelActions -PerActionGB $CommitPerActionGB -ReserveGB $CommitReserveGB
if ($PlanOnly) {
    Write-Host "    $($plan.Line)"
    exit 0
}

# Coordinate with other agents: refuse if a build is already running, register
# ours (with this script's PID) otherwise. Released in finally -- even on failure.
. (Join-Path $PSScriptRoot "build-coord.ps1")
$label = if ($env:CLAUDE_BUILD_LABEL) { $env:CLAUDE_BUILD_LABEL } else { "build-editor:$Target" }
$buildId = Enter-BuildLock -Target "$Target Win64 $Configuration" -Label $label

try {
    Write-Host "=== Building $Target ($Configuration, Win64) ==="
    Write-Host "    project: $uproject"
    $extraArgs = @()
    if (-not $UseUBA) { $extraArgs += "-NoUBA" }
    Write-Host "    $($plan.Line)"
    if ($plan.Count -gt 0) { $extraArgs += "-MaxParallelActions=$($plan.Count)" }
    & $buildBat $Target Win64 $Configuration "-Project=$uproject" -WaitMutex @extraArgs
    $code = $LASTEXITCODE
    if ($code -eq 0) {
        Write-Host "=== Build succeeded ==="
        Sync-ExternalPluginBinaries -Uproject $uproject
    }
    else { Write-Host "=== Build FAILED (exit $code) ===" }
} finally {
    Exit-BuildLock -BuildId $buildId
}
exit $code
