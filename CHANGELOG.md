# Changelog — MCP server (`src/server/`)

Notable changes to the Bun/TypeScript MCP server. Newest first; add an entry in the
same change that alters behavior.

## Blender round trips and import safety

- Added `bun blender:roundtrip` to check out an Unreal mesh and optional take,
  edit in Blender, preview, then duplicate or update with backup and fresh reload.
  Blender shows native socket guides. Unreal retains mesh and skeleton ownership.
- Support Nanite static mesh delivery and source-aware checkout and return,
  including separate high-resolution sources, source previews and fallback checks.
- Skip confirmed exited Windows editor processes during write checks.
- Reject stale deliveries, concurrent project editors and active builds on
  the applicable paths. Bound commandlet and Blender waits. Verify rest bounds,
  authored corner normals, vertex colours and material channel routing.
- Regenerate old Blender deliveries to include FBX hashes and surface references.
  Use `blender inspect FILE` and `blender open [FILE]` for the standalone CLI.

## Unreleased

- Added [Blender delivery into Unreal](scripts/blender-ue/README.md) at the
  harness root. Preview, apply, inspect and update Blender packages through
  Unreal commandlets with independent asset readback and optional rendering.

- Added `bun blender` with live session identity checks, copy-on-write edits,
  studio diagnostics and videos, mesh and material manifests, texture packaging
  and verified FBX delivery. See the [Blender workflow](plugin/unreal-skills/skills/blender/WORKFLOW.md).

- Added five Blender skills with an optional live MCP bridge, isolated recipe builds,
  multi-view review, mesh and skinning reports, and a Blender FBX round-trip check.

- **`fab_*` online half (2026-12-20)** — five bridge tools over the owner's Fab library through the editor's Fab
  session (plugin protocol 19, `PLUGIN_PROTOCOL.fabRemote`; refused below it with `feature_disabled`, nothing sent):
  `fab_login_status`, `fab_remote_library_list` (paged), `fab_remote_asset_detail`, `fab_remote_download` (into the
  harness download cache, `UNREAL_MCP_FAB_CACHE_DIR`; `dry_run` defaults to true; never into a non-empty folder) and
  `fab_remote_job_status`. List / detail poll their editor job for up to `wait_seconds`. `fab_add_to_project` now also
  places a complete harness-cached pack (`result.source`), `fab_library_list` reports `harness_cache`, and
  `fab_verify_install` works for packs the launcher never saw. New `src/domains/fab_remote.ts`, `src/fab/cache.ts`.
  Tests: `test/fab_remote.test.ts` (17), `test/fab.test.ts` (+6); `tests/integration/test_fab.py`;
  `tests/harness/operations.py` regenerated (also picks up the protocol-18 `rvt_*` / `landscape_set_virtual_textures`
  operations it had missed); `tool_schemas.json` regenerated. Docs: USAGE §2.25.1. Needs the plugin rebuild.

- **`fab_*` domain (2026-12-20)** — five server-local tools over the Fab packs the Epic Games Launcher has already
  downloaded, local only (no network, no login, no tokens): `fab_library_list`, `fab_asset_detail`, `fab_download_status`,
  `fab_add_to_project` (the launcher's Add to Project copy — `<pack>/Content/**` into `<project>/Content/**`, existing
  files skipped and reported, never overwritten, exclusive create; engine-compatibility check; `dry_run` defaults to
  true; a real run records under `<project>/Saved/MCPFab/placements.jsonl` and rescans a connected editor that has the
  same project open) and `fab_verify_install` (missing / changed / extra vs the newest placement record). Reads go
  through an allowlist (fab.jsonl, fab/placements.jsonl, download/queue.json, FabLibrary); every other path under the
  launcher directory is refused; the launcher's files are never written. `UNREAL_MCP_FAB_LAUNCHER_DIR` overrides the
  Windows default. New `src/fab/records.ts`, `src/fab/placement.ts`, `src/domains/fab.ts`; `fab` added to the
  canonical-name lint prefixes. Tests: `test/fab.test.ts` (14). `tool_schemas.json` regenerated. Docs: USAGE §2.25,
  §1.4. Server restart only (no plugin change).

- **GAP-140 (2026-12-15)** — `pie_send_mouse` / `pie_send_keystrokes` gain `pie_instance` (non-negative integer,
  `pie_get_state` `worlds[].pie_instance`): send to that PIE world; the mouse event is refused by the plugin when Slate
  would deliver it to another window ("click point covered by another window", `window_covered`). Forwarded only when
  given (omitted = the old payload, no protocol probe); refused below plugin protocol 17
  (`PLUGIN_PROTOCOL.pieInputInstance`, `feature_disabled`, nothing sent). `pie_send_mouse` is now a `defineTool` (same
  wire command). `pie_start` / `pie_get_state` descriptions updated (GAP-120 partial). Tests:
  `test/pie_input_instance.test.ts`. `tool_schemas.json` regenerated. Needs the plugin full build (protocol 17) +
  server restart.

- **GAP-136 (2026-12-13)** — new tools `landscape_create_from_heightmap {label, width, height, heightmap_path | heights,
  visibility_path? | visibility?, quads_per_section?, sections_per_component?, location?, rotation?, scale?, material?,
  paint_layers?, grid_size_components?, dry_run}` (a new landscape through `ALandscapeProxy::Import`, the editor's own
  import path; layers merged and heights read back) and `landscape_delete {actor_name, allow_partitioned_world, dry_run}`
  (refuses an invalid-guid landscape; verifies the subsystem registration after the destroy). Both `defineTool`s refused
  below plugin protocol 16 (`PLUGIN_PROTOCOL.landscapeAuthoring`, `feature_disabled`, nothing sent); PIE-blocked
  (`gates.ts` `PIE_BLOCKED`); create checks "exactly one of path / inline" locally. Tests:
  `test/landscape_authoring.test.ts` (11), `test/integration/landscape_authoring.test.ts`. `tool_schemas.json` +
  `operations.py` regenerated. Docs: USAGE §1.3 / §1.4 / §1.11 / §2.22, BUGS GAP-136. Needs the plugin full build
  (protocol 16) + server restart.

