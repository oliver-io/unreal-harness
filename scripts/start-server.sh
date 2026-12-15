#!/usr/bin/env bash
# Start the MCP server (Bun) DETACHED, with its output in a log file, and return as
# soon as it is listening. The daemon form of run-server.sh — use this from wrappers,
# hooks and anything else that must not block on (or be blocked by) the server.
#
#   scripts/start-server.sh                       # start if not already listening
#   scripts/start-server.sh --restart             # stop the current listener first
#   scripts/start-server.sh --log /c/proj/tmp/mcp-server.log
#   scripts/start-server.sh --timeout 120
#   scripts/start-server.sh --keep-logs 20        # earlier logs kept beside the log (default 10, 0 = none)
#
# Safe to pipe: `scripts/start-server.sh --restart | tail -5` returns as soon as the
# script does — also when it is reached through a package script (`bun run …`) or an
# agent harness. Do NOT daemonize run-server.sh yourself with `nohup … > log 2>&1 &`
# on Windows: launched that way from a package script, the server keeps the caller's
# pipe open for its whole lifetime, so whoever reads the start command's output never
# sees end-of-file. start-server.ps1 explains the mechanism; on Windows this wrapper
# delegates to it.
#
# Exit codes: 0 = a server is listening (started now, or already up without
# --restart); 1 = it did not come up (the log tail is printed).
#
# Environment is inherited by the server: UNREAL_PROJECT_ROOT, UNREAL_ENGINE_ROOT,
# UNREAL_MCP_PORT, UNREAL_MCP_SURFACE, … (see run-server.sh).

set -e

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${DIR}/.." && pwd)"
PORT="${UNREAL_MCP_PORT:-8765}"

LOG_FILE=""
RESTART=0
TIMEOUT=60
KEEP_LOGS=10
while [[ $# -gt 0 ]]; do
  case "$1" in
    --log)      LOG_FILE="${2:?--log needs a file path}"; shift 2 ;;
    --restart|--force|-f) RESTART=1; shift ;;
    --timeout)  TIMEOUT="${2:?--timeout needs a number of seconds}"; shift 2 ;;
    --keep-logs) KEEP_LOGS="${2:?--keep-logs needs a number}"; shift 2 ;;
    *) echo "error: unknown argument '$1' (expected --log FILE, --restart, --timeout SECONDS, --keep-logs N)" >&2; exit 1 ;;
  esac
done

# ── Windows (Git Bash / MSYS): delegate to the PowerShell implementation ─────────
if command -v powershell.exe >/dev/null 2>&1 && command -v cygpath >/dev/null 2>&1; then
  if command -v pwsh >/dev/null 2>&1; then PSH=pwsh; else PSH=powershell.exe; fi
  PS_ARGS=(-TimeoutSec "$TIMEOUT" -KeepLogs "$KEEP_LOGS")
  if [[ -n "$LOG_FILE" ]]; then PS_ARGS+=(-LogFile "$(cygpath -w "$LOG_FILE")"); fi
  if [[ "$RESTART" -eq 1 ]]; then PS_ARGS+=(-Restart); fi
  # Every argument path is already in Windows form; keep MSYS from rewriting anything
  # else — arguments and environment values alike (a `/Game/...` value in a variable
  # the server inherits must arrive unchanged; POSIX-form UNREAL_*_ROOT paths are
  # converted explicitly). See _msys-args.sh.
  source "${DIR}/_msys-args.sh"
  export MSYS_NO_PATHCONV=1
  export MSYS2_ARG_CONV_EXCL='*'
  msys_native_env "${MSYS_NATIVE_PATH_ENV[@]}"
  exec "$PSH" -NoProfile -ExecutionPolicy Bypass -File "$(cygpath -w "${DIR}/start-server.ps1")" "${PS_ARGS[@]}"
fi

# ── POSIX ────────────────────────────────────────────────────────────────────────
[[ -n "$LOG_FILE" ]] || LOG_FILE="${REPO_ROOT}/tmp/mcp-server.log"

listener_pids() { lsof -tiTCP:"${PORT}" -sTCP:LISTEN 2>/dev/null || true; }

if ! command -v lsof >/dev/null 2>&1; then
  echo "error: need lsof to find the listener on ${PORT}" >&2
  exit 1
fi
if ! command -v bun >/dev/null 2>&1; then
  echo "error: 'bun' not found on PATH - install from https://bun.sh" >&2
  exit 1
fi

if [[ -n "$(listener_pids)" ]]; then
  if [[ "$RESTART" -ne 1 ]]; then
    echo "MCP server already listening on 127.0.0.1:${PORT} - nothing to do (pass --restart to replace it)"
    exit 0
  fi
  for pid in $(listener_pids); do echo "stopping pid ${pid}"; kill "${pid}" 2>/dev/null || true; done
  for _ in $(seq 1 60); do [[ -z "$(listener_pids)" ]] && break; sleep 0.25; done
  if [[ -n "$(listener_pids)" ]]; then
    echo "error: port ${PORT} is still bound after stopping its owner - not starting a second server" >&2
    exit 1
  fi
fi

cd "${REPO_ROOT}"
[ -d node_modules ] || bun install
mkdir -p "$(dirname "${LOG_FILE}")"

# Keep the previous run's log (same rule as start-server.ps1): a non-empty log is renamed
# to <name>.<yyyymmdd-HHMMSS><ext> by its last write time, the newest KEEP_LOGS are left.
if [[ "${KEEP_LOGS}" -gt 0 && -s "${LOG_FILE}" ]]; then
  log_dir="$(dirname "${LOG_FILE}")"; log_name="$(basename "${LOG_FILE}")"
  if [[ "${log_name}" == *.* ]]; then log_stem="${log_name%.*}"; log_ext=".${log_name##*.}"; else log_stem="${log_name}"; log_ext=""; fi
  stamp="$(date -r "${LOG_FILE}" +%Y%m%d-%H%M%S)"
  if mv -f "${LOG_FILE}" "${log_dir}/${log_stem}.${stamp}${log_ext}"; then
    echo "previous log kept: ${log_dir}/${log_stem}.${stamp}${log_ext}"
  else
    echo "warning: could not keep the previous log - it will be overwritten" >&2
  fi
  ls -1 "${log_dir}" | grep -E "^${log_stem//./\\.}\\.[0-9]{8}-[0-9]{6}${log_ext//./\\.}\$" | sort -r | tail -n +$((KEEP_LOGS + 1)) |
    while IFS= read -r old_log; do rm -f "${log_dir}/${old_log}"; done
fi

# All three standard streams are detached from the caller, so no pipe is held open.
nohup bun run mcp >"${LOG_FILE}" 2>&1 </dev/null &
SERVER_PID=$!
disown "${SERVER_PID}" 2>/dev/null || true

for _ in $(seq 1 $((TIMEOUT * 4))); do
  if [[ -n "$(listener_pids)" ]]; then
    echo "MCP server up on 127.0.0.1:${PORT} (pid $(listener_pids | head -n 1)) - log: ${LOG_FILE}"
    exit 0
  fi
  kill -0 "${SERVER_PID}" 2>/dev/null || break
  sleep 0.25
done

echo "error: nothing listening on ${PORT} - log: ${LOG_FILE}" >&2
echo "--- last log lines ---" >&2
tail -n 20 "${LOG_FILE}" >&2 2>/dev/null || true
exit 1
