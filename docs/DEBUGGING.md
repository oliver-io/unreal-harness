# Debugging & Troubleshooting Guide

Setup-time troubleshooting for the two-process chain:

```
MCP client (Claude Code / Cursor / Windsurf)
    │  streamable-http → 127.0.0.1:8765/mcp
    ▼
MCP server (src/server/ — Bun/TypeScript)
    │  TCP/JSON → 127.0.0.1:55557
    ▼
Unreal Editor with the UnrealMCP plugin enabled
```

Each hop fails differently. Work top-down: server up? client connected? editor reachable?

For operational (post-setup) guidance — tool semantics, compile/save discipline,
per-domain foot-guns — see [`USAGE.md`](USAGE.md).

---

## 1. The server won't start

**`'bun' not found on PATH`** — the run scripts require [Bun](https://bun.sh/);
install it and re-run. There is no manual dependency step beyond `bun install`:
`bun run mcp` at the repo root resolves dependencies from the root `package.json`
+ `bun.lock` on first invocation. Do **not** hand-edit `node_modules` — that
bypasses the lockfile.

**`something is already listening on 127.0.0.1:8765`** — the run script refuses to
double-bind by design. The usual culprit is a stale/orphaned server from a previous
session (rarely an unrelated app). `scripts/stop-server.sh` / `scripts/stop-server.ps1`
kills the listener; then re-run `scripts/run-server.{sh,ps1}`.

**First start is slow** — dependency resolution happens on the first `bun install`.
Subsequent starts are fast.

**Sanity check the environment** (from the repo root):

```bash
bun run typecheck
```

This compiles the server without starting it (`bun run mcp` takes no flags — any
invocation boots a real server on :8765). Once the server *is* running, the real
probe is the §3 smoke sequence: `ping` → `mcp_status`.

## 2. The client doesn't see the tools

The server speaks **streamable-http**, not stdio. Wire it into the client as a URL
entry — do not configure a `command`/`args` stdio launch:

```json
{
  "mcpServers": {
    "unrealMCP": {
      "type": "http",
      "url": "http://127.0.0.1:8765/mcp"
    }
  }
}
```

(Claude Code: `.mcp.json` at the project root. Other clients: their MCP config
equivalent, using the same URL form.)

**Tools disappear mid-session** — client-side registry drift. Reconnect the MCP
server from the client; the MCP server process itself survives editor restarts and
client disconnects, so it almost never needs a bounce.

**Tools genuinely changed** (you edited a domain registry under
`src/server/src/domains/*.ts` or `register.ts`) — restart the server
(`stop-server` + `run-server`); the server serves the Zod tool catalog loaded at
startup.

## 3. Tools error: the editor isn't reachable

| Error | Meaning | Fix |
|---|---|---|
| `Failed to connect to Unreal Engine ... 127.0.0.1:55557` | Editor not running, or the UnrealMCP plugin isn't enabled in the project | Start the editor; check **Edit → Plugins → UnrealMCP** is enabled |
| `error_code: editor_not_ready` | The editor process is up but still initializing — the plugin's boot gate refuses dispatch until the editor is interactive | Normally invisible: the server **pends** calls up to ~120 s and proceeds automatically. Surfaces only on very long boots — poll `mcp_status` until `result.ready == true` |
| `error_code: pie_active` | A Play-In-Editor session is running; asset load/mutation commands are refused during PIE | Stop PIE (`pie_stop`) and retry. Read-only registry queries, PIE input/screenshots, and AI-runtime reads still work during PIE |
| Transient `connection forcibly closed` / reset on a single call | The editor was under heavy load (asset compiles, PIE churn) and dropped one TCP accept | Retry the call — the next attempt typically lands. If it persists, check the editor is responding at all |

Two probes cut through ambiguity, and both work while the editor is booting:

- `ping` — round-trips the whole chain with no editor work.
- `mcp_status` — returns `{ready, phase, pie_active}` from the plugin's network
  thread.

A good smoke sequence after first setup: `mcp_status` → `ping` → `asset_list`
(read) → any mutator with `dry_run=true`.

**Commands land on the wrong editor / asset saves hit file locks** — a **second
editor instance** is running. Only one process can bind :55557; the duplicate's
bind fails *silently* (just an error line in its own log — grep it for
`Failed to bind listener socket`), so it runs bridge-less while the first editor
keeps the bridge, and it can hold `.uasset` file locks that break saves. Fix:
close the instance that does **not** own port 55557. Details:
[`BUGS.md`](BUGS.md) → "Duplicate editor on :55557 fails its bind silently".

## 4. Environment-coupled tools return a structured error

A few tools depend on host-side environment; everything else editor-connected
works without these.

| Variable | Consumed by | Error when unset |
|---|---|---|
| `UNREAL_PROJECT_ROOT` | `editor_read_logs` (locates `Saved/Logs/MCP_Unified.log`), `editor_build_game_target` | `invalid_argument` naming the variable |
| `UNREAL_ENGINE_ROOT` | `editor_build_game_target` (locates `Engine/Build/BatchFiles/Build.bat`) | `invalid_argument` naming the variable |
| `GEMINI_API_KEY` (fallback: `GOOGLE_STUDIO_API_KEY`) | `video_analyze` / `pie_analyze` — a pure server-side Gemini call; the editor never sees the key | `"No Gemini API key configured. Set GEMINI_API_KEY (or GOOGLE_STUDIO_API_KEY) in the repo-root .env and restart the server."` |

Export them before `run-server`, or in a wrapper script. `editor_build_game_target`
discovers the `.uproject` by glob inside the project root and derives the UBT
target name from its filename (override with the `target` parameter).

For the video key, `scripts/google-key.sh` (`check` / `set`, key read from stdin)
stores `GOOGLE_STUDIO_API_KEY` in the gitignored repo-root `.env`, which Bun
auto-loads — restart the server afterwards. (`scripts/openai-key.sh` is the same
pattern for `OPENAI_API_KEY`, but that key feeds host-side art-generation skills
only — the server never uses it.) Video-analysis knobs — provider, model,
analysis fps, upload timeout — are the `UNREAL_MCP_VIDEO_*` env vars in
`src/server/src/config.ts`.

## 5. The editor logs say more than the response

Every `status: success` envelope means the command was *dispatched and handled* —
for side-effect-heavy paths, confirm via the matching read tool or the unified
log rather than the response alone. `editor_read_logs` (requires `UNREAL_PROJECT_ROOT`)
filters the single sequenced stream `[LOG:…] [PIE:…] [LIVECODING:…] [MCP:Command]`
server-side; `grep`/`category`/`since_seq` keep the output small.

## 6. Build scripts refuse with exit 75

C++ builds are serialized through the server's build lock (plain-HTTP `/build`
endpoints on the same :8765 listener). While another agent's build holds the
lock, the build scripts (e.g. `scripts/build-editor.ps1`) refuse **before**
invoking `Build.bat` — a *"can't build right now"* message and **exit code 75**.
This is not a failure: wait and poll `GET http://127.0.0.1:8765/build/status`
until `in_progress` is `false`, then re-run. **Never kill the other build.** A
crashed holder frees the lock automatically (PID liveness); a hung-but-alive one
is bounded by the lock TTL. Contract: [`USAGE.md`](USAGE.md) §2.17 / §3.6.