- **GAP-135 (2026-12-04)** — new tool `anim_skeletal_mesh_set_skeleton {mesh_path, skeleton_path, dry_run, save}`:
  assigns an existing Skeleton to a SkeletalMesh behind a never-skipped bone-compatibility gate (strict bone + parent
  name match AND `USkeleton::IsCompatibleMesh`); the Skeleton is never modified; `save:true` saves the mesh's package
  only. A `defineTool` refused below plugin protocol 15 (`PLUGIN_PROTOCOL.skeletalMeshSetSkeleton`,
  `feature_disabled`, nothing sent); PIE-blocked (`gates.ts` `PIE_BLOCKED`). Tests: `test/skeletal_mesh_set_skeleton.test.ts`
  (6). `tool_schemas.json` + `operations.py` regenerated. Docs: USAGE §1.3 / §1.4 / §1.11 / §2.7, BUGS GAP-135. Needs
  the plugin full build (protocol 15) + server restart.

- **GAP-134 (2026-12-04)** — `asset_fixup_redirectors` description: `removed` is verified (memory + rescanned file,
  `verification`), real-run `packages_saved[]` / `packages_failed[]`, dry-run `diff.would_resave[]` (every package
  the real run saves). `test/integration/asset.test.ts` `test_fixup_redirectors` also runs the real fixup and asserts
  its `packages_saved + packages_failed` equal the dry run's `would_resave` (live editor only). Docs: USAGE
  `asset_fixup_redirectors` row, BUGS GAP-134 (+ GAP-087 note). Server restart for the description; the behaviour
  needs the plugin full build.

