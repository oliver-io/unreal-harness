# Changelog — UnrealMCP plugin

Notable changes to the UE editor plugin. Newest first; add an entry in the same
change that alters behavior.

## Unreleased

- **Protocol 19 — `fab_login_status` / `fab_remote_library_list` / `fab_remote_asset_detail` / `fab_remote_download` /
  `fab_remote_job_status` (2026-12-20).** New `Commands/MCPFabCommands.h`, `MCPFab_Internal.h`,
  `MCPFabCommands.cpp` (handlers; game-thread job records polled by `fab_remote_job_status`), `MCPFabSession.cpp`
  (Fab session: reflection on `/Script/Fab.FabSettings` — refuse a `CustomAuthToken` or a non-Prod environment —
  and `/Script/Fab.FabBrowserApi::GetAuthToken`; the Epic account id is the EOS account whose token matches;
  the token is scrubbed after use and never logged, returned or written), `MCPFabEndpoints.cpp` (the library GET
  the engine's Fab plugin makes, the undocumented manifest POST, response parsing, redaction). Downloads use Fab's
  exported `FFabDownloadRequest` (BuildPatchServices) into an empty folder, verify every manifest file, then write
  `.mcpfab.json`. `UnrealMCP.Build.cs` private deps + `Fab`, `EOSShared`, `EOSSDK`; `UnrealMCP.uplugin` plugin deps
  + `Fab`, `EOSShared`. `MCPEditorState::PluginProtocol` = 19. **New files, header + Build.cs + uplugin change →
  full build, not Live Coding. Uncompiled as of this entry.**

- **Protocol 17 — `pie_send_mouse` / `pie_send_keystrokes` `pie_instance` (GAP-140, 2026-12-15).**
  `MCPPieInput_Internal.h` `ResolveRequestedPieInstance` (by `FWorldContext::PIEInstance`; `not_in_pie` /
  `out_of_range` + `pie_instances` / `invalid_argument` for a viewport-less world) and `DescribeWindow`. Mouse
  (`MCPPieInput_Mouse.cpp`): the target window's minimized check, then the receiving window — the pointer captor's
  (`FSlateUser::GetPointerCaptor`), else `LocateWindowUnderMouse`'s — must be the target window or its child, else
  `engine_busy` + `window_covered`, nothing sent. Keys (`MCPPieInput.cpp`): refused when focus is outside the target
  viewport (slate). Results add `pie_instance`, `pie_instance_requested`, `pie_window`, and for the mouse
  `receiving_window` / `event_route` (reporting only without the parameter). `MCPEditorState::PluginProtocol` = 17;
  `pie_get_state` world_targeting note updated. **Header change → full build, not Live Coding. Uncompiled as of
  this entry.**

- **`asset_fixup_redirectors`: verified in-package removal + full dry-run save list (GAP-134, 2026-12-04).**
  The handler moved out of `AssetManager.cpp` into `AssetManager_Redirectors.cpp` (real run) +
  `AssetManager_RedirectorPlan.cpp` (registry-only plan, dry run, in-package removal) + private
  `AssetManager_Redirectors_Internal.h`. (1) In-package redirectors: `FLinkerLoad::InvalidateExport` before
  `ObjectTools::DeleteRedirector`, so the save's async-load flush can no longer recreate the redirector from the
  package's loader; `removed:true` only after the save succeeded AND the package in memory has no public
  redirector of that name AND a forced `ScanFilesSynchronous` of the file no longer lists it — else
  `removed:false` + `reason`; new per-entry `verification {saved, in_memory_after_save, on_disk_after_save}`.
  (2) The dry run and the real run read one plan: dry run adds `diff.would_resave[]` (every package the real run
  saves), per-entry `referencers[]` / `would_delete` / `reason?`, `diff.compiled_in_referencers[]`,
  `would_resave_count`; the real run adds `packages_saved[]`, `packages_failed[]`, `referencers_failed_to_load[]`,
  `compiled_in_referencer_packages[]`. **Behaviour changed:** a referencer that exists on disk but fails to load
  now keeps its redirector (was: deleted anyway, orphaning the reference). No new parameter, no field renamed — no
  protocol bump. **New .cpp/.h files → full build, not Live Coding. Uncompiled as of this entry.**

- **Protocol 14 — `ai_get_awareness` `component_class` (2026-12-04).** `MCPAIRuntimeCommands.cpp`
  `HandleGetAIAwareness` reads an optional `component_class`, resolves it with `FMCPCommonUtils::ResolveClass`
  (short name, `/Script/` path, Blueprint class) and matches the pawn's components with `IsA`; an unresolved class →
  `class_not_loaded`, a non-`UActorComponent` class → `unsupported_class`; the answer echoes the resolved
  `component_class` path. Without the parameter the original "CombatAwareness" class-name substring match is unchanged.
  `MCPEditorState::PluginProtocol` = 14 (header comment + constant). **Header change → full build, not Live Coding.
  Uncompiled as of this entry.**

- **`pie_tooltip_show` reports the pinned window position on the first show too (GAP-132 follow-up, 2026-12-03).**
  On the tooltip window's first show per launch `SWindow::ShowWindow` re-centres it on screen for a frame, and the
  answer reported that; `MCPPieTooltip_Hold.cpp` now applies the engine's own interactive-tooltip pin
  (`CalculatePopupWindowPosition(…, ToolTip)` → `MoveWindowTo`) before answering. Answer shape unchanged; no
  protocol change. **.cpp body only (Live Coding-safe). Uncompiled as of this entry.**

- **Protocol 13 — `mcp_rename()` / `UMCPPythonLibrary::RenameObjectChecked` (GAP-133, 2026-12-03).** A rename
  inside the object's outer that refuses a taken name — also one a DELETED actor still holds until garbage
  collection — instead of `UObject::Rename`'s fatal "Renaming an object on top of an existing object" (which closed
  the editor from `obj.rename()` in editor Python). Validates object + name, reports the holder (live / destroyed),
  probes with `REN_Test`, then renames with Python's flags. `MCPPythonRunner.cpp` pre-defines `mcp_rename(obj,
  new_name)` (raises `RuntimeError`). `PluginProtocol` = 13. **UFUNCTION added → full build, not Live Coding.
  Uncompiled as of this entry.**

- **Protocol 12 — UMG tooltips in PIE (GAP-132, 2026-12-03).** New `Public/Commands/MCPPieTooltip.h`,
  `Private/Commands/MCPPieTooltip{,_Read,_Hold,_Capture}.cpp` + `_Internal.h`; routed in `MCPBridge.cpp`.
  `pie_tooltip_read`: UMG + Slate tooltip (never builds a `ToolTipWidgetDelegate` tooltip), the tooltip a resting
  cursor would get (UpdateTooltip's walk replayed at the widget centre), visibility / enabled / geometry / subtree.
  `pie_tooltip_show`: the widget's own `IToolTip` in a proxy reporting `IsInteractive() = true` and pinning
  `OnSetInteractiveWindowLocation`, via `FSlateApplication::SpawnToolTip`; held by a core ticker until
  `duration_ms` / `pie_tooltip_hide` / next show / `EndPIE` / `OnPreExit` / engine replacement; closes only a
  tooltip that is still its own. `pie_tooltip_capture`: `TakeScreenshot` of the PIE `SViewport` + the tooltip
  window, composited PNG. `show` / `hide` added to `IsBlockedFromDryRun`. `PluginProtocol` = 12. **New .cpp +
  header changes → full build, not Live Coding. Uncompiled as of this entry.**

- **`pie_window.client_size` is the Slate client area (GAP-131 follow-up, 2026-12-03).** Pass 30
  measured 646×940 for a 640×900 request: `MCPUnattended::DescribePieWindow` reported Win32
  `GetClientRect`, which for UE's self-drawn window is the whole window (3-px border a side + the
  nominal 34-px title bar). Now `client_size` = `SWindow::GetClientSizeInScreen` (the quantity the
  Play settings and `pie_start` sizes mean), new `viewport_size` = `FViewport::GetSizeXY`, new
  `os_client_size` = the old OS rect. The viewport's extra 2 rows (640×902) are engine behaviour
  (title bar laid out at its measured height, sized for 34; `SWindow.cpp:555`), documented, not
  changed. Reporting only — **no protocol bump**. `MCPUnattended.h` comment changed → full build.
  Uncompiled as of this entry.

- **Protocol 11 — `pie_start` window size (GAP-131, 2026-12-03).** New
  `Private/Commands/MCPPieWindowSize.{h,cpp}`: `window_width` / `window_height` parsed in
  `HandleStartPIE` before the session id (both or neither, integers 64-8192, not with
  `in_viewport` → `invalid_argument`); in the deferred start, set on the session's transient copy
  of the Play settings (the net-mode copy, or a fresh CDO duplicate) — never on the CDO. Because
  `EndPlayMap` writes the session's window size/position back into the Play settings CDO and saves
  it (`PlayLevel.cpp:625-660`), the persisted window fields are snapshotted and restored +
  `SaveConfig`'d on `CancelPIE` / `ShutdownPIE`, or before the next `pie_start` when neither fired.
  `MCPUnattended::CreateNonActivatingPieWindowForSession` (new; `...ForClients` delegates to it)
  sizes the unattended window from the session settings. Result: `window_size`,
  `window_size_source`, `window_size_note`. `MCPEditorState::Shutdown` unbinds the delegates.
  `PluginProtocol` = 11. **New .cpp + header changes → full build, not Live Coding. Uncompiled as
  of this entry.** Engine references (5.7, file:line in the `MCPPieWindowSize.cpp` header).

- **Protocol 10 — `editor_gpu_sample` + `editor_perf_snapshot` `last_frame` (GAP-123,
  2026-12-02).** New `Private/Commands/MCPGpuProfile.{h,cpp}`, `MCPGpuProfile_Sampler.cpp`,
  `MCPGpuProfile_Internal.h`, dispatched from `FMCPDiagnosticsCommands` (and the bridge's
  diagnostics branch). One command, `action` start | read | cancel: a sampler on the core ticker
  skips `warmup_frames`, records `frames` engine frames of frame ms (`FApp` current−last),
  game / render / RHI thread ms (`GGameThreadTime` / `GRenderThreadTime` / `GRHIThreadTime`), GPU ms
  (every GPU frame from `FRHIGPUFrameTimeHistory`), draw calls / primitives (`GNumDrawCallsRHI` /
  `GNumPrimitivesDrawnRHI`) and the render resolution (`GPixelRenderCounters`); with
  `pass_breakdown` it switches `r.GPUCsvStatsEnabled` on, runs an `FCsvProfiler` capture of the
  window into `Saved/Profiling/MCPGpuSample/<id>/`, ends it, waits for the file (≤ 20 s) and restores
  the cvar — never touching a capture someone else started. Context at start and end: PIE, RHI,
  viewports (realtime level viewports), vsync / `t.MaxFPS`, shader jobs, PSO precaches, unattended
  throttle, PIE window. One sample at a time (`engine_busy`); the last 8 kept for `read`.
  `editor_perf_snapshot` adds `last_frame` (the same counters for one frame).
  `MCPEditorState::PluginProtocol` = 10. **New .cpp + header changes → full build, not Live
  Coding. Uncompiled as of this entry.** Engine APIs relied on (5.7 source, file:line in the
  `MCPGpuProfile.cpp` header): `GPUProfiler.h:938-977`, `RenderTimer.h:108-117`, `RHIStats.h:70-71`,
  `RenderCounters.h:49`, `DynamicRHI.h:1301`, `CsvProfiler.h:427-456`, `Future.h:256-267`,
  `IConsoleManager.h:736-760`, `ShaderCompiler.h:1156,1307`, `PipelineStateCache.h:224`,
  `EditorViewportClient.h:413,962,1902`, `EditorEngine.h:702`. No `.Build.cs` change (RHI,
  RenderCore, Engine, UnrealEd, Json, Core — all already dependencies).

- **Protocol 9 — `pie_start` net mode (GAP-119, 2026-12-02).** New
  `Private/Commands/MCPPieNetMode.{h,cpp}`: `net_mode` (standalone|listen|client) /
  `num_clients` (1-64) / `single_process` parsed in `HandleStartPIE` (invalid →
  `invalid_argument`); an override becomes a transient copy of the `ULevelEditorPlaySettings`
  CDO with `SetPlayNetMode` / `SetPlayNumberOfClients` / `SetRunUnderOneProcess` applied, passed
  as `FRequestPlaySessionParams::EditorPlaySettings` (the CDO is never written; omitted = null =
  the engine copies the CDO, as before). An override that runs a separate process is refused
  with `asset_dirty` while packages are dirty or the map is untitled (the engine's save prompt
  would block). Result: `net_mode`, `num_clients`, `single_process`, `net_mode_source`,
  `launches_separate_process`, `launch_separate_server_setting`, `net_mode_note`.
  `pie_get_state` (running): `net_mode` {…} from `GetPlayInEditorSessionInfo()`, `worlds[]`,
  `world_targeting`. `MCPUnattended`: `CreateNonActivatingPieWindowForClients` /
  `PlannedPieWindowForClients` (the session's client count; the old functions delegate with the
  Play settings' count). `MCPEditorState::PluginProtocol` = 9. **New .cpp + header changes →
  full build, not Live Coding. Uncompiled as of this entry.** Engine APIs relied on (5.7
  source): `LevelEditorPlaySettings.h:93,373,502-513`, `PlayInEditorDataTypes.h:162,216`,
  `EditorEngine.h:1821`, `FileHelpers.h:435,688`, `UObjectGlobals.h:231,639`,
  `GameInstance.h:362`, `World.h:3911`, `Engine.h:333-460`. No `.Build.cs` change (all in
  UnrealEd / Engine / CoreUObject / Json, already dependencies).

- **`actor_spawn` keeps the class's own root scale / rotation when omitted (GAP-118,
  2026-11-30).** `MCPSceneCommands.cpp` HandleActorSpawn wrote `SetActorScale3D((1,1,1))`
  and `SetActorRotation(zero)` after every spawn, clobbering a constructor-set root
  scale/rotation that SpawnActor had already composed in. Now only a passed `scale` /
  `rotation` is re-applied; `dry_run` reports an omitted part as the CDO root's value with
  `scale_source` / `rotation_source: "class_default"`. Legacy `spawn_actor`
  (`MCPEditorCommands.cpp`) writes scale only when passed. Function bodies only (no header,
  no reflection) — Live Coding-eligible; otherwise takes effect at the consuming project's
  next full build. No protocol bump (omission was already the wire form). Uncompiled as of
  this entry.

- **Protocol 8 — `mcp_widget_rect()` / `UMCPPythonLibrary::GetWidgetGeometry` (GAP-115,
  2026-11-30).** Scripts read UMG widget rects as `get_cached_geometry()` +
  `unreal.SlateLibrary.*` and got zero rects for on-screen widgets. New reflected
  `FMCPWidgetGeometry` USTRUCT + `GetWidgetGeometry(UWidget*)` in `MCPPythonLibrary.h/.cpp`
  read `GetCachedWidget()->GetTickSpaceGeometry()` in C++ and return desktop pixels, PIE
  game-viewport pixels (the inverse of `pie_send_mouse`'s mapping), `laid_out` and a `note`;
  `MCPPythonRunner.cpp` pre-defines `mcp_widget_rect(widget)` over it.
  `MCPEditorState::PluginProtocol` = 8. **New USTRUCT/UFUNCTION (UHT) + header change → full
  build, not Live Coding. Uncompiled as of this entry.** Engine APIs relied on (read in the 5.7
  source): `UWidget::GetCachedWidget()` (public, `UMG_API`), `SWidget::GetTickSpaceGeometry()` /
  `GetDesiredSize()`, `FGeometry::GetLocalSize()` / `GetAbsolutePosition()` /
  `GetAbsoluteSize()` (`FDeprecateVector2DResult` → `FVector2D`), `FSceneViewport::GetSizeXY()`;
  `MCPPieInput::Internal::FindPieViewport` reused from `MCPPieInput_Internal.h`.

- **`bp_set_component_property dry_run` no longer duplicates the template — it killed the
  editor on an existing override template (GAP-103, 2026-11-29).** The copy made by
  `DuplicateObject` kept `RF_InheritableComponentTemplate` with the transient package as
  its outer, and the engine's deferred-initializer path
  (`BlueprintSupport.cpp:2979-2983`) dereferenced `Cast<UClass>(GetOuter())` = null. The
  preview now copies only the leaf property's value into a scratch buffer and applies
  the JSON there; no UObject is constructed. `FMCPCommonUtils::SetObjectProperty`'s
  per-type conversion moved verbatim to the new
  `FMCPCommonUtils::SetPropertyValueFromJson` (new file
  `Private/Commands/MCPCommonUtils_PropertyValue.cpp`; `SetObjectProperty` delegates to
  it). No protocol bump (wire contract unchanged). **Header changed + new `.cpp` → full
  build, not Live Coding. Uncompiled as of this entry.** Engine APIs relied on (all read
  in the 5.7 source): `FDefaultConstructedPropertyElement(const FProperty*)` /
  `GetObjAddress()` (`UObject/UnrealType.h`), `FProperty::CopyCompleteValue(void*, const
  void*)`, `FProperty::ExportTextItem_Direct(FString&, const void*, const void*, UObject*,
  int32)`, `FJsonObjectConverter::JsonValueToUProperty(const TSharedPtr<FJsonValue>&,
  FProperty*, void*, int64, int64)`, `FIntProperty::SetPropertyValue(void*, int32)`; a
  `class FProperty;` forward declaration added to `MCPCommonUtils.h`.

- **Plugin 1.3 / protocol 5 — line-framed wire (the read loop can no longer crash the
  editor), capture refuses a minimized window, component-property dry run, navigation
  queries (2026-11-29, round 5).** Ledger: `docs/BUGS.md` GAP-099 … GAP-102.
  **Uncompiled as of this entry** — every engine API used was read in the 5.7 source
  first. `UnrealMCP.uplugin` Version 4 / VersionName 1.3;
  `MCPEditorState::PluginProtocol` = 5. **`.Build.cs` changed** (new dependency
  `NavigationSystem`), headers changed, four new `.cpp` files → full build, not Live
  Coding. No new UHT types. Compile risks, highest first:
  (1) `MCPNavigationCommands.cpp` — the first use of `NavigationSystem` in the plugin:
  `FNavigationSystem::GetCurrent<UNavigationSystemV1>(UWorld*)`, the public
  `NavDataSet`, `GetDefaultNavDataInstance(FNavigationSystem::DontCreate)`,
  `ProjectPointToNavigation(Point, FNavLocation&, Extent, const ANavigationData*)`
  (two overloads differ in the 4th parameter's pointer type; an `ANavigationData*`
  argument selects the nav-data one), `FPathFindingQuery(nullptr, *NavData, Start,
  End)` (the `const UObject*` constructor), `FindPathSync(Query, Mode)`,
  `ARecastNavMesh::GetNavMeshTilesCount()` through `Cast<ARecastNavMesh>(const
  ANavigationData*)` (both classes are `MinimalAPI`; every member called is
  individually exported or inline), `FBox::IsValid` read as a `uint8` member,
  `FNavDataConfig::{Name, AgentRadius, AgentHeight, DefaultQueryExtent}`;
  (2) `MCPWireFraming.h` — `FUTF8ToTCHAR(const ANSICHAR*, int32)` +
  `FString::ConstructFromPtrSize(const TCHAR*, int32)`, `TArray::RemoveAt(Index,
  Count)`, `Reader->GetErrorMessage()`;
  (3) `MCPServerRunnable.{h,cpp}` rewritten: two members removed
  (`HandleClientConnection`, `ProcessMessage` — dead code that also parsed raw lines),
  two added (`ServeClient(FSocket&)`, `HandleFrame(FSocket&, const TArray<uint8>&)`);
  anonymous-namespace helpers `MakeTransportError` / `SendFrame` and three `const
  double` budgets (names checked unique in the module for unity builds);
  `TryGetObjectField(FStringView, const TSharedPtr<FJsonObject>*&)`;
  (4) `MCPCaptureGameViewportToFile` signature changed (`int32 MinDimension, FIntPoint&
  OutSize, FString& OutProblem`) — defined in `MCPAutomationCommands.cpp`, re-declared in
  `MCPAutomationCommands_PoseCapture.cpp`; `::IsIconic(HWND)`;
  `SWindow::IsWindowMinimized()` (`Widgets/SWindow.h`); `IPlatformFile::MoveFile(To,
  From)`;
  (5) `MCPBlueprintComponentPreview.cpp` — `DuplicateObject<UActorComponent>(Template,
  GetTransientPackage())`, `FProperty::ExportTextItem_Direct(FString&, const void*,
  const void*, UObject*, int32)`, `UObject::IsIn`, `MarkAsGarbage()`;
  (6) `FString::Printf` `%s` arguments that are `cond ? TEXT("…") : TEXT("…")`
  conditionals of different lengths (both decay to `const TCHAR*`); the private header
  `MCPNavigationCommands_Internal.h` included by bare name (resolved through the
  module's `Private/Commands` include path, like `MCPPoseCapture_Internal.h`).
  - **Wire framing (GAP-099).** One JSON object per line, ended by a line feed, both
    directions. New `Private/MCPWireFraming.h` (header-only, pure): `FFrameAccumulator`
    (splits the byte stream at line feeds, each byte scanned once, 16 MB frame limit),
    `ParseFrame` (refuses anything that does not start with `{` and end with `}` BEFORE
    the engine parser sees it, then parses once), `EncodeFrame` (UTF-8, raw CR/LF
    stripped, terminator appended). `FMCPServerRunnable::ServeClient` reads into the
    accumulator and calls `HandleFrame` only for complete frames; nothing else touches
    the JSON parser. An unterminated command gets an explicit `invalid_argument` after
    2 s of silence (with `result.ready/protocol/protocol_mismatch` so an older server's
    boot gate surfaces it); an oversized or malformed frame, or one with no `type`, is
    answered instead of dropped. **Breaking for raw clients:** a command must end in
    `\n`. Replies are now one line (CR/LF layout removed) + `\n`.
  - **`pie_capture_from_pose` (GAP-100).** A drawn frame counts toward verification only
    when the PIE window is not minimized and the game viewport is at least 64 x 64
    (`MCPPoseCapture::MinUsableViewportPixels`); the handler refuses up front when it is
    not; the image is grabbed to `<path>.capturing`, checked (not iconic, client area and
    cropped image ≥ 64 px) and only then moved to the output path. Result gains
    `window_minimized`, `viewport_usable`, `image_size`.
  - **`bp_set_component_property dry_run` (GAP-101).** New
    `Private/Commands/MCPBlueprintComponentPreview.cpp`
    (`MCPBlueprintComponentTemplates::PreviewPropertyWrite`): applies the value to a
    transient duplicate of the effective template and reports before/after; runs before
    `AcquireEditableTemplate`, so no override is created. The command left
    `IsBlockedFromDryRun`.
  - **`navigation_inspect` / `navigation_project_point` / `navigation_find_path`
    (GAP-102).** New `FMCPNavigationCommands` (`Public/Commands/MCPNavigationCommands.h`,
    `Private/Commands/MCPNavigationCommands.cpp` — dispatch, world resolution, inspect —
    and `MCPNavigationCommands_Queries.cpp`, shared helpers in
    `MCPNavigationCommands_Internal.h`), wired in `MCPBridge.{h,cpp}`.
    Read-only; editor world or a running PIE world (the one with nav data that is not a
    network client); never creates nav data.

- **Plugin 1.2 / protocol 4 — pose capture that cannot lie, bounded bridge wait
  (2026-11-29, round 4).** Ledger: `docs/BUGS.md` GAP-097, GAP-098. **Uncompiled as of
  this entry** — every engine API used was read in the 5.7 source first. Compile risks,
  highest first: (1) `World->CachedViewInfoRenderedLastFrame` / `FWorldCachedViewInfo::
  ViewToWorld` (public `UWorld` members, `Engine/World.h:843,1216-1219`) read through a
  `const UWorld*`; (2) the new private header `Commands/MCPPoseCapture_Internal.h`
  included as `"MCPPoseCapture_Internal.h"` (resolved through the module's
  `Private/Commands` include path, like `MCPKinematicsCommands_Internal.h`), with
  `constexpr` tolerances and forward-declared engine classes inside `TWeakObjectPtr`
  members; (3) `MCPCaptureGameViewportToFile` changed from `static` to external linkage
  and re-declared in `MCPAutomationCommands_PoseCapture.cpp`; (4)
  `FlushRenderingCommands()` via `RenderingThread.h` (module `RenderCore`, already a
  dependency); (5) `UMCPBridge::ExecuteCommand` gained a defaulted third parameter
  (header change → full build, not Live Coding); (6) `FConstPlayerControllerIterator` +
  `It->Get()`; `FJsonValue::TryGetNumber(double&)`; `FDelegateHandle::Reset()`;
  `FString::TrimStartInline()`; `if (const TSharedPtr<…> X = …)` conditions.
  `UnrealMCP.uplugin` Version 3 / VersionName 1.2; `MCPEditorState::PluginProtocol` = 4.
  No new UHT types, no `.Build.cs` change.
  - **`pie_capture_from_pose` rewritten (GAP-097).** New files
    `Private/Commands/MCPAutomationCommands_PoseCapture.cpp` (handler + deferred grab),
    `Private/Commands/MCPPoseCapture_Rig.cpp` and `MCPPoseCapture_Internal.h` (pose
    parsing, the per-session rig, rendered-view read-back); the handler left
    `MCPAutomationCommands.cpp`. The pose is parsed from `{x,y,z}` / `{pitch,yaw,roll}`
    objects or 3-number arrays (`ReadTriple`) — the previous
    `GetVectorFromJson` / `GetRotatorFromJson` calls are array-only and turned every
    request into the origin. The rig camera's actor transform and FOV are set explicitly
    and read back. Verification reads `World->CachedViewInfoRenderedLastFrame` (written
    by `UGameViewportClient::Draw`) and needs 3 consecutive matching drawn frames; then
    `FlushRenderingCommands` and the grab. One rig (`MCPPoseCapture::FRig`) per PIE
    session: a tagged camera reused while parked, the game's view target tracked for
    restore, the pose enforced on `OnWorldTickEnd` for as long as the rig holds the view
    (capture and park). Uses the first PIE world with a local player controller.
    Result fields: `requested_pose`, `rendered_pose`, `pose_error`, `pose_verified`,
    `verified_frames`, `viewport_size`, `view_target_reasserted_frames`,
    `view_target_before`, `view_target_was_own_pawn`, `view_was_parked`,
    `view_target_restored_to`, `restored`, `parked`. **Removed:** `pose_enforced`.
  - **`MCPEditorState::ReportCaptureDetails` / `ConsumeCaptureDetails`.** A deferred
    capture hands the bridge a details object; `MCPAwaitScreenshotFile` merges it into
    the success result, or into the error it builds from `ReportCaptureFailure`.
  - **Bounded bridge wait (GAP-098).** `FMCPServerRunnable::Run` reads the wire's
    top-level `wait_budget_ms` and passes it to `UMCPBridge::ExecuteCommand
    (…, double WaitBudgetSeconds = 0.0)`. The wait loop gives up at the budget: a command
    that never started is withdrawn (`engine_busy`, `command_executed:false`); a running
    one is answered `timeout` (`still_running:true`, `waited_ms`, `wait_budget_ms`) and
    marked abandoned. No budget on the wire (an older server) = unbounded, as before.
  - **Game-thread command record.** `MCPEditorState::BeginGameThreadCommand` /
    `EndGameThreadCommand` bracket every handler; `MarkGameThreadCommandAbandoned`,
    `GetGameThreadCommand`, `DescribeGameThreadCommand`. New **busy gate** in
    `ExecuteCommand`: while an abandoned command is still running, every other command
    is refused at once with `engine_busy` + `game_thread_command`. `mcp_status` reports
    `game_thread_command` and `python_in_flight` (`editor_python_run`, or
    `editor_console_exec` with a `py` command). A warning is logged when an abandoned
    command finally returns.

- **Plugin 1.1 / protocol 3 — fixes from the live editor pass (2026-11-29, round 3).**
  Ledger: `docs/BUGS.md` GAP-090..096. **Uncompiled as of this entry** — every engine API
  used was read in the 5.7 source first. Highest compile risk, in order: the new
  UHT-processed `MCPPythonLibrary.h` (first `UBlueprintFunctionLibrary` in the module);
  the `FWorldDelegates::OnWorldTickEnd.AddLambda` + function-local `FPoseCapture` struct
  held by `TSharedRef` in `HandleCaptureFromPose`; `FMinimalViewInfo` /
  `APlayerCameraManager::SetCameraCachePOV` use (new include
  `Camera/PlayerCameraManager.h`); `TMap::RemoveAndCopyValue` with a `TPair` value in
  `MCPEditorState.cpp`.
  `UnrealMCP.uplugin` Version 2 / VersionName 1.1; `MCPEditorState::PluginProtocol` = 3.
  - **Per-session editor-map record (GAP-091).** `MCPEditorState::FPieMapRecord` replaces
    the process-wide `EditorMapBeforePieStart` string (`Get/SetEditorMapBeforePieStart`
    removed): written by every `pie_start`, cleared by `pie_stop` and by `EndPIE`.
    `pie_stop` returns `editor_map_record` (`current` | `other_session` | `none`),
    `editor_map_before_pie_start`, `editor_map_played`. `pie_get_state` reports
    `editor_map_before_pie_start` only for the running session's own record.
  - **`pie_get_state` keeps the session id during PIE start-up (GAP-090).** It no longer
    clears `ActiveSessionId` in the frames between `pie_start` returning and the play
    request being queued (new member `StartRequestedSeconds`).
  - **`pie_capture_from_pose` enforces and verifies the pose (GAP-092).** On
    `FWorldDelegates::OnWorldTickEnd` it re-asserts the capture camera and writes its view
    into the camera cache (`APlayerCameraManager::SetCameraCachePOV`); the grab compares
    the cache with the request and, on mismatch / non-ticking world / PIE gone, writes no
    file and reports via `MCPEditorState::ReportCaptureFailure` → the bridge returns
    `engine_busy` (`MCPAwaitScreenshotFile` consumes it). Deletes a stale output file
    first. New result fields `view_target_before`, `view_target_was_own_pawn`,
    `pose_enforced`.
  - **`editor_modal_dismiss` answers with the settled state (GAP-093).** Waits (≤ 1.5 s)
    for the modal loop to stop or to run for another window (`ModalWindowSerial`); marks
    the modal state inactive at once when it stops. New field `followup_dialog`;
    `dismissed` is false when the pressed button left its dialog open.
  - **New reflected class `UMCPPythonLibrary`** (`Public/MCPPythonLibrary.h`,
    `Private/MCPPythonLibrary.cpp`): `GetPieWorld()`, `SpawnActorInPieWorld()` — exposed
    to Python as `unreal.MCPPythonLibrary`. The Python runner pre-defines
    `mcp_pie_world()` / `mcp_pie_spawn_actor()` in every script's globals (GAP-095).
  - **StateTree transition order (GAP-096).** `st_add_transition` takes `index`
    (`out_of_range` beyond the count) and returns `index` / `transition_count`; new
    `st_move_transition` (`FStateTreeTransitionMgr::MoveTransition`, dry-run capable,
    PIE-blocked); `statetree_read` emits each transition's `index`.
  - New files → a full plugin build (not Live Coding): `MCPPythonLibrary.h/.cpp` (adds a
    UHT-processed header). No `.Build.cs` change.

- **Modal dialogs, explicit saves, PIE-world spawn, nested graphs (2026-11-28, round 2).**
  Ledger: `docs/BUGS.md` GAP-080..089. Uncompiled as of this entry.
  - New `MCPEditorState` (`Public/MCPEditorState.h`, `Private/MCPEditorState.cpp`):
    subscribes to `FSlateApplication::GetOnModalLoopTickEvent()` to describe and dismiss a
    blocking modal dialog; caches the editor's loaded map; reports `protocol` (= 2), `pid`,
    `editor_map`, `modal_dialog` in `mcp_status`; marks an MCP-started PIE session as an
    unattended script for the tick that starts it (no "Blueprint Compilation Errors" prompt).
  - `UMCPBridge::ExecuteCommand`: the server thread polls a dispatched command's future and,
    when a modal dialog has been blocking for 1.5 s, withdraws the command if it had not
    started and returns `engine_modal_dialog`. New server-thread command
    `editor_modal_dismiss`. New error codes `InvalidParams`, `EngineModalDialog`.
  - `asset_save`: refuses a call with no paths; `all_dirty`, `include_maps`, `dry_run`.
    Removed from `IsBlockedFromDryRun`.
  - `asset_fixup_redirectors`: `redirectors_deleted` counts redirectors (was objects);
    in-package redirectors are reported and, with `fix_in_package`, removed via
    `ObjectTools::DeleteRedirector` + a resave of the owning package.
  - `actor_spawn`: `world` (`editor` | `pie`); result carries `world_type`, `pie_running`,
    `net_mode`, `replicates`, and a note for an editor-world spawn made during PIE.
  - `pie_send_keystrokes`: `game_only` (unmaps the matching `FPlayWorldCommands` action for
    one key-down); results report `editor_play_command`.
  - `pie_start`: `fail_on_blueprint_errors`; result carries `editor_map_before`,
    `editor_map`, `map_loaded`, `blueprint_errors`. `pie_get_state`: `editor_map`,
    `editor_map_dirty`, `editor_map_before_pie_start`.
  - `editor_python_run`: `unreal` pre-imported into the script's globals; `session` /
    `reset_session`.
  - Blueprint graphs: `FMCPCommonUtils::FindGraphByName` reaches macro, interface and
    nested (collapsed) graphs; new `GetAllBlueprintGraphs`, `FindGraphByGuid`,
    `FindGraphsByLooseName`. `bp_list_graphs` lists them with `graph_guid` / `category` /
    parent; `bp_inspect` accepts `graph_guid` / `node_guid`; `bp_read` adds `macros[]` /
    `collapsed_graphs[]`.
  - `bp_get_variable_details`: `default_value` is the class-default-object value;
    `description_default`, `default_source`, `defaults_differ`, `cpp_type` added.
- **Property setter, inherited components, Python runner, Slate-level input (2026-11-28).**
  Ledger: `docs/BUGS.md` GAP-072..076. Uncompiled as of this entry.
  - `FMCPCommonUtils::SetObjectProperty` writes `FName`, every numeric width (incl.
    `double`), and `TArray`/`TSet`/`TMap`/`TOptional`. Delegates, interface references and
    `FFieldPath` remain unsupported by design.
  - New `MCPBlueprintComponentTemplates` (`Public/Commands/…h`, `Private/Commands/…cpp`):
    resolves a component name across the Blueprint's own construction script, parent
    Blueprints and native components. `bp_set_component_property` and the dotted form of
    `bp_set_default_value` write an inherited Blueprint component through the child's
    override template (`UInheritableComponentHandler`), never the parent's template.
    `bp_list_components` marks `inherited` / `origin` and lists inherited components.
  - New `MCPPythonRunner`: one implementation behind the new `editor_python_run` command
    and `editor_console_exec`'s `py` verb. `py "<file>.py" [args]` now runs the file.
  - New `MCPPieInput`: `pie_send_keystrokes` injects at the Slate application by default
    (`injection`), keeping the PlayerController path as an option; `pie_send_mouse` gains
    `coordinate_space` (viewport pixels by default), `modifiers`, a one-tick `click`, and
    hardware-shaped pointer events. `FMCPAutomationCommands::HandleSendKeyInput` /
    `HandleSendMouseInput` are now thin delegates.
  - `editor_python_run` added to `IsBlockedFromDryRun` and to the bridge's automation route.
- **Synthesized PIE drag-and-drop (portable.dev#19).** New `MCP.Stream.Drag <nx0>
  <ny0> <nx1> <ny1> [seconds=0.35]` console command drives a viewer drag through the
  same synthesized-Slate path as `MCP.Stream.Tap`: press → per-frame interpolated
  mouse-moves with the left button HELD → release. The held-move stream is what lets
  UMG's `DetectDragIfPressed`/`OnDragDetected`/`OnDrop` machinery fire, so games using
  standard UMG drag-and-drop get working drags with zero extra wiring. Game-thread
  only, one drag at a time; same drawer/pointer-capture hygiene as the tap. Also adds a
  raw touch-phase wire path — `{t:"touch",ph:"s"|"m"|"e",x,y}` (start/move/end) — so a
  real finger drag becomes a real Slate drag once the Portable client ships touch
  phases; ignored outside PIE. `x`/`y` are both required so a malformed descriptor
  never presses at (0,0).
- **Touch-gesture editor camera control (portable.dev#19).** `MCPStreamingCommands`
  handles `emitUIInteraction` camera commands from the phone over the PS2 data
  channel: `look`/`pan`/`dolly` (drag/pinch), `orbit`+`orbitStart` (hold-then-drag
  around a hit-tested pivot), `tap`/`focus` (hit-test select / F-frame), `pie`, and
  `viewres`. Applied to the STREAMED level viewport via
  `GetFirstActiveLevelViewport()` — **not** `GCurrentLevelEditingViewportClient`,
  which is null on an untouched (unfocused) streamed editor and silently no-opped
  every gesture (the "gestures do nothing" RCA). Full reference:
  [`docs/EDITOR-STREAMING.md`](../../../docs/EDITOR-STREAMING.md).
- **Smooth camera integration (AAA feel).** look/pan/dolly no longer apply on packet
  arrival (irregular WebRTC/JS cadence → stutter); they accumulate and a per-frame
  `FTSTicker` bleeds them into the camera with light exponential smoothing (~30ms)
  and redraws every frame while in motion — steady render cadence, not packet cadence.
  Idle → no forced redraw. (`MCPTickCameraSmoothing`.)
- **Phone-aspect editor-window matching (`{t:"viewres",w,h}`), HARDENED.** The reshape
  is `SWindow::Resize` on the same window PS2 captures; applying it INLINE as the
  stream went active deadlocked the encoder (editor hung, no crash dump). Now it is
  never inline: `MCPScheduleViewResGameThread` defers + debounces (~2.5s quiet) and
  **retries until resolved** (`EMCPViewResResult`) — a fresh stream isn't realized at
  the debounce mark, and the old one-shot gave up there (the "wrong res until the
  third reconnect" race). Never during PIE; no-op within 2% aspect tolerance.
- **Full-rate rendering while streaming.** `OnStreamingStarted` disables
  `UEditorPerformanceSettings::bThrottleCPUWhenNotForeground` (restored on stop) so the
  editor keeps ticking/rendering for the phone when the PC window is unfocused.

- **Pixel Streaming 2 control (portable.dev#19 M2).** New
  `Commands/MCPStreamingCommands.(h|cpp)` handler + bridge dispatch:
  `stream_start` {viewer_port?=8890, streamer_port?=8888} sets the PS2 editor
  CVars (Source=LevelEditorViewport, AutoStreamPIE=true,
  UseRemoteSignallingServer=false), configures the embedded signalling server
  (SetViewerPort FIRST — the Windows default is 80 — then SetStreamerPort +
  SetSignallingDomain ws://127.0.0.1) and calls
  IPixelStreaming2EditorModule::StartStreaming(LevelEditorViewport). Async by
  nature (first launch may download the signalling-server bundle) — success
  means `state:"starting"`; idempotent when already streaming. `stream_stop`
  is idempotent; `stream_status` reports {active, viewer_port, streamer_port,
  streamers[]}. Degrades to `feature_disabled` when the PS2 modules are
  unavailable. Both mutators joined the dry-run blocklist; deliberately NOT
  PIE-blocked (AutoStreamPIE hands the stream to the PIE viewport).
- `mcp_status` now embeds `stream: {active, viewer_port, streamers}` read from
  a lock-guarded cache on the bridge (written on the game thread by the
  stream handlers + the editor streamer's OnStreamingStarted/Stopped
  delegates) — the network-thread status path never queries the PS2 modules.
- UnrealMCP now declares a hard dependency on the **PixelStreaming2** plugin
  (uplugin ref + PixelStreaming2Editor/PixelStreaming2/PixelStreaming2Core/
  PixelStreaming2Settings/PixelStreaming2Servers module deps) — this
  force-enables PS2 for host projects that load UnrealMCP; accepted for the
  M2 PoC.

- `asset_textures_import`: optional per-image `settings.lod_group` (TEXTUREGROUP_*)
  and `settings.mip_gen` (TMGS_*) applied post-import alongside sRGB/compression —
  only when sent, so factory defaults (World / FromTextureGroup) otherwise stand.
  Unknown literals warn and fall back. Result entries now report `lod_group` +
  `mip_gen`.
- `physics_material_create` (asset factory): creates a `UPhysicalMaterial` via
  `UPhysicalMaterialFactoryNew` with friction / static friction / restitution
  (validated 0..1) / density, plus optional `friction_combine_mode` /
  `restitution_combine_mode` (Average|Min|Multiply|Max — passing one also sets
  the matching `bOverride*CombineMode` flag, without which the project default
  wins). Auto-saves; `name_collision` on existing path; added to the dry-run
  and PIE blocklists.
- Armed auto-record (`pie_record_arm`/`pie_record_disarm`): while armed, every
  PIE session records itself — capture starts on `PostPIEStarted` (with a
  bounded present-retry, so the opening seconds are never missed) and
  finalizes on PIE end / per-take cap. Takes auto-number `<base>_NN.mp4`;
  arming mid-session latches onto the running session.
- PIE recordings now capture the game audio the player hears: an
  `ISubmixBufferListener` on the PIE audio device's MAIN submix (final mix,
  post-effects) feeds a second AAC-LC 192kbps stereo stream on the same MP4
  sink writer. Video and audio share one timeline (t=0 = recording start);
  audio anchors at its first callback then advances by accumulated sample
  count — gapless and drift-free. >2-channel mixes downmix to stereo;
  `audio:false`, a missing audio device, or an AAC-less system degrade to
  video-only (`result.audio` / `audio_note`), never a failed recording.
- PIE video recording (`pie_record_start`/`stop`/`status`): records the live
  PIE viewport — UMG/HUD composited in — to an H.264 MP4 entirely in-engine
  (FFrameGrabber back-buffer capture at native viewport resolution → dedicated
  encoder thread → Media Foundation sink writer with hardware MFTs, software
  fallback, and encoder-side downscale). PIE-only, one recording at a time,
  hard `max_duration_s` watchdog, auto-finalize on PIE end, frame-drop (never
  game-thread stall) under backpressure. Refused under `-nullrhi`
  (`feature_disabled`) and for `dry_run`. Windows-only.
