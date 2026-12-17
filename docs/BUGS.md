# BUGS.md — known issues, workarounds, and the GAP registry

Open behavioral issues in the harness and the `GAP-###` entries other docs cite
(`docs/TESTING.md`, `docs/USAGE.md`, skills, C++/TS comments). Every entry below is
**verified against the current code** — cited `file:line` is ground truth.

Provenance note: the original GAP ledger (GAP-001 … GAP-066) predates this repo's
open-source snapshot and was not carried over; most GAP ids now live only as
*resolved-gap markers* in code comments (e.g. GAP-003 retry rule in
`src/server/src/bridge/connection.ts`, GAP-060 non-blocking Live Coding in
`MCPBridge.cpp`). This file reconstructs the entries that docs still point at. Where
an original entry's full meaning could not be re-established, the entry says so
rather than inventing detail.

Header sweep 2026-12-04: "uncompiled" was dropped from the GAP-069 … GAP-115 and GAP-123
headers. Every plugin change up to branch HEAD `9b760e6` (protocol 13) is compiled: a
consuming project's build 44 synced an UnrealMCP DLL built after that commit and its editor
reported `mcp_status` protocol 13. Compiled is not live-checked — each entry's own
"Live" / "Verify live" lines still say what has been observed.

---

## GAP-007 — `editor_screenshot` (editor viewport) can silently produce no file; now bounded by `timeout`

- **Symptom:** the editor-viewport path of `editor_screenshot` historically returned
  `"requested"` but no PNG ever appeared on disk.
- **Root cause:** that path is async — `FScreenshotRequest` is serviced at
  end-of-frame inside `FViewport::Draw`. A non-realtime, backgrounded, or minimized
  editor viewport schedules no frame, so the request is never serviced and no file
  is written
  (`src/Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands/MCPAutomationCommands.cpp:948-979`).
- **Status: mitigated, not fully closed.** The handler forces a burst of realtime
  frames + invalidates the level viewport(s) (`RequestRealTimeFrames(120)`,
  non-persistent), and the bridge polls for the output file on the server thread
  (`MCPBridge.cpp:124,1292`), returning the `timeout` error code instead of a false
  "requested" — `EMCPErrorCode::Timeout` was added to the closed taxonomy for this
  gap (`src/Plugin/UnrealMCP/Source/UnrealMCP/Public/Commands/MCPCommonUtils.h:72-77`).
  A fully occluded/minimized window may still composite no frame.
- **Workaround:** keep the editor window foregrounded with realtime rendering on;
  treat `timeout` as recoverable by foregrounding.
- **Bites:** `docs/TESTING.md` §3 Tier-2b (pixel evidence); USAGE §1.2 taxonomy.

## GAP-009 — `mesh_set_mesh_material_color` would bake a runtime MID into a Blueprint template (DISABLED by refusal)

- **Symptom:** level saves fail with *"Illegal reference to private object"* for any
  map placing the affected Blueprint.
- **Root cause:** the tool only ever targets a Blueprint SCS component **template**;
  persisting a `UMaterialInstanceDynamic` (runtime-only) into the saved asset
  corrupts `SaveMap`.
- **Status: closed by refusal.** Both sides refuse the dynamic-instance path with
  `feature_disabled` and redirect to the saved-asset route:
  `material_create_instance` → `material_instance_set_parameter` →
  `material_apply_to_blueprint`
  (`src/server/src/domains/mesh.ts:62-71`,
  `src/Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands/MCPBlueprintCommands.cpp:1746-1761`).
  `actor_spawn_physics` sidesteps the same trap on BP templates
  (`src/server/src/domains/actor.ts:295`).

## GAP-022 — `bp_add_node` CallFunction: no global function-name search; `target_class` required for uncommon libraries

- **Symptom:** creating a `CallFunction` node for a function on a library outside
  the hardcoded common set fails unless `target_class` is passed.
- **Root cause (by design):** function resolution walks a **bounded** chain — explicit
  `target_class` → explicit `target_blueprint` → the BP's own `GeneratedClass` /
  `ParentClass` → a fixed common set (Actor/Pawn/Character/Controller/
  PlayerController, AnimInstance, CharacterMovementComponent,
  KismetSystem/KismetMath/GameplayStatics)
  (`src/Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands/BlueprintGraph/Nodes/UtilityNodes.cpp:150-229`).
  There is deliberately no global search — it would risk wrong-overload matches.
- **Workaround:** pass `target_class` (bare name, UE-prefixed, or `/Script/...`
  path) for anything else. Contract: `docs/USAGE.md` §2.5.
- Original ledger entry lost; reconstructed from USAGE + the resolver code.

## GAP-030 — synthetic PIE input doesn't reach polled input / doesn't reliably actuate Slate UI

- **Symptom:** `pie_send_keystrokes` reports success but `IsInputKeyDown`-style
  polled input never sees the key; synthetic clicks are similarly unreliable at
  actuating Slate/UMG widgets.
- **Root cause:** injected events don't hold sustained Slate keyboard focus on the
  PIE viewport; on viewport focus loss the engine flushes pressed keys
  (`FlushPressedKeys`) before the pawn polls
  (`src/server/src/domains/pie.ts:398-409` documents the mechanics).
- **Workaround:** prefer **self-driving subjects** — a bot, auto-tick Blueprint, or
  placed `BP_*Director` — observed via `pie_query` + log markers; use injection only
  to assert the injection op itself (`docs/TESTING.md` §5). For sustained polled
  input specifically, `pie_send_keystrokes` has an opt-in `focus_viewport: true`
  (steals keyboard focus from the editor window — leave off otherwise).
- **Bites:** TESTING §5, `/automated-tester` §2 (Tier-2 specifics).
- **Status (2026-11-29): partly addressed by GAP-075 / GAP-076 — verified live for the
  foreground, in-viewport cases only; the focus-outside-the-game, background-editor and
  new-window cases are unverified (see those entries' "Live status").** Keys now enter at the Slate application by default and the PIE
  viewport is focused when focus is outside the game; `pie_send_mouse` has a one-tick
  `click` and hardware-shaped pointer events. The advice above stands regardless:
  input injection is a stimulus, not a test.

## GAP-063 — streamed/synthetic taps near the top of the viewport hit the PIE toolbar, not the game

- **Symptom:** `MCP.Stream.Tap` (and real phone taps over Pixel Streaming) at
  ny < ~0.045 land on the editor's in-viewport PIE toolbar (`SMultiBoxWidget`
  over `SLevelViewport`) instead of the game — UI anchored in the top strip is
  unreachable in streamed PIE. Found 2026-07-17 (FullAutoChess pass bar spans
  ny 0.006–0.072; its top half was dead to taps). Packaged builds unaffected.
- **Workaround:** keep tappable game UI below ny ≈ 0.05 in streamed PIE, or
  tap the lower half of top-anchored widgets.
- **Fix ideas:** subtract the toolbar strip from the tap mapping in the stream
  input path, or hide the in-viewport toolbar while streaming.
- **Status: open.**

## GAP-031 — GameMode `BeginPlay` does not reliably fire in PIE

- **Symptom:** scenario orchestration hung off the GameMode's `BeginPlay` never runs
  during a PIE session.
- **Workaround:** orchestrate from a **placed** `BP_*Director` actor in the level
  instead of the GameMode (`docs/TESTING.md` §5,
  `plugin/unreal-skills/skills/automated-tester/SKILL.md` Tier-2 specifics).
- **Status: open.** The original ledger entry is lost and the engine-level root
  cause has not been re-established from code — this entry is reconstructed from
  the citing docs only. Treat the workaround as the contract.

## GAP-056 — use-after-free building the response after `PostEditChangeProperty` (FIXED; standing C++-author warning)

- **Symptom:** `EXCEPTION_ACCESS_VIOLATION` in `FName::ToString` while building the
  `owner` response field of an actor property write.
- **Root cause:** on a Blueprint-instanced actor, `PostEditChangeProperty` (and a
  subsequent `SaveAsset`) can trigger `RerunConstructionScripts`, which **destroys**
  the SCS component (renamed `TRASH_*`, freed); dereferencing the component or its
  value memory afterwards is a use-after-free.
- **Status: fixed** — the handler snapshots everything needed for the
  response/log *before* `PostEditChangeProperty`
  (`src/Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands/MCPEditorCommands.cpp:697-716`).
  Kept here as a pattern warning: any handler mutating a component on a
  BP-instanced actor must not dereference the component after `PostEditChange`.

---

## Known issues (unnumbered)

The lost ledger's numbering can't be recovered, so new entries are unnumbered to
avoid colliding with lost GAP ids.

### `asset_dataasset_set_property` cannot write a struct array whose element holds a `TSoftObjectPtr`

Found building FullAutoChess Wave 0 (2026-07-09, `mobile-game/`). Setting/appending
`UFACBotRegistry::Entries` (`TArray<FFACBotRegistryEntry>`, element =
`{EFACBotId Id; TSoftObjectPtr<UFACBotDefinition> Definition;}`) always fails with
"Failed to convert … against the array's inner type", in all shapes tried: full-array
`set` with element objects, single-element `append`, soft ref as `"/Path/DA.DA"`,
as `"/Path/DA"`, and as the UE5 struct form `{"AssetPath":{"PackageName":…,
"AssetName":…},"SubPathString":""}`. Scalar/struct writes on the same class work
(`BotId` enum-by-name, `BaseStats` nested JSON, `Ability`, `TargetPreference` all
fine), so the defect is specific to struct-array elements containing a soft object
ptr — likely the JsonValueToUProperty pass over the inner `FSoftObjectProperty`.
Also of note: `actor_set_property` on plain `AActor::Tags` (`TArray<FName>`) fails
the same way ("Expected object, received string" / TArray convert), and
`actor_spawn`'s `scale` param rejects the same object shape `location` accepts.
Workaround used: skip hand-authored registry entries; register an AssetManager
`PrimaryAssetTypesToScan` ("FACBot") in `DefaultGame.ini` and resolve ids by
`GetPrimaryAssetPath` fallback in C++ (`UFACBotRegistry::FindDefinition`).
**Status: open.**

### `pie_capture_from_pose` pixels do not track the requested pose

Found by the skill-test loop (2026-07-03, TASK-9, live GUI debugging). Four different
requested poses — including one 100 units in front of an emissive cube — all returned
the same fixed-viewpoint frame. The view-target swap itself works (`pie_query` showed
`PlayerCameraManager_0` at the requested pose; an auto-activating CameraActor
reproduced the same wrong pixels), so the defect is in the capture path:
`MCPCaptureGameViewportToFile` (`MCPAutomationCommands.cpp:658`) PrintWindow-grabs the
game viewport window ~3 ticks after the swap and gets stale / non-recomposited
content for an occluded window. `tests/integration/test_pie.py` never caught this
because it asserts only file existence, and the handler echoes no pose (see the
capture-pose observability note in `docs/loops/skills/PROPOSALS.md`). Workaround for
deterministic captures: editor-viewport rig — `level_new` from an engine template +
`set_level_viewport_camera_info` via the py hatch (pose verified with
`editor_viewport_get_camera`) + `editor_screenshot mode=viewport`
(`tests/skills/test_position_perceptual_directions.py` is the reference).
`tests/skills/test_capture_pose_framing.py` (TASK-11) xfails on exactly this defect
and self-unblocks when the capture path is fixed.
**Update 2026-11-29 — the diagnosis above was wrong; see GAP-097.** The capture path was
never the problem: the handler read the `{x,y,z}` / `{pitch,yaw,roll}` pose with an
array-only parser, so every request was the world origin and every frame was the same
picture. Fixed in source (plugin protocol 4), **not yet verified against a rendering
editor** — the xfail stays until it is.

### `bp_set_event_replication` is dead code — never routed by the bridge

Found by the skill-test loop (2026-07-02, `tests/skills/test_networking_rpc_events.py`,
which xfails on exactly this signature). The handler exists and is wired inside
`FMCPBlueprintCommands::HandleCommand` (`MCPBlueprintCommands.cpp:117` →
`HandleSetEventReplication` `:1551-1673`), the server registers the tool
(`src/server/src/domains/bp.ts:429`), and it sits in the PIE blocklist
(`MCPCommonUtils.cpp:214`) — but `FMCPBridge::ExecuteCommand`'s Blueprint dispatch chain
(`MCPBridge.cpp:748-788`) omits it, so the bridge falls through to `Unknown command`
(`:1187`). The tool has never worked end-to-end. Candidate fix: add the dispatch line
(mirroring `bp_set_class_replication` at `:753`); the xfailed test's full six-step
battery goes green with zero test changes once it lands. Consider a server↔bridge
dispatch-parity guard so a registered-but-unrouted tool can't ship silently again.
**Update 2026-11-27:** the dispatch line was added to `FMCPBridge::ExecuteCommand`
(next to `bp_set_class_replication`). **Status 2026-12-04: compiled; live test pending.**
The dispatch line is at `MCPBridge.cpp:902` (added in `d7a4b02`, 2026-11-29) and is in
every plugin build since; the xfailed test has not been re-run against a live editor —
close this entry when it goes green.

### `pie_capture_from_pose` result echoes no pose — rig application has no non-pixel oracle

