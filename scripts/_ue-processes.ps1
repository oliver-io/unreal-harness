# Which running processes are Unreal Engine's -- the image-name rules the stop script
# uses. Dot-source it (`. "$PSScriptRoot\_ue-processes.ps1"`); it only defines functions
# and has no side effects, so src/server/test/ue_processes.test.ts can load it alone.
#
# UE binaries are not always named by their bare base name: a program built in a
# non-default configuration -- and on some engine builds every program -- gets a
# "-<Platform>-<Configuration>" suffix, e.g. CrashReportClientEditor-Win64-Development.exe,
# UnrealEditor-Win64-DebugGame.exe, ShaderCompileWorker-Win64-Debug.exe. Exact-name
# matching left those running (GAP-121). The rule is therefore: the base name itself,
# or the base name followed by "-" and anything.

# Image base names that only Unreal Engine uses. UnrealEditor-Cmd is covered by the
# "UnrealEditor-" prefix; CrashReportClientEditor is listed because it does not start
# with "CrashReportClient-".
$script:UnrealUniqueImageBases = @(
    "UnrealEditor",
    "CrashReportClient", "CrashReportClientEditor",
    "ShaderCompileWorker", "UnrealLightmass", "InterchangeWorker"
)

# Image base names other applications also use (Chrome / Discord / the Epic Games
# Launcher ship their own). The stop script kills these only from under the engine root.
$script:UnrealSharedImageBases = @("EpicWebHelper", "crashpad_handler")

function Test-ImageNameMatchesBase {
    param([string]$Name, [string[]]$Bases)
    if (-not $Name) { return $false }
    # Get-Process reports ProcessName without ".exe"; accept either spelling.
    if ($Name.EndsWith(".exe", [System.StringComparison]::OrdinalIgnoreCase)) {
        $Name = $Name.Substring(0, $Name.Length - 4)
    }
    foreach ($b in $Bases) {
        if ($Name.Equals($b, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
        if ($Name.StartsWith("$b-", [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}

# True when the image name is one only Unreal Engine uses (any configuration suffix).
function Test-UnrealUniqueImageName {
    param([string]$Name)
    Test-ImageNameMatchesBase -Name $Name -Bases $script:UnrealUniqueImageBases
}

# True when the image name is a shared one (still needs the engine-root path check).
function Test-UnrealSharedImageName {
    param([string]$Name)
    Test-ImageNameMatchesBase -Name $Name -Bases $script:UnrealSharedImageBases
}

# True when $Path lies under $EngineRoot (case-insensitive, whole path segment).
function Test-PathUnderEngineRoot {
    param([string]$Path, [string]$EngineRoot)
    if (-not $Path -or -not $EngineRoot) { return $false }
    $root = $EngineRoot.TrimEnd('\', '/') + '\'
    $p = $Path -replace '/', '\'
    $root = $root -replace '/', '\'
    return $p.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)
}