- **GAP-067 (2026-12-04)** — `editor_build_game_target` takes the shared build lock in-process (`build/lock.ts`
  `acquire` / `release`, the server's PID as holder, label `editor_build_game_target:<target>`) around the UBT run;
  while another build holds it — or another call of the tool does — it refuses with `engine_busy`,
  `build_in_progress: true` and `holder`, starting nothing. New `use_uba` (default false): `-NoUBA` is appended
  unless it is true (the default of `scripts/build-editor.ps1`). `spawnSync` → async `spawn` (`runBuild`) with the
  same 10-minute timeout, 64 MiB output cap and result shape — the server answers MCP calls, `/status` and
  `/build/*` during a build. Tests: `test/editor_build_game_target.test.ts` (+6). `tool_schemas.json` regenerated.
  Server restart only (no plugin change).

- **`ai_get_awareness component_class` (2026-12-04)** — optional component class (short name, `/Script/` path or
  Blueprint class) the plugin matches with `IsA`; omitted, the payload stays `{ actor_name }` and the plugin keeps
  the `CombatAwareness` name match. Refused below plugin protocol 14 (`PLUGIN_PROTOCOL.awarenessComponentClass`,
  `feature_disabled`, nothing sent). The tool is now a `defineTool` (same wire command, read-only, idempotent
  re-send). Tests: `test/ai_get_awareness.test.ts` (7). `tool_schemas.json` regenerated. Needs the plugin full build
  (protocol 14) + server restart.

- **Docs (2026-12-04)** — `docs/BUGS.md`: GAP-065 marked fixed by GAP-084; GAP-067 fixed; GAP-131 / 132 / 133
  headers carry their live results (builds 42–44, a consumer's passes 31–33); the `class_inspect` /
  `reflection_class_properties` Blueprint-class issue closed by GAP-111; `bp_set_event_replication` "compiled; live
  test pending"; "uncompiled" dropped from the GAP-069 … GAP-115 and GAP-123 headers (sweep note at the top);
  the `ai_get_awareness` issue fixed (protocol 14). `docs/USAGE.md`: §1.11 level 14, §2.17 build lock /
  `use_uba`, §2.19 `ai_get_awareness`, §3.6; ten registered tools that no doc named (`anim_blend_space_read`,
  `anim_list_blend_spaces`, `anim_list_blueprints`, `anim_list_layer_interfaces`, `anim_list_montages`,
  `anim_list_notifies`, `anim_montage_read`, `anim_state_machine_state_remove`, `bp_add_function_output`,
  `bp_remove_function_output`) added to §2.7 / §2.1.

- **GAP-133 (2026-12-03)** — `editor_python_run` description names the new pre-defined helper
  `mcp_rename(obj, new_name)` and warns that `obj.rename()` onto a taken name (also a deleted actor's) is a fatal
  engine error. `PLUGIN_PROTOCOL.safeRename` = 13 (not gated: Python-only). Tests: `test/safe-rename.test.ts` (9);
  `test/widget-geometry.test.ts` adjusted (the helper factory now returns four helpers). Needs the plugin full build
  (protocol 13) + server restart.

- **GAP-132 (2026-12-03)** — new `pie` tools `pie_tooltip_read` (read-only), `pie_tooltip_show`,
  `pie_tooltip_capture` (read-only), `pie_tooltip_hide` (`src/domains/pie_tooltip.ts`): a UMG widget's tooltip
  in PIE — read it, show it through the engine's spawn path and hold it, capture it (the only screenshot that
  includes a tooltip window), hide it. Exactly one of `widget_name` / `widget_path` (else `invalid_argument`,
  nothing sent); all four refused below plugin protocol 12 (`PLUGIN_PROTOCOL.pieTooltip`, `feature_disabled`);
  `show` / `hide` in `DRY_RUN_UNSUPPORTED`. Tests: `test/pie_tooltip.test.ts` (12). `tool_schemas.json` /
  `operations.py` regenerated. Needs the plugin full build (protocol 12) + server restart.

- **GAP-131 follow-up (2026-12-03)** — `pie_start` / `pie_get_state` descriptions name the three
  `pie_window` sizes: `client_size` (Slate client area = the request / Play settings),
  `viewport_size` (rendered pixels; can be a few px taller — engine title-bar sizing),
  `os_client_size` (the whole window). Test: `test/pie_window_size.test.ts` (+1, source contract).
  Server restart + the plugin rebuild below.

- **GAP-131 (2026-12-03)** — `pie_start` gains `window_width` + `window_height` (64-8192 px, both
  or neither): the size of this session's first PIE window. Lone side or combined with
  `in_viewport` → `invalid_argument`; below plugin protocol 11 → `feature_disabled`
  (`PLUGIN_PROTOCOL.pieWindowSize`); all three refusals before the lease is taken and with nothing
  sent. Forwarded only when given (omitted = the old payload). Tests:
  `test/pie_window_size.test.ts`; `pie_net_mode.test.ts` / `gpu_profile.test.ts` contract lines
  follow the plugin (session-sized unattended window; protocol ≥ 10). `tests/harness/tool_schemas.json`
  regenerated. Needs the plugin rebuild (protocol 11) + server restart.

- **GAP-129 / GAP-130 (2026-12-02)** — `video_analyze` / `pie_analyze`: transport failures with
  no HTTP status (reset / closed socket, refused, DNS, timeout / abort) are retried with the same
  4-attempt full-jitter budget as 408/429/5xx (`video/retry.ts` `transportFailure`); the final
  error says which (`result.failure` `provider_status` | `transport` | `other`,
  `result.transport_error`), both transient kinds `engine_busy`. The upload uses a client-chosen
  `files/mcpvid-<hex>` name: a retry probes it first (no duplicate when only the response was
  lost), a 409 on re-upload resolves to it, cleanup deletes by it even if the upload call failed.
  `editor_gpu_compare`: a pass that did not report in a run WITH a pass breakdown counts as 0 ms
  there (was: dropped, so the side mean covered only the runs where it reported, and a pass on one
  side only read `missing_in_*`); pass rows gain `absent_runs`; `missing_in_*` now means that
  side has no breakdown at all. Tests: `test/video_retry.test.ts`, `test/gpu_profile.test.ts`,
  `test/gpu_fixtures.test.ts`. Server restart only.

- **GAP-126 / GAP-127 / GAP-128 (2026-12-02)** — `gpu/csv.ts` reads the CSV capture's column
  list from the trailing header and aligns rows from the start (the profiler appends columns
  mid-capture; rows were read shifted → impossible pass timings in `editor_gpu_sample` /
  `editor_gpu_compare`); whole-frame `gpu_ms` / `frame_ms` unaffected. `editor_gpu_compare.metrics`
  is now an object keyed by metric name (like `editor_gpu_sample`); `passes` stays a list.
  `video_analyze` / `pie_analyze`: provider calls retried on 408/429/5xx (4 attempts, exponential
  backoff + full jitter, `video/retry.ts`); a final failure is `engine_busy` / `internal` with
  `result.provider_status`, `attempts`, `provider_call`. Tests: `test/gpu_fixtures.test.ts`
  (recorded captures in `test/fixtures/gpu/`), `test/video_retry.test.ts`. Server restart only.

- **GAP-123 (2026-12-02)** — GPU profiling. New `editor_gpu_sample` (bridge tool; composite
  handler in `domains/editor_gpu.ts`): optional pose parked through `pie_capture_from_pose`
  (restore:false, render:"window", handed back after), plugin sampler started and polled
  (`editor_gpu_sample` action start/read/cancel), the CSV capture's `GPU/*` columns parsed into
  `passes[]`, per-metric n/mean/median/p95/min/max/stddev/se, `warnings[]` for unstable
  conditions, the raw sample stored by id (last 64, in memory). New server-local
  `editor_gpu_compare`: per metric and per pass delta / ci95 / noise_ms / verdict, batch-means
  and between-run standard errors, Welch df, `noise_model` + `does_not_prove[]`. Pure logic in
  `src/server/src/gpu/` (`stats.ts`, `csv.ts`, `sample.ts`, `compare.ts`). Gated on plugin
  protocol 10 (`PLUGIN_PROTOCOL.gpuSample`; `feature_disabled` below, nothing sent).
  `editor_perf_snapshot` description documents `last_frame`. USAGE §2.17 "GPU profiling", §1.11;
  BUGS GAP-123 (live check), GAP-124 (limits), GAP-125 (shader complexity / material stats not
  built). `tests/harness/tool_schemas.json` and `operations.py` regenerated. Tests:
  `test/gpu_profile.test.ts`, `tests/integration/test_gpu_profile.py`, a port in
  `test/integration/reads.test.ts`. Takes effect on server restart; `editor_gpu_sample` works
  once the plugin is rebuilt (plugin CHANGELOG).

- **GAP-122 (2026-12-02)** — known limitation documented, no server behaviour change: an agent that
  read a tool's schema before a server restart keeps that copy in its conversation; the server
  already declares `tools.listChanged` and nudges a session that calls before listing (GAP-077).
  USAGE §2.23 lists the workarounds (`catalog_describe` + direct call / `catalog_call`, re-load
  through the client, raw JSON-RPC). `test/advertised-schema.test.ts` now pins
  `capabilities.tools.listChanged` in every surface mode.

- **GAP-121 (2026-12-02)** — `scripts/stop-editor.ps1` stops UE processes under any
  `-<Platform>-<Configuration>` image suffix (`CrashReportClientEditor-Win64-Development.exe` was
  left running after an editor crash). Matching rules moved to `scripts/_ue-processes.ps1`
  (base name or `<base>-…`, case-insensitive; shared names still only under
  `UNREAL_ENGINE_ROOT`, now on a whole path segment). Still machine-wide. Test:
  `test/ue_processes.test.ts`. Takes effect immediately (script).

- **GAP-119 (2026-12-02)** — `pie_start` takes `net_mode` (`standalone` | `listen` | `client`),
  `num_clients` (int 1-64) and `single_process` (bool), all optional with no default: each is
  forwarded only when given, so a call without them sends the old payload. Gated on plugin
  protocol 9 (`PLUGIN_PROTOCOL.pieNetMode`) — below it an override is refused with
  `feature_disabled`, nothing sent (an older binary would silently play the Play settings' net
  mode); a plain `pie_start` is never gated. `pie_start` / `pie_get_state` descriptions document
  the result fields, the `asset_dirty` refusal for a separate-process override, and the
  first-PIE-world targeting (GAP-120). `tests/harness/tool_schemas.json` regenerated. Test:
  `test/pie_net_mode.test.ts`. Takes effect on server restart; the parameters work once the
  plugin is rebuilt (plugin CHANGELOG).

- **GAP-118 (2026-11-30)** — `actor_spawn`'s `rotation` / `scale` descriptions now state the
  optional-transform contract (omitted = the class's own root rotation/scale; the payload
  carries no default). No wire change — the server already omitted unset optionals; the
  defect was the plugin writing (1,1,1) / zero (plugin CHANGELOG). Test:
  `test/spawn_transform.test.ts`. Takes effect on server restart (descriptions only).

- **GAP-117 (2026-11-30)** — the PIE lease survives its holder's long tool call.
  `UnrealConnection.occupancy()` (`bridge/connection.ts`) counts commands this server
  has on the bridge (`inFlight`, from connection open to settle; `mcp_status`/`ping`
  excluded) and how many have settled. The lease keep-alive (`pie/reconciler.ts`,
  `probeLiveness`, now exported) returns `busy` without probing while one is in flight,
  and `busy` instead of `unreachable` when its probe failed while one held the bridge;
  `busy` never advances the `editor_down` clock. Silence rules (`expired` /
  `session_idle` / `session_gone`) are unchanged. Test: `test/pie_lease_long_call.test.ts`.
  Takes effect on server restart; no plugin change.

- **GAP-103 (2026-11-29)** — no server change. `test/navigation.test.ts`: the dry-run
  preview's source contract now pins "no UObject constructed, scratch value only" and
  `SetObjectProperty` → `SetPropertyValueFromJson` delegation (the plugin fix for the
  editor crash on an override-template dry run). Live pytest added, not run:
  `test_blueprint.py::test_component_property_dry_run_on_blueprint_class_override_template`.

- **Line-framed wire protocol, navigation tools, component-property dry run, capture
  viewport fields (2026-11-29, round 5)** — ledger: `docs/BUGS.md` GAP-099 … GAP-102.
  Plugin side: `src/Plugin/UnrealMCP/CHANGELOG.md` (plugin 1.3, protocol 5).
  - **Wire framing (GAP-099).** New `bridge/framing.ts`: `encodeCommandFrame` (compact
    JSON + one line feed; 16 MB limit, refused before sending), `ResponseDecoder` (`line`
    mode — complete at the line feed, parsed once — for protocol ≥ 5; `legacy` mode for
    older plugins and for `mcp_status`), `legacyPluginCrashRisk`. `UnrealConnection`
    learns the plugin's level from every `mcp_status` reply (`pluginProtocol`), writes
    the frame with back-pressure handling (`drain`), and **refuses — `feature_disabled`,
    nothing sent — a command to a plugin below protocol 5 whose frame is over 8191 bytes
    and contains a backslash**: that plugin parses partial reads and the engine's JSON
    reader crashes the editor on a read that ends on a backslash. The level is re-read
    before refusing. **Behaviour change:** until the plugin is rebuilt, a long
    `editor_python_run source` (any multi-line script over ~8 KB) is refused — use `file`.
  - Raw clients append the terminator: `scripts/bridge-call.ts`, `scripts/bridge-batch.ts`,
    `bridge/lifecycle.ts` (readiness probe), `test/harness/bridge.ts`,
    `tests/harness/bridge_client.py`.
  - **New domain `navigation`** (`domains/navigation.ts`): `navigation_inspect`,
    `navigation_project_point`, `navigation_find_path` — read-only, editor world or PIE,
    refused below plugin protocol 5 (`PLUGIN_PROTOCOL.navigationQueries`). 299 → 302 tools.
  - **`bp_set_component_property` accepts `dry_run`** (left `DRY_RUN_UNSUPPORTED`); the
    description lists the preview fields.
  - **`pie_capture_from_pose`** description: usable-viewport rule, `image_size`,
    `window_minimized`.
  - Tests: `test/framing.test.ts` (encoder, decoder at 8190–8193-byte frames ending on a
    backslash and with UTF-8 cut by a chunk edge, a reference model of the plugin's
    accumulator fed the crashing payload, the connection end to end against protocol-5
    and protocol-4 mocks, C++ source contract), `test/navigation.test.ts` (registry, wire
    shape, protocol gate, C++ source contract, the dry-run preview's contract), additions
    to `test/pose-capture.test.ts` and `test/dry-run-gate.test.ts`. Live pytest added,
    not run: `tests/integration/test_navigation.py`,
    `test_blueprint.py::test_component_property_dry_run_previews_and_changes_nothing`.
  - Regenerated `tests/harness/tool_schemas.json` and `tests/harness/operations.py`
    (290 bridge operations).

- **Wait budget on every command, `editor_python_run timeout_ms`, pose capture refused
  on old plugins (2026-11-29, round 4)** — ledger: `docs/BUGS.md` GAP-097, GAP-098.
  Plugin side: `src/Plugin/UnrealMCP/CHANGELOG.md` (plugin 1.2, protocol 4).
  - **Wire: top-level `wait_budget_ms`** on every command (`bridge/connection.ts`,
    `waitBudgetFor`, `RECV_MARGIN_MS`): the receive timeout minus 2.5 s, less for the two
    capture commands the bridge confirms afterwards. `SendOptions.waitBudgetMs` overrides
    it and moves the receive timer. An older plugin ignores the key.
  - **`editor_python_run` gains `timeout_ms`** (1000–600000, default 60000) — sent as the
    wait budget, not as a handler parameter. A script that outlives it returns `timeout`
    (`still_running:true`) from a protocol-4 plugin. **Behaviour change:** a script that
    needs more than 60 s must say so.
  - **`pie_capture_from_pose`** is now a custom-handler tool: refused with
    `feature_disabled` below plugin protocol 4 (`PLUGIN_PROTOCOL.renderedPoseCapture`);
    `fov` must be in (0,180). Description rewritten for the new result
    (`requested_pose`, `rendered_pose`, `pose_error`, `pose_verified`, …) and for
    park / restore.
  - **PIE-lease reconciler:** `mcp_status.game_thread_command.abandoned` → liveness
    `"busy"` (`pie/reconciler.ts`, `pie/lease.ts`): neither "editor down" nor "PIE ended".
  - `mcp_status` description documents `game_thread_command` / `python_in_flight`;
    `PLUGIN_PROTOCOL.waitBudget` = 4.
  - Tests: `test/wait-budget.test.ts`, `test/pose-capture.test.ts` (both include a source
    contract on the plugin C++), one case in `test/pie_lease.test.ts`. Live pytest
    extended, not run: `tests/integration/test_pie.py`, `test_guardrails.py`.
  - Regenerated `tests/harness/tool_schemas.json`. Skills plugin 0.1.3: `capture-pose`
    and `video-critique` describe the verified pose, park and restore.

- **One lease-expiry rule, per-session map record, transition ordering — fixes from the
  live editor pass (2026-11-29, round 3)** — ledger: `docs/BUGS.md` GAP-090..096. Plugin
  side: `src/Plugin/UnrealMCP/CHANGELOG.md` (plugin 1.1, protocol 3).
  - **PIE lease: an active holder never expires (GAP-090).** The fixed
    `acquiredAt + 10 min` expiry is gone; `pie/lease.ts` `holderExpiry` is the single rule
    — the lease lapses only after the holder's session has been *silent* for
    `pieLeaseTtlMs` (event stream open → `expired`), `pieHolderIdleMs` (no stream →
    `session_idle`) or `sessionGoneGraceMs` after its stream dropped (`session_gone`).
    Every tool call is activity from start to finish (`session/liveness.ts` `beginCall`,
    wired in `server.ts`). `pie_lease.holder` gains `idle_limit_ms`; `expires_at` /
    `expires_in_ms` slide with activity.
  - **`pie_stop` after a lapse.** A holder whose lease lapsed through silence and that no
    other session has superseded is not refused: the stop is forwarded, pinned to the
    engine session id its `pie_start` returned, with `pie_lease.lease_lapsed`.
    `pie_lease_lost` now means only that another session took (or force-released) the
    lease. `pie_not_holder` names the holder, its idle time and `pie_lease_release
    force:true`. `release()` outcome `reclaimed`; `markStarted(sessionId, pieSessionId)`.
  - **`pie_stop restore_editor_map` (GAP-091)** restores only from the stopped session's
    own record, taken from the `pie_stop` result (`editor_map_record:"current"`); skips
    with a reason for a record of another session, no record, an unchanged map, a map
    someone loaded since, a stop that stopped nothing, or a plugin below protocol 3.
  - **New tool `statetree_transition_move(transition_id, index)`**;
    **`statetree_transition_add`** gains `index` (refused with `feature_disabled` below
    plugin protocol 3) (GAP-096). `PLUGIN_PROTOCOL.pieMapRecord` / `.transitionOrder` = 3;
    new helper `pluginProtocolLevel`.
  - Descriptions updated for `pie_capture_from_pose` (pose enforced + verified, fails
    with `engine_busy` rather than returning another view), `editor_modal_dismiss`
    (`followup_dialog`, settled `modal_dialog`), `editor_python_run` (`mcp_pie_world()`,
    `mcp_pie_spawn_actor()`), `pie_get_state`, `pie_start`.
  - **Shell wrappers (GAP-094):** `scripts/_msys-args.sh` also protects environment-variable
    values (`MSYS2_ENV_CONV_EXCL`) and converts the path-valued variables the wrappers
    forward (`msys_native_env`); `start-server.sh` and the `/neo4j` launcher likewise.
  - Regenerated `tests/harness/tool_schemas.json` and `tests/harness/operations.py`
    (+`st_move_transition`).

- **Strict parameters, lease heartbeat, modal dialogs — ten fixes from a consuming project's
  verification passes (2026-11-28, round 2)** — ledger: `docs/BUGS.md` GAP-080..089. Plugin
  side: `src/Plugin/UnrealMCP/CHANGELOG.md`.
  - **BREAKING — unknown parameters are rejected.** Every tool call is validated by
    `src/registry/validate.ts`: a parameter the tool does not declare (top level or nested)
    is `invalid_params`, naming the key and the closest declared key(s); type mismatches and
    missing required parameters likewise. Applies to direct calls, `catalog_call` and
    `code_run`. Previously such keys were silently stripped. The SDK is given a pass-through
    schema and no longer validates. New error codes `invalid_params`, `engine_modal_dialog`.
  - **BREAKING — `asset_save`** needs `asset_paths` or an explicit `all_dirty: true`; an
    empty call is refused (it used to save every dirty package). New `dry_run`
    (`diff.would_save`) and `include_maps`. Removed from the dry-run-unsupported set.
  - **BREAKING — `asset_fixup_redirectors`** requires `directory_path` (no `/Game/`
    default); new `fix_in_package`; documents `in_package_redirectors[]`.
    **`physics_set_body_collision`** needs `body_names` or `all_bodies: true`.
  - **Plugin protocol level.** `pluginTooOld` (`src/domains/_shared.ts`) refuses a new
    behaviour-changing parameter with `feature_disabled` when `mcp_status.protocol` shows an
    older plugin binary, instead of letting it be ignored.
  - **PIE lease heartbeat.** New `src/session/liveness.ts`; a holder whose session is gone
    (event stream closed + 45 s silent) or idle with no stream (5 min) is evicted; silent
    or gone waiters are dropped. New tool **`pie_lease_release(force?, stop_pie?)`**. New
    evict reasons `session_gone` / `session_idle` / `force_released`; holder views carry
    `idle_ms` / `session_state`. New env: `UNREAL_MCP_SESSION_GONE_GRACE_MS`,
    `UNREAL_MCP_PIE_HOLDER_IDLE_MS`, `UNREAL_MCP_PIE_WAITER_IDLE_MS`.
  - **`pie_start`**: `fail_on_blueprint_errors`; result documents `editor_map_before` /
    `editor_map` / `map_loaded` / `blueprint_errors`. **`pie_stop`**: `restore_editor_map`
    (composite: wait for PIE to end → `level_load`). **`pie_send_keystrokes`**: `game_only`;
    the description now warns that Escape ends PIE.
  - **`actor_spawn`**: `world: "editor" | "pie"`. **`editor_python_run`**: `session`,
    `reset_session`. **`bp_inspect`**: `graph_guid`, `node_guid`. New tool
    **`editor_modal_dismiss`** (bypasses the boot gate).
  - **`/status`**: `blocked {reason, sinceMs, title?, text?, buttons?}` + `meta.blocked`
    while the editor is alive but not serving; a refused probe is `down` only when the
    editor process is gone (`classifyProbe`, `src/bridge/lifecycle.ts`).
  - Tests: `strict-params.test.ts`, `pie_lease_heartbeat.test.ts`, `editor_blocked.test.ts`;
    `tests/integration/test_guardrails.py` (needs a live editor). Regenerated
    `tests/harness/tool_schemas.json` and `tests/harness/operations.py` (286 ops).
- **Eight fixes from a consuming project's verification pass (2026-11-28)** — ledger:
  `docs/BUGS.md` GAP-072..079. Plugin side: `src/Plugin/UnrealMCP/CHANGELOG.md`.
  - **New tool `editor_python_run(file | source, args?)`** — runs editor Python and returns
    `stdout` / `stderr` separately; a raised exception is an error envelope carrying the
    output and traceback. `editor_console_exec`'s description now states the `py` rules
    (`py "<file>.py"` runs the file). Added to the dry-run-unsupported set on both sides.
  - **`pie_send_keystrokes`**: new `injection` (`slate` default / `player_controller`);
    `focus_viewport` is now tri-state (omitted = focus the PIE viewport only when focus is
    outside the game) and no longer defaults to `false`.
  - **`pie_send_mouse`**: new `coordinate_space` (`viewport` **default** / `window` /
    `screen`), `modifiers`, and `event_type: "click"`; `event_type` and `button` are enums.
    **Behaviour change:** `x`/`y` are PIE-viewport pixels by default — pass
    `coordinate_space: "screen"` for the old desktop-pixel meaning. Restart the server only
    after the plugin is rebuilt (the old binary ignores the new parameters).
  - **`bp_list_components`**: new `include_inherited` (default true); description documents
    `inherited` / `origin` / `has_override`. **`bp_set_component_property`**: description
    documents inherited-component addressing and the supported value types.
  - **Advertised schemas come from the registry function** — `tools/list` is served by
    `advertisedTools()` (`src/server.ts`) via `ToolRegistry.inputJsonSchema`, the function
    `catalog_describe` uses, instead of the SDK's own conversion. A session that calls a
    tool without having listed tools is sent one `tools/list_changed`.
    `tests/harness/tool_schemas.json` is now generated
    (`src/server/scripts/gen-tool-schemas.ts`, `--check` to verify). New
    `test/advertised-schema.test.ts` pins all three views to the registry.
  - **Scripts**: new `scripts/start-server.{ps1,sh}` (detached start, log file, returns when
    listening — safe to pipe); new `scripts/_msys-args.sh`, used by every forwarding bash
    wrapper so `/Game/…` arguments are no longer rewritten by Git Bash while real
    filesystem paths still convert. `tests/harness/operations.py` regenerated (285 ops).
- **`/icon` generator: per-step image models (2026-11-27)** — skill script and doc only; no
  tool or C++ change. `plugin/unreal-skills/skills/icon/scripts/iconify.py` hardcoded
  `gpt-image-1` for both pipeline steps; OpenAI shut that model down on 2026-10-23, so every
  run failed with HTTP 400. There is now one default per step — generate (`--model`, env
  `ICONIFY_MODEL`) and matte (new `--matte-model`, env `ICONIFY_MATTE_MODEL`), both
  `gpt-image-2.6-sunburst` — and the matte step no longer ignores the override. Both ids are
  checked against the key's live model list before any paid call, and a missing or rejected
  model exits with the list of image models that are available. A matte failure now keeps the
  generated white-field image as `_white_<stem>.png`; the new `--from-white` re-runs only the
  matte on it. The script calls the Images API through `httpx` only and no longer imports the
  `openai` SDK (`requirements.txt` still lists it). The `/icon` skill documents the model
  table, which models can matte (`gpt-image-2` cannot), and the matte step's failure modes.
- **Harness consistency pass (2026-11-27)** — scripts, skills, and docs; no tool was
  added or removed and no C++ changed.
  - `scripts/build-editor.ps1`: the post-build plugin binary sync
    (`Sync-ExternalPluginBinaries`) no longer requires a `UnrealEditor.modules` in the
    plugin's `Binaries/Win64`, nor one in the project's. Without a plugin manifest the
    module DLLs are derived from the module names in the plugin's `.uplugin`; only
    `.dll`/`.pdb` files are copied; files identical to the project's copy (size +
    SHA-256) are skipped; a plugin-owned manifest only gets its BuildId re-stamped and
    the project's manifest is never copied. A sync failure (e.g. a locked DLL) still
    cannot fail the build, and now prints a second warning that the editor may load a
    stale plugin DLL.
  - `scripts/launch-editor.ps1`: new optional `-LogFile` (bare name → the project's
    `Saved/Logs/`, rooted path as-is; defaults unchanged), `-Focus` (GUI only — wait up
    to 5 minutes for the main window and foreground it; off by default), and
    `-ExtraArgs` (one string appended verbatim to the editor command line).
  - `scripts/launch-editor.sh`: arguments after a literal `--` are engine arguments, one
    per shell word, joined into `-ExtraArgs` (whitespace-containing words quoted as
    `-Key="a b"`, exempt from MSYS path conversion); without `--` it forwards as before.
  - `kinematics_read_transform` / `kinematics_probe` / `kinematics_solve`: the tool and
    `actor` parameter descriptions said "EDITOR world (not PIE)". The C++
    (`KinematicsCmd::GetTargetWorld`) has always preferred a running PIE world and
    fallen back to the editor world, reporting which in `world_type`; the descriptions
    now say so. Description-only — no schema or behavior change. The `/position` skill
    was corrected the same way.
  - Skills plugin: all 22 skills — the harness-operating `onboard`, `bootstrap`,
    `automated-tester`, `refactor` included — live in `plugin/unreal-skills/skills/`;
    nothing remains under `.claude/skills/`. Every reference to the old location was
    repointed (README, CONTRIBUTING, ARCHITECTURE, BUGS, the loop ledgers, test
    docstrings) and the plugin README's count went from 18 to 22. Plugin manifest
    version 0.1.0 → 0.1.1. `/icon` gained notes on the `lod_group`/`mip_gen` import
    settings, Live Coding's limits for constructor-set defaults, loose-PNG fallbacks,
    and multi-source icon resolution order; `/texture` gained a second worked
    material decomposition and resolution-scaling/fine-grain snippets;
    `/automated-tester` no longer cites a non-existent `-Gui` launch flag.
  - Docs: `docs/DEBUGGING.md` §7, `docs/USAGE.md` §3.6, `docs/EDITOR-STREAMING.md`
    §7–8, and `CLAUDE.md` now give one account of which plugin DLL the editor loads
    (the directory of the `.modules` manifest that lists the module — the project's,
    unless a matching-BuildId manifest sits in the plugin dir) and of what the sync
    does. `docs/USAGE.md` §1.3 replaces the claim that every mutator auto-saves with a
    per-family matrix read from the handlers (the Blueprint graph/member tools,
    StateTree state/node/transition/binding tools, Anim Blueprint graph tools and
    several others leave the change in memory; `bp_compile` saves only with
    `save:true`), and §2.1 / §2.12 / §2.15 follow it — including that `asset_save`
    with an empty list saves every dirty package. `docs/USAGE.md` §3.6 documents the
    script options.
  - `docs/BUGS.md`: new **GAP-067** — `editor_build_game_target` takes no build lock
    and omits `-NoUBA`, unlike `scripts/build-editor.ps1` (recorded, not changed).

- **Pixel Streaming control (portable.dev#19 M2).** New `stream` domain
  (`src/server/src/domains/streaming.ts`): `stream_start`
  ({viewer_port?=8890, streamer_port?=8888}, async — success means
  `state:"starting"`), `stream_stop` (idempotent), `stream_status`
  ({active, viewer_port, streamer_port, streamers[]}) — 1:1 bridge forwards to
  the plugin's new `MCPStreamingCommands` handler. `stream_start`/`stream_stop`
  joined `DRY_RUN_UNSUPPORTED` (mirroring C++); NOT PIE-blocked by design.
- Plain-HTTP `POST /control/stream/{start,stop}` control surface
  (`src/server/src/control/http.ts`, routed in `main.ts` beside `/build*` and
  `/status*`) for the Portable backend: start takes `{viewerPort?}` and answers
  `200 {ok:true, viewerPort, streamerPort:8888, state:"starting"}` or
  `503 {ok:false, error}` (editor down / bridge refused / C++ error envelope);
  stop answers `200 {ok:true}` or the same 503 shape; unknown `/control` paths
  404. Unlike `/status` it dispatches REAL bridge commands per request.
- `GET /status` gains an optional `stream: {active, viewerPort, streamers}`
  field, mapped from the `stream` object the plugin now embeds in `mcp_status`
  (read from the same cached watchdog probe — zero extra bridge traffic).
  Omitted when the plugin predates the field; all pre-existing fields unchanged.

- Plain-HTTP `GET /status` liveness endpoint (`src/server/src/status/http.ts`),
  routed in `main.ts` next to the `/build/*` surface: returns `{editorUp, phase,
  pieActive, liveCodingInProgress, project, lastProbeAt}` so an external local
  process (the Portable backend — portable.dev#19) can poll editor liveness
  without an MCP session. Read-only over the lifecycle watchdog's newly cached
  `mcp_status` probe (`getLastEditorStatus()` in `bridge/lifecycle.ts` — same 5s
  cadence, zero extra bridge traffic); zero-state (editorUp false, lastProbeAt
  null) is HTTP 200 before the first probe so pollers branch on fields, not
  errors. Loopback-only like the rest of the listener.
- **Portable skills extracted into the `unreal-skills` Claude Code plugin**
  (`plugin/unreal-skills/`, marketplace manifest at `.claude-plugin/marketplace.json`).
  18 skills moved out of `.claude/skills/` (verification, authoring, design/docs,
  advisors, analysis, build); the Unreal->Neo4j ingester moved from `tools/neo4j/`
  into the skill itself (`plugin/unreal-skills/skills/neo4j/tool/`,
  `scripts/neo4j.{ps1,sh}` repointed). Harness-operating skills (`onboard`,
  `bootstrap`, `automated-tester`, `refactor`) stay in `.claude/skills/`. Install
  elsewhere: `/plugin marketplace add <this repo>` then `/plugin install
  unreal-skills@unreal-harness`; the plugin manifest also declares the harness's
  MCP endpoint (`http://127.0.0.1:8765/mcp`), so installing it auto-wires the
  Unreal tool surface in any repo when the harness server is running. All moved SKILL.md frontmatter descriptions
  converted to YAML block scalars (`claude plugin validate` now passes; the old
  plain scalars with embedded `:` were silently dropping metadata).

- **Test-harness project-identity guard.** Editor-gated tests can no longer run
  against a project the harness doesn't own: the Bun `editorSuite` now verifies the
  attached editor's `project_context` (settings_paths[0]) matches the test project
  (`UE_MCP_TEST_PROJECT`, default the fixture) and skips otherwise; pytest
  `--ue-attach` refuses with the same check. Previously the suites attached blindly
  to whatever interactive editor was on :55557 — which is how a real game
  (projects/trong) accumulated `__MCPTest__` debris and two in-place asset
  mutations. `UE_MCP_ATTACH_ANY=1` bypasses. Both editor launchers also reclaim the
  bridge port up front (precise port-owner tree-kill — covers another project's
  live editor, not just zombie `-Cmd` processes). Doctrine: TESTING.md §7.
- `editor_build_game_target`: the Unix-shaped-`project_root` discard (container
  callers passing `/workspace`) now applies only when the build host is Windows —
  on a POSIX host `/...` is a native path. Fixes the four guard-slice test failures
  on Linux CI, where the tests' own `/tmp` scratch roots were being discarded.
- Bun-side coverage ledger for server-local tools (`src/server/test/coverage.test.ts`
  + `test/harness/coverage.ts`): the analog of pytest's `test_zz_coverage.py` for the
  13 registry tools whose wire name has no C++ dispatch key (`catalog_*`, `code_*`,
  `result_read`, `build_status`, `pie_analyze`, `video_analyze`, `editor_read_logs`,
  `editor_build_game_target`, `actor_spawn_physics`) — invisible to the pytest
  manifest by construction. Tests declare coverage with `covers("tool")`; the gate is
  expected-red until docs/loops/tests/TASKS.md §C completes. Supporting change:
  `bridgeTool` now records its wire command on `ToolDef.command` so bridge-tier vs
  server-local classification is runtime-introspectable (legacy overrides like
  `statetree_node_add` → `st_add_node` stay pytest's job).
- `asset_textures_import`: per-image `settings.lod_group` (World/UI/Effects/Skybox/
  Character/Weapon/Vehicle/Pixels2D) and `settings.mip_gen` (FromTextureGroup/
  NoMipmaps/SimpleAverage/LeaveExistingMips). UI-group textures are never streamed,
  so HUD art no longer renders a blurry low mip on first open — previously fixable
  only via the `py` console hatch. Result entries report the applied values.
- `/gimp-import` rewritten around two explicit modes. MOCKUP (the old behavior,
  condensed): one-shot tight-crop + anchor-math recreate of a GIMP layout. CONTRACT
  (new, genericized from a production region-overlay world-map pipeline): a
  layer-naming grammar (`<SCOPE>_<MID>_<STATE>[_<NONCE>]`, structurally parsed),
  co-registered full-canvas exports (zero UMG placement math), filename-as-join-key
  re-import, a committed per-project export script (in-session or headless
  `gimp-console-3`; ad-hoc exports rejected) emitting a validating `manifest.json`,
  and optional CPU hit-mask (`WMSK`) + bounding-box sidecars for irregular-shape
  interaction. New template: `plugin/unreal-skills/skills/gimp-import/scripts/gimp_export_contract.py`.
- `physics_material_create`: typed creation of `UPhysicalMaterial` assets
  (friction / static friction / restitution / density; optional per-material
  combine modes that also flip their override flags). Closes the gap where the
  `py` console hatch was the only route to a physical material. PIE-blocked,
  no dry-run, mirrored in `bridge/gates.ts`.
- Server manifest hoisted to the repo root: `package.json` + `bun.lock` now live
  at the top level, so `bun install` / `bun run mcp` / `bun test src/server` work
  straight from a fresh clone (source stays under `src/server/`;
  `src/server/package.json` is gone). `scripts/run-server.*` and the pytest
  harness launch from the root.
- `/onboard` gained a dependency phase: a tiered matrix
  (`.claude/skills/onboard/DEPENDENCIES.md`, minimal vs full vs custom) with
  detection + official install sources per platform; the GIMP pipeline's external
  MCP server is now documented as [maorcc/gimp-mcp](https://github.com/maorcc/gimp-mcp).
- `pie_record_arm`/`pie_record_disarm`: armed auto-record — every PIE session
  records itself from its first frames until disarmed (auto-numbered takes,
  per-take cap). `pie_record_start` gains `wait_for_pie_s` (arm-and-wait for a
  single take).
- `pie_record_start` gains `audio` (default true): recordings carry the PIE
  world's game audio (main-submix mix) as a synced AAC track; result reports
  `audio`/`audio_sample_rate`/`audio_note`.
- PIE video capture + analysis: `pie_record_start`/`pie_record_stop`/
  `pie_record_status` (lease-aware wrappers over the new in-engine recorder),
  `video_analyze` (MP4 + expected behaviour → structured, timestamped verdict
  via a Gemini video-understanding model; key from `GEMINI_API_KEY` or
  `GOOGLE_STUDIO_API_KEY`), and the `pie_analyze` one-shot composite
  (record → stop → analyze). New `video` domain; analysis provider quarantined
  behind `src/video/analyzer.ts`. Config knobs: `UNREAL_MCP_VIDEO_MODEL`,
  `UNREAL_MCP_VIDEO_ANALYSIS_FPS`, `UNREAL_MCP_VIDEO_MAX_ANALYSIS_FPS`,
  `UNREAL_MCP_VIDEO_PROVIDER`. The repo-root `.env` is now backfilled into the
  server env regardless of launch cwd.
- Initial open-source release. Included the progressive-disclosure / code-mode
  subsystem (predates this changelog): the `catalog_domains` / `catalog_search` /
  `catalog_describe` / `catalog_call` metatools, code mode (`code_api` +
  `code_run`, agent-authored TS in a Bun Worker), result compaction
  (`result_read` + `UNREAL_MCP_MAX_RESULT_BYTES`), and the three
  `UNREAL_MCP_SURFACE` modes (`full`/`compact`/`code`). Server-only — no C++
  counterpart (see `src/server/README.md`, "Token efficiency").