Found by the skill-test loop (2026-07-02, capture-pose analysis; no test written —
observability gap, not a defect). `HandleCaptureFromPose` returns only `file_path`,
`path`, `status:"requested"`, `restored`, `message`
(`MCPAutomationCommands.cpp:1121-1129`); the applied `location`/`rotation`/`fov`/`aspect`
are never echoed back. Consequently the only way to validate a capture rig is a
`/visual-critique` vision verdict. Candidate fix: echo the applied pose (and effective
resolution) in the result so pose *application* becomes a deterministic metadata
assertion, leaving only framing judgment to vision. See
`docs/loops/skills/PROPOSALS.md` (TASK-7) for the companion skill-language proposal.
**Update 2026-11-29 (GAP-097):** the result now carries `requested_pose`,
`rendered_pose` (read from the viewport's own draw record), `pose_error`,
`pose_verified` and `viewport_size`. Uncompiled / unverified live as of that date.

### PIE video recording requires a real RHI and Windows

`pie_record_start` (and armed auto-record) is refused with `feature_disabled` under
`-nullrhi` — there are no frames to record
(`src/Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands/MCPVideoRecorder.cpp:723-728`:
`GUsingNullRHI || !FApp::CanEverRender()`). The encoder is Media Foundation, so
non-Windows builds compile a refusing stub
(`MCPRecorderCommands.cpp:39,184-190`, `#if PLATFORM_WINDOWS`). Bites the Tier-2b
video-evidence channel in headless CI: launch with a GUI (or `-RenderOffscreen`),
not `-nullrhi`.

### Duplicate editor on :55557 fails its bind silently

A second editor instance can't bind the bridge port; the failure is only an error
line in *its* log ("Failed to bind listener socket",
`src/Plugin/UnrealMCP/Source/UnrealMCP/Private/MCPBridge.cpp:416-420`) — the editor
otherwise runs normally, bridge-less. Symptom: MCP commands land on the *other*
(first) editor, and the duplicate can hold `.uasset` file locks that break saves.
Fix: find the non-bridge instance (the process **not** owning port 55557) and close
it; grep the editor log for the bind error.

### A failed Live Coding patch can crash the editor

`editor_live_coding_compile` drives a non-blocking compile (GAP-060), but a failed
patch can take the whole editor down; the server detects this when `mcp_status`
stops answering mid-compile and surfaces `engine_busy` with an "editor became
unreachable … may have crashed" message
(`src/server/src/bridge/connection.ts:240-254`). Mitigation: reserve Live Coding
for `.cpp`-body edits; reflection-affecting changes (headers, `UPROPERTY`/
`UFUNCTION`, vtable) need the full stop → build → launch cycle
(`docs/USAGE.md` §3.6). On crash, check the editor process and `MCP_Unified.log`
(`LIVECODING`).

### `ai_get_awareness` is hardwired to component names containing "CombatAwareness" — FIXED 2026-12-04 (optional `component_class`, protocol 14; uncompiled, not live-checked)

The handler only recognizes an awareness component whose class name
`Contains(TEXT("CombatAwareness"))`
(`src/Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands/MCPAIRuntimeCommands.cpp:185,202`) —
a leak from a specific private game project. Any project whose pawn-side awareness
component is named anything else gets `has_awareness:false` unconditionally, which
makes the `/npc_logic` skill's central awareness-layer advice unobservable through
this tool. Surfaced by the skill-test loop 2026-07-02
(`docs/loops/skills/TASKS.md` TASK-3). Candidate fixes (not applied): accept a
`component_class` parameter, or match any component implementing a marker
interface/tag instead of a name substring.
**Fix (2026-12-04, plugin protocol 13 → 14):** optional `component_class` — a class short
name, `/Script/` path or Blueprint class, resolved by `FMCPCommonUtils::ResolveClass` and
matched with `IsA` (a class that does not resolve → `class_not_loaded`; one that is not an
`UActorComponent` → `unsupported_class`); the answer echoes the resolved `component_class`
path. Omitted, the handler keeps the original substring match, so existing callers see no
change (`MCPAIRuntimeCommands.cpp` `HandleGetAIAwareness`). The server refuses
`component_class` with `feature_disabled` below protocol 14
(`PLUGIN_PROTOCOL.awarenessComponentClass`, `src/server/src/domains/ai.ts`) — an older
binary would ignore it and silently apply the substring match. Tests:
`src/server/test/ai_get_awareness.test.ts` (7: wire, gate, schema, C++ source contract).
**Verify live (after the consuming project's next full build syncs the plugin, then a server
restart):** `mcp_status` → `protocol: 14`; in PIE, `ai_get_awareness {actor_name: <an AI pawn>,
component_class: "<its awareness component class>"}` → `has_awareness: true`, `component_class`
= that class's path, `awareness_properties[]` filled; `component_class: "Actor"` →
`unsupported_class`; `component_class: "NoSuchClassXyz"` → `class_not_loaded`; the call
without `component_class` answers as before.

### `class_inspect` / `reflection_class_properties` cannot resolve Blueprint-generated classes — FIXED by GAP-111

**Status: FIXED by GAP-111** (compiled; see the sweep note at the top). Both resolvers
now fall back to the shared `FMCPCommonUtils::ResolveClass` (Blueprint class / asset
paths, `BP_Foo_C`, `BP_Foo`) when the `ExactClass` lookups miss
(`MCPBlueprintCommands.cpp:6070`, `MCPReflectionCommands.cpp:93`). The original report
follows; its line numbers predate the fix.

Both resolvers walk `FindFirstObject<UClass>(…, EFindFirstObjectOptions::ExactClass)`
(`src/Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands/MCPBlueprintCommands.cpp:5551-5563`,
`MCPReflectionCommands.cpp:72-87`), and `ExactClass` matches only objects whose class
is exactly `UClass` — excluding every `UBlueprintGeneratedClass` instance. The load
branch only handles `/Script/` paths, so a `BP_…_C` name returns `class_not_loaded`
even though `class_inspect`'s error hint implies broader acceptance
(`MCPBlueprintCommands.cpp:5571`). Live-verified during the skill-test loop 2026-07-02
(TASK-2): CDO flags set by `bp_set_class_replication` could not be observed through
either tool; the test observes via `actor_spawn` + dry-run reflective read instead
(`tests/skills/test_networking_authoring.py` documents the workaround). Candidate fix
(not applied): fall back to `FindFirstObject<UClass>` without `ExactClass` (or resolve
via the Blueprint asset's `GeneratedClass`) for `_C` names.

### Bare `ALandscape` spawn+delete arms a DELAYED editor crash in `ULandscapeSubsystem::Tick` (UE 5.7 engine bug)

**Harness-endangering foot-gun: this pattern killed the shared editor 2026-07-02.**
The crash fires minutes after the offending calls, on an unrelated tick, so it will
be misattributed to whatever ran last (it was first blamed on a foliage probe — see
the forensics in `docs/loops/tests/TASKS.md` `foliage_inspect` annotation).

- **Trigger recipe:** `actor_spawn` of `/Script/Landscape.Landscape` (a bare
  landscape, no components) into any editor world, then `actor_delete` of it —
  the exact arrange/teardown of the original `tests/integration/test_landscape.py`
  positive-path tests (commit `c3e0fd0`). Any delete path is equally affected
  (editor Delete key, py `destroy_actor` — they all funnel through
  `UnregisterAllComponents`); the plugin's `actor_delete` is not at fault.
- **Symptom / stack:** `EXCEPTION_ACCESS_VIOLATION` on a null `ALandscape*` in
  `ULandscapeSubsystem::Tick`
  (`Engine/Source/Runtime/Landscape/Private/LandscapeSubsystem.cpp:794`,
  UE 5.7 — `Landscape->GetLandscapeInfo()` where `ActorPtr.Get()` returned null),
  ~minutes after the delete, once GC purges the deleted actor. Crash dump:
  `projects/trong/Saved/Crashes/UECC-Windows-0B04A79946614F24005EE68920896864_0001`.
- **Root cause (register/unregister asymmetry, verified in engine source):**
  `ALandscapeProxy::PostRegisterAllComponents` registers the proxy with
  `ULandscapeSubsystem` **unconditionally** (`Landscape.cpp:3084-3090` — outside
  the `LandscapeGuid.IsValid()` block), but `ALandscapeProxy::
  UnregisterAllComponents` early-outs of the **entire** unregister — including the
  subsystem — when `LandscapeGuid` is invalid (`Landscape.cpp:3111-3139`, guard at
  `:3117`). A bare-spawned landscape never gets a valid guid ("newly spawned
  Landscapes don't have a valid guid until PostEditImport", `Landscape.cpp:3072`),
  so deletion leaves a stale entry in `ULandscapeSubsystem::LandscapeActors`
  (`LandscapeSubsystem.h:302`, a `UPROPERTY` `TArray<TObjectPtr<ALandscape>>` — GC
  nulls the reference on purge instead of keeping it alive). The next editor tick
  dereferences the nulled entry with no null check (`LandscapeSubsystem.cpp:791-794`).
  Note the world/level shows **zero residue** after the delete —
  `landscape_inspect`/`actor_query` return to baseline — so a level-scoped probe
  cannot detect the armed bomb; the residue lives in the subsystem.
- **No in-test defuse exists today:** `unreal.LandscapeSubsystem` is not exposed to
  Python (verified live, see TASKS.md landscape DEFERRED entry), and forcing GC just
  detonates sooner. Writing a valid `LandscapeGuid` before delete (so the unregister
  guard passes) is plausible from source but unverified — `LandscapeGuid` is a bare
  `UPROPERTY(meta=(LandscapeInherited))` (`LandscapeProxy.h:447-448`, not editable),
  and `PostEditChangeProperty` re-register side effects on a landscape proxy are
  untested; do not attempt it against a shared editor.
- **Mitigation chosen (2026-07-03):** the spawn-based landscape tests are gated to a
  disposable fixture editor, where a delayed crash costs nothing shared — pytest
  skips them under `--ue-attach`; the bun twin requires `UE_MCP_FIXTURE_EDITOR=1`
  (same style as the level-lifecycle modules). The never-spawning
  `actor_not_found` negative tests still run everywhere. **Rule for all agents: do
  not spawn-and-delete `/Script/Landscape.Landscape` (or any `ALandscapeProxy`
  subclass) in a shared editor session, ever — including "harmless" probes.**
- **2026-12-13 (GAP-136):** landscapes are now created with `landscape_create_from_heightmap`
  (`ALandscapeProxy::Import`, which sets a valid guid — `LandscapeEdit.cpp:3204` — so the
  unregister guard passes) and removed with `landscape_delete`, which REFUSES an invalid-guid
  landscape and verifies afterwards that every destroyed proxy left the subsystem. The rule
  above still stands for `actor_spawn` of a landscape class.

### Editor OOM-killed after long Pixel Streaming sessions — per-frame NVENC memory leak (silent termination, no crash dialog)

Found in the FullAutoChess project (2026-07-09, `mobile-game/` Portable-app
streaming). After ~100 min with a Portable viewer subscribed to the editor-viewport
stream (`stream_start` path, PixelStreaming2 + EpicRtc + hardware H.264), the editor
process terminated **silently** — both `editor-gui.log` and `MCP_Unified.log` stop at
the same millisecond mid-WebRTC-heartbeat with no `LogExit`/callstack, and no
CrashReportClient dialog. Windows System Event 2004 (Resource-Exhaustion-Detector) at
the death second shows `UnrealEditor.exe` at **~98.7 GB virtual memory**; Application
Event 1000 blames **`nvEncodeAPI64.dll`** (NVENC, driver 32.0.15.9186) with
`0xc0000409` fail-fast. OOM is why there is no dialog: a memory-starved process
cannot spawn CRC, so the failure reads as "the engine just vanished."

**Root cause (CONFIRMED 2026-07-09, code + controlled measurement + community):** a
UE 5.7 regression in the NVENC **D3D12** encoder path. `FVideoEncoderNVENCD3D12::
SendFrame` (`Engine/Plugins/Experimental/AVCodecs/NVCodecs/.../VideoEncoderNVENCD3D12.cpp`)
calls `nvEncRegisterResource`/`nvEncUnregisterResource` on the input texture AND the
output bitstream buffer **every frame**; recent NVIDIA drivers retain host-side
allocations across that churn (written-once pages: private bytes climb, working set
and handle count stay flat), until an allocation inside `nvEncodeAPI64.dll`
fail-fasts. Not reconnect-driven (the crashed session had ~5 connects); the variable
is time spent encoding — any subscribed viewer encodes the viewport at frame rate
regardless of PIE/user activity. Measured: **~65–115 MB/s while encoding** (private
+393 MB/min avg over an 11 min window with intermittent viewing), flat when idle,
~85% of it NOT reclaimed on player disconnect. Differential proof: forcing
`PixelStreaming2.Encoder.Codec VP8` (CPU path, no NVENC/D3D12 registration) with an
actively-encoding viewer → **~37 MB/min ≈ flat** (~100× less). Community
corroboration: "PixelStreaming Memory Leak in 5.7+" (Epic forums, Apr 2026) — same
symptom, same workaround, regression vs 5.6, blamed on recent NVIDIA drivers.

- **Fix (applied):** backported the ue5-main `D3D12UsesCUDA` toggle into the source
  build's `NVENCModule.cpp` (routes D3D12 frames through `FVideoEncoderNVENCCUDA`
  — the pre-5.7 CUDA pathway — instead of the leaking D3D12-registration pathway)
  and set `[AVCodecs.NvEnc] D3D12UsesCUDA=1` in the game project's
  `Config/DefaultGame.ini` (read from `GGameIni`; also settable via
  `-AVCodecs.NvEnc.D3D12UsesCUDA=true`).
- **Harness guard (stock-engine consumers):** no stock 5.7 engine has the toggle
  (verified: upstream `5.7` branch has zero hits for it — it exists only in
  ue5-main), so `stream_start` now runs `MCPApplyNvEncD3D12LeakGuard()`
  (`MCPStreamingCommands.cpp`): on UE 5.7+, D3D12 RHI, NVIDIA GPU, hardware codec,
  with `D3D12UsesCUDA` unset, it forces `PixelStreaming2.Encoder.Codec VP8`
  (software, verified flat) with a Warning explaining why; setting the flag opts
  back into NVENC for patched/5.8+ engines. Both paths verified live: unset flag →
  `forced ... from H264 to VP8`, `LastSetBy: Code`; set flag → codec stays `H264`,
  `LastSetBy: ProjectSetting`.
- **Detection:** sample `(Get-Process UnrealEditor).PrivateMemorySize64` during
  streaming — a steady positive slope while the editor idles with a subscribed
  viewer is this bug (private bytes, not VM: reserved VM is ~139 GB at rest).
- **Fallback workarounds:** force a software codec (`PixelStreaming2.Encoder.Codec
  VP8`, verified flat); `stream_stop` when idle; try a newer NVIDIA driver (leak
  seen on 32.0.15.9186). **Status: FIXED & VERIFIED (2026-07-09)** — with the
  backport + flag active, an 18-minute continuous H.264/NVENC session to a live
  Portable viewer held private bytes flat (~4.69 GB ±10 MB during encoding, after a
  one-time ~620 MB session-setup step) and released fully on disconnect (4.18 GB
  after, at/below the pre-session baseline — the broken path retained ~85%). The
  broken path accrued ~1 GB every 10–15 s under identical conditions and would have
  OOM'd twice over in that window. Re-verify after any engine or driver update.

---

## Dead wire names report (2026-07-02)

Eight C++ dispatch keys are live in the plugin but unreachable from any canonical
server tool (found by the test-coverage loop's surface diff; verified against current
code below). This is a **report for a human decision** — no C++ was changed. Three
verdict classes: **DELETE** (dead duplicate), **EXPOSE + TEST** (unique capability
worth a canonical tool), **KEEP-INTERNAL** (deliberately used raw by the harness).
Note: `add_conduit` and `merge_bones_*` appear on the C++ PIE/dry-run blocklists
(`MCPCommonUtils.cpp:290,304`) and are documented as intentionally absent from the
TS mirror (`src/server/src/bridge/gates.ts:14-17`) — any delete/expose must touch
those lists on both sides.

### `add_conduit` — EXPOSE + TEST

- **Handler:** `FMCPAnimationCommands::HandleAddConduit`
  (`src/Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands/MCPAnimationCommands.cpp:267`,
  dispatched at `:47`).
- **Does:** adds a conduit node to a named state-machine graph inside an Anim
  Blueprint (`blueprint_name`, `state_machine_graph`, optional `conduit_name`).
- **Canonical coverage:** none — the `anim_state_machine_*` family has states,
  transitions, entry, and inner-node property tools but no conduit op. Unique.
- **Callers:** none anywhere (tests exclude it; `tests/tools/regen_operations.py:35`
  lists it as deliberately excluded from the manifest).
- **Verdict:** EXPOSE + TEST as `anim_state_machine_conduit_add`, completing the
  family — or DELETE if conduits are declared out of scope. Exposing is the cheap,
  consistent option.

### `editor_focus_actor` — EXPOSE + TEST

- **Handler:** `FMCPAutomationCommands::HandleFocusActor`
  (`src/Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands/MCPAutomationCommands.cpp:108`,
  dispatched at `:84`).
- **Does:** points the level-editor perspective viewport at an actor (colliding-only
  bounds first, optional `focus_location`/distance overrides) so
  `editor_screenshot` (editor mode) frames it — the handler's own comment calls it
  "the controllable-camera primitive".
- **Canonical coverage:** none — `editor_viewport_get_camera` is read-only; there is
  no viewport set-camera tool.
- **Callers:** none anywhere.
- **Verdict:** EXPOSE + TEST (e.g. `editor_viewport_focus_actor`). It is exactly the
  "set-camera primitive; add one if missing" that the `editor_viewport_get_camera`
  test task in `docs/loops/tests/TASKS.md` §B calls for.

### `get_blueprint_material_info` — EXPOSE + TEST (currently KEEP-INTERNAL de facto)

- **Handler:** `FMCPBlueprintCommands::HandleGetBlueprintMaterialInfo`
  (`src/Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands/MCPBlueprintCommands.cpp:2300`,
  dispatched at `:162`).
- **Does:** reads material-slot info for a named mesh component on a Blueprint (the
  SCS template) — the Blueprint-side sibling of the canonical
  `mesh_get_actor_material_info` (`src/server/src/domains/mesh.ts:53`), which only
  covers placed actors.
- **Callers:** both parity suites call it raw and annotate "bridge-internal command
  (no standalone MCP tool)" — `tests/integration/test_material.py:355-357`,
  `src/server/test/integration/material.test.ts:323-325`. The
  `material_apply_to_blueprint` slot_index error hint **directs users to it**
  (`MCPBlueprintCommands.cpp:2188`), and the hollow-test task at
  `docs/loops/tests/TASKS.md` §D wants it as the oracle for
  `material_apply_to_blueprint`.
- **Verdict:** EXPOSE + TEST (e.g. `mesh_get_blueprint_material_info`) — the surface
  already advertises it in an error hint, and tests already depend on it; a
  canonical tool removes the raw-bridge exception documented in
  `tests/README.md:30-31`.

### `get_mesh_bounds` — DELETE (dead duplicate)

- **Handler:** `FMCPBlueprintCommands::HandleGetMeshBounds`
  (`src/Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands/MCPBlueprintCommands.cpp:3632`,
  dispatched at `:187`) — a **separate implementation**, not an alias, of the same
  capability as canonical `mesh_get_bounds`
  (`FMCPMeshCommands`, `Commands/MCPMeshCommands.cpp:58`).
- **Does:** mode 1 (`mesh_path`) returns a UStaticMesh asset's local bounds —
  duplicating canonical `mesh_get_bounds`; mode 2 (`actor_name`) returns a placed
  actor's world-space AABB including scale.
- **Canonical coverage:** asset mode fully duplicated; actor mode substantially
  covered by `actor_inspect`, which returns per-component `world_bounds`
  (`Commands/MCPInspectionCommands.cpp:646-655`) — the only delta is the aggregated
  whole-actor box.
- **Callers:** none anywhere.
- **Verdict:** DELETE. If the aggregated actor AABB is wanted, add an `actor_name`
  mode to the canonical `mesh_get_bounds` (with a test) as part of the same change.

### `list_material_parameters` — EXPOSE + TEST

- **Handler:** `FMCPMaterialCommands::HandleListMaterialParameters`
  (`src/Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands/MCPMaterialCommands.cpp:679`,
  dispatched at `:77`).
- **Does:** enumerates ALL parameters (scalar/vector/texture …) of any
  UMaterialInterface via reflection — including parameters inherited from a parent
  material, on either a Material or a Material Instance.
- **Canonical coverage:** partial only — `material_read` reads a base material's
  expression graph and `material_read_instance` reads an MI's *overridden* params;
  neither enumerates the full inherited parameter set on an arbitrary interface.
- **Callers:** none anywhere (it is even listed in its own domain's dispatch error
  hint, `MCPMaterialCommands.cpp:85`, so the error surface advertises a command no
  tool can reach).
- **Verdict:** EXPOSE + TEST as `material_list_parameters` — the natural discovery
  primitive before `material_instance_set_parameter`.

### `merge_bones_into_skeleton` / `merge_bones_into_skeletal_mesh` — DELETE (superseded), pending confirmation

- **Handlers:** `FMCPSkeletalMeshCommands::HandleMergeBonesIntoSkeleton`
  (`src/Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands/MCPSkeletalMeshCommands.cpp:921`)
  and `…IntoSkeletalMesh` (`:1069`); contracts in
  `Public/Commands/MCPSkeletalMeshCommands.h:65-77`.
- **Do:** copy named bones from a source USkeleton into a target USkeleton
  preserving hierarchy/bind pose; the `_mesh` variant also writes the mesh's ref
  skeleton (the one governing skinning) and syncs the bound USkeleton.
- **Canonical coverage:** no tool merges bones. However the header comments show
  these were built for the same static-baked-rod problem that the canonical
  `mesh_build_bend_chain` (`MCPSkeletalMeshCommands.h:79-89`) now solves end-to-end
  (inserts a bone chain AND re-skins); the merge ops add bones without re-skinning.
- **Callers:** none anywhere (excluded in `regen_operations.py:35`; noted as
  wire-only in `gates.ts:16`).
- **Verdict:** DELETE as superseded by `mesh_build_bend_chain` — unless arbitrary
  cross-skeleton bone merge (e.g. attaching equipment bones) is a workflow someone
  wants, in which case EXPOSE + TEST the pair. Human call.

### `spawn_actor` — KEEP-INTERNAL today; DELETE after test migration

- **Handler:** `FMCPEditorCommands::HandleSpawnActor`
  (`src/Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands/MCPEditorCommands.cpp:136`,
  dispatched at `:49`).
- **Does:** legacy spawn of a hardcoded native set (StaticMeshActor, Point/Spot/
  DirectionalLight, CameraActor) by required unique `name`; refuses name collisions.
- **Canonical coverage:** `actor_spawn` — a separate, richer handler
  (`FMCPSceneCommands::HandleActorSpawn`, `Commands/MCPSceneCommands.cpp:118`) with
  arbitrary class support and dry-run. Full duplicate in capability.
- **Callers:** the parity suites use it raw and on purpose —
  `tests/integration/test_actor.py:45` (plus `:5,54,68,145`),
  `tests/integration/test_mesh.py:185,311`,
  `src/server/test/integration/actor.test.ts:45` (plus mirrors),
  `src/server/test/integration/mesh.test.ts:142,308`; the exception is documented in
  `tests/README.md:30-31` and it is manifest-excluded in `regen_operations.py:35`.
- **Verdict:** KEEP-INTERNAL as-is only while the tests depend on it; recommended
  end state is DELETE — port the four test call sites to `actor_spawn`, drop the
  README exception, then remove the handler.

---

# DEFERRED

Issues understood but parked (the bugfix loop `docs/loops/mcp/mcp-bugfix-loop.md`
consumes this list).

- *(empty)*

## 2026-07-17 — findings from mobile-game hanging-fixtures task
- **Fab (Interchange/GLTF) imports produced geometry-less StaticMeshes** ("Bad MeshDescription" in log, zero bounds) for two Megascans fixtures; workaround: convert the FabLibrary temp GLTF to OBJ (trimesh, m→cm + Y-up→Z-up, keep det>0) and import via asset_import_mesh. `asset_import_mesh` rejects .gltf directly (FBX factory).
- **pie_capture_from_pose is defeated in FullAutoChess menu levels**: the FACMenuCameraDirector/CameraActor stack re-asserts the view, so the temp-camera swap never renders — captures return the menu framing. Pausing does not help. Workaround: temporarily move the FACStation.* marker in the editor world and reboot PIE.
- **MCP.Stream.Tap silently no-ops when Pixel Streaming is not active** — taps only actuate with an active stream (stream_start). Confirm stream_status before synthetic taps.
- **PIE lease FIFO cannot arbitrate same-session multi-agent use**: all agents in one MCP client share a session id ("you_hold: true" for everyone), so concurrent agents ride/steal each other's PIE sessions and drive UI in them.

## GAP-064 — MCP server (bun) unbounded memory growth on long sessions
**Observed 2026-07-18 (mobile-game session):** the run-server.ps1 bun process reached
**10.28 GB RSS** after ~2 days of heavy screenshot/stream/tool traffic, starving the
host until the Unreal editor hard-OOM-crashed ("Ran out of memory allocating 16 MiB
... paging file is too small") during an ordinary UI capture. Restarting the server
freed the memory instantly; no editor-side leak involved.
**Suspects:** screenshot/result payload retention (large base64/binary buffers kept in
tool-result history or log buffers), stream frame caches, unified-log accumulation.
**Workaround:** bounce run-server.ps1 on long sessions; check `Get-Process bun` when
RAM is tight.
**Fix wanted:** cap/stream large payload buffers, periodic GC audit, RSS self-watchdog.

### 2026-07-20 — same leak, 6x worse, and it HIDES FROM RSS CHECKS
Second occurrence in the same project, and the diagnosis cost hours because the
workaround above (`Get-Process bun`, i.e. working set) **does not see it**:

| Metric | Value |
|---|---|
| bun `PrivateMemorySize64` (commit) | **58.12 GB** |
| bun `WorkingSet64` (RSS) | **0.06 GB** |
| System commit charge | 126.5 / 137.4 GB (host has ~32 GB RAM + pagefile) |
| After `Stop-Process` on the one bun PID | commit 126.5 GB → **67.8 GB** |

Uptime at kill: **~44 h** (`bun.exe run src/server/src/main.ts`, started 07-18 16:38 —
the *same process* as the original report, having grown 10 GB → 58 GB).

**What it broke, none of it obviously memory-related:**
- Android `RunUAT BuildCookRun` died at the link step with `LLVM ERROR: out of memory`
  (5m37s in, after a full recompile).
- UBA killed every compile worker instantly: `Killed process ... Low on memory
  (131.2gb/137.4gb). Kill threshold is 130.5gb`. **UBA was CORRECT** — we initially
  mis-filed this as a UBA bug ("it counts standby cache") and defaulted
  `build-editor.ps1` to `-NoUBA`. The real cause was this leak eating the commit
  limit. Comment corrected in that script.
- A morning of editor crashes (incl. one in `FAssetDataGatherer` on boot) that read
  as unrelated flakiness.

**Detection that actually works** — commit, not RSS, and it is a single process:
```powershell
Get-Process bun | Sort-Object PrivateMemorySize64 -Descending |
  Select-Object Id,@{n='Commit_GB';e={[math]::Round($_.PrivateMemorySize64/1GB,2)}},
                  @{n='WS_GB';e={[math]::Round($_.WorkingSet64/1GB,2)}}
# and the host-level symptom:
(Get-Counter '\Memory\Committed Bytes').CounterSamples[0].CookedValue/1GB
```
A 58 GB commit / 60 MB working-set process is invisible to Task Manager's default
Memory column and to any `WorkingSet64` sort — which is why the original workaround
note failed us. **Commit-vs-RSS is the tell: this leak is reserved-but-untouched
address space.**

**Fix wanted (revised):** an RSS watchdog is insufficient — watch **commit**, and
self-restart or hard-cap at a threshold. Given it reached 58 GB of commit with a
60 MB working set, suspect large `ArrayBuffer`/`Buffer` allocations that are never
touched after allocation (screenshot/stream payload buffers sized then abandoned)
rather than a classic retained-object leak.

## GAP-065 — PIE-lease FIFO deadlocks behind dead queued sessions — FIXED by GAP-084
**Observed 2026-07-20 (mobile-game, 8-agent window):** the PIE lease queue had 5
QUEUED sessions whose worker processes were dead; only the lease HOLDER has a TTL,
waiters have no staleness eviction, so the queue deadlocked — no live agent could
ever be promoted. Workaround: restart run-server.ps1 (lease state is in-memory).
**Fix wanted:** staleness eviction for queue WAITERS (heartbeat or queue-position
TTL), mirroring the holder's 10-min lease expiry.
**Status: FIXED by GAP-084.** `reapExpired` drops a waiter that stopped re-calling
`pie_start` (`config.pieWaiterIdleMs`) or whose MCP session is gone, before any claim
(`src/server/src/pie/lease.ts:266-283`, log line "PIE queue slot dropped … stopped
polling" / "session gone"); unit-covered in `src/server/test/pie_lease_heartbeat.test.ts`.

## GAP-066 — read/connect node-id KEY mismatch (read emits `name`, mutators consume `node_id`) — FIXED 2026-07-21
**Observed 2026-07-21 (mobile-game, Gunner barrel-spin ABP wiring):** adding a
Transform(Modify)Bone node to an AnimBP AnimGraph worked (bp_add_node), and its
inner properties set fine, but `bp_connect_pins` / `bp_delete_node` appeared to reject
the identifiers a read tool reported ("Node not found") — leading to the claim that
connect "needs a GUID no read tool exposes."

**Real root cause (NOT a tool limitation — a KEY-NAME inconsistency):** the mutation
resolvers (`FBPConnector::FindNodeById`, `FNodeDeleter::FindNodeByID`,
`FNodePropertyManager::FindNodeByID`) already matched **`NodeGuid.ToString()` OR
`UEdGraphNode::GetName()`**. The value they wanted — `GetName()`, e.g.
`AnimGraphNode_ModifyBone_0` — WAS present in every read dump. But the graph-dump read
tools (`analyze_blueprint_graph`, `bp_get_function_details`, `get_blueprint_info`)
emitted that value under the key **`"name"`**, alongside a human `"title"`
("Transform (Modify) Bone") and NO `node_id` / GUID key at all. The mutation tools
consume a param named **`node_id`**. So a caller reading the AnimGraph found no
`node_id` field, and the natural pick — the readable `title` — is exactly what the
resolvers did NOT accept → "Node not found." The round-trip was undiscoverable, not
impossible. (`bp_list_node_pins` already keyed its id `node_id`, so only the graph-dump
readers diverged.)

**Fix (both approaches applied):**
1. **Reads now emit the round-trip keys.** `analyze_blueprint_graph`,
   `bp_get_function_details`, and `get_blueprint_info` now emit per node
   `node_id` (== `GetName()`, the exact string the resolvers match) AND
   `node_guid` (== `NodeGuid.ToString()`), keeping `name`/`class`/`title` for
   readability. The key a read returns is now the key a mutator consumes.
   (`MCPBlueprintCommands.cpp`, node-emit sites ~2555 / ~2900 / ~3585.)
2. **Resolvers hardened with a unique-TITLE fallback.** All three node resolvers
   (BPConnector, NodeDeleter, NodePropertyManager) — plus the `bp_disconnect_pin`
   resolver in `MCPBlueprintPolishCommands.cpp` — now fall back, after GUID+GetName,
   to matching `GetNodeTitle(FullTitle|ListView)` when it identifies EXACTLY one node
   (refusing on ambiguity rather than mutating the wrong node). So even the readable
   `title` now round-trips when unambiguous.

**Validated:** barrel-spin pose chain on ABP_FAC_BattleRobot wired end-to-end
(LocalToComponentSpace → Transform(Modify)Bone → ComponentToLocalSpace → Output,
BarrelSpinAngle → ModifyBone Rotation.Roll) using node ids taken straight from a read
tool, and the orphan `LocalToComponentSpace_1` deleted via `bp_delete_node` — both
using read-emitted ids. Was: "tool limitation." Now: fixed, read/connect node-id
contract reconciled.

## GAP-067 — `editor_build_game_target` bypasses the build lock and omits `-NoUBA` — FIXED 2026-12-04 (server only; server restart)
**Observed 2026-11-27 (code read, not a runtime repro):** the tool launches UBT on its
own, with neither of the two safeguards `scripts/build-editor.ps1` applies.

**Evidence (`src/server/src/domains/editor.ts`):**
- The handler (`editorBuildGameTarget`, :218-349) builds its command at :308 —
  `"<Build.bat>" <target> Win64 Development "<uproject>" -waitmutex` — and runs it with
  `spawnSync` (:312). There is no `-NoUBA` in that string.
- The file imports nothing from `src/server/src/build/lock.ts` (imports are :12-18), and
  the handler never calls the lock's `acquire` / `release`. The only importers of the lock
  module are `build/http.ts` (the `/build/*` REST surface), `domains/build.ts`
  (`build_status`), and `bridge/connection.ts` (`buildInProgress`, for the "editor
  unreachable because a build is running" error).
- By contrast `scripts/build-editor.ps1` takes the lock at :153 (`Enter-BuildLock`),
  releases it in a `finally` at :168, and appends `-NoUBA` at :159 unless `-UseUBA` is
  passed (the script's header comment records why: UBA kills compile workers when system
  commit is near its limit).

**Consequences that follow from the code:**
- A tool-driven build and a script-driven build can run at the same time. The script
  cannot see the tool's build (`/build/acquire` succeeds), and the tool does not wait for
  the script's. The lock never records the tool's build, so nothing that reads the lock
  (`build_status`, `GET /build/status`, the bridge's "a C++ build is in progress" error)
  can attribute it. Only UBT's own `-waitmutex` stands between the two.
- The tool's build runs with UBA enabled, the configuration the script was moved off.
- `spawnSync` blocks the server's single JS thread for the whole build (up to its
  10-minute `timeout`, :315), so the server answers nothing else — MCP calls, `/status`,
  `/build/*` — until UBT returns.

The tool's default target is the `.uproject` stem (the Game target, :283-284), not
`<Project>Editor`, so it is not the routine editor-rebuild path; that path is the script
cycle in `docs/USAGE.md` §3.6.

**Workaround:** rebuild through `scripts/build-editor.ps1`. If the tool must be used,
check `GET /build/status` first and make sure no other session is building.
**Fix wanted:** acquire and release the build lock in-process around the spawn (the
server's own PID as holder), pass `-NoUBA` with the same opt-in as the script, and run UBT
asynchronously so the server stays responsive. ~~**Status: open**~~

**Fix (2026-12-04, server only — no plugin change, no protocol change):**
`src/server/src/domains/editor.ts` `editorBuildGameTarget`:
- takes the shared build lock in-process (`acquire` from `src/build/lock.ts`, the server's
  own PID as holder, label `editor_build_game_target:<target>`, target
  `<target> Win64 Development`) after the validation gates and before the spawn, and releases
  it in a `finally`. While another build holds the lock — or another
  `editor_build_game_target` call of this server already does (`acquire` answers
  `fresh: false` for the same PID) — it refuses with `error_code: "engine_busy"`,
  `build_in_progress: true` and the `holder` view, starting nothing. Scripts now see the
  tool's build through `/build/acquire` and `build_status`.
- appends `-NoUBA` unless the new `use_uba: true` (default false — the script's `-UseUBA`).
- runs `Build.bat` with an async `spawn` (`runBuild`): same 10-minute timeout and
  64 MiB output cap (child killed past either), same result shape; the server keeps
  answering MCP calls, `/status` and `/build/*` during the build.
Tests: `src/server/test/editor_build_game_target.test.ts` (+6: lock held → refusal with
Build.bat never run; `-waitmutex -NoUBA` in the command and the lock held by the server PID
during the build, released after; `use_uba` omits `-NoUBA`; a second call during the first is
refused; a failing Build.bat reports its exit code and releases the lock; `GET /status`
answers while a 3-s build runs). The Windows-only cases run a stub `Build.bat` (echo + sleep),
never UBT. On a timeout the shell child is killed as before; a UBT process it started is not
(unchanged from the `spawnSync` version).

## GAP-068 — `dry_run: true` was silently dropped and the call APPLIED, for every tool whose schema lacked the field — FIXED 2026-11-27 (TS live on server restart; C++ on next plugin build)
**Reported as:** `bp_add_component` has no `dry_run` field, is in neither blocklist, yet
`catalog_describe` says `dryRunUnsupported:false`.

**Root cause — wider than the report.** Tool inputs are `z.object(...)`, and Zod strips
undeclared keys. At all three dispatch sites — the MCP SDK's validator (it rebuilds
`z.object(shape)` from `inputSchema: def.input.shape`, `src/server/src/server.ts`),
`catalog_call` and code mode (`def.input.safeParse`) — a `dry_run: true` sent to a tool
whose schema did not declare it was removed before the handler ran. The bridge then got a
plain call and executed it. So the C++ "safety net" (`IsBlockedFromDryRun`, checked in
`FMCPBridge::ExecuteCommand`) could never fire for a server-originated call: the ~44
blocklisted tools declared no `dry_run` field either, so the flag never reached it. And 104
further bridge mutators (plus 9 server-local ones) were in **no** list and had no
`ParseDryRun` call — `bp_add_component` was one of 113.

**Fix.**
- Server gate, `src/server/src/registry/dryRunGate.ts`, applied to every domain in
  `register.ts`: a non-read-only tool with no native `dry_run` field gets the field
  (described as unsupported) and a handler wrapper that returns `dry_run_unsupported`
  before any bridge traffic. Keyed on the schema, not a list.
- Real dry-run implemented for `bp_add_component` and `bp_set_component_transform`.
- The other 102 bridge mutators added to both blocklists (`IsBlockedFromDryRun` and
  `DRY_RUN_UNSUPPORTED`); the 9 server-local ones to `DRY_RUN_UNSUPPORTED_LOCAL`.
- `test/dry-run-gate.test.ts`: every mutator is native XOR disclosed; unsupported tools
  refuse through direct, `catalog_call` and protocol paths; every tool that declares
  `dry_run` has a C++ handler reading it (source scan).

**Candidates for real dry-run later** (validation already precedes mutation, so the branch
is mechanical): `bp_delete_variable`, `bp_delete_function`, `bp_rename_function`,
`bp_remove_function_input` / `_output`, `anim_skeleton_modify_socket` / `_remove_socket`,
`anim_montage_add_section`, `statetree_state_rename` / `_move`. `bp_set_component_property`
is NOT mechanical — its value conversion is validated inside the setter that also writes.

## GAP-069 — `bp_add_component` engine preconditions (crash / corruption paths) — FIXED 2026-11-27
The handler called `USimpleConstructionScript::CreateNode` behind a single guard (null
SCS). Read against UE 5.7 source, these inputs reached an engine `check()` or null
dereference; each is now a structured refusal in
`Private/Commands/MCPBlueprintComponentPreflight.cpp`, shared by dry-run and commit.

| Input | What the engine does (UE 5.7 `Runtime/Engine/Private/SimpleConstructionScript.cpp`) | Now |
|---|---|---|
| **Orphaned Blueprint** — `ParentClass` null, SCS still present | `CreateNode` (:1386) → `GenerateNewComponentName` → `GenerateListOfExistingNames` :1260-1262: `FindFirstNativeClass(Blueprint->ParentClass)` returns null for a null class (`BlueprintEditorUtils.cpp:904`), then `FirstNativeClass->GetDefaultObject()` — **null dereference, access violation** | `unsupported_class`, hint: restore the parent |
| `GeneratedClass` null | same function, :1255 `ForEachObjectWithOuter(Blueprint->GeneratedClass, …)` → `checkf(Outer != nullptr)` (`UObjectHash.cpp:1617`) — **fatal assert**; and `CreateNode` would leave the template in the transient package (`Rename` to a null outer, :1411) | `unsupported_class`, hint: `bp_compile` |
| SCS not owned by this Blueprint's class | `GenerateListOfExistingNames` :1245-1253 resolves the Blueprint from the SCS outer and `check(Blueprint)`s | `unsupported_class` |
| Abstract component class, by full path | the short-name search skipped abstract classes but the path branch (`LoadClass`) did not; `NewObject` on an abstract class `ensure`s and logs "will be nulled out on save" (`UObjectGlobals.cpp:3444-3449`) — a node whose template vanishes on reload | `unsupported_class` |
| "Within" component class | the editor's own path refuses it (`SubobjectDataSubsystem.cpp:950`) | `unsupported_class` |
| `component_name` with `.`/space/`:`… or ≥ 1024 chars | used verbatim as an `FName` and an object name (`Rename`, :1411) | `invalid_argument` |
| Update path: `parent_component` = itself or its own descendant | `RemoveNode` + `AddChildNode` builds a cyclic SCS tree; every later tree walk recurses without bound | `circular_dependency` |
| Non-scene component given a parent / non-scene parent | an SCS child node the construction script cannot attach | `invalid_argument` |
| Blueprint not Actor-based (SCS null by design) | previously the one guarded case | `unsupported_class`, names the parent class |

**"Child Blueprint with `has_scs:false`".** By engine invariant an Actor-based Blueprint
always has an SCS: `FKismetEditorUtilities::CreateBlueprint` makes one (`Kismet2.cpp:469`)
and `UBlueprint::PostLoad` re-creates a missing one (`Blueprint.cpp:794`) — both only when
`FBlueprintEditorUtils::SupportsConstructionScript` is true, which requires a non-null
Actor-derived `ParentClass` (`BlueprintEditorUtils.cpp:3283`, `:3192`). So `has_scs:false`
on a Blueprint means it is not Actor-based **or it is orphaned** (the null parent makes
`SupportsConstructionScript` false, so PostLoad skips the re-create). The reported crash on
"a child Blueprint with `has_scs:false` / an orphaned Blueprint" is therefore the first two
rows: with a null SCS the pre-guard handler null-dereferenced `SimpleConstructionScript`
directly; with a surviving SCS and a null parent it died inside `CreateNode`. For the
remaining case — an Actor-based Blueprint with a valid parent that still has no SCS (an
asset authored outside `CreateBlueprint`) — the handler now creates the SCS exactly as
`FBlueprintEditor::EnsureBlueprintIsUpToDate` does (`BlueprintEditor.cpp:1941-1949`).
**Not reproduced live** (no build/editor access in the fixing pass): the hypothesis rests
on the source lines above.

**Why not `USubobjectDataSubsystem::AddNewSubobject`.** It is the editor's path, but it is
not more robust for these inputs: it `check`s a non-null SCS (`:996`) and then calls the
same `SimpleConstructionScript->CreateNode` (`:1024`). The handler keeps the direct SCS
path and adopts what the subsystem does around it: the "Within" refusal, `Blueprint->Modify()`,
inherited-parent attachment (`AttachSubobject` `:2196-2212`: root node + `USCS_Node::SetParent`),
`ValidateBlueprintChildVariables` (`:1049`) and `MarkBlueprintAsStructurallyModified` (`:1074`).

**Also fixed in the same handler:**
- **Zero scale on every add.** The server tool defaulted `location`/`rotation`/`scale` to
  `[]` and always forwarded them; the handler applied a transform field on mere presence,
  and `GetVectorFromJson` returns `(0,0,0)` for a short array — so a component added
  without an explicit scale got **scale (0,0,0)**, and an in-place update reset all three.
  The tool now omits empty arrays and the handler requires a 3-element array.
- **Compile failure reported as success.** The post-add compile result was ignored; it now
  returns `asset_compile_failed` with `component_applied: true` and the compiler errors.
- Error text named non-existent params (`'type'`, `'name'`).

## GAP-070 — bridge abandons a connection whose payload has not arrived yet (transient `engine_busy` on reads) — FIXED 2026-11-27 (server-side retry live on server restart)
**Symptom:** under sustained read load (~600 calls), ~0.5% of calls failed with
`engine_busy … connection closed before a complete response … NOT retried`, while the
editor stayed ready and the server log flapped `engine bridge unreachable`. Re-issued, the
same reads succeeded.

**Root cause (source-derived; not instrumented live).** `FMCPServerRunnable::Run` serves one
connection at a time and polls for a pending one every 100 ms. The listener is non-blocking
(`MCPBridge.cpp`, `SetNonBlocking(true)`) and an accepted socket inherits that. On a stream
socket `FSocketBSD::Recv` reports "no data yet" as **success with `BytesRead == 0`**
(`SocketsBSD.cpp:339-344`) — and the loop read exactly that shape as "client disconnected"
and broke out. So when the accept ran in the gap between the client's TCP connect completing
and its payload landing (or between two TCP segments of one command), the connection was
dropped unread: the command **never executed**, and the socket stayed open until the next
accept replaced the pointer and closed it, which the client saw as a mid-response close.
The window is (connect→payload latency) ÷ (100 ms poll), i.e. a fraction of a percent when
the client's event loop is busy — matching the observed rate. The `else` branch that
handled `SE_EWOULDBLOCK` was unreachable for stream sockets.
The "unreachable" flapping is a second, independent effect of the same single thread: the
watchdog's `mcp_status` probe (2 s timeout, `lifecycle.ts`) waits in the listen backlog
behind any command that runs longer than 2 s, and a connected-but-unanswered probe was
classified `down`.

**Ruled out:** a send-side truncation of large replies — the editor log for the run has no
`Failed to send response` line (that path logs at Error).

**Fix.**
- C++ (`MCPServerRunnable.cpp`): wait for readability (`FSocket::Wait`) before `Recv`; a
  zero-byte successful `Recv` is a spurious wake-up, a failed one is a close. Idle budgets
  (5 s to first byte, 30 s mid-message) bound a silent client. `EWOULDBLOCK` on `Send` is
  treated as back-pressure (wait for writability, 30 s no-progress budget). The connection
  is closed as soon as its loop ends rather than at the next accept; a non-JSON probe is
  hung up on immediately.
- Server (`bridge/connection.ts`): `sendCommand(…, {idempotent})`. A connection **dropped**
  after send is retried with backoff when the tool is declared read-only **and** idempotent
  (`bridgeTool` derives it from the tool's explicit annotations — never from its name);
  everything else keeps the GAP-003 no-retry rule, and a receive **timeout** is never
  retried. `test/connection.test.ts`, `test/read-retry.test.ts`.
- Watchdog (`bridge/lifecycle.ts`): a probe that connected but got no reply is "busy" — the
  previous snapshot is kept instead of flipping to `down`; one warning after ~1 min.

**Still true:** the bridge is single-threaded and serial. A long command delays every other
caller, including `mcp_status`.

## GAP-071 — unbounded reads: `asset_datatable_read`, `asset_list` — FIXED 2026-11-27
`asset_datatable_read` took only `table_path` and returned every row × every column
(14.5 MB for a 2,424 × 111 table). `asset_list` returned every registry entry under a path
(4.7 MB / 26k rows for a content root), including entries nested inside another asset's
package — a World Partition map's external actors, object path containing `:` — and its
description promised a flat `count + assets[]` while the payload is `result.data.{…}`.
Both now follow USAGE §1.6 (`cursor` / `limit`, default 200, max 1000, sorted by key,
`next_cursor`). `asset_datatable_read` adds `row_name_prefix` and a `columns` projection
(`[]` = row names only); `asset_list` excludes sub-objects unless `include_subobjects`, and
its description states the real envelope (the `result.data` nesting is kept — callers and
the ingester's envelope peel depend on it). The Neo4j ingester pages both.
**Behaviour change for callers:** a call without `limit` now returns at most 200 entries —
follow `next_cursor`.

## 2026-11-27 — `editor.test.ts` drove a foreign editor (test-safety) — FIXED
`src/server/test/integration/editor.test.ts` gated itself on bare `editorReady()` ("is
anything interactive on :55557") instead of the project-identity guard every `editorSuite`
uses. A plain `bun test` on a machine where an editor for some other project was running
sent that editor `actor_get_in_level`, a dry-run `actor_spawn`, a console command, and a
`BugItGo` that moved its viewport camera. The suite now uses the same guard
(`LIVE` / `liveTestEditor` from `test/harness/suite.ts`): it attaches only to an editor whose
`project_context` identity is the test project, or with `UE_MCP_ATTACH_ANY=1`.
The guard's own probe is one read-only `project_context` call.

---

# 2026-11-28 — eight findings from a consuming project's verification pass

All fixed in source on 2026-11-28. **C++ parts are uncompiled until the next plugin
build and none of them has been exercised against a live editor yet** — each entry ends
with what to check once it has. Server (TypeScript) parts take effect at the next server
restart. Restart the server only after the plugin is rebuilt: several tool schemas now
advertise parameters the old plugin binary ignores (see GAP-076).

## GAP-072 — shared property setter could not write `FName` (or `double`, or any container) — FIXED 2026-11-28
- **Symptom:** `bp_add_component.component_properties` / `bp_set_component_property` →
  `Unsupported property type: NameProperty` for a socket name, a tag, any FName.
- **Root cause:** `FMCPCommonUtils::SetObjectProperty` (`MCPCommonUtils.cpp`) is an
  if-chain over property classes — bool, `int32`, `float`, FString, FText, byte/enum,
  struct, object reference — with a bail at the end. `FNameProperty` had no branch. Nor
  did `FDoubleProperty` (the type of every Blueprint "Float" variable), the other integer
  widths, or `TArray`/`TSet`/`TMap`/`TOptional`.
- **Fix:** an explicit `FNameProperty` branch (JSON string; `null` → `None`; length
  checked against the FName limit before construction), and a fallback through
  `FJsonObjectConverter::JsonValueToUProperty` for every remaining numeric and container
  type. Delegates, interface references and `FFieldPath` stay unsupported on purpose.
  USAGE §2.1 has the supported-type table.
- **Scope:** the setter is shared by `bp_add_component`, `bp_set_component_property`,
  dotted `bp_set_default_value`, `widget_set_property`, `pcg_node_set_property` and
  whole-struct `asset_dataasset_set_property` writes — all gain the types. The sibling
  writers were checked and did not have the gap: `actor_set_property`,
  `asset_dataasset_set_property`, `bp_set_default_value` (engine JSON converter, which
  imports an FName from its string), `anim_sequence_set_property` / `eqs_set_property` /
  `statetree_node_set_property` (export text), and the anim-graph node setter (explicit
  FName branch).
- **Verify live:** `tests/integration/test_blueprint.py::test_component_property_fname_and_name_array`.

## GAP-073 — `bp_set_component_property` could not address an inherited component — FIXED 2026-11-28
- **Symptom:** `Component not found: <Name>` for a component declared in a parent
  Blueprint (or in the native parent class).
- **Root cause:** `HandleSetComponentProperty` (`MCPBlueprintCommands.cpp`) searched only
  `Blueprint->SimpleConstructionScript->GetAllNodes()` — the Blueprint's *own* nodes.
  `bp_list_components` had the same blind spot, so an inherited component was not even
  listed.
- **Fix:** new resolver `MCPBlueprintComponentTemplates` (own → parent-Blueprint → native).
  A parent-Blueprint component is written through the **child's override template**:
  `UBlueprint::GetInheritableComponentHandler(true)` →
  `GetOverridenComponentTemplate(FComponentKey(Node))` →
  `CreateOverridenComponentTemplate(Key)` when absent — the sequence the Blueprint editor
  runs in `FSubobjectData::GetObjectForBlueprint`. The parent's template is never written.
  A native component is written on the Blueprint's own class default object. A write that
  fails on a just-created override removes the record again. `bp_list_components` marks
  every entry `inherited` / `origin` and lists inherited ones (`include_inherited`,
  default true). The dotted-component form of `bp_set_default_value` uses the same
  resolver.
- **Behaviour changes:** `bp_list_components` now returns inherited components too, and
  `count` is the total (`own_count` is the old number). `bp_set_component_property` no
  longer requires the Blueprint to have a construction script of its own.
- **Not changed:** `bp_set_component_transform`, `physics_set_*`,
  `mesh_set_static_mesh_properties` and the material-on-Blueprint tools still address
  own components only.
- **Verify live:** `tests/integration/test_blueprint.py::test_inherited_component_property_overrides_child_not_parent`;
  additionally, on a Character Blueprint, set `CharacterMovement.MaxWalkSpeed` via
  `bp_set_component_property`, `bp_compile`, spawn it, and read the component's value on
  the spawned actor with `actor_inspect` — and confirm a sibling Blueprint of the same
  parent still has the default.

## GAP-074 — `editor_console_exec` `py "<file>.py"` was a silent no-op — FIXED 2026-11-28
- **Symptom:** `py "C:/…/tool.py"` returned success with empty output and did nothing.
- **Root cause:** `HandleExecuteConsoleCommand` (`MCPAutomationCommands.cpp`) wrote
  everything after `py` into a temp script and exec'd that. A quoted path therefore
  became the Python *expression* `"C:/…/tool.py"` — a string literal, evaluated and
  discarded. The engine's own `py` verb treats a `.py` argument as a file to run.
- **Fix:** new `MCPPythonRunner` behind both the console `py` path and a new typed tool,
  **`editor_python_run(file | source, args?)`**, which returns `stdout` and `stderr`
  separately and turns a raised exception into an error envelope that still carries the
  output and the traceback. The console path now detects `py <file.py> [args]` like the
  engine does and refuses a quoted `.py` path that does not exist (`invalid_path`).
  Caller-supplied text reaches Python only as data in a JSON job file, never spliced into
  source.
- **Verify live:** `tests/integration/test_reads.py::test_python_run_file_source_and_exception`.

## GAP-075 — `pie_send_keystrokes` bypassed Slate, so input preprocessors never saw the key — FIXED 2026-11-28
- **Symptom:** a key sent during PIE reached gameplay bindings but not a Slate
  `IInputProcessor` (e.g. a global Escape handler) nor a focused widget.
- **Root cause:** `HandleSendKeyInput` called `APlayerController::InputKey` whenever PIE
  was running. That entry point is *below* Slate: `FSlateApplication::ProcessKeyDownEvent`
  runs `InputPreProcessors.HandleKeyDownEvent` and the focus-path routing before the game
  viewport ever forwards a key to the PlayerController.
- **Fix:** `injection: "slate" | "player_controller"` (`MCPPieInput.cpp`). `slate` is the
  default: an `FKeyEvent` built as `FSlateApplication::OnKeyDown` builds it (keyboard user
  index, real key/char codes) goes through `ProcessKeyDownEvent` / `ProcessKeyUpEvent`.
  Keyboard focus is moved to the PIE viewport only when it is currently outside the game.
  The old path is `injection: "player_controller"`. Mouse-button keys and viewport-less
  PIE worlds fall back to it and report that.
- **Verify live:** (1) with a global input preprocessor installed, send `Escape` pressed +
  released with default injection and confirm via a log marker / state read that the
  preprocessor ran; repeat with `injection:"player_controller"` and confirm it did **not**.
  (2) With an in-game menu focused, send a key and confirm `focus_changed:false` and the
  menu received it. (3) With focus in the Content Browser, send `W` and confirm
  `focus_changed:true`, `focused_widget` is the viewport, and no text landed in the editor.
  (4) Hold `W` (pressed, 500 ms, released) and confirm movement via `pie_query`.
- **Live status (2026-11-29):** (1), (2) and (4) verified against a consuming project's
  editor. **(3) is UNVERIFIED — the "keyboard focus is outside the game" branch has never
  been run.** It needs keyboard focus inside an editor panel (the Content Browser) while
  PIE runs, which means moving OS/Slate focus by hand or by a focus-stealing step the
  verification pass did not take. Concretely unproven: that a default-injection key sent
  in that state (a) moves focus to the PIE viewport (`focus_changed:true`,
  `focused_widget` = the viewport), (b) reaches the game, and (c) does **not** land in the
  editor panel that had focus (no text typed into the Content Browser search box). The
  code path is `MCPPieInput.cpp` (focus policy for `injection:"slate"` with
  `focus_viewport` omitted); it is unchanged and unexercised. Until someone runs it,
  treat "the key cannot land in an editor panel" as designed, not demonstrated.

## GAP-076 — `pie_send_mouse`: undeclared coordinate space, no modifiers — FIXED 2026-11-28
- **Symptom:** clicks landed ≈47 px below the intended point; no way to send ctrl/shift/alt.
- **Root cause:** `HandleSendMouseInput` passed `x`/`y` straight to `FPointerEvent` as
  absolute **desktop** pixels and always used empty modifier state. A caller working from a
  viewport screenshot was off by the window chrome above the viewport. The events also
  differed from hardware ones: pointer index 0 instead of the cursor pointer, and a
  hand-built pressed-button set.
- **Fix:** `coordinate_space: "viewport"` (default; converted through the PIE viewport
  widget's on-screen geometry, out-of-bounds refused) / `"window"` / `"screen"` (the old
  behaviour); `modifiers {shift,ctrl,alt,cmd}`; events built as
  `FSlateApplication::OnMouseDown/OnMouseUp` build them; a one-tick `event_type:"click"`;
  diagnostics (`widget_under_point`, `over_pie_viewport`, `viewport_button_down`).
- **Synthetic release and Enhanced Input `Completed`.** Engine reading: press and release
  take the same route *only if the viewport captured the mouse on press*, and
  `FSceneViewport::OnMouseButtonDown` captures only while `FSlateApplication::IsActive()`
  (the editor is the foreground application). Without capture the release is hit-tested,
  so a widget that appeared under the point — or a different point — takes it and the
  PlayerController never sees `IE_Released`. The fix delivers the release to the PIE
  viewport directly when the viewport still reports the button down
  (`release_forced_to_viewport`). **This diagnosis is from source, not from a reproduction**
  — the original failure was not re-run.
- **Behaviour change:** `x`/`y` default to viewport pixels. Callers that passed desktop
  pixels must add `coordinate_space:"screen"`. **Until the plugin is rebuilt the old binary
  ignores `coordinate_space` and treats `x`/`y` as desktop pixels** whatever the restarted
  server advertises.
- **Verify live:** (1) `click` at the centre of a known UMG button using coordinates read
  off a game-viewport screenshot; confirm the button's handler ran and
  `widget_under_point` names the button. (2) `pressed` then `released` on the bare
  viewport bound to an Enhanced Input action with a Released/Completed binding; confirm
  `Completed` fired (log marker) — once with the editor in the foreground, once with
  another application in the foreground; note `release_forced_to_viewport` in each.
  (3) ctrl+`click` on a widget that reads `IsControlDown()`. (4) A point outside the
  viewport returns `out_of_range`. (5) PIE in a new window and PIE in the level viewport
  both map (0,0) to the viewport's top-left (compare `viewport.screen_x/y` with the window).
- **Live status (2026-11-29):** (1), (3) and (4) verified against a consuming project's
  editor. Two cases are only **half** verified, and both missing halves need OS-level
  window/focus changes nobody has made:
  - **(2) press → release with ANOTHER APPLICATION in the foreground — UNVERIFIED.** The
    foreground half passed (press + release on the bare viewport fired the bound action's
    release; `release_forced_to_viewport:false`, `app_active:true`). The background half
    is the one the fix exists for: with the editor not the active application the
    viewport does not capture the mouse on press, so the release is hit-tested and can
    miss the game — the code then delivers it to the viewport directly
    (`release_forced_to_viewport:true`). That fallback has been seen to fire once, during
    a press–drag–release with the editor in the foreground (and the drop landed), but it
    has **never been run with the editor in the background**, which is the case it was
    written for. Unproven: that Enhanced Input `Completed` fires there.
  - **(5) PIE in a NEW WINDOW — UNVERIFIED.** Only PIE in the level-editor viewport was
    checked (viewport pixel (10,10) mapped to a screen point consistent with the
    viewport's origin). `coordinate_space:"viewport"` and `"window"` against a separate
    PIE window (its own title bar and chrome) have never been run, so the viewport-origin
    conversion is unproven for that layout.

  The code for both is unchanged. Do not cite GAP-076 as closed for background-editor or
  new-window PIE use.

## GAP-077 — a client session's tool schemas could disagree with `catalog_describe` — FIXED 2026-11-28 (server restart)
- **Symptom:** in one session `bp_add_component` had no `dry_run` and
  `asset_datatable_read` no `cursor`/`limit`/`columns`, while `catalog_describe` showed them.
- **Root cause:** not two registries — two *moments*. An MCP client fetches `tools/list`
  once. The server had been restarted with new tool definitions under a live session; the
  client re-initialized on the stale-session 404 but kept the list fetched from the
  previous process, while `catalog_describe` answered from the running one. A second,
  genuinely static copy also existed: `tests/harness/tool_schemas.json`, captured once off
  a running server and never refreshed (143 duplicate keys, no `dry_run` on
  `bp_add_component`). Within one process the advertised schema did come from the registry
  definitions, but through the SDK's own Zod→JSON-Schema call rather than the registry's
  (they differed for the 12 no-argument tools).
- **Fix:** `tools/list` is now served from `advertisedTools()` (`src/server/src/server.ts`),
  which calls `ToolRegistry.inputJsonSchema` — the function `catalog_describe` uses.
  `tests/harness/tool_schemas.json` is generated from the same function
  (`src/server/scripts/gen-tool-schemas.ts`). A session that calls a tool without having
  listed tools in that session is sent one `tools/list_changed` notification.
  `src/server/test/advertised-schema.test.ts` fails on any difference between the three
  views, and when the generated file is stale.
- **Residual:** whether a given client re-fetches on `tools/list_changed` is the client's
  behaviour. `catalog_describe` is authoritative; reconnecting the client always works.

## GAP-078 — Git Bash rewrote `/Game/…` arguments into Windows paths — FIXED 2026-11-28
- **Symptom:** a content path passed on a bash command line reached the tool as
  `C:/Program Files/Git/Game/…`.
- **Root cause:** MSYS converts POSIX-looking arguments for native programs; the repo's
  `.sh` wrappers forwarded `"$@"` untouched (only `launch-editor.sh` exempted its
  `-ExtraArgs` token).
- **Fix:** `scripts/_msys-args.sh` — convert only arguments that name an existing
  filesystem path, forward the rest verbatim, export `MSYS_NO_PATHCONV=1` and
  `MSYS2_ARG_CONV_EXCL='*'`. Used by every forwarding wrapper (`scripts/*.sh`,
  `tests/run.sh`; inlined in the standalone `/neo4j` wrapper). USAGE §1.12 covers raw
  `curl` / CLI use. Checked in Git Bash: `/Game/Maps/Arena`, `--map=/Game/X` and
  `/Script/Engine.Actor` arrive unchanged; `/c/Users/<name>` arrives as `C:\Users\<name>`.

## GAP-079 — a backgrounded server held the caller's pipe; `start | tail` never returned — FIXED 2026-11-28 (needs a one-line change in each consuming wrapper)
- **Symptom:** a project's `bun run mcp:restart | tail` hung for as long as the server lived.
- **Root cause:** this repo shipped only a foreground `run-server`; consumers daemonized it
  themselves with `nohup bash run-server.sh > log 2>&1 &`. Reproduced with a stand-in
  process: `bun run <script>` → bash → `nohup … > log 2>&1 &` keeps the caller's pipe open
  for the child's whole lifetime (26 s for a 25 s child), although the child's own stdout
  and stderr are the log file. The same line from an interactive Git Bash returns at once —
  the leak needs the native parent in the chain.
- **Fix:** `scripts/start-server.{ps1,sh}` — start detached through the Windows shell
  (`Start-Process -WindowStyle Hidden` → no handle inheritance), let the detached shell
  open the log, wait for the port, return. In the reproducing chain it returned in 3–5 s
  (Windows PowerShell 5.1 and PowerShell 7) while the stand-in child kept running and
  logging. Not run against the real server (a server was live on the port).
- **Consumers must switch:** replace the `nohup … run-server.sh … &` line in a project's
  start wrapper with `scripts/start-server.sh --log <file>` (add `--restart` for the
  restart variant).
- **Verify live:** `scripts/start-server.sh --restart --log <file> | tail -3` returns
  within seconds, `GET /status` answers, and the log file is being written.

## GAP-080 — unknown tool parameters were silently dropped; an empty `asset_save` meant "save everything" — FIXED 2026-11-28 (server restart; plugin rebuild for the `asset_save` preview)
- **Symptom:** `asset_save { asset_path: "…" }` (the real parameter is `asset_paths`) saved
  every dirty package — an unsaved level holding temporary actors included.
- **Root cause (two defects that compounded):**
  1. Every tool input is a plain `z.object`, and Zod strips keys a schema does not
     declare. All three dispatch sites validated that way: the SDK built its own
     `z.object(shape)` from `inputSchema: def.input.shape` (`server.ts`, pre-fix; SDK
     `server/mcp.js` `validateToolInput`), `catalog_call` (`disclosure/metatools.ts`) and
     code mode (`disclosure/codemode/sandbox.ts`) called `def.input.safeParse`. The
     misspelled key vanished and the handler saw `{}`.
  2. `asset_save` defaulted `asset_paths` to `[]` and documented "empty list = save all
     dirty"; the C++ handler fell through to `FEditorFileUtils::SaveDirtyPackages`
     whenever no path survived (`AssetManager.cpp`, `FAssetManager::SaveAsset`).
- **Fix:**
  - `src/server/src/registry/validate.ts` is the single validator for every tool and every
    dispatch path. An undeclared key — top level or nested — is `invalid_params`, naming
    the key, up to three closest declared keys (edit distance) and the valid set; type
    mismatches and missing required parameters fail the same way; nothing reaches the
    bridge. The SDK is handed a pass-through schema so it no longer strips anything
    (`server.ts:36,137`). Open-ended objects must be declared (`z.record`,
    `.passthrough()`, `z.unknown()`). New code `invalid_params` (C++ mirror
    `EMCPErrorCode::InvalidParams`).
  - `asset_save` requires `asset_paths` **or** an explicit `all_dirty: true`; an empty
    call is refused by the server and by the plugin (`AssetManager.cpp:475`). New
    `dry_run` lists what would be written (`diff.would_save`), `include_maps: false`
    keeps levels out of a blanket save, and a real blanket save reports `dirty_before`,
    `saved`, `still_dirty`.
  - Audit of "omitted argument = act on everything" (USAGE §1.9): `asset_fixup_redirectors`
    lost its `/Game/` default (`directory_path` required); `physics_set_body_collision`
    needs `body_names` or `all_bodies: true`. Everything else already names its target.
  - Plugin protocol level (`mcp_status.protocol`, USAGE §1.11): a new parameter that an
    older plugin binary would ignore is refused with `feature_disabled` instead.
- **Breaking for callers (at server restart):** any call that carried an undeclared
  parameter now fails; `asset_save {}` fails; `asset_fixup_redirectors {}` fails;
  `physics_set_body_collision` without `body_names` fails; `catalog_call` schema errors
  are `invalid_params` (were `invalid_argument`).
- **Tests:** `src/server/test/strict-params.test.ts` (sweeps every registered tool; all
  three dispatch paths; the asset_save / fixup / body-collision contracts; plugin-level
  refusals). Editor-side mirror (unrun): `tests/integration/test_guardrails.py`.
- **Verify live:** (1) `asset_save {asset_path:"/Game/X"}` → `invalid_params` naming
  `asset_paths`; `asset_save {}` → `invalid_argument`. (2) Dirty a scratch asset, then
  `asset_save {all_dirty:true, dry_run:true}` lists it and the asset is still dirty
  afterwards; `asset_save {asset_paths:[it]}` saves only it. (3) `catalog_call
  {name:"asset_save", params:{asset_path:"x"}}` → `invalid_params`.

## GAP-081 — `actor_spawn` during PIE spawned into the editor world with no warning — FIXED 2026-11-28
- **Symptom:** an actor spawned while PIE ran never appeared in the game.
- **Root cause:** `HandleActorSpawn` always used `GEditor->GetEditorWorldContext().World()`
  (`MCPSceneCommands.cpp`, `GetSceneEditorWorld`) and said nothing about PIE.
- **Fix:** `world: "editor" | "pie"` (default `editor`, unchanged). `"pie"` spawns into the
  authoritative PIE world — standalone, listen server or dedicated server
  (`FindAuthoritativePieWorld`, `MCPSceneCommands.cpp:30`) — and reports `net_mode` /
  `replicates`; client worlds are never targeted, and a session whose server is another
  process is refused. The result always carries `world_type` and `pie_running`, and a
  `note` when PIE is running and `world` was omitted.
- **Verify live:** during PIE, `actor_spawn {class_path:"/Script/Engine.PointLight"}` →
  `world_type:"editor"` + `note`; with `world:"pie"` → `world_type:"pie"`, and
  `pie_query {query:"actors", filter:"PointLight"}` lists it while `actor_query` does not.
  Without PIE, `world:"pie"` → `not_in_pie`. With a 2-player listen-server PIE:
  `net_mode:"listen_server"`.

## GAP-082 — a Slate-injected `Escape` ends the PIE session — DOCUMENTED + `game_only` added 2026-11-28
- **Symptom:** `pie_send_keystrokes` with `Escape` stopped PIE; the next call found no session.
- **Root cause (engine behaviour, verified in 5.7 source):** `StopPlaySession` is a UI
  command with default chord `Escape` (`Editor/UnrealEd/Private/Kismet2/DebuggerCommands.cpp`,
  `UI_COMMAND(StopPlaySession, …, FInputChord(EKeys::Escape))`), mapped into the shared
  list `FPlayWorldCommands::GlobalPlayWorldActions`. Every route a key-down takes during
  PIE consults that list: `UGameViewportClient::InputKey` → `OnGameViewportInputKey` →
  `UEditorEngine::ProcessDebuggerCommands` (`GameViewportClient.cpp`, `PlayLevel.cpp`) —
  **before** the PlayerController — plus `SLevelViewport::OnKeyDown`,
  `SGlobalPlayWorldActions::OnKeyDown` and the main frame's unhandled-key handler. There
  is no editor preference that exempts Escape ("Game Gets Mouse Control" concerns mouse
  capture only).
- **Fix:** suppressing it for one injected event **is** feasible: `game_only: true`
  unmaps the matching command's `FUIAction` from `GlobalPlayWorldActions` for the
  duration of the single synchronous `ProcessKeyDownEvent` and remaps it immediately
  (`FScopedPlayWorldCommandSuppression`, `MCPPieInput.cpp:216`). In-memory only; no key
  binding is touched; covers whatever key the user bound and every play-session command.
  Default behaviour is unchanged, but each key-down result now reports
  `editor_play_command` / `editor_play_command_suppressed` and a `warning` when the
  editor consumed the key. Tool description and USAGE §2.18 carry the warning prominently.
- **Verify live:** in PIE with a pause/escape menu: `Escape` pressed+released with
  `game_only:true` → `editor_play_command:"StopPlaySession"`, `…_suppressed:true`,
  `pie_get_state.is_running` still true and the game's Escape handling ran. Without
  `game_only` → `suppressed:false`, a `warning`, and PIE ends. Then press the real
  Escape key in PIE by hand: it must still stop PIE (the command was restored).

## GAP-083 — `editor_python_run` scripts had no `unreal` in scope — FIXED 2026-11-28
- **Symptom:** `source: "unreal.log('x')"` raised `NameError: name 'unreal' is not defined`.
- **Root cause:** the wrapper executed the script with a bare namespace —
  `exec(compile(src), {'__name__': '__main__', '__file__': …})` (`MCPPythonRunner.cpp`,
  `BuildWrapperSource`).
- **Fix:** `unreal` is pre-imported into the script's globals (`MCPPythonRunner.cpp:65`).
  Globals are still fresh per call. Optional `session: "<name>"` reuses a named
  namespace kept on the interpreter's `sys` module (`reset_session` empties it);
  the result reports `session` / `session_names`.
- **Verify live:** `editor_python_run {source:"print(unreal.SystemLibrary.get_engine_version())"}`
  succeeds; `{source:"a=1"}` then `{source:"print(a)"}` → `NameError`; the same two with
  `session:"s"` print `1`.

## GAP-084 — a killed client kept the PIE lease; a silent waiter blocked the queue — FIXED 2026-11-28 (server restart)
- **Symptom:** after an agent was killed, PIE stayed leased to it; the lease had to be
  freed by sending `DELETE /mcp` for that session id.
- **Root cause:** the lease was released only from the transport's `onclose`
  (`main.ts`), which fires on an explicit `DELETE`/close — a killed process sends neither,
  and streamable HTTP has no connection to notice. The 10-minute TTL was the only
  backstop while PIE kept running. Separately, a queued session that stopped re-calling
  `pie_start` kept its slot indefinitely, and claims are front-of-queue only
  (`lease.ts`, `tryClaim`).
- **Fix:** `src/server/src/session/liveness.ts` tracks per-session activity and the
  session's long-lived event stream (`GET /mcp`; its socket closes when the client dies —
  `main.ts:87`). The lease evicts a holder whose session is `gone` (stream closed + 45 s
  silent) or idle with no stream for 5 min, and drops waiters that are gone or have not
  polled for 2 min (`lease.ts:172,206`). New tool `pie_lease_release(force?, stop_pie?)`
  reports who held the lease and, with `force`, takes it (`lease.ts:404`).
  `pie_get_state` shows the holder's `idle_ms` / `session_state`.
- **Tests:** `src/server/test/pie_lease_heartbeat.test.ts`.
- **Verify live:** agent A `pie_start`s, then its client process is killed (not exited
  cleanly). Within ~1 minute agent B's `pie_start` succeeds with no manual step, and the
  server log shows `PIE lease released … session_gone`. Separately: A holds, B calls
  `pie_lease_release {}` → `pie_not_holder` with A's details; `{force:true}` → released,
  `previous_holder` = A, PIE stopped.

## GAP-085 — the map `pie_start` loads stays loaded in the editor — FIXED (made visible + restorable) 2026-11-28
- **Symptom:** after `pie_start {map_path}`, later runs without `map_path` silently
  played that map.
- **Root cause:** `HandleStartPIE` calls `FEditorFileUtils::LoadMap` before requesting
  the play session (`MCPAutomationCommands.cpp`) — it replaces the editor's world, as
  opening a map does — and neither the result nor any status reported which map the
  editor was on.
- **Fix:** `pie_start` returns `editor_map_before`, `editor_map`, `map_loaded`
  (`MCPAutomationCommands.cpp:341`); the plugin remembers the displaced map;
  `pie_get_state` reports `editor_map`, `editor_map_dirty`, `editor_map_before_pie_start`;
  `mcp_status` reports `editor_map`. `pie_stop {restore_editor_map:true}` (server-side
  composite: wait for PIE to end → `level_load`) puts the earlier map back and never
  discards unsaved changes.
- **Verify live:** note `pie_get_state.editor_map` = M1. `pie_start {map_path:M2}` →
  `editor_map_before:M1`, `map_loaded:true`. `pie_stop {restore_editor_map:true}` →
  `editor_map_restore.restored:true`; `pie_get_state.editor_map` = M1 again.

## GAP-086 — collapsed sub-graphs and macro graphs could not be listed or opened — FIXED 2026-11-28
- **Symptom:** `bp_inspect {graph_name:"Split Tree "}` → `Graph not found`; the collapsed
  graph was absent from `bp_list_graphs`.
- **Root cause:** `FMCPCommonUtils::FindGraphByName` searched `UbergraphPages`,
  `FunctionGraphs`, `DelegateSignatureGraphs` and anim state machines only. A collapsed
  node's graph (`UK2Node_Composite::BoundGraph`) lives in its parent graph's `SubGraphs`,
  and macro graphs in `UBlueprint::MacroGraphs` — neither was searched, and
  `HandleListBlueprintGraphs` enumerated the same three arrays.
- **Fix:** name lookup falls through to every graph `UBlueprint::GetAllGraphs` returns
  (exact, then unique trimmed/case-insensitive — `MCPCommonUtils.cpp:840,942`);
  `FindGraphByGuid` resolves by `graph_guid`, or by `node_guid` to the graph a
  composite / macro-instance node contains (`:960`). `bp_list_graphs` lists macros,
  interface graphs and every nested graph with `graph_guid`, `category`
  (`collapsed`, `macro`, …) and its parent graph / owning node; `bp_inspect` accepts
  `graph_guid` / `node_guid`, reports `ambiguous_target` with candidates for a
  non-unique name, and marks container nodes with `bound_graph*`; `bp_read` adds
  `macros[]` / `collapsed_graphs[]`. Because the mutators share `FindGraphByName`, nodes
  inside a collapsed graph are now addressable by them too.
- **Verify live:** on a Blueprint with a collapsed node: `bp_list_graphs` shows it
  (`category:"collapsed"`, `parent_node_guid`); `bp_inspect` opens it by exact name, by
  `graph_guid`, and by the collapsed node's `node_guid`; on a Blueprint with a macro,
  `category:"macro"` and `bp_inspect {graph_name:<macro>}` returns its nodes.

## GAP-087 — `asset_fixup_redirectors`: doubled delete count; in-package redirectors silently survived — FIXED 2026-11-28
- **Symptom:** `redirectors_deleted` was 2 per redirector; a redirector object inside a
  real asset's package (`SK_Foo.SK_Foo1`) was reported handled but was still there.
- **Root cause:** the count was `ObjectTools::DeleteObjects`' return value, which counts
  objects — the redirector **and** its package (`AssetManager.cpp`, `FixupRedirectors`).
  For a redirector sharing a package with a real asset, only the redirector object was
  passed to `DeleteObjects` (as the engine's own `FAssetFixUpRedirectors` does): it is
  flagged deleted in memory and its package dirtied, but nothing saves that package, so
  the redirector is back on the next load.
- **Fix:** counts are per kind — `redirectors_deleted` (one per redirector, verified
  after the delete), `redirector_packages_deleted`, and the raw `objects_deleted`.
  In-package redirectors are classified up front from the asset registry and reported as
  `in_package_redirectors[]` (`kind:"in_package_redirector"`, `owning_package`,
  `destination`, `removed`, `reason?`). The engine does offer a safe removal:
  `ObjectTools::DeleteRedirector` (registry notification, strip `RF_Public`, move to the
  transient package) followed by a resave of the owning package — implemented behind
  `fix_in_package` (default true) and previewed by `dry_run` (`would_resave`)
  (`AssetManager.cpp:908,1267`). A redirector whose referencers could not be saved is
  left in place and says why.
- **Verify live:** rename an asset that leaves a redirector; `asset_fixup_redirectors
  {directory_path, dry_run:true}` lists it; the real run reports `redirectors_deleted:1`,
  `redirector_packages_deleted:1`. For an in-package redirector: dry-run lists it under
  `in_package_redirectors` with `would_resave:true`; the real run reports `removed:true`,
  and after an editor restart `asset_list {include_subobjects:true}` no longer shows it.
- **2026-12-04 — the in-package half did NOT hold live:** `removed:true` was reported from the save's return code
  while the file still held the redirector (the loader recreated it during the save). Root cause, fix and
  verified reporting: **GAP-134**.

## GAP-088 — an engine modal dialog made the editor look "down" — FIXED 2026-11-28 (server side on restart)
- **Symptom:** `pie_start` with errored Blueprints loaded: the engine's modal "Blueprint
  Compilation Errors" dialog opened, the next tool call timed out, and `/status` reported
  `phase:"down"` while the editor was alive.
- **Root cause:** `FSlateApplication::AddModalWindow` runs its own loop on the game
  thread; the engine tick, and the core ticker that runs MCP commands, stop. The bridge's
  only server thread then waited in an unconditional `Future.Get()` (`MCPBridge.cpp`,
  `ExecuteCommand`) and stopped accepting connections; the listen backlog is 5
  (`MCPBridge.cpp:439`), so after a few unanswered watchdog probes the next one was
  refused and the watchdog classified a refused connection as `down`
  (`bridge/lifecycle.ts`). The dialog itself appeared because the queued play request
  starts in a later engine tick, outside the bridge's unattended-script guard
  (`PlayLevel.cpp`, `ShowBlueprintErrorDialog`).
- **Fix:**
  - *Detect without the game thread pumping normally:* the modal loop broadcasts
    `FSlateApplication::GetOnModalLoopTickEvent()` every iteration. `MCPEditorState`
    (`MCPEditorState.cpp:266`) subscribes, caches the dialog's title / text / buttons
    under a lock, and `mcp_status` reports it as `modal_dialog` from the server thread.
  - *Do not wait forever:* the server thread polls the command's future; after 1.5 s of
    modal-loop ticks it withdraws the command if it had not started (compare-exchange
    with the ticker — `MCPBridge.cpp:1379,1417`) and returns `engine_modal_dialog` with
    the dialog and `command_executed`.
  - *Dismiss:* `editor_modal_dismiss {button | button_index | close}` is handled on the
    server thread (`MCPBridge.cpp:608`) and acted on inside the modal loop
    (`SButton::SimulateClick` / `SWindow::RequestDestroyWindow`).
  - *Do not raise it in the first place:* an MCP-started PIE session is marked as an
    unattended script for the engine tick that starts it (`MCPEditorState.cpp:370`), so
    the engine skips the prompt and proceeds; `pie_start` reports `blueprint_errors[]`
    and accepts `fail_on_blueprint_errors`.
  - */status:* `blocked {reason:"modal_dialog"|"unresponsive", …}`; a refused probe is
    `down` only if the editor process (pid from `mcp_status`) is gone
    (`lifecycle.ts:179`).
- **Tests:** `src/server/test/editor_blocked.test.ts`.
- **Verify live:** (1) Break a Blueprint so it has a compile error; `pie_start` →
  `blueprint_errors` lists it, no dialog, PIE starts; with
  `fail_on_blueprint_errors:true` → `asset_compile_failed`, nothing starts. (2) Start PIE
  **by hand** from the toolbar with the errored Blueprint loaded (the dialog appears):
  `mcp_status` → `modal_dialog.active:true` with title and buttons; any other tool →
  `engine_modal_dialog`; `GET /status` → `blocked.reason:"modal_dialog"`, phase not
  `down`; `editor_modal_dismiss {button:"Cancel"}` → `dismissed:true`, and the editor
  answers normally again.

## GAP-089 — `bp_get_variable_details` reported an empty default after `bp_set_default_value` — FIXED 2026-11-28
- **Symptom:** set a default with `bp_set_default_value`, read it back with
  `bp_get_variable_details` → `default_value: ""`.
- **Root cause:** the reader returned `FBPVariableDescription::DefaultValue` — the
  literal stored on the variable's declaration (`MCPBlueprintCommands.cpp`,
  `HandleGetBlueprintVariableDetails`) — while the setter writes the class default
  object. The two are different stores and the declaration literal is empty for most
  types.
- **Fix:** `default_value` is the value on the generated class's default object;
  `description_default` keeps the declaration literal; `default_source`
  (`cdo` | `description`), `defaults_differ` (value comparison, not string) and
  `cpp_type` are added (`MCPBlueprintCommands.cpp:3633`).
- **Breaking:** a caller that read `default_value` expecting the declaration literal
  must read `description_default`.
- **Verify live:** `bp_set_default_value {property:"Speed", value:123.5}` then
  `bp_get_variable_details {variable_name:"Speed"}` → `default_value` ≈ `123.5`,
  `default_source:"cdo"`, `defaults_differ:true`.

## Live verification status of GAP-072 … GAP-098 (as of 2026-11-29, third live pass)

The entries in this range were written before their C++ had been compiled ("uncompiled"
/ "plugin rebuild" in their headings). They have since been compiled by a consuming
project and exercised against its running editor, in two passes: the first covered
GAP-072 … 089, the second (plugin protocol 3) re-checked the lease / map / modal / PIE
world items and covered GAP-090 … 096. What that established — and, precisely, what it
did not:

| GAP | Live result |
|---|---|
| 072, 073, 074 | Verified. |
| 075 | Cases (1), (2), (4) verified. **Case (3) — the focus case — NOT verified**; see the entry's "Live status". |
| 076 | Cases (1), (3), (4) verified; **(2) background window and (5) new window only partly** — the focus cases; see the entry's "Live status". |
| 077 | No live result recorded (unit-tested only). |
| 078 | Arguments verified by use (`MSYS_NO_PATHCONV=1`); the `scripts/*.sh` wrappers themselves were not exercised live. Environment variables were NOT covered → GAP-094. |
| 079 | **Not verified live** (`start-server --restart` would have bounced the server the pass was using). Tested only with a stand-in process. |
| 080 | Verified (strict parameters, both passes). |
| 081 | Verified, both passes. Second pass: `actor_spawn world:"pie"` spawned a gameplay actor into the running session and the game interacted with it. The 2-player listen-server case (`net_mode:"listen_server"`) was **not staged**. |
| 082, 083, 086, 089 | Verified (first pass). |
| 084 | `pie_lease_release` verified for the free-lease case. A killed-client eviction (`session_gone`) was **not staged** in either pass. |
| 085 | Verified in the second pass, together with GAP-091 (below). |
| 087 | Dry run verified (reports an in-package redirector). **The real removal was not run.** |
| 088 | Verified in both passes; the defect found in the reply (→ GAP-093) is fixed and verified. |
| 090 | **Verified:** a holder in continuous use for 10 min 20 s still held the lease (`you_hold:true`, `expires_in_ms` at the idle limit) and its first `pie_stop` succeeded (`pie_lease.state: released`). **Not staged:** the 6-minute-silence lapse followed by the holder's own `pie_stop` (`lease_lapsed`), and the killed-client eviction. The plugin-side `pie_get_state` session-id fix was not observed separately. |
| 091 | **Verified:** `pie_start {map_path}` from another map → `editor_map_before_pie_start` names the displaced map during the session; `pie_stop {restore_editor_map:true}` → `editor_map_record:"current"`, `editor_map_restore.restored:true`, the editor back on the displaced map; afterwards the field is absent, as it was in three sessions that displaced nothing. **Not run:** `restore_editor_map:true` on a session that displaced nothing (expected `restored:false`). |
| 092 | **FAILED live** — every capture was taken from the world origin and reported `captured` → **GAP-097** (fixed in source, uncompiled). |
| 093 | **Verified** on a real two-button dialog: `mcp_status.modal_dialog.active:true`; another tool → `engine_modal_dialog … was NOT run`; `editor_modal_dismiss {button:"Cancel"}` → `dismissed:true, followup_dialog:false, modal_dialog:{active:false}`; a second dismiss → `dismissed:false`. **Not staged:** a dialog that opens a second dialog (`followup_dialog:true`). |
| 094 | Tested in Git Bash with a stand-in wrapper only (see the entry); not part of either live pass. Not tested on MSYS2 proper. |
| 095 | **Verified with PIE running:** `mcp_pie_world()` named the PIE world and `mcp_pie_spawn_actor()` spawned into it. New defect found while using the tool → **GAP-098** (a script that outlives the caller's patience took the bridge with it). |
| 096 | **Verified** on a scratch copy of a real tree: `statetree_transition_move` dry run lists `transitions_moved`, the real move swaps `transition_order` and `statetree_read`'s `index`; `statetree_transition_add index:1` lands at position 1 of 3; the tree compiles. |
| 097 | **Third live pass (plugin protocol 4): capture checks 1–5 and 7 PASS, check 6 FAILS.** (1) top-down pose: `captured, pose_verified true, verified_frames 3`, `rendered_pose` = the request, `pose_error 0 / 2.8e-06`, `parked true`, `pie_query` agrees, the picture is the player from above. (2) a second pose → a different picture, `rendered_pose` follows. (3) `restore:true` → view back on the pawn, no rig camera left. (4) while spectating a bot: `view_target_reasserted_frames 3`, the requested view, the spectator view restored (16 captures). (5) `fov:60` → `rendered_pose.fov 60`. (7) same filename twice → a fresh image. **(6) PIE window minimized: answered `captured, pose_verified true, verified_frames 3` in 0.4 s and wrote a 1 x 1 pixel PNG** — expected `engine_busy` and no file → **GAP-100** (fixed in source, uncompiled). |
| 098 | **Verified, third live pass (protocol 4), checks 1–5:** `sleep(8)` with `timeout_ms:2000` → `timeout` after 2.09 s; `mcp_status` in 0.21 s with `python_in_flight true`, `game_thread_command {abandoned true}`, other tools `engine_busy` in 0.10 s ("was NOT run"); `game_thread_command null` at +7.8 s with the "returned after 8.0s … discarded" log line; a 1 s script unchanged; `sleep(45)` in PIE → `timeout` after 2.11 s, free again at 47.9 s, lease still held by the same holder. **Check 6 (re-run the original stalling script) was not run** — the cause of that stall is still unknown. |

GAP-097 and GAP-098 (plugin protocol 4) were compiled and run in the third pass — rows
above. **That pass also lost a live editor to the bridge itself** (a command whose read
ended on a JSON backslash, GAP-099) and found the minimized-window capture (GAP-100).

Fixed in source after the third pass and **not yet compiled or run anywhere**: GAP-099 …
GAP-102 (plugin protocol 5).

A protocol-5 build (from `c9b5c55`) then ran in a consumer editor on 2026-11-29: the
`bp_set_component_property` dry run worked on an inherited component without an override
and **killed the editor on one with an override → GAP-103** (fixed in source, uncompiled).

The automated suites that attach to an editor (`src/server/test/integration/*`, all of
`tests/` pytest) have **not been run against any of GAP-067 … GAP-102**: they need the
harness's own test-project editor (`docs/TESTING.md` §7), and the verification above was
done by hand against a different project's editor.

## GAP-090 — the PIE lease expired 10 minutes after `pie_start` however active its holder was — FIXED 2026-11-29 (server restart)
- **Symptom:** a holder calling tools every 1–2 s lost the lease exactly 10 minutes after
  `pie_start`. Its next `pie_stop` was refused with `pie_lease_lost … NOT forwarding`
  although the lease was free and nobody was queued; an identical second `pie_stop` was
  forwarded. Related: a second client process could not `pie_stop` a session an earlier
  process of the same runner had started, and got no pointer to the override.
- **Root cause:** two expiry mechanisms that never met. The lease stamped
  `expiresAt = now + pieLeaseTtlMs` when it was claimed (`pie/lease.ts`, `tryClaim`) and
  refreshed it **only** on a repeated `pie_start` (`acquire`); `reapExpired` evicted on
  `now >= expiresAt` *before* looking at session liveness. The heartbeat added by GAP-084
  (`session/liveness.ts`) recorded every tool call but only fed the *shorter* idle rules,
  so activity could shorten a lease's life and never extend it. The "second call works"
  half: `release` reported `evicted` for any eviction record and then deleted it, so the
  retry was an ordinary non-holder with a free lease — a path that *does* forward.
- **Fix:** one rule — silence. `holderExpiry` (`pie/lease.ts`) is the only place a held
  lease can lapse: the holder's last activity (the later of its last `pie_start` and its
  session's last request) plus a limit that depends on what is known about its client —
  event stream open: `pieLeaseTtlMs` (`expired`); no stream: `pieHolderIdleMs`
  (`session_idle`); stream dropped: `sessionGoneGraceMs` (`session_gone`). The fixed
  `expiresAt` field is gone; `expires_at` in the readout is derived and slides with
  activity. A tool call counts from its start to its return (`beginCall` in
  `session/liveness.ts`, wired in `server.ts`), so one long call is not silence. A
  holder's own `release` counts as activity before the reap.
  A holder whose lease lapsed through silence and that **nobody has superseded** gets
  `reclaimed` from `release`: `pie_stop` forwards the stop, pinned to the engine session
  id its `pie_start` returned (the plugin refuses a mismatch), and reports
  `pie_lease.lease_lapsed`. `pie_lease_lost` now means only "another session took the
  lease since" or "force-released". `pie_not_holder` names the holder, its silence, its
  limit, and `pie_lease_release force:true`.
  Plugin side (rebuild): `pie_get_state` no longer clears the engine session id during
  the few frames between `pie_start` returning and PIE existing
  (`MCPAutomationCommands.cpp`, `HandleGetPIEState`) — that made a later
  `pie_stop{session_id}` mismatch.
- **Behaviour change:** `pie_lease.holder` gains `idle_limit_ms`; `expires_at` /
  `expires_in_ms` are relative to the holder's last activity; `pie_lease.lease_ttl_seconds`
  is now the longest *silence*, not the longest hold. A `pie_stop` that used to return
  `pie_lease_lost` with the lease free now stops PIE.
- **Tests:** `pie_lease_heartbeat.test.ts` — "an ACTIVE holder never loses the lease",
  "a lapsed holder's own stop", "pie_stop by a holder whose lease lapsed".
- **Verify live:** `pie_start`; call any tool every few seconds for 12+ minutes;
  `pie_get_state` → `pie_lease.you_hold:true` throughout and `expires_in_ms` near its
  maximum after each call; `pie_stop` succeeds first time. Then: `pie_start`, make no
  call for 6 minutes (script client) → `pie_get_state.pie_lease.holder:null`; `pie_stop`
  → success with `pie_lease.lease_lapsed`, PIE stops. A killed-client eviction
  (`session_gone`) has still never been staged live.

## GAP-091 — `editor_map_before_pie_start` outlived its PIE session — FIXED 2026-11-29 (plugin rebuild + server restart)
- **Symptom:** after one `pie_start(map_path)` the value kept naming that session's
  original map through every later session — including sessions started without
  `map_path` — and with PIE stopped. `pie_stop restore_editor_map:true` would have loaded
  that unrelated map.
- **Root cause:** a single process-wide string written only when a start replaced the map
  and never cleared (`MCPAutomationCommands.cpp`, `HandleStartPIE`; storage in
  `MCPEditorState.cpp`). `HandleGetPIEState` reported it whenever it differed from the
  current map, running or not, and the server composite (`domains/pie.ts`,
  `restoreEditorMap`) trusted it.
- **Fix:** a per-session record (`MCPEditorState::FPieMapRecord` — session id, map before,
  map played) written by **every** `pie_start`, cleared by `pie_stop` and by the engine's
  `EndPIE`. `pie_stop` returns it (`editor_map_record: current | other_session | none`,
  `editor_map_before_pie_start`, `editor_map_played`); `pie_get_state` reports
  `editor_map_before_pie_start` only for the running session's own record. The server
  restores only from a `current` record in the stop result, and additionally refuses when
  the editor is no longer on the map the session played. Plugin protocol 3; with an older
  plugin the restore is skipped with the reason (PIE is still stopped).
- **Tests:** `pie_lease_heartbeat.test.ts` → "pie_stop restore_editor_map" (9 cases).
- **Verify live:** load map A; `pie_start{map_path:B}`; `pie_get_state` →
  `editor_map_before_pie_start: A`; `pie_stop` → `editor_map_record:"current"`. Then
  `pie_get_state` (stopped) → no `editor_map_before_pie_start`. `pie_start` (no
  `map_path`, editor on B), `pie_stop{restore_editor_map:true}` →
  `editor_map_restore.restored:false`, editor still on B. Finally
  `pie_start{map_path:A}` from B and `pie_stop{restore_editor_map:true}` → back on B.

## GAP-092 — `pie_capture_from_pose` returned the game's view when the game owned the camera — FIXED 2026-11-29 (plugin rebuild)
- **Symptom:** with the player's view target on something other than its own pawn (a
  spectator following another pawn), the call reported `captured` and the image was the
  spectated view, not the requested pose.
- **Root cause:** the tool set the view target once and grabbed the viewport three ticker
  passes later without checking anything (`MCPAutomationCommands.cpp`,
  `HandleCaptureFromPose`). A game that re-asserts its view target during the world tick
  took the view back before the grabbed frame was rendered.
- **Fix:** the pose is enforced where the renderer reads it. On
  `FWorldDelegates::OnWorldTickEnd` — after `APlayerController::UpdateCameraManager`,
  before the frame renders — the tool re-asserts the capture camera if the view target
  moved and writes the camera's view into the camera cache
  (`APlayerCameraManager::SetCameraCachePOV`), which `ULocalPlayer::GetViewPoint` reads.
  After three enforced frames the grab first compares the cache with the requested pose
  (1 unit / 0.1°); on a mismatch, a non-ticking PIE world (8 s), or PIE ending, it writes
  **no file** and reports through `MCPEditorState::ReportCaptureFailure`, which the
  bridge's file wait turns into `engine_busy` with the rendered pose in the message. A
  stale file at the output path is deleted up front (the bridge confirms by the file
  appearing). Restore hands the view back only if it is still on the capture camera.
- **Not covered:** a camera written *after* `OnWorldTickEnd` (a scene view extension's
  `SetupViewPoint`, a locked view) is detected only if it also changes the camera cache;
  one that alters the view without touching the cache would still produce a wrong image.
  First-person "owner no see" visibility follows the view target, which the tool does
  re-assert, so it matches the capture camera unless the game overrides it again within
  the same frame's render.
- **Verify live:** (1) normal play: capture a top-down pose → image is top-down,
  `view_target_was_own_pawn:true`. (2) While spectating another pawn: same call → the
  image is the requested pose (not the spectated view), `view_target_was_own_pawn:false`,
  and after the call the spectator view is back. (3) Capture twice to the same filename →
  second image is fresh. The failure paths were reasoned from engine source only.
- **Live status (2026-11-29, a consuming project's pass): FAILED.** Compiled and run, the
  tool reported `status:captured, pose_enforced:true` for every pose and every image was
  the same view from the world origin. This entry's fix did what it describes — but the
  pose it enforced, and then "verified" against, was a zero vector: the request had never
  been parsed. Root cause, redesign and what replaced the fields above: **GAP-097**.

## GAP-093 — `editor_modal_dismiss` described the dialog it had just closed as active — FIXED 2026-11-29 (plugin rebuild)
- **Symptom:** `{dismissed:true, modal_dialog:{active:true, title:<the dialog just closed>}}`.
- **Root cause:** after pressing, the handler slept 0.35 s and called
  `DescribeModalDialog` (`MCPEditorState.cpp`, `DismissModalDialog`), which calls a dialog
  active while the last modal-loop tick is younger than 0.75 s. The last tick is the one
  that serviced the press, so the closed dialog was always still "fresh". For the same
  reason every other tool kept returning `engine_modal_dialog` for up to 0.75 s after a
  successful dismissal.
- **Fix:** the handler waits for the press to be processed: the modal loop stops ticking
  (0.2 s without a tick → closed; the shared state is marked inactive at once), or it
  ticks for a different window (`ModalWindowSerial` changes → `followup_dialog:true`), or
  the same window is still ticking after 1.5 s (`dismissed:false` + `message`).
- **Verify live:** raise a two-button dialog; `editor_modal_dismiss{button:"Cancel"}` →
  `dismissed:true`, `modal_dialog:{active:false}`; an immediately following tool call is
  served. A dialog that opens a second dialog on OK → `followup_dialog:true` and
  `modal_dialog` describes the second one.

## GAP-094 — Git Bash rewrites `/Game/…` in environment-variable values too — FIXED 2026-11-29
- **Symptom:** `MAP=/Game/Maps/Arena python run.py` delivered
  `MAP=C:/Program Files/Git/Game/Maps/Arena`. GAP-078 covered arguments only.
- **Root cause:** MSYS converts POSIX-looking values in the *environment* of a native
  program as well as its arguments. `scripts/_msys-args.sh` exported
  `MSYS_NO_PATHCONV=1` (Git for Windows: covers both) and `MSYS2_ARG_CONV_EXCL='*'`
  (MSYS2: **arguments only**) — nothing covered the environment on MSYS2, and the docs
  told people typing commands themselves nothing about variables. Measured on Git for
  Windows (msys2-runtime 3.6): plain → rewritten; `MSYS_NO_PATHCONV=1` → kept;
  `MSYS2_ENV_CONV_EXCL='*'` → kept; `MSYS2_ARG_CONV_EXCL='*'` alone → still rewritten.
- **Fix:** `_msys-args.sh` gains `msys_native_env` (and `msys_native_args` calls it):
  exports `MSYS2_ENV_CONV_EXCL='*'` and, because automatic conversion is now off for the
  environment, explicitly converts the path-valued variables the wrappers forward
  (`UNREAL_ENGINE_ROOT`, `UNREAL_PROJECT_ROOT`, `UE_MCP_TEST_PROJECT`) when they hold an
  existing POSIX-form path. `start-server.sh` and the standalone `neo4j.sh` do the same.
  USAGE §1.12 documents the three switches and what each covers.
- **Behaviour change:** behind this repo's wrappers, an environment variable *other than
  those three* holding a POSIX-form filesystem path (`/c/dir`) is no longer converted —
  pass it in Windows form.
- **Tested:** in Git Bash with a stand-in wrapper — `/Game/…` and `/Script/…` variables
  arrive unchanged, a listed variable holding `/c/Users` arrives as `C:\Users`.
  **Not tested on MSYS2 proper** (only Git for Windows was available).

## GAP-095 — `editor_python_run` had no way to reach the PIE world — FIXED 2026-11-29 (plugin rebuild)
- **Symptom:** a script could not spawn into, or even name, the running game's world:
  `unreal.EditorLevelLibrary` and `get_editor_world()` are the editor world during PIE.
- **Root cause:** nothing exposed it. The engine's world-targeted spawn
  (`UGameplayStatics::BeginDeferredActorSpawnFromClass`) is `BlueprintInternalUseOnly`,
  which the Python plugin does not export (`PyGenUtil.cpp`, `IsScriptExposedFunction`).
- **Fix:** `UMCPPythonLibrary` (`MCPPythonLibrary.h/.cpp`, new reflected class):
  `GetPieWorld()` — the authoritative PIE world, same selection as `actor_spawn
  world:"pie"` — and `SpawnActorInPieWorld(class, location, rotation)`. The runner
  (`MCPPythonRunner.cpp`) pre-defines `mcp_pie_world()` and `mcp_pie_spawn_actor()` in
  every script's globals, re-bound on each run.
- **Verify live:** `tests/integration/test_guardrails.py::test_python_run_exposes_the_pie_world_helpers`
  (PIE stopped). With PIE running: `print(mcp_pie_world().get_name())` names the PIE
  world; `mcp_pie_spawn_actor(unreal.StaticMeshActor, unreal.Vector(0,0,200))` → the
  actor appears in `pie_query{query:"actors"}` and not in the editor level.

## GAP-096 — StateTree transitions could not be ordered — FIXED 2026-11-29 (plugin rebuild + server restart)
- **Symptom:** a new transition was always appended and nothing could move one, so
  "evaluate this transition first" had to be faked with a higher priority.
- **Root cause:** `st_add_transition` only ever called `Transitions.Add`
  (`StateTreeTransitionMgr.cpp`), there was no move command, and `statetree_read` did not
  report position.
- **Fix:** `statetree_transition_add` takes `index`; new `statetree_transition_move
  (transition_id, index)` (wire `st_move_transition`, dry-run capable, blocked during
  PIE); `statetree_read` reports each transition's `index`. `index` on add is refused
  with `feature_disabled` against a plugin below protocol 3 (it would silently append).
  Child states were already orderable (`statetree_state_move insert_index`).
- **Tests:** server forwarding / gating in `pie_lease_heartbeat.test.ts` ("statetree
  transition ordering"); live: `tests/integration/test_statetree.py::test_transition_order`
  (not yet run).

## GAP-097 — `pie_capture_from_pose` captured from the world origin and reported success — FIXED 2026-11-29 (plugin rebuild + server restart)
- **Symptom (live, plugin protocol 3):** request `location (-1600,-1300,900)`, pitch -89,
  `restore:false` → `status:captured, pose_enforced:true`; `pie_query players` →
  `view_target: CameraActor_0, camera_pov: (0,0,0)/(0,0,0)`, the camera actor itself at
  the origin. Every pose produced the same picture. A later `restore:true` call
  "restored" to the parked capture camera and left the player on it. No error anywhere.
  The same symptom is the 2026-07-03 entry "pixels do not track the requested pose".
- **Root cause — three separate defects:**
  1. *The pose was never read.* The server sends the pose as objects — `location
     {x,y,z}`, `rotation {pitch,yaw,roll}` (`src/server/src/domains/pie.ts`, `PoseVec3` /
     `PoseRotator`), the shape `editor_viewport_get_camera` returns. The handler read
     them with `FMCPCommonUtils::GetVectorFromJson` / `GetRotatorFromJson`
     (`MCPAutomationCommands.cpp:1217-1218` at ab137e7), which parse a JSON **array**
     only and return a zero vector for anything else (`MCPCommonUtils.cpp:616-654`:
     `TryGetArrayField … Num() >= 3`, otherwise the initial `(0,0,0)`). `fov` / `aspect`
     are plain numbers and were read correctly — hence the letterboxed picture of the
     origin. Nothing was wrong with the spawn transform, the camera component's
     relative/world transform, or the camera cache: the camera was spawned exactly where
     it was told, at zero.
  2. *The verification compared the request with itself.* GAP-092's check read the
     camera cache (`GetCameraCacheView()`, `:1383`) — which the same handler had just
     written from the camera standing at the parsed-zero pose — and compared it with
     `Capture->Loc` (`:1384`), the same parsed zero. It could only fail if something
     else overwrote the cache. It never looked at what was rendered, nor at what was
     requested on the wire.
  3. *Restore recorded the wrong "previous".* `PrevViewTarget = PC->GetViewTarget()`
     (`:1265`) on every call. After a `restore:false` call the view target **is** the
     parked capture camera, so the next call recorded that, "restored" to it, and
     destroyed only its own new camera — the first camera leaked and stayed the view.
- **Engine facts checked (UE 5.7 source):** a camera-actor view target is read through
  `CamActor->GetCameraComponent()->GetCameraView` (`PlayerCameraManager.cpp:381`); the
  scene view is built from the camera cache, with FOV from `GetFOVAngle()` (`LockedFOV`
  wins, `:704`) and location/rotation from `PlayerController->GetPlayerViewPoint`, then
  scene view extensions (`LocalPlayer.cpp:704-733`); `UWorld::Tick` updates camera
  managers (`LevelTick.cpp:1818`), resets the rendered-view record (`:2009`) and
  broadcasts `OnWorldTickEnd` (`:2031`); the PIE viewport is drawn later in the same
  engine tick (`EditorEngine.cpp:2428-2438`) and `UGameViewportClient::Draw` appends
  each drawn view's matrices to `World->CachedViewInfoRenderedLastFrame`
  (`GameViewportClient.cpp:1814-1819`); the core ticker runs after both
  (`LaunchEngineLoop.cpp:5828`, `:6072`).
- **Design decision — the view-target approach is kept; a scene capture was rejected.**
  The tool's documented contract is "the real game render path" (USAGE §2.18,
  `capture-pose` and `video-critique` skills): the frame includes the HUD/UMG layer and
  the game's post-process chain, it is what `pie_record_*` records, and `restore:false`
  parks the **live** view for a recording. A `USceneCaptureComponent2D` renders a second
  view of the scene to a render target — no Slate/UMG, its own post-process and exposure
  state, different show flags — and cannot park the live viewport. It would be a
  different tool with a different contract. So: same mechanism, made unable to lie.
- **Fix** (`MCPAutomationCommands_PoseCapture.cpp`, `MCPPoseCapture_Rig.cpp`,
  `MCPPoseCapture_Internal.h`; the handler moved out of `MCPAutomationCommands.cpp`):
  - *Strict pose parsing* (`ReadTriple`): `{x,y,z}` / `{pitch,yaw,roll}` objects, or
    3-number arrays; anything else — a missing key, a string, a non-finite number — is
    `invalid_argument`. `fov` outside (0,180) is `out_of_range`.
  - *Explicit placement:* the rig camera's ACTOR transform and its component's FOV /
    aspect constraint are set on every call, then read back through `GetCameraView`; a
    mismatch is an `internal` error before the view is touched.
  - *Verification against the drawn frame:* each frame, from the core ticker (after the
    world tick and the viewport draw), the handler reads
    `World->CachedViewInfoRenderedLastFrame` — written by the draw itself — derives the
    rendered location and orientation from `ViewToWorld`, and compares them with the
    request (1 unit / 0.1°, measured between direction vectors so a near-vertical pitch
    is exact; `fov` within 0.05° of `GetFOVAngle()` when `fov` was passed). Three
    consecutive matching frames are required before `FlushRenderingCommands` and the
    grab. After 8 s without them it fails with `engine_busy` and no file, telling apart
    "world not ticking", "viewport drew nothing" and "drawn from another pose".
  - *The result says what was rendered:* `requested_pose`, `rendered_pose {location,
    rotation, fov, horizontal_fov}`, `pose_error {location_units, rotation_degrees,
    fov_degrees}`, `pose_verified`, `verified_frames`, `viewport_size`,
    `view_target_reasserted_frames`, `view_target_before`, `view_target_restored_to`,
    `restored`, `parked`, `view_was_parked` — on success and on failure
    (`MCPEditorState::ReportCaptureDetails`, merged by `MCPAwaitScreenshotFile`).
  - *One rig per PIE session* (`MCPPoseCapture::FRig`): one tagged camera, reused while
    parked; the GAME's view target is recorded only when the view is not on a rig
    camera, and updated whenever the game moves the view while the rig holds it.
    `restore:true` hands the view to that target (else the pawn, else the controller)
    and destroys every rig camera — including one left by an earlier `restore:false`.
  - *Parked means held:* with `restore:false` the pose stays enforced at every world
    tick end until a `restore:true` call or the end of PIE.
  - *Local player:* the first PIE world with a local player controller is used (a
    dedicated-server world has none).
  - *Server:* the tool is refused with `feature_disabled` against a plugin below
    protocol 4 — an older binary would return the origin. `fov` is range-checked.
- **Differences from an ordinary frame of play (unchanged, now documented):** the frame
  is the live viewport, so HUD/UMG, post-processing and the game's own letterboxing are
  IN it. Camera modifiers / shakes are bypassed (the cache is written after them).
  "Owner no see" / "only owner see" visibility follows the view target, which is the rig
  camera. `rendered_pose.fov` is what the camera manager hands the renderer;
  `horizontal_fov` is measured from the drawn projection matrix and differs from it when
  the player's aspect-ratio axis constraint is not "maintain X FOV".
- **Not covered:** `verified_frames` proves the draw calls used the pose; the image is
  then read from the OS window (`PrintWindow`) after a render flush. A window that the
  OS does not recomposite (fully occluded on some drivers) could still yield an older
  surface — there is no pixel-level proof. Split screen: the drawn view closest to the
  request is the one compared.
- **Breaking:** result field `pose_enforced` is gone (`pose_verified` replaces it and is
  only true when the drawn frames matched). `restore:false` now keeps the view locked on
  the pose (the game cannot take it back) and reuses one camera. `view_target_before` is
  the game's view target, never a rig camera. The call takes ≥ 3 rendered frames.
  Against a plugin below protocol 4 the tool is refused.
- **Tests:** `src/server/test/pose-capture.test.ts` (wire shape, schema refusals, old-plugin
  refusal, and a source contract on the C++: object parsing, no array-only readers,
  verification against the draw record, result fields). Live, **not run**:
  `tests/integration/test_pie.py::test_pie_capture_from_pose_and_inject_input_action`
  (extended: rendered pose, `pie_query` cross-check, park, un-park) and the still-xfailed
  `tests/skills/test_capture_pose_framing.py`.
- **Verify live:** (1) normal play, `location {x:-1600,y:-1300,z:900}`, `rotation
  {pitch:-89,yaw:0,roll:0}`, `restore:false` → `status:captured, pose_verified:true`,
  `rendered_pose.location` within 1 unit, `pose_error.rotation_degrees` ≤ 0.1,
  `parked:true`; `pie_query players` → `camera_pov` = that pose; the image is top-down.
  (2) A second, different pose → a different image; `rendered_pose` follows it. (3)
  Then `restore:true` → `view_was_parked:true`, `view_target_restored_to` = the pawn (or
  whatever the game viewed), `pie_query players.view_target` = that actor, no
  `CameraActor` tagged `MCPPoseCaptureCamera` left in `pie_query actors`. (4) While the
  game owns the camera (spectating): the image is the requested pose,
  `view_target_reasserted_frames` > 0, and after `restore:true` the spectator view is
  back. (5) `fov:60` → `rendered_pose.fov` 60. (6) With the PIE window minimized →
  `engine_busy` "drew no frame", no file. (7) Capture twice to the same filename → the
  second image is fresh.
- **Live status (third pass, protocol 4):** checks 1–5 and 7 pass. **Check 6 FAILED** —
  a minimized window was reported `captured, pose_verified true` with a 1 x 1 PNG: the
  premise of that check ("a minimized window draws no frame") is wrong, the engine keeps
  recording the view as drawn → **GAP-100**.

## GAP-098 — a stalled `editor_python_run` took the whole bridge down with it — FIXED 2026-11-29 (plugin rebuild + server restart)
- **Symptom (live):** during PIE, a script that called `unreal.load_asset` on a mesh not
  yet in memory did not answer within 120 s (two `LogUtils: Error: The Editor is
  currently in a play mode.` lines in the log; the editor kept ticking), and every call
  made after it timed out as well.
- **Root cause:** the plugin bridge has **one** thread. It hands each command to the game
  thread and waits for the result in `ExecuteCommand`; that wait gave up only for an
  engine modal dialog (`MCPBridge.cpp:1408` at ab137e7 — `while
  (!Future.WaitFor(100 ms))` with no deadline). The server's own receive timer (30 s,
  `bridge/connection.ts`) answered the caller with `engine_busy`, but the bridge thread
  stayed in the wait, so later connections sat in the listen backlog: `mcp_status`
  (answered on that same thread) timed out too, which also re-armed the server's boot
  gate, so each further call cost another 30 s. `editor_python_run` had no timeout
  parameter. **Not established:** why that script stalled. No live editor was available
  to reproduce it. The two log lines are the editor scripting helpers refusing to work
  during PIE (`EditorScriptingHelpers.cpp:157`, a check that returns at once), so the
  stall came from something else in the script or in a load it triggered.
- **Fix:**
  - *Wire:* every command carries a top-level `wait_budget_ms` next to `type` / `params`
    (`connection.ts`, `waitBudgetFor`): the command's receive timeout minus 2.5 s (27.5 s
    by default, 297.5 s for the long-running set, less for screenshots, whose reply is
    confirmed on the bridge thread afterwards). An older plugin ignores the key.
  - *Plugin:* `FMCPServerRunnable::Run` passes it to `UMCPBridge::ExecuteCommand`
    (`WaitBudgetSeconds`). When it runs out: a command that never started is withdrawn
    and answered `engine_busy` (`command_executed:false`); one that is running is
    answered `timeout` (`command_executed:true, still_running:true, waited_ms,
    wait_budget_ms`) and flagged abandoned — it cannot be stopped. The handler is
    bracketed by `MCPEditorState::BeginGameThreadCommand` / `EndGameThreadCommand`, so
    the server thread knows what the game thread is running.
  - *Busy gate:* while an abandoned command is still running, every other command is
    refused **immediately** with `engine_busy` naming it (`game_thread_command`), instead
    of queueing behind it. `mcp_status` and `editor_modal_dismiss` are answered as before.
  - *Status:* `mcp_status` reports `game_thread_command` (`null` or `{command,
    running_for_ms, abandoned, python}`) and `python_in_flight`.
  - *`editor_python_run timeout_ms`* (1000–600000, default 60000) is that budget for the
    call; the server's receive timer moves with it. The `py` form of
    `editor_console_exec` is flagged as Python too (default 27.5 s budget).
  - *Lease:* the PIE-lease reconciler treats "alive but busy" (`abandoned:true`) as
    neither down nor stopped (`LivenessState "busy"`), so a long script does not cost
    its owner the lease after the 30 s editor-down grace.
- **What it does not do:** it does not stop the script. Nothing can interrupt code
  running on the game thread; the editor stays frozen for as long as it runs, and its
  output is lost once the caller has been answered. The bound is on the WAIT.
- **Documented:** synchronous asset loads from a script while PIE runs have been seen to
  stall for minutes — load before `pie_start`, or stop PIE first (tool description,
  USAGE §2.17 "Running Python").
- **The same unbounded wait applied to every command.** With the wire budget all of them
  are now bounded. The ones whose game-thread time depends on content or on caller code,
  i.e. the ones that can realistically hit it:
  - 297.5 s budget (already in the long-running set): `asset_import_mesh`,
    `asset_textures_import`, `asset_save`, `asset_fixup_redirectors`,
    `asset_bake_dynamic_to_static_mesh`, `asset_list`, `material_get_available`,
    `material_read`, `material_read_instance`, `material_instance_set_parameter`,
    `material_reparent_instance`, `pie_start` (map load), `pie_stop`.
  - 27.5 s budget, although they can legitimately run longer on a large project:
    `editor_console_exec` (any console command, incl. `py`), `level_load`, `level_new`,
    `level_save`, `level_save_as`, `editor_build_reflection_captures`,
    `ik_retarget_run_batch`, `pcg_component_generate`, `asset_import_audio`,
    `asset_import_font`, `asset_duplicate` / `asset_move` / `asset_rename` /
    `asset_delete` (reference fix-up), `bp_compile`, `material_compile`,
    `statetree_compile`, `landscape_read_heightmap`, `anim_*` batch edits
    (`anim_smooth_sequence`, `anim_extract_between_notifies`), `asset_references`.
    Before this change the caller got the server's 30 s `engine_busy` and the bridge
    hung until the command finished; now the caller gets `timeout` at 27.5 s and other
    commands are refused until it finishes. **Not changed:** which of these deserve the
    long budget — left for a decision.
  - Not affected: `editor_live_coding_compile` (already ticket + poll, GAP-060),
    `editor_build_game_target` and `editor_read_logs` (run in the server, not the
    editor), `mcp_status` / `editor_modal_dismiss` (answered on the bridge thread).
- **Breaking:** a command that outlives its budget now returns `timeout` (was the
  server's `engine_busy` "did not return a response in time") and, until it finishes,
  other commands return `engine_busy` at once (they used to hang until it finished — a
  caller that relied on that implicit wait must poll `mcp_status.game_thread_command`).
  `editor_python_run` calls longer than 60 s need `timeout_ms`.
- **Tests:** `src/server/test/wait-budget.test.ts` (wire key and values, `timeout_ms`
  bounds and mapping, pass-through of `timeout` / `engine_busy`, a never-answering bridge
  is bounded at `timeout_ms` + margin, source parity with the plugin's field names);
  `pie_lease.test.ts` "a busy editor … never counts as down". Live, **not run**:
  `tests/integration/test_guardrails.py::test_python_run_timeout_answers_the_caller_and_keeps_the_bridge_answering`.
- **Verify live:** (1) `editor_python_run {source:"import time\ntime.sleep(8)",
  timeout_ms:2000}` → error `timeout`, `result.still_running:true`, after ~2 s. (2)
  Immediately: `mcp_status` → `python_in_flight:true`, `game_thread_command
  {command:"editor_python_run", abandoned:true}`; any other tool → `engine_busy` at once,
  `command_executed:false`. (3) ~6 s later: `mcp_status.game_thread_command:null`; the
  editor log has `'editor_python_run' returned after 8.0s … result was discarded`;
  tools work again. (4) A script under the budget behaves exactly as before. (5) During
  PIE, with the lease held, repeat (1) with `time.sleep(45)`, `timeout_ms:2000`: the
  lease is still held afterwards. (6) Re-run the original stalling script (load an
  unloaded mesh during PIE) with `timeout_ms:10000` and record what the log shows — the
  cause of that stall is still unknown.
- **Live status (third pass, protocol 4):** checks 1–5 pass (figures in the
  live-verification table above). Check 6 was not run.

## GAP-099 — the bridge read loop parsed partial buffers; a read ending on a JSON backslash KILLED THE EDITOR — FIXED 2026-11-29 (plugin rebuild + server restart)
- **Symptom (live, plugin protocol 4 — a consuming project's editor died mid-session):**
  `Assertion failed: ReaderPos + Num <= ReaderSize [BufferReader.h:52]` on
  `UnrealMCPServerThread`, stack `TJsonReader::ParseStringToken (JsonReader.h:647)` ←
  `FJsonSerializer::Deserialize` ← `FMCPServerRunnable::Run (MCPServerRunnable.cpp:109)`.
  The command was an `editor_python_run` with ~8.4 KB of inline `source`.
- **Root cause:** there was no framing. The plugin read up to 8191 bytes at a time
  (`MCPServerRunnable.cpp:89` at a85698a, `Recv(Buffer, sizeof(Buffer) - 1, …)`),
  appended them to an accumulator and **handed the whole accumulator to the engine's
  JSON parser after every read** (`:99-109`), treating "it does not parse" as "keep
  reading". That is only sound if the parser fails cleanly on truncated text, and it
  does not: `TJsonReader::ParseStringToken` checks `Stream->AtEnd()` before reading a
  string character, but after a backslash it reads the escaped character with **no
  end-of-stream check** (`JsonReader.h:645-650`), and `FBufferReaderBase::Serialize`
  **asserts** on an over-read (`BufferReader.h:52`). So any buffer that ended inside a
  string, directly after a `\`, was a fatal error on the bridge thread — which takes
  the editor process with it. JSON escapes are everywhere in a multi-line Python source
  (`\n`, `\"`, `\\`), so a command longer than one read was a dice roll per read
  boundary; here the `\` of a `\n` was byte 8191. The comment above the old loop
  ("a partial command will simply fail to deserialize") was the wrong assumption.
  The dead `HandleClientConnection` / `ProcessMessage` pair in the same file parsed raw
  lines with the same parser and no guard.
- **Fix — explicit framing, plugin protocol 5** (USAGE §1.14). One frame = one UTF-8
  JSON object on a single line, ended by one line feed, in **both** directions. A JSON
  string cannot contain a raw line feed, so the terminator is unambiguous.
  - *Plugin:* new `Private/MCPWireFraming.h` (header-only, pure functions of bytes).
    `FFrameAccumulator` buffers and splits at line feeds (each byte scanned once, bytes
    after a terminator kept for the next frame, 16 MB limit). `ParseFrame` is the only
    place a command is parsed: it refuses a frame that does not start with `{` and end
    with `}` **before** the engine parser sees it — so even a complete but malformed
    line (`{"a":"x\`) cannot reach the unchecked read — then decodes and parses once.
    `EncodeFrame` strips the raw CR/LF the pretty-printing writer puts between tokens and
    appends the terminator. `FMCPServerRunnable::ServeClient` / `HandleFrame` replace the
    old loop; the dead pair is deleted.
  - *Server:* new `bridge/framing.ts`. Commands are sent as compact JSON + `\n`
    (`encodeCommandFrame`; over 16 MB is refused locally). Replies from a protocol-5
    plugin are read to the line feed and parsed once (`ResponseDecoder` `line` mode);
    a terminated reply that does not parse is a transport error, not "keep reading".
  - *Explicit errors instead of silence:* an oversized frame, a malformed line, a
    command with no `type` → an `invalid_argument` envelope (the old loop dropped the
    connection or logged and said nothing, leaving the caller to time out).
- **Compatibility (the plugin and the server are deployed separately):**
  - *New server, old plugin (≤ 4):* ordinary commands work as before (the trailing line
    feed is whitespace to the old parser; its unterminated pretty-printed replies are
    read in `legacy` mode). **A command that could hit the crash is refused before it is
    sent** — `feature_disabled`, "was NOT sent": frame longer than 8191 bytes **and**
    containing a backslash (`legacyPluginCrashRisk`). The plugin's level is re-read
    (`mcp_status`) before refusing, so the refusal lifts by itself once the rebuilt
    plugin runs. The rule is conservative on purpose: read boundaries are TCP's to
    choose, so which backslash is dangerous cannot be predicted.
  - *Old server, new plugin:* the old server does not terminate its commands. The
    plugin waits 2 s for the rest of the line, then answers `invalid_argument`
    "Unterminated command … this editor plugin speaks bridge protocol 5" and closes —
    it never parses the unterminated bytes. The envelope carries `result.ready: true`
    so the old server's boot gate passes and its real command receives that error
    (otherwise it would report "editor still initializing" after 120 s).
- **The reverse direction (plugin → server) had the same pattern** — the server
  re-decoded and re-parsed the whole accumulated reply on every chunk. In JavaScript
  that cannot crash, so it was only quadratic work on multi-megabyte replies; it is now
  one parse per reply for protocol 5. One real defect was found there: the server wrote
  the command with a single `socket.write` and ignored the return value. A Bun TCP
  socket does not queue what the kernel does not take, so a command larger than the
  socket buffer could be **silently truncated**; the write now continues on `drain`.
- **Breaking:** (1) anything that writes to `:55557` directly must end its JSON with
  `\n` — a protocol-5 plugin answers an unterminated command with the error above.
  This repo's raw clients were updated (`scripts/bridge-call.ts`, `bridge-batch.ts`,
  `bridge/lifecycle.ts`, `test/harness/bridge.ts`, `tests/harness/bridge_client.py`);
  scripts in consuming projects need the one-character change (it is harmless against
  an old plugin). (2) A protocol-5 plugin needs a protocol-5-aware server — restart the
  MCP server after the plugin build. (3) Until the plugin is rebuilt, the new server
  refuses long commands that contain escapes (a multi-line `editor_python_run source`
  over ~8 KB; large `component_properties`, HLSL bodies, …) — pass a file instead.
  (4) Replies are single-line JSON (they used to be pretty-printed); a client that read
  until the JSON parses is unaffected.
- **Tests:** `src/server/test/framing.test.ts` — the encoder; the reply decoder at
  frames of 8190 / 8191 / 8192 / 8193 bytes ending on an escaped backslash across ten
  chunk sizes, a chunk edge directly after a backslash, a multi-byte UTF-8 character cut
  at every byte position, pretty-printed legacy replies, truncation, the size limit; a
  **reference model of the plugin's accumulator** (a TypeScript transliteration) fed the
  crashing payload in 8191-byte reads — the buffer that ends on the backslash exists
  and nothing is offered to a parser — plus a backslash at every index from 8187 to
  8194 for three escape kinds and eight read sizes; the connection end to end against a
  protocol-5 mock (the crashing payload, a ~3.5 MB command and a multi-megabyte
  multi-byte reply, the frame limit) and a protocol-4 mock (the refusal, what is still
  sent, the refusal lifting after an upgrade); and a **source contract** on the C++
  (the socket loop never references the JSON parser, one parse site fed only by
  complete frames, the `}` guard precedes `Deserialize`, terminator / limit / protocol
  agree with the server). There is no C++ test: the plugin has no automation-test
  target, and the pure functions depend on engine containers.
- **Not done:** `editor_python_run` (and the tests' raw clients) still hold a long
  inline script entirely in one frame; the 16 MB frame limit is the only bound.
- **Verify live** (after the plugin rebuild AND a server restart): (1)
  `mcp_status.result.protocol` = 5. (2) Re-send the payload that crashed —
  `editor_python_run {source: <the ~8.4 KB script>}` — and, to be sure a boundary is
  hit, a `source` of `"#" + "a"*N + "\nprint('ok')"` for every N that puts the `\` of
  the `\n` at wire byte 8188…8194: each returns `stdout: "ok\n"`, the editor stays up.
  (3) A 2 MB `source` (a long comment plus one `print`) runs. (4) A raw client that
  sends `{"type":"mcp_status","params":{}}` with **no** line feed gets, ~2 s later,
  `invalid_argument` "Unterminated command" and the connection closes; the editor log
  has the matching warning. (5) `curl http://127.0.0.1:55557/` is hung up on without a
  reply (as before). (6) A reply of several megabytes (`asset_list` on a large folder)
  arrives intact.

## GAP-100 — `pie_capture_from_pose` with the PIE window minimized reported success and wrote a 1 x 1 PNG — FIXED 2026-11-29 (plugin rebuild)
- **Superseded in part by GAP-105:** `render:"auto"` (the default) now renders a minimized
  window OFFSCREEN; the refusal below still holds for `render:"window"`.
- **Symptom (live, protocol 4):** PIE window minimized (`IsIconic` true) → the call
  answered in 0.4 s with `status captured, pose_verified true, verified_frames 3` and
  wrote a **1 x 1 pixel** image. GAP-097's "Verify live" check 6 expected `engine_busy`
  "drew no frame" and no file.
- **Root cause:** the premise was wrong. A minimized PIE window keeps ticking, and
  `UGameViewportClient::Draw` keeps appending to the world's rendered-view record
  (`CachedViewInfoRenderedLastFrame`) — at the requested pose — so the pose
  verification passed three frames in a row; nothing checked **what size** was drawn.
  Then the grab (`MCPCaptureGameViewportToFile`, `MCPAutomationCommands.cpp`) refused
  only a client area of `<= 0`: a minimized window still has a tiny client area and a
  cached viewport-widget geometry, the crop clamped to 1 x 1, and that was saved. The
  handler reported `viewport_size` but drew no conclusion from it.
- **Fix:**
  - A drawn frame **counts toward verification only when the viewport is usable**: the
    PIE window is not minimized (`SWindow::IsWindowMinimized`) and the game viewport is
    at least 64 x 64 pixels (`MCPPoseCapture::MinUsableViewportPixels`). A window
    minimized mid-capture therefore fails after the 8 s with `engine_busy` "drew no
    usable frame — the PIE window is minimized (viewport W x H pixels …)".
  - The handler **refuses up front** when the viewport is already unusable — at once,
    before the rig touches the view.
  - The grab refuses an iconic window (`IsIconic`), a client area under the floor and a
    cropped image under the floor, and says which; it writes to `<path>.capturing`, and
    the image is moved to the output path only after it passed. **A failed capture
    leaves no file at the output path** (the failure report and the file are still
    ordered so the bridge sees the details first).
  - Result: `viewport_size` as before, plus `window_minimized`, `viewport_usable` and
    `image_size`.
- **Also seen in that pass, not a harness defect:** minimizing the PIE window while
  Pixel Streaming is loaded raises an engine ensure in the streaming plugin's
  back-buffer hook (`CreateTexture VideoProducerViewportBaseCropped Y size too small: 0`).
  Documented (USAGE §2.18): do not minimize the PIE window.
- **Not covered:** `editor_screenshot` during PIE uses its own copy of the same
  PrintWindow grab (`HandleTakeScreenshot`) and was not changed — it may still write a
  degenerate image for a minimized window. Not reproduced; left for a decision.
- **Tests:** `src/server/test/pose-capture.test.ts` (source contract: the usable-viewport
  term in the frame counter, the early refusal before the view swap, grab → details →
  move ordering, the grab's guards precede the save; the description promises the
  fields the handler writes). Live: not run.
- **Verify live:** (1) Minimize the PIE window, call the tool → `engine_busy` naming
  the minimized window, `viewport_size` ~0–1, `window_minimized:true`,
  `pose_verified:false`, **no file** at the output path and no `.capturing` file
  beside it; `pie_query players.view_target` unchanged (the view was not touched).
  (2) Restore the window, same call → `captured`, `image_size` = the viewport's size.
  (3) Start a capture and minimize within the first frames → fails after ~8 s with
  "drew no usable frame", no file, the view handed back (`restore:true`). (4) GAP-097's
  checks 1–5 and 7 still pass.

## GAP-101 — `bp_set_component_property` had no dry run; an inherited override could not be previewed — FIXED 2026-11-29 (plugin rebuild + server restart)
- **Symptom:** `dry_run:true` → `dry_run_unsupported`. On an inherited component the
  real call creates an override template on the child Blueprint (GAP-073) — exactly the
  kind of write one wants to see before making, and the only way to find out what it
  would do was to do it.
- **Fix:** `MCPBlueprintComponentTemplates::PreviewPropertyWrite`
  (`Private/Commands/MCPBlueprintComponentPreview.cpp`). **Superseded by GAP-103:** the
  duplicate described next crashed the editor on an existing override template; the
  preview now writes a scratch copy of the property value and constructs no object. It resolves the component
  read-only (`GetEffectiveTemplate` — the child's override if one exists, else the
  inherited template; never creates anything), duplicates that template into the
  transient package, applies the value to the **copy** with the real setter
  (`SetObjectPropertyByPath`), and exports the property before and after. The handler
  runs it before `AcquireEditableTemplate` (the call that creates the override). Result:
  `origin`, `inherited`, `has_override`, `would_create_override`, `write_target`
  (`own_template` / `override_template` / `class_default_component`), `before`, `after`
  (Unreal export text), `would_change`, `template_path`, and
  `diff.properties_changed[{node, prop, before, after}]` (empty when nothing would
  change). The command left both dry-run blocklists (`IsBlockedFromDryRun`,
  `DRY_RUN_UNSUPPORTED`).
- **Validation parity:** the path and the value go through the same setter as the real
  call, so a preview that succeeds means the write would succeed; a failure is
  `invalid_argument` with the setter's message.
- **One case is refused rather than previewed:** a dotted path that descends into an
  object outside the template (a referenced asset). The copy still points at that shared
  object, so applying the value would be a real change to it; the preview detects this
  on the real template (reading only) and stops before duplicating.
- **Limits:** `before` / `after` are export text, not JSON; a leaf that is itself an
  instanced sub-object prints the copy's transient path. `bp_set_default_value`'s dotted
  `Component.Property` form shares the resolution but still has no dry run.
- **Old plugin:** a binary below protocol 5 still lists the command in its own blocklist
  and answers `dry_run_unsupported`; nothing is applied.
- **Tests:** `src/server/test/navigation.test.ts` ("bp_set_component_property dry_run":
  `dry_run` reaches the wire, both blocklists dropped it, preview precedes
  `AcquireEditableTemplate`, the preview writes only the transient copy), the updated
  `dry-run-gate.test.ts`. Live, not run:
  `tests/integration/test_blueprint.py::test_component_property_dry_run_previews_and_changes_nothing`.
- **Verify live:** on a child Blueprint with an inherited component that has no
  override: (1) `dry_run:true` → `origin:"inherited_blueprint"`,
  `would_create_override:true`, `write_target:"override_template"`, `before` / `after`
  = old / new value; `bp_list_components` still shows `has_override:false`; the asset
  is not dirty (`asset_save {all_dirty:true, dry_run:true}` does not list it). (2) The
  real call → `created_override:true`. (3) `dry_run:true` again → `has_override:true`,
  `would_create_override:false`, `would_change:false`. (4) An object-reference property
  (a data asset, by path) previews as old path → new path. (5) A wrong property name →
  `invalid_argument`, still no override.

## GAP-102 — navigation could not be queried during PIE: static `unreal.NavigationSystemV1.*` calls raise an engine ensure — DOCUMENTED + `navigation_*` tools added 2026-11-29 (plugin rebuild + server restart)
- **Symptom (three consumer passes):** a script that called
  `unreal.NavigationSystemV1.project_point_to_navigation(...)` (or a path query) while
  PIE was running logged `Ensure condition failed` at `NavigationSystem.h:297` and a
  **crash-report window** appeared on the owner's screen. The call itself returned.
- **Root cause (engine behaviour, not a harness defect):** while PIE runs the editor
  binds `UEditorEngine::OnScriptExecutionStart` to script entry (`PlayLevel.cpp:2259`,
  unbound again at PIE end) and, for every call, asks the call's context object for its
  world (`PlayLevel.cpp:2281-2290`, `GetWorldFromContextObject`). For a **static**
  function that object is the class default object. `UNavigationSystemV1` is declared
  `Within=World` (`NavigationSystem.h:294-297`), and its default object is not inside a
  world, so that lookup trips the ensure. Every navigation query the engine reflects to
  Python is static — there is no instance route — and the hook runs before the call's
  own world-context argument is looked at, so passing the PIE world does not help.
  With PIE stopped the hook is not bound and the same calls are fine.
- **Fix:**
  - *Documented* (USAGE §2.17, *Running Python*): from Python, navigation can be queried
    only with PIE stopped.
  - *Three typed, read-only tools* that query the world's own navigation system
    **instance** from C++ (`FNavigationSystem::GetCurrent<UNavigationSystemV1>(World)`),
    in the editor world or a running PIE world (USAGE §2.24):
    `navigation_inspect` (navigation system / nav data / agents / bounds volumes / tile
    count / build state — presence is a result, not an error),
    `navigation_project_point` (1–20000 points, optional extent, `on_navmesh` +
    projected location per point), `navigation_find_path` (`complete` / `partial` /
    `none`, length, cost, points, where a partial path stops, whether each end is on the
    navmesh). `world: auto | editor | pie`; among several PIE worlds the one that has nav
    data and is not a network client. They never create nav data or rebuild.
    New module dependency `NavigationSystem`; refused below plugin protocol 5.
- **Game-agnostic:** nothing in them names an agent, a filter class or a level; an
  optional `agent` selects among the project's own supported agents.
- **Limits:** queries use the nav data's default query filter — a game's custom filter
  classes / area costs are not applied. No raycast, no random-reachable-point, no
  hierarchical path mode. One path per call.
- **Tests:** `src/server/test/navigation.test.ts` (registry, wire shape, protocol gate,
  source contract: instance calls only, no static Blueprint-library entry points, no
  creation). Live, not run: `tests/integration/test_navigation.py`.
- **Verify live:** (1) Editor world, PIE stopped: `navigation_inspect` → the level's
  nav data with `tile_count` > 0, `has_navmesh:true`, the bounds volumes. (2)
  `navigation_project_point` with a point on a floor and one in the air far from any
  floor, tight `extent` → `on_navmesh` true / false; compare a few points with the
  Python result obtained with PIE stopped. (3) `navigation_find_path` between two
  points with a known wall between them → `complete` with `length` > `straight_distance`;
  to a point outside the navmesh → `partial` or `none`, `end_on_navmesh:false`. (4)
  **During PIE:** the same three calls answer with `world_type:"pie"`, and the session
  log has **no** `Ensure condition failed` and no crash-report window appears. (5)
  `world:"editor"` during PIE answers from the editor world. (6) A level with no
  NavMeshBoundsVolume → `navigation_inspect` success with `has_navmesh:false`; the query
  tools → `feature_disabled`.

## GAP-103 — `bp_set_component_property dry_run` KILLED THE EDITOR on an existing override template — FIXED 2026-11-29 (plugin rebuild)
- **Repro (live, 2026-11-29 22:07:51 UTC, plugin protocol 5 built from `c9b5c55`):**
  `bp_set_component_property {"blueprint_path":"/Game/MedievalCS/TreeCutting/BP_MCS_ChoppableTree_MaterialBased","component_name":"AC_Respawn_Actor_Base","property":"Does Respawn","value":false,"dry_run":true}`.
  The component is inherited from a grand-parent Blueprint
  (`BP_Interactive_Foliage_Base_C`), its class is a Blueprint component class
  (`AC_Respawn_Actor_Base_C`), the property is a Blueprint variable with a space in its
  name, and the child **already held an override template** (`has_override:true`).
  The editor died: `EXCEPTION_ACCESS_VIOLATION reading address 0x38` in
  `UStruct::GetSuperStruct` ← `FDeferredObjInitializationHelper::DeferObjectInitializerIfNeeded`
  (BlueprintSupport.cpp:2983) ← `~FObjectInitializer` ← `StaticConstructObject_Internal`
  ← `StaticDuplicateObjectEx` ← `DuplicateObject` ←
  `MCPBlueprintComponentTemplates::PreviewPropertyWrite` (MCPBlueprintComponentPreview.cpp:139).
  A dry run on an inherited component **without** an override (`BaseMesh`, `CastShadow`)
  had worked minutes earlier in the same session.
- **Root cause (engine source, UE 5.7):** the GAP-101 preview duplicated the effective
  template into the transient package. `StaticDuplicateObjectEx`
  (UObjectGlobals.cpp:3150-3186) builds the copy with `SetFlags = ApplyFlags |
  Source->GetMaskedFlags(FlagMask)`, and `DuplicateObject`'s `FlagMask` is
  `RF_AllFlags` (only `RF_ClassDefaultObject`, the mark flags and
  `RF_HasExternalPackage` are stripped) — so the copy of an override template carries
  **`RF_InheritableComponentTemplate`** while its outer is the transient package. When
  its `FObjectInitializer` finishes (UObjectGlobals.cpp:4200),
  `DeferObjectInitializerIfNeeded` takes the `RF_InheritableComponentTemplate` branch
  (BlueprintSupport.cpp:2977-2983): `OwnerClass = Cast<UClass>(TargetObj->GetOuter())`
  is null for a package, the guarding `DEFERRED_DEPENDENCY_CHECK` compiles to nothing
  outside verification builds (:522-527), and `OwnerClass->GetSuperClass()` reads
  through null — the small fault address is a member offset off a null `UClass*`.
  An inherited template with no override is a parent's SCS template
  (`RF_ArchetypeObject`, no `RF_InheritableComponentTemplate`), which is why that case
  survived. The trigger is the **override template's flag**, not the Blueprint class of
  the component or the space in the property name.
- **Fix:** the preview constructs **no UObject**. It walks the dotted path on the
  effective template (reading only, same walk as `SetObjectPropertyByPath`), copies the
  leaf property's **value** into a scratch buffer (`FDefaultConstructedPropertyElement` +
  `FProperty::CopyCompleteValue`), applies the JSON to that buffer with the same
  conversion the real call uses, and exports before / after. To share that conversion,
  `FMCPCommonUtils::SetObjectProperty`'s per-type body moved verbatim to
  `FMCPCommonUtils::SetPropertyValueFromJson(FProperty*, void* ValueAddr, UObject*
  ImportParent, Value, OutError)` (new `Private/Commands/MCPCommonUtils_PropertyValue.cpp`);
  `SetObjectProperty` is now lookup + that call (the int branch writes through the value
  address instead of `SetPropertyValue_InContainer` — same element). A leaf inside a
  struct value goes through `FJsonObjectConverter::JsonValueToUProperty`, as in
  `SetObjectPropertyByPath`. The leaves-the-template refusal (an asset reached through
  the path) is unchanged and still happens before anything is copied.
- **Contract:** unchanged fields. `before` / `after` of an instanced sub-object leaf now
  print the template's real sub-object path (GAP-101 printed the copy's transient path).
  A JSON **object** given for an object-reference leaf still makes
  `JsonValueToUProperty` allocate a new object in the transient package (engine
  behaviour, the real call does the same); nothing the Blueprint owns is touched.
- **Tests:** `src/server/test/navigation.test.ts` — the preview contains no
  `DuplicateObject` / `StaticDuplicateObject` / `NewObject` / `GetTransientPackage` /
  `SetObjectPropertyByPath(`, writes only `ScratchPtr`, refuses a template-leaving path
  before the scratch exists; `SetObjectProperty` delegates to `SetPropertyValueFromJson`.
  Live, not run (syntax-checked):
  `tests/integration/test_blueprint.py::test_component_property_dry_run_on_blueprint_class_override_template`
  (Blueprint component class with a `Does Respawn` bool variable, declared on a
  grand-parent, override created on the grand-child, then previewed).
- **Takes effect:** plugin rebuild (no server change; no protocol bump — the wire contract
  is the same). Until then, **do not dry-run `bp_set_component_property` on a component
  whose `bp_list_components` entry says `has_override:true`** — it kills the editor.
- **Verify live after the rebuild:** (1) the repro call above → success,
  `has_override:true`, `would_create_override:false`, `write_target:"override_template"`,
  `before` = the override's current value, `after:"False"`; the editor survives; the asset
  is not dirty (`asset_save {all_dirty:true, dry_run:true}` does not list it). (2) The
  `BaseMesh` / `CastShadow` dry run → as before (`would_create_override:true`, `before
  True`, `after False`). (3) A dotted struct path on an override template
  (`BodyInstance.bNotifyRigidBodyCollision`) → before/after, no crash. (4) Run the live
  pytest above and `test_component_property_dry_run_previews_and_changes_nothing`.

## GAP-104 — a rejected `bp_set_component_property` left the Blueprint package dirty — FIXED 2026-11-29 (plugin rebuild)
- **Symptom (verification pass 9):** a REAL call whose property does not exist answered
  `invalid_argument` "Failed to set …" — and the Blueprint's package was dirty afterwards
  although nothing had changed (it showed in `asset_save {all_dirty:true, dry_run:true}`).
- **Root cause:** `HandleSetComponentProperty` (`MCPBlueprintCommands.cpp`) acquired the
  editable template and called `Template->Modify()` **before** `SetObjectPropertyByPath`
  found out the path did not resolve. `UObject::Modify` marks the outer package dirty.
- **Fix:** before the template is acquired, the handler runs the read-only GAP-103
  preview (`PreviewPropertyWrite`). When it fails because the path or the value is
  invalid for the component (`FWritePreview::bRejected` — set only by the path walk and
  the two value conversions), the call is refused with the same `invalid_argument`
  "Failed to set …" and nothing — no override, no `Modify`, no dirty flag — is touched.
  A path the preview cannot judge (it leaves the template) still goes through the real
  setter, as before.
- **Tests:** `src/server/test/navigation.test.ts` "GAP-104" (source contract: the check
  precedes `AcquireEditableTemplate` and `Template->Modify()`; `bRejected` is set at
  exactly the three rejection points).
- **Verify live after the rebuild:** save a Blueprint clean, call
  `bp_set_component_property` with a property that does not exist → `invalid_argument`;
  `asset_save {all_dirty:true, dry_run:true}` does not list the Blueprint.

## GAP-105 — a capture could not be taken with the PIE window minimized or on another desktop — FIXED 2026-11-29 (plugin rebuild + server restart)
- **Owner ruling 2026-11-29:** "Yes, make it unattended" — verification passes must run with
  the editor minimized or on another virtual desktop.
- **Before:** GAP-100 made `pie_capture_from_pose` honest about a minimized window by
  REFUSING it (`engine_busy`, `window_minimized:true`): the PIE viewport of a minimized
  window draws into ~1 x 1 pixels, and the window grab (PrintWindow) has nothing to read.
  A cloaked window (another virtual desktop) was not detected at all.
- **Fix — an offscreen render path** (`Private/Commands/MCPPoseCapture_Offscreen.cpp`): the
  engine's high-resolution-screenshot technique (`FViewport::HighResScreenshot`,
  UnrealClient.cpp:1503) — a `FDummyViewport` of the chosen size handed to
  `UGameViewportClient::Draw` — run once per engine frame from the capture's deferred tick.
  Same player view, view target, post-processing, scene view extensions, HUD canvas and
  debug canvas; read back with `ReadPixels`. `pose_verified` stays honest: only the view
  records the offscreen draw itself appended (`CachedViewInfoRenderedLastFrame` from the
  index before it drew) are checked, three consecutive matches, and at least 8 offscreen
  draws before the read-back (temporal history). While it runs, the real viewport's
  `bDisableWorldRendering` is set (reference-counted; the game's own value is used for the
  offscreen draw itself and restored at the end) so the minimized ~1-pixel draw does not
  reset the shared view state's TAA/TSR history every frame.
- **New parameters** (protocol 6): `render` `auto` (default) | `window` | `offscreen`,
  `width`/`height` (64-8192), `require_ui`. `auto` = window when usable and not cloaked
  (`DwmGetWindowAttribute(DWMWA_CLOAKED)`), else offscreen; a window minimized mid-capture
  switches to offscreen. New result fields: `render_requested`, `render_path`,
  `switched_to_offscreen`, `ui_layer_included`, `window_cloaked`, `offscreen_size`,
  `offscreen_size_source`, `offscreen_draws`.
- **Still refused, by design:** the Slate/UMG layer offscreen. UMG is composited inside the
  window and laid out / DPI-scaled from the live scene viewport's size
  (`SGameLayerManager::GetGameViewportDPIScale`, SGameLayerManager.cpp:459-481) — ~1 px when
  minimized. An offscreen image says `ui_layer_included:false`; `require_ui:true` refuses
  instead (`engine_busy`). `render:"window"` keeps the GAP-100 refusal.
- **Pixel Streaming ensure** (`OverrideDesc.Extent.Y >= 1`, RenderGraphBuilder.inl:50) is
  raised by the MINIMIZE itself (the streamer's back-buffer hook); the offscreen path does
  not resize or present the real viewport and adds nothing to it.
- **Code split** (600-line rule): the deferred half moved from
  `MCPAutomationCommands_PoseCapture.cpp` to `MCPPoseCapture_Deferred.cpp`.
- **Tests:** `src/server/test/unattended.test.ts` (wire: render/width/height/require_ui
  forwarded only when given, width-without-height and window+size refused before sending,
  protocol gate; source contract: the offscreen draw path, its own view records, the
  silence switch, require_ui refusal before the view is touched);
  `src/server/test/pose-capture.test.ts` updated for the split. Live:
  `tests/integration/test_unattended.py` (not run — needs the rebuilt plugin).
- **Verify live after the rebuild:** (1) PIE running, `pie_capture_from_pose` with a pose,
  window visible → `render_path:"window"`, `ui_layer_included:true`, as before.
  (2) Minimize the PIE window (or the editor) → same call → `captured`,
  `render_path:"offscreen"`, `pose_verified:true`, `image_size` = the window's last visible
  viewport size (`offscreen_size_source:"last_visible_viewport"`), the picture shows the
  scene from the pose (no UMG). (3) `width:640,height:360` → a 640 x 360 image. (4)
  `require_ui:true` while minimized → `engine_busy`, no file. (5) `render:"window"` while
  minimized → `engine_busy` as GAP-100. (6) Restore the window: it renders the world again
  (`bDisableWorldRendering` restored).

## GAP-106 — an unattended PIE session ran at 3 fps: the background throttle, and its minimized-window case — FIXED 2026-11-29 (plugin rebuild)
- **Symptom (a consuming project, 2026-06-12):** with the editor in the background, PIE ran
  at `dt = 0.333 s` and every per-frame system distorted (an AI aim error that was only the
  frame time). The project fixed it in its own `DefaultEditorSettings.ini`
  (`bThrottleCPUWhenNotForeground=False`) — per project, and incomplete.
- **Root cause (engine source, UE 5.7):** `UEditorEngine::ShouldThrottleCPUUsage`
  (EditorEngine.cpp:5014-5074) throttles when the application is not foreground and has
  no focus if the setting is on **or `AreAllWindowsHidden()`** — every editor window
  minimized throttles even with the setting off; `GetMaxTickRate` then returns 3.0 (:2560).
- **Fix:** `Private/MCPUnattended.cpp` registers one
  `UEditorEngine::ShouldDisableCPUThrottlingDelegates` entry (the engine's own opt-out,
  consulted first) returning true while unattended mode is on or a `pie_start` session is
  running. No setting is written. `mcp_status` / `pie_get_state` report a per-frame
  snapshot: `unattended.throttle` {throttled, harness_override_active, override_reason,
  engine_would_throttle, setting…, app_foreground, app_has_focus, all_windows_minimized}
  and `unattended.frame_rate` {fps, avg_frame_ms, max_frame_ms, …} over 2 s.
- **Verify live after the rebuild:** (1) `pie_start`, put another application in front,
  minimize the editor → `mcp_status` → `throttle.throttled:false`,
  `harness_override_active:true`, `override_reason:"pie_started_by_harness"`,
  `engine_would_throttle:true` (when minimized), `frame_rate.fps` near the foreground rate
  (not ~3). (2) `pie_stop`, unattended off, editor minimized → `throttled:true`, fps ~3 — the
  engine's own behaviour without the harness. (3) `editor_set_unattended {enabled:true}` →
  next `mcp_status` `throttled:false`, `override_reason:"unattended_mode"`.

## GAP-107 — the PIE window took the foreground; no unattended option existed — FIXED 2026-11-29 (plugin rebuild + server restart)
- **Audit** (every place that can bring the editor or PIE forward): the engine's PIE window
  is added with activation and `BringToFront` (PlayLevel.cpp:3349-3404);
  `RegisterGameViewport` focuses the native window only while the application is active
  (SlateApplication.cpp:2640); `SetAllUserFocusToGameViewport` and the plugin's
  `SetUserFocus` calls move Slate focus only; the Pixel Streaming tap path called
  `BringToFront` (MCPStreamingCommands.cpp); `launch-editor.ps1 -Focus` calls
  `SetForegroundWindow` (opt-in); the server and `editor_modal_dismiss` activate nothing; the
  editor's main window activates on its first show at launch (engine, unchanged).
- **Fix — unattended mode** (USAGE §1.15): `UNREAL_MCP_UNATTENDED=1`, `-MCPUnattended`,
  `launch-editor.ps1 -Unattended` or `editor_set_unattended`. With it on, `pie_start` passes
  its own window as `FRequestPlaySessionParams::CustomPIEWindow` — `ActivationPolicy Never`
  (SW_SHOWNOACTIVATE), `FocusWhenFirstShown(false)`, `HWND_BOTTOM` — for single-client
  sessions (several clients keep the engine's windows: `pie_window:
  "engine_default_multi_client"`); a window whose session never starts is destroyed. The
  streaming tap skips `BringToFront`; `-Unattended` refuses `-Focus`. `pie_send_mouse` in
  viewport/window space refuses a minimized PIE window (`requires_visible_window:true`)
  instead of clicking whatever editor window is under the point; keys and input actions are
  unaffected.
- **Verify live after the rebuild:** (1) `editor_set_unattended {enabled:true}`, focus another
  application, `pie_start` → `pie_window:"harness_non_activating"`; the other application
  keeps the foreground; `pie_get_state.pie_window` → `created_by_harness:true`,
  `foreground:false`. (2) Close the PIE window with its X → PIE ends (engine-owned close
  path). (3) Minimize the PIE window → `pie_send_mouse {x:10,y:10}` → `engine_busy`,
  `requires_visible_window:true`; `pie_send_keystrokes` still works.

## GAP-108 — a test that expected a schema refusal crashed instead: the test MCP client turned `MCPToolError` into `MCPError` — FIXED 2026-11-29 (tests only)
- **Symptom (verification pass 10, build 16, protocol 6):**
  `tests/integration/test_unattended.py::test_editor_set_unattended_requires_enabled` failed with
  `MCPError: editor_set_unattended: {'status': 'error', … 'error_code': 'invalid_params' …}` —
  the documented refusal (§1.9: `enabled` is required), raised instead of returned.
- **Root cause (two parts):** (1) the test called `mcp.command(...)` and read
  `resp["status"]`, but since strict parameters a direct call's schema refusal carries the
  protocol `isError` flag, which `MCPClient._acall` raises as `MCPToolError`
  (`tests/harness/mcp_client.py:122`). (2) `MCPClient._run` then re-wrapped *every* exception
  as `MCPError` (`MCPClient._run`, `mcp_client.py:160`; the new `except MCPToolError` is :166), so the `except MCPToolError` in the
  `rejected` helpers of `test_guardrails.py` and `test_navigation.py` could never fire — those
  `invalid_params` assertions were latently broken the same way (not observed live this pass;
  read from the code).
- **Fix:** `_run` lets `MCPToolError` through unchanged (only transport/protocol failures
  become `MCPError`); `call` still raises on `isError` — nothing is weakened. The duplicated
  `rejected` helpers moved to `harness.ops.rejected` (returns the envelope of either a schema
  refusal or a handler refusal), used by `test_guardrails.py`, `test_navigation.py`,
  `test_unattended.py` (now asserts exactly `invalid_params`) and the same
  `mcp.command` + `status == "error"` pattern on a schema-refused call in
  `test_pie.py` (`pie_capture_from_pose` with `location: "0,0,500"`).
- **Verify live:** `UE_MCP_ATTACH_ANY=1 bash tests/run.sh --ue-attach --ue-mode=gui
  integration/test_unattended.py integration/test_guardrails.py integration/test_navigation.py`.

## GAP-109 — `mesh_list_sockets` / `mesh_get_bounds` answered `asset_not_found` while PIE ran — FIXED 2026-11-29 (plugin rebuild + server restart)
- **Symptom (verification pass 10, build 16):** `mesh_list_sockets` and `mesh_get_bounds` on
  `/Game/Hyper/ResourcePack/Tools/Hatchet/SM_Hatchet_Iron` (package path and `.SM_Hatchet_Iron`
  object path) returned `asset_not_found` — "Could not load a UStaticMesh at: …" / "No
  UStaticMesh at …" — during PIE; with PIE stopped the same call succeeded (`Left_Hand` socket).
- **Root cause:** both resolved the mesh through `UEditorAssetLibrary::LoadAsset`
  (`MCPMeshCommands_Sockets.cpp:37`, `MCPMeshCommands_Bounds.cpp:42`, before the fix) →
  `UEditorAssetSubsystem::LoadAsset`, which returns null whenever PIE runs
  (EditorAssetSubsystem.cpp:435 → `EditorScriptingHelpers::CheckIfInEditorAndPIE`,
  EditorScriptingHelpers.cpp:155: `GEditor->PlayWorld || GIsPlayInEditorWorld`). Neither is in
  `IsBlockedDuringPie`, so the refusal surfaced as "not found". The asset was fine.
- **Fix:** `FMCPCommonUtils::LoadAssetForRead` (`MCPCommonUtils.h:200`, `MCPCommonUtils.cpp:314`)
  — outside PIE exactly `UEditorAssetLibrary::LoadAsset`; during PIE the same path normalisation
  (`EditorScriptingHelpers::ConvertAnyPathToObjectPath`, no PIE check) then `StaticFindObject`,
  else `StaticLoadObject`. Used by `mesh_get_bounds` (`MCPMeshCommands_Bounds.cpp:45`) and the
  socket resolver (`MCPMeshCommands_Sockets.cpp:40`; the socket mutators share it but stay
  PIE-gated). `mesh_get_collision` cannot be made to work the same way — every
  `UStaticMeshEditorSubsystem` getter it reports also calls `CheckIfInEditorAndPIE` and returns
  -1 / `CTF_UseDefault` — so it joins the PIE gate (`MCPCommonUtils.cpp:465`, mirrored in
  `src/server/src/bridge/gates.ts`) and answers `pie_active` instead of a misleading error.
- **Same family, not changed here:** ~70 other `UEditorAssetLibrary::LoadAsset` call sites;
  the mutators among them are PIE-gated, the remaining read paths still report "not found"
  during PIE — move a read onto `LoadAssetForRead` when it is hit.
- **Verify live after the rebuild + server restart:** `pie_start` → `mesh_list_sockets
  {static_mesh_path:"/Game/Hyper/ResourcePack/Tools/Hatchet/SM_Hatchet_Iron"}` lists
  `Left_Hand`; `mesh_get_bounds` on the same path (and the `.SM_Hatchet_Iron` form) returns
  bounds; `mesh_get_collision` → `pie_active`; `pie_stop` → all three answer as before.

## GAP-110 — `bp_set_component_property dry_run` reported the PARENT's template as `template_path` when an override would be created — FIXED 2026-11-29 (plugin rebuild)
- **Symptom (verification pass 10, build 16):** dry run on `BaseMesh` of
  `/Game/MedievalCS/TreeCutting/BP_MCS_ChoppableTree_MaterialBased` (`origin:
  "inherited_blueprint"`, `would_create_override: true`, `write_target: "override_template"`)
  answered `template_path: "…BP_MaterialBased_ChoppableTree_Base_C:BaseMesh_GEN_VARIABLE"` — the
  parent's template, reading as if the parent would be written.
- **Cause:** the dry run reported `FWritePreview::EffectiveTemplatePath` (the template read
  from today, `MCPBlueprintComponentPreview.cpp:168`), while the real call reports the template
  it wrote — `AcquireEditableTemplate` creates the override in the child via
  `UInheritableComponentHandler::CreateOverridenComponentTemplate`
  (`MCPBlueprintComponentTemplates.cpp:245`). The real call was always correct (child override;
  parent untouched); only the preview's field was misleading.
- **Fix (dry-run reply only; the real call is unchanged):** new `FWritePreview::WriteTemplatePath`
  (`MCPBlueprintComponentTemplates.h:106`, computed at `MCPBlueprintComponentPreview.cpp:171-189`)
  — the effective template for own / native / existing-override writes; for a would-be override
  `<child generated class>:<archetype name>` (`ICH-` prefixed for an inherited DefaultSceneRoot),
  as InheritableComponentHandler.cpp names it. The dry run's `template_path` is now that path
  (matching the real call's field) and `source_template_path` carries the read source
  (`MCPBlueprintCommands.cpp:1609-1610`). USAGE §2 table updated.
- **Verify live after the rebuild:** the same dry run → `template_path`
  `…/BP_MCS_ChoppableTree_MaterialBased.BP_MCS_ChoppableTree_MaterialBased_C:BaseMesh_GEN_VARIABLE`,
  `source_template_path` the parent's; a real write on a scratch child reports the same
  `template_path` with `created_override: true`.

## GAP-111 — `reflection_class_properties` answered `class_not_loaded` for a loaded Blueprint class; `bp_get_variable_details` could not point at a parent Blueprint's variable — FIXED 2026-11-29 (plugin rebuild + server restart)
- **Symptom (verification pass 11, protocol 6):** `reflection_class_properties` with `class_name`
  `BP_MCS_ChoppableTree_MaterialBased_C` or
  `/Game/MedievalCS/TreeCutting/BP_MCS_ChoppableTree_MaterialBased.BP_MCS_ChoppableTree_MaterialBased_C`
  → `class_not_loaded` ("did not resolve via FindFirstObject<UClass>"), although
  `unreal.load_class` on the same path had just succeeded. So the parent Blueprint's variable
  `Amount Of Item Spawn Chances` could not be read with `include_inherited: true`, and
  `bp_get_variable_details` on the child answered a bare `variable_not_found` for it.
- **Root cause:** the handler (`MCPBlueprintCommands.cpp:6022-6028` before the fix) loaded only
  `/Script/` paths and otherwise called `FindFirstObject<UClass>(…, ExactClass)`. `ExactClass`
  requires the found object's class to BE `UClass` (UObjectGlobals.h:498); a Blueprint class is a
  `UBlueprintGeneratedClass`, so neither the short nor the path form could ever match.
  `class_inspect` / `class_query parent` had the same local resolver
  (`MCPReflectionCommands.cpp` `ResolveClass`), and the shared `FMCPCommonUtils::ResolveClass`
  could not resolve the `BP_Foo_C` short form (only `BP_Foo` and paths).
  `bp_get_variable_details` reads only the Blueprint's own `NewVariables` (by design).
- **Fix:** `reflection_class_properties` and the reflection-domain resolver fall back to
  `FMCPCommonUtils::ResolveClass` when their native lookups fail
  (`MCPBlueprintCommands.cpp:6068-6075`, `MCPReflectionCommands.cpp:93-96`). The shared resolver
  gains a non-exact `FindFirstObject<UClass>(…, NativeFirst)` for loaded non-native classes and
  resolves `BP_Foo_C` through the asset `BP_Foo` when unloaded (`MCPCommonUtils.cpp:827-848`) —
  added steps only, after every existing one, so prior resolutions are unchanged.
  `include_inherited: true` already walks the BPGC super chain, so the parent Blueprint's
  variables are reported (`declared_in` = the parent's class). `bp_get_variable_details`'
  `variable_not_found` now walks the ancestors and names the parent Blueprint (or native class)
  that declares the variable and the call that reads it (`MCPBlueprintCommands.cpp:3804-3833`);
  same error code. Tool descriptions (`reflection.ts`, `bp.ts`) and USAGE §2.3 updated.
- **Test:** `tests/integration/test_blueprint.py::test_reflection_reads_blueprint_class_and_inherited_bp_variables`
  (parent BP with a variable + child BP; short and path `class_name`; own vs inherited; the
  refusal names the parent). Collected, not run (needs the rebuilt plugin).
- **Verify live after the rebuild + server restart:** `reflection_class_properties
  {class_name:"BP_MCS_ChoppableTree_MaterialBased_C", include_inherited:true, property_name:"Amount Of Item Spawn Chances"}`
  returns the property with `declared_in` the vendor parent; the full class path form likewise;
  `bp_get_variable_details` on the child for that name → `variable_not_found` whose hint names
  the parent Blueprint.

## GAP-112 — `actor_set_transform` moved a placed actor but left the map package clean — FIXED 2026-11-29 (plugin rebuild)
- **Symptom (verification pass 11):** `actor_set_transform` on `WorldBank` in TestHub moved it,
  but `asset_save {all_dirty:true, dry_run:true}` reported `dirty_count 0`; only `level_save`
  persisted it. `actor_set_property` on the same map did dirty it.
- **Root cause:** the commit was a bare `TargetActor->SetActorTransform(NewTransform)`
  (`MCPEditorCommands.cpp:441` before the fix) — no `Modify()`, no `PostEditMove`, no
  `MarkPackageDirty`. `actor_set_property` brackets its write with `Modify` + `MarkPackageDirty`
  (`MCPEditorCommands.cpp:693`/`729`), which is why it differed.
- **Fix:** in an editor (non-game) world the commit now does what a viewport move does:
  `Modify()` before, `PostEditMove(true)` + `MarkPackageDirty()` after
  (`MCPEditorCommands.cpp:440-459`). `PostEditMove(true)` reruns a Blueprint actor's construction
  script, as a finished drag does. PIE/game-world actors are moved as before (no dirtying, no
  construction rerun). Dry run unchanged. USAGE §1.3 "Not a package save" row notes it.
- **Test:** `tests/integration/test_level_lifecycle.py::test_actor_set_transform_dirties_the_map_package`
  (launch mode only: saved scratch map → clean → dry run stays clean → commit dirties it, observed
  through `asset_save` dry-run). Collected, not run.
- **Verify live after the rebuild:** on a freshly saved map, `actor_set_transform` on a placed
  actor → `asset_save {all_dirty:true, dry_run:true}` lists the map package.

## GAP-113 — `mesh_set_collision` could not change only the collision trace flag, and refused `dry_run` — FIXED 2026-11-29 (plugin rebuild + server restart)
- **Symptom (verification pass 12):** `SM_Weapons_Axes1` has one authored box and
  `CTF_UseComplexAsSimple`; the fix needed `CTF_UseDefault` while KEEPING the box. The tool could
  not express that, so the verifier fell back to editor Python
  (`body_setup.set_editor_property('collision_trace_flag', …)` + save). `dry_run: true` was
  refused with `dry_run_unsupported` although the tool is a mutator.
- **Root cause:** `shape` was required (`MCPMeshCommands_Collision.cpp:134-140` before the fix;
  `shape: z.string()` with no default in `domains/mesh.ts`), every accepted shape changed the
  geometry, and the simple shapes ran `RemoveCollisions` first under the default
  `replace_existing: true` (`:219-224`) — a flag change always rewrote the hull. The flag write
  itself was bare (`:273-288`: `Modify` + field + `BodySetup->PostEditChange()`), never
  invalidating the cooked physics data, whose cache key includes the flag. The tool sat in both
  dry-run blocklists (`MCPCommonUtils.cpp:266`, `gates.ts:149`).
- **Fix:** `shape` is optional (`""` / omitted = keep the geometry); at least one of `shape` /
  `collision_trace_flag` is required, else `invalid_argument`
  (`MCPMeshCommands_Collision.cpp:288`). Each geometry call sits behind its own shape branch, so a
  flag-only call touches no simple collision (`:447-479`, result `geometry: "kept"`). The flag
  write is `ApplyMeshCollisionTraceFlag` (`:213-253`), following the engine's own collision edits:
  close the mesh editor if open, `Modify`, set the flag, `InvalidatePhysicsData` +
  `CreatePhysicsMeshes`, `CreateNavCollision(true)`, `RecreatePhysicsState` on components using
  the mesh, `PostEditChange`, `MarkPackageDirty`, redraw, reopen — the shape path uses it too. The
  package is dirtied even with `save: false`. **dry_run** (`:397-445`) runs after every validation
  (engine content, flag, shape, mesh, PIE, mesh description, hull params) and before any mutation;
  returns `diff {before, after, changes[{path,before,after}], geometry, would_save}` over the flag
  and box/sphere/capsule/convex counts (auto-convex: `after.convex_count: null` +
  `convex_count_max`). Removed from both dry-run blocklists; the PIE block and the `/Engine/`
  refusal are unchanged. The applied result adds per-type counts, `geometry` and `before`.
  Plugin protocol 7 (not gated: an older binary refuses a missing shape / dry_run itself).
- **Tests:** `tests/integration/test_mesh.py::test_set_static_mesh_collision_trace_flag_only_keeps_geometry`
  (box + complex_as_simple → dry run previews only the flag and changes nothing → commit flips
  the flag, keeps the box; all observed through `mesh_get_collision`) and
  `::test_set_static_mesh_collision_dry_run_previews_a_shape_change` (+ the no-op refusal).
  `src/server/test/collision-wheel.test.ts` (schema, wire, blocklists, C++ ordering contract).
  Python collected, not run.
- **Verify live after the rebuild + server restart:** `mesh_set_collision {asset_path:
  "/Game/MedievalCS/Weapons/Axe/SM_Weapons_Axes1", collision_trace_flag:"default", dry_run:true}`
  → `changes` holds only `collision_trace_flag`; on a scratch duplicate, the commit →
  `mesh_get_collision` shows `default` and the same `box_count`.

## GAP-114 — `pie_send_mouse` had no mouse-wheel event — FIXED 2026-11-29 (plugin rebuild + server restart)
- **Symptom (verification pass 12):** a UMG ScrollBox (the inventory list) could not be scrolled
  by synthetic input; the verifier called `ScrollBox.scroll_to_end` from Python instead.
- **Root cause:** the handler accepted only `move` / `pressed` / `released` / `click`
  (`MCPPieInput.cpp:477-486` before the fix) and built only move / button events; nothing ever
  called `FSlateApplication::ProcessMouseWheelOrGestureEvent`. The schema enum matched.
- **Fix:** `event_type: "wheel"` + `wheel_delta` (notches — the OS unit, Windows WM_MOUSEWHEEL/120;
  +1 away from the user = ScrollBox toward its start, -1 toward its end; fractions allowed).
  Missing / zero / non-finite `wheel_delta` on a wheel, or `wheel_delta` on another event type,
  is `invalid_argument` (`MCPPieInput_Mouse.cpp:64-77`) — Slate drops a zero-delta wheel unrouted,
  so 0 would have "succeeded" doing nothing. The wheel hovers the point (move), then sends an
  `FPointerEvent` built as `FSlateApplication::OnMouseWheel` builds one, through
  `ProcessMouseWheelOrGestureEvent` (`:265-282`): preprocessors, the mouse captor (the game
  viewport in game-only mode → PlayerController `MouseWheelAxis` / `MouseScrollUp|Down`), else
  the hit-tested path, bubbling. Same coordinate spaces and minimized-window refusal (`:123`);
  result carries `widget_under_point`, `over_pie_viewport`, `handled`, `wheel_delta`, `button:
  null` (`:309-316`). To stay under the 600-line rule (the file was already 721 lines),
  `pie_send_mouse` moved to `MCPPieInput_Mouse.cpp`, the shared helpers to
  `MCPPieInput_Internal.h` (`MCPPieInput::Internal`); `MCPPieInput.cpp` keeps
  `pie_send_keystrokes`. Plugin protocol 7 (not gated: an older binary refuses the event type).
- **Tests:** `tests/integration/test_pie.py::test_pie_send_mouse_wheel_argument_checks`
  (headless-safe) and `::test_pie_send_mouse_wheel_scrolls_a_umg_scroll_box` (gui_only: a
  ScrollBox-root WBP filled with spacers on the PIE viewport; wheel -3 then +3, observed through
  the ScrollBox's own `get_scroll_offset`). `src/server/test/collision-wheel.test.ts`;
  `unattended.test.ts` now reads the split file. Python collected, not run.
- **Verify live after the rebuild + server restart:** open the inventory in PIE, `pie_send_mouse
  {x,y over the item list, event_type:"wheel", wheel_delta:-3}` → `handled: true`, and the list's
  scroll offset (Python `get_scroll_offset()` or a screenshot) moved.

## GAP-115 — scripts could not locate on-screen UMG widgets: Python geometry reads were all zero — FIXED 2026-11-30 (plugin rebuild + server restart)
- **Symptom (verification passes 5, 10 and 13 of a consumer project):** `widget.get_cached_geometry()`
  (also `get_paint_space_geometry` / `get_tick_space_geometry`) read through
  `unreal.SlateLibrary.local_to_absolute` / `get_absolute_size` from `editor_python_run` gave
  `(0, 0, 0, 0)` for every widget, every session — including the inventory ScrollBox that
  `pie_send_mouse` wheel events scrolled in the same session (pass 13) and text whose
  `get_desired_size()` was non-zero (pass 5). Rect-based clicking was impossible; clicks were
  placed from screenshot coordinates.
- **Root cause (harness gap):** the harness offered no way to read a widget's on-screen rect, so
  scripts had to carry an `FGeometry` across the Python boundary. `FGeometry`
  (`SlateCore/Public/Layout/Geometry.h`) is a USTRUCT with **no** UPROPERTY members, so Python can
  hold it only opaquely and read it back through `SlateLibrary` round-trips. On that route the
  rect came back zero although the engine side holds a real one: `UWidget::GetCachedGeometry` →
  `SWidget::GetTickSpaceGeometry` = `PersistentState.DesktopGeometry`, written in every
  `SWidget::Paint` (`SWidget.cpp:1480`) — the same paint that ticks a ScrollBox and fills the hit
  grid `pie_send_mouse` routed through — and C++ reads of the same accessor on on-screen widgets
  are non-zero (the consumer's `WorldMapBlockedCause` scenario clicks a `UButton` at its cached
  geometry). Read in the 5.7 source, the Python call/marshal path (`PyWrapperObject.cpp`
  `CallFunction_Impl`, `PyGenUtil::PackReturnValues`, `FPyWrapperStruct::Init` →
  `CopyScriptStruct` → `FGeometry::operator=` memcpy) shows no line that zeroes it, so the exact
  mechanism inside the engine's Python layer is **not pinned** by code reading; the live
  re-check below records the old route next to the new one.
- **Fix:** read the geometry in C++ and hand Python plain values only.
  `UMCPPythonLibrary::GetWidgetGeometry(UWidget*)` → `FMCPWidgetGeometry` (all reflected PODs):
  `has_slate_widget`, `laid_out`, `local_size`, `desired_size`, `screen_position` /
  `screen_size` (desktop px — `pie_send_mouse` `screen`), `has_pie_viewport`,
  `viewport_position` / `viewport_size` / `viewport_center` (PIE game-viewport px — the
  `pie_send_mouse` default space; the exact inverse of its viewport→desktop mapping),
  `center_in_viewport`, and `note` saying why a field is empty (no widget / never constructed
  for display / measured but not painted / no PIE viewport). `editor_python_run` pre-defines
  `mcp_widget_rect(widget)` → a dict of the same. Plugin protocol 8 (not gated: Python-only; an
  older binary raises `NameError` itself).
- **Tests:** `src/server/test/widget-geometry.test.ts` (C++ source contract; the helper reads only
  fields the struct reflects; the wrapper's helper executed against a fake `unreal`);
  `tests/integration/test_guardrails.py::test_python_run_widget_rect_reports_why_a_rect_is_empty`
  (headless-safe) and `tests/integration/test_pie.py::test_python_widget_rect_locates_an_on_screen_umg_widget`
  (gui_only: full-screen ScrollBox + spacers; rect covers the viewport, spacers one height apart,
  and a wheel at the reported centre scrolls it). Python collected, not run.
- **Verify live after the rebuild + server restart:** see the consumer checkpoint
  (`harness-fixes-10.md`) — `mcp_widget_rect` on the open inventory's ScrollBox is non-zero and
  a `pie_send_mouse` click/wheel at `viewport_center` lands on it; the old route is printed
  beside it to settle whether the zero was the Python marshal or the widgets themselves.

## GAP-116 — a commandlet (e.g. `-run=cook`) started the bridge listener and could take the live editor's port — FIXED 2026-11-30 (plugin rebuild)
- **Symptom (found by reading, not observed):** `UMCPBridge` is a `UEditorSubsystem`, and editor
  subsystems are also created in commandlets. `Initialize` called `StartServer()` unconditionally, and
  the listener is created with `SetReuseAddr(true)` (`MCPBridge.cpp` `StartServer`). On Windows,
  `SO_REUSEADDR` lets a second process bind 55557 while the live editor still holds it. A cook
  (`UnrealEditor-Cmd <uproject> -run=cook ...`) running beside an editor could therefore take MCP
  connections meant for the editor.
- **Fix:** `StartServer` returns early when `IsRunningCommandlet()`, and logs
  `MCPBridge: running as a commandlet - server not started`. Headless `UnrealEditor-Cmd` without
  `-run=` is not a commandlet and still serves (`launch-editor -Headless`, `tests/README.md` `headless` mode).
  Game and dedicated-server runs never load the plugin: it is an `Editor` module, and those load only
  when `GIsEditor` is true (engine `ModuleDescriptor.cpp`).
- **Workaround on an older binary:** pass `-DisablePlugins=UnrealMCP` to the cook (as the `build` skill
  already says).

## GAP-117 — a long tool call cost its own session the PIE lease (`editor_down`) — FIXED 2026-11-30 (server restart)
- **Symptom (consumer verification pass):** `pie_start` → `editor_python_run timeout_ms:480000` that ran
  ~270 s and returned success → `pie_stop` refused with `pie_lease_lost` "Your PIE lease was released
  because the editor became unreachable … NOT forwarding pie_stop", with no other client acting and PIE
  still up. An identical second `pie_stop` stopped PIE.
- **Root cause (pre-fix line numbers):** the bridge serves one connection at a time on one thread
  (`MCPServerRunnable.cpp:133-135` accepts, then serves the command synchronously), and that thread waits
  for the game thread for up to the command's wait budget (`MCPBridge.cpp:1515`) — 477.5 s here. Every other
  connection sits in the listen backlog meanwhile. The lease keep-alive (`pie/reconciler.ts`, every
  `pieLivenessPollMs` = 5 s while the lease is held) sent `mcp_status` (`reconciler.ts:27`), got no reply
  before its 30 s receive timer (`connection.ts:77`) or was refused once the backlog filled, and mapped the
  error to `unreachable` (`reconciler.ts:28`). `game_thread_command.abandoned` — the existing "busy" signal —
  is only set once the budget has run out, so it never applied. `noteLiveness` started the down clock
  (`lease.ts:550`) and after `pieEditorDownGraceMs` (30 s) evicted the holder as `editor_down`
  (`lease.ts:552`). The session-silence rules were not involved: the in-flight call kept the session active
  (GAP-090). Then `pie_stop` → `release`: `editor_down` is not a silence lapse (`lease.ts:461`), so
  `evicted` → `pie_lease_lost` (`domains/pie.ts:489`), and the record was consumed (`lease.ts:457`). The
  retry was a non-holder on a free lease (`lease.ts:479`), which forwards the stop (`domains/pie.ts:547`).
  Side effect of the same probe: its receive timeout reset the connection's boot-gate cache
  (`connection.ts:295`) for every session.
- **Fix:** `UnrealConnection.occupancy()` counts commands this server has on the bridge (`inFlight` from
  connection open to settle, status probes excluded; `settled` running count). `probeLiveness`
  (`pie/reconciler.ts`) returns `busy` without sending anything while `inFlight > 0`, and `busy` instead of
  `unreachable` when its probe failed and a command held the bridge during it (`inFlight > 0` after, or
  `settled` changed). `busy` resets and never advances the `editor_down` clock. Applies to a long call from
  any session — the bridge is equally occupied.
- **Safety kept:** only commands whose connection OPENED count, so traffic to a dead editor (refused) never
  masks it; an editor that dies mid-call drops the call's socket, the call settles, and the next probes
  run the normal 30 s grace. Silence eviction (`expired` / `session_idle` / `session_gone`) does not look
  at bridge occupancy. A hung editor still ends each call at its own receive timeout.
- **Tests:** `src/server/test/pie_lease_long_call.test.ts` — 270 s call then first `pie_stop` forwarded; a
  probe racing the call is busy; the pre-fix chain reproduced with an occupancy-blind probe (`editor_down`
  → `pie_lease_lost` → retry forwarded); editor gone → `editor_down`; editor dies mid-call → `editor_down`
  after the grace; killed holder → `session_gone` while another session's call holds the bridge; silent
  holder → `expired`; `occupancy()` on a real connection against a mock bridge.
- **Verify live:** `pie_start`; `editor_python_run {timeout_ms: 300000, source: "import time; time.sleep(120)"}`;
  then `pie_get_state` → `pie_lease.you_hold: true`; `pie_stop` succeeds the first time. The server log
  has no `PIE lease released … editor_down` line in between.

## GAP-118 — `actor_spawn` without `scale` overrode the class's own root scale — FIXED 2026-11-30 (plugin rebuild)
- **Symptom (consumer verification pass):** `actor_spawn {class_path: <native class whose constructor sets
  its root mesh to (1,1,0.5)>}` with no `scale` → the spawned actor's root scale was (1,1,1) (a 100 cm tall
  mesh instead of 50 cm). The driver corrected three spawns by hand with `actor_set_transform`.
- **Root cause (plugin, pre-fix lines):** `MCPSceneCommands.cpp:455` parsed an omitted `scale` as
  `(1,1,1)`, and after `World->SpawnActor` (`:524`) the handler called `Spawned->SetActorScale3D(Scale)`
  unconditionally (`:533`). SpawnActor itself composes the CDO root component's relative transform with the
  spawn transform (`AActor::PostSpawnInitialize`: root relative × spawn transform), so at identity it had
  already kept the class's (1,1,0.5) — the extra write clobbered it. Same shape for rotation:
  `SetActorRotation(FQuat(Rotation))` (`:539`, the GAP-005 re-apply) wrote zero over a class's own root
  rotation when `rotation` was omitted. The server was correct: `domains/actor.ts` omits unset optionals.
  Legacy `spawn_actor` (`MCPEditorCommands.cpp:274`) had the same unconditional scale write (no observable
  effect on its fixed native classes, fixed for consistency).
- **Fix:** `HandleActorSpawn` re-applies scale / rotation only when the payload carried them
  (`Params->HasField`); `dry_run` reports an omitted part from the CDO's native root with
  `scale_source` / `rotation_source: "class_default"`. Legacy `spawn_actor` writes scale only when passed.
- **Siblings checked, no defect:** `spawn_blueprint_actor` (`MCPBlueprintCommands.cpp` HandleSpawnBlueprintActor
  — SpawnActor with an identity-scale transform, never writes scale), `actor_spawn_physics` (scale is the
  fresh throwaway component's, rotation zero on a fresh BP), `actor_set_transform` and
  `bp_set_component_transform` (overlay only passed fields). No batch-spawn tool exists.
- **Tests:** `src/server/test/spawn_transform.test.ts` (12) — wire payloads carry no rotation/scale when
  omitted, explicit values verbatim, `actor_set_transform` partials; plugin source pins the guarded writes,
  the dry-run `*_source` fields, legacy `spawn_actor`, `spawn_blueprint_actor`, `actor_set_transform`.
- **Verify live (after the consuming project's next full build syncs the plugin):** pick a native class whose
  constructor sets a non-unit root scale; `actor_spawn {class_path, dry_run: true}` → `scale` equals the CDO
  root scale and `scale_source: "class_default"`; spawn it without `scale` → `actor_inspect` root relative
  scale equals the CDO's; spawn with `scale: {x:2,y:2,z:2}` → (2,2,2); spawn with `rotation: {pitch:-50,yaw:30,roll:0}`
  → rotation round-trips (GAP-005 still holds). Delete the test actors; do not save the level.

## GAP-119 — `pie_start` could only play the editor's saved net mode (no listen / dedicated-server session from the harness) — FIXED 2026-12-02 (plugin rebuild + server restart)
- **Symptom:** a game-agnostic multiplayer check (a listen server, or clients of a dedicated server) needed a
  human to change Editor Preferences → Play → Multiplayer Options first; `pie_start` always played whatever
  those per-user settings said (shipped default: standalone, 1 client).
- **Root cause:** `HandleStartPIE` (`MCPAutomationCommands.cpp`) built `FRequestPlaySessionParams` with
  `EditorPlaySettings` null, so `UEditorEngine::RequestPlaySession` (`PlayLevel.cpp:977-992`, UE 5.7) copied
  the `ULevelEditorPlaySettings` CDO. There was no parameter to vary it.
- **Fix:** `pie_start` takes `net_mode` (`standalone` | `listen` | `client` — client = every instance is a
  client of a dedicated server), `num_clients` (1-64) and `single_process`; all omitted = the old request,
  byte for byte. New `Private/Commands/MCPPieNetMode.{h,cpp}`: parse (invalid → `invalid_argument`),
  overlay on the CDO, and — only when overriding — hand a transient copy of the CDO with the three setters
  applied to `SessionParams.EditorPlaySettings` (the engine copies it again; the persistent settings are
  never written). An override that would run a separate process (`single_process:false` with more than one
  client or `client`; the engine's predicate, `PlayLevel.cpp:1161-1177`) is refused with `asset_dirty`
  (`dirty_packages[]`, `untitled_map`) while anything is unsaved: the engine would first call
  `SaveDirtyPackages` with a prompt (`:1017-1052`) — a modal hang for an unattended caller. Result:
  `net_mode`, `num_clients`, `single_process`, `net_mode_source`, `launches_separate_process`,
  `launch_separate_server_setting`, `net_mode_note`. `pie_get_state` (running): `net_mode` {…} read back
  from `GetPlayInEditorSessionInfo()`, `worlds[]` {pie_instance, world_name, net_mode, has_authority,
  has_viewport, local_players, first}, `world_targeting` when several worlds run. The unattended PIE window
  follows the session's client count (`MCPUnattended::...ForClients`). Plugin protocol 9; the server refuses
  the three parameters below it (`feature_disabled`, nothing sent) — an older binary would silently play
  the Play settings' mode.
- **Tests:** `src/server/test/pie_net_mode.test.ts` (13) — wire forwarding only when given, schema refusals,
  protocol-8 gate, C++ source contract (CDO copy never written, parse/refuse order, dirty refusal predicate,
  window client count, pie_get_state fields).
- **Verify live (after the consuming project's next full build syncs the plugin, then a server restart):**
  1. `mcp_status` → `protocol: 9`.
  2. Default: `pie_start {}` → `net_mode_source: "editor_settings"`, `net_mode`/`num_clients` = the Play
     settings (standalone/1 unless the user changed them), `pie_window` as before; `pie_get_state` →
     `worlds` has 1 entry `net_mode: "standalone"`, `first: true`, no `world_targeting`; `pie_query` works.
     `pie_stop`.
  3. `pie_start {net_mode: "listen", num_clients: 2, single_process: true}` → `net_mode: "listen"`,
     `launches_separate_process: false`; poll `pie_get_state` → `net_mode.net_mode: "listen"`,
     `worlds` 2 entries: [0] `listen_server`, `has_authority: true`, `has_viewport: true`, `first: true`;
     [1] `client`, `has_authority: false`; `world_targeting` present. `pie_stop`.
  4. `pie_start {net_mode: "client", num_clients: 1, single_process: true}` → `worlds` 2 entries: [0]
     `dedicated_server`, `has_viewport: false`, `local_players: 0`; [1] `client` with a viewport and 1 local
     player; `net_mode.server_in_separate_process: false`. `pie_stop`.
  5. With a dirty package: `pie_start {net_mode: "client", single_process: false}` → `asset_dirty`, nothing
     started, lease released. `pie_start {net_mode: "fast"}` → `invalid_params` at the server.
  6. After every step: Editor Preferences → Play → Net Mode / Number of Players / Run Under One Process are
     unchanged (the override is per session).

## GAP-120 — multi-world PIE has no world selector: most tools act on the FIRST PIE world — OPEN
- **Context:** since GAP-119 a session can run several PIE worlds (listen server + clients; dedicated server
  + clients). The tools choose a world by different rules, none selectable:
  - FIRST PIE context: `pie_query`, `editor_console_exec`, `editor_python_run` (exec world),
    `pie_inject_input_action` (errors on a server world: no local player), `ai_*`, `kinematics_*`,
    `pie_get_state` `world_name`;
  - AUTHORITY world: `actor_spawn world:"pie"`, Python `mcp_pie_world` (none when the server is out of
    process);
  - first world with a VIEWPORT: `pie_send_keystrokes` / `pie_send_mouse`, `mcp_widget_rect`;
  - `GEngine->GameViewport`: `editor_screenshot`; first local player controller: `pie_capture_from_pose`;
  - `navigation_*` prefers the authority world with nav data; `gas_effect_apply` uses `GEditor->PlayWorld`.
  Under `net_mode: "client"` + `single_process` the first PIE world is the windowless dedicated server, so
  the first-context tools read the server.
- **Workaround:** `pie_get_state` `worlds[]` + `world_targeting` say which world is first and what each
  family targets.
- **Wanted:** one shared world selector (`pie_instance` or `server`/`client:N`) honoured by every PIE-world
  tool, plus a protocol gate — not small, deliberately not bundled with GAP-119.
- **Partial (2026-12-15, GAP-140):** `pie_send_mouse` / `pie_send_keystrokes` take `pie_instance` (protocol 17).
  Every other tool above still has no selector.

## GAP-121 — `stop-editor.ps1` left a suffixed crash reporter (`CrashReportClientEditor-Win64-Development.exe`) running — FIXED 2026-12-02 (scripts; immediate)
- **Symptom (consumer verification pass 24):** after an editor crash, `stop-editor.ps1` (via the project's
  `stop.sh`) stopped the editor but left `CrashReportClientEditor-Win64-Development.exe` running.
- **Root cause:** the script matched an exact image-name list (`Get-Process -Name`, pre-fix
  `stop-editor.ps1:21-25,34`): `CrashReportClient`, `CrashReportClientEditor`, … . UE names a program built
  in a non-default configuration — and on this engine build the crash reporter even in Development —
  `<Base>-<Platform>-<Configuration>`, which no exact name matches. The same blind spot covered every
  entry (`UnrealEditor-Win64-DebugGame`, `ShaderCompileWorker-Win64-Debug`, …).
- **Fix:** the rules moved to `scripts/_ue-processes.ps1` (functions only, dot-sourced): an image matches a
  base when it IS the base or starts with `<base>-` (case-insensitive, `.exe` optional).
  `stop-editor.ps1` takes one process snapshot and stops every UE-unique match; the shared names
  (`EpicWebHelper`, `crashpad_handler`) still need the executable under `UNREAL_ENGINE_ROOT`, now checked
  on a whole path segment (`D:\UE_5.7_old\…` no longer passes for root `D:\UE_5.7`).
- **Scope unchanged:** the script was and stays machine-wide (every UE editor on the box, any project) —
  there was no per-project scoping to keep. A look-alike name that only shares a prefix without the
  dash (`UnrealEditorFoo`, `CrashReportClientX`) does not match.
- **Siblings checked, no defect:** no other script or server code lists processes by image name —
  `launch-editor.ps1` starts `UnrealEditor[-Cmd].exe` by path, `find-engine.ps1` tests the file,
  `build-editor.ps1` already matches `UnrealEditor-<Module>(-Win64-<Config>)?.dll` by regex, the
  test harnesses (`src/server/test/harness/editor.ts`, `tests/harness/editor.py`) tree-kill their own
  editor's pid and reclaim the bridge port by its owning pid.
- **Tests:** `src/server/test/ue_processes.test.ts` (5) — dot-sources the helper in PowerShell and checks
  the suffixed / bare / case variants match, unrelated and look-alike names do not, shared names need the
  engine root; pins that `stop-editor.ps1` uses the helper and has no `Get-Process -Name` left.
- **Verify live:** with an editor (and its `CrashReportClientEditor-*` monitor) running, `scripts/stop-editor.ps1`
  lists both as stopped; afterwards `Get-Process | ? ProcessName -like 'CrashReportClient*'` is empty.

## GAP-122 — an agent kept an old `pie_start` schema (no `net_mode`) after a server restart — KNOWN LIMITATION (client side; documented 2026-12-02)
- **Symptom (consumer, 2026-12-02):** an agent session whose MCP client connected before the server was
  restarted onto GAP-119 saw `pie_start` without `net_mode` / `num_clients` / `single_process`, while the
  served `tools/list` and `catalog_describe` carried all three (verified live in pass 24 driver A). The
  agent's `pie_start {net_mode: "client"}` then worked — the server accepts what it declares.
- **What the server already does (GAP-077):** `McpServer` declares `capabilities.tools.listChanged: true`
  at initialize, and a session that calls a tool before listing tools is sent one
  `notifications/tools/list_changed` (`src/server/src/server.ts`). The tool set never changes inside one
  server process (the registry is immutable after boot; plugin-protocol gating such as GAP-119's happens
  at call time, not in the list), so there is no later moment to notify.
- **Why it can still happen:** a restart ends every session — the new process cannot reach a client until
  it comes back, and then only through that one nudge. Whether a client re-fetches is the client's
  behaviour, and even a re-fetch cannot replace a schema the agent already read into its conversation
  (e.g. a deferred tool's schema loaded earlier by a tool-search step). Nothing server-side can rewrite that.
- **Workaround (USAGE §2.23 "What the server cannot fix"):** `catalog_describe` is authoritative — call the
  tool directly with the documented parameter or via `catalog_call`; or re-load the schema through the
  client (tool search again, `/mcp` reconnect); or raw JSON-RPC against `:8765/mcp`.
- **Tests:** `src/server/test/advertised-schema.test.ts` now also pins `capabilities.tools.listChanged`
  in every surface mode (the nudge itself was already covered).

## GAP-123 — no measured GPU cost: no per-frame GPU / pass timings, no A/B with a noise estimate — ADDED 2026-12-02 (plugin rebuild + server restart)
- **Symptom:** "does this material cost more to render than a plain one?" had no harness answer.
  `editor_perf_snapshot` returned one running average (`GAverageMS`) and an RHI name — no GPU time, no
  pass breakdown, no distribution, nothing to tell a real difference from frame-to-frame noise.
- **Added:** `editor_gpu_sample` (plugin + server) and `editor_gpu_compare` (server), `editor_perf_snapshot`
  `last_frame`. Plugin (`Private/Commands/MCPGpuProfile.{h,cpp}`, `MCPGpuProfile_Sampler.cpp`,
  `MCPGpuProfile_Internal.h`, dispatched through the diagnostics handler): one wire command
  `editor_gpu_sample` with `action` start | read | cancel; the sampler runs once per engine frame from the core
  ticker, skips the warm-up, records frame / game / render / RHI ms (`FApp` current−last time,
  `GGameThreadTime` / `GRenderThreadTime` / `GRHIThreadTime` — `RenderTimer.h:108-117`), GPU ms from
  `FRHIGPUFrameTimeHistory` (`GPUProfiler.h:938-977`, one value per GPU frame), `GNumDrawCallsRHI` /
  `GNumPrimitivesDrawnRHI` (`RHIStats.h:70-71`) and `GPixelRenderCounters` (`RenderCounters.h`); for the pass
  breakdown it sets `r.GPUCsvStatsEnabled` and runs an `FCsvProfiler` capture of the window
  (`GPUProfiler.cpp:111-114, 1660-1693, 2528-2564`; `CsvProfiler.h:446-456`), then restores the cvar. Server
  (`src/server/src/gpu/`, `domains/editor_gpu.ts`): polls read, parses the CSV `GPU/*` columns, computes
  mean / median / p95 / se (batch means), warnings, stores the raw sample; `editor_gpu_compare` = Welch
  interval on the delta with batch-means / between-run SE. Optional pose through `pie_capture_from_pose`
  (restore:false, render:"window", then restore:true). Plugin protocol 10 (`PLUGIN_PROTOCOL.gpuSample`); the
  server refuses `editor_gpu_sample` below it (`feature_disabled`, nothing sent).
- **Tests:** `src/server/test/gpu_profile.test.ts` (35: statistics incl. seeded false-positive rates on iid
  and AR(1) data and the drift case, CSV parser incl. gzip, warnings, comparison, the tools over a fake
  bridge, C++ source contract); `tests/integration/test_gpu_profile.py` + a port in
  `test/integration/reads.test.ts` (live).
- **Verify live (after the consuming project's next full build syncs the plugin, then a server restart):**
  1. `mcp_status` → `protocol: 10`. `editor_perf_snapshot` → `last_frame` with `gpu_ms > 0`,
     `render_resolution` non-zero, `shader_jobs_remaining` a number.
  2. Editor viewport (realtime on): `editor_gpu_sample {frames: 60, warmup_frames: 10, pass_breakdown: false}`
     → `state: "done"`, `metrics.frame_ms.n: 60`, `gpu_frames` ≈ 60, `metrics.gpu_ms.mean > 0`,
     `passes: []`, `passes_unavailable` "pass_breakdown was false".
  3. `editor_gpu_sample {frames: 120}` → `csv.status: "written"`, `csv.file` exists under
     `Saved/Profiling/MCPGpuSample/<id>/`, `passes[]` non-empty (expect `BasePass`, `ShadowDepths`,
     `Unaccounted` among them), `csv_rows_with_gpu` > 0; afterwards `editor_console_exec "r.GPUCsvStatsEnabled"`
     reports its old value (0).
  4. PIE trivial A/B ("heavy actor" = shadow-casting point lights, game-agnostic): `pie_start`;
     `editor_viewport_get_camera` on a view of open ground → pose P. Baseline: 2 samples
     `editor_gpu_sample {location, rotation, fov (from P), frames: 240, warmup_frames: 60, restore_view:
     false, label: "base"}` → ids A1, A2. Then `actor_spawn {world: "pie", class_path:
     "/Script/Engine.PointLight", location: <8 points in front of P>}` ×8. Candidate: 2 more samples, same
     pose and settings, `label: "lights"` → B1, B2. `editor_gpu_compare {baseline: [A1, A2], candidate:
     [B1, B2]}` → `metrics.gpu_ms.verdict: "increase"`, `delta` > `noise_ms`, a lighting / shadow pass
     (`Lights`, `ShadowDepths`, … — whatever this project's renderer names them) at the top of `passes[]`;
     `editor_gpu_compare {baseline: [A1], candidate: [A2]}` → `gpu_ms` `inconclusive`. Every sample:
     `pose_capture.pose_verified: true`, its PNG shows the pose; `warnings[]` read (vsync / throttle /
     compiles). Then one sample with `restore_view: true` (hands the view back), `pie_stop`. (Not
     interleaved — B follows A — so drift between the two halves is not separated from the lights' cost;
     the lights' cost is large enough for a tool check.)
  5. A second `editor_gpu_sample` while one runs (two callers) → `engine_busy` naming `active_sample_id`.

## GAP-124 — GPU profiling limits (what `editor_gpu_sample` cannot see) — KNOWN LIMITATIONS (2026-12-02)
- **No GPU, no GPU numbers:** a `-nullrhi` / headless editor pushes no GPU frame times and writes no `GPU/*`
  CSV columns → `gpu_ms: null`, `passes: []`, both with a warning. Same on an RHI without timestamp queries
  (`last_frame.gpu_timestamps_supported: false`).
- **The GPU time is the whole frame:** every viewport drawn in the frame (PIE plus realtime level viewports,
  thumbnail renders, scene captures) is in `gpu_ms` and in the pass totals. Warned when realtime level
  viewports are visible during PIE; keep the layout identical across an A/B.
- **Editor viewport:** a non-realtime level viewport only redraws when something changes (few GPU frames —
  warned). There is no fixed pose for the editor viewport (`pie_capture_from_pose` is PIE-only): measure what
  it shows, or sample in PIE.
- **Pass timings:** exclusive times of graphics queue 0 only (`GPUProfiler.cpp:1670`); async-compute passes
  are not broken down and overlap graphics, so passes need not sum to `gpu_ms`. Stats only exist where the
  engine declares a GPU stat; work outside one lands in `Unaccounted`.
- **Resolution:** `GPixelRenderCounters` describes the LAST view rendered in a frame; with several viewports
  drawing it can be another viewport's.
- **One CSV capture at a time, process-wide:** a user's `csvprofile start` makes the sampler skip the
  breakdown (`csv.status: "busy"`); a sample's capture would equally block a user starting one mid-sample.
  `r.GPUCsvStatsEnabled` set at a higher priority (console) cannot be switched on by the sampler
  (`csv.problem` says so); it is restored with code priority afterwards.
- **Thread times** are set once per frame in `FViewport::Draw`; a frame in which no viewport drew repeats
  the previous value.
- **Samples live in the server process** (the last 64); a server restart forgets them — re-sample.

## GAP-125 — shader-complexity / quad-overdraw captures and material instruction counts are not typed tools — OPEN (2026-12-02)
- **Why not built with GAP-123 (not cheap to do correctly without a build to test):**
  - *Material instruction counts:* `UMaterialEditingLibrary::GetStatistics` (`MaterialEditingLibrary.h:456`,
    `MaterialEditingLibrary.cpp:1546-1590`) is the facility, but it lives in the `MaterialEditor` module (the
    plugin does not depend on it — `MCPMaterialCommands.cpp` deliberately mirrors what it needs instead), and
    it calls `FMaterialResource::FinishCompilation()` — a game-thread block for as long as the material's
    shaders compile, which can exceed the bridge wait budget.
  - *View-mode captures:* `viewmode ShaderComplexity|QuadOverdraw` in PIE goes through
    `UGameViewportClient::HandleViewModeCommand` (`GameViewportClient.cpp:3838-3898`), which silently does
    nothing without a cheat manager (game-dependent); the first use compiles the debug-view shaders (the
    capture would show placeholder colours until they settle); and nothing verifies the mode took effect.
- **Workaround today:** `editor_python_run` `print(unreal.MaterialEditingLibrary.get_statistics(unreal.load_asset("/Game/…")))`
  (PIE stopped; give `timeout_ms` room for compiles) → `num_pixel_shader_instructions`,
  `num_vertex_shader_instructions`, `num_samplers`, texture samples, interpolators. View modes:
  `editor_console_exec "viewmode ShaderComplexity"` in PIE, wait for `editor_perf_snapshot`
  `last_frame.shader_jobs_remaining: 0`, then `pie_capture_from_pose`; `viewmode Lit` afterwards.
- **What it would take:** `material_get_statistics` (C++, `MaterialEditor` private dependency, refuse during
  PIE, a long wait budget like `material_read`, report `shader_map_complete` before/after); and a
  `pie_capture_from_pose view_mode` parameter that sets `EngineShowFlags` on the game viewport client directly
  (`ApplyViewMode`, `ShowFlags.cpp:292-406`, bypassing the cheat-manager gate), waits for
  `GShaderCompilingManager` to drain, reports the mode read back from the client, and restores it — plus a
  protocol bump and a GUI test.

## GAP-126 — `editor_gpu_sample` / `editor_gpu_compare` GPU passes showed impossible values (SlateUI 111 ms, Unaccounted −328 ms deltas) — FIXED 2026-12-02 (server restart)
- **Symptom (first live use, build 34):** an A/B of 3+3 runs reported `SlateUI` baseline 111.092 ms against a
  ~17 ms frame, `Unaccounted` deltas of −50 … −328 ms, `VirtualTextureUpdate` / `MotionBlur` ±190 / ±128 ms and a
  spurious `BasePass` "decrease". Whole-frame `gpu_ms` was steady.
- **Root cause (server, not the plugin):** `parseCsvProfile` in `src/server/src/gpu/csv.ts` (as committed in
  `42e2d0d`, `:59` header, `:76` the slice) took the column list from the FIRST header row and read each row's values from its END
  (`fields.slice(fields.length - columns.length)`). The engine's CSV writer APPENDS a column when a series first
  reports mid-capture (`FCsvStreamWriter::FinalizeNextRow` / `Finalize`, `CsvProfiler.cpp:2875-2885, 2955-2970` —
  the trailing header is the complete list, the first one its prefix), so later rows are wider: every widened
  row was read shifted by 1-3 columns, landing integer counters in GPU columns (≈2200 "ms" in `GPU/SlateUI` on
  ~45 of 300 rows of one run). The compare then averaged per-run means correctly — of corrupted runs. Reproduced
  from the 30 recorded captures under the project's `Saved/Profiling/MCPGpuSample/`: e.g. a capture with rows of
  47-50 fields against a 47-field first header; the old alignment reproduces the recorded SlateUI mean 331.817 ms
  exactly. The plugin's capture is correct.
- **Fix:** the parser uses the last EVENTS header and aligns rows from the start (field 1 = column 0), padding a
  short row with 0 (that series had not reported yet). Verified on all 30 recorded captures: CSV `FrameTime` mean
  = the sampler's `frame_ms` mean (±0.03 ms), largest pass ≈3.4 ms, passes sum to `gpu_ms` − 0.2…0.6 ms.
- **Tests:** `src/server/test/gpu_fixtures.test.ts` on six anonymised recorded captures
  (`src/server/test/fixtures/gpu/`, + `recorded.json` = what the tools returned before the fix): the old alignment
  reproduces 331.817; the fixed parse matches `frame_ms`, passes sum under `gpu_ms`, no pass mean > a frame, the
  four bad passes' deltas < 1 ms; whole-frame `gpu_ms` / `frame_ms` compare rows are identical with either parse
  (that path never reads the CSV). Synthetic case in `test/gpu_profile.test.ts`.
- **Re-check live:** see GAP-123 step 4 and the checkpoint; earlier stored samples must be re-taken (the server
  parses at sample time).

## GAP-127 — `editor_gpu_compare` returned `metrics` as a list, `editor_gpu_sample` as an object — FIXED 2026-12-02 (server restart)
- `editor_gpu_compare.metrics` is now an object keyed by metric name (`metrics.gpu_ms`), like the sample's. Each
  row keeps its `metric` field. `passes` stays a list in both tools — its order is the information. Test:
  `gpu_fixtures.test.ts`. Description + USAGE §2.17 updated.

## GAP-128 — `video_analyze` failed outright on one provider HTTP 503 — FIXED 2026-12-02 (server restart)
- **Symptom:** two `video_analyze` calls failed with the provider's 503 (transient overload) — no retry existed
  (`src/server/src/video/analyzer.ts`: upload, status poll and `generateContent` were single calls).
- **Fix:** `src/server/src/video/retry.ts` `withProviderRetry`: 408 / 429 / 5xx (the `@google/genai` `ApiError`
  numeric `status`) retried, 4 attempts total, full-jitter backoff with a 2 s ceiling doubling to 20 s; other
  errors are not retried. Giving up throws `ProviderError` {status (the LAST one), attempts, call}; `video_analyze`
  / `pie_analyze` answer `engine_busy` (transient status, with a hint) or `internal`, with
  `result.provider_status`, `attempts`, `provider_call`. The transient upload is still deleted.
- **Tests:** `src/server/test/video_retry.test.ts` (mocked client: 503→success, persistent 503 with status in
  the error, 400 not retried, backoff schedule).
- **Follow-up:** transport failures (no HTTP status) were not covered — GAP-129.

## GAP-129 — `video_analyze` failed outright on a transport error ("socket closed", no HTTP status) — FIXED 2026-12-02 (server restart)
- **Symptom (live, after GAP-128):** two `video_analyze` calls failed on "socket connection was closed"-style
  errors with no HTTP status, on the first attempt.
- **Root cause:** GAP-128's `withProviderRetry` retried only `isRetryableStatus(providerStatus(err))`; a fetch-level
  failure has no `status`, so `isRetryableStatus(null)` was false → thrown at once. `@google/genai` 2.10 passes fetch
  errors through unwrapped (`unaryApiCall` rethrows any `Error`; the client is built without `httpOptions.retryOptions`,
  so its own `p-retry` path is off). Shapes probed on Bun 1.3.14: closed socket → `Error` `code: "ECONNRESET"`
  "The socket connection was closed unexpectedly…"; refused and DNS failure → `code: "ConnectionRefused"` "Unable to
  connect…"; `AbortSignal.timeout` → `DOMException` `TimeoutError` (numeric `code` 23, not a status).
- **Fix (`src/server/src/video/retry.ts`):** `transportFailure(err)` — a transport code (Node/libuv errno, undici
  `UND_ERR_*`, Bun `ConnectionClosed` / `ConnectionRefused` / `FailedToOpenSocket` …) or name (`TimeoutError`,
  `AbortError`) anywhere in the `cause` chain, else a socket-closed / hang-up / `fetch failed` / connection reset
  message (`"network"`); never when the error has a provider status. Transport failures get the same 4-attempt
  full-jitter budget. `ProviderError` gains `kind` (`status` | `transport` | `other`) and `transport`; the envelope
  adds `result.failure` (`provider_status` | `transport` | `other`) and `result.transport_error`; transport is
  `engine_busy` with its own hint.
- **Upload idempotency (decided):** the SDK's upload is a resumable start + chunk POSTs + finalize; a new call starts
  a new upload, and a transport failure can lose the response of an upload that completed — a blind retry would park
  an orphan copy of the footage in the provider's store (Files expire after ~48 h, but the module promises not to
  leave footage). So `analyzer.ts` uploads under a client-chosen `files/mcpvid-<32 hex>` name (the Files API accepts a
  caller-set id ≤ 40 chars, lowercase alphanumerics and dashes); attempt ≥ 2 first `files.get`s that name and reuses the
  file if it landed, a 409 on re-upload resolves to it, and the `finally` deletes by that name even when the upload call
  itself failed. The status poll is a GET (idempotent). A repeated `generateContent` may be billed twice; it changes
  no state — accepted.
- **Tests:** `src/server/test/video_retry.test.ts` — classification of the probed Bun shapes + undici
  `TypeError: fetch failed` with a socket cause + DNS; each retried then succeeds with the same backoff; persistent
  transport → `kind: "transport"` after 4 attempts; mixed transport→503 reports the last; non-transport not retried;
  upload: response lost → reused (one upload), failed before landing → re-uploaded under the same name, 409 →
  resolved, every attempt failing → still deleted, `engine_busy` + `failure: "transport"`.
- **Not verified live:** that the provider honours the caller-set file name (documented Files API behaviour; if it
  were refused, every `video_analyze` would fail at `file upload` with a 400 — the live check below catches it).
- **Verify live (after a server restart):** one `video_analyze` on any recording → `status: "success"` (proves the named
  upload is accepted). Transport path: not reproducible on demand; when it occurs the error has
  `result.failure: "transport"`, `transport_error`, `attempts: 4`.

## GAP-130 — `editor_gpu_compare` dropped a pass from the runs where it did not report — FIXED 2026-12-02 (server restart)
- **Symptom (found re-verifying GAP-126 against the recorded fixtures):** `GPU/VirtualTexture` is reported by 5 of the
  6 recorded runs; `candidate_r1` has no such column. `compareSamples` passed `[]` for that run and
  `estimateSide` drops empty runs, so the candidate mean was taken over 2 runs (`candidate_runs: 2`), not 3 — biased
  toward the runs where the pass did work. The extreme case: a pass present in only one side (e.g. a feature switched
  off in the candidate) read `missing_in_candidate` with no delta instead of a measured decrease to 0.
- **Fix (`src/server/src/gpu/compare.ts` `passRuns`):** a run that HAS a pass breakdown but did not report the pass
  (no column, or all-zero — `gpuPassSeries` drops both) ran it for 0 ms: it contributes a zero series as long as its
  GPU frame count. A run with no breakdown at all still contributes nothing; `missing_in_baseline` /
  `missing_in_candidate` now means "that side has no breakdown". Pass rows carry `absent_runs {baseline, candidate}`
  when any run was zero-filled.
- **Behaviour changed:** before, a pass on one side only → `verdict: "missing_in_*"`, `delta: null`; after → a number
  and `increase` / `decrease` / `inconclusive`. Per-side means of passes that some runs lacked change (fixtures:
  VirtualTexture candidate mean 0.0053 → 0.0035 ms). Whole-frame metrics are untouched.
- **Also checked, no defect:** rows narrower than the final header (padded with 0 = the series had not reported yet —
  correct; no `GPU/*` column of the fixtures is short in any row anyway), frames without any GPU value (excluded per
  run, consistently with the zero-fill length), a pass that is zero everywhere (never listed), rows wider than every
  header (skipped).
- **Tests:** `gpu_profile.test.ts` (a pass absent in one of two runs → mean over both; one side only → `increase` with
  `baseline_mean: 0`, `absent_runs`; a side with no breakdown → still `missing_in_baseline`), `gpu_fixtures.test.ts`
  (VirtualTexture over all 3 recorded candidate runs, every other pass row 3/3 runs, no other zero-fill).

## GAP-131 — `pie_start` could not choose the PIE window size (no narrow-window UI check) — FIXED 2026-12-03 (live-checked build 41; `client_size` follow-up `2c4deb1` live-checked build 42, pass 31)
- **Symptom:** a verification pass needed a narrow PIE window to check a wrapped toast (MedievalCS pass 23, the
  capture-toast narrow-window shot: "the in-editor PIE viewport size cannot be changed through the MCP surface").
  `pie_start` always opened the Play settings' new-window size; `pie_capture_from_pose width/height` sizes only the
  offscreen render, which draws no UMG. Changing Editor Preferences by hand (or by script) would have stuck for every
  later PIE.
- **Root cause:** `HandleStartPIE` (`MCPAutomationCommands.cpp`) had no size parameter; the primary PIE window takes
  `NewWindowWidth/Height` from the session's Play settings (`PlayLevel.cpp:3598-3682`
  `GetWindowSizeAndPositionForInstanceIndex`, UE 5.7; the unattended harness window read the CDO). And the engine
  itself writes the session's window size/position back into the Play settings CDO and saves it when PIE ends
  (`PlayLevel.cpp:625-660`), so any per-session size has to be undone afterwards.
- **Fix:** `pie_start` takes `window_width` + `window_height` (64-8192 px, both or neither; refused with
  `in_viewport`). New `Private/Commands/MCPPieWindowSize.{h,cpp}`: parse (invalid → `invalid_argument`, nothing
  started), set the size on the session's transient copy of the Play settings (the net-mode copy, or a fresh
  duplicate of the CDO — never the CDO), snapshot the persisted window fields (`NewWindowWidth/Height`,
  `NewWindowPosition`, `LastSize`, `MultipleInstancePositions`) and restore + `SaveConfig` them on
  `FEditorDelegates::CancelPIE` (fired after EndPlayMap's write-back, `:663`, and for a called-off start) /
  `ShutdownPIE` (`:700`), or before the next `pie_start` if neither fired. `MCPUnattended::
  CreateNonActivatingPieWindowForSession` sizes the unattended window from the session settings. Result:
  `window_size` {width,height}, `window_size_source` (`request` | `editor_settings` | `level_viewport`),
  `window_size_note`. Omitted = the old request, byte for byte. Plugin protocol 11; the server refuses the two
  parameters below it (`feature_disabled`, nothing sent, lease not taken).
- **Limits:** only the first PIE window is sized (further clients keep the Play settings' client-window size); Slate
  clamps a window larger than the work area (`SaneWindowPlacement`; assert `pie_window.client_size`); a user's own
  edit to those five fields during a sized session is overwritten by the restore. **The rendered viewport can be a
  few pixels taller than the requested size** — an engine behaviour, the same for the engine's own PIE windows (see
  the follow-up below); assert `pie_window.viewport_size` for the rendered pixels.
- **Follow-up (2026-12-03, pass 30 block 1a, build 41):** the first live run reported `client_size` 646×940 for a
  640×900 request (viewport image 640×902; the same +6/+40 without the parameter: 3440×1392 vs Play settings
  3434×1352). Facts (UE 5.7 source): `client_size` was Win32 `GetClientRect`, but UE draws its own border and title
  bar (no OS border, `PlayLevel.cpp:3316/3337`), so the OS client rect is the **whole window** = Slate client area +
  border (Window style `BorderPadding` 3 px a side, `StarshipCoreStyle.cpp:820`) + the nominal title bar
  (`SWindowDefs::DefaultTitleBarSize` 34, `SWindow.h:97`) — +6/+40. The Play settings' `NewWindowWidth/Height` and
  the request are **Slate client-area** sizes: `SNew(SWindow).ClientSize(...)` (`PlayLevel.cpp:3335`) adds border
  and 34 px title bar (`SWindow::GetWindowSizeFromClientSize`, `SWindow.cpp:193-232`), and `EndPlayMap` stores
  `GetClientSizeInScreen()` (`PlayLevel.cpp:3433`), which subtracts them again (`SWindow.cpp:869-889`). The request
  was therefore applied exactly. The 2 extra viewport rows: the title bar widget sits in an `AutoHeight` slot and is
  laid out at its **measured** height (`SWindow.cpp:553-562`, content-sized in `SWindowTitleBar.cpp:316-357`), while
  the size conversion assumed the fixed 34 (the engine's own `@todo mainframe: Should be measured from actual title
  bar content widgets. Don't use a hard-coded size!`, `SWindow.cpp:555`); 940 − 6 − 902 → a 32-px bar in this editor
  (inferred from the measurement, not computed from the style). Not removed: the engine's own PIE windows behave
  identically, the measured height depends on style and DPI, and a post-creation resize would only make the harness
  window differ from the engine's. **Fix (plugin `2c4deb1`, server `03c3bea`, no protocol bump — reporting only):**
  `pie_window.client_size` = `SWindow::GetClientSizeInScreen` (the Slate client area: the same quantity as the Play
  settings and the request); new `viewport_size` = `FViewport::GetSizeXY` (rendered pixels); new `os_client_size` =
  the Win32 client rect (the whole window). A binary without `os_client_size` still reports the OS rect under
  `client_size`.
- **Tests:** `src/server/test/pie_window_size.test.ts` (16) — wire forwarding only when given, schema refusals, lone
  side / in_viewport refusals, protocol-10 gate, lease untouched by a refusal, C++ source contract (session copy only,
  restore fields + save, delegates, restore-before-next-start, unattended window sized from the session).
- **Verify live (after the consuming project's next full build syncs the plugin, then a server restart):**
  1. `mcp_status` → `protocol: 11`. Note Editor Preferences → Play → New Window Size / Position (or
     `pie_start {}` → `window_size`), then `pie_stop`.
  2. `pie_start {window_width: 640, window_height: 900}` → `window_size_source: "request"`; poll `pie_get_state` →
     `pie_window.client_size` = {x: 640, y: 900} (both unattended and attended); `viewport_size` = {x: 640, y: 902}
     (the engine's title-bar excess — the y may differ by DPI/style, the x must be 640); `os_client_size` =
     {x: 646, y: 940}. Screenshot through `editor_screenshot` / `pie_capture_from_pose render:"window"` → an image
     of `viewport_size` (640×902) with the UMG layer. (Before plugin `2c4deb1`: `client_size` = 646×940, no
     `viewport_size` / `os_client_size`.)
  3. `pie_stop`; then `pie_start {}` → `window_size_source: "editor_settings"`, `window_size` = the value from
     step 1; `pie_get_state.pie_window.client_size` = that size again (the restore worked; for the owner's
     3434×1352 setting: `client_size` 3434×1352, `os_client_size` 3440×1392); the editor log has
     `pie_start window size: Play settings new-window size restored to …`. `pie_stop`.
  4. `pie_start {window_width: 640}` → `invalid_argument` at the server; `{window_width: 640, window_height: 900,
     in_viewport: true}` → `invalid_argument`.

## GAP-132 — UMG tooltips could not be verified in PIE (no hover raises one; no capture shows one) — FIXED 2026-12-03 (plugin `9c9b9a1`, server `97add64`; live-checked build 43, pass 32 steps 1–6; first-show pin fix `9b760e6` live-checked build 44, pass 33; assumption (a) background half not exercised)
- **Symptom:** a verification pass (MedievalCS pass 30, block 4) had to check a button's tooltip. `pie_send_mouse
  move` over the button raised no tooltip, so nothing could be screenshotted; the text was read with a project
  Python script (`get_editor_property('tool_tip_text')`), which sees only the UMG property — not what Slate shows,
  not a custom `ToolTipWidget`, not which widget's tooltip a hover there actually picks.
- **Root cause (UE 5.7 source):** `FSlateUser::UpdateTooltip` (`SlateUser.cpp:1218-1518`, every frame) hit-tests
  `GetCursorPosition()` — the **platform cursor** (`:433-446`) — and only while the app is active or that cursor is
  directly over a Slate window (`:1235-1245`); `pie_send_mouse` moves no OS cursor. A tooltip spawned without a real
  hover is closed the next frame unless it is interactive (`:1446-1468`), before its fade-in (0.15 s + 0.1 s,
  `:47-56`, `:1471-1490`). A tooltip is its own top-level window (`SWindow::MakeToolTipWindow`, `SWindow.cpp:445-464`),
  which `editor_screenshot` (PIE: `PrintWindow` of the PIE window) and `pie_capture_from_pose` never contain.
- **Fix (protocol 11 → 12):** four `pie` tools, C++ `Public/Commands/MCPPieTooltip.h` +
  `Private/Commands/MCPPieTooltip{,_Read,_Hold,_Capture}.cpp`, server `src/domains/pie_tooltip.ts`.
  `pie_tooltip_read` (read-only) — UMG (`ToolTipText`, `ToolTipWidget` + its TextBlock texts, bound delegates),
  Slate (`GetToolTip()`: present / empty / kind / text; a `ToolTipWidgetDelegate` tooltip is never built), the
  tooltip a cursor resting on the widget's centre would get (the engine's `LocateWindowUnderMouse` + leaf-to-root
  walk replayed at that point: `hover.tooltip_source` self | descendant | ancestor | other | none), visibility,
  enabled, geometry, subtree. `pie_tooltip_show` — the widget's OWN `IToolTip` wrapped in a proxy that forwards
  everything but reports `IsInteractive() = true` and pins the window via `OnSetInteractiveWindowLocation` (widget
  centre + 12×8, `SlateUser.cpp:22`), handed to `FSlateApplication::SpawnToolTip`; held until `duration_ms`
  (250-60000, default 8000), `pie_tooltip_hide`, the next show, PIE end / editor exit, or engine replacement (a
  real hover over another tooltip). `pie_tooltip_capture` — `TakeScreenshot` of the PIE `SViewport` and of the
  tooltip window (each path-validated first), composited by desktop position into a PNG (+ the tooltip alone).
  Widget lookup: exactly one of `widget_name` / `widget_path`; `ambiguous_target` with `candidates[]`, `index`.
- **Costs / limits:** while held, the tooltip window is hit-testable (Slate treats an interactive tooltip's window
  as input-taking, `SlateUser.cpp:1530-1538`) — a click on its rectangle lands on it; hence the bounded hold and
  `hide`. A real hover (editor active, cursor resting over a widget with a tooltip) replaces the held one. The
  PIE window must not be minimized. A delegate-built tooltip's text is not read by `read` (it is shown by `show`).
- **Tests:** `src/server/test/pie_tooltip.test.ts` (12) — registry / gates, exactly-one target rule (nothing sent),
  schema bounds, dry-run refusal, wire payloads, protocol-11 gate, C++ source contract (routing, SpawnToolTip +
  interactive proxy + release reasons + close-only-if-ours, no AsWidget on a delegate tooltip, path validation
  before TakeScreenshot, bounds mirrored, files ≤ 600 lines).
- **Not verified:** nothing compiled or run. Unproven assumptions: (a) the held tooltip is not closed by
  `UpdateTooltip` when the editor is inactive / the cursor is elsewhere (source reading says it is kept); (b)
  `TakeScreenshot` of the PIE `SViewport` includes the UMG layer (it reads that rectangle of the window's back
  buffer after drawing the whole window); (c) the tooltip window's back buffer is fully drawn although its OS
  opacity ramps (opacity is a native-window attribute).
- **Verify live (after the consuming project's next FULL build — new .cpp files — then a server restart):**
  1. `mcp_status` → `protocol: 12`. `pie_start`; open a panel with a widget that has a tooltip (e.g. a button with
     `ToolTipText`).
  2. `pie_tooltip_read {widget_name: "<button>"}` → `tooltip.has_tooltip: true`, `tooltip.slate.kind: "text"`,
     `tooltip.text` = the expected string, `umg_and_slate_text_agree: true`, `hover.tooltip_source: "self"`. With a
     duplicate name → `ambiguous_target` + `candidates[]`; `{widget_name: "Nope"}` → `node_not_found`.
  3. Editor in the BACKGROUND (another app in front, cursor away; the answer's `engine_conditions.app_active` must be
     `false`, else this step did not test the background case): `pie_tooltip_show {widget_name: "<button>"}` →
     `shown: true`, `window_screen` (x, y) = `anchor_screen` (button centre + (12, 8); also on the FIRST show after a
     launch). Within 300 ms `pie_tooltip_capture {}` →
     `engine_busy` + `retry_after_ms`; after it → `status: "captured"`; open `path`: the game view with the tooltip
     box at `tooltip_in_image` showing the text; `tooltip_path` = the box alone, not blank/black.
  4. `pie_tooltip_read` again → `held_tooltip.active: true`; wait > `duration_ms` → `held_tooltip.active: false`,
     `last_ended.reason: "expired"`, and the tooltip window is gone (capture → `window_not_found`).
  5. `show` then `pie_tooltip_hide {}` → `was_held: true`, `closed: true`; `hide` again → `was_held: false`.
  6. `show`, then `pie_stop` → no stray tooltip window remains; next `read` (new PIE) → `last_ended.reason:
     "pie_ended"`. `pie_tooltip_show {widget_name: "<widget without tooltip>"}` → `invalid_argument` with `tooltip`.
  7. Unproven (a): bring the editor to the FRONT with the OS cursor resting on a toolbar button that has a tooltip
     → the held tooltip is replaced (`last_ended.reason: "closed_by_engine"`) — expected; with the cursor over empty
     viewport space it must stay up.
- **Live (consumer project pass 32, build 43, 2026-12-03):** text, hold, capture, hide all worked. One defect: the
  FIRST `pie_tooltip_show` after each editor launch answered `window_screen` / `window_viewport` at the SCREEN CENTRE
  (block 1: (1592, 702), 256 wide; block 2: (1528, 702), 383 wide — both centred at x ≈ 1720 of a 3440 screen) while
  the capture 0.35 s later found the window at the anchor; later shows were right (2 of 2 launches). Cause (UE 5.7):
  `FSlateUser::ShowTooltip` moves the window to the anchor, then `SWindow::ShowWindow` — on the window's first show
  only — re-centres an Autosized window that has an AutoCenter rule (`SWindow.cpp:1433-1440`; every tooltip window,
  `MakeToolTipWindow` :445-464); the next `UpdateTooltip` pins it (`SlateUser.cpp:1360-1384`). **FIXED 2026-12-03
  (plugin, uncompiled):** `pie_tooltip_show` applies that same pin itself before answering
  (`CalculatePopupWindowPosition(anchor, size, …, EPopupLayoutMode::ToolTip)` → `MoveWindowTo`), so the answer and the
  window agree from the first frame; answer shape unchanged. Test: `pie_tooltip.test.ts` (+1, source contract).
  Re-check: the first show after a launch → `window_screen` ≈ `anchor_screen` (x, y), not the screen centre.
  **Live (consumer project pass 33, build 44, 2026-12-03): CONFIRMED** — the first show after a launch answered
  `window_screen` (508, 259) at the anchor (508.47, 259.91); the capture 0.35 s later found the tooltip at the same
  place (dx 0, dy 0); steps 1–6 PASS again.
- **Still NOT exercised live — assumption (a):** every pass-32 show had `engine_conditions.app_active: true`, so a
  held tooltip with the editor in the BACKGROUND (step 3's "editor in the background" condition, step 7) has not been
  observed. Step 3 must be run with another app in front and the answer showing `app_active: false`.

## GAP-133 — renaming an object from editor Python onto a taken name (incl. a DELETED actor's) is a fatal error that closes the editor — MITIGATED 2026-12-03 (safe helper `mcp_rename`, protocol 13; live-checked build 44, pass 33)
- **Symptom / reproducer** (consumer project, walls build-43 slot, 2026-12-03; crash report
  `UECC-Windows-59D9C2414AC70B48E1185199BFD7926E_0000`): through `editor_python_run`, delete an actor, then
  `other_actor.rename("<the deleted actor's name>")` → `Fatal error: [Obj.cpp] [Line: 349] Renaming an object
  (SplineCastleWallActor …PersistentLevel.SplineCastleWallActor_34) on top of an existing object (SplineCastleWallActor
  …PersistentLevel.SplineCastleWallActor_31) is not allowed`; stack `UObject::Rename` ← `AActor::Rename` ←
  `PyWrapperObject.cpp:744 FMethods::Rename` ← `FPythonScriptPlugin::ExecPythonCommand` ← `MCPPythonRunner::Run`.
  The editor exits. A transaction reset + `collect_garbage` before the rename did not free the name in that run.
- **Root cause (UE 5.7 source):** `UObject::Rename` (`Obj.cpp:316-351`) looks the name up with `StaticFindObject`
  in the target outer — garbage is NOT skipped — and a hit that is not `this` returns false only under `REN_Test`,
  otherwise `UE_LOG(LogObj, Fatal, …)`. `UWorld::DestroyActor` does not rename the actor aside, so a destroyed actor
  holds its name until garbage collection, and the editor's undo buffer keeps a deleted actor referenced. Python's
  `obj.rename(name, outer)` (`PyWrapperObject.cpp:714-747`) calls `Rename(Name, Outer)` with no `REN_Test` probe.
  The editor's own checked renames probe first (`FBlueprintEditorUtils::RenameGraph`, `ObjectTools::RenameSingleObject`
  — `Rename(…, REN_Test)`); the editor UI never renames an actor's object name at all (outliner rename = label,
  `FActorLabelUtilities::RenameExistingActor`).
- **Harness tools — none affected (checked 2026-12-03):** no plugin command calls `Rename` on an actor.
  `actor_spawn` `name` uses `ESpawnActorNameMode::Requested` (`MCPSceneCommands.cpp:506-507`, unique suffix on a
  collision); the legacy wire `spawn_actor` uses `Required_ErrorAndReturnNull` (`MCPEditorCommands.cpp:210-222`);
  `bp_rename_function` → `RenameGraph` (REN_Test-probed); `asset_rename` / `asset_move` →
  `UEditorAssetLibrary::RenameAsset` → `ObjectTools::RenameSingleObject` (REN_Test-probed); the anim
  state-machine / state / conduit tools rename only the bound graph of a node they just created (its outer is that
  new node — `AnimStateNode.cpp:134`, `AnimGraphNode_StateMachineBase.cpp:147`, `AnimStateConduitNode.cpp:73`);
  `SetActorLabel` (`ActorEditor.cpp:1291-1316`) sets the label only.
- **Mitigation (protocol 12 → 13):** `editor_python_run` cannot see inside a script, so it is not guarded; the safe
  path is offered instead. `UMCPPythonLibrary::RenameObjectChecked(Object, NewName)` (`MCPPythonLibrary.h/.cpp`):
  validates the object (non-null, not garbage) and the name (non-empty, < `NAME_SIZE`, no
  `INVALID_OBJECTNAME_CHARACTERS`), looks the name up in the object's outer (`StaticFindObjectFast`, garbage
  included) and reports the holder (class, path, live or destroyed + the recipe), then the engine's own
  `Rename(…, REN_Test)` probe, then `Rename(NewName, nullptr, REN_None)` — Python's flags, same outer. Returns `""`
  or the reason. `editor_python_run` pre-defines `mcp_rename(obj, new_name)` over it (raises `RuntimeError`, returns
  `obj`). Documented in USAGE §`editor_python_run` and the tool description. Not gated (Python-only; an older binary
  raises `NameError`).
- **Safe recipe without the helper:** never `rename()` onto a name a deleted actor had in this editor session; to
  reuse it, save, reload the level (drops the old object — the consumer project reused the name this way, its
  `ROADS_AND_WALLS.md` §10.34), then rename/spawn. Before any Python rename, `unreal.find_object(outer, name)` is
  NOT a reliable check (its result for a garbage object is not verified) — use `mcp_rename`.
- **Tests:** `src/server/test/safe-rename.test.ts` (9) — header reflection, lookup-then-REN_Test-then-rename order,
  same outer, validation before lookup, helper bound into globals and run against a fake `unreal` (success returns
  obj, refusal raises), protocol 13, tool description; `widget-geometry.test.ts` adjusted for the fourth helper.
- **Live (consumer project pass 33, build 44, 2026-12-03):** `mcp_status` protocol 13; steps 1–5 below all PASS and
  the editor stayed up.
- **Verify live — WITHOUT crashing the editor (after the next FULL build, then nothing else needed):**
  1. `mcp_status` → `protocol: 13`. In a throwaway level (unsaved; do not save):
  2. `editor_python_run` source: spawn two `StaticMeshActor`s A and B with `unreal.EditorLevelLibrary.spawn_actor_from_class`,
     `mcp_rename(A, "McpRenameProbe_1")` → returns A, `A.get_name() == "McpRenameProbe_1"`.
  3. Live collision: `mcp_rename(B, "McpRenameProbe_1")` → `RuntimeError` "…already taken … it is a live object…";
     B keeps its name; the editor is still up.
  4. The crash case: delete A (`unreal.EditorLevelLibrary.destroy_actor(A)`, or `actor_delete`), then in the
     SAME script `mcp_rename(B, "McpRenameProbe_1")` → `RuntimeError` "…destroyed but is still in memory…" (if GC
     happened to free A in between, the rename succeeds instead — also no crash; repeat step 4 within one script to
     keep A alive). NEVER run `B.rename("McpRenameProbe_1")` as a comparison — that is the crash.
  5. Invalid names: `mcp_rename(B, "a.b")` and `mcp_rename(B, "")` → `RuntimeError`, nothing changed.

## GAP-134 — `asset_fixup_redirectors`: in-package redirector reported `removed:true` but was saved again; `dry_run` did not list the referencer resaves — FIXED 2026-12-04 (uncompiled; plugin full build — new .cpp files)
- **Symptom (consumer project, 2026-12-04, `SK_FPGun`):** on `/Game/FPWeapon/Mesh` with the in-package redirector
  `/Game/FPWeapon/Mesh/SK_FPGun.SK_FPGun1`, the real run answered `in_package_redirectors_removed:1, removed:true,
  packages_rewritten:4`, but `SK_FPGun.uasset` was byte-identical afterwards (same md5, 3 `ObjectRedirector`
  strings) and `asset_list {include_subobjects:true}` still listed the redirector; twice. Separately, the dry run
  listed only the redirector (`would_resave:true` on it) — not the 4 referencer packages the real run resaved
  (`SK_FPGun_Physics`, `SK_FPGun_PhysicsAsset`, `SK_FPGun_Skeleton`, `/Game/MedievalCS/AI/BP_EnemySoldier`; the
  second run changed `BP_EnemySoldier.uasset`'s bytes).
- **Root cause 1 (false success):** the in-package path called `ObjectTools::DeleteRedirector`
  (`ObjectTools.cpp:4013-4028`), dirtied the owning package and saved it, and set `removed` from the save's return
  code only. `DeleteRedirector` renames the object into the transient package; `UObject::Rename` detaches it from
  the package's loader (`Obj.cpp:277-310` → `UObject::SetLinker` → `FObjectExport::ResetObject`,
  `UObjectLinker.cpp:129-137`), which leaves that export EMPTY but still loadable. Any later load through that
  loader recreates empty exports from the file (`FLinkerLoad::CreateExport`, `LinkerLoad.cpp:5229`; the async
  loader's uncooked path calls it at `AsyncLoading2.cpp:7412`). The save itself starts with
  `ConditionalFlushAsyncLoadingForSave` (`SavePackage2.cpp:3995` → `Linker.cpp:820-838`), which — whenever any
  async load is in flight — issues a `LoadPackageAsync` for that very package and flushes it. The consumer's log
  shows exactly that line (`Conditionally flushing loading for linker(s) (/Game/FPWeapon/Mesh/SK_FPGun)`)
  immediately before `Saving Package: /Game/FPWeapon/Mesh/SK_FPGun … ([2] browsable assets)`; the thumbnail pass
  counts `IsAsset()` objects (`UnrealEdSrv.cpp:316-435`, `ObjectTools::IsObjectBrowsable`), and the detached
  redirector (no `RF_Public`, transient outer) is not one — so a recreated public redirector was in the package and
  was written again. (Which load recreated it is inferred from that log line and the engine code; the fix below
  closes every loader-based route regardless.)
- **Root cause 2 (dry run):** the dry run only classified the redirectors; the referencer set
  (`AssetRegistry.GetReferencers` per redirector package) was computed only inside the real run, so the diff could
  not list it. Note the referencers are those of the redirector's PACKAGE — for an in-package redirector, every
  asset referencing the real asset beside it.
- **Fix (`AssetManager_Redirectors.cpp`, `AssetManager_RedirectorPlan.cpp`, `AssetManager_Redirectors_Internal.h` —
  the handler moved out of `AssetManager.cpp`, which was over the 600-line limit):**
  - One registry-only plan, `MCPRedirectorFixup::BuildPlan` (redirectors, in-package classification, referencers
    per package, content vs `/Script` referencers), read by BOTH the dry run and the real run. The dry run returns
    `diff.would_resave[]` = every content referencer + every owning package it will resave, per-redirector
    `referencers[]`, `would_delete` / `would_resave` + `reason?`, and `compiled_in_referencers[]`. The real run
    returns `packages_saved[]` / `packages_failed[]` (their union equals `would_resave` when nothing changed in
    between), `referencers_failed_to_load[]`, `compiled_in_referencer_packages[]`. Existing fields unchanged.
  - `RemoveInPackageRedirector`: `FLinkerLoad::InvalidateExport` (`LinkerLoad.cpp:774-816`; sets
    `bExportLoadFailed`, which `SetLinker` keeps — `UObjectLinker.cpp:135-137` — and `CreateExport` honours —
    `LinkerLoad.cpp:5451`) BEFORE `DeleteRedirector`, so nothing can recreate the object; then save; then verify:
    (a) `FindObjectFast<UObjectRedirector>(owning package, name)` has no public object, (b) `ScanFilesSynchronous`
    (force) on the package file + `GetAssetsByPackageName(…, bIncludeOnlyOnDiskAssets=true)` no longer lists it.
    `removed:true` only when the save succeeded and both checks pass; else `removed:false` + `reason`; the entry
    carries `verification {saved, in_memory_after_save, on_disk_after_save}`.
- **Behaviour changed (narrow):** a content referencer that exists on disk but fails to load is no longer silently
  skipped — it is listed in `referencers_failed_to_load[]` and its redirector is KEPT (deleting it would orphan
  that package's un-rewritten reference — the invariant step 7 already stated for save failures). Before: the
  redirector was deleted anyway.
- **No protocol bump:** no new parameter; only result fields were added (USAGE §1.11: reporting-only additions
  need no check). An older binary simply lacks `would_resave[]` / `packages_saved[]` / `verification`.
- **Tests:** none can run without an editor. `test/integration/asset.test.ts` `test_fixup_redirectors` now also
  runs the real fixup and asserts `packages_saved + packages_failed == diff.would_resave` (live editor only).
  `bun test` (unit) 492 pass / 0 fail; `dry-run-gate.test.ts` still finds `ParseDryRun` in the moved handler.
- **Verify live (after the next FULL build; editor in the consumer project; PIE off):**
  1. `mcp_status` → protocol 14 (unchanged). `asset_list {directory_path:"/Game/FPWeapon/Mesh",
     class_filter:"ObjectRedirector", include_subobjects:true}` → `SK_FPGun.SK_FPGun1`.
  2. `asset_fixup_redirectors {directory_path:"/Game/FPWeapon/Mesh", dry_run:true}` → `diff.in_package_redirectors`
     = 1 entry (`SK_FPGun.SK_FPGun1`, `owning_package /Game/FPWeapon/Mesh/SK_FPGun`, `would_resave:true`,
     `referencers` = the 4 packages), `diff.deleted:[]`, `diff.would_resave` = those 4 referencers + `/Game/FPWeapon/
     Mesh/SK_FPGun` (5 names), `would_resave_count:5`, `compiled_in_referencers:[]`.
  3. Real run (same folder) → `packages_saved` = the same 5 names, `packages_failed:[]`; the entry has
     `verification {saved:true, in_memory_after_save:false, on_disk_after_save:"absent"}`, `removed:true`,
     `in_package_redirectors_removed:1`. If instead `removed:false`, the `reason` + `verification` say which check
     failed — record it; that is the honest-failure path, not a regression.
  4. Files: `Content/FPWeapon/Mesh/SK_FPGun.uasset` md5 differs from `64f99254…8c1e`, `grep -c ObjectRedirector`
     drops (expected 0 — if a nonzero count remains, check whether it is only the asset-registry/import NAME and
     not an export: step 5 decides), `git status` shows it modified; the 3 siblings + `BP_EnemySoldier` were resaved
     (may be byte-identical or not).
  5. `asset_list … class_filter:"ObjectRedirector", include_subobjects:true` → 0; after an editor restart → still 0.
     The mesh still loads (`anim_skeletal_mesh_inspect` on `SK_FPGun`) and `BP_EnemySoldier` compiles (`bp_compile`
     `save:false`).

## GAP-135 — no tool could assign a Skeleton to a SkeletalMesh (`skeleton` is read-only to Python) — FIXED 2026-12-04 (uncompiled; plugin full build — new .cpp file, protocol 15)
- **Symptom (consumer project, 2026-12-04):** two outfit meshes (`…/Peasant/Shirt/SKM_man_tal_nrw_Medieval_Peasant_Shirt`,
  `…/Peasant/Pants/SKM_man_tal_nrw_Medieval_Peasant_Pants`) have `Skeleton = None`, which logs `LogAnimation: Warning:
  SkeletalMesh … has no skeleton. This needs to fixed before an animation can be set` (`SkeletalMeshComponent.cpp:4460`)
  each time a component takes them. Their reference skeletons are bone-for-bone identical to a sibling mesh's Skeleton.
  `editor_python_run`: `set_editor_property('skeleton', …)` → "Property 'Skeleton' … is read-only and cannot be set"
  (the UPROPERTY is `VisibleAnywhere`, `SkeletalMesh.h:728-730`), and `modify()` left the package dirty for nothing. No
  harness command set it; the editor's "Assign Skeleton" action is a modal UI flow that also MERGES bones into the
  Skeleton (`SkeletalMeshUtilities.cpp:416-489`, `MergeBonesToBoneTree` at :453).
- **Fix — new tool `anim_skeletal_mesh_set_skeleton {mesh_path, skeleton_path, dry_run=false, save=false}`**
  (`MCPSkeletalMeshCommands_SetSkeleton.cpp`, dispatched from `MCPSkeletalMeshCommands.cpp` / `MCPBridge.cpp`; TS
  `domains/anim.ts`):
  - Loads both assets (`asset_not_found` / `unsupported_class` / `invalid_argument`); refuses a cooked-for-editor mesh
    package (`asset_locked`) as the engine action does (`SkeletalMeshUtilities.cpp:418`).
  - **Gate, never skipped, both must pass:** `strict_bone_and_parent_name_match` (every raw mesh bone found by
    `FReferenceSkeleton::FindRawBoneIndex` in the Skeleton, same parent bone name; a bone-less mesh fails) and
    `USkeleton::IsCompatibleMesh(Mesh, true)` (`Skeleton.h:771`, `Skeleton.cpp:640-713` — looser: it accepts a missing
    bone when an ancestor matches, so it runs in addition, not instead). Failure → `changed:false`, up to 10
    `first_mismatches`. The Skeleton is never modified (no merge, no `Modify`).
  - Apply (gate passed, different skeleton, not dry run): `Modify` → `PreEditChange(Skeleton property)` →
    `SetSkeleton` (`SkeletalMesh.h:759`) → `PostEditChangeProperty` (runs `Build()`, `SkeletalMesh.cpp:1421-1426`) →
    `MarkPackageDirty` → `FAssetCompilingManager::FinishCompilationForObjects` → read back `GetSkeleton()` (a mismatch
    is `internal`, nothing saved) → `save:true`: `UEditorAssetLibrary::SaveLoadedAsset(Mesh, false)` (mesh package only).
  - Result: `changed`, `already_set`, `previous_skeleton`, `skeleton_after`, `gate`, `skeleton_package_dirty` (+
    `_before`), `mesh_package_dirty`, `saved` (+ `save_error`); dry run: `would_set`. PIE-blocked (both gate lists).
- **Protocol 15:** a new command — an older binary answers "Unknown command" — so the server refuses the tool below
  level 15 with `feature_disabled` (`PLUGIN_PROTOCOL.skeletalMeshSetSkeleton`), the same as the earlier new-tool levels
  (5, 10, 12).
- **Tests:** `test/skeletal_mesh_set_skeleton.test.ts` (6: registry, wire defaults, protocol gate, C++ source contract);
  `bun test` (unit) 498 pass / 0 fail. Editor-only: `test_skeleton.py` / `integration/skeleton.test.ts`
  `test_set_skeleton_same_skeleton_is_gated_noop` + `…_wrong_class_is_refused` (engine `SkeletalCube`, non-mutating).
  `tool_schemas.json` and `tests/harness/operations.py` regenerated.
- **Verify live (after the next FULL build; PIE off):** `mcp_status` → protocol 15. Per mesh: `dry_run:true` →
  `gate.passed:true`, `previous_skeleton:null`, `would_set:true`, bone counts equal; then `save:true` → `changed:true`,
  `skeleton_after` = the Skeleton, `skeleton_package_dirty:false`, `mesh_package_dirty:false`, `saved:true`; after a PIE
  that equips the outfit, `editor_read_logs` has no new "has no skeleton" line for the mesh.

## GAP-136 — no tool could create a landscape (only a component-less bare spawn, whose delete crashes the editor later) — FIXED 2026-12-13 (uncompiled; plugin full build — new .cpp files, protocol 16)
- **Symptom (consumer project, 2026-12-13):** a pipeline that generates terrain as a height grid could only draw it as
  static-mesh tiles. No harness tool created a landscape with components; the UE 5.7 Python API has no creation call
  (`LandscapeProxy.landscape_import_heightmap_from_render_target` needs components to exist) and no `LandscapeSubsystem`;
  `actor_spawn` of `/Script/Landscape.Landscape` makes a component-less landscape with an invalid guid, and deleting it
  arms the delayed `ULandscapeSubsystem::Tick` crash (entry "Bare `ALandscape` spawn+delete" above).
- **Fix — two new tools** (`MCPLandscapeCommands_Create.cpp` + `_CreateInputs.cpp` + private header
  `MCPLandscapeCreateInputs.h`, `MCPLandscapeCommands_Delete.cpp`; dispatched from `MCPLandscapeCommands.cpp` /
  `MCPBridge.cpp`; TS `domains/landscape.ts`):
  - `landscape_create_from_heightmap` follows the editor's New Landscape → Import button
    (`LandscapeEditorDetailCustomization_NewLandscape.cpp:1125-1279`): `SpawnActor<ALandscape>` into the current level →
    `LandscapeMaterial` → scale → `StaticLightingLOD` (the button's formula, :1214-1220) → `ALandscapeProxy::Import(
    FGuid::NewGuid(), 0, 0, W-1, H-1, sections, quads, {FGuid(): heights}, file, {FGuid(): layers}, Additive, {})`
    (`LandscapeProxy.h:1398`, `LandscapeEdit.cpp:3183`) → label → `UpdateLayerInfoMap` → `ULandscapeSubsystem::
    ChangeGridSize` in a World Partition world (:1276). Then `ALandscape::ForceLayersFullUpdate`
    (`LandscapeEditLayers.cpp:7674-7687`) and a read-back through `FLandscapeEditDataInterface::GetHeightData`
    compared sample by sample (`readback`). Holes: a visibility grid imported as `ALandscapeProxy::VisibilityLayer`
    (`LandscapeEditorObject.cpp:719-721` is the editor's own mapping). Validation (PIE, renderer, visible level, unique
    label, layout, transform, material, grid sizes, layer infos) runs entirely before the spawn. Refused without a
    renderer: `ALandscape::CanUpdateLayersContent` needs `FApp::CanEverRender()` (`LandscapeEditLayers.cpp:7104-7111`).
  - `landscape_delete` refuses an invalid-guid landscape (the crash case; nothing destroyed), a streaming proxy, a
    landscape in a non-edited Level Instance, and a World Partition world without `allow_partitioned_world`; destroys
    spline actors, proxies and the landscape with `EditorDestroyActor`; then verifies `bIsRegisteredWithSubsystem` is
    false on every destroyed proxy (`LandscapeProxy.h:890`), no proxy with the guid remains and `ULandscapeInfo::Find`
    is null — an error otherwise.
- **Protocol 16:** new commands — an older binary answers "Unknown command" — so the server refuses both tools below
  level 16 with `feature_disabled` (`PLUGIN_PROTOCOL.landscapeAuthoring`). PIE-blocked on both gate lists.
- **Tests:** `test/landscape_authoring.test.ts` (11: registry, wire, local exactly-one checks, protocol gate, C++ source
  contract); `bun test` (unit) 509 pass / 0 fail. Editor-only: `test_landscape.py` / `integration/landscape_authoring.test.ts`
  (unknown-name and dry-run / layout negatives everywhere; the create → read back → delete round trip only against a
  fixture editor). `tool_schemas.json` and `tests/harness/operations.py` (299) regenerated. Syntax-only compile
  (`cl /Zs` against the engine headers with the consumer project's UBT include set) of the four landscape .cpp files
  and `MCPCommonUtils.cpp`: clean; not linked, not run.
- **Verify live (after the next FULL build; GUI editor, PIE off, a scratch level):** `mcp_status` → protocol 16. Create an
  8x8 inline grid → `readback.matches:true`, `landscape_components:1`; `landscape_read_heightmap include_samples` equals
  the grid; `landscape_delete` → `still_registered_with_subsystem:[]`; leave the editor running past two GCs (or
  `obj gc` twice) with no `ULandscapeSubsystem::Tick` crash. With a visibility grid and a material carrying a Landscape
  Visibility Mask, the hole cells render open and a trace through them hits nothing.

## GAP-137 — a script that meters a render target pays for every pixel on every read (`read_render_target` hands Python one object per pixel) — FIXED 2026-12-14 (uncompiled; plugin full build — header change)
- **Symptom (consumer project, 2026-12-14):** an editor-Python capture script meters exposure from every 8th pixel of a
  1280x720 `RTF_RGBA8_SRGB` scene-capture target, about three reads per shot. Its own timing lines (5 sets, 160 shots):
  the metering reads took 157 s of 197 s spent in the script — 0.32 s per read — while 7 further renders of the pose plus
  the PNG export took 0.18 s per shot. Offline, the script's arithmetic on the 115,200 samples is 0.05 s per read. The
  rest is the read itself: `unreal.RenderingLibrary.read_render_target` returns a `TArray<FColor>` of all 921,600 pixels,
  and each element becomes a Python object.
- **Fix:** `UMCPPythonLibrary::ReadRenderTargetSamplesHex(RenderTarget, Stride)` (`MCPPythonLibrary.h/.cpp`), reflected
  as `unreal.MCPPythonLibrary.read_render_target_samples_hex(rt, stride)`. It makes the engine helper's read
  (`KismetRenderingLibrary.cpp:295-361`: `FRenderTarget::ReadPixels(Out, FReadSurfaceDataFlags(), FIntRect(0, 0, SizeX,
  SizeY))` for `PF_B8G8R8A8`) and returns pixels `0, Stride, 2*Stride, …` as one `rrggbb` hex string. Same pixels, same
  order; only what crosses into Python changes. Refusals are texts starting `error: ` (no target, stride < 1, another
  pixel format, no render resource, failed read, pixel count not SizeX*SizeY). No protocol level: a Python-only
  reflected function, found with `getattr` (USAGE §2.17); no server tool, no gate.
- **Tests:** `test/render_target_samples.test.ts` (C++ source contract: reflected, the engine helper's read call, the
  refusals before the read, the sample order and channel order; USAGE names it). The C++ is not compiled in this suite.
- **Verify live (after the next FULL build):** in `editor_python_run`, create a 64x64 `RTF_RGBA8_SRGB` render target,
  draw or capture into it, then `px = unreal.RenderingLibrary.read_render_target(world, rt)` and
  `b = bytes.fromhex(unreal.MCPPythonLibrary.read_render_target_samples_hex(rt, 8))` — `len(b) == 3 * len(px[::8])` and
  `[(p.r, p.g, p.b) for p in px[::8]] == [(b[i], b[i+1], b[i+2]) for i in range(0, len(b), 3)]`; an `RTF_RGBA16F` target
  answers `error: … pixel format PF_FloatRGBA …`; stride 0 answers `error: stride is 0 …`.

## GAP-138 — editor crash inside `python311.dll` at the start of a LATER `editor_python_run` call, after a script kept a function of an unreal class in a name — FIXED 2026-12-15 in the harness (guard in the runner wrapper; uncompiled; plugin build — `MCPPythonRunner.cpp` body only); the engine defect itself stays an owner item
- **Symptom (consumer project, 2026-12-15):** a capture script was changed to read through GAP-137's
  `read_render_target_samples_hex`, bound once at the top: `_HEX_READ = getattr(unreal.MCPPythonLibrary,
  'read_render_target_samples_hex', None)`. The first call of an editor session ran and passed its own comparison with
  the engine read. A later call (the 2nd or the 4th) killed the editor before its first actor was spawned:
  `EXCEPTION_ACCESS_VIOLATION` reading `0xffffffffffffffff`, reading `0x7481`, or writing an address inside
  `python311.dll`'s code, always with the same frames, all of them Python's, under `FPythonScriptPlugin::EvalString`.
  Six calls in a row through the engine read: fine. Direct calls of the function on a cleared target, 64x64 to
  2560x1440, in three separate calls: fine. Not memory.
- **Cause (engine, UE 5.7 PythonScriptPlugin; not the read) — from source and the crash logs; the two numbers are still
  to be read in a running editor:** the object handed out for a static function of an unreal class is an
  `FPyCFunctionWithClosureObject` (`PyMethodWithClosure.h:65`: object head + `MethodDef`, `SelfArg`, `ModuleAttr` = 40
  bytes). Its type sets `tp_base = &PyCFunction_Type` (`PyMethodWithClosure.cpp:483`, "a hack so that the doc gen code
  will think this is a built-in function") and no weak-reference offset of its own, so `PyType_Ready` gives it
  `PyCFunction_Type`'s: 40 (`m_weakreflist` of a 56-byte `PyCFunctionObject`) - the first byte AFTER the 40-byte
  object, in the allocator's padding, never initialised. Python's cyclic collector looks at that slot for every object
  it collects whose type supports weak references (`handle_weakrefs`), follows what it finds as a list of weak
  references and clears them. Used and dropped in one statement the object is freed by its reference count and the
  collector never sees it. Kept in a script's name it is part of a reference cycle - the runner's wrapper defines
  functions, and a function holds its globals - which is collected some time after the call returns: the crash at the
  start of a later call, in a collection triggered by an ordinary allocation, with an address that is whatever lay
  behind the object. The frames of the three crash logs resolve (base from `PyEval_EvalCode`) to script frame → list
  growth → collection → the crash, with a second `PyEval_EvalCode` below: the wrapper's `exec`.
  Visible from Python: `T = type(unreal.SystemLibrary.get_engine_version)`; expected `T.__basicsize__` 40,
  `T.__weakrefoffset__` 40.
- **Now:** USAGE §2.17 states the rule (call such a function where it is used; do not keep it in a name), and its own
  GAP-137 example, which kept one, is corrected. Live test `test/integration/editor.test.ts` "functions of unreal
  classes kept in a script's names survive collection in a later call": it reads the two numbers first and FAILS
  without going further when the slot is outside the object, so it never crashes the editor it is attached to; on a
  protected or corrected engine it keeps 256 such functions in one call and collects in the next.
- **Fix (harness):** the wrapper every `editor_python_run` / `editor_console_exec py` call runs through
  (`MCPPythonRunner.cpp` `BuildWrapperSource`) defines `_mcp_guard_method_type` and calls it right after
  `import unreal`, before the script: once per interpreter, when that type claims a weak-reference slot that is not
  inside its instances, the claim is withdrawn (`tp_weaklistoffset` = 0: the type takes no weak references, which is
  what its 40 bytes can honestly offer). It acts only on the defect in its measured shape (the type of that name,
  claiming exactly the built-in function type's offset, outside its own size), finds the field by index and writes only
  after the same index reads back `__basicsize__` and `__weakrefoffset__` for this type and four reference types;
  anything else changes nothing. Outcome in `sys._mcp_method_type_guard` (`'fixed'`, `'not needed'`, `'left alone: …'`,
  `'failed: …'`), logged once unless `'not needed'`. Not covered: Python that runs before the first runner call of the
  session (the editor's own Python console, start-up scripts); a plugin binary built before this.
- **Tests:** `test/python_method_guard.test.ts` (wrapper order; the guard run in a real interpreter against stand-in
  types: healthy left alone, the measured shape withdrawn and only that field changed, another shape left alone and
  reported, done once and logged once, failure reported not raised; the two field indices on the local interpreter).
- **Verify live (after the plugin build):** `1_diag`-style call: `import sys, unreal; T =
  type(unreal.SystemLibrary.get_engine_version); print(sys._mcp_method_type_guard, T.__basicsize__, T.__weakrefoffset__)`
  → `fixed 40 0`; then the live test's three calls.
- **Owner item (engine source, not the harness's to change):** give `FPyCFunctionWithClosureObject` the two trailing
  members its claimed base has (`PyObject* m_weakreflist; vectorcallfunc vectorcall;`, initialised to null in `New`),
  or stop borrowing `PyCFunction_Type` as base.

## GAP-139 — no way to ask "has texture streaming caught up?"; scripts sleep a fixed time before rendering — FIXED 2026-12-15 in the plugin (`UMCPPythonLibrary::StreamAllResources`; uncompiled; plugin build — header + new function)
- **Symptom (consumer project):** a capture campaign opens a level, asks for every texture in full
  (`prestream_textures`, `r.Streaming.FullyLoadUsedTextures 1`) and then sleeps 75 s "about a minute" before its first
  render, once per editor session — 5 sessions per town, 6 of 39 minutes — because a render taken earlier showed blurred
  low mips on meshes the viewport was not looking at. Nothing reflected to Python says whether the mips have arrived:
  `IStreamingManager` is not a UObject, `GetNumWantingResources()` is not implemented by the render-asset streaming
  manager (base class answers 0), and its stats (wanted / pending bytes) have no public getter.
- **Fix:** `unreal.MCPPythonLibrary.stream_all_resources(seconds) -> int` calls the engine's own wait,
  `IStreamingManager::Get().StreamAllResources(limit)` (`ContentStreaming.cpp`: flush, `UpdateResourceStreaming(0, true)`
  for all assets, `BlockTillAllRequestsFinished(limit, true)`), and returns the number still in flight. Limit clamped to
  0.01–30 s (0 would mean the engine's map-load limit; the game thread is blocked for the wait). `-1` without waiting
  when there is no engine, off the game thread, or while streaming is suspended (the engine's loop ensures on that).
- **Use:** USAGE §2.17 — repeat in separate calls until it has answered 0 a few times in a row, with an upper bound; a
  plugin built before this has no such attribute (test with `hasattr`, keep the sleep as the other branch).
- **Tests:** `test/stream_all_resources.test.ts` (source contract: reflected to Python; the engine call, the clamp, the
  three refusals before it; USAGE and BUGS name it). The C++ was not compiled or run here.
- **Verify live (after the plugin build):** on a level just opened, `print(unreal.MCPPythonLibrary.stream_all_resources(5.0))`
  in consecutive calls: counts fall to 0 and stay there; the editor log shows one `Blocking on texture streaming` line per
  call that waited. Not yet shown: that "0 a few times in a row" is reached exactly when a render stops showing low mips —
  the consumer compares its first pictures against a run that slept.

## GAP-140 — with two PIE windows a synthetic click could land in the other window; the input tools could not name a PIE instance — FIXED 2026-12-15 (uncompiled; plugin full build — protocol 17)
- **Symptom (consumer project, 2026-12-15):** a scenario run under PIE Listen + 1 client (two play windows) never
  passed a click-driven leg; every recorded client pass was click-free. `pie_send_mouse` resolves "the first PIE
  world with a viewport" (`MCPPieInput.cpp` `FindPieViewport`) and hands Slate a desktop point; Slate delivers it to the
  mouse captor, else to `LocateWindowUnderMouse(point, GetInteractiveTopLevelWindows())`
  (`SlateApplication.cpp:1122-1164`: the OS window under the REAL cursor if it is a Slate window, else back to front),
  so where two windows overlap the event reaches whichever is in front in Slate's list — possibly the other instance.
  (The consumer's own scenario click helper has the same shape; its fix is in that project.)
- **Fix:** optional `pie_instance` on both tools (`MCPPieInput_Internal.h` `ResolveRequestedPieInstance`, by
  `FWorldContext::PIEInstance`). Mouse: coordinates through that instance's viewport and window; before any event the
  receiving window (captor's, else the hit test's) must be that window or its child, else `engine_busy` +
  `window_covered:true`, "click point covered by another window …" naming both windows, nothing sent. Keys: sent only
  when focus is inside that instance's viewport (slate) / to that world's PlayerController. Results report
  `pie_instance`, `pie_window`, `receiving_window`, `event_route`. Omitted = the old target and payload. No window is
  reordered or activated (no public Slate call reorders without OS activation). `pie_inject_input_action` not
  included: it resolves the FIRST PIE context (`MCPAutomationCommands.cpp:1326-1343`), not the first with a viewport.
- **Protocol 17:** an older binary ignores the parameter → the server refuses it below 17 (`feature_disabled`,
  `PLUGIN_PROTOCOL.pieInputInstance`).
- **Tests:** `test/pie_input_instance.test.ts` (schema, wire, gate, C++ source contract). The C++ is not compiled in
  this suite.
- **Verify live (after the next FULL build):** `mcp_status` → protocol 17. `pie_start net_mode:"listen" num_clients:2
  single_process:true`; `pie_get_state` → two worlds with viewports. Overlap the two PIE windows; `pie_send_mouse
  pie_instance:<behind> event_type:"move"` at a covered viewport point → `window_covered:true`, the error names the
  front window; at an uncovered point → success, `receiving_window.title == pie_window.title`. `pie_send_keystrokes
  pie_instance:<n>` → `pie_instance:<n>` in each result. `pie_instance:7` → `out_of_range` with `pie_instances`.

## GAP-141 — `GET /status` said "interactive" about an editor that had just been stopped — FIXED 2026-12-15 (server only; no plugin build)
- **Symptom (consumer project, 2026-12-15):** scripts that stop the editor, launch it again and then poll `/status`
  for `phase:"interactive"` were told yes at once — about the editor they had just killed ("UP after 0 s", two seconds
  after the launch, twice in one night). One went on to a level load that failed with `editor_not_ready`; another read
  free memory as "the editor is up" while the new editor was still starting, several GB too optimistic.
- **Cause:** `/status` serves the watchdog's cached probe (`bridge/lifecycle.ts`, one probe every 5 s) and nothing
  invalidated it between probes. A second path kept it stale for longer: a probe that CONNECTED but got no answer kept
  the previous phase (`classifyProbe`, "busy") without asking whether the process that phase described still existed —
  so a starting editor whose bridge accepts connections before it answers inherited the dead editor's "interactive".
- **Fix (TypeScript only):** the plugin already reports its process id (`mcp_status.pid`). Every read of the cache
  (`getLastEditorStatus` → `withoutDeadEditor`) asks the OS whether that process exists (one syscall); if not, the cache
  becomes `phase:"down"` with `lastProbeAt` = now. So a stop invalidates it at once — by `stop-editor`, a crash or an
  outside kill alike — and a launch can never be answered with the old editor's state. `classifyProbe`: connected but
  unanswered with the old process gone → `initializing` + `blocked:"unresponsive"`, nothing of the old snapshot kept.
  `/status` now carries `editor: { pid, sinceMs }` (which process the answer describes; `sinceMs` = when this server
  first got an answer from it — not the process start time, which the plugin does not report), present whenever the pid
  is known and the editor is not down. No existing field changed; a plugin that reports no pid is served as before.
- **Not changed:** the probe interval. A new editor is still noticed up to ~5 s (+ the 2 s probe timeout) after it
  starts answering.
- **Tests:** `test/editor_blocked.test.ts` — "a snapshot never outlives its editor process" (pure cases) and a
  `/status` case with a real child process that is then killed. The existing "busy" cases now state that the process
  is alive (they did not consult the checker before).
- **Verify live (after a server restart):** `curl -s http://127.0.0.1:8765/status` → `editor.pid` equals the editor's
  process id. `scripts/stop-editor`, then `/status` at once → `phase:"down"`, no `editor` key. Launch → `down` /
  `initializing` until the new editor answers, then `interactive` with another `editor.pid` and a later `sinceMs`.

## GAP-142 — `editor_console_exec` returned a many-line console answer as ONE line — FIXED 2026-12-16 (plugin; needs a plugin build)
- **Symptom (consumer project, 2026-12-16):** a probe ran `rhi.DumpResourceMemory all` through `editor_console_exec`
  and looked for the rows in the editor log: none (the log gains only the `Cmd:` line). The rows are in the reply's
  `output` — but as one line, every row run into the next (2,456 rows read as 1).
- **Cause:** the handler runs `GEngine->Exec(World, Command, FStringOutputDevice)`. Commands declared with an output
  device print to THAT device, not to the log — by design, and the reason `output` exists. `FStringOutputDevice` does
  not end its lines unless asked (`StringOutputDevice.h`: `bAutoEmitLineTerminator = false`).
- **Fix:** `SetAutoEmitLineTerminator(true)` on the device; in the reply line ends are `\n` and trailing white space is
  dropped, so a one-line answer reads as it did. No protocol change.
- **For callers:** read a console command's own text from `output`. The editor log has it only for commands that
  print through `UE_LOG` themselves.
- **Verified 2026-12-16** (consumer's editor build of that day): `rhi.DumpResourceMemory 5` through `editor_console_exec` answers ten lines, one resource row each.

## GAP-143 — a script exporting many render targets paid the PNG encoding and the file write on the game thread; a reader could open a half-written picture — FIXED 2026-12-16 (uncompiled; plugin full build)
- **Symptom (consumer project, 2026-12-15/16):** a capture stage of 1,117 shots a run exports each with
  `unreal.RenderingLibrary.export_render_target`. Measured there with the renders waited for apart: 0.095 s a shot for
  read back + PNG + write, of which the read about 0.040 s — the rest, about 0.055 s a shot, is encoding and writing
  while the editor renders nothing. The file is created before the read and filled at the end, so it exists, short,
  under its final name for the whole call.
- **Also seen:** every PNG the engine export writes is longer than its PNG stream — `ExportRenderTarget2DAsPNG`
  serialises `CompressedData.GetAllocatedSize()` bytes (ImageUtils.cpp:1280), the buffer's capacity, so unused heap
  bytes follow the end chunk: 302.7 MB of 2,214 MB over those 1,117 files (13.7 %), no file ending at `IEND`.
- **Fix:** `UMCPPythonLibrary::ExportRenderTargetPngAsync(rt, path, name)` reads the pixels on the game thread with
  the engine exporter's own read (`FImageUtils::GetRenderTargetImage`) and hands them to a task that makes the
  engine exporter's own encoder call (`FImageUtils::CompressImage(.., "PNG", ..)`), writes `Num()` bytes to
  `<name>.part` and renames it onto `<name>`. `WaitRenderTargetExports(seconds)` is the completion signal and the
  place where a failed encode / write / rename is reported (once). At most four in flight; one writer a destination;
  a file of the same name from before is deleted at the call. `MCPPythonLibrary_Export.cpp`; no protocol change, no
  server change.
- **For callers:** USAGE "Writing a render target to a PNG without holding the game thread". Always
  `wait_render_target_exports` before the files are read; keep the engine call for `RTF_RGBA16f` (EXR / HDR).
- **Tests:** `test/render_target_export_async.test.ts` (source contract: reflected to Python; the engine's read and
  encoder calls; `.part` then rename, removal from the in-flight list last; refusals before anything is queued or deleted).
- **Verify live (after the plugin build), same target exported both ways with nothing rendered in between:**
  `a = open(async_file,'rb').read(); e = open(engine_file,'rb').read(); k = e.rfind(b'IEND') + 8` ->
  `a == e[:k]` and `len(a) == k`.
