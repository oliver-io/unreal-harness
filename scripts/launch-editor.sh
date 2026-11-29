#!/usr/bin/env bash
# Launch the Unreal Editor for a project (generic; reads UNREAL_ENGINE_ROOT +
# UNREAL_PROJECT_ROOT). Thin wrapper over launch-editor.ps1 — UE is Windows-only.
# Launcher args pass through, e.g.:
#   scripts/launch-editor.sh
#   scripts/launch-editor.sh -Headless
#   scripts/launch-editor.sh -Project /c/path/to/MyGame
#
# Everything after a literal `--` is an extra ENGINE command-line argument, one per
# shell word, forwarded as launch-editor.ps1's -ExtraArgs string:
#   scripts/launch-editor.sh -Headless -- -MySwitch "-MyKey=a b"
# A word containing whitespace is quoted for the engine (-MyKey="a b"; a bare value
# becomes "a b"); a word that already contains a double quote is passed verbatim.
# These words are exempt from MSYS path conversion, so /Game/Maps/Foo stays as typed.
# Don't combine `--` with an explicit -ExtraArgs (PowerShell rejects the duplicate).
set -e

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PS1="${DIR}/launch-editor.ps1"

if command -v pwsh >/dev/null 2>&1; then PSH=pwsh; else PSH=powershell.exe; fi
if command -v cygpath >/dev/null 2>&1; then PS1="$(cygpath -w "$PS1")"; fi

# Split at the first `--`: launcher parameters before it, engine arguments after it.
LAUNCHER_ARGS=()
EXTRA=""
past_separator=0
for arg in "$@"; do
    if [[ $past_separator -eq 0 ]]; then
        if [[ "$arg" == "--" ]]; then past_separator=1; else LAUNCHER_ARGS+=("$arg"); fi
        continue
    fi
    [[ -n "$arg" ]] || continue
    if [[ "$arg" =~ [[:space:]] && "$arg" != *\"* ]]; then
        if [[ "$arg" =~ ^(-[^=[:space:]]+=)(.*)$ ]]; then
            arg="${BASH_REMATCH[1]}\"${BASH_REMATCH[2]}\""
        else
            arg="\"${arg}\""
        fi
    fi
    EXTRA+="${EXTRA:+ }${arg}"
done

# Launcher parameters: a word naming an existing path (-Project /c/path/to/MyGame) is
# converted to Windows form, anything else is forwarded untouched; MSYS's automatic
# path conversion is then off for the exec below (see _msys-args.sh), which is also
# what keeps the engine arguments after `--` exactly as typed.
source "${DIR}/_msys-args.sh"
msys_native_args ${LAUNCHER_ARGS[@]+"${LAUNCHER_ARGS[@]}"}
PS_ARGS=(${NATIVE_ARGS[@]+"${NATIVE_ARGS[@]}"})

if [[ -n "$EXTRA" ]]; then
    # One token in -Name:value form, so PowerShell binds the whole fragment to -ExtraArgs
    # even though it starts with a dash.
    PS_ARGS+=("-ExtraArgs:${EXTRA}")
fi

exec "$PSH" -NoProfile -ExecutionPolicy Bypass -File "$PS1" ${PS_ARGS[@]+"${PS_ARGS[@]}"}
