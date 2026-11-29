#!/usr/bin/env bash
# Sourced (not executed) by this repo's bash wrappers before they hand their
# arguments AND environment to a NATIVE Windows program (powershell, bun, uv/python).
#
# Why: Git Bash / MSYS2 rewrites anything that LOOKS like a POSIX path into a
# Windows path before a native program sees it — command-line arguments, and the
# VALUES OF ENVIRONMENT VARIABLES too. An Unreal content path looks exactly like
# one, so `/Game/Maps/Arena` silently arrives as
# `C:/Program Files/Git/Game/Maps/Arena` — as an argument, or as
# `MAP=/Game/Maps/Arena some-wrapper.sh` — and the callee reports a missing asset.
#
# What this does instead — one deterministic rule, for arguments and environment:
#   - a value that names an EXISTING filesystem path (`/c/Projects/MyGame`) is
#     converted to its Windows form here, explicitly: every argument, and the
#     path-valued environment variables listed in MSYS_NATIVE_PATH_ENV (plus any
#     names the wrapper passes to msys_native_env);
#   - every other value (`/Game/...`, `/Script/...`, `/Engine/...`, switches, JSON,
#     and every environment variable not listed) is passed through byte-for-byte;
#   - MSYS's own guessing is then switched off — for arguments and for the
#     environment — for everything this wrapper execs.
#
# Usage:
#   source "${DIR}/_msys-args.sh"
#   msys_native_args "$@"            # also runs msys_native_env for the default list
#   exec native-program ${NATIVE_ARGS[@]+"${NATIVE_ARGS[@]}"}
#
#   msys_native_env MY_OUTPUT_DIR    # a wrapper with its own path-valued variable
#
# The switches (measured on Git for Windows 2.5x / msys2-runtime 3.6):
#   MSYS_NO_PATHCONV=1       Git for Windows only — turns off BOTH conversions.
#   MSYS2_ARG_CONV_EXCL='*'  MSYS2 — arguments only (does NOT cover the environment).
#   MSYS2_ENV_CONV_EXCL='*'  MSYS2 and Git for Windows — environment values only.
# PATH (and the few variables MSYS always translates itself, e.g. HOME/TMP/TEMP) are
# not affected by any of them.
#
# Outside MSYS (Linux/macOS) there is no `cygpath`, nothing is converted, and the
# exported variables are inert.

# Environment variables this repo's wrappers forward whose value is a filesystem
# path. A POSIX-form value (`/c/UE_5.7`) must be converted HERE, because MSYS's
# automatic conversion of the environment is switched off below.
MSYS_NATIVE_PATH_ENV=(UNREAL_ENGINE_ROOT UNREAL_PROJECT_ROOT UE_MCP_TEST_PROJECT)

# Convert the named environment variables when they hold an existing POSIX-form
# path, then switch off MSYS's rewriting of environment values for child programs.
msys_native_env() {
    local name value
    for name in "$@"; do
        value="${!name-}"
        if [[ "$value" == /* && -e "$value" ]] && command -v cygpath >/dev/null 2>&1; then
            export "${name}=$(cygpath -w "$value")"
        fi
    done
    export MSYS_NO_PATHCONV=1
    export MSYS2_ENV_CONV_EXCL='*'
}

msys_native_args() {
    NATIVE_ARGS=()
    local arg
    for arg in "$@"; do
        if [[ "$arg" == /* && -e "$arg" ]] && command -v cygpath >/dev/null 2>&1; then
            arg="$(cygpath -w "$arg")"
        fi
        NATIVE_ARGS+=("$arg")
    done
    # Git for Windows honours MSYS_NO_PATHCONV; MSYS2 proper honours the exclusion lists.
    export MSYS_NO_PATHCONV=1
    export MSYS2_ARG_CONV_EXCL='*'
    # The environment gets the same treatment (GAP-094): a `/Game/...` value in a
    # variable the caller set must reach the native program unchanged.
    msys_native_env "${MSYS_NATIVE_PATH_ENV[@]}"
}