## 7. A successful build runs OLD code (external-plugin stale DLL)

**Symptom:** `build-editor.ps1` reports *"Build succeeded"*, the editor relaunches
and the module loads cleanly, but your C++ change has no effect (e.g. a new command
"does nothing").

**Which copy the editor loads — the rule.** UnrealMCP is loaded via
`AdditionalPluginDirectories` (it lives outside the project's `Plugins/`), and UBT writes
the freshly-built `UnrealEditor-UnrealMCP.dll` into the **project's** `Binaries/Win64`,
listing it in the project's `UnrealEditor.modules`. The engine resolves a module's DLL as
*(directory of the `.modules` manifest that lists the module) + (file name)*
(`FModuleManager::FindModulePathsInDirectory`, `Runtime/Core/Private/Modules/ModuleManager.cpp`):
every manifest on the search path whose BuildId matches the running build is read into one
module→path map, and a later-scanned manifest overwrites an earlier entry. So:

| `UnrealEditor.modules` in the plugin's `Binaries/Win64` | DLL the editor loads |
|---|---|
| **absent** (the normal by-reference state) | the **project's** `Binaries/Win64` copy — the one UBT just wrote. Nothing to sync; a DLL sitting in the plugin dir is never loaded. |
| present, BuildId **≠** the project's | still the project copy (the manifest is skipped as out of date; `LogModuleManager` logs "Skipping out-of-date modules"). |
| present, BuildId **=** the project's | the **plugin-dir** copy — stale unless it was synced. This is the state that produces the symptom above. |

`Sync-ExternalPluginBinaries` in `build-editor.ps1` exists for the third row: after a
successful build it brings the plugin-dir DLL/PDB in step with the project's and re-stamps a
plugin-owned manifest's BuildId, so that copy does not go stale. In the first two rows the
plugin-dir copy is not the one loaded, so whether it was synced does not matter.

What the sync does, in every row:

- It runs for each plugin directory under the harness's `src/Plugin/`, with or without a
  `UnrealEditor.modules` in that plugin's `Binaries/Win64`. With a manifest, the module DLLs
  are the ones it lists; without one, they are derived from the module names in the
  plugin's `.uplugin` (`UnrealEditor-<Module>.dll`, or the `-Win64-<Config>` variant).
- It copies only `.dll` and `.pdb` files. It never copies the project's
  `UnrealEditor.modules` and never creates a manifest in the plugin dir; an existing
  plugin-owned manifest only has its BuildId re-stamped.
- Files already identical to the project's copy (same size and SHA-256) are left alone —
  the script prints `plugin-sync (<Plugin>): already up to date`.
- It cannot fail the build. If a copy fails — typically the plugin-dir DLL is locked
  because an editor that loaded it is still running — the sync stops and prints
  `plugin-sync WARNING: …` followed by a reminder that the editor may load a stale plugin
  DLL. That reminder matters only in the third row; the remedy is to close the editor and
  re-run the build.
- It only runs through that script. A build started any other way (IDE, raw `Build.bat`,
  the `editor_build_game_target` tool) leaves the plugin dir untouched.

**Fix:** find out which row you are in, then make it the first one.

```sh
PROJ="<project>/Binaries/Win64"
PLUG="<harness>/src/Plugin/UnrealMCP/Binaries/Win64"
ls -la "$PROJ/UnrealEditor-UnrealMCP.dll" "$PLUG/" 2>/dev/null   # is there a $PLUG/UnrealEditor.modules?
```

- A `UnrealEditor.modules` in `$PLUG` → close the editor and delete **that manifest** (never
  replace it with a copy of the project's — see the "never copy the project's
  `UnrealEditor.modules`" rule in `CLAUDE.md`). The project manifest then governs the load.
- No manifest in `$PLUG` and the change still has no effect → the stale-DLL theory is wrong
  for this case. Check that the build actually relinked the module (the `$PROJ` DLL timestamp
  is newer than your edit), that the editor was restarted after the build, and the editor log
  line that names the `UnrealEditor-UnrealMCP.dll` path it loaded. The log is
  `<project>/Saved/Logs/editor-gui.log` (`editor-headless.log` for `-Headless`) when the
  editor was started by `scripts/launch-editor.ps1`, unless `-LogFile` named another file.

See also [`EDITOR-STREAMING.md`](EDITOR-STREAMING.md) §7.
