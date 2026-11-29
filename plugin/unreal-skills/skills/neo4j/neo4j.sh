#!/usr/bin/env bash
# Thin wrapper for the generic Unreal -> Neo4j ingester (bundled sibling tool/). Forwards
# all args to its CLI. Runs `bun install` once if deps are missing. Generic — no project
# hardcoded; scope with the CLI's selector flags. See tool/README.md.
#
#   neo4j.sh discover
#   neo4j.sh ingest --class StateTree
#   neo4j.sh query "MATCH (n) RETURN labels(n)[0], count(*)"
#
# Env (see README): MCP_URL, NEO4J_URI, NEO4J_USER, NEO4J_PASS (required for graph ops).
set -euo pipefail
tool="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/tool"
[ -d "$tool/node_modules" ] || { echo "=== installing deps (first run) ==="; (cd "$tool" && bun install); }

# Git Bash / MSYS rewrites any argument that looks like a POSIX path before a native
# program (bun) sees it, which turns an Unreal content path such as /Game/AI into
# C:/Program Files/Git/Game/AI. Convert only arguments that name an EXISTING filesystem
# path, pass the rest through untouched, and switch the automatic rewriting off.
# (Inlined rather than sourced: this skill ships standalone, outside the harness repo.)
args=()
for arg in "$@"; do
  if [[ "$arg" == /* && -e "$arg" ]] && command -v cygpath >/dev/null 2>&1; then
    arg="$(cygpath -w "$arg")"
  fi
  args+=("$arg")
done
export MSYS_NO_PATHCONV=1
export MSYS2_ARG_CONV_EXCL='*'
# Environment VALUES are rewritten the same way (`ROOT=/Game/AI neo4j.sh …`); the
# argument exclusion above does not cover them on MSYS2.
export MSYS2_ENV_CONV_EXCL='*'

cd "$tool"
exec bun run src/cli.ts ${args[@]+"${args[@]}"}
