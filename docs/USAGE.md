# Usage Guide

The MCP server runs on Bun (TypeScript). It lives at `src/server/` and registers tools through a Zod tool registry (`src/server/src/domains/*.ts` wired up by `register.ts`). The C++ plugin (`src/Plugin/UnrealMCP/`) and the TCP/JSON wire protocol it speaks are unchanged.

How to use the MCP — universal contracts that every tool honors, per-domain operational guidance, and the tool-chain patterns we recommend.

For the *why* (design principles, philosophy, boundaries), see [`ARCHITECTURE.md`](ARCHITECTURE.md).

---

## 1. Universal contracts

Every tool in the MCP honors these. New tools must too.

### 1.1. Response envelope

Every tool returns:

```json
{
  "status": "success" | "error",
  "result": { ... },                  // present on success
  "error": "<human-readable message>", // present on error
  "error_code": "<closed-set code>",   // present on error
  "error_hint": "<imperative remediation>" // present on error when actionable
}
```

`status` semantics are stable: `success` means the operation completed; `error` means it didn't. `error_code` and `error_hint` ship as flat top-level fields (not nested into an `error` object) for wire stability with the legacy `error: <string>` contract — net-add.

Server callers: use the envelope helpers in `src/server/src/bridge/envelope.ts` for the raw string, or the typed `ErrorCode` accessor in `src/server/src/bridge/errors.ts`.

### 1.2. Error code taxonomy (closed set)

| Group | Codes |
|---|---|
| **Identity / lookup** | `asset_not_found`, `class_not_loaded`, `node_not_found`, `actor_not_found`, `variable_not_found`, `pin_not_found`, `function_not_found`, `unknown_tag`, `window_not_found` |
| **Input shape** | `invalid_params`, `invalid_argument`, `invalid_path`, `invalid_pin_type`, `ambiguous_target`, `out_of_range` |
| **Asset state** | `asset_dirty`, `asset_compile_failed`, `asset_locked`, `name_collision` |
| **Capability** | `unsupported_class`, `not_in_pie`, `pie_active`, `editor_not_ready`, `feature_disabled`, `dry_run_unsupported` |
| **Authority / safety** | `would_break_references`, `circular_dependency` |
| **Engine** | `engine_busy`, `engine_modal_dialog`, `live_coding_unavailable`, `compile_in_progress`, `timeout`, `internal` |

`timeout` means an engine-side operation did not complete within its bounded budget; it is environmental, not a caller-input error. Two cases: an editor-viewport screenshot that never rendered a qualifying frame (GAP-007 in `docs/BUGS.md`), and a command that was **still running on the game thread** when its wait budget ran out — `result.still_running: true`, the command was not stopped (§1.13).

`invalid_params` vs `invalid_argument`: `invalid_params` is the **server's** refusal of a call that does not fit the tool's schema — an unknown parameter, a wrong type, a missing required one — raised before anything is sent to the editor (§1.9). `invalid_argument` is a **handler's** rejection of a well-formed call (a value outside a closed set, a mutually exclusive pair). `engine_modal_dialog` means the editor is alive but its game thread is parked in an engine modal dialog (§1.10); `feature_disabled` is also what the server returns when a parameter needs a newer editor plugin than the one loaded (§1.11).

The set is owned by `EMCPErrorCode` in `src/Plugin/UnrealMCP/Source/UnrealMCP/Public/Commands/MCPCommonUtils.h` and mirrored to `src/server/src/bridge/errors.ts` — those two enumerations are the authoritative list (33 codes as of this writing). Adding a code requires updating both ends. One deliberate exception: the PIE lease codes (`pie_busy`, `pie_lease_lost`, `pie_not_holder`, `pie_takeover_failed`) are synthesized server-side by the lease layer and live outside this set — see §2.18.

**Hint quality bar.** An `error_hint` is good if an agent can act on it without further investigation. Tests:
- "did you mean X" hints carry a candidate name list (top three by edit distance where the registry can produce them).
- "must be Y first" hints name the prerequisite tool.
- "valid values are …" hints enumerate the closed set in the message body.

Hints are optional — omit rather than ship filler.

### 1.3. Auto-save

The mutation contract a C++ asset mutator is meant to follow (§3.1) ends in a save:

```
PreEditChange → mutate → PostEditChange → MarkPackageDirty → UEditorAssetLibrary::SaveAsset(path, /*bOnlyIfIsDirty=*/false)
```

**Not every mutator honors it today.** The save is issued by each C++ handler individually — neither the bridge dispatcher nor the Bun server adds one — so whether a change reaches disk depends on the handler. The matrix below is from the handlers' source (2026-11-27). "Saves" means the handler issues an explicit save call on its apply path (a `dry_run` never applies, so never saves); "does not save" means the change is live in the editor but nothing is written to disk until you save it.

| Persistence | Tools |
|---|---|
| **Saves on every successful apply** | Materials: `material_create`, `material_create_instance`, `material_set_property`, `material_add_expression`, `material_delete_expression`, `material_connect`, `material_set_expression_property`, `material_compile`, `material_instance_set_parameter`, `material_reparent_instance`. Widgets: all four `widget_*` mutators. GAS authoring: the `gas_*_create` tools, `gas_ability_set_cooldown`, `gas_ability_set_cost`. IK: every `ik_retarget_*` mutator except `ik_retarget_run_batch`; the anim batch fixups (`anim_anchor_feet_to_floor`, `anim_normalize_z_offset`, `anim_smooth_sequence`). Animation assets: `anim_montage_create` / `_add_section` / `_set_blend`, `anim_notify_remove`, `anim_extract_between_notifies`, `anim_blueprint_create`, `anim_blend_space_create` / `_add_sample` / `_remove_sample`, `anim_sequence_set_property`, `anim_skeleton_add_socket` / `_modify_socket` / `_remove_socket`, `anim_skeletal_mesh_set_section_disabled`. Asset factory (§2.16): all of them, plus `input_add_mapping`. Data assets: `asset_dataasset_create`, `asset_dataasset_set_property`. EQS: `eqs_create`, `eqs_option_add`, `eqs_set_property`. Niagara: `niagara_system_create`, `niagara_emitter_add`, `niagara_emitter_add_renderer`, `niagara_emitter_set_local_space`, `niagara_mesh_renderer_set_mesh`, `niagara_module_add`, `niagara_module_set_input`, `niagara_renderer_set_alignment` / `_set_enabled` / `_set_material` / `_set_material_binding`, `niagara_user_parameter_add`. PCG graphs: `pcg_graph_create`, `pcg_node_add`, `pcg_node_connect`, `pcg_node_set_property`. Static meshes: `mesh_add_socket` / `mesh_modify_socket` / `mesh_remove_socket`, `mesh_set_static_mesh_material`, `mesh_build_bend_chain`, `asset_bake_dynamic_to_static_mesh`. Imports: `asset_textures_import`, `asset_import_font`, `asset_import_audio`, and `asset_import_mesh` (through the import task's own save flag). Blueprints: `bp_set_default_value`, `bp_set_class_replication`, `bp_disconnect_pin`, `bp_remove_component` (the last two compile, then save). Asset CRUD: `asset_duplicate`, `asset_fixup_redirectors`. StateTree: `statetree_create`. Levels: `level_set_gamemode_override` (writes the `.umap`). |
| **Saves unless told not to** (`save`, default `true`) | `mesh_set_collision`, `mesh_set_physics_asset`, `physics_set_body_collision`, `physics_set_constraint_motion`, `editor_build_reflection_captures` (its save is a save-all-dirty: maps and content packages). |
| **Saves only when asked** (default off) | `anim_skeletal_mesh_set_skeleton(save: true)` (the mesh's package only), `bp_compile(save: true)`, `statetree_compile(auto_save: true)`, `actor_set_property(save: true)` (saves the actor's owning package — the `.umap` for a level actor). |
| **Does not save — in memory only** | **Blueprint graph and member authoring:** `bp_add_node`, `bp_add_event_node`, `bp_add_custom_event`, `bp_connect_pins`, `bp_delete_node`, `bp_set_node_property`, `bp_create_variable`, `bp_set_variable_properties`, `bp_delete_variable`, `bp_create_function`, `bp_delete_function`, `bp_rename_function`, `bp_add_function_input` / `_output`, `bp_remove_function_input` / `_output`, `bp_create_dispatcher`. **Other Blueprint mutators:** `bp_create_blueprint` (the new asset exists only in memory), `bp_add_component` and `bp_reparent` (both compile, neither saves), `bp_set_component_property`, `bp_set_component_transform`, `physics_set_properties`, `mesh_set_static_mesh_properties`, `material_apply_to_blueprint`. **Anim Blueprint graphs:** every `anim_state_machine_*` mutator, `anim_node_bind_property`, `bp_set_inner_node_property`, `anim_blueprint_set_skeleton` (compiles, does not save). **Animation assets:** `anim_notify_add`, `anim_montage_set_section_link`. **EQS:** `eqs_test_add`, `eqs_test_remove`, `eqs_option_remove`. **Niagara:** `niagara_emitter_set_enabled`, `niagara_user_parameter_set`, `niagara_user_parameter_remove`, `niagara_scratch_pad_module_add`. **StateTree:** every state / node / transition / binding mutator (`statetree_state_*`, `statetree_node_add` / `_remove` / `_set_property`, `statetree_transition_*`, `statetree_binding_add` / `_remove`). |
| **Not a package save** | Level edits (`actor_spawn`, `actor_delete`, `actor_set_transform`, `material_apply_to_actor`, `pcg_component_add`, `landscape_create_from_heightmap`, `landscape_delete`) change the loaded level and persist only through `level_save` / `level_save_as` (or `asset_save(all_dirty: true)` once the map is dirty — `actor_set_transform` dirties it like a viewport move since GAP-112). `tag_add` / `tag_remove` / `tag_move` write the project's gameplay-tag INI directly. `asset_rename`, `asset_move`, `asset_delete` delegate to `UEditorAssetLibrary` and issue no save call of their own. `ik_retarget_run_batch` delegates to the engine's batch retarget operation and issues no save call of its own. |

Consequences for callers:

- After any tool in the "does not save" row, persist explicitly: `bp_compile(save: true)` for Blueprints, `statetree_compile(auto_save: true)` or `statetree_save` for StateTrees, `asset_save([path, …])` for everything else. Until then the change is lost on editor restart.
- `asset_save(asset_paths)` saves the listed packages. **An empty call saves nothing — it is refused** (`invalid_argument`). Saving every dirty package (maps and content) is a separate, explicit request: `asset_save(all_dirty: true)` — and because that also flushes packages other sessions dirtied (an unsaved level with scratch actors in it, for instance), preview it first with `dry_run: true`, which returns the full list under `result.diff.would_save` and writes nothing. `include_maps: false` limits a blanket save to content packages. (Before GAP-080 an empty list meant "save everything", and a misspelled path parameter was silently dropped — together those wrote an unsaved level to disk.)
- Do not infer a save from `status: success` alone. The tools that take a `save` / `auto_save` flag report the outcome as `saved` in the result; the handlers' own error hints note that `SaveAsset` does not write while PIE is active.

### 1.4. Dry-run

Most mutators accept `dry_run: true` and return `result.diff` instead of applying. Validation parity is the invariant: a passing dry-run implies a passing commit absent races. Only the apply step is skipped.

**`dry_run` is never silently ignored.** A state-changing tool either implements a preview or refuses `dry_run: true` with `error_code = dry_run_unsupported` (nothing applied). The refusal is enforced in two places, and both matter:

- **Server gate** (`src/server/src/registry/dryRunGate.ts`). Tool inputs are plain Zod objects, and Zod drops keys a schema does not declare — so for a tool with no `dry_run` field the flag used to be stripped during validation and the call **applied for real**, without the bridge ever seeing it. Every non-read-only tool that lacks a native `dry_run` field is now wrapped: its schema gains a `dry_run` field described as unsupported, and `dry_run: true` is refused before any bridge traffic. The gate keys on the schema, so it cannot drift from a list.
- **Bridge intercept** (`FMCPCommonUtils::IsBlockedFromDryRun`). The same refusal for callers that speak raw TCP to the plugin, before dispatch.

The unsupported set is **large (~150 tools)** — it is the majority of mutators, not a handful: most `anim_*`, `niagara_*`, `statetree_*` node/binding/property, `pcg_*`, `gas_*`, `ik_retarget_*`, `widget_*`, `level_*`, the asset-factory creators, imports, and most `bp_*` member/function mutators. Don't enumerate from this doc. Ask the tool: `catalog_describe(name).annotations.dryRunUnsupported`. The authoritative lists are `IsBlockedFromDryRun` (C++) and its mirror `DRY_RUN_UNSUPPORTED` (plus `DRY_RUN_UNSUPPORTED_LOCAL` for server-local composites and session tools) in `src/server/src/bridge/gates.ts`. Tests keep the surface honest: `gate-error-parity.test.ts` (C++ list == TS list) and `dry-run-gate.test.ts` (every mutator is native-or-disclosed, never neither; an unsupported tool really refuses; a tool that declares `dry_run` has a C++ handler that reads it).

Tools with a real preview today (~45): the `actor_*` mutators, `asset_delete` / `_rename` / `_move` / `_duplicate` / `_fixup_redirectors`, `bp_add_component`, `bp_remove_component`, `bp_set_component_transform`, `bp_set_component_property`, `bp_connect_pins`, `bp_disconnect_pin`, `bp_delete_node`, `bp_set_node_property`, `bp_create_variable`, `bp_set_variable_properties`, `bp_create_dispatcher`, the material graph mutators, `material_instance_set_parameter`, the `eqs_option_*` / `eqs_test_*` pairs, `statetree_state_add` / `_remove`, `statetree_transition_add` / `_remove`, `anim_notify_add` / `_remove`, `anim_blend_space_add_sample` / `_remove_sample`, `anim_skeleton_add_socket`, `anim_skeletal_mesh_set_skeleton`, `landscape_create_from_heightmap`, `landscape_delete`, `fab_add_to_project` (server-local; its `dry_run` **defaults to true**, §2.25), `fab_remote_download` (`dry_run` **defaults to true**, §2.25.1), the `mesh_*_socket` trio, `mesh_build_bend_chain`, `mesh_set_collision`, and `tag_add` / `_remove` / `_move`.

**Diff shapes per subsystem.**

| Subsystem | Shape |
|---|---|
| Asset CRUD | `created[]`, `deleted[]`, `renamed[{from, to}]`, `moved[{from, to}]` |
| BP authoring | `nodes_added[]`, `nodes_removed[]`, `connections_added[]`, `connections_removed[]`, `properties_changed[{node, prop, before, after}]`; components: `components_added[]` / `components_updated[]` (`bp_add_component`: `{name, requested_name?, class, is_scene_component, parent_component?, parent_origin?}`), `components_removed[]` (`bp_remove_component`) |
| Material | `expressions_added[]`, `expressions_removed[]`, `connections_changed[]`, `parameters_changed[{name, before, after}]` |
| Animation | `montage_sections[]`, `notifies[]`, `blend_space_samples[]` |
| StateTree / EQS | `states[]`, `transitions[]`, `properties[]` |
| Tag registry | `added[]`, `removed[]`, `moved[]`, `references_affected[]` |
| Scene | `actors_added[]`, `actors_removed[]`, `transforms_changed[]` |
| Other | generic `changes[{path, before, after}]` |

### 1.5. Naming conventions (domain-first canonical)

Every tool follows `{domain}_{verb}(_{modifier})?`. Inspection verbs: `_brief`, `_query`, `_inspect`, `_list`, `_get`, `_read`. Mutation verbs: `_set`, `_add`, `_remove`, `_create`, `_delete`, `_compose`.

Domain prefixes in active use: `actor_`, `bp_`, `material_`, `niagara_`, `anim_`, `widget_`, `statetree_`, `eqs_`, `tag_`, `gas_`, `ik_rig_`, `ik_retarget_`, `asset_`, `editor_`, `pie_`, `class_`, `enum_`, `ai_`, `input_`, `struct_`, `datatable_`, `dataasset_`, `mpc_`, `scene_`, `level_`, `project_`, `pcg_`, `kinematics_`, `landscape_`, `foliage_`.

There is one canonical agent-facing surface: every tool has exactly one name, and for the vast majority of tools the wire name == the tool name == the C++ handler key. The legacy alias map (`ResolveCanonicalCommand`) and the sibling tool registrations were deleted in the naming migration — no open-ended back-compat alias layer remains. Two bounded, test-enforced exceptions to the strict identity exist: an enumerated set of per-tool `command:` overrides where the tool name diverges from the wire/handler key (the 18 `statetree_* → st_*` state/node/transition/binding tools, §2.12, plus `bp_add_node → add_blueprint_node`), and a conservative parameter-alias map (`src/server/src/registry/aliases.ts`) that normalizes a few documented param synonyms (Blueprint identifier, material/asset path — see §2.1) onto the canonical key before dispatch. Both are pinned by `test/gate-error-parity.test.ts` and `test/aliases.test.ts`. Use canonical tool names exclusively.

Lint: `bun run lint:names` (exit code 0 = clean, 1 = violations).

### 1.6. Pagination & cursors

Any tool whose unbounded result could exceed ~1000 entries paginates by default. Pass `cursor` + `limit` (default 200, max 1000). Stable sort by canonical key (path / name) keeps pagination deterministic across calls. A response carries `next_cursor` while more remains — pass it back as `cursor`; its absence means the listing is complete. Paginated today: `class_query`, `asset_references`, `asset_list`, `asset_datatable_read` (and `bp_inspect` via `max_nodes` / `offset`).

Tail tokens (`since_seq` on `editor_read_logs`, etc.) are opaque cookies — agents must not parse them.

### 1.7. Observability

Single sequenced log stream at `MCP_Unified.log`. GLog + PIE + compile + MCP lifecycle interleaved chronologically. Don't fragment it.

For runtime log read, use `editor_read_logs(category=…, since_seq=…)` — server-side filter, opaque tail-token cursor. The log file is located via the `UNREAL_PROJECT_ROOT` environment variable (the host project root containing `Saved/Logs/`); when unset, `editor_read_logs` returns a structured error naming the variable.

### 1.8. Editor-boot readiness gate

The plugin's TCP listener binds during editor subsystem init — long before the editor is interactive — so "the socket accepts" never means "the editor is ready." Dispatching into that window used to crash editor startup; both layers now gate on a real readiness signal:

- The bridge answers a cheap **`mcp_status`** command synchronously on the network thread (`{ready, phase, pie_active}`) and refuses every other command except `ping` with `error_code: editor_not_ready` until `FEditorDelegates::OnEditorInitialized` fires. The refusal happens before any game-thread dispatch.
- The MCP server polls `mcp_status` before dispatching real commands: a call made while the editor is booting **pends** (up to ~120 s) and then proceeds. Readiness is sticky-cached and re-armed on disconnect, so an editor restart is handled transparently.

Net effect: after an editor relaunch, just issue your command — no manual delay or log-scrape needed. Call `mcp_status` directly to check boot state on demand; it and `ping` are the only calls safe to issue during init.

`mcp_status` is the one call that is answered whatever the game thread is doing. Its result: `ready`, `phase`, `pie_active`, `live_coding_in_progress`, `stream`, and — plugin protocol 2+ — `protocol` (plugin feature level, §1.11), `pid`, `editor_map` (package path of the map loaded in the editor, §2.18) and `modal_dialog` (§1.10); plugin protocol 4+ — `game_thread_command` and `python_in_flight` (§1.13). Plugin protocol 6+ — `unattended` {enabled, source, throttle, frame_rate} (§1.15).

### 1.9. Parameters are validated strictly — an unknown parameter is an error

**Every tool call is checked against the tool's registry schema, and a parameter the schema does not declare is a hard error — it is never dropped.** This holds for every tool, at every nesting level (a stray key inside a vector or a per-item spec counts), and through all three ways to call a tool: directly, through `catalog_call`, and from `code_run`.

```json
// asset_save { "asset_path": "/Game/Foo" }      ← the real key is asset_paths
{ "status": "error", "error_code": "invalid_params",
  "error": "Unknown parameter for tool 'asset_save': 'asset_path' — did you mean 'asset_paths'? Valid parameters: asset_paths, all_dirty, include_maps, dry_run. The call was rejected.",
  "error_hint": "Nothing was sent to the editor. Call catalog_describe with this tool's name for its exact parameters.",
  "result": { "tool": "asset_save",
              "unknown_params": [{ "path": "asset_path", "suggestions": ["asset_paths"] }],
              "valid_params": ["asset_paths", "all_dirty", "include_maps", "dry_run"] } }
```

- The error names each unknown key by its dotted path (`images[1].setings`), up to three closest declared keys by edit distance, and the full valid set.
- A **type mismatch** (`asset_paths: "/Game/Foo"` where an array is required) and a **missing required parameter** fail the same way, with `result.issues[]`.
- **Nothing reaches the editor** when validation fails; a direct call additionally sets the MCP protocol's `isError` flag.
- Declared synonyms still work: the parameter aliases of §2.1 (`blueprint_path` / `blueprint_name` / `bp_path`, `path` for `asset_path` / `material_path`) are part of each tool's schema.
- Why it is a hard error: a tool's defaults are chosen for a caller that *meant* to omit an argument. A caller whose argument was misspelled did not — and when the default is broad ("no paths given"), the call does something the caller never asked for. `asset_save {asset_path: …}` used to save every dirty package for exactly this reason.

**No tool reads "act on everything" out of a missing argument.** Where a tool can act on one thing or on all of them, "all" is its own explicit parameter:

| Tool | One | All (must be asked for) |
|---|---|---|
| `asset_save` | `asset_paths: [...]` | `all_dirty: true` (+ `dry_run` to preview) |
| `asset_fixup_redirectors` | `directory_path: "/Game/Sub"` (required) | `directory_path: "/Game/"` — typed deliberately |
| `physics_set_body_collision` | `body_names: [...]` | `all_bodies: true` |

Audited and left alone because they already name their target or cannot widen: every `*_delete` / `*_remove` tool requires its identifier; `bp_compile`, `material_compile` and `statetree_compile` require the asset; `level_save` saves the one open level; `anim_state_machine_transition_remove` with no selector resolves to "transition not found" and `physics_set_constraint_motion` with none is refused (`invalid_argument`) — neither widens to "all". Two with a default that is broad but harmless: `editor_content_browser_refresh` (rescans `/Game`, changes no asset) and `editor_build_reflection_captures` (documented: its `save` is a save-all-dirty — pass `save: false` to bake without writing). One to scope by hand: `bp_delete_node` without `function_name` searches every graph for the node id, and ids repeat across graphs — pass the graph.

*For tool authors.* A tool's `input` is a closed `z.object`. A tool that legitimately takes arbitrary keys — a property bag forwarded to the engine — must declare that in the schema; there is no implicit leniency: `z.record(z.string(), z.unknown())` for a free-form map, `.passthrough()` on an object for "these keys plus anything else", `z.unknown()` for an opaque value. The validator is `src/server/src/registry/validate.ts`; `test/strict-params.test.ts` sweeps every registered tool.

### 1.10. Engine modal dialogs — "alive but blocked" is not "down"

An engine **modal dialog** (a message box, a save prompt, "Blueprint Compilation Errors") runs its own loop on the editor's game thread until someone answers it. While it is up, no command can run. The harness makes that state visible and recoverable instead of looking like a dead editor:

- **`mcp_status`** still answers, with `result.modal_dialog: { active: true, title, text, buttons: ["Play in Editor", "Cancel"], blocked_for_ms }` (`{ active: false }` otherwise). `text` is the dialog's visible text (capped at 4000 characters); `buttons` are its labelled buttons in order.
- **Any other tool** called while a dialog blocks returns, after ~1.5 s, `error_code: engine_modal_dialog` with the same `modal_dialog` block in `result` and `command_executed`: `false` = the command was withdrawn and never ran — safe to retry once the dialog is gone; `true` = the dialog opened *while* the command was running, so its outcome depends on the dialog's answer — read back the state before retrying.
- **`editor_modal_dismiss`** closes it. Pass exactly one of `button: "<label>"` (case-insensitive), `button_index: <n>` (position in `modal_dialog.buttons`), or `close: true` (the window's X — the dialog's cancel/default outcome). It returns `{dismissed, title, pressed, followup_dialog, modal_dialog}`, and answers only once the press has been **processed** (it waits for the dialog's own loop to settle — about 0.2 s, 1.5 s at most): `modal_dialog` is the state *after* the press — `{active: false}` when the dialog is gone, or the dialog now blocking, with `followup_dialog: true` when that is a different one (a second dialog can follow). `dismissed` is `true` only when the dialog you acted on is gone; a button that leaves its dialog open returns `dismissed: false` with a `message`. `mcp_status` agrees immediately afterwards. With nothing blocking it returns `dismissed: false`. It works during boot too.
- **`GET /status`** (the plain-HTTP liveness surface) reports `blocked: { reason: "modal_dialog" | "unresponsive", sinceMs, title?, text?, buttons? }` and `meta.blocked` while the editor is alive but not serving; `phase` keeps its last value and `ready` / `editorUp` stay `true`. `reason: "unresponsive"` covers a bridge that accepts connections but does not answer (a long-running command, a hang) and a refused connection while the editor's process still exists. `phase: "down"` now means the process is gone or was never seen.
- **Which editor `GET /status` describes:** `editor: { pid, sinceMs }` (present when the editor is not down and the plugin reports its pid) names the editor process; `sinceMs` is when this server first got an answer from it. The answer never describes a process that no longer exists - a stopped, crashed or killed editor reads `phase: "down"` on the next request, not at the next 5 s probe (GAP-141). After stop + launch, wait for `phase: "interactive"` **and** an `editor.pid` other than the one you stopped (or `editor.sinceMs` later than your launch); a new editor is noticed up to ~7 s after it starts answering.

Choosing a button is a decision with consequences — read `text` first. `close: true` is the conservative choice.

Two dialogs never appear for MCP-initiated work in the first place: prompts raised *inside* a command (the bridge runs every command as an unattended script, so the engine takes each prompt's default), and the **"Blueprint Compilation Errors"** prompt at PIE start (§2.18, "Blueprints with compile errors") — `pie_start` lists the errored Blueprints instead.

How it works, for maintainers: `FSlateApplication::AddModalWindow` broadcasts `GetOnModalLoopTickEvent()` on every iteration of the modal loop — the one hook that still fires on the game thread. `MCPEditorState` (plugin) subscribes to it, keeps a lock-protected description of the active modal window, and services dismissal requests from inside the loop (`SButton::SimulateClick` / `SWindow::RequestDestroyWindow`). The bridge's single server thread no longer waits unconditionally for a dispatched command: it polls, and when the modal loop has been ticking for 1.5 s it withdraws the command (if it had not started) and returns — which is what keeps `mcp_status` and `editor_modal_dismiss` answerable.

### 1.11. Server and plugin are deployed separately — plugin protocol level

The MCP server restarts in a second; the plugin changes only when the consuming project rebuilds it. A new server therefore routinely talks to an older plugin binary, and a parameter the old binary has never heard of would simply be ignored by it. So the plugin reports a feature level — `mcp_status.result.protocol` (absent = 1) — and **a parameter that changes what happens is refused with `feature_disabled` when the loaded plugin is too old**, before anything is sent: `actor_spawn world:"pie"`, `pie_send_keystrokes game_only`, `pie_start fail_on_blueprint_errors`, `editor_python_run session`, `bp_inspect graph_guid` / `node_guid`, `asset_save dry_run` / `include_maps:false`, `editor_modal_dismiss` (all level 2); `statetree_transition_add index` (level 3); `pie_capture_from_pose` as a whole (level 4 — every earlier binary read the pose as the world origin and reported success, §2.18); the `navigation_*` tools (level 5 — an older binary does not know the commands, §2.24); `editor_set_unattended` and `pie_capture_from_pose render:"offscreen"|"window"` / `width` / `height` / `require_ui` (level 6 — unattended mode, §1.15); `pie_start net_mode` / `num_clients` / `single_process` (level 9 — an older binary plays the Play settings' net mode, §2.18); `editor_gpu_sample` as a whole (level 10 — an older binary does not know the command, §2.17); `pie_start window_width` / `window_height` (level 11 — an older binary opens the Play settings' window size, §2.18); the `pie_tooltip_*` tools as a whole (level 12 — an older binary does not know the commands, §2.18 **Tooltips**); `ai_get_awareness component_class` (level 14 — an older binary ignores it and reads the `CombatAwareness` name match, §2.19); `anim_skeletal_mesh_set_skeleton` as a whole (level 15 — an older binary does not know the command, §2.7); `landscape_create_from_heightmap` and `landscape_delete` as a whole (level 16 — an older binary does not know the commands, §2.22); `pie_send_mouse` / `pie_send_keystrokes` `pie_instance` (level 17 — an older binary ignores it and sends to the first PIE world with a viewport, §2.18 **Net mode**). `editor_perf_snapshot` `last_frame` (level 10) only adds reporting and is not checked. Level 5 is also the **wire framing** level (§1.14): below it the server refuses any command that could crash the old plugin's read loop. `bp_set_component_property dry_run` needs level 5 too but is not checked by the server — an older binary refuses it itself (`dry_run_unsupported`). Level 7 is the same kind: `mesh_set_collision` without `shape` (a trace-flag-only change) and its `dry_run`, and `pie_send_mouse event_type:"wheel"` — an older binary refuses each itself (`Missing required param: shape` / `dry_run_unsupported` / `Invalid event_type`), nothing applied. `pie_stop restore_editor_map` degrades instead of refusing: PIE is still stopped, and the restore is skipped with the reason when the plugin is below level 3 (§2.18). Parameters that only add reporting need no check. Authors: bump `MCPEditorState::PluginProtocol` and add a `PLUGIN_PROTOCOL` entry (`src/server/src/domains/_shared.ts`) when a command gains such a parameter, and guard the tool with `pluginTooOld`.

### 1.12. Driving the harness from a shell (Git Bash, scripts, curl)

**Content paths in Git Bash — arguments AND environment variables.** Git Bash / MSYS2 rewrites anything that *looks like* a POSIX path before a native Windows program (bun, powershell, curl, python) receives it. An Unreal content path looks exactly like one, so `/Game/Maps/Arena` silently arrives as `C:/Program Files/Git/Game/Maps/Arena` — and the callee reports a missing asset. The same happens to `/Script/…`, `/Engine/…`, and to `--key=/Game/…`. **It happens to the values of environment variables too**: `MAP=/Game/Maps/Arena python run.py` delivers `MAP=C:/Program Files/Git/Game/Maps/Arena`.

- **This repo's bash wrappers handle both for you** (`scripts/*.sh`, `tests/run.sh`, the `/neo4j` skill's `neo4j.sh`), by one rule (`scripts/_msys-args.sh`): a value naming an *existing* filesystem path is converted to Windows form explicitly — every argument (`-Project /c/Projects/MyGame`), and the path-valued variables the wrappers forward (`UNREAL_ENGINE_ROOT`, `UNREAL_PROJECT_ROOT`, `UE_MCP_TEST_PROJECT`) — everything else is forwarded untouched, and MSYS's automatic rewriting is switched off, for arguments and environment, for the wrapped program. So `MAP=/Game/Maps/Arena tests/run.sh …` reaches pytest unchanged. One consequence: any *other* environment variable holding a POSIX-form filesystem path (`MY_OUT=/c/tmp/out`) is no longer converted for you behind a wrapper — give it in Windows form (`MY_OUT="$(cygpath -w /c/tmp/out)"`); a wrapper of your own can source `_msys-args.sh` and call `msys_native_env MY_OUT`.
- **For anything you type yourself** — raw `curl` against `http://127.0.0.1:8765`, `bun src/server/scripts/bridge-call.ts`, a one-off `bun -e`, a script you launch with `VAR=/Game/… python …` — switch the rewriting off on that command:

  | Variable | Honoured by | Turns off rewriting of |
  |---|---|---|
  | `MSYS_NO_PATHCONV=1` | Git for Windows (Git Bash) only | arguments **and** environment values |
  | `MSYS2_ARG_CONV_EXCL='*'` | MSYS2 (and Git for Windows) | arguments only |
  | `MSYS2_ENV_CONV_EXCL='*'` | MSYS2 and Git for Windows | environment values only (`'MAP;UE_'` = only names with those prefixes) |

  ```bash
  MSYS_NO_PATHCONV=1 bun src/server/scripts/bridge-call.ts asset_list '{"path":"/Game/Maps"}'
  MSYS_NO_PATHCONV=1 curl -s http://127.0.0.1:8765/status
  MSYS_NO_PATHCONV=1 MAP=/Game/Maps/Arena python my_scenario.py          # Git Bash
  MSYS2_ARG_CONV_EXCL='*' MSYS2_ENV_CONV_EXCL='*' MAP=/Game/Maps/Arena python my_scenario.py   # MSYS2
  ```

  With the conversion off, real filesystem arguments and variables must already be in Windows form (`cygpath -w /c/dir`), and `cmd.exe //c` style escapes stop working (write `/c`). `PATH` (and `HOME`/`TMP`/`TEMP`, which MSYS always translates itself) are unaffected by all three. A JSON body that *starts* with `{` is not rewritten, but a bare `/Game/…` argument, a `key=/Game/…` pair or a `/Game/…` variable value is — when a path "does not exist" and you are in Git Bash, suspect this first. PowerShell and cmd are unaffected.

**Starting the server.** `scripts/run-server.{sh,ps1}` runs it in the foreground. `scripts/start-server.{sh,ps1}` starts it **detached**, with stdout+stderr in a log file, and returns once the port is listening:

| `start-server.sh` | `start-server.ps1` | Effect |
|---|---|---|
| `--log <file>` | `-LogFile <file>` | Log file, new on each start. Default `<repo>/tmp/mcp-server.log`. |
| `--keep-logs <n>` | `-KeepLogs <n>` | Before a start, the previous non-empty log is renamed to `<name>.<yyyyMMdd-HHmmss>.log` (its last write time) and the newest `n` of those are kept (default 10; `0` = overwrite, keep none). The server's watchdog lines for an earlier run - "engine bridge unreachable", "alive but has not answered" - are in those files. |
| `--restart` (`--force`, `-f`) | `-Restart` | Stop whatever listens on the port first. Without it, an existing listener means "already up" (exit 0). |
| `--timeout <s>` | `-TimeoutSec <s>` | How long to wait for the port (default 60). |
| | `-ServerCommand <cmd>` | Command the detached shell runs from the repo root (default `bun run mcp`). |

Exit 0 = a server is listening; 1 = it did not come up (the log tail is printed). The port is `UNREAL_MCP_PORT` (default 8765); the server inherits the caller's environment (`UNREAL_PROJECT_ROOT`, `UNREAL_ENGINE_ROOT`, …). A consuming project's own start/restart wrapper should call this rather than backgrounding `run-server.sh` itself: on Windows, `nohup run-server.sh > log 2>&1 &` launched from a package script (`bun run mcp:start`) leaves the server holding the caller's output pipe, so `bun run mcp:start | tail` — or an agent harness capturing the command's output — never returns ([`BUGS.md` GAP-079](BUGS.md)).

### 1.13. Every command has a wait budget — "busy" is not "down"

A command runs on the editor's **game thread**, and nothing can interrupt code running there. The bridge has a single thread of its own that hands the command over and waits for the result. That wait is bounded, so one slow command cannot make the whole editor unreachable:

- **The budget.** Every wire message carries a top-level `wait_budget_ms` (next to `type` / `params`; set by the server, not a tool parameter): the command's receive timeout minus 2.5 s — **27.5 s** by default, **297.5 s** for the long-running set (`asset_import_mesh`, `asset_textures_import`, `asset_save`, `asset_fixup_redirectors`, `asset_bake_dynamic_to_static_mesh`, `asset_list`, `material_get_available`, `material_read`, `material_read_instance`, `material_instance_set_parameter`, `material_reparent_instance`, `pie_start`, `pie_stop`), and whatever `timeout_ms` says for `editor_python_run` (default 60 s).
- **When it runs out,** the caller is answered and the bridge goes back to accepting connections:
  - `error_code: engine_busy`, `result.command_executed: false` — the game thread never picked the command up (a long hitch, a blocking load, a debugger break). It was withdrawn: **safe to retry.**
  - `error_code: timeout`, `result.command_executed: true`, `result.still_running: true` — the command **is still running** and will finish (or not) on its own. Its result is discarded. **Do not blindly retry** — read back the state it was changing.
  Both carry `waited_ms` and `wait_budget_ms`.
- **While a timed-out command is still running,** every other tool is refused **at once** with `engine_busy`, `result.command_executed: false` and `result.game_thread_command: { command, running_for_ms, abandoned: true, python }` — it is not queued behind the running one. The editor itself is frozen for that time (the game thread is busy), so this is "wait", not "restart".
- **`mcp_status`** is still answered, and reports `game_thread_command` (`null`, or the same object for whatever the game thread is running for the bridge right now) and `python_in_flight`. Poll it until `game_thread_command` is `null`, then carry on. The editor log records `'<command>' returned after N s … result was discarded` when it ends.
- The PIE lease is not affected: its keep-alive reads the same status and treats "alive but busy" as neither "editor down" nor "PIE ended". The same holds **before** the budget runs out: while the bridge is still serving one of the server's commands (a long `editor_python_run`), nothing else is answered, and the keep-alive does not probe at all — it counts as "busy" (GAP-117).

Needs plugin protocol 4. Against an older plugin the key is ignored: the caller still gets the server's own `engine_busy` when its receive timer fires, but the bridge stays stuck until the command ends, and `mcp_status` with it.

Which commands can realistically run into the budget, and which of them still have only the default: `docs/BUGS.md` GAP-098.

### 1.14. Wire framing between server and plugin — one JSON object per line

The MCP server and the editor plugin talk over TCP on `127.0.0.1:55557`, one connection per command. From **plugin protocol 5** both directions are explicitly framed:

> **One frame = one UTF-8 JSON object on a single line, ended by one line feed (`\n`, byte `0x0A`).**

- **A receiver buffers until the line feed arrives, then decodes and parses exactly once.** Nothing is ever parsed from a partial buffer. This is not a nicety: the engine's JSON reader is not safe on truncated text — it reads the character after a backslash without checking for the end of the buffer and **asserts, which is a fatal error for the whole editor**. Up to protocol 4 the plugin re-parsed its buffer after every 8191-byte read ("read until it parses"), and a command whose read happened to end on a JSON backslash (`\n`, `\"`, `\\` inside a string — any multi-line Python source has hundreds) killed the editor ([`BUGS.md` GAP-099](BUGS.md)).
- **The terminator is unambiguous** because a JSON string cannot contain a raw line feed (it is written as the two characters `\` `n`). The server sends compact JSON (`JSON.stringify`); the plugin strips the layout line breaks its pretty-printing writer puts *between* tokens before appending the terminator. Blank lines are ignored.
- **Limits.** A command frame is at most **16 MB**; the server refuses a larger one before sending (`invalid_argument`, "was NOT sent"), and the plugin answers one that arrives anyway with `invalid_argument` and closes. Put large data in a file and pass the path (`editor_python_run file`). The server gives up on a reply that passes 512 MB without completing.
- **A malformed line** (not an object, invalid JSON, no `type`) is answered with an `invalid_argument` envelope — never silently dropped, never handed to the engine parser unless it starts with `{` and ends with `}`.
- Multi-megabyte commands are written with back-pressure handling on the server side (a Bun socket does not queue what the kernel would not take), so a large payload is no longer at risk of being cut short.

**Mixed versions** (server and plugin are deployed separately, §1.11). The server learns the plugin's level from every `mcp_status` reply:

| Server | Plugin | What happens |
|---|---|---|
| new | 5+ | Line framing both ways. |
| new | ≤ 4 | Works as before for ordinary commands (the trailing line feed is whitespace to the old plugin; its unterminated, pretty-printed replies are still read). **A command that could hit the crash is refused before it is sent** — `feature_disabled`, "was NOT sent": any command whose encoded frame is longer than 8191 bytes **and** contains a backslash (i.e. any JSON escape). The level is re-read first, so the refusal lifts by itself once the rebuilt plugin is running. Until then keep such a command small — for Python, `editor_python_run file:` instead of `source:`. A long command with no escapes at all is still sent. |
| old | 5+ | The old server does not terminate its commands. The plugin waits 2 s for the rest of the line, then answers `invalid_argument` — *"Unterminated command … this editor plugin speaks bridge protocol 5"* — and closes; nothing is run. (The error envelope also carries `result.ready: true` so the old server's boot gate lets its real command through to receive that error, instead of reporting "editor still initializing" for two minutes.) **Restart the MCP server after rebuilding the plugin.** |

**Anything that talks to `:55557` directly must append `"\n"` to the JSON it sends.** This repo's own raw clients do (`src/server/scripts/bridge-call.ts`, `bridge-batch.ts`, the test harnesses' bridge clients, the server's readiness probe); a script of your own that writes `JSON.stringify({type, params})` with no terminator gets the "Unterminated command" error from a protocol-5 plugin. The line feed is harmless to an older plugin, so adding it is always safe. Replies can be read as before ("read until it parses") or, better, up to the line feed.

Code: `src/server/src/bridge/framing.ts` (encode, reply decoder, the old-plugin risk check), `Private/MCPWireFraming.h` (accumulator, guarded parse, reply encoder), `Private/MCPServerRunnable.cpp` (the socket loop). Tests: `src/server/test/framing.test.ts`.

### 1.15. Unattended mode — a verification pass while the owner keeps working

An editor verification pass can run with the editor **minimized or on another virtual desktop** while the owner uses the machine. Three things used to make that impossible: the editor throttles itself to 3 frames per second in the background, the PIE window comes up in front and takes the focus, and a capture needs a visible window. Unattended mode (plugin protocol 6) addresses each; nothing about it is written to the user's editor settings.

**Turning it on.** Any of:

- `UNREAL_MCP_UNATTENDED=1` (also `true` / `yes` / `on`) in the environment of whatever launches the editor — the plugin reads it at startup;
- the editor command-line switch `-MCPUnattended`;
- `scripts/launch-editor.ps1 -Unattended` / `launch-editor.sh -Unattended` (sets both; refuses `-Focus`);
- at run time, `editor_set_unattended {enabled: true}` (and `false` to turn it off) — no relaunch.

`mcp_status` and `pie_get_state` report `unattended.enabled` and `unattended.source` (`env` / `command_line` / `tool` / `off`).

**1. No background throttle.** The engine drops the editor to 3 frames per second when it is not the foreground application and "Use Less CPU when in Background" is on — **and, whatever that setting says, when every editor window is minimized** (`UEditorEngine::ShouldThrottleCPUUsage`; a per-project `bThrottleCPUWhenNotForeground=False` does not cover the minimized case). At 3 fps every per-frame system distorts (a 0.333 s frame: AI aim one giant step stale, physics, timers). The plugin registers the engine's own opt-out (`UEditorEngine::ShouldDisableCPUThrottlingDelegates`) that returns true **while unattended mode is on, or while a PIE session started by `pie_start` is running** — the second case holds whether or not the mode is on, so a harness-started session is never throttled. No setting is changed, so nothing needs restoring.

Verify it, don't assume it — `mcp_status` / `pie_get_state` carry a per-frame snapshot:

| Field | Meaning |
|---|---|
| `unattended.throttle.throttled` | the editor is at its 3 fps background rate right now (`ShouldThrottleCPUUsage()`, harness opt-out included) |
| `…harness_override_active`, `…override_reason` | the opt-out is returning true; `unattended_mode` or `pie_started_by_harness` |
| `…engine_would_throttle` | what the engine would do without the harness (not foreground, no focus, and the setting on or every window minimized) |
| `…setting_throttle_cpu_when_not_foreground`, `…app_foreground`, `…app_has_focus`, `…all_windows_minimized` | the inputs |
| `unattended.frame_rate` | `{fps, avg_frame_ms, max_frame_ms, frames, window_seconds, pie_active, sampled_ms_ago}` measured over the last 2 s of engine frames |

The snapshot is taken once per engine frame on the game thread and read by the network thread, so it describes the last frame (`sampled_ms_ago`); before the first frame both blocks are `null`.

**2. A PIE window that never takes the foreground.** With unattended mode on, `pie_start` creates the PIE window itself and hands it to the engine (`FRequestPlaySessionParams::CustomPIEWindow`): shown **without activation**, not focused, and placed **at the bottom of the z-order**, at the Play settings' new-window size (or `pie_start`'s `window_width`/`window_height`, §2.18). The engine's own PIE window is added with activation and brought to the front. `pie_start` reports `pie_window`: `harness_non_activating`, `engine_default` (mode off), `engine_default_multi_client` (mode on but several PIE clients are configured — every instance would share the one custom window, so the engine's windows are used) or `level_viewport` (`in_viewport`). `pie_get_state.pie_window` reports the window: `{exists, created_by_harness, minimized, cloaked, foreground, client_size, viewport_size, os_client_size}` (`cloaked` = on another virtual desktop). The three sizes differ because UE draws its own window border (3 px a side) and title bar: `client_size` is the **Slate client area** — the same quantity as the Play settings' new-window size and `pie_start`'s `window_width`/`window_height`; `viewport_size` is the game viewport's **rendered pixels** (what a screenshot measures; the engine lays the title bar out at its measured height but sized the window for a nominal 34 px, so the viewport can be a few pixels taller than `client_size` — 2 px measured in UE 5.7, identical for the engine's own PIE windows); `os_client_size` is the Win32 client rect = the **whole window** (`client_size` + 6 × 40 at 100% DPI). Binaries before this change (no `os_client_size`) reported the OS rect under `client_size` (GAP-131). The window can be minimized or moved to another desktop afterwards; the session keeps running at full rate. When the editor *is* the active application at `pie_start`, the engine still moves keyboard focus into the new game viewport (`FSlateApplication::RegisterGameViewport` does that only while the application is active) — within the editor, never across applications.

**3. Captures without a visible window.** `pie_capture_from_pose` `render: "auto"` (the default) renders **offscreen** when the PIE window is minimized, cloaked or too small (§2.18 *Render paths*): the same player view, post-processing and HUD canvas, but **not the Slate/UMG layer** (`ui_layer_included: false`). Pass `require_ui: true` when the UI matters — the call is then refused instead.

**Focus audit (what can still bring a window forward).**

| Place | Unattended mode |
|---|---|
| `scripts/launch-editor.ps1 -Focus` (`SetForegroundWindow`) | refused together with `-Unattended`; off by default anyway |
| The engine's PIE window (`AddWindow` with activation + `BringToFront`) | replaced by the harness's non-activating window (single client) |
| `FSlateApplication::RegisterGameViewport` → native `SetWindowFocus` | engine behaviour, only while the editor is the active application |
| PIE start `SetAllUserFocusToGameViewport`, `pie_send_keystrokes focus_viewport` | Slate keyboard focus between widgets — never activates an OS window |
| The Pixel Streaming tap path (`BringToFront` of the streamed viewport window) | skipped |
| `editor_modal_dismiss`, the MCP server, `start-server.ps1` (hidden window) | do not activate windows |
| The editor's main window at launch | **engine behaviour, not changed**: shown with activation on first show |

**Input that needs a visible window.** `pie_send_mouse` in `viewport` / `window` space is hit-tested against on-screen Slate window geometry, which skips a minimized window — so with the PIE window minimized it is refused (`engine_busy`, `requires_visible_window: true`, nothing sent) instead of clicking whatever editor window lies under the point. The window need not be focused, in front or on the current desktop. `pie_send_keystrokes` and `pie_inject_input_action` work with the window minimized.

Code: `Private/MCPUnattended.{h,cpp}` (switch, throttle opt-out, snapshot, PIE window), `Private/Commands/MCPPoseCapture_Offscreen.cpp` (offscreen render). Bugs: [`BUGS.md`](BUGS.md) GAP-105 … GAP-107.

---

## 2. Per-domain guidance

### 2.1. Blueprint authoring (`bp_*`)

**Authoring sequence:**

```
bp_create_blueprint(parent_class=…)
  → bp_create_variable / bp_add_component        (declare state)
  → bp_create_function                            (declare graphs)
  → bp_add_node / bp_add_event_node              (populate graphs)
  → bp_connect_pins                              (wire)
  → bp_set_node_property / bp_set_default_value  (configure)
  → bp_compile(save=true)                         (verify + write to disk)
```

**Nothing in that chain saves until the last step.** `bp_create_blueprint` creates the asset in memory only, and the component / variable / function / node / pin tools edit the in-memory Blueprint without writing the package (§1.3 has the full list). `bp_compile` saves only when called with `save: true` — it then reports `saved` in the result, and a failed compile is never saved; without the flag, follow up with `asset_save([bp_path])`. The Blueprint mutators that do save on their own are `bp_set_default_value`, `bp_set_class_replication`, `bp_disconnect_pin`, and `bp_remove_component`.

**Component management:**

- `bp_add_component`, `bp_list_components`, `bp_remove_component(reparent_children=true)` — invariants: removal with `reparent_children=false` and existing children returns `would_break_references`.
- **`bp_add_component` contract.** Recompiles, does **not** save. `dry_run: true` runs every validation and returns `diff.components_added[]` (or `components_updated[]`) plus `would_create_construction_script` / `would_compile` / `would_save: false`, changing nothing (`component_properties` are not validated by a dry run — on commit a bad entry lands in `property_errors` without failing the add). A re-add with an existing name **of the same class** updates that component in place (`updated: true`); a different class is `name_collision`. A name that collides with a variable, function or inherited component is disambiguated by the engine (`Foo` → `Foo1`) — the result's `component_name` is the real one and `requested_name` echoes yours. `parent_component` may name one of the Blueprint's own components, a parent Blueprint's, or a native component of the parent class (by member name, e.g. `Mesh`, or subobject name); `parent_origin` reports which (`blueprint` / `inherited_blueprint` / `native`). Only scene components can be nested. Omitted `location` / `rotation` / `scale` leave the template's defaults (or, on update, its current values) untouched.
- **`bp_add_component` refusals** (all structured, nothing changed): an **orphaned** Blueprint — parent class unresolved, `bp_get_parent_class` → `orphaned: true` — is `unsupported_class` (restore the parent first; `bp_reparent` also refuses an orphan); a Blueprint with no generated class, or one that is not Actor-based (ActorComponent / AnimInstance / UserWidget / UObject children, interfaces, macro and function libraries), is `unsupported_class`; an abstract, deprecated or "Within" component class is `unsupported_class`; an unknown class is `class_not_loaded`; an illegal `component_name` is `invalid_argument`; a non-scene component given a parent, or a non-scene parent, is `invalid_argument`; re-parenting a component under itself or its own descendant is `circular_dependency`. An Actor Blueprint that merely lacks a construction script gets one created (as the engine does on load) and the result says `created_construction_script: true`. If the Blueprint fails to compile **after** the component was added, the reply is `asset_compile_failed` with `component_applied: true` and the compiler `errors[]` — do not re-add; fix and `bp_compile`. Why each guard exists: [`BUGS.md`](BUGS.md) → "`bp_add_component` engine preconditions".
- `bp_set_component_transform` supports `dry_run` (`diff.properties_changed[]`, one entry per transform field).
- **`bp_set_component_property` reaches inherited components.** `component_name` resolves in this order: the Blueprint's **own** construction-script component → a component declared by a **parent Blueprint** → a **native** (C++) component of the parent class (by member-variable name such as `CharacterMovement`, else by subobject name). Where the value is written depends on which:
  - *own* — the component's template, as before (`origin: "blueprint"`).
  - *inherited from a parent Blueprint* — the child's **override template**. A child Blueprint never edits its parent's template (that would change the parent and every sibling); the engine keeps a per-child copy keyed to the parent's component, created on the first edit, and that copy is what this tool writes — the same thing the Blueprint editor does when you change an inherited component's default. The result carries `origin: "inherited_blueprint"` and `created_override: true` on the write that created the copy. The parent Blueprint is not modified or dirtied. A write that fails on a freshly created override removes it again.
  - *native* — the component instance on **this Blueprint's class defaults** (`origin: "native"`); the C++ class and other Blueprints are unaffected.

  **`dry_run: true` previews the write and changes nothing** — no override is created, the Blueprint is not dirtied. The path is walked on the template (reading only), the property's **value** is copied into a scratch buffer and the value is applied to that buffer by the real setter's per-type conversion (so the property path and the value's type are validated) — no object is constructed, so the preview is safe on Blueprint-class components and on existing override templates (GAP-103: the first version duplicated the template and that crashed the editor for an override template). The result says where the write would land and what it would do:

  | Field | Meaning |
  |---|---|
  | `origin`, `inherited` | `blueprint` / `inherited_blueprint` / `native`, as on the real call |
  | `has_override` | inherited Blueprint component: this Blueprint already holds its own override template |
  | `would_create_override` | the real call would create that override (inherited, none yet) — it does so even when the value would not change |
  | `write_target` | `own_template` / `override_template` / `class_default_component` |
  | `before`, `after` | the property now and after the write, as Unreal export text (`1.000000`, `(X=1.0,Y=2.0,Z=3.0)`, an object path) |
  | `would_change` | `before != after` |
  | `diff.properties_changed[]` | `{node, prop, before, after}` — empty when nothing would change; `diff.would_change` / `diff.would_create_override` repeat the flags |
  | `template_path` | the template the write would land on — the same object the real call reports as `template_path`. When an override would be created it is the predicted override path in **this** Blueprint's generated class (`<BP>_C:<name>`, as the engine names it) |
  | `source_template_path` | the template the component's defaults are read from today — for an inherited component without an override, the ancestor's template, which the write never touches (GAP-110) |

  A write that would fail is `invalid_argument`, exactly as the real call would be. One case cannot be previewed and is refused: a dotted path that descends into an object **outside** the template — a referenced asset (`StaticMesh.SomeProperty`). The real call would change that shared asset, not this Blueprint's component defaults. Needs plugin protocol 5 (an older binary answers `dry_run_unsupported`).

  The tool does not recompile or save: call `bp_compile` so placed instances and child Blueprints pick the value up, and save (§1.3). `bp_set_default_value` with a dotted `Component.Property` path uses the same resolution (it has no dry run). `bp_set_component_transform`, `physics_set_*`, `mesh_set_static_mesh_properties` and the material-on-Blueprint tools still address **own** components only.
- **`bp_list_components`** lists all three kinds (`include_inherited: false` restores own-only). Each entry has `inherited` (bool) and `origin` (`blueprint` / `inherited_blueprint` / `native`); inherited entries add `owner_class`, Blueprint-inherited ones add `has_override` (does this Blueprint already hold its own override?), native ones add `object_name`. `count` is the total, with `own_count` / `inherited_count` alongside.
- Physics components: `physics_set_properties`, `physics_set_body_collision`.
- Static-mesh component properties: `mesh_set_static_mesh_properties`.

**Property value types (the shared reflective setter).** `bp_add_component.component_properties`, `bp_set_component_property`, the dotted-component form of `bp_set_default_value`, `widget_set_property` and `pcg_node_set_property` all write through one setter (`FMCPCommonUtils::SetObjectProperty`; its per-type conversion is `SetPropertyValueFromJson`, which the `bp_set_component_property` dry run applies to a scratch value). A dotted path (`BodyInstance.CollisionProfileName`) walks structs and sub-objects to the leaf.

| Property type | JSON value | Notes |
|---|---|---|
| `bool` | `true` / `false` | |
| `int32`, `float`, `double`, `int8/16/64`, `uint8/16/32/64` | number | `double` is the type of every Blueprint-declared "Float" variable |
| `FString` | string | |
| `FName` | string; `null` → `None` | at most 1023 characters |
| `FText` | string, or `{"string": "…"}` | stored culture-invariant |
| enum (`enum class` or `TEnumAsByte`) | value name (`"Player0"` or `"EAutoReceiveInput::Player0"`) or number | an unknown name is refused; a number is not range-checked |
| struct | JSON object keyed by the struct's field names (merges — omitted fields keep their value), **or** a UE export-text string (`"(X=1,Y=2,Z=3)"`) | a JSON **array** (`[1,2,3]`) is not accepted for a vector |
| object / class reference (`UObject*`, `TSubclassOf`, `TSoftObjectPtr`, `TSoftClassPtr`) | asset or class path string (`"/Game/Meshes/SM_Cube.SM_Cube"`, Blueprint classes end in `_C`); `null` / `""` / `"None"` clears | the asset must exist and be class-compatible |
| `TArray`, `TSet` | JSON array | **replaces** the whole container |
| `TMap` | JSON object (key → value) | **replaces** the whole container |
| `TOptional` | the inner value | |

**Not settable** through this setter: delegates (single and multicast), interface references (`TScriptInterface`), `FFieldPath`. The error is `Unsupported property type: <Class>`.

The other reflective writers are separate code paths with their own conventions: `actor_set_property` and `asset_dataasset_set_property` take the same JSON shapes (plus array `append`/`insert`/`remove` actions on data assets); `anim_sequence_set_property`, `eqs_set_property` and `statetree_node_set_property` take UE **export-text** values (`"(X=1,Y=2,Z=3)"`, enum element names, asset paths) — an FName there is just the bare string.

**Function signatures:** `bp_add_function_input` / `bp_add_function_output(function_name, param_name, param_type, is_array?)` add a parameter (`param_type`: bool, int, float, string, vector, …); `bp_remove_function_input` / `bp_remove_function_output(function_name, param_name)` remove one — an output is removed from every FunctionResult node, so all return points keep one signature. In memory only (§1.3).

**Pin operations:**

- `bp_connect_pins(source_node_id, source_pin_name, target_node_id, target_pin_name)`
- `bp_disconnect_pin(node_id, pin_name, target=...)` — no `target` breaks every link on the pin; `target_node_id` + `target_pin_name` severs a single peer.

**CallFunction nodes (`bp_add_node node_type=CallFunction`):** the function is resolved by name across four layers (first hit wins): explicit `target_class`; explicit `target_blueprint` (cross-BP call); the BP's own/inherited functions; then a hardcoded common set — `Actor`/`Pawn`/`Character`/`Controller`/`PlayerController`/`AnimInstance`/`CharacterMovementComponent` and `UKismetSystemLibrary`/`UKismetMathLibrary`/`UGameplayStatics`. Those resolve **without** `target_class`. **Any other library** (a plugin's `U…FunctionLibrary`, `UKismetArrayLibrary`, etc.) **must pass `target_class`** (bare name, UE-prefixed, or `/Script/...` path) — there is no global function-name search (it would risk wrong-overload matches), so omitting it fails node creation. See [`BUGS.md` GAP-022](BUGS.md).

**Event nodes:** `bp_add_event_node(event_name)` — common: `ReceiveBeginPlay`, `ReceiveTick`. Returns `function_not_found` with the common list in `error_hint` if the name isn't a recognized event.

**Pin defaults:** route through `bp_set_node_property` for nested pin trees, or `bp_set_default_value` for top-level inputs.

**Inner-node property writes:** `bp_set_inner_node_property` for reflection-based property writes against nested anim-graph node bindings and similar embedded structs.

**Reparenting:** `bp_reparent(bp_path, new_parent_class)` — recompiles the Blueprint but does not save it; persist with `bp_compile(save=true)` or `asset_save`.

**Parameter alias:** every BP tool accepts `bp_path` (canonical) or `blueprint_name` / `blueprint_path` (legacy). Net-add.

### 2.2. Blueprint inspection

Multi-resolution rung:

| Resolution | Tool | Returns |
|---|---|---|
| Counts only | `bp_brief` | `parent_class` (path, or `null` when orphaned), `orphaned`, `variables_count`, `functions_count`, `components_count`, `graphs[]`, `blueprint_type`, `has_scs` |
| Full structure | `bp_read` | Complete BP dump (variables, functions, components, graphs, nodes, pins) |
| Graph analysis | `bp_inspect(graph_name \| graph_guid \| node_guid)` | Per-graph node + connection topology — any graph at any depth (see **Collapsed and macro graphs**) |
| Per-variable | `bp_get_variable_details(var_name)` | Type, replication, metadata flags, and the defaults: `default_value` = the **effective** value on the class default object (what an instance starts with; what `bp_set_default_value` writes), `description_default` = the literal on the variable's declaration, `default_source` (`cdo` \| `description`), `defaults_differ`, `cpp_type` |
| Per-function | `bp_get_function_details(function_name)` | Parameter list, return type, BP-callable flags |
| Parent | `bp_get_parent_class` | `parent_class` (path), `parent_class_name`, `generated_class`, `orphaned` — all four always present. An **orphaned** Blueprint (parent asset renamed/removed, or the parent's C++ module not loaded) returns `parent_class: null`, `parent_class_name: null`, `orphaned: true` |
| Components only | `bp_list_components(include_inherited=true)` | Flat list with `parent_component` / `child_count` per entry, own **and inherited** — each entry marked `inherited` + `origin` (§2.1) |
| Cross-references | `bp_function_references(direction=callers|callees)` | Symmetric row shape: `counterpart_function`, `blueprint_path`, `graph_name`, `node_id`, `node_name`. Inbound iterates loaded BPs only (`scanned_loaded_blueprints_only=true` in response) |
| Node pins | `bp_list_node_pins(node_id)` | Pin names + types + directions |
| Graphs | `bp_list_graphs` | Every graph the BP owns, at any depth: event graph, functions, **macros**, interface graphs, **collapsed sub-graphs**, state machines. Each with `name`, `graph_guid`, `category`, and for nested graphs `parent_graph` / `parent_node_guid` |

**Collapsed and macro graphs.** A collapsed node ("Collapse Nodes" in the Blueprint editor) keeps its nodes in a graph of its own, nested inside the graph the node sits in; a macro is a graph in the Blueprint's macro list. Neither is a function, and neither is in the event graph's node list — the collapsed node appears there as a single `K2Node_Composite`.

- `bp_list_graphs` lists them (`category: "collapsed"` / `"macro"`), nested ones with `parent_graph`, `parent_graph_guid`, `parent_node`, `parent_node_guid`, `parent_node_title`. `bp_read` adds `macros[]` and `collapsed_graphs[]` summaries.
- `bp_inspect` opens one three ways: `graph_name` (exact, as listed); `graph_guid` (from the listing); or `node_guid` — the `node_guid` of the collapsed node itself, or of a macro-instance node, opens the graph it contains. In any `bp_inspect` output a node that contains a graph carries `bound_graph`, `bound_graph_guid`, `bound_graph_kind` (`subgraph` \| `macro`) and `bound_graph_node_count`, so you can descend level by level.
- Names are not unique and not tidy: a collapsed graph is named after its node's title and can end in whitespace, and two collapsed nodes in different graphs can share a name. An exact `graph_name` match wins; otherwise a name that matches after trimming and ignoring case is accepted **when it is unique**; when several graphs match, the call fails with `ambiguous_target` and a `candidates[]` list (`name`, `graph_guid`, `parent_graph`) — use `graph_guid`.
- The same resolution applies to every tool that takes a graph name (`bp_list_node_pins`, `bp_add_node`, `bp_connect_pins`, `bp_delete_node`, `bp_set_node_property`), so nodes inside a collapsed graph are editable too.

**Node-id round-trip contract (GAP-066):** every read that enumerates graph nodes
(`bp_read`, `bp_inspect`/`analyze_blueprint_graph`, `bp_get_function_details`,
`bp_list_node_pins`) emits, per node, a **`node_id`** field (and a stable
**`node_guid`**). That `node_id` is the EXACT string the mutation tools
(`bp_connect_pins`, `bp_delete_node`, `bp_set_node_property`, `bp_disconnect_pin`)
accept as their `source_node_id` / `target_node_id` / `node_id` param — copy it
straight through, no GUID lookup needed. (The human-readable `title`, e.g.
"Transform (Modify) Bone", is also accepted as a node id when it uniquely identifies
one node in the graph; ambiguous titles are refused.) The `name` field mirrors
`node_id` for back-compat — prefer `node_id`.

### 2.3. Reflection (`class_*`, `enum_*`)

Read-only — never dirties packages.

| Tool | Purpose |
|---|---|
| `class_query` | Find UClasses by `name_pattern` + `parent` + `recursive` + `include_hidden`. Paginated. Distinguishes loaded vs. unloaded. |
| `class_inspect(class_name, include=['properties'|'functions'|'hierarchy'])` | Unified per-class introspection. Defaults to `['properties']` for back-compat with legacy `get_class_properties`. Honors `include_inherited`. |
| `enum_inspect` | UEnum members: `name`, `display_name`, `value`, `tooltip`, `is_hidden`. Reports `cpp_form` (enum_class / namespaced / regular) and `is_user_defined`. Excludes `_MAX` sentinel. |
| `reflection_class_properties` | Legacy UPROPERTY reflection — subsumed by `class_inspect`. Kept as alias. With `include_inherited: true` on a Blueprint class it also lists the parent Blueprints' variables (`declared_in` names the owner) — the read for a variable `bp_get_variable_details` refuses as `variable_not_found` because the child does not declare it. |

**Class names:** `class_inspect`, `reflection_class_properties` and `class_query`'s `parent` accept native forms (`Pawn`, `APawn`, `/Script/Engine.Pawn`) and Blueprint classes (`/Game/Dir/BP_Foo.BP_Foo_C`, `/Game/Dir/BP_Foo`, `BP_Foo_C`, `BP_Foo`; an unloaded Blueprint is loaded). Before GAP-111 a Blueprint class answered `class_not_loaded` even when loaded.

**Constraints:** hidden / HideDropDown / Deprecated / NewerVersionExists classes filtered from `class_query` unless `include_hidden=true`. Unbounded results paginate (default 200, max 1000).

### 2.4. Scene & Level (`scene_*`, `actor_*`, `level_*`, `project_*`)

**Orient sequence:** `project_context` → `level_inspect` → `scene_brief` → `actor_inspect` (drill-in).

| Tool | Returns |
|---|---|
| `project_context` | `name`, `engine_version`, `plugins[]`, `modules[]`, `default_map`, `settings_paths[]` |
| `level_inspect` | `name`, `path`, `world_type`, `persistent_level{path, actor_count}`, `world_settings`, `sublevels[]` (with `is_loaded`/`should_be_loaded` per entry), `sublevel_count`, `sublevels_loaded`, `sublevels_unloaded` |
| `scene_brief` | `total_actors`, `by_class{class: count}` (sorted descending), `distinct_classes[]`, `skipped_sublevels[]` |
| `actor_inspect` | `name`, `class`, `label`, `folder_path`, `transform`, `tags`, `mobility`, `components[]` (flat with `attach_parent`/`attach_socket`), `key_properties` |
| `actor_get_in_level` | Every actor in the current level — `name`, `label`, `class`, `transform` per entry |

**`key_properties` curation per class family** (documented in `EmitActorKeyProperties`):

- `AStaticMeshActor` → `static_mesh`, `num_materials`
- `ASkeletalMeshActor` → `skeletal_mesh`, `anim_class`
- `APawn` → `controller`, `controller_class`
- `ACharacter` (also APawn keys) → `max_walk_speed`, `jump_z_velocity`, `gravity_scale`
- `ACameraActor` → `fov`, `aspect_ratio`, `constrain_aspect_ratio`
- `ALight` → `light_intensity`, `light_color {r,g,b,a}`, `light_affects_world`

Multiple-family inheritance merges all contributions into one `key_properties` object.

**Querying actors:** `actor_query` — six AND-composed filter axes:

| Filter | Behavior |
|---|---|
| `name_pattern` | Case-insensitive substring on `GetName()` OR `GetActorLabel()` |
| `class` | UClass path (script / asset with `_C` suffix / short name with `A`-prefix fallback). `direct_only=true` skips `IsA` recursion |
| `tag` | String or array; multi-tag matches ALL |
| `label` | Exact case-insensitive match on editor folder path |
| `bbox` | `FBox` containment on actor location (not bounds intersection) |
| `distance_from` | Origin `{x,y,z}` + radius (cm) |

Iterates already-loaded sublevels only — reports `skipped_sublevels[]` so the caller can decide whether to stream.

**Spawning:** `actor_spawn(class, transform, name?, tags?, folder_path?, scale?, world?)`. Validates UClass loadability up front. **Pawns do NOT auto-possess** — wire the Controller separately.

**Optional-transform contract (GAP-118).** Every transform part is an optional override; an omitted one is never filled with a default on the way to the editor (the server leaves it out of the wire payload):
- `location` omitted → the world origin (plus the class's own root offset, which SpawnActor always composes in).
- `rotation` omitted → the class's own root rotation (zero for most classes). Passed → applied as the actor rotation.
- `scale` omitted → **the class's own root scale** — a class whose constructor sets its root to `(1,1,0.5)` spawns at `(1,1,0.5)`. Passed → replaces it as the actor scale (pass `(1,1,1)` explicitly to flatten a class default).
- `dry_run` reports an omitted part as the class default with `rotation_source` / `scale_source: "class_default"`; the value is included when the class has a native root component, absent when a Blueprint construction script creates the root.
- The same holds for `spawn_blueprint_actor` (never writes a scale) and the legacy `spawn_actor`; `actor_set_transform` and `bp_set_component_transform` change only the parts you pass.
- Plugin binaries built before this fix write `(1,1,1)` / zero rotation for an omitted part — against one, pass the class's scale explicitly.

`world` says which world the actor goes into, and the result always reports `world`, `world_type` and `pie_running`:

- `world: "editor"` (**default**) — the level open in the editor, **even while PIE is running**. The running game is a separate copy of the level and never sees that actor. When PIE is running and you did not pass `world`, the result carries a `note` saying exactly that — a spawn during PIE no longer lands in the editor level unannounced.
- `world: "pie"` — the running game world. Requires PIE (`not_in_pie` otherwise). The actor is destroyed when PIE ends.
- **Networked PIE.** With `"pie"` the actor is spawned in the world that has **authority**: the standalone world, or the listen-server / dedicated-server world when PIE runs several players in one process. `net_mode` (`standalone` \| `listen_server` \| `dedicated_server`) and `replicates` are in the result: an actor whose class does not replicate exists on the server only, and the `note` says so. Client worlds are never targeted. If the server runs as a **separate process** (Play settings: "Run Under One Process" off), this editor hosts only client worlds and `world: "pie"` is refused with `feature_disabled` — a client-side spawn would be a local-only actor the game's authority does not know about.
- `actor_query` / `actor_inspect` / `actor_delete` still read the editor world; read PIE-world actors with `pie_query`.

**Other scene tools:**
- `actor_set_transform`, `actor_delete`, `find_actors_by_name` (legacy parallel to `actor_query(name_pattern=…)` — kept as an alias-map exemption since the two have different semantic shape)
- `mesh_get_actor_material_info` — per-actor material assignments
- `actor_set_property(name, property, value, save?)` — reflection write of any edit-exposed UPROPERTY on a placed actor via a dotted path (e.g. `DirectionalLightComponent.Intensity`); visible live but NOT saved to the .umap unless `save=true`. Supports dry_run.
- `actor_spawn_physics` — server-side composite: builds a throwaway Blueprint (StaticMesh + physics + optional `[R,G,B(,A)]` color), compiles it, then spawns it. PIE-blocked like its constituent commands.

**Mesh asset tools (`mesh_*`)** — operate on the mesh *asset*, not a placed actor:

- `mesh_get_bounds(static_mesh_path)` — read-only LOCAL-space bounds of a `UStaticMesh` (`local_bounds{origin, box_extent, sphere_radius}`, `box_min`/`box_max`, `size`) — the asset-space counterpart to `actor_inspect`'s per-component `world_bounds`. Engine content allowed; works during PIE (GAP-109).
- `mesh_get_collision(asset_path)` / `mesh_set_collision(asset_path, shape?, collision_trace_flag?, …, dry_run?)` — read / author collision on a `UStaticMesh` (headless Static Mesh Editor → Collision menu + Collision Complexity). Two independent changes, at least one required (a call with neither is `invalid_argument`): `shape` ∈ `box|sphere|capsule|kdop10_x/y/z|kdop18|kdop26|convex|none` replaces the simple collision (`replace_existing=true` by default; `false` stacks; convex takes `hull_count`/`max_hull_verts`/`hull_precision`); `collision_trace_flag` ∈ `default|simple_and_complex|simple_as_complex|complex_as_simple` sets the body-setup complexity and rebuilds the cooked physics data (invalidate + recook, components using the mesh recreate their physics state, mesh `PostEditChange`). **To change only the complexity, omit `shape`** — the authored simple collision is kept exactly as it is (`geometry: "kept"`, GAP-113; before that `shape` was required and its default `replace_existing` replaced the authored hull). `dry_run: true` validates everything and returns `diff {before, after, changes[{path, before, after}], geometry, would_save}` over the trace flag and the box/sphere/capsule/convex counts (an auto-convex `after.convex_count` is `null` — the decomposition decides it — with `convex_count_max`); nothing is changed. The applied result reports the same counts after the change, plus `before`. Saves unless `save: false` (the package is dirtied either way). Engine content refused; both PIE-blocked (`pie_active` — the read too: the engine's collision getters refuse during PIE, GAP-109). Trace-flag-only and `dry_run` need plugin protocol 7.
- **Static-mesh socket CRUD:** `mesh_list_sockets` (resolve by asset path OR by a level actor's StaticMeshComponent — the actor path additionally returns each socket's resolved world transform; works during PIE, GAP-109) → `mesh_add_socket` / `mesh_modify_socket` / `mesh_remove_socket` (dry_run-able; PIE-blocked; engine content refused). Sockets are the scale-proof home for muzzle/attach/grip points — `GetSocketTransform` composes the relative transform with the component's live world transform *including scale*, killing the "hand-tuned offset × hold-fit scale" class of bug. Skeletal-mesh sockets are the `anim_skeleton_*_socket` family (§2.7).
- `mesh_set_physics_asset(path, physics_asset)` — repoint a `USkeletalMesh`'s PhysicsAsset (`""` clears the binding). PIE-blocked.
- `mesh_build_bend_chain(path, num_bones?, axis?, base_fraction?, segment_ratio?, …)` — heavyweight procedural re-skinner: (re)builds a Root→tip bone chain up one axis of a skeletal mesh and re-skins every vertex to it by position (smooth two-bone joint blends, segments shortening toward the tip) so the mesh can bend. Idempotent; saves the mesh **and** its bound skeleton; supports dry_run (returns the bone-station table without mutating); PIE-blocked.

**Level persistence (`level_*` mutators)** — the four world-lifecycle tools are all PIE-blocked and refuse dry_run:

- `level_new(template?)` — new blank (or template-copied) level replacing the current editor world. **The outgoing world is NOT auto-saved** — call `level_save` first to keep it. The new world is a transient `/Temp/` map until `level_save_as`.
- `level_save` — save the current world to its existing on-disk package; errors `invalid_path` on a `/Temp/` untitled level (use `level_save_as` first).
- `level_save_as(package_path)` — headless File → Save Current As; creates the package and makes it the active level.
- `level_load(package_path)` — open an existing level, replacing the current world (no save prompt for the outgoing world).
- `level_set_gamemode_override(level_path, gamemode_class)` — World Settings → GameModeOverride; BP path (auto-`_C`) or native `/Script/...` path; `""` / `"None"` clears. Saves the `.umap`.

### 2.5. Asset references (`asset_references`)

Single direction-aware tool. Inputs:

- `asset_path` (package or object path, suffix stripped)
- `direction` — `"outbound"` (what this uses) | `"inbound"` (what uses this)
- `depth` (1..10)
- `cursor` + `limit` (default 200, max 1000)
- Per-kind toggles: `include_hard`, `include_soft`, `include_searchable_name`

Routes through `IAssetRegistry::GetDependencies` / `GetReferencers`. BFS with visited-set cycle dedupe. 5s wall-clock budget — partial results carry `wall_clock_capped=true`.

`direct=true` only at depth 1; deeper hits are `direct=false`. `Manage` references are skipped — only useful for `UAssetManager`-driven projects with explicit primary-asset rules.

### 2.6. Materials (`material_*`, `mpc_*`)

**Material authoring:**

```
material_create → material_add_expression → material_connect → material_set_expression_property → material_compile → [auto-saved]
```

- `material_delete_expression(material_path, expression_name, dry_run?)` — remove a node from the graph; wires to/from it go null (dry-run enumerates the severed connections).
- `material_set_property(material_path, blend_mode?, two_sided?, shading_model?, material_domain?)` — flip top-level `UMaterial` flags after creation (e.g. Translucent→Opaque); recompiles + saves. `material_create` only sets these at creation time.

**Material instance:**

```
material_create_instance → material_instance_set_parameter → [auto-saved]
material_reparent_instance(new_parent)
```

**Material function:** `material_function_create(path, name, description?, expose_to_library?)` — empty graph; populate via `material_add_expression` (operates on any `UMaterialFunctionInterface`).

**Material Parameter Collection:** `mpc_create(path, name, parameters?)` — `parameters[]` seeds the CDO's `ScalarParameters` / `VectorParameters`. Each entry: `{type: "scalar"|"vector", name, default_value}`. Scalars take a number; vectors take `{r,g,b,a}`.

**Apply:**

- `material_apply_to_actor(actor, material, slot?)`
- `material_apply_to_blueprint(bp, material, slot?)`
- `mesh_set_static_mesh_material(actor, slot_index, material)` — specific slot
- `mesh_set_mesh_material_color(actor, slot_index, r, g, b, a?)` — vector-parameter color shortcut

**Read:** `material_read`, `material_read_function`, `material_read_instance`, `material_get_available`.

### 2.7. Animation (`anim_*`)

**Skeleton inspection chain:**

```
anim_list_skeletons → anim_skeletal_mesh_inspect → anim_skeleton_list_sockets
```

**Asset listing & reads (read-only):**

- `anim_list_blueprints(skeleton_path?)` — Animation Blueprint assets with parent class and target skeleton.
- `anim_list_layer_interfaces` — AnimLayerInterface assets (the LinkedAnimLayer workflow).
- `anim_list_montages(skeleton_path?)` — AnimMontage assets with skeleton, slot and duration.
- `anim_list_blend_spaces(skeleton_path?, package_path?)` — BlendSpace assets (1D, 2D, AimOffset): `blend_spaces[]` (name, path, type).
- `anim_list_notifies(anim_path)` — the notifies on an AnimSequence or AnimMontage: `notifies[]` (index, trigger_time, duration, class, track_index, is_state).
- `anim_montage_read(montage_path)` — a montage's full structure: sections (with links), slot tracks, notifies, blend settings.
- `anim_blend_space_read(blend_space_path)` — a BlendSpace's full structure: axes, samples (positions + animations), settings.

**Socket management:**

- `anim_skeleton_add_socket(skeleton, bone, socket_name, transform)`
- `anim_skeleton_modify_socket`, `anim_skeleton_remove_socket`

**Skeletal mesh:** `anim_skeletal_mesh_set_section_disabled(mesh, lod, section, disabled)` — hide a bodypart at runtime.

**Assign a skeleton to a mesh:** `anim_skeletal_mesh_set_skeleton(mesh_path, skeleton_path, dry_run?, save?)` — sets an EXISTING Skeleton on a SkeletalMesh (`USkeletalMesh::SetSkeleton`; the `skeleton` property is read-only to Python). A compatibility gate always runs and both checks must pass: `strict_bone_and_parent_name_match` (every raw bone of the mesh's reference skeleton exists in the Skeleton's, with the same parent bone name) and `USkeleton::IsCompatibleMesh(bDoParentChainCheck=true)` (the engine's own, looser check). A failed gate changes nothing: `changed:false`, `gate.checks[].first_mismatches[]` (up to 10: `bone`, `reason` `missing_in_skeleton`|`parent_differs`, `mesh_parent`, `skeleton_parent`). The Skeleton asset is never modified — unlike the editor's "Assign Skeleton" action, no bones are merged into it. `dry_run:true` → `would_set`, `already_set`, `previous_skeleton` (or null), `gate` {`passed`, `checks[]`, `mesh_bone_count`, `skeleton_bone_count`}. Real run → `changed`, `previous_skeleton`, `skeleton_after` (read back from the mesh), `skeleton_package_dirty` (expected false; `skeleton_package_dirty_before` says whether something else had already dirtied it), `mesh_package_dirty`, `saved`. `save` defaults to **false** (in memory only; persist with `asset_save`); `save:true` saves only the mesh's package. The same skeleton again is a no-op (`already_set:true`). PIE-blocked; plugin protocol 15 (GAP-135).

**Physics asset:** `anim_physics_inspect`, `physics_set_body_collision`, and `physics_set_constraint_motion(path, joint_name? | bone1+bone2, delete?, swing1/swing2/twist/linear_x/y/z?)` — edit or delete a constraint in a `UPhysicsAsset`'s ConstraintSetup. Key it by `joint_name` OR the `(bone1, bone2)` pair (order-insensitive; preferred); per-axis motions take `"Free"`/`"Limited"`/`"Locked"` (omitted axes unchanged), or `delete=true` removes the constraint. Run `anim_physics_inspect` first. PIE-blocked.

**Anim sequences:** `anim_list_sequences`, `anim_sequence_set_property(asset, property_name, value)`.

**Montages:**

```
anim_montage_create(skeleton, anim_sequence) → anim_montage_add_section → anim_montage_set_section_link → anim_montage_set_blend
```

**Notifies:**

```
anim_notify_add(asset, trigger_time, notify_class) → anim_notify_remove(asset, notify_index)
```

Closed-set property hints on `additive_anim_type` and `base_pose_type` enumerate engine source enum members.

**Clip processing (batch fixups):** all four are PIE-blocked.

- `anim_extract_between_notifies(source_path, dest_name, start_notify?/end_notify?/start_time?/end_time?)` — slice a sub-clip into a **new** asset. Boundaries by notify name or explicit time (notify wins); `start_occurrence`/`end_occurrence` pick among repeated notifies; `dest_path` defaults to the source's folder.
- `anim_smooth_sequence(anim_path, window_size?, filter_type "box"|"gaussian", sigma_frames?, bone_substring_filter?, smooth_positions?)` — sliding-window smoothing of bone tracks (window forced odd; 3 mild, 5 balanced, 9+ aggressive).
- `anim_normalize_z_offset(anim_path, target_z?, bone_substring_filter? default ["root"])` — rebase so frame-0 bone Z lands at `target_z`, subtracting one Z delta from every frame.
- `anim_anchor_feet_to_floor(anim_path, foot_bone_substring?, pelvis_bone_substring?, target_z?, sample_frames?)` — FK-compose foot world Z over the leading frames (median) and shift the pelvis Z curve so feet rest at floor level. The typical post-retarget fixup.

**Data-loss foot-gun:** the three track-mutating fixups (`anim_smooth_sequence`, `anim_normalize_z_offset`, `anim_anchor_feet_to_floor`) have **no dry_run** (`dry_run_unsupported`). Their only safety is `output_suffix`, which defaults to writing a suffixed copy (`_Smoothed` / `_ZNorm` / `_FootAnchored`) — **an empty `output_suffix` mutates the source sequence in place**, with no preview and no undo. Leave the default unless you mean it.

**Blend spaces:**

```
anim_blend_space_create(skeleton, type) → anim_blend_space_add_sample(sample, x, y) → anim_blend_space_remove_sample
```

**AnimBP authoring:**

```
anim_blueprint_create(skeleton) → anim_blueprint_set_skeleton
  → anim_state_machine_create(anim_bp, graph_name)
  → anim_state_machine_state_add → anim_state_machine_set_entry
     (anim_state_machine_state_remove — removes a state and all its transitions)
  → anim_state_machine_transition_add → anim_state_machine_modify_transition
  → anim_node_bind_property(anim_node, property, variable)
```

Inner anim-node property writes route through `bp_set_inner_node_property` — the reflection-based bypass-the-private-header path defends against engine refactoring `UAnimGraphNodeBinding`'s internal layout.

### 2.8. IK retargeting (`ik_retarget_*`, `ik_rig_*`)

Full `UIKRetargeter` authoring — create, wire rigs, map chains, align, tune ops, import retarget poses — plus cross-skeleton batch retargeting. **`UIKRigDefinition` authoring (chains / goals / solvers) is the part that stays unexposed by design** — rigs are read-only via `ik_rig_list_chains`; author them in the editor or use vendor rigs.

**Typical authoring flow:**

```
ik_rig_list_chains (source + target rigs — discover chain names)
  → ik_retarget_create (optionally wiring both rigs) → ik_retarget_set_rigs
  → ik_retarget_auto_map_chains → ik_retarget_set_chain_mapping (manual fixes)
  → ik_retarget_align_bones / ik_retarget_set_pelvis_settings / ik_retarget_set_root_motion_settings
  → ik_retarget_import_pose_from_animation | ik_retarget_import_pose_from_pose_asset
  → ik_retarget_run_batch → ik_retarget_read (verify)
```

| Tool | Behavior |
|---|---|
| `ik_rig_list_chains(ik_rig_path)` | Per chain: name, start/end bones, IK goal; plus pelvis bone + preview mesh. Read-only. |
| `ik_retarget_create(asset_path \| path+name, source_ik_rig_path?, target_ik_rig_path?)` | Factory runs `AddDefaultOps` → standard FK+IK op stack; optionally wires rigs in the same call. |
| `ik_retarget_set_rigs(retargeter_path, source/target_ik_rig_path, rebuild_ops=true)` | At least one rig required. `rebuild_ops=true` (default) wipes + re-adds the op stack so chain mappings re-anchor; `false` preserves a vendor retargeter's baked-in op state. |
| `ik_retarget_auto_map_chains(retargeter_path, match_type="Fuzzy", force_remap=true, align_target_pose=true)` | "Map All" — both rigs must already be set. `match_type` ∈ `Exact` / `Fuzzy` (Levenshtein) / `Clear`. `force_remap=false` fills only unmapped chains. |
| `ik_retarget_set_chain_mapping(retargeter_path, target_chain, source_chain)` | One mapping (manual fix after auto-map); empty `source_chain` clears it. |
| `ik_retarget_align_bones(retargeter_path, source_or_target="target", reset_first=true, excluded_bones[])` | `AutoAlignAllBones` on one side; `excluded_bones` are reset back to bind pose AFTER align (for garbage single-bone chains). |
| `ik_retarget_set_pelvis_settings(retargeter_path, …)` | Tunes the Pelvis Motion Op (UE 5.7 ops architecture); only passed params are written. `scale_vertical=0` locks pelvis Z (kills SMPL-noise knee bounce). Errors if the retargeter has no Pelvis Motion op. |
| `ik_retarget_set_root_motion_settings(retargeter_path, …)` | Tunes the Root Motion Op. `root_height_source="snap_to_ground"` locks root Z to 0 — the fix for body-bob + knee compensation that pelvis settings don't affect. |
| `ik_retarget_import_pose_from_animation(retargeter_path, anim_sequence_path, source_or_target="source", frame_index=0, make_current=true, exclude_bone_substrings?)` | Samples one frame of a `UAnimSequence` as a retarget pose. Source pose at an idle frame ⇒ delta ≈ 0 ⇒ target outputs its bind pose at idle. Pelvis never excluded. |
| `ik_retarget_import_pose_from_pose_asset(retargeter_path, pose_asset_path, source_or_target="source", pose_name="", make_current=true)` | Imports a `UPoseAsset` named pose (vendor `PA_*RetargetPose` assets for novel source skeletons — SMPL, mocap). Empty `pose_name` = first pose. |
| `ik_retarget_run_batch(retargeter_path, source_animations[], name_search/replace/prefix/suffix, include_referenced_assets=true, overwrite_existing=false)` | `UIKRetargetBatchOperation::DuplicateAndRetarget`. Inputs may be `UAnimSequence` / `UBlendSpace` / `UAnimMontage`; source/target meshes are read from the rigs. Response includes `new_assets[]` for follow-up chain operations (rename, move, `asset_references`). |
| `ik_retarget_read(retargeter_path)` | Source/target rig paths + current chain mappings (empty source = unmapped). Read-only. |

**`ik_retarget_run_batch` validation chain** (each step has a structured-error code):
- retargeter not found → `asset_not_found` (wrong class → `unsupported_class`)
- controller null → `engine_busy`
- source / target rig not configured → `asset_locked`
- source / target mesh not assigned on rig → `asset_locked`
- any source animation path fails to load → `asset_not_found` with `result.missing_animations` list
- empty `source_animations` → `invalid_argument`

**Foot-guns:**

- Every `ik_retarget_*` mutator is **PIE-blocked and `dry_run`-unsupported** (both C++ blocklists; mirrored in `src/server/src/bridge/gates.ts`). Each is an atomic asset side effect: it saves the retargeter itself before returning (`SaveAsset`, even if not dirty) — a save failure returns `internal` with a "PIE is likely active or the package is read-only" hint.
- `overwrite_existing=false` (the default, UE's safer behavior) resolves batch-output name collisions with a unique numeric suffix instead of clobbering.

### 2.9. UMG / Widgets (`widget_*`)

**Authoring sequence:**

```
widget_create(parent_class="UserWidget")
  → widget_add_child(child_class, parent_name?, child_name?)
  → widget_set_property(widget_name, property_name, property_value, target="widget"|"slot")
  → bp_compile (required before bind_handler!)
  → widget_bind_handler(widget_name, event_name)
```

**`widget_add_child` modes:**

- `parent_name` empty → seats as root widget. Refuses with `asset_locked` if a root already exists.
- `parent_name` set → DFS find by name, validate parent is a `UPanelWidget`, attach via `ParentPanel->AddChild`. Non-panel parents return `unsupported_class` per "slot type is locked by parent" invariant.

Response includes `slot_class` for follow-up slot-property writes.

**`widget_set_property` targets:**

- `target="widget"` (default) — UPROPERTY on the UWidget instance (IsEnabled, Text, Brush, Color, …)
- `target="slot"` — UPROPERTY on the widget's `UPanelSlot` (CanvasPanelSlot anchors/position/alignment, HorizontalBoxSlot fill, GridSlot row/column, …)

`property_value` accepts any JSON shape — FProperty type-dispatch handles conversion. Common type→shape mapping:

- `FLinearColor` → `{r, g, b, a}`
- `FAnchors` → `{Min: {X, Y}, Max: {X, Y}}`
- `FMargin` → `{Left, Top, Right, Bottom}`

Response captures `before` / `after` via `ExportTextItem_Direct` for confirmable diffs.

**`widget_bind_handler` prerequisites:**

- WBP must have a `GeneratedClass` (compile-first)
- The named widget must have an `FObjectProperty` on the WBP's GeneratedClass — generated by the BP compiler from the SCS

Canonical sequence: `widget_add_child` → `bp_compile` → `widget_bind_handler`. Bind calls `FKismetEditorUtilities::CreateNewBoundEventForComponent` (same path the editor's details-panel "Add Event" button uses). Idempotent — repeat calls don't produce duplicates.

**Inspection:** `widget_tree_read` — flat tree dump (every widget, class, parent, slot config). Read-only.

### 2.10. GAS — Gameplay Ability System (`gas_*`)

Two tiers: **asset authoring** (mutates assets, auto-saves) and **runtime application** (operates on PIE world).

**Asset authoring:**

- `gas_ability_create(path, name, parent_class?, cost_tag?, cooldown_tag?, tags{}?)` — wraps `UBlueprintFactory` with `UGameplayAbility` parent.
- `gas_effect_create(path, name, parent_class?, duration_policy?)` — `duration_policy` ∈ `{"Instant", "Duration", "Infinite"}` (closed set; case-insensitive).
- `gas_attributeset_create(path, name, parent_class?)` — Blueprintable scaffolding tier. Production AttributeSets remain C++. Response carries `is_scaffolding: true` with a migrate-to-C++ hint.
- `gas_ability_set_cost(ability_path, effect_class)` / `gas_ability_set_cooldown(ability_path, effect_class)` — bind the COST / COOLDOWN GameplayEffect class on a `UGameplayAbility` Blueprint (the engine's actual cost/cooldown model — committing the ability applies that GE; a cooldown's duration + tags live on the GE itself). `effect_class` takes a GE Blueprint path (auto-`_C`), native class, or short name; `""` clears the binding. Auto-saves; PIE-blocked; no dry_run.

Tag inputs validate against `UGameplayTagsManager` and return `unknown_tag` with `tag_add` in the hint when missing.

**Runtime application** (requires PIE — returns `not_in_pie` otherwise):

- `gas_effect_apply(target_actor, effect_class, level?, instigator?)` — routes through `UAbilitySystemComponent::ApplyGameplayEffectToTarget`. Validates: PIE active → target in PIE world → target has ASC → effect_class resolves → effect_class is `UGameplayEffect` subclass.

**Hard dependency** on the tag registry (`tag_*`) — see §2.11.

### 2.11. Gameplay Tag Registry (`tag_*`)

| Tool | Behavior |
|---|---|
| `tag_add(tag, comment?, source?)` | `IGameplayTagsEditorModule::AddNewGameplayTagToINI`. `source` targets a specific tag-source list (default `DefaultGameplayTags.ini`). |
| `tag_remove(tag, force?)` | Gathers asset references via `IAssetRegistry::GetReferencers` (tags appear as `SearchableName` dependencies). Returns `would_break_references` with the full referencer list on `result.referencers` unless `force=true`. |
| `tag_list(prefix?, include_dev_comments?)` | Alphabetical sort. Prefix filter case-insensitive. |
| `tag_move(from_tag, to_tag, rename_children?)` | Renames in INI + writes a redirector (always — UE 5.7's API has no opt-out). Reports `redirector_written: true`. |

**Path validation** rejects empty segments, leading/trailing dots, spaces, and filesystem-reserved chars.

### 2.12. StateTree (`statetree_*`) — preferred over Behavior Trees

UE 5.4+ replacement for Behavior Trees + Blackboard. The full surface ships under canonical `statetree_*` tool names, but the wire commands / C++ handler keys for the state / node / transition / binding operations remain `st_*` — each of those 18 tools declares a per-tool `command:` override in `src/server/src/domains/statetree.ts` (e.g. `statetree_state_add` → `st_add_state`), with parity test-enforced (`test/gate-error-parity.test.ts`; see the namespace note in `src/server/src/bridge/gates.ts`). The seven tree-level tools (`statetree_create` / `_read` / `_compile` / `_save` / `_verify` / `_list_node_types` / `_list_schemas`) use their tool name on the wire:

| Tool | Purpose |
|---|---|
| `statetree_create` / `statetree_read` / `statetree_compile` / `statetree_save` / `statetree_verify` | Asset lifecycle |
| `statetree_list_node_types` / `statetree_list_schemas` | Discover available task / condition / consideration types |
| `statetree_state_add` / `_remove` / `_rename` / `_move` / `_duplicate` / `_set_properties` / `_list` | State CRUD |
| `statetree_node_add` / `_remove` / `_set_property` / `_get_properties` | Inline node (task / condition / consideration) |
| `statetree_transition_add` / `_remove` / `_set_properties` | Transition CRUD. Event-driven transitions: `trigger="OnEvent"` + `event_tag=<registered gameplay tag>` writes the transition's `RequiredEvent.Tag` (unregistered tags → `unknown_tag` error; empty string on the setter clears; the read emits `event_tag` when set). `_add` takes `index` (0-based position in the state's transition array; omitted = append; beyond the count → `out_of_range`) and returns `index` + `transition_count` |
| `statetree_transition_move(transition_id, index)` | Reorder a transition **within its state**: it ends up at `index` (0 = first; `out_of_range` beyond the last). Array order is the order transitions of **equal priority** are evaluated in, so "check this one first" is a position — do not raise a transition's priority just to order it. Keeps the transition's id, conditions and bindings; returns `from_index`, `index`, `moved`, `transition_order`. `statetree_read` reports each transition's `index`. Supports `dry_run` (`transitions_moved`). Child **states** are reordered with `statetree_state_move` |
| `statetree_binding_add` / `_remove` / `_list` / `_list_bindable` | Property bindings — the Blackboard equivalent |

There is no "entry state" tool because StateTree has no entry-state designator: runtime selection starts at the root and tries root-level states **in tree order**, entering the first whose conditions pass (per each state's `selection_behavior`). Control that order with `insert_index` on `statetree_state_add` or with `statetree_state_move`; set `selection_behavior` at add time or via `statetree_state_set_properties`.

**Canonical authoring sequence:**

```
statetree_create
  → statetree_state_add × N (tree order = selection priority; use insert_index / statetree_state_move)
  → statetree_node_add(task | condition | consideration) per state
  → statetree_transition_add × N
  → statetree_binding_add (property → state's input)
  → statetree_compile → statetree_save
  → statetree_verify (post-rebuild)
```

Only `statetree_create` saves on its own. The state / node / transition / binding mutators edit the in-memory tree; it reaches disk through `statetree_save`, or through `statetree_compile(auto_save=true)` (default `false`; saves only after a successful compile and reports `saved`).

**Important:** after any C++ rebuild touching task instance data or schema types, call `statetree_save` via MCP — `ValidateStateTreeReference` silently fails otherwise.

### 2.13. EQS — Environment Query System (`eqs_*`)

| Tool | Behavior |
|---|---|
| `eqs_create(asset_path)` | Create empty EQS query asset |
| `eqs_read` | Dump generators / tests / properties |
| `eqs_list_types` | List schema node types available to add |
| `eqs_option_add(generator_class)` / `eqs_option_remove(option_index)` | Generator options |
| `eqs_test_add(option_index, test_class)` / `eqs_test_remove(option_index, test_index)` | Tests per option |
| `eqs_set_property(option_index, test_index?, property_name, value)` | Property writes on generator (no `test_index`) or test |

### 2.14. Niagara (`niagara_*`)

All `niagara_*` mutators are PIE-blocked. Emitter-scoped tools select the emitter via `emitter_name` or `emitter_index`.

**Inspection:**

- `niagara_list_systems` / `niagara_system_read` / `niagara_emitter_read` / `niagara_module_get_inputs`

**System / emitter authoring (create → structure → configure):**

```
niagara_system_create(system_path)                      (empty system — no emitters)
  → niagara_emitter_add(emitter_name, sim_target?)      (blank-but-valid emitter, "cpu"|"gpu")
  → niagara_module_add(target_usage, module_script_path) (insert an engine UNiagaraScript stack module)
  → niagara_module_set_input(module, input, value)       (configure it)
  → niagara_emitter_add_renderer(renderer_type, material_path?)
```

- `niagara_module_add` `target_usage` ∈ `{ParticleSpawn, ParticleUpdate, EmitterSpawn, EmitterUpdate, SystemSpawn, SystemUpdate}`; `target_index=-1` appends.
- `niagara_emitter_add_renderer` `renderer_type` ∈ `{"ribbon"` (default)`, "sprite", "mesh"}`; `material_path` binds ribbon/sprite only.
- `niagara_emitter_set_local_space(local_space)` — simulate particles in the emitter/owner frame instead of world space; essential for effects authored relative to a moving actor.

**Renderer configuration** (`renderer_index` picks the renderer, default 0):

- `niagara_renderer_set_material` — (re)bind the material on a ribbon/sprite renderer.
- `niagara_renderer_set_material_binding(user_param_name)` — bind a ribbon/sprite renderer's material to a `User.*` Material parameter (`MaterialUserParamBinding`) so a runtime `SetVariableMaterial` drives it. Create the Material user param first (`niagara_user_parameter_add … "material"`).
- `niagara_renderer_set_alignment(alignment?, facing?)` — SPRITE renderers only. `alignment="velocity"` orients each sprite's long axis along its velocity → streaks instead of round billboards; `alignment` ∈ `{unaligned, velocity, custom, automatic}`, `facing` ∈ `{camera, camera_plane, custom, camera_position, distance_blend, automatic}`.
- `niagara_mesh_renderer_set_mesh(mesh_path, scale?)` — assign the static mesh (+ optional uniform scale) to a MESH renderer. **A mesh renderer added via `niagara_emitter_add_renderer` starts with NO mesh and draws nothing** — this is the missing half. The per-particle material comes from the mesh's own slot 0.
- `niagara_renderer_set_enabled(enabled)` — silence/re-enable a single renderer (a disabled renderer keeps its config but draws nothing — the reliable way to kill a vestigial sprite renderer that co-draws billboards over a mesh emitter). Result lists ALL renderers (index, type, enabled).

**Other mutation:**

- `niagara_emitter_set_enabled(system, emitter, enabled)`
- `niagara_user_parameter_add` / `_remove` / `_set`
- `niagara_scratch_pad_module_add(system, emitter, module_template)`

**Standalone script creation:**

- `niagara_script_create(usage, path, name)` — `usage` ∈ `{"module", "function", "dynamic_input"}` (closed set; `"dynamicinput"` accepted as typo-robust alias). Creates an asset shell with an empty/seed graph.

The system/emitter **stack** is fully authorable (modules + renderers above), but editing a standalone script asset's HLSL or internal node graph isn't yet exposed — `niagara_script_create` gives you the shell only.

### 2.15. Asset CRUD (`asset_*`)

| Tool | Behavior |
|---|---|
| `asset_list(directory_path?, recursive?, class_filter?, cursor?, limit?, include_subobjects?)` | List assets under a directory, **paginated** (§1.6), sorted by object path. The payload is nested: `result.data = {count, total_matched, cursor, limit, next_cursor?, subobjects_excluded, assets[{path, class, name}]}` (`count` = this page). `class_filter` is a substring match on the asset class. Entries stored inside another asset's package (a World Partition map's external actors — object path contains `:`) are excluded unless `include_subobjects: true` |
| `asset_rename(path, new_name, dry_run?)` | Rename with redirector |
| `asset_move(from_path, to_path, dry_run?)` | Move with redirector |
| `asset_duplicate(from_path, to_path)` | Duplicate |
| `asset_delete(path, dry_run?)` | Delete |
| `asset_save(asset_paths[] \| all_dirty, include_maps?, dry_run?)` | Write the listed packages to disk — required after any mutator that does not save on its own (§1.3). **An empty call is refused**; `all_dirty: true` saves every dirty package (maps and content) and must be requested explicitly — preview with `dry_run: true` (`diff.would_save[]`). PIE-blocked. |
| `asset_open(path)` | Open in the appropriate asset editor |
| `asset_fixup_redirectors(directory_path, fix_in_package?, dry_run?)` | Resolve the redirectors under one folder (**required** — no project-wide default): rewrite and save every referencer, then remove the redirectors. `redirectors_deleted` counts redirectors (one each); `redirector_packages_deleted` their stub packages; `redirectors_kept` those whose referencers could not be saved or are C++ code. A redirector stored **inside a real asset's package** (`/Game/Foo/SK_Foo.SK_Foo1` beside the mesh) is reported under `in_package_redirectors[]` (`path`, `owning_package`, `destination`, `removed`, `reason?`) and — unless `fix_in_package: false` — removed by detaching it and **resaving the owning package**. `removed: true` is **verified**: after the save the redirector must be gone from the package in memory *and* from the file (forced asset-registry rescan); the entry's `verification {saved, in_memory_after_save, on_disk_after_save: "absent"\|"present"\|"unknown"}` shows both checks, and anything short of both gives `removed: false` + `reason` (GAP-134). **Every referencer of a redirector's *package* is resaved** — for an in-package redirector that means every asset that references the real asset beside it, even when none of them references the redirector (the engine's own fixup does the same); such a resave can change those files' bytes. `packages_saved[]` / `packages_failed[]` name every package the run saved or failed to save; `referencers_failed_to_load[]` (they keep their redirector) and `compiled_in_referencer_packages[]` complete the picture. `dry_run` builds the same plan the real run uses and returns `diff.would_resave[]` — **every package the real run would save** (rewritten referencers + resaved owning packages; the real run's `packages_saved` + `packages_failed` equal it) — plus per-redirector `referencers[]`, `would_delete` (standalone) / `would_resave` + `reason?` (in-package), and `compiled_in_referencers[]`. Read `would_resave` before a real run: it is the list of files that will be rewritten. |
| `asset_textures_import(destination_folder, images[])` | Bulk image → texture import; per-image `settings`: `sRGB`, `compression`, `lod_group` (`"UI"` = never streamed — HUD art without it renders a blurry mip on first open), `mip_gen` (`"NoMipmaps"` for near-1:1 UI), `composite_*` |
| `asset_bake_dynamic_to_static_mesh(actor, destination_path)` | DynamicMesh → StaticMesh bake |
| `asset_datatable_read(table_path, cursor?, limit?, row_name_prefix?, columns?)` | DataTable rows, **paginated** (§1.6) and sorted by row name. Returns `columns[{name,type}]` (always the full schema), `rows[{row_name, fields[{name,value}]}]`, `row_count` (total rows in the table), `total_matched` (after `row_name_prefix`), `returned_count`, `next_cursor?`. A wide table is large — pass `columns` to emit only those fields (`columns: []` = row names only, the cheap way to enumerate keys); an unknown column is `invalid_argument` listing the valid ones |
| `asset_dataasset_create` / `_read` / `_set_property` | DataAsset CRUD |
| `asset_references(asset_path, direction, ...)` | See §2.5 |

### 2.16. Asset Factory (`enum_*`, `struct_*`, `datatable_*`, `mpc_*`, `material_function_*`, `niagara_script_*`, `input_*`, `physics_material_*`)

Primitive asset creators. All auto-save; all enforce path uniqueness; all use closed-set validation on type-discriminator inputs.

| Tool | Inputs |
|---|---|
| `enum_create` | `path`, `name`, optional `members[]` (each `{name, value, display_name?}`), optional `cpp_form` |
| `struct_create` | `path`, `name`, optional `properties[]` (each `{name, type, default?}`) |
| `datatable_create` | `path`, `name`, `row_struct` (path to a UStruct) |
| `mpc_create` | `path`, `name`, optional `parameters[]` (each `{type: "scalar"|"vector", name, default_value}`) |
| `material_function_create` | `path`, `name`, `description?`, `expose_to_library?` (defaults: empty, `false`) |
| `niagara_script_create` | `usage` (closed: `"module"`/`"function"`/`"dynamic_input"`), `path`, `name` |
| `input_create` | `type` (closed: `"action"`/`"mapping_context"`), `path`, `name`, `value_type?` (for Action: `"boolean"`/`"axis1d"`/`"axis2d"`/`"axis3d"` with friendly aliases) |
| `physics_material_create` | `asset_path`, all optional: `friction`, `static_friction`, `restitution` (validated 0..1), `density`, `friction_combine_mode` / `restitution_combine_mode` (closed: `"Average"`/`"Min"`/`"Multiply"`/`"Max"`) |

**Combine-mode foot-gun:** a `UPhysicalMaterial`'s combine mode only applies when its `bOverride*CombineMode` flag is set — otherwise Project Settings → Physics decides. Passing a combine mode to `physics_material_create` sets the flag for you; omitting it leaves the project default in charge. Bind the result to a body via `bp_set_component_property` on `BodyInstance.PhysMaterialOverride`.

**Note:** Enhanced Input authoring uses direct `NewObject` (UE 5.7 has no dedicated `UFactory` for `UInputAction` / `UInputMappingContext`).

### 2.17. Editor & Diagnostics (`editor_*`)

| Tool | Behavior |
|---|---|
| `editor_console_exec(command)` | Run a console command in the PIE world (if playing) or the editor world; returns `{command, output, pie_active}`. `exit`/`quit` are refused. The `py` verb follows the engine's own rule — `py "<path>.py" [args]` runs that **file**, anything else after `py` is literal code — but prefer `editor_python_run` for Python. |
| `editor_python_run(file \| source, args?, session?, reset_session?, timeout_ms?)` | Run editor Python and get its output back; `unreal` is pre-imported, globals are fresh per call unless `session` names a persistent namespace. `timeout_ms` (default 60000) bounds the wait, not the script. See **Running Python** below. |
| `editor_modal_dismiss(button \| button_index \| close)` | Close an engine modal dialog that is blocking the editor (§1.10). Works while every other tool returns `engine_modal_dialog`. |
| `editor_set_unattended(enabled)` | Unattended mode on/off for this editor session (§1.15): no background CPU throttle, non-activating PIE window. Protocol 6. No dry_run. |
| `editor_read_logs(category?, sources?, since_seq?, limit?)` | Server-side filters; `category` is comma-separated case-insensitive substring on the **inner** category portion of `[SOURCE:Category]` tags; `sources` filters the **outer** SOURCE half (`LOG`, `PIE`, `LIVECODING`, …). Both compose. `since_seq` is an opaque tail-token cursor. |
| `editor_perf_snapshot` | Frame timing (`GAverageFPS`, `GAverageMS`, `GFrameCounter`, `FApp::GetDeltaTime`), memory (`FPlatformMemory::GetStats` in MB), GPU descriptor (`GDynamicRHI->GetName`, `GRHIAdapterName`, `GRHIVendorId`, `GMaxRHIShaderPlatform`). Protocol 10: `last_frame` {frame_ms, game_thread_ms, render_thread_ms, rhi_thread_ms, gpu_ms, draw_calls, primitives, render_resolution, resolution_fraction, gpu_timestamps_supported, shader_jobs_remaining, pso_precache_requests} — the engine's counters for **one** frame (the `stat unit` sources). A distribution needs `editor_gpu_sample`. |
| `editor_gpu_sample(frames?, warmup_frames?, pass_breakdown?, label?, location?, rotation?, fov?, restore_view?, timeout_seconds?, include_frames?)` | Measure N frames (default 120 after 60 warm-up) in PIE or the editor viewport: mean / median / p95 / min / max / stddev / se of frame, game, render, RHI-thread and GPU ms, draw calls, primitives, a **GPU pass breakdown**, the render resolution and `warnings[]`. Optional fixed pose (PIE). Stored by `sample_id` for `editor_gpu_compare`. Protocol 10. See **GPU profiling** below. |
| `editor_gpu_compare(baseline[], candidate[])` | A/B of stored samples: per metric and per pass `delta`, `ci95`, `noise_ms`, `verdict` (increase / decrease / inconclusive). Server-only. See **GPU profiling** below. |
| `editor_screenshot` | Viewport screenshot |
| `editor_window_screenshot(tab_name?)` | Specific tab. Empty `tab_name` falls back to active tab. Saves to `Saved/MCPScreenshots/<timestamp>_<tab>.png`. `window_not_found` if tab name doesn't resolve. |
| `editor_viewport_get_camera` | Read the active level-editor PERSPECTIVE viewport camera pose: `{location, rotation, fov, aspect, ortho, viewport_size}`. Prefers the last-focused viewport. The "record my framing" half of the capture rig — feed the pose to `pie_capture_from_pose` (§2.18). If `ortho=true` the fov is meaningless: frame a perspective viewport instead. |
| `editor_content_browser_refresh(path?, force_rescan?)` | `IAssetRegistry::ScanPathsSynchronous`. Default path `/Game`; `force_rescan=true` by default. Logical content paths only (rejects raw filesystem paths). |
| `editor_build_reflection_captures(save?)` | Bake every reflection-capture cubemap into the current level's MapBuildData (headless Build → Build Reflection Captures). Fixes the editor-vs-PIE divergence where a reflective scene looks correct in the viewport (transient live re-capture) but washed-out grey in PIE / cooked builds (which read the serialized build data). `save` defaults true. PIE-blocked; no dry_run. |
| `editor_live_coding_compile` | Ctrl+Alt+F11 equivalent — hot-patches compiled code into the running editor without restart. Use whenever the change is confined to function bodies in existing `.cpp` files. |
| `editor_build_game_target(project_root?, target?, use_uba?)` | Full UBT rebuild of the host project's game target. Project resolution: `project_root` param → `UNREAL_PROJECT_ROOT` env → structured error; the `.uproject` is discovered by glob inside the root and the UBT target name defaults to its filename stem (`target` overrides). The engine is located via `UNREAL_ENGINE_ROOT` (must contain `Engine/Build/BatchFiles/Build.bat`). Unset env vars produce a structured error naming the variable. Takes the shared **build lock** for the build's duration (holder: the server's PID, label `editor_build_game_target:<target>`); while another build holds it — a script's, or another call of this tool — it refuses with `engine_busy`, `build_in_progress: true` and `holder`, starting nothing. Passes `-NoUBA` unless `use_uba: true` (the default of `build-editor.ps1`). Runs `Build.bat` asynchronously — the server keeps answering during the build (10-minute timeout). |

**Running Python.** `editor_python_run` executes Python in the editor's interpreter — pass exactly one of `file` (a `.py` on the editor machine: absolute, or relative to the project directory; not a `/Game` content path) or `source` (inline code, any number of lines). `args` become `sys.argv[1:]`; the script runs as `__main__` with `__file__` set.

- **`unreal` is pre-imported.** The script's globals already contain the `unreal` module, so `unreal.EditorAssetLibrary.…` works with no import line (writing `import unreal` anyway is harmless). Other modules are imported as usual.
- **Reaching the running game: `mcp_pie_world()` and `mcp_pie_spawn_actor()`.** Editor Python names the *editor* world everywhere — `unreal.EditorLevelLibrary`, `unreal.EditorActorSubsystem` and `UnrealEditorSubsystem.get_editor_world()` all act on the level open in the editor, also while PIE runs — and the engine exposes no world-targeted spawn call to Python. Two helpers are therefore pre-defined in every script's globals (and re-bound on every run of a named session, so they always describe the *current* PIE session):

  | Helper | Returns |
  |---|---|
  | `mcp_pie_world()` | The **authoritative** PIE world — the standalone world, or the listen/dedicated server world of a networked session — or `None` when PIE is not running. Never a client world. Use it as the world-context object: `unreal.GameplayStatics.get_all_actors_of_class(mcp_pie_world(), unreal.Pawn)`. |
  | `mcp_pie_spawn_actor(actor_class, location=None, rotation=None)` | The actor spawned into that world (`unreal.Vector` / `unreal.Rotator`; spawned regardless of collision). Raises `RuntimeError` when PIE is not running or the spawn fails. |

  ```python
  world = mcp_pie_world()
  if world is None:
      raise SystemExit("start PIE first")
  cube = mcp_pie_spawn_actor(unreal.StaticMeshActor, unreal.Vector(0, 0, 200))
  print(cube.get_path_name(), world.get_name())
  ```

  Both are thin wrappers over reflected functions any Python in the editor can call: `unreal.MCPPythonLibrary.get_pie_world()` and `unreal.MCPPythonLibrary.spawn_actor_in_pie_world(actor_class, location, rotation)`. Do not keep the returned world or actors in a named session across a PIE restart — they belong to the session that has ended. Needs plugin protocol ≥ 3 (an older plugin raises `NameError`).
- **Locating an on-screen widget: `mcp_widget_rect(widget)`.** Do **not** read `widget.get_cached_geometry()` (or the paint/tick-space variants) through `unreal.SlateLibrary.*` — `FGeometry` has no reflected members, and that route returned `(0, 0, 0, 0)` for widgets that were on screen (GAP-115). `mcp_widget_rect` reads the widget's last laid-out geometry in C++ and returns a dict: `laid_out`, `has_slate_widget`, `local_size` `(w, h)`, `desired_size`, `screen {x, y, w, h}` (desktop pixels — `pie_send_mouse` `coordinate_space: "screen"`), `has_pie_viewport`, `viewport {x, y, w, h}` and `viewport_center (x, y)` (PIE game-viewport pixels — the `pie_send_mouse` default space, so the centre can be clicked as-is), `center_in_viewport`, and `note` — why a field is empty: no widget, never constructed for display, measured but not painted yet (collapsed, clipped, a minimized window, or added this frame — wait a frame), or no PIE viewport. Geometry is a frame behind by nature: read it after the widget has been on screen for a frame. The reflected form is `unreal.MCPPythonLibrary.get_widget_geometry(widget)` (same fields as attributes). Needs plugin protocol ≥ 8.

  ```python
  r = mcp_widget_rect(button)      # a UMG widget found in the PIE world
  if not r["center_in_viewport"]:
      raise SystemExit(r["note"] or "not on screen")
  print(r["viewport_center"])      # -> pie_send_mouse {x, y, event_type: "click"}
  ```
- **⚠ Renaming: use `mcp_rename(obj, new_name)`, never `obj.rename(new_name)` (GAP-133).** `obj.rename()` onto a name that is already taken in the object's outer is a **fatal engine error — the editor exits** (`Obj.cpp` "Renaming an object (…) on top of an existing object (…) is not allowed"; Python's wrapper calls `UObject::Rename` with no `REN_Test` probe). The trap: a **deleted actor still holds its name** — destroying an actor does not free its name, it stays in memory until garbage collection, and the editor's undo history keeps it referenced, so `unreal.SystemLibrary.collect_garbage()` (even after a transaction reset) did not free it in the reported case. `mcp_rename` renames inside the current outer and returns the object; on a taken name — live or deleted — it raises `RuntimeError` saying who holds the name, and changes nothing (also refused: an empty / over-long name, one with characters from `INVALID_OBJECTNAME_CHARACTERS`, a destroyed `obj`). Reflected form: `unreal.MCPPythonLibrary.rename_object_checked(obj, new_name)` → `""` on success, else the reason. To **reuse** a deleted actor's name: save, reload the level (that drops the old object), then rename or spawn. For assets use `asset_rename` (reference fix-up), not either form. The harness's own tools cannot hit this: `actor_spawn` with `name` spawns in the engine's `Requested` name mode (a taken name gets a unique suffix, never the fatal `Required_Fatal` default; the legacy wire `spawn_actor` uses `Required_ErrorAndReturnNull` → an error), `bp_rename_function` / `asset_rename` / `asset_move` go through engine paths that probe with `REN_Test` first (`FBlueprintEditorUtils::RenameGraph`, `ObjectTools::RenameSingleObject`), the anim state-machine tools rename only the sub-graph of a node they just created, and `SetActorLabel` changes the label, never the object name. Needs plugin protocol ≥ 13 (older: `NameError`).

  ```python
  try:
      mcp_rename(new_wall, "SplineWall_31")   # was deleted earlier this session?
  except RuntimeError as e:
      print(e)                              # "...already taken ... destroyed but is still in memory..."
  ```
- **Waiting for textures instead of sleeping: `unreal.MCPPythonLibrary.stream_all_resources(seconds)` (GAP-139).** After a script asks for textures (a level just opened, `prestream_textures`, `r.Streaming.FullyLoadUsedTextures 1`) the mips arrive over the next seconds; a render before that shows blurred low mips. The usual answer is a fixed sleep "long enough". This call is the engine's own wait (`IStreamingManager::Get().StreamAllResources`, what the automation framework uses): it updates streaming for every asset, blocks until nothing is in flight or `seconds` (clamped to 0.01–30) have passed, and returns the number **still in flight** — `0` = everything the streamer currently wants is resident; `-1` = refused (streaming suspended), nothing waited for. The streamer decides what it wants over several frames, so one `0` straight after the request is not proof — ask in separate calls until it has answered `0` a few times in a row, with an upper bound:

  ```python
  # one editor_python_run call; the caller repeats it (a pause between calls lets frames run) until `settled`
  has = hasattr(unreal.MCPPythonLibrary, "stream_all_resources")
  left = unreal.MCPPythonLibrary.stream_all_resources(5.0) if has else None   # None: plugin without it — keep the sleep
  print("STREAMING in_flight=%s" % left)
  ```

  The whole editor is blocked while it waits. Each call that waited leaves `LogContentStreaming: Blocking on texture streaming: N ms (K still in flight)` in the editor log. A SceneCapture is not a streaming view: what the streamer "wants" for it is what the script asked for (prestream / full load), which is why the request comes first.
- **Writing a render target to a PNG without holding the game thread for the encoding: `unreal.MCPPythonLibrary.export_render_target_png_async(rt, folder, name)` + `wait_render_target_exports(seconds)` (GAP-143).** `unreal.RenderingLibrary.export_render_target` reads the pixels, encodes the PNG and writes the file inside the call. The async export reads the pixels inside the call with the same engine read (so the picture is the target as it is at the call — render into it again right away), then encodes with the same engine encoder call and writes on a worker thread: `<name>.part` first, renamed onto `<name>` when complete. A file under its final name is therefore always a whole PNG; a file of that name from before is deleted at the call. Both answer `""` or a text starting `error: `; a failure after the call returns (encode, write, rename) comes out of the next `wait_render_target_exports`, once. **Call `wait_render_target_exports` before anything reads the files** — it is the completion signal. Only `PF_B8G8R8A8` targets (`RTF_RGBA8`, `RTF_RGBA8_SRGB`); at most four exports in flight (a fifth call waits). The PNG stream is byte for byte the engine export's; the engine's FILE is longer, because it writes the encoder buffer's allocated size and so appends unused heap bytes after the PNG end chunk (a 1280x720 shot: 2.0 MB on disk of which 0.27 MB is that tail, consumer project, 1,117 shots) — compare up to `IEND` + 4 CRC bytes, not whole files.

  ```python
  lib = unreal.MCPPythonLibrary
  if hasattr(lib, "export_render_target_png_async"):
      err = lib.export_render_target_png_async(rt, out_dir, "shot_001.png")   # "" = queued
      ...                                                                     # next renders, next exports
      err = err or lib.wait_render_target_exports(60.0)                       # "" = every file is on disk
      if err:
          raise RuntimeError(err)
  else:
      unreal.RenderingLibrary.export_render_target(world, rt, out_dir, "shot_001.png")
  ```

- **Reading a few pixels of a render target many times: `unreal.MCPPythonLibrary.read_render_target_samples_hex(rt, stride)` (GAP-137).** `unreal.RenderingLibrary.read_render_target(world, rt)` hands Python one colour object per pixel — 921,600 for a 1280x720 target — on every call, whatever the script then looks at. The strided read makes the same engine read (`FRenderTarget::ReadPixels`, whole target, default flags) and returns only pixels `0, stride, 2*stride, …` of that row-major array as one string of lower-case `rrggbb` (alpha left out), so sample `k` is element `k*stride` of `read_render_target`'s result. An 8-bit target only (`RTF_RGBA8`, `RTF_RGBA8_SRGB`); any refusal is a text starting `error: ` (hex digits cannot spell it). A plugin built before this function has no such attribute — test for it, and keep the engine read as the other branch (call the function where it is used; do not keep it in a name — next bullet):

  ```python
  has = hasattr(unreal.MCPPythonLibrary, "read_render_target_samples_hex")
  txt = unreal.MCPPythonLibrary.read_render_target_samples_hex(rt, 8) if has else "error: plugin without the strided read"
  if txt.startswith("error"):
      px = unreal.RenderingLibrary.read_render_target(world, rt)
      rgb = [(px[i].r, px[i].g, px[i].b) for i in range(0, len(px), 8)]
  else:
      b = bytes.fromhex(txt)
      rgb = [(b[i], b[i + 1], b[i + 2]) for i in range(0, len(b), 3)]
  ```
- **Do not keep a function of an unreal class in a name (`f = unreal.SomeLibrary.some_function`) — call it where it is used (GAP-138).** The object the engine hands out for such a function claims a weak-reference slot that lies just outside it (its type borrows `PyCFunction_Type` as base, engine `PyMethodWithClosure.cpp:483`). Used and dropped in one statement it is harmless. Kept in a name of a script it becomes part of the script's reference cycle, Python's collector takes it some call later, reads that slot, and the editor dies inside `python311.dll` — at the start of a LATER, unrelated call. Check an engine with `T = type(unreal.SystemLibrary.get_engine_version)`: it has the defect when `T.__weakrefoffset__ > 0` and `T.__weakrefoffset__ + 8 > T.__basicsize__` (UE 5.7: 40 and 40). The runner withdraws that claim once per interpreter before the first script runs, and only when the defect has exactly the measured shape; `sys._mcp_method_type_guard` says what happened (`'fixed'`, `'not needed'` on an engine without the defect, `'left alone: …'` / `'failed: …'` with the reason — then the rule above is the only protection), and anything but `'not needed'` is written to the log once. A plugin binary built before the guard, and Python run outside `editor_python_run` / the `py` path of `editor_console_exec` before the first runner call, have no guard.
- **Each call is isolated.** A call gets fresh globals: a variable, import or function defined by one call does not exist in the next. This is the default and what you want for one-off scripts.
- **`session: "<name>"` opts into persistence.** Calls that pass the same name share one namespace for the life of the editor process — build state up over several calls (`session_names` in the result lists what it holds). `reset_session: true` empties it first. Different names are independent; a call without `session` never sees any of them. Names are 1–64 characters of letters, digits, `_`, `.`, `-`. The `py` path of `editor_console_exec` gets the pre-import too but has no sessions.

- **Success:** `{ok: true, mode: "file"|"source", stdout, stderr, exception: null}` — the two streams are returned separately.
- **The script raised** (any exception, a `SyntaxError`, or a non-zero `sys.exit`): the call is an **error envelope** — `error_code: internal`, `error: "Python raised <Type>: <message>"` — and its `result` still carries `stdout`, `stderr` and `exception: {type, message, traceback}`. A failing script is never reported as success.
- **Never ran:** a missing file is `invalid_path`; neither or both of `file`/`source` is `invalid_argument`; a project without the Python Editor Script Plugin is `feature_disabled`.
- **Took longer than `timeout_ms`** (1000–600000 ms, default 60000): the call returns `timeout` with `result.still_running: true` — or `engine_busy` with `command_executed: false` if the script never started. **The script is not stopped** — nothing can interrupt it — and what it prints from then on is lost. Until it returns, every other tool answers `engine_busy` immediately and `mcp_status` shows `python_in_flight: true` (§1.13). Do not re-run a timed-out script blindly; read back the state it was changing. Give a script that is legitimately slow a larger `timeout_ms` rather than letting it time out.
- **Do not load assets from a script while PIE is running.** The editor's asset-scripting helpers refuse during play (they log `The Editor is currently in a play mode.` and return nothing), and a script that called `unreal.load_asset` on an asset not yet in memory while PIE ran has been observed not to return for over two minutes. Load what the script needs before `pie_start`, or stop PIE first. (Why that call stalled has not been established — `docs/BUGS.md` GAP-098.)
- **Do not call `unreal.NavigationSystemV1.*` from a script while PIE is running — use the `navigation_*` tools (§2.24).** Every navigation query the engine reflects to Python is a **static** function (`project_point_to_navigation`, `find_path_to_location_synchronously`, `get_path_length`, `get_random_reachable_point_in_radius`, …) — there is no instance route. While PIE runs, the editor hooks every script call (`UEditorEngine::OnScriptExecutionStart`, `PlayLevel.cpp:2281-2290`; the hook is bound only during play) and asks the call's context object for its world; for a static call that object is the **class default object** of `UNavigationSystemV1`, whose `GetWorld` raises an engine **ensure** (`NavigationSystem.h:297`). The ensure is "handled" — the call still returns — but it writes a callstack to the log and **pops a crash-report window on the owner's screen** (an ensure reports its first hit in an editor session; later hits are silent, which makes it look intermittent). Passing `mcp_pie_world()` as the world-context argument does not help: the ensure fires on the way *into* the call, before the argument is looked at. So from Python, navigation can be queried only with PIE **stopped** (assert `mcp_pie_world() is None` first); during PIE use `navigation_inspect` / `navigation_project_point` / `navigation_find_path`, which query the world's own navigation system instance from C++ (they answer for the editor world as well, PIE running or not). The same hook applies to any other static call on a class whose default object's `GetWorld` asserts; navigation is the one that has bitten.
- **A long inline `source` needs plugin protocol 5.** Against an older plugin the server refuses an `editor_python_run` whose wire message is over 8191 bytes and contains any escape (every multi-line script does) — that combination could crash the editor (§1.14). Use `file:` there.
- Only `print()` / `sys.stdout` / `sys.stderr` are captured. `unreal.log()` writes to the editor log — read it with `editor_read_logs`.
- It runs synchronously on the editor's game thread, so the editor (and every other agent's call) waits for it: keep scripts short and bounded. No `dry_run`. It is the same trusted-operator escape hatch as `editor_console_exec` — a typed tool is still preferable when one exists.

`editor_console_exec` with a `py …` command goes through the same runner. Its result keeps the old shape (`output` = stdout followed by a `[stderr]` section) and adds `python_ok`, `python_mode`, and — when the script raised — `python_exception`; it stays a *success* envelope, so check `python_ok`. `py "<path>.py"` naming a file that does not exist is `invalid_path` (it used to evaluate the quoted path as a Python string and report success — [`BUGS.md` GAP-074](BUGS.md)).

**GPU profiling — `editor_gpu_sample`, `editor_gpu_compare`.** Measured rendering cost with a noise estimate, so "does X cost more to render" gets a number, not an impression.

- **What is measured, per frame** (the `stat unit` sources, read once per engine frame by a sampler on the editor's core ticker — after that frame's world tick and viewport draw): `frame_ms` (wall time between frames), `game_thread_ms` / `render_thread_ms` / `rhi_thread_ms` (busy time, waits excluded), `gpu_ms` (the GPU's busy time — one value per **GPU** frame from the RHI GPU profiler's frame history, so none repeated or skipped), `draw_calls`, `primitives`, and the render resolution. Each metric comes back as `{n, mean, median, p95, min, max, stddev, se, se_method}`; p95 and the median interpolate between ranks (numpy's default).
- **GPU pass breakdown** (`pass_breakdown`, default true): UE 5.7's RHI GPU profiler (which replaced `FRealtimeGPUProfiler`) emits every GPU stat (`BasePass`, `ShadowDepths`, `Translucency`, `PostProcessing`, `Lights`, Nanite, Lumen, …) per frame to the CSV profiler when `r.GPUCsvStatsEnabled` is on. The sampler turns that cvar on for the window, runs a CSV capture of exactly the sampled frames (written under `Saved/Profiling/MCPGpuSample/<sample_id>/`), restores the cvar, and the server parses the `GPU/*` columns into `passes[]` (largest mean first). The profiler appends a column whenever a series first reports mid-capture, so the parser reads the column list from the file's trailing header and aligns each row from its start (GAP-126 — before that fix, rows that had grown were read shifted and passes showed impossible values). Sanity check any breakdown: the passes sum to just under `gpu_ms`. Each pass is the stat's **exclusive** time on graphics queue 0; `Unaccounted` is queue time no stat covered. Async-compute work overlaps graphics, so passes need not sum to `gpu_ms`. A CSV capture already running (someone's `csvprofile start`) is left alone — the sample then has no breakdown and says why (`passes_unavailable`). The capture costs a little CPU; keep `pass_breakdown` the same on both sides of an A/B.
- **Fixed pose (PIE).** Pass `location` + `rotation` (+ `fov`) — straight from `editor_viewport_get_camera`. The view is parked there through `pie_capture_from_pose {restore:false, render:"window"}` (pose verified against the rendered frame; the image path is returned as `pose_capture.path` — the record of what was measured) and handed back afterwards (`restore_view`, default true; `false` leaves it parked for the next run). `render:"window"` is deliberate: an offscreen capture switches the real viewport's world rendering off, and a minimized window draws ~1 pixel — neither measures the real view. There is no pose for the editor viewport (GAP-124): measure what it shows.
- **Waiting.** The call returns when the sample is done: warm-up + frames at the editor's frame rate, plus up to ~20 s for the CSV file. One sample runs at a time (a second start is `engine_busy`). `timeout_seconds` (default 120) bounds the frames; a sample that does not finish returns `timeout` with the partial result attached.
- **Warnings worth acting on** (`warnings[]`): no GPU frame times (a `-nullrhi` / headless editor has no GPU — `gpu_ms` is `null`, never a fake 0); fewer GPU frames than engine frames (a non-realtime editor viewport only redraws on change); the 3 fps background CPU throttle; shader compiles or PSO precaches still running; the render resolution changed (dynamic resolution, a resized window); realtime level viewports drawing alongside PIE (their GPU cost is inside `gpu_ms`); PIE started/stopped mid-window; a minimized PIE window; vsync / `t.MaxFPS` capping `frame_ms`.

**Getting stable numbers.**

| Setting | Why | How |
|---|---|---|
| Fixed resolution | GPU time scales with pixels | Same PIE window size for every run; `r.DynamicRes.OperationMode 0` if the project uses dynamic resolution (`resolution.changed` must be false) |
| Vsync off, no frame cap (or the same cap for both runs) | a cap turns `frame_ms` / `game_thread_ms` into "time until the cap" | `editor_console_exec "r.VSync 0"`, `"t.MaxFPS 0"`. `gpu_ms` and passes are GPU work and survive a cap |
| No background throttle | 3 fps distorts everything per-frame | a `pie_start`-started session is never throttled; otherwise `editor_set_unattended {enabled:true}` (`context.throttled` must be false) |
| Compiles settled | compiling shaders / PSOs and placeholder materials skew both sides | `editor_perf_snapshot.last_frame.shader_jobs_remaining` and `pso_precache_requests` at 0 before sampling |
| Warm-up | the first frames at a new view have no temporal history, streaming in flight | `warmup_frames` 60+ (more after a level load or a material switch) |
| Same viewport layout | realtime editor viewports render too | same layout across runs, or turn level-viewport realtime off during PIE |

**A/B with `editor_gpu_compare`.** Pass the `sample_id`s: `baseline: [...]`, `candidate: [...]`. Shape: `metrics` is an **object keyed by metric name** (`metrics.gpu_ms`, …) — the same shape as `editor_gpu_sample`'s `metrics`; `passes` is a **list** in both tools, because its order carries meaning (largest mean first in a sample, largest |delta| first in a comparison). For every metric and every pass in any run: `baseline_mean`, `candidate_mean`, `delta` (candidate − baseline), `delta_pct`, `median_delta`, `ci95`, `noise_ms`, `noise_method`, `verdict`. How the noise is estimated (stated in every result as `noise_model`): frames are correlated, so each run's standard error comes from **non-overlapping batch means** (10 contiguous batches) or s/√n, whichever is larger; with **two or more runs per side** the spread of the run means (run-to-run drift) is measured too and the larger is used; the 95% interval is `delta ± t(Welch df) · √(se_b² + se_c²)`; `noise_ms` is its half-width — the smallest difference this data can tell from zero. `verdict` is `increase` / `decrease` only when the interval excludes 0; otherwise `inconclusive` — which means "not distinguishable at this noise level", **not** "costs the same". **A pass that did not report in a run that has a pass breakdown ran 0 ms there** and is counted as a zero series over that run's GPU frames (the row's `absent_runs: {baseline, candidate}` says how many runs were zero-filled; GAP-130) — so a pass that appears or disappears in the candidate is a measured increase / decrease, and a side's mean is always over all its runs. `missing_in_baseline` / `missing_in_candidate` means that side has **no pass breakdown at all** (not requested, CSV busy or failed). `does_not_prove[]` lists the rest: one run per side cannot see drift; a real difference between runs is not proof the change caused it (anything else that differed is confounded); passes can trade cost with no total change. So: **interleave** (A, B, A, B — 2+ runs per side), same pose, same map state. Samples live in the server process (the last 64; a server restart forgets them).

**Not built yet (GAP-125):** shader-complexity / quad-overdraw captures and material instruction counts as typed tools. Today: `editor_python_run` with `unreal.MaterialEditingLibrary.get_statistics(unreal.load_asset(path))` (blocks while the material's shaders compile; PIE stopped), and `editor_console_exec "viewmode ShaderComplexity"` / `"viewmode QuadOverdraw"` in PIE before a `pie_capture_from_pose` — unverified by the tool, needs the game's cheat manager, and the first use compiles debug shaders.

Code: `Private/Commands/MCPGpuProfile*.{h,cpp}` (sampler, engine sources with file:line), `src/server/src/gpu/` (statistics, CSV parser, results, comparison), `src/server/src/domains/editor_gpu.ts`. Bugs / limits: [`BUGS.md`](BUGS.md) GAP-123 … GAP-125.

**Build lock (multi-agent coordination).** A C++ build (e.g. `scripts/build-editor.ps1`)
recompiles with the **editor closed**, so during a build every bridge/editor call
fails — which agents easily misread as a crashed session. An in-memory build lock
on the MCP server serializes builds:

- The build scripts **acquire** the lock (over `POST /build/acquire`, sending their
  own PID) before building and **release** it in a `finally` (even on failure). A
  second concurrent build is **refused** — the script prints "Sorry, you can't build
  right now…" and exits 75. The scripts **fail open**: if the MCP server is down,
  the build proceeds without coordination.
- A crashed/aborted build frees the lock almost immediately via a **PID-liveness
  check** (the server checks the build process is still alive); a build that hangs
  while alive is reclaimed after the TTL (`UNREAL_MCP_BUILD_LOCK_TTL_MS`, default
  45 min).
- **`build_status`** (MCP tool) tells an agent whether a build is in progress (holder
  label/pid/target) AND whether the editor is reachable — the one call to run when
  editor calls start failing or a session seems dead. When the editor is unreachable
  *because* of a build, the bridge error says so (`engine_busy`, "EXPECTED during a
  build, NOT a crashed session") instead of a bare connection failure.
- In-memory: a server restart clears the lock. Builds run **exclusively**; everything
  else (file edits, reads) proceeds side-by-side.
- **`editor_build_game_target` takes the same lock** in-process (the server's own PID as
  holder) and releases it when UBT exits, so a tool build and a script build take turns
  and `build_status` names either one. It refuses (`engine_busy`, `build_in_progress:
  true`, `holder`) instead of waiting while the lock is held ([`BUGS.md` GAP-067](BUGS.md)).

### 2.18. PIE — Play In Editor (`pie_*`)

| Tool | Behavior |
|---|---|
| `pie_start(map_path?, requester?, fail_on_blueprint_errors?, in_viewport?, net_mode?, num_clients?, single_process?, window_width?, window_height?)` / `pie_stop(session_id?, restore_editor_map?)` | Lifecycle (lease-serialized — see below). `map_path` replaces the editor's loaded map and it **stays** loaded — see **The map `pie_start` loads stays loaded**. `net_mode`/`num_clients`/`single_process` override the Play settings for one session — see **Net mode**; `window_width`+`window_height` size the session's PIE window — see **Window size** |
| `pie_lease_release(force?, stop_pie?)` | Release the PIE lease and report who held it; `force: true` takes it from a dead/stuck holder |
| `pie_get_state` | Current PIE state (running, world info), the editor's loaded map (`editor_map`, `editor_map_dirty`, `editor_map_before_pie_start`) + the full lease/queue readout; protocol 6+: `unattended` {throttle, frame_rate} and `pie_window` {minimized, cloaked, foreground, …} (§1.15) |
| `pie_query(query?, filter?, limit?)` | Read the **live PIE world** — the editor-world actor tools never see PIE-spawned actors. `query`: `summary` (default), `players`/`player`/`pawn` (piloted pawn + camera POV), `actors` (substring-filtered, capped by `limit`), `all` |
| `pie_send_keystrokes(actions, injection?, focus_viewport?, game_only?, pie_instance?)` | Synthetic keyboard events in order (per-event `delay_ms`/modifiers). `injection`: `slate` (default) or `player_controller` — see **Synthetic input** below. **`Escape` ends PIE unless `game_only: true`**. `pie_instance` (protocol 17) names the PIE world — see **Several PIE windows** |
| `pie_send_mouse(x, y, event_type?, wheel_delta?, button?, coordinate_space?, modifiers?, pie_instance?)` | Synthetic mouse event (`move`/`pressed`/`released`/`click`/`wheel`). `x`/`y` are **PIE-viewport pixels** by default — see **Synthetic input** below. `pie_instance` (protocol 17) names the PIE world and refuses a point another window would receive (`click point covered by another window`) — see **Several PIE windows** |
| `pie_inject_input_action(action_path, value?)` | Fire an **Enhanced Input** action (one-shot press) on the PIE player — the typed way to trigger event-driven actions (jump, vault, dash) that synthetic keystrokes can't fire; only continuous/axis input survives key simulation |
| `pie_capture_from_pose(location, rotation, fov?, aspect?, restore?, filename?, directory?, render?, width?, height?, require_ui?)` | Screenshot from an **exact camera pose** through the real game render path — the sanctioned capture rig (below); `render: auto` also works with the PIE window minimized (offscreen, §1.15) |
| `pie_tooltip_read(widget_name \| widget_path, index?, include_unconstructed?, subtree_depth?, subtree_max_nodes?)` | A UMG widget's tooltip as UMG and Slate hold it, the tooltip a cursor resting on it would get, visibility / enabled / geometry and a subtree — no hover needed. Read-only. See **Tooltips** below |
| `pie_tooltip_show(widget_name \| widget_path, index?, include_unconstructed?, duration_ms?)` / `pie_tooltip_hide()` | Put the widget's own tooltip up through the engine's spawn path and hold it (default 8 s); hide it. No dry run. See **Tooltips** |
| `pie_tooltip_capture(filename?, directory?)` | PNG of the PIE viewport with the shown tooltip window composited in (+ the tooltip alone). The only capture that includes a tooltip. See **Tooltips** |

For AI-agent runtime introspection during PIE, see §2.19. For console commands during PIE, use `editor_console_exec`.

**Synthetic input (`pie_send_keystrokes`, `pie_send_mouse`).** Read the VERBOTEN rule at the top of `CLAUDE.md` first: these exist to *stimulate* a scenario a deterministic test then observes, not to play the game. Where an event enters the engine decides who sees it:

| `injection` (keys) | Enters at | Seen by |
|---|---|---|
| `slate` (**default**) | the Slate application — `FSlateApplication::ProcessKeyDownEvent` / `ProcessKeyUpEvent`, where a hardware key enters | Slate input preprocessors (`IInputProcessor` chains — a global Escape handler, an input-mode detector), then the focused widget (in-game UI included), then the game viewport → PlayerController → Enhanced Input |
| `player_controller` | `APlayerController::InputKey` directly | the PlayerController and Enhanced Input only — **no** preprocessor, widget or viewport |

`slate` is the default because it is the path a real key press takes: a test that passes with it exercises the same routing a player does, and a key consumed by a preprocessor or by focused UI is consumed here too. `player_controller` is the previous behaviour, kept for pure gameplay input that must not depend on (or disturb) keyboard focus. Each event's result reports the `injection` actually used — a mouse-button key (`LeftMouseButton` is a pointer event in Slate, not a key) or a PIE world without a viewport falls back to `player_controller` and says so in `note` — plus `handled`, `focus_changed` and `focused_widget`.

- **Focus.** A Slate key goes to whatever holds keyboard focus. With `focus_viewport` omitted, the PIE viewport is focused **only when focus is currently outside the game** (so the key cannot land in an editor panel), and an in-game menu that already holds focus keeps it. `focus_viewport: true` always focuses the viewport itself (taking focus from in-game UI); `false` never touches focus. Focusing the viewport takes keyboard focus from the editor window. Under `player_controller`, `focus_viewport: true` is the old opt-in that keeps a *held* key alive across the engine's flush-on-focus-loss.
- **⚠ Escape ENDS the PIE session — unless you pass `game_only: true`.** The editor binds its play-session commands to plain keys — **Stop is `Escape`** by default (`FPlayWorldCommands::StopPlaySession`) — and consults them *before* the PlayerController is offered the key (`UGameViewportClient::InputKey` → `UEditorEngine::ProcessDebuggerCommands`), so gameplay input (Enhanced Input, `InputKey` bindings) never gets to "consume" it first; only something earlier in Slate's routing does — an input preprocessor, or a focused in-game widget, that reports the key handled. A Slate-injected `Escape` that reaches the game viewport therefore stops PIE exactly as a hardware one does, and your next call finds no session. To press Escape *in the game* (close a menu, open a pause screen), send it with **`game_only: true`**: for that one event the matching editor command is switched off, while Slate preprocessors, the focused widget and the PlayerController receive the key normally. Every key-down result reports `editor_play_command` (e.g. `"StopPlaySession"`, or `null`) and `editor_play_command_suppressed`; a result with a command and `suppressed: false` carries a `warning` — the editor acted on the key and the game did not see it. `game_only` covers every play-session shortcut (Stop, Pause, Step…) under whatever key the user has bound; it is per-event and persists nothing. `injection: "player_controller"` also never triggers them, but skips Slate entirely (no preprocessor or widget sees the key).
- **No text entry.** Only key down/up events are generated, not character events — this does not type into a text box.
- A key sent as `pressed` stays down until you send `released`.

`pie_send_mouse` always enters at the Slate application (preprocessors → the mouse captor, else the widget under the point → game viewport → PlayerController), built like a hardware event (the mouse user, the cursor pointer, the live pressed-button set). The real OS cursor is not moved. With the PIE window **minimized**, a `viewport` / `window`-space event is refused (`engine_busy`, `requires_visible_window: true`, nothing sent; protocol 6): Slate hit-tests on-screen window geometry and skips a minimized window, so the click would land on the editor. The window need not be focused, in front or on the current virtual desktop (§1.15).

- **`coordinate_space`** — `viewport` (**default**): pixels from the top-left of the PIE game viewport, i.e. the pixels of a game-viewport screenshot; a point outside the viewport is `out_of_range`. `window`: pixels from the top-left of the window hosting the PIE viewport (title bar, tabs and toolbars included — the two differ by exactly that chrome). `screen`: absolute desktop pixels; the only space available outside PIE. The result echoes `screen_x`/`screen_y` and the viewport's on-screen rectangle. *Before GAP-076 the tool took desktop pixels only and called them "screen (x,y)".*
- **`event_type: "click"`** delivers move + press + release in one editor tick. Use it to actuate a UI button: a button fires on release only while it is still hovered, and hover is re-evaluated from the *real* cursor position on the next tick, so a separate `pressed` then `released` can lose the click. Use separate `pressed` / `released` events when gameplay needs the button **held** across frames.
- **`event_type: "wheel"`** with **`wheel_delta`** (required, non-zero, in notches — the unit the OS delivers: +1 = one notch away from the user, a ScrollBox scrolls toward its start / up; -1 = toward the user, toward its end / down; fractions allowed) hovers the point, then sends one wheel event through `FSlateApplication::ProcessMouseWheelOrGestureEvent`, as hardware does: input preprocessors, then the mouse captor if any (in game-only input mode the game viewport, which hands it to the PlayerController as `MouseWheelAxis` / `MouseScrollUp|Down`), else the widget path under the point, bubbling — so a wheel over an inventory row scrolls the ScrollBox that contains it. `handled` is whether a widget consumed it (a ScrollBox reports handled only when it actually scrolled — at the end of its range it passes the event on). `wheel_delta` on any other event type is refused. Same coordinate spaces and minimized-window refusal as the other events; protocol 7 (GAP-114 — before it, scrolling a list needed Python `ScrollBox.scroll_to_end`).
- **`modifiers`** `{shift, ctrl, alt, cmd}` are carried on the pointer event — what Slate/UMG widgets read (`ctrl`+click). Gameplay code that *polls* a modifier key needs that key held with `pie_send_keystrokes`.
- **Diagnostics in the result:** `widget_under_point` (the Slate widget type that was hit), `over_pie_viewport`, `handled`, `app_active`, `viewport_button_down` (does the game viewport consider the button held; not for move/wheel), on a release `release_forced_to_viewport`, and on a wheel `wheel_delta` (with `button: null`).
- **Releases always reach the game.** A hardware release returns to whatever saw the press because the viewport captures the mouse on press — but only while the editor is the foreground application. In an agent-driven editor it often is not, the release is then hit-tested, and anything that appeared under the point since the press swallows it, leaving the game's button stuck down (no Enhanced Input `Completed`). When the PIE viewport still reports the button down after a release was routed, the tool delivers the release to the viewport directly and sets `release_forced_to_viewport: true`.
- For event-driven actions prefer `pie_inject_input_action`; for anything a deterministic arrange/observe primitive can do, prefer that over input.
- **Every result names its target** (reporting only, every protocol-17 binary): `pie_instance` (the `FWorldContext::PIEInstance` used), `pie_instance_requested`, `pie_window` {`title`, `screen_x`, `screen_y`, `width`, `height`}; the mouse adds `receiving_window` (same shape) and `event_route` (`mouse_captor` | `hit_test` | `none`).

**Several PIE windows (`pie_instance`, plugin protocol 17, GAP-120 partial / GAP-140).** With `net_mode` `listen` or `client` (§2.18 **Net mode**) each client has its own PIE window. Without `pie_instance` the input tools use the first PIE world with a viewport — exactly as before — and a mouse point is hit-tested across **every** Slate window, so with two play windows it can land in the other one. Pass `pie_instance` (= `pie_get_state` `worlds[].pie_instance`) to name the target:

- Refused before anything is sent: PIE not running (`not_in_pie`); no PIE world with that index (`out_of_range`, `pie_instances[]`); a world with no viewport — the dedicated server of `net_mode: "client"` (`invalid_argument`).
- **Mouse.** `viewport` / `window` coordinates map through **that** instance's viewport and window (a minimized one → `engine_busy`, `requires_visible_window`). Then the tool asks Slate which window would receive the event — the mouse **captor's** window if a widget holds mouse capture, else `FSlateApplication::LocateWindowUnderMouse(point, GetInteractiveTopLevelWindows())`, the same call Slate makes on the event (it first takes the OS window under the **real** cursor if that is a Slate window, then walks the windows back to front). Unless that is the target window or one of its child windows, the event is **refused, nothing sent**: `engine_busy`, `window_covered: true`, an error starting **`click point covered by another window`** (or `mouse captured by another window` / `no window would receive the event at this point`) naming both windows' titles and rects, with `pie_window`, `receiving_window`, `event_route`, `screen_x`/`screen_y` (and `viewport_button_down` for a button event — a refused `released` leaves the game's button down; release it at an uncovered point).
- **Keys.** The target world's PlayerController under `player_controller`; under `slate` the key is sent only when keyboard focus is inside that instance's viewport after the `focus_viewport` policy ran (omitted: the viewport is focused when focus is outside it) — otherwise `engine_busy`, nothing sent.
- **The harness does not bring a window forward.** Slate reorders its window list only when a window is added or the OS activates one (`FSlateApplication::ProcessWindowActivatedEvent` → `FSlateWindowHelper::BringWindowToFront`); there is no public call that reorders it without activating a window, and activation moves OS focus and z-order — visible to whoever is at the desk. Move the covering window, or click where the target is uncovered.

**Reproducible in-game screenshots (`pie_capture_from_pose`).** This is the
sanctioned "fixed capture rig" required by CLAUDE.md / `docs/TESTING.md` before any
screenshot-based visual verdict — a deterministic pose, zero stateful navigation.
It puts a rig camera at the pose, points the local player's view at it (instant),
verifies that the viewport really drew from that pose, captures the game viewport,
then (with `restore:true`, the default) hands the view back and destroys the rig
camera. Feed it `location`/`rotation`/`fov`/`aspect` from
`editor_viewport_get_camera` to reproduce a human-framed editor shot in-game (the
`/capture-pose` skill wraps this pairing). Returns `result.path` once the bridge
confirms the file. Never hand-fly the PIE camera to a spot and screenshot — that is
the verboten play-acting.

*What is captured.* The **live game viewport** — the frame a player would see from
that pose: scene, the game's post-processing, HUD/UMG, and the game's own
letterboxing. It is deliberately not a scene capture to a render target (that would
drop the UI and use different post-processing, and could not park the live view for a
recording). Differences from an ordinary frame of play: camera modifiers and shakes
are bypassed; "owner no see" / "only owner see" visibility follows the view target,
which is the rig camera. With `render: "window"` the image is read from the OS window;
with `render: "offscreen"` it is drawn into a render target instead (see *Render paths*).

*The pose is parsed strictly.* `location` is `{x,y,z}` and `rotation`
`{pitch,yaw,roll}` in degrees — the objects `editor_viewport_get_camera` returns.
Anything the handler cannot read is `invalid_argument` (and `invalid_params` at the
server); `fov` must be in (0,180). A pose is never silently replaced by a default.

*The pose is enforced, then verified against the drawn frame.* A game that owns its
camera — a spectator following another pawn, a cinematic, a camera manager that
re-targets every tick — would otherwise take the view back. So after every world tick
(once the game has made all its camera decisions for the frame, before the frame is
drawn) the tool re-asserts the rig camera and writes the pose into the player's
camera cache. It then reads the engine's own record of the views the game viewport
**drew** that frame — not the cache it wrote — and requires **three consecutive
drawn frames** within 1 unit and 0.1° of the request (and `fov` within 0.05°, when
`fov` was passed) before it grabs the viewport.

*The result says what was rendered:*

| Field | Meaning |
|---|---|
| `requested_pose` | `{location, rotation, fov?}` as parsed from the call |
| `rendered_pose` | `{location, rotation, fov, horizontal_fov}` of the drawn frame; `null` if nothing was drawn. `fov` is what the camera manager hands the renderer; `horizontal_fov` is measured from the drawn projection (differs when the player's aspect-ratio axis constraint is not "maintain X FOV") |
| `pose_error` | `{location_units, rotation_degrees, fov_degrees}` — rendered vs requested |
| `pose_verified`, `verified_frames` | `true` / 3 on success |
| `viewport_size`, `window_minimized`, `viewport_usable` | `{x,y}` of the game viewport in pixels; whether the PIE window is minimized; whether a frame drawn now would count (not minimized, at least 64 x 64) |
| `image_size` | `{x,y}` of the image that was grabbed (success), or of what the grab found when it refused |
| `render_requested`, `render_path`, `switched_to_offscreen` | `auto` / `window` / `offscreen` as asked; the path that produced the image (`window` or `offscreen`); `true` when `auto` moved to offscreen because the window was minimized mid-capture |
| `ui_layer_included` | `false` for an offscreen image: no Slate/UMG layer |
| `window_cloaked` | the PIE window is on another virtual desktop |
| `offscreen_size`, `offscreen_size_source`, `offscreen_draws` | offscreen only: the render size; where it came from (`request`, `viewport`, `last_visible_viewport`, `play_settings`, `default`); how many offscreen draws were made |
| `view_target_before`, `view_target_was_own_pawn` | the **game's** view target (never a rig camera); `false` = the player was viewing something other than its own pawn, e.g. spectating |
| `view_was_parked` | the view was already on the rig camera when the call arrived |
| `view_target_reasserted_frames` | world ticks in which the game had moved the view away and the rig took it back |
| `restored`, `parked`, `view_target_restored_to` | what happened to the view afterwards |

*Failure is explicit.* If three matching frames do not arrive within 8 s the call
fails with `engine_busy` and writes **no file**; the error says which case it was —
the PIE world did not tick, the viewport drew nothing (window hidden), the viewport
drew no **usable** frame (window minimized, or the game viewport smaller than
64 x 64 pixels), or the frame was drawn from another pose (a `GetPlayerViewPoint`
override, a locked FOV, a locked view, a scene view extension) — and its `result`
carries the same fields as above. It never returns a picture of some other view.

*A frame only counts when the viewport is usable.* A **minimized** PIE window keeps
ticking and the engine keeps recording the view as drawn at the requested pose — but
into a viewport of about one pixel. So a drawn frame counts toward the three only
when the PIE window is not minimized and the game viewport is at least 64 x 64
pixels (`viewport_size`, `window_minimized`, `viewport_usable` in the result). With
`render: "window"` a window that is already minimized or degenerate when the call
arrives is refused at once (`engine_busy`, the view is not touched) and one minimized
mid-capture fails after the 8 s; with `render: "auto"` (default) both cases render
offscreen instead. The image itself is written to a temporary file and moved to the
output path only if it is at least 64 x 64 (`image_size`); a failed capture leaves
nothing at the output path. (With Pixel Streaming loaded, minimizing the PIE window
raises an engine ensure in the streaming plugin's back-buffer hook,
`OverrideDesc.Extent.Y >= 1` — an ensure, not a crash, raised by the minimize itself;
the offscreen path does not resize or touch the real viewport and does not add to it.)

*Render paths (`render`, plugin protocol 6).*

| `render` | Image | Needs |
|---|---|---|
| `"window"` | the PIE window read back (PrintWindow): scene, post-processing, HUD **and Slate/UMG** | the window un-minimized, viewport ≥ 64 x 64 (it may be behind other windows) |
| `"offscreen"` | the game viewport client's frame drawn into a render target of `width` x `height`: the same player view, view target, post-processing and scene view extensions, the HUD canvas (`AHUD`) and the debug canvas — **no Slate/UMG layer** | nothing visible: works minimized, cloaked, unfocused |
| `"auto"` (default) | `window` when the window is usable and not cloaked, otherwise `offscreen`; a window minimized mid-capture switches the capture to `offscreen` | — |

The offscreen path is the engine's high-resolution-screenshot technique (a dummy viewport handed to `UGameViewportClient::Draw`), run once per engine frame. Its pose check uses only the view records **that offscreen draw** appended, the same three-consecutive-frames rule applies, and it reads back only after at least **8** offscreen draws (a view state drawn at a new size has no temporal history yet). While it runs the real PIE viewport stops rendering the world (it would otherwise reset the player's temporal AA/TSR history at its ~1-pixel minimized size every frame) and resumes when the capture ends. Size: `width`/`height` (64-8192, both or neither; they select offscreen under `auto` and are refused with `window`), else the viewport's own size while usable, else its last usable size this session, else the Play settings' new-window size, else 1280 x 720. **Why no UI:** UMG widgets are Slate widgets composited inside the window, laid out and DPI-scaled from the live scene viewport's size — about one pixel while minimized — so an offscreen copy would be laid out for a one-pixel screen. `require_ui: true` refuses (`engine_busy`, the view untouched) whenever the capture would be offscreen. A protocol-5 plugin ignores these parameters, so the server refuses `render: offscreen|window`, `width`/`height` and `require_ui` below protocol 6 (`feature_disabled`); plain `auto` needs no gate (an old plugin refuses a minimized window, as before).

*Restore and park.* The tool keeps one rig per PIE session. It records the game's
view target only when the view is not already on its own camera, and keeps that
record current if the game moves the view while the rig holds it. `restore:true`
hands the view to that target (else the pawn, else the controller) and destroys the
rig camera — **including a view an earlier `restore:false` call left parked**.
`restore:false` **parks** the view: the rig camera stays and the pose stays enforced
every tick — the game cannot take the view back — until a later call with
`restore:true` or the end of PIE; a further `restore:false` call moves the same
camera. A file already at the output path is replaced.

Needs plugin protocol 4: against an older plugin the tool is refused with
`feature_disabled` — those binaries read the pose as the world origin and reported
success (`docs/BUGS.md` GAP-097).

**PIE lease (multi-agent coordination).** One editor runs one PIE world, so
`pie_start`/`pie_stop` are serialized by an in-process **lease** keyed by MCP
session (one agent = one session). Behaviour an agent must handle:

- `pie_start` when the lease is **free** → you get it and PIE starts (the normal
  `status:"starting"` result, plus a `result.pie_lease` block with `state:"started"`).
- `pie_start` when **another agent holds it** → `status:"error"`,
  `error_code:"pie_busy"`, with your FIFO `result.pie_lease.position`. **This is not
  a failure to abort on — call `pie_start` again to keep your place.** You are
  promoted when the holder calls `pie_stop` or goes silent. `pie_start`
  long-polls (~25s) so it often resolves the moment the holder finishes.
- **The lease has no time limit while its holder is active.** There is exactly one
  way to lose it without calling `pie_stop` (or PIE/the editor dying): **silence**.
  Every request the holder's session makes — any tool call, from its start until it
  returns — is activity and pushes the lapse point forward
  (`pie_lease.holder.expires_at = last activity + idle_limit_ms`). A holder calling
  tools keeps PIE for hours. The limits on silence:

  | Holder's session | Silent for | Lease lost as |
  |---|---|---|
  | event stream open (`session_state: connected`) | 10 min (`UNREAL_MCP_PIE_LEASE_TTL_MS`) | `expired` |
  | no event stream (`idle`) — typical for a script client | 5 min (`UNREAL_MCP_PIE_HOLDER_IDLE_MS`; 0 = use the 10 min) | `session_idle` |
  | event stream dropped (client killed) | ~45 s (`UNREAL_MCP_SESSION_GONE_GRACE_MS`) | `session_gone` |

  (Before 2026-11-29 the lease *also* expired a fixed 10 minutes after `pie_start`
  no matter how active the holder was — GAP-090.)
- On changeover the lease **stops the stale PIE before the next agent starts** — a
  promoted agent never inherits a session already in use.
- **A holder's own `pie_stop` after a lapse.** If your lease lapsed through silence
  and **nobody has taken it since**, the PIE in the editor is still the one you
  started: `pie_stop` is forwarded (`pie_lease.state:"released"`,
  `pie_lease.lease_lapsed:"<reason>"`), pinned to the engine session id your
  `pie_start` returned so it can only ever stop that session. Only when **another
  session took the lease** in between (or took it with `pie_lease_release
  force:true`) do you get `error_code:"pie_lease_lost"` — the editor's PIE is theirs
  now, and nothing is forwarded.
- **The lease belongs to the MCP session that called `pie_start`.** A different
  client process is a different session: a runner that starts PIE in one process and
  tries to stop it from the next gets `pie_not_holder` (naming the holder, how long
  it has been silent, and when it lapses). Keep one MCP session for the life of a
  PIE run, or take the lease over explicitly with `pie_lease_release force:true`.
- If that stale PIE **cannot be stopped** within the takeover timeout (30s default,
  `UNREAL_MCP_PIE_TAKEOVER_TIMEOUT_MS`), the promoted agent's `pie_start` returns
  `status:"error"`, `error_code:"pie_takeover_failed"` — a clean session could not
  be started and the editor may need manual attention. The lease is **released**
  (`result.pie_lease.state:"start_failed"`) so the next agent can proceed; inspect
  the error, then retry `pie_start`.
- `pie_stop` only succeeds for the lease holder. If **another agent holds the
  lease**, you get `error_code:"pie_not_holder"` and the stop is **not forwarded** —
  it is their session; queue with `pie_start` instead. When the lease is **free** it
  still forwards (cleans up an untracked/orphaned PIE, e.g. one left running across
  a server restart). `pie_get_state` folds the full lease + queue into
  `result.pie_lease` (holder, queue, `you_hold`, `your_position`).
- A **keep-alive reconciler** polls real editor PIE state while the lease is held,
  so a crashed PIE / crashed editor frees the lease *early* (`pie_ended` /
  `pie_failed_start` / `editor_down`) without waiting for the holder to go silent.
  A holder evicted this way gets `pie_lease_lost` from a later `pie_stop` (its
  session is known to be gone). A busy editor is not a down one: while the bridge
  is serving a command this server sent (from any session — e.g. a 5-minute
  `editor_python_run`) the keep-alive does not probe and the `editor_down` clock
  does not run, and a probe that went unanswered because such a command held the
  bridge is not counted either. The clock starts only once nothing of ours is on
  the bridge and the editor still does not answer (`UNREAL_MCP_PIE_EDITOR_DOWN_GRACE_MS`,
  30 s); an editor that dies mid-call drops that call's connection, so it is still
  detected. (Before 2026-11-30 a holder's own long call cost it the lease — GAP-117.)
- A holder that **gracefully disconnects** (MCP session terminate) frees the lease
  immediately. Reconnect is a new session → back of the line.
- **A killed agent's lease is reclaimed automatically** by the same silence rule
  (table above): a client that is killed never closes its MCP session, but its
  **event stream** (the long-lived `GET /mcp` most clients hold open) drops, and
  ~45 s of silence after that evicts it (`session_gone`). A **queued** session that
  stops re-calling `pie_start` for 2 min, or whose session is gone, loses its slot —
  so a silent waiter at the front cannot block everyone behind it.

  The next agent's `pie_start` then stops the orphaned PIE as on any changeover.
  `pie_get_state` shows the holder's `idle_ms`, `idle_limit_ms`, `expires_in_ms` and
  `session_state` (`connected` | `idle` | `gone`).
- **`pie_lease_release(force?, stop_pie?)`** is the explicit override, and always
  reports who held the lease (`result.previous_holder`: `session_id`, `label`,
  `held_ms`, `idle_ms`, `session_state`). Without `force` it releases only your own
  lease; if another session holds it you get `pie_not_holder` with that holder's
  details. `force: true` takes it from whoever holds it — for a holder that is gone
  or stuck — and, with `stop_pie` (default `true`), stops the PIE it was running.
  You should rarely need it; do not use `DELETE /mcp` on someone else's session id.
- State is **in-memory**: a server restart resets the lease and everyone re-queues.
  Tunable via `UNREAL_MCP_PIE_LEASE_TTL_MS` / `_ACQUIRE_CAP_MS` /
  `_TAKEOVER_TIMEOUT_MS` / `_LIVENESS_POLL_MS` / `_STARTUP_GRACE_MS` /
  `_EDITOR_DOWN_GRACE_MS` / `_HOLDER_IDLE_MS` (0 disables the idle rule) /
  `_WAITER_IDLE_MS`, and `UNREAL_MCP_SESSION_GONE_GRACE_MS`.

**Net mode (`pie_start net_mode / num_clients / single_process`, plugin protocol 9, GAP-119).**
Omitted, `pie_start` plays the editor's Play settings (Editor Preferences → Play → Multiplayer
Options; shipped default standalone, 1 client) exactly as before. Any of the three overrides
them **for that session only** — the plugin hands the engine a transient copy of the settings
(`FRequestPlaySessionParams::EditorPlaySettings`); the user's settings are never written.

| `net_mode` | PIE worlds (single process) |
|---|---|
| `standalone` | `num_clients` independent games, no networking |
| `listen` | world 0 is a listen server **with a local player and viewport**; the other `num_clients - 1` are clients connected to it |
| `client` | world 0 is a **windowless dedicated server** (no local player), then `num_clients` clients |

`single_process: false` runs extra clients and the dedicated server as separate processes the
harness cannot see; the engine then saves every dirty package first behind a blocking prompt,
so an override that would do that is refused with `asset_dirty` (`dirty_packages[]`,
`untitled_map`) while anything is unsaved — prefer `single_process: true`. The result reports
`net_mode`, `num_clients`, `single_process`, `net_mode_source` (`request` | `editor_settings`),
`launches_separate_process`, `launch_separate_server_setting` (the user's "Launch Separate
Server", not overridden). While PIE runs, `pie_get_state` adds `net_mode` {…} read back from the
running session, `worlds[]` {`pie_instance`, `world_name`, `net_mode`
(`standalone`|`dedicated_server`|`listen_server`|`client`), `has_authority`, `has_viewport`,
`local_players`, `first`} and, with more than one world, `world_targeting`. **There is no general world
selector yet (GAP-120):** `pie_query`, `editor_console_exec`, `editor_python_run`,
`pie_inject_input_action`, `ai_*`, `kinematics_*` act on the FIRST PIE world — under `client`
that is the dedicated server; `actor_spawn world:"pie"` uses the authority world; `pie_send_mouse`
/ `pie_send_keystrokes` the first world with a viewport, **unless given `pie_instance`** (protocol 17
— see **Several PIE windows** under **Synthetic input**). Below protocol 9 the server refuses the three parameters
(`feature_disabled`): an older binary would ignore them and play the Play settings' mode.

**Window size (`pie_start window_width / window_height`, plugin protocol 11, GAP-131).**
Omitted, the PIE window opens at the Play settings' new-window size (Editor Preferences → Play →
Game Viewport Settings; 0 = 75% of the primary work area) exactly as before. Both given (integers
64-8192, client-area pixels; one alone → `invalid_argument`) open **this session's first PIE
window** at that size — the way to check UI layout in a narrow or short window. The size is set on
the session's transient copy of the Play settings (as for **Net mode**), so it reaches the engine's
own window, the unattended harness window (§1.15) and a separate-process primary client alike.
**The engine itself writes the session's window size and position back into the Play settings
and saves them when PIE ends** (`EndPlayMap`): a sized session would otherwise leak its size into
every later PIE. So the plugin snapshots the persisted window fields (`NewWindowWidth/Height`,
`NewWindowPosition`, `LastSize`, `MultipleInstancePositions`) before the request and puts them
back (and saves) when the session is over (`CancelPIE` / `ShutdownPIE`), or before the next
`pie_start` if the session never started — a later `pie_start` without the size opens exactly as
before. A user's own edit to those fields during a sized session is overwritten by that restore.
Refused with `in_viewport` (`invalid_argument`: the level viewport has no window to size). Further
clients keep the Play settings' client-window size. The result reports `window_size`
{`width`,`height`}, `window_size_source` (`request` | `editor_settings` | `level_viewport`) and
`window_size_note`. Slate clamps a window larger than the work area: **assert the size with
`pie_get_state` → `pie_window.client_size`** (= the request when honoured) and the rendered pixels
with **`pie_window.viewport_size`** — the viewport can be a few pixels taller than the request (a
640×900 request renders 640×902 in UE 5.7: the engine sizes the window for a 34-px title bar and
lays it out at its measured 32; the engine's own PIE windows do the same, §1.15). Below protocol 11 the server refuses the
parameters (`feature_disabled`, nothing sent, lease not taken).

**The map `pie_start` loads stays loaded.** `pie_start(map_path)` opens that map in
the *editor* and then plays it; when PIE ends the editor is still on it, so a later
`pie_start` without `map_path` — yours or another agent's — silently plays that map,
not the one the project was on. To keep this from being a surprise:

- `pie_start` returns `editor_map_before` (what the editor had loaded), `editor_map`
  (what PIE plays) and `map_loaded` (whether a load happened).
- `pie_get_state` and `mcp_status` report `editor_map`; `pie_get_state` adds
  `editor_map_dirty`. Assert on these before a run that depends on the map.
- The "map to go back to" is a **per-session record**: every `pie_start` writes it
  afresh (the editor map it found, the map it plays, its session id) and it is
  cleared when that session ends — by `pie_stop`, or by the engine when PIE ends any
  other way. `pie_get_state` reports `editor_map_before_pie_start` only **while the
  session that displaced the map is running**; it is absent once PIE has stopped and
  is never carried into a later session. (Before 2026-11-29 it was one process-wide
  value that outlived its session and could name a map from hours earlier — GAP-091.)
- `pie_stop` returns the record of the session it stopped: `editor_map_record`
  (`"current"` — written by this session's `pie_start`; `"other_session"` /
  `"none"` — this PIE was not started by that `pie_start`),
  `editor_map_before_pie_start` and `editor_map_played`.
- `pie_stop(restore_editor_map: true)` waits for PIE to end and reloads the earlier
  map, reporting `result.editor_map_restore { restored, editor_map, reason? }`. It
  restores **only from a `"current"` record**, and skips — with the reason — when the
  session has no record of its own, loaded no other map, the current map has unsaved
  changes, the editor is no longer on the map this session played (someone loaded
  another since), `pie_stop` stopped nothing, or the loaded plugin predates the
  per-session record (plugin protocol < 3). It is off by default.

**Blueprints with compile errors.** The engine answers a PIE start with errored
Blueprints by opening a modal "Blueprint Compilation Errors" dialog, which parks the
editor until a human clicks. For a session started through `pie_start` that dialog is
not shown — the start is treated as the engine treats any unattended run, and
proceeds — and the result carries `blueprint_errors: [{name, path}]` plus a `warning`.
Pass `fail_on_blueprint_errors: true` to have the start refused instead
(`asset_compile_failed`, nothing started, lease released). The check covers
Blueprints already in the error state; one that only fails when PIE recompiles it is
not caught up front (the dialog is still suppressed). A dialog from any other source
is handled as in §1.10.

**Spawning into the running game.** `actor_spawn` targets the editor's level by
default — also while PIE runs, where the game never sees the actor (the result then
says so in `note`). `actor_spawn(world: "pie")` spawns into the game world; see §2.4.
From a script, `editor_python_run` pre-defines `mcp_pie_world()` and
`mcp_pie_spawn_actor(...)` for the same world (§2.17, *Running Python*).

The lease codes — `pie_busy`, `pie_lease_lost`, `pie_not_holder`,
`pie_takeover_failed` — are **deliberate
server-side additions outside the closed C++ taxonomy** (§1.2): coordination signals
synthesized in `src/server/src/domains/pie.ts`, never emitted by the plugin.
`result.pie_lease.state` carries the precise outcome alongside the code.

**Tooltips (`pie_tooltip_read` / `_show` / `_capture` / `_hide`, plugin protocol 12, GAP-132).**
`pie_send_mouse move` does **not** raise a tooltip, and no screenshot tool shows one. Slate picks
the tooltip every frame from the **real OS cursor** (`FSlateUser::UpdateTooltip`), only while the
editor is the active application or that cursor is over a Slate window, after it has rested ~50 ms;
a synthetic event moves no real cursor. And a tooltip is its **own top-level window**:
`editor_screenshot` (PIE: `PrintWindow` of the PIE window) and `pie_capture_from_pose` (the game
render) never contain it. So:

- **Assert the text — `pie_tooltip_read`.** Name the widget with exactly one of `widget_name` (UMG
  object name, case-insensitive) or `widget_path` (names outermost first, `/`-separated, crossing
  UserWidget boundaries; any trailing part matches). Only displayed widgets of a PIE world match
  (`include_unconstructed: true` for the rest); several matches → `ambiguous_target` with
  `candidates[]` (pass a longer path or `index`). Assert on **`tooltip.text`** — Slate's live text
  for a text tooltip, else the UMG `ToolTipText` — with `tooltip.has_tooltip`, `tooltip.slate.kind`
  (`text` | `custom_widget` | `delegate_widget` | `other` | `empty` | `none`) and, for a custom
  `ToolTipWidget`, `tooltip.umg.tooltip_widget.texts[]` (its TextBlocks). `hover` replays the
  engine's own leaf-to-root walk at the widget's centre: `tooltip_source` `self` means a hover there
  shows THIS widget's tooltip; `descendant` / `ancestor` / `other` name the widget whose tooltip
  wins instead (`provider_path`) — the check for "the tooltip is on the wrong widget". A
  `ToolTipWidgetDelegate` tooltip is reported but never built (building it runs game code), so its
  text is not read.
- **See it — `pie_tooltip_show`, wait `settle_ms` (300), `pie_tooltip_capture`, `pie_tooltip_hide`.**
  `show` hands the widget's own `IToolTip` to `FSlateApplication::SpawnToolTip` — the engine's
  tooltip window, sizing, placement (widget centre + the engine's 12×8 px cursor offset) and
  fade-in — wrapped so it reports itself *interactive*: the engine otherwise closes a tooltip on the
  next frame when no real hover backs it. It is held until `duration_ms` (250-60000, default 8000),
  `pie_tooltip_hide`, the next `show`, or PIE end. A **real** hover over another widget with a
  tooltip still replaces it (`held_tooltip.last_ended.reason: "closed_by_engine"`). While held,
  **the tooltip window takes mouse input** inside `window_viewport` (that is what interactive
  means to Slate): hide it before clicking anything under it. `capture` reads the PIE viewport
  (game + UMG) and the tooltip window back from Slate's renderer (`TakeScreenshot`) and composites
  them by desktop position → `path` (composite) + `tooltip_path` (tooltip alone), with
  `tooltip_in_image` / `tooltip_viewport` rects; a tooltip overhanging the viewport grows the canvas
  (black there, `tooltip_inside_viewport: false`). Within `settle_ms` of the show it is
  `engine_busy` + `retry_after_ms`; no tooltip up → `window_not_found`. Neither tool needs the editor
  in front; both refuse a **minimized** PIE window (`engine_busy`, `requires_visible_window`).
  `show` refuses a widget without a non-empty tooltip (`invalid_argument`, with the `tooltip`
  report), one not laid out (`engine_busy`), and tooltips disabled app-wide (`Slate.EnableTooltips
  0` → `feature_disabled`).
- Below protocol 12 all four are refused (`feature_disabled`, nothing sent). Not PIE-blocked;
  `show` / `hide` have no dry run.

**Video recording + analysis (`pie_record_*` → `video_analyze`; one-shot `pie_analyze`).**
The recorder captures the live PIE viewport **in-engine** (no external binary):
the 3D scene + UMG/HUD as presented, cropped to the game viewport, downscaled to
FIT `width`×`height` (aspect preserved), H.264 MP4 — plus, by default, the game
audio the player hears (main-submix mix, AAC, sample-clock-synced; `audio:false`
or a missing audio device degrades to video-only, see `result.audio`/`audio_note`).
Output defaults to `<Project>/Saved/MCPRecordings/`. Analysis is **pure
server-side**: the MP4 goes to a video-understanding model; the editor bridge is
never involved and never sees the API key.

| Tool | Behavior |
|---|---|
| `pie_record_start(fps?, width?, height?, bitrate_kbps?, audio?, max_duration_s?, filename?, directory?, wait_for_pie_s?)` | Start recording; returns `recording_id` + output path. `fps:0` = every presented frame (fast/transient behaviour); default 30. `wait_for_pie_s` arms-and-retries until the PIE world is presenting — call `pie_start` then this immediately (no manual sleep) so the opening seconds are captured |
| `pie_record_stop()` | Finalize the MP4: `path`, dimensions, `frames_encoded`/`frames_dropped`, `duration_s`, `bytes`, `stop_reason` |
| `pie_record_status()` | Read-only: active?, `recording_id`, path, `elapsed_s`, frame counters, any encoder error |
| `pie_record_arm(base_name?, …)` / `pie_record_disarm()` | Auto-record **every** PIE session on this editor until disarmed; takes land as `<base_name>_NN.mp4`. Disarm doesn't cut an in-flight take (it still finalizes normally) |
| `video_analyze(path, expected_behavior, criteria?, analysis_fps?, clip_start_s?, clip_end_s?, model?)` | Judge any MP4 (typically `result.path` from `pie_record_stop`) against a stated expectation: structured `verdict` (`matches`/`diverged`/`inconclusive`), summary, timestamped severity-rated divergences, per-criterion results |
| `pie_analyze(expected_behavior, criteria?, duration_s?, capture_fps?, width?, height?, analysis_fps?, model?)` | One-shot composite: record `duration_s` (default 10 s) → stop → `video_analyze`. Drive the scenario yourself (`pie_send_keystrokes` / `pie_inject_input_action`) while it records — the call occupies the session for its whole duration. For anything intricate prefer the explicit `pie_record_*` + `video_analyze` sequence |

Foot-guns:

- **Real RHI + Windows only.** Recording is refused with `feature_disabled` under
  `-nullrhi` (no frames are rendered) and on non-Windows (Media Foundation
  encoder) — known issue, see `docs/BUGS.md` ("PIE video recording requires a
  real RHI and Windows"). Headless CI: launch with a GUI or `-RenderOffscreen`.
- **One recording at a time** (`engine_busy` on a second start). The
  `max_duration_s` **hard watchdog** (1–600 s, default 120) auto-stops and
  finalizes the file so a recording can never leak — it is *not* the intended
  length; call `pie_record_stop` when done. Recordings also auto-finalize when
  PIE ends; a stop after that returns "no recording in progress".
- **Lease-aware.** You may record your own session (you hold the PIE lease) or an
  unleased one (e.g. a human started PIE by hand) — never another agent's:
  `pie_record_*`/`pie_analyze` refuse with `pie_not_holder` when someone else
  holds the lease. `pie_record_arm` applies to **any** PIE session on this editor
  (yours, a human's, another agent's) — arm only with the operator's knowledge.
- **Provider overload and transport failures are retried:** each provider call of `video_analyze` (upload, status poll, `generateContent`) is retried on HTTP 408 / 429 / 5xx (GAP-128) **and** on transport failures that carry no HTTP status — connection reset / "socket connection was closed unexpectedly", refused / unable to connect, DNS, timeout / abort (GAP-129) — up to 4 attempts in total, exponential backoff (2 s doubling, 20 s cap) with full jitter. Other 4xx and other errors are not retried. If it still fails: `engine_busy` with `result.failure` = `"provider_status"` (`result.provider_status` = the last HTTP status) or `"transport"` (`result.transport_error` = the code, e.g. `ECONNRESET`; `provider_status: null`), plus `attempts` and `provider_call` — retry later; a transport failure on every attempt points at connectivity, not the provider. A non-transient failure is `internal` (`failure: "provider_status"` for a 4xx, `"other"` otherwise). The upload is safe to retry: it uses a client-chosen file name (`files/mcpvid-<hex>`), so an attempt whose response was lost is found and reused instead of uploaded twice, and the cleanup deletes by that name even when the upload call failed.
- **`video_analyze` needs a server-side API key**: `GEMINI_API_KEY` (or
  `GOOGLE_STUDIO_API_KEY`) in the repo-root `.env`; refused with
  `feature_disabled` otherwise. The upload to the provider is transient (deleted
  after analysis); the local file is untouched. Expect tens of seconds of latency
  (upload + inference). Knobs: `UNREAL_MCP_VIDEO_PROVIDER` (`google` is the only
  implementation), `UNREAL_MCP_VIDEO_MODEL` (default `gemini-3.5-flash`),
  `UNREAL_MCP_VIDEO_ANALYSIS_FPS` (default 1), `UNREAL_MCP_VIDEO_MAX_ANALYSIS_FPS`
  (cost guard, default 30 — exceeding it is `invalid_argument`),
  `UNREAL_MCP_VIDEO_UPLOAD_TIMEOUT_MS` (default 120000).
- **Two distinct fps knobs.** The recording's *capture* fps decides which frames
  EXIST; `analysis_fps` decides how densely the model SAMPLES them (~300 tokens
  per sampled second — default 1). Raise it only for fast/transient events, and
  prefer clipping with `clip_start_s`/`clip_end_s` and raising fps over just the
  window that matters.

### 2.19. AI runtime introspection (`ai_*`)

Operate on a **running** PIE agent.

| Tool | Returns |
|---|---|
| `ai_get_state(actor_name)` | AIController + Blackboard + StateTree current values |
| `ai_get_awareness(actor_name, component_class?)` | The pawn's awareness component — its edit-visible properties as `awareness_properties[]` {name, type, value}; `has_awareness: false` when none matches. Which component: `component_class` (class short name, `/Script/` path or Blueprint class; matched with `IsA`; plugin protocol 14 — `feature_disabled` below it; an unresolved class → `class_not_loaded`, a non-component class → `unsupported_class`), else the first component whose class name contains `CombatAwareness` |
| `ai_get_perception(actor_name)` | Raw perception component dump |

### 2.20. PCG — Procedural Content Generation (`pcg_*`)

Authoring of `UPCGGraph` assets plus driving generation on level actors via `UPCGComponent`. The C++ handler (`FMCPPCGCommands`) drives the **runtime** `UPCGGraph` API directly; the editor's graph-panel mirror rebuilds itself from `NotifyGraphChanged`, so graphs authored here open normally in the PCG editor.

**Canonical authoring sequence:**

```
pcg_list_node_types (discover settings classes — the palette)
  → pcg_graph_create (comes with Input + Output nodes)
  → pcg_node_add × N → pcg_node_connect × N → pcg_node_set_property × N
  → pcg_component_add(actor, graph) → pcg_component_generate(actor)
  → (generation is async — re-query / screenshot a moment later)
```

| Tool | Behavior |
|---|---|
| `pcg_list_graphs(path_filter="/Game")` | List PCG Graph (and Graph Instance) assets: `graphs[]` of `{name, path, class}`. Read-only. |
| `pcg_list_node_types(name_filter?, category_filter?)` | Enumerate library-exposed `UPCGSettings` classes — the palette for `pcg_node_add`. Returns `class_name`, `class_path`, `title`, `type`, pin lists. Read-only. |
| `pcg_graph_read(graph_path)` | Graph structure: `input_node`, `output_node`, `nodes[]` (id, settings_class, title, position, pins), `edges[]`. Node `id` values are the handles for connect / set_property. Read-only. |
| `pcg_graph_create(graph_path)` | New empty graph with Input/Output nodes in place. Auto-saves. |
| `pcg_node_add(graph_path, settings_class, node_title?, pos_x?, pos_y?)` | Add a node by settings class name (from `pcg_list_node_types`) or full class path. `node_title` is also usable as a node handle later. |
| `pcg_node_connect(graph_path, from_node, to_node, from_pin?, to_pin?)` | Wire an output pin to an input pin. `from_node`/`to_node` take node ids, titles, or the tokens `"InputNode"` / `"OutputNode"`; omitted pins default to each node's **first** output/input pin. |
| `pcg_node_set_property(graph_path, node, property_name, property_value)` | Set an EditAnywhere property on a node's settings object (e.g. the mesh on a StaticMeshSpawner, the count on CreatePoints). |
| `pcg_component_add(actor_name, graph_path?)` | Add a `UPCGComponent` to a level actor and optionally assign a graph. Spawn a fresh host with `actor_spawn` first if needed. |
| `pcg_component_generate(actor_name, force=true)` | Trigger generation on the actor's PCG component. **Asynchronous** — scheduled on the PCG subsystem; the result reports `generation_requested` / `is_generating`, not completion. |

**Foot-guns:**

- **Refused during PIE, and no dry-run.** All six PCG mutators (`pcg_graph_create`, `pcg_node_add`, `pcg_node_connect`, `pcg_node_set_property`, `pcg_component_add`, `pcg_component_generate`) are in both blocklists. While PIE is active they are refused with `pie_active` (`IsBlockedDuringPie` / `PIE_BLOCKED`) — `pcg_component_generate` included, since it generates into the editor world's actors, like `editor_build_reflection_captures`. Stop PIE first (`pie_stop`). `dry_run: true` is refused with `dry_run_unsupported` (`IsBlockedFromDryRun` / `DRY_RUN_UNSUPPORTED`); there is no preview. The PIE refusal needs plugin binaries built from a tree with this change — an older plugin runs them during PIE.
- `pcg_component_generate` returning success means generation was *scheduled*. Verify results with a follow-up read (`actor_query`, `scene_brief`, a screenshot) after a moment, not from the call itself.

### 2.21. Kinematics — skeletal transform probes & IK solves (`kinematics_*`)

Spatial ground truth for bones, sockets, and attached meshes — the `/position` skill's verification backend. All three tools reuse the game's `BoneIK` math, so a rotation verified here matches what the shipped IK reproduces. **None mutate assets** — no PIE gate, no dry-run gate, all annotated read-only.

**World resolution:** each call resolves a target world **preferring a running PIE world** (where the possessed player and live animated poses are), falling back to the editor world for posing placed actors; the result's `world_type` (`"pie"` | `"editor"`) reports which was used. In the editor world a skeletal mesh's pose is typically the ref/preview pose — `pose_valid` flags whether the component-space transform array is populated, and `world_type` lets you judge what you measured.

| Tool | Behavior |
|---|---|
| `kinematics_read_transform(actor, queries[], mesh?)` | Read world + component-relative transforms for a batch of `{socket}` / `{bone}` queries, each optionally scoped by `component` (omit/`"body"` = the actor's main skeletal mesh; a component name; or an attached actor's name to reach e.g. a weapon mesh's sockets). Static-root actors fall back to the StaticMeshComponent/scene root (`component_type: 'static'`/`'scene'`, with `world_bounds`) instead of rejecting. An explicit component that matches nothing returns `exists: false` — a same-named body bone can't masquerade as that component's socket. |
| `kinematics_probe(actor, rotations[], probe_points[], mode="dryrun", intent_direction?, forward_axis_local?, mesh?)` | Forward-kinematic probe: apply candidate bone rotation(s) and report each probe point's **end-effector world-space delta** (ΔP + ΔQ), optionally cosine-scored against an intended world direction. The end-effector delta is the only truth. |
| `kinematics_solve(actor, chain{upper,lower,hand}, effector, desired_direction, verify=true, forward_axis_local?, mesh?)` | Inverse solve: find the two-bone-IK rotation that aims a tip along a desired **world** direction via `BoneIK::SolveTwoBoneIK`. Best-effort (two-bone IK aims a hand *position*); `verify: true` (default) re-runs the forward probe on the solved pose and reports the achieved tip direction. |

**`mode` semantics (`kinematics_probe`):**

- `"dryrun"` (default) — computes the post-rotation pose without touching the component. Exact, not approximate: each probe point's transform relative to its *governing bone* is invariant under rotations of that bone or its ancestors, so recomposition gives the true world result.
- `"live"` — atomically applies the rotations to the component and restores it before returning, all within one game-thread call. **It has no numeric advantage**: no animation evaluation runs between apply and restore, so the sampled pose — and every reported number — is identical to dryrun (the result says so in a `note`). Its only intended payoff, a candidate-pose `screenshot`, is currently **deferred** (a synchronous game-thread call can't render a frame mid-call); `screenshot: true` returns a note instead of an image. Use `dryrun`.

**Rotation input (`rotations[]` entries):** `{ "bone", "rotation", "space" }`, where `rotation` is either `{axis: {x,y,z}, angle_deg}` or `{pitch, yaw, roll}`, and `space` is one of three coordinate spaces:

| `space` | Meaning |
|---|---|
| `"component"` | Component space — used as-is (`BoneIK` left-multiplies component-space deltas). |
| `"world"` | World space — conjugated into a component-space delta by the mesh's world rotation. |
| `"bone_local"` | The bone's own local frame — post-multiply equivalence via the bone's component-space rotation. |

`forward_axis_local` (default +X) names which local axis of the probe point / effector counts as its "forward" — e.g. `{"x":0,"y":0,"z":1}` for a blade whose tip is mesh-local +Z.

### 2.22. Landscape & Foliage (`landscape_*`, `foliage_*`) — inspection, and whole-landscape create / delete

**Brush work is out of scope.** Sculpting, smoothing and painting strokes on an existing landscape and foliage scatter / removal belong to the editor's Landscape and Foliage modes. What the MCP does: read existing state (the four read tools below — read-only, idempotent, not PIE- or dry-run-gated), and create or delete a WHOLE landscape (`landscape_create_from_heightmap`, `landscape_delete` — PIE-blocked, `dry_run` supported, level edits that are not saved, plugin protocol 16, GAP-136).

**Why a C++ tool and not Python or `actor_spawn`:** the UE 5.7 Python API has no landscape creation call (only `LandscapeProxy.landscape_import_heightmap_from_render_target`, which needs components to exist) and no `LandscapeSubsystem`; `actor_spawn` of `/Script/Landscape.Landscape` makes a component-less landscape with an invalid guid whose delete arms a delayed `ULandscapeSubsystem::Tick` crash (BUGS.md "Bare `ALandscape` spawn+delete" — never do it in a shared editor). `landscape_create_from_heightmap` instead calls `ALandscapeProxy::Import` (`LandscapeProxy.h:1398`, `LandscapeEdit.cpp:3183`), the call behind the editor's New Landscape → Import button (`LandscapeEditorDetailCustomization_NewLandscape.cpp:1125-1279`); Import sets a valid guid (`LandscapeEdit.cpp:3204`), so the landscape's register / unregister are symmetric and `landscape_delete` can remove it.

| Tool | Behavior |
|---|---|
| `landscape_create_from_heightmap(label, width, height, heightmap_path \| heights, visibility_path? \| visibility?, quads_per_section?, sections_per_component?, location?, rotation?, scale?, material?, paint_layers?, grid_size_components?, dry_run=false)` | A NEW landscape in the editor world's **current** level (which must be visible). The grid is `width` x `height` **vertices**, row-major (row = constant y, x increasing), vertex (0,0) at `location`. Heights: `heightmap_path` = absolute path to a headerless file of exactly width*height uint16 little-endian samples (`.r16`, the format `landscape_read_heightmap export_path` writes), or inline `heights` (≤ 257*257 samples). Height mapping (`LandscapeDataAccess.h:13-35`): **world z = location.z + (raw − 32768) * scale.z / 128**; `scale.x` / `scale.y` = cm per quad; default scale 100,100,100 (the editor's). **Layout:** (width−1) and (height−1) must both be multiples of `quads_per_section * sections_per_component` (quads 7/15/31/63/127/255, sections 1/2 — `FLandscapeConfig`, `LandscapeConfigHelper.cpp:23-24`), at most `ULandscapeSettings::MaxComponents` components per side; omit both to search an exact fit the engine's way (largest section first). There is **no implicit padding**: a grid that fits no layout is refused and the hint names the smallest padded size. **Holes:** `visibility` (uint8, same layout): a value > 170 makes that vertex a hole (`LandscapeEdit.cpp:1878-1883`). Collision holes are whole cells — a cell is a hole when its min-corner vertex is (`LandscapeCollision.cpp`) — and a hole RENDERS only when the landscape material has a Landscape Visibility Mask. `material` = a Material / Material Instance path (`LandscapeMaterial`). `paint_layers` = `[{layer_info_path, weights_path \| weights}]`, existing `LandscapeLayerInfoObject`s, uint8 weights (the visibility layer is refused here — use `visibility`). `grid_size_components` (World Partition worlds only, default 2 = the editor's) = components per streaming proxy. Every check runs before anything is spawned; a label used by any actor is `name_collision`. `dry_run:true` → `diff.actors_added[0]` = the plan: layout (`quads_per_section`, `sections_per_component`, `component_size_quads`, `components_x/y`, `layout_given`), transform, `extent_x_cm/_y_cm`, `raw_min/max`, `world_z_min/max`, `z_step_cm` (= scale.z/128, the quantization step), `hole_vertices`, `material`, `paint_layers`, `world_partition`, `grid_size_components`. Real run → `created`, `actor`, `internal_name`, `guid`, `plan`, `landscape_components`, `proxies`, and `readback` (the edit layers are merged with `ALandscape::ForceLayersFullUpdate`, then the heights are read back through `FLandscapeEditDataInterface::GetHeightData` and compared: `matches`, `mismatched_samples`, `max_abs_raw_diff`); `saved:false` — persist with `level_save` (World Partition: also the new external actor packages). **Refused in an editor that cannot render** (`-nullrhi`, `feature_disabled`): `ALandscape::CanUpdateLayersContent` needs `FApp::CanEverRender()` (`LandscapeEditLayers.cpp:7104-7111`), so the merge that writes the final heightmap and collision would never run. Not taken: the editor's region-by-region path for very large World Partition landscapes (it needs a saved map and the LandscapeEditor module). |
| `landscape_delete(actor_name, allow_partitioned_world=false, dry_run=false)` | Removes one whole landscape: its landscape spline actors, its loaded streaming proxies, then the `ALandscape` (`UWorld::EditorDestroyActor`, one transaction). Refuses, changing nothing: an unknown name (`actor_not_found`); a landscape with an **invalid guid** (a bare-spawned one — destroying it would arm the delayed Tick crash; leave it and do not save the level with it); a streaming proxy instead of its landscape (the hint names the owner); a landscape inside a Level Instance that is not being edited (delete it in its source level); a World Partition world unless `allow_partitioned_world:true` (unloaded proxies cannot be found and would stay on disk — load the regions first). `dry_run:true` → `diff.actors_removed[]` (`label`, `name`, `class`, `role` `landscape`\|`streaming_proxy`\|`spline_actor`, `level`), `guid`, `world_partition`. Real run → `actors_removed`, `destroyed`, `destroy_failed[]`, `remaining_proxies_with_guid`, `landscape_info_remaining`, `still_registered_with_subsystem[]` (every destroyed proxy must have left `ULandscapeSubsystem` — checked through `ALandscapeProxy::bIsRegisteredWithSubsystem`); any of them non-empty / non-zero is an error. `saved:false` — persist with `level_save`. |

**Runtime Virtual Textures (`rvt_*`, `landscape_set_virtual_textures`)** — an asset, the volume that places it, the landscape that draws into it:

| Tool | Behavior |
|---|---|
| `rvt_create(asset_path, material_type?, tile_count?, tile_size?, tile_border_size?, remove_low_mips?, compress_textures?, use_low_quality_compression?, adaptive?, continuous_update?, dry_run=false)` | A NEW `RuntimeVirtualTexture` asset, saved. `material_type` = `ERuntimeVirtualTextureMaterialType` (`RuntimeVirtualTextureEnum.h:37-48`); a material that samples the asset must use the same type (`MaterialExpressions.cpp:3328-3347`). The size settings are the asset's own exponents: tiles per side = 2^`tile_count`, texels per tile = 2^(`tile_size`+6), virtual size = their product (`RuntimeVirtualTexture.h:107-120`). Omitted settings keep the engine defaults. An existing asset is `name_collision`. Runtime virtual textures need the project setting `r.VirtualTextures=True` (`RenderUtils.cpp:1166-1172`; restart + shader recompile) — `rvt_inspect` reports it as `virtual_textures_enabled`. `dry_run:true` → `diff.assets_added[]`. |
| `rvt_volume_fit(virtual_texture, bounds_actor, label?, expand_bounds?, snap_to_landscape?, dry_run=false)` | Places the asset in the editor world the way the Landscape details button does (`LandscapeProxyUIDetails.cpp:603-607`): reuses the one `RuntimeVirtualTextureVolume` already bound to the asset (two or more → `ambiguous_target`) or spawns one in the current level, binds the asset, sets `bounds_actor` as Bounds Align Actor and runs the editor's **Set Bounds** (`RuntimeVirtualTexture::SetBounds`). The box holds `bounds_actor` (a landscape with all its components) **and every primitive that already draws into the asset** (`RuntimeVirtualTextureSetBounds.cpp:35-64`) — so set the landscape's list first or fit again afterwards; both orders end the same when the landscape is `bounds_actor`. Returns `volume {label, location, size_cm, bounds_min/max, texel_cm_x/y}`, `reused`, `covers_bounds_actor_xy`. `texel_cm` = volume size / virtual size: the sharpness of everything read from the texture. `saved:false` — persist with `level_save`. |
| `landscape_set_virtual_textures(actor_name, virtual_textures[], draw_in_main_pass?, dry_run=false)` | Sets `ALandscapeProxy::RuntimeVirtualTextures` (the COMPLETE list; `[]` clears) and optionally `VirtualTextureRenderPassType` (`Always` \| `Exclusive` \| `Never`; a landscape's default is `Always`, `LandscapeProxy.h:644`) on the `ALandscape`, through `PostEditChangeProperty` (`LandscapeEdit.cpp:6165-6166`). **The landscape material must have a Runtime Virtual Texture Output node** — the RVT shaders are compiled only for such a material (`RuntimeVirtualTextureRender.cpp:567-571`); add one with `material_add_expression expression_type:"RuntimeVirtualTextureOutput"` and wire it with `material_connect` (§2.6). Reads back `proxies[]`; a streaming proxy that did not take the value is an error. `dry_run:true` → `diff.properties_changed[]`. `saved:false`. |
| `rvt_inspect(asset_path?)` | Read-only. `asset` (with `asset_path`): `material_type`, `tile_count`, `tile_size_texels`, `size_texels`, `layer_formats[]`, …; `virtual_textures_enabled`; `volumes[]` and `landscapes[]` of the editor world (each landscape proxy's `virtual_textures[]` and `draw_in_main_pass`). The read-back for the three tools above. |

The four tools above need plugin protocol 18; the three mutators are PIE-blocked. **What a material reads where nothing was drawn:** with no volume in the level the asset has no allocated texture and the sampler is bound to the global black texture (`MaterialUniformExpressions.cpp:1833-1837`; alpha 255, `GlobalRenderResources.cpp`) — base colour black, roughness 0, a `Mask` output of 1. The sample node has no validity output (`MaterialExpressions.cpp:3184-3197`), so a material that must look right without a volume has to derive validity from the sampled values itself. Outside a volume's box the default address mode clamps to the edge texels (`RVTTA_Clamp`).

| Tool | Behavior |
|---|---|
| `landscape_inspect(actor_name?)` | Enumerate landscape actors (empty = all): name, class (`Landscape` / `LandscapeStreamingProxy`), guid, location/scale, component/subsection geometry, material, `extent_quads`, `paint_layer_count`. |
| `landscape_list_layers(actor_name?)` | A landscape's paint (target) layers: name, `layer_info_object` asset path (empty if unassigned), `assigned`. Empty actor = first landscape in the world. |
| `landscape_read_heightmap(actor_name?, region?, export_path?, include_samples=false)` | **Bounded** heightmap summary: resolved region, `samples_read`, `height_stats` (min/max/mean raw uint16 + min/max world Z). Never dumps a full grid inline — narrow with `region` (quad-space, clamped), set `include_samples` for a small inline grid (≤256×256 only), or pass `export_path` to write the raw row-major uint16 grid as `.r16` to disk. |
| `foliage_inspect(mode="types"\|"instances", foliage_type?, limit=100, offset=0)` | `mode="types"` (default): per-type summary — placed-instance count, mesh, density, radius, align_to_normal, random_yaw, cull_distance. `mode="instances"`: placed-instance transforms for one `foliage_type` (identity / mesh path / display name from the types listing), paged via `limit` (1..1000) / `offset`, with `total_instances` + `truncated` — never dumps every instance. |

### 2.23. Disclosure meta-tools (`catalog_*`, `result_read`) — server-side plumbing, not Unreal ops

Five server-side tools (no C++ handler, no bridge round-trip) that let an agent work the ~260-tool catalog without paying the full schema tax. They are **advertised in every surface mode** (`UNREAL_MCP_SURFACE=full|compact|code`); in `compact`/`code` they are the *only* path to the domain tools. Discovery flow: `catalog_domains` → `catalog_search` → `catalog_describe` → `catalog_call`.

| Tool | Behavior |
|---|---|
| `catalog_domains()` | List every tool domain + tool count (the shape of the toolset). Hides the meta-domains themselves (`catalog`, `code`). |
| `catalog_search(query, domain?, limit=20)` | Keyword search over tool names + descriptions. Returns compact summaries (name, domain, one-liner) — **not** schemas. Empty query lists all. |
| `catalog_describe(name)` | One tool's full input JSON Schema + annotations, including `blockedDuringPie` and `dryRunUnsupported`. Call before `catalog_call`. |
| `catalog_call(name, params={})` | Invoke **any canonical tool** by name. Identical to a direct call — same strict validation (an undeclared key in `params` is `invalid_params`, §1.9), same gates, same `{status,result,error}` envelope. Not read-only (it can reach mutators). |
| `result_read(handle, offset=0, length=8000)` | Page a compacted result back by its `_handle` (raw JSON slice + `next_offset`, `null` when done). Only relevant when result compaction is on (`UNREAL_MCP_MAX_RESULT_BYTES > 0`; default 0 = off). Handles are a bounded LRU — an expired handle means re-run the original tool. For large data, prefer filtering in code mode over paging it into context. |

Foot-gun: `catalog_search` results are summaries — never guess parameters from the one-liner; `catalog_describe` first.

**One source for every schema.** The `tools/list` response an MCP client loads when it connects, `catalog_describe`, and the generated pytest reference `tests/harness/tool_schemas.json` are all produced by the same registry function (`ToolRegistry.inputJsonSchema`), so within one running server they cannot disagree; `src/server/test/advertised-schema.test.ts` fails if they do, or if the generated file is stale (regenerate: `bun run src/server/scripts/gen-tool-schemas.ts`).

**A client's tool list can still be older than the server.** An MCP client fetches `tools/list` once and keeps it. If the server is restarted with changed tool definitions while a client session is alive, the client re-initializes transparently but may go on using the list it fetched from the previous server process — its schemas then lack newly added parameters (a new `dry_run`, new pagination arguments) even though the server accepts them. Two things mitigate this: the server sends a `tools/list_changed` notification the first time a session calls a tool without having listed tools in that session (clients that honour it re-fetch), and **`catalog_describe` always reflects the running server** — when a parameter documented here is missing from a tool's schema in your session, trust `catalog_describe`, call through `catalog_call`, or reconnect the MCP client. Server-side schema changes only take effect at a server restart in the first place.

**What the server cannot fix (GAP-122, known limitation).** A restart ends every session; the new process has no record of the old ones, so it can only nudge a client once that client is back (the `tools/list_changed` above, on its first call). Even a client that re-fetches cannot change what an agent already read: a schema the agent loaded earlier in its conversation — e.g. a deferred tool's schema fetched by a tool-search step — stays in its context as text. The server always accepts the parameters it declares, whatever the client's copy says. Workarounds, in order: (1) `catalog_describe {name}` for the live schema, then call the tool directly with the new parameter or through `catalog_call {name, params}`; (2) re-load the tool's schema through the client (re-run its tool search / `/mcp` reconnect); (3) raw JSON-RPC against `http://127.0.0.1:8765/mcp` — `initialize` (read the `Mcp-Session-Id` response header), `notifications/initialized`, then `tools/list` or `tools/call` with that header (`Accept: application/json, text/event-stream`).

Deeper internals — the surface-mode table, compaction thresholds/digests, and code mode (`code_api`/`code_run`) — live in [`src/server/README.md`](../src/server/README.md) ("Token efficiency — progressive disclosure").

### 2.24. Navigation queries (`navigation_*`) — read-only, editor world or PIE

Three read-only tools that ask a world's navigation system directly, from C++. They exist because the Python route is unusable while PIE runs (every reflected navigation function is static, and a static call during PIE raises an engine ensure and a crash-report window — §2.17, *Running Python*), and "is this spot on the navmesh / is there a complete path / where is the navmesh" is exactly what a deterministic AI or level test needs to observe. None of them creates nav data or rebuilds anything; none is PIE- or dry-run-gated. Plugin protocol 5.

| Tool | Behavior |
|---|---|
| `navigation_inspect(world?)` | What navigation the world has: `has_navigation_system`, `has_navmesh`, `build_in_progress`, `default_nav_data`, `nav_data[]` `{name, class, is_default, agent_name, agent_radius, agent_height, default_query_extent, level, bounds {min,max}\|null, tile_count, has_geometry}`, `bounds_volumes[]` `{min, max, level}`, `supported_agents[]` `{name, radius, height}`. |
| `navigation_project_point(points, extent?, agent?, world?)` | Project 1–20000 points onto the navmesh. Per point: `on_navmesh`, and when true `location`, `distance` (3D, point → location), `vertical_offset`. Totals: `on_navmesh_count` / `off_navmesh_count`; `extent_used`. |
| `navigation_find_path(start, end, allow_partial=true, require_navigable_end=true, include_points=true, agent?, world?)` | `path`: `"complete"` / `"partial"` / `"none"`, with `path_found`, `is_complete`, `is_partial`, `length`, `cost`, `point_count`, `points[]` (first 2000, `points_truncated`), `path_end`, `path_end_to_goal_distance`, `straight_distance`, `start_on_navmesh` / `end_on_navmesh` (+ `start_projected` / `end_projected`), `query_result`, `search_reached_limit`. |

**Which world.** `world: "auto"` (default) is a running PIE world if there is one, else the editor world; `"editor"` and `"pie"` force one (`"pie"` with PIE stopped is `not_in_pie`). A PIE session can hold several worlds — a dedicated server and its clients — and navigation normally exists only where the game's authority runs, so among the PIE worlds the tools pick the one that **has nav data and is not a network client**, else any with nav data, else the first. Every result says which world answered: `world_type` (`pie` / `editor`), `world_name`, `map`, `net_mode` (`standalone` / `listen_server` / `dedicated_server` / `client`). The PIE world's navmesh is its own copy — built from the same level, but a runtime-generated or dynamically modified navmesh can differ from the editor world's.

**Read `navigation_inspect` first.** It never fails for "nothing here": a world with no navigation system, or with a bounds volume and nothing built, is a *success* that says so.

- `has_navmesh` is "some nav data actually has geometry" — for a Recast navmesh `tile_count > 0`. A `bounds` box exists as soon as a NavMeshBoundsVolume does, built or not, so do not read `bounds` as "there is a navmesh".
- `build_in_progress: true` — tiles are still being generated; query results describe the tiles that exist right now. Poll until it clears before trusting a survey.
- The two query tools answer `feature_disabled` when the world has no navigation system or no nav data (rather than "off the navmesh" for every point), and `invalid_argument` for an `agent` name that has no nav data.

**`extent` decides what `on_navmesh` means.** It is the half-size of the search box around each point. Omitted, the nav data's `default_query_extent` is used (commonly 50 x 50 x 250): a point is "on the navmesh" if navmesh exists within that box, which is generous vertically. To ask "is *this spot* walkable" pass a tight extent (`{x:5, y:5, z:50}`); to ask "where is the nearest navmesh" pass a large one and read `distance`. `extent_used` reports the box that was applied.

**Reading a path result.**

- `"complete"` — the path reaches the goal. `length` is the distance along it.
- `"partial"` — **the goal is not reachable**; the path stops at the closest reachable point (`path_end`, `path_end_to_goal_distance`). A test that asserts reachability must check `is_complete`, not `path_found`. `allow_partial: false` reports this case as `"none"`.
- `"none"` — no path. Look at `start_on_navmesh` / `end_on_navmesh` first: an end that is not on the navmesh (within the default query extent) is the usual reason. `require_navigable_end: false` lets the path end near an off-mesh goal.
- Queries use the nav data's **default** query filter and agent; a game's custom filter classes and per-agent area costs are not applied, so a path here can exist where the game's own filtered query finds none.

Agents: `agent` takes a supported-agent name from `navigation_inspect.supported_agents[]` and queries that agent's nav data; omitted, the navigation system's default nav data is used.

Tests: `src/server/test/navigation.test.ts` (wire shape, protocol gate, source contract); live, `tests/integration/test_navigation.py`.

### 2.25. Fab packs from the launcher's download cache (`fab_*`) — local only, no login

Five server-local tools (no editor needed, no plugin change; the online tools are §2.25.1) over the Fab packs the **Epic Games Launcher has already downloaded**. They place a pack into a project the way the launcher's *Add to Project* does. They are **local only**: no network, no Epic/Fab login, no tokens. Buying, adding to the library and downloading stay launcher actions the owner takes. Source: `src/server/src/domains/fab.ts`, `src/server/src/fab/records.ts` (records + read policy), `src/server/src/fab/placement.ts` (copy + verify).

**What they read, and nothing else.** The launcher data directory is `%LOCALAPPDATA%\com.epicgames.eglv2` on Windows (the "EGL v2" launcher layout). Set `UNREAL_MCP_FAB_LAUNCHER_DIR` to override it; there is no built-in default on other platforms. Inside it the tools read only these, an **allowlist checked before every open**:

- `fab.jsonl`: the launcher's per-listing record (title, type, compatibility, downloads);
- `fab/placements.jsonl`: one record per copy of a pack, into the library or into a project, with every file and its size;
- `download/queue.json`;
- the `FabLibrary/` download cache. A relocated library folder that a library placement names *outside* the launcher directory is also allowed.

Everything else there holds the owner's sign-in and browser data, and is refused with `invalid_path` before anything is opened. That includes a path reached through a link out of `FabLibrary`. The records' account ids and raw store JSON are dropped and never returned. **The launcher's files are never written.**

**Coverage.** `fab.jsonl` lists the listings the launcher has *handled* on this machine (downloaded or otherwise touched), not necessarily every listing the account owns. A listing the tools cannot see has to be downloaded in the launcher first.

| Tool | Behavior |
|---|---|
| `fab_library_list(query?, compatible_with?)` | `fab.jsonl` reduced to the newest record per listing: `uid, title, listing_type, category, distribution_method` (`asset_pack` / `complete_project`), `compatibility` (`UE_5.x`), `download {format, complete, build_version, artifact_id, cache_size, cache_folder}`, `placements {library, project}` counts. `compatible_with: "5.7"` keeps listings whose record lists that engine. |
| `fab_asset_detail(listing_uid)` | The summary, plus every recorded download (`build_compatibility`, path, …) and every placement record (target, root, files, bytes, build_version, installed_at). |
| `fab_download_status(listing_uid)` | `record_complete` (the launcher's flag), `cached` (pack folder found), `cache {folder, files, bytes}` counted under `<pack>/Content`, `against_library_record {missing[], changed[]}` vs the newest library placement, `queued[]` (download-queue entries naming the listing), `ready`. |
| `fab_add_to_project(listing_uid, project_root?, engine_version?, list_files?, dry_run=TRUE)` | Copies `<pack>/Content/**` into `<project>/Content/**`, relative paths kept. **`dry_run` defaults to true**: a plan with `would_copy`, `would_copy_bytes`, `top_folders`, `skipped_same_size[]`, `skipped_different_size[]`, `engine_check`, `would_refuse`. |
| `fab_verify_install(listing_uid, project_root?)` | Compares the project with the newest placement record for it, from the launcher or from this harness: `present_unchanged`, `missing[]`, `changed[]` (byte size differs; the records hold sizes, not hashes), `extra[]`, `ok`. |

`listing_uid` takes the full uid or a unique prefix of at least 8 characters (cache folders end in the first 8). A prefix that matches more than one listing returns `ambiguous_target`, and an unknown one returns `asset_not_found`. `project_root` defaults to `UNREAL_PROJECT_ROOT` and must contain exactly one `.uproject`.

**`fab_add_to_project` is the launcher's copy, rule for rule.** Comparing the launcher's library and project placement records for the same packs shows what *Add to Project* does. It is a plain file copy into `Content/` root, with nothing renamed or moved, so the pack's `/Game/...` references stay valid. A file that **already exists is skipped, never overwritten**: packs that ship the same template-map files place only the first copy. The tool does the same, and adds:

- **Every skip is reported**, split into same-size and different-size, so a collision with a changed project file is visible.
- **Exclusive create**: the copy uses `COPYFILE_EXCL`, so a file that appears between plan and copy is also skipped (`skipped_appeared_during_copy[]`), never overwritten.
- **Engine check**: the project engine comes from `engine_version`, else a version-number `EngineAssociation`, else `<UNREAL_ENGINE_ROOT>/Engine/Build/Build.version`. A source-built engine associates by GUID, so the last source applies there. When the record lists compatibility and the engine is not in it (or cannot be found), a real run is refused (`invalid_argument`) and a dry run reports `would_refuse`. A record with no compatibility list is reported as `not_recorded` and allowed.
- **Refuses** a `complete_project` listing (`unsupported_class`; create a project from it in the launcher), a listing with no Unreal download, and a download that is incomplete or not in the cache (`asset_not_found`).
- **Record**: a real run appends what it placed (files + sizes, and every skip) to `<project>/Saved/MCPFab/placements.jsonl`. `Saved/` is the engine's scratch folder and is not source-controlled. `fab_verify_install` reads this record alongside the launcher's.
- **Rescan**: after a real copy, if a connected editor has the **same project** open (`project_context` name == the `.uproject` stem), the tool calls `editor_content_browser_refresh` on each new `/Game/<top folder>`. Otherwise `rescan.needed` is true with the paths to refresh. The tool never touches a different project's editor.
- A large pack is thousands of files and gigabytes, so a real run can take minutes. The copy is asynchronous (8 at a time), so the server keeps answering other calls.

**`extra[]` in `fab_verify_install`** lists files under the pack's own folders that no placement record for this project names. That covers this pack's records, other packs' records, and ours. Files our record lists as skipped count as known. For `__ExternalActors__` / `__ExternalObjects__` the folder checked is one level deeper (per map). The launcher records only the files it actually copied, so a file it skipped as already present is not `missing`.

Tests: `src/server/test/fab.test.ts` covers all five tools. It uses a synthetic launcher directory and project in a temp folder and never touches real launcher data.

#### 2.25.1. The owner's online Fab library (`fab_login_status`, `fab_remote_*`) — through the editor's Fab session

Five bridge tools (plugin protocol 19, `PLUGIN_PROTOCOL.fabRemote`; an older plugin is refused with `feature_disabled` and nothing is sent). They read the owner's **whole** Fab library online and download packs, using the engine's own Fab editor plugin and the Fab session **the owner signed into in that editor**. Source: `src/server/src/domains/fab_remote.ts`, `src/server/src/fab/cache.ts`; plugin `Private/Commands/MCPFabCommands.cpp` (handlers + jobs), `MCPFabSession.cpp` (session), `MCPFabEndpoints.cpp` (every Fab URL and response shape).

**Signing in is the owner's step.** In the editor, the owner types `Fab.Login` in the console (or opens the Fab tab, which signs in with a remembered login) and finishes the Epic sign-in in the browser window it opens. Agents never sign in. `fab_login_status` reports whether a session is live and, when not, why and what the owner does.

**The token stays in the editor process.** The plugin copies it out of Fab's session (`UFabBrowserApi::GetAuthToken`, by reflection) only while it builds a request, sets it as that request's `Authorization` header, then overwrites its copy. It is never logged, returned, written or put in an error; any response body quoted in an error is redacted (bearer values, Epic `eg1~` tokens, JWT-shaped strings, URL query strings). If the Fab settings carry a hand-set `CustomAuthToken`, or point at a non-production environment, the tools refuse (`feature_disabled`) before asking Fab for a token (Fab's own getter logs a custom token). The Epic account id the library URL needs is the signed-in EOS account whose token matches Fab's; it is used in the URL only.

| Tool | Behavior |
|---|---|
| `fab_login_status()` | No network. `fab_plugin_loaded`, `production_environment`, `custom_token_configured`, `eos_signed_in_accounts`, `logged_in`, `token_expires_in_seconds`; when not logged in, `reason` and `owner_action`. |
| `fab_remote_library_list(count=50, cursor?, query?, raw=false, wait_seconds=60)` | One page of the library (`GET https://www.fab.com/e/accounts/{id}/ue/library`, the request UE's Fab plugin makes). Per entry: `listing_uid` (from the entry's fab.com `url`), `title, asset_id, namespace, listing_type, distribution_method, seller, source, url, legacy_item_id, project_versions[{artifact_id, engine_versions, build_versions, target_platforms}]`, `local {launcher_record, harness_cache}`. `next_cursor` → `cursor` for the next page. `query` filters the page. |
| `fab_remote_asset_detail(listing_uid, max_pages=30, wait_seconds=120)` | Walks library pages (100 a page) until an entry's url uid or `asset_id` starts with `listing_uid` (≥8 chars): the summary plus `description`, `images[]`, `matched_by`, `pages_scanned`, `local`. Not found → `asset_not_found`. |
| `fab_remote_download(listing_uid, engine_version?, project_root?, artifact_id?, max_pages=30, wait_seconds=120, dry_run=TRUE)` | Finds the listing (read-only), picks the project version (`artifact_id`, else the last version whose `engine_versions` lists the engine from `engine_version` / the project, as in §2.25), and installs it into the **harness download cache**: `<cache>/<title>-<uid8>/Content/**`. **`dry_run` defaults to true**: the plan (`artifact_id`, `engine_versions`, `dest_dir`) and the plugin's checks (session, destination), no manifest request, nothing written. A real run returns a `job_id`. |
| `fab_remote_job_status(job_id)` | `state` (`running` / `done` / `failed`), `phase`, `percent`, `completed_bytes`, `total_bytes`, `elapsed_seconds`, `result` / `error` + `error_code`. Jobs live in the editor process. |

`fab_remote_library_list` and `fab_remote_asset_detail` poll their job for up to `wait_seconds` and return the answer; if Fab is slower, they return `{job_id, state: "running"}` to poll with `fab_remote_job_status`.

**The harness download cache.** `UNREAL_MCP_FAB_CACHE_DIR`, default `%LOCALAPPDATA%\UnrealMCP\FabLibrary` (elsewhere `~/.unreal-mcp/FabLibrary`). It must not overlap the launcher's data directory. A download goes only into an **empty** folder; a folder with files but no completion marker (a partial or failed download) is refused with `name_collision` until someone removes it, and a folder that already holds a complete copy is reported (`already_cached`) and not fetched again. The plugin installs with Fab's own downloader (`FFabDownloadRequest`, BuildPatchServices, the same code Fab's *Add to Project* uses; it refuses packs that contain a `.uproject` / `.uplugin`), then checks every manifest file is on disk and writes `.mcpfab.json` (`mcp.fab.cache.v1`: listing uid, title, asset/artifact id, build version, engine versions, files). Only folders with that marker are used.

**Into a project:** `fab_add_to_project` (§2.25) takes the launcher's FabLibrary copy when the launcher's record has the listing complete, else the harness cache's (`result.source`: `launcher` / `harness_cache`; the engine check reads the marker's `engine_versions`). Every rule there applies: `dry_run` first, existing files skipped and reported, never overwritten. `fab_library_list` adds `harness_cache {packs[], partial_folders[]}`, and `fab_verify_install` works for a harness-cached pack the launcher never saw.

**The manifest endpoint is undocumented.** No engine code requests a pack's manifest; the Fab web page does and hands the plugin the result. The plugin calls `POST https://www.fab.com/e/artifacts/{artifactId}/manifest` with `{item_id: asset_id, namespace, platform}` and reads `downloadInfo[].distributionPoints[].manifestUrl` + `distributionPointBaseUrls[]` (the shape an open-source client parses). The signed manifest URL is never returned. If Epic changes the endpoint or its answer, the download job fails with a message naming `MCPFab::ParseManifestResponse` in `MCPFabEndpoints.cpp`, the one place to fix. **Observed 2026-12-20: it does not deliver.** The editor's EOS token is accepted (no token answers 401), but for two different artifacts it answered 404 `Could not find any manifest download info with artifactId=…` (the launcher has logged the same text for assets whose download data was missing). Until this is solved, download in the Epic launcher and place the pack with `fab_add_to_project` (§2.25); listing and detail work.

**Host project requirement.** The UnrealMCP plugin depends on the engine's `Fab` and `EOSShared` plugins (declared in `UnrealMCP.uplugin`; `Fab` is enabled by default in UE 5.7). A host project must not disable either.

Tests: `src/server/test/fab_remote.test.ts` (an editor stub speaking the wire protocol: gate, polling, summaries, version choice, cache rules, the exact download payload, and the C++ token-hygiene structure); `tests/integration/test_fab.py` (real editor: login status and refusals; it never signs in, downloads or requests a manifest).

---

## 3. C++ author's contract

When adding a new C++ handler, every rule below applies. New tools that violate these don't ship.

### 3.1. Mutation contract

Every handler that touches an asset:

```cpp
Target->PreEditChange(Property /* or nullptr */);
// mutate
Target->PostEditChange();
Target->MarkPackageDirty();
UEditorAssetLibrary::SaveAsset(Target->GetPathName(), /*bOnlyIfIsDirty=*/false);
```

Skipping any step breaks the auto-save invariant — and several existing handler families do skip the save (§1.3 lists them); a new handler must not add to that list. For Blueprint authoring specifically: `MarkBlueprintAsStructurallyModified` + `FKismetEditorUtilities::CompileBlueprint` before save.

### 3.2. Error response construction

Use the structured-error overload exclusively:

```cpp
return FMCPCommonUtils::CreateErrorResponse(Message, EMCPErrorCode::X, Hint);
```

The legacy 1-arg `CreateErrorResponse(FString)` is retained only for the back-compat invariant — new handlers must not use it. Pick the code from the closed taxonomy (§1.2); never invent a code in-handler.

Local per-class `CreateErrorResponse` helpers (a pattern in older code) hide migration debt. Remove them when migrating call sites — every error path should route through the global helper.

### 3.3. Dry-run

If the handler is a mutator, support `dry_run`:

1. Factor into `validate → diff → apply`.
2. On `dry_run = true`: run `validate` + `diff`, skip `apply`, return `result.diff` per the subsystem shape (§1.4).
3. On `dry_run = false`: run all three.

A handler that supports dry-run must (a) call `FMCPCommonUtils::ParseDryRun(Params)` **after** every validation and **before** the first mutation, and (b) have `dry_run: dryRun` in its server tool schema — the schema field is what lets the flag reach the handler at all (§1.4).

If the handler can't support dry-run (e.g., the apply path is co-mingled with construction), add the command name to **both** blocklists — `FMCPCommonUtils::IsBlockedFromDryRun` (C++: the bridge returns `dry_run_unsupported` before dispatch) and `DRY_RUN_UNSUPPORTED` in `src/server/src/bridge/gates.ts` (the TS mirror driving disclosure; the server gate itself needs no entry — it refuses any mutator without a native `dry_run` field). The set is large (~150 tools; see §1.4) — joining it is normal, but shipping dry-run support later means removing the entry from both sides in the same commit. A new mutator that does neither fails `bun test` (`dry-run-gate.test.ts`), as does a schema that declares `dry_run` over a handler that never reads it.

### 3.4. File size limit

No `.cpp` or `.h` file exceeds **600 lines**. Split per the `ClassName_Concern.cpp` convention (e.g., `AssetManager_References.cpp` is a satellite of `AssetManager.cpp`). Header navigation comments document the split.

### 3.5. Anonymous-namespace collisions

UE's Unity build aggregates `.cpp` files into one translation unit. Anonymous-namespace symbols can collide across files. Either:

- Use file-specific names (`ResolveIKDestination` vs. `ResolveGASDestination` vs. `ResolveWidgetDestination`)
- Use `static` instead of anonymous namespace for genuinely file-local symbols

### 3.6. Build paths

| Change | Use |
|---|---|
| `.cpp` body change only | `editor_live_coding_compile` (Ctrl+Alt+F11 equivalent) |
| Header change / new file / `UCLASS` / `UFUNCTION` / `.Build.cs` | The full rebuild cycle below, after stopping the editor |

Headers can't be hot-patched — Live Coding skips them entirely. The full rebuild also requires the editor to be stopped (Live Coding mutex collision otherwise).

`editor_build_game_target` (§2.17) also runs `Build.bat`, but it is not a substitute for the cycle: its default target is the `.uproject` stem — the **Game** target, not `<Project>Editor` — and it does not run the plugin-binary sync. Like `build-editor.ps1` it takes the build lock and passes `-NoUBA` unless opted in (`use_uba`) ([`BUGS.md` GAP-067](BUGS.md)).

**The full rebuild cycle.** Restarting the editor kills every agent's live session — get
permission for the current task first (the full-rebuild gate in `CLAUDE.md`):

```bash
scripts/stop-editor.ps1     # frees the locked editor/plugin DLLs (leaves the MCP server up)
scripts/build-editor.ps1    # builds <Project>Editor — the game module + the UnrealMCP plugin
scripts/launch-editor.ps1   # GUI; add -Headless for unattended MCP driving (nullrhi)
```

Each has a `.sh` twin that forwards its arguments to the `.ps1` (`launch-editor.sh` additionally accepts the `--` form below). The twins convert only arguments that name an existing filesystem path and pass everything else — `/Game/…` content paths included — through untouched (§1.12). Script options:

| Script | Option | Effect |
|---|---|---|
| `build-editor.ps1` | `-Project <dir or .uproject>` | Project to build (default `UNREAL_PROJECT_ROOT`). |
| | `-Target <name>` / `-Configuration <cfg>` | Default `<Project>Editor` / `Development`. Always `Win64`. |
| | `-UseUBA` | Drop the `-NoUBA` the script passes by default. |
| `launch-editor.ps1` | `-Project <dir or .uproject>` | Project to open (default `UNREAL_PROJECT_ROOT`). |
| | `-Headless` | `UnrealEditor-Cmd.exe -nullrhi -nosound -unattended` instead of the GUI editor. |
| | `-LogFile <name or path>` | Editor log (`-AbsLog`). A bare file name lands in `<project>/Saved/Logs/`; a rooted path is used as-is. Default `editor-gui.log`, or `editor-headless.log` with `-Headless`. |
| | `-Focus` | GUI only: wait (up to 5 minutes) for the editor's main window, then bring it to the foreground. Off by default, so an unattended launch never takes focus. |
| | `-ExtraArgs '<fragment>'` | One string appended verbatim to the editor's command line after the launcher's own flags, e.g. `-ExtraArgs '-MySwitch -MyKey="a b"'`. Deliberately a single string, not an array: under `powershell -File` a second dash-prefixed token would bind as a launcher parameter (`-log` prefix-matches `-LogFile`). |
| `launch-editor.sh` | `-- <arg>...` | Everything after a literal `--` is an engine argument, one per shell word; the shim joins them into `-ExtraArgs` (passed as one `-ExtraArgs:<fragment>` token). A word with whitespace is quoted for the engine (`"-MyKey=a b"` → `-MyKey="a b"`), a word already containing `"` is passed verbatim, and the words are exempt from MSYS path conversion (`/Game/Maps/Foo` stays as typed). Do not combine with an explicit `-ExtraArgs`. |

`stop-editor.ps1` is **machine-wide**, not per project: it stops every process whose image name only Unreal uses (`UnrealEditor`, `UnrealEditor-Cmd`, `CrashReportClient`, `CrashReportClientEditor`, `ShaderCompileWorker`, `UnrealLightmass`, `InterchangeWorker`) — bare or with any `-<Platform>-<Configuration>` suffix, e.g. `CrashReportClientEditor-Win64-Development.exe` ([`BUGS.md` GAP-121](BUGS.md)) — plus `EpicWebHelper` / `crashpad_handler` only when the executable lies under `UNREAL_ENGINE_ROOT`. The matching rules live in `scripts/_ue-processes.ps1`.

`build-editor.ps1` runs `Build.bat <Target> Win64 <Configuration> -Project=<uproject> -WaitMutex` (plus `-NoUBA` unless `-UseUBA`) under the build lock. `launch-editor.ps1` always passes `-AutoDeclinePackageRecovery`, which skips the "Restore Packages" dialog after an unclean shutdown and discards that recovery data.

A full rebuild is **non-destructive and shared**: `Build.bat` compiles whatever is on disk,
so it picks up *every* agent's saved edits, not just yours — it never clobbers another
session's in-flight source. Only the live editor session restarts.

**Build coordination endpoints.** `build-editor.ps1` dot-sources `scripts/build-coord.ps1`,
which serializes builds through the always-on MCP server's `/build` REST endpoints
(`http://127.0.0.1:8765`, overridable via `UNREAL_MCP_HOST`/`UNREAL_MCP_PORT`). Lock
semantics — PID-liveness, TTL, fail-open — are §2.17; the wire shapes:

- `POST /build/acquire` `{pid,target,label,host}` — taken at build start. If another build
  holds the lock, the script names the holder (`label` + `pid` + how long held) and
  **exits 75** (`EX_TEMPFAIL`) without building. Set a human label via
  `CLAUDE_BUILD_LABEL` (defaults to `build-editor:<Target>`).
- `POST /build/release` `{build_id,pid}` — released in a `finally`, even on build failure.
- `POST /build/heartbeat` `{build_id|pid, ttl_seconds?}` — holder-only TTL refresh: resets
  the lock's expiry to now + `ttl_seconds` (default TTL if omitted) for a build that
  legitimately outlives the 45-min default. Non-holders get `{ok:false}` — it never steals
  the lock. (Same-PID `acquire` also refreshes, so the scripts today just re-acquire.)
- `GET /build/status` — `{in_progress, holder:{label,pid,target,held_ms,expires_in_ms,
  pid_alive,…}}`. Poll this to wait for a clear window instead of hammering acquire.

On exit 75: **don't kill the other build** (interrupting a running compile can corrupt
artifacts) — poll `GET /build/status` until `in_progress:false`, then
stop-editor → build → launch. Expect contention with concurrent sessions: another agent may
relaunch the editor between your poll and your build, re-locking the plugin DLL and failing
your link step — re-run `stop-editor.ps1` and retry.

**Plugin-only DLL gotcha.** A plugin rebuild lands `UnrealEditor-UnrealMCP.dll` in the
host project's `Binaries/Win64`. The editor loads a module from the directory of whichever
`.modules` manifest lists it: normally that is the project's (so the fresh DLL loads), but a
`UnrealEditor.modules` left in `src/Plugin/UnrealMCP/Binaries/Win64` with the same BuildId
redirects the load to the plugin-dir copy, which is then stale unless it was synced. If a
rebuilt plugin change has no effect, look for that manifest — rule, table, and fix in
`DEBUGGING.md` §7. The game-module DLL loads from the project dir and is unaffected.

**Post-build plugin sync.** After a successful build, `build-editor.ps1` copies each
harness plugin's module `.dll` / `.pdb` from the project's `Binaries/Win64` into that
plugin's own `Binaries/Win64`, to keep the two copies in step. It works whether or not the
plugin dir has a `UnrealEditor.modules`: with one, the DLL names come from that manifest and
its `BuildId` is re-stamped to the project's; without one (the normal case), they come from
the module names declared in the plugin's `.uplugin`, and no manifest is created. Only
`.dll` / `.pdb` files are copied — never the project's manifest — files already identical to
the project's copy are skipped, and a failed copy (for example a DLL locked by a running
editor) ends the sync with a `plugin-sync WARNING` instead of failing the build. A build started any
other way (IDE, raw `Build.bat`, `editor_build_game_target`) does not run the sync.

### 3.7. Cook commandlet hazards

`ConstructorHelpers::FObjectFinder<T>` in C++ constructors fails under the cook commandlet — defer project-asset loads to `BeginPlay` / `OnPossess` / `OnRegister`, gated on `!IsRunningCookCommandlet()`.

### 3.8. Bridge registration

Adding a new handler:

1. Header: declare the class in `Public/Commands/`.
2. Source: implement in `Private/Commands/`.
3. Wire in `MCPBridge.h` — declare a `TSharedPtr<FYourHandler>` member.
4. Wire in `MCPBridge.cpp` — construct in `Initialize`, dispatch in `ExecuteCommand`, reset in `Deinitialize`.
5. Server wrapper in `src/server/src/domains/*.ts` — a Zod-typed tool registration (wired through `register.ts`) forwarding to the bridge by command type.

(Wire name == tool name == handler key for all but an enumerated, test-enforced set of per-tool `command:` overrides — the `statetree_* → st_*` family (§2.12) and `bp_add_node → add_blueprint_node` — kept in parity by `test/gate-error-parity.test.ts`. Give a **new** handler one identical name in all three positions; do not add overrides.)

### 3.9. Lint scripts

Informational lint (exit code 0 = clean, 1 = violations):

- `bun run lint:names` — canonical-name compliance (`src/server/scripts/lint-canonical-names.ts`). Run after touching command handlers or tool registrations.

---

## 4. Canonical naming

There is one canonical agent-facing surface — each tool has exactly one name, and all documentation and prompts use canonical names. No open-ended back-compat alias layer exists. For the vast majority of tools the wire name == tool name == C++ handler key; the exceptions are bounded and test-enforced: the per-tool `command:` overrides (`statetree_* → st_*`, §2.12; `bp_add_node → add_blueprint_node`) and the parameter-alias normalizer (`src/server/src/registry/aliases.ts` — the §2.1 Blueprint-identifier synonyms plus material/asset `path`), pinned by `test/gate-error-parity.test.ts` and `test/aliases.test.ts`.

**Deliberate near-duplicates** (different semantic shape, not a 1:1 alias):

- `find_actors_by_name` ↔ `actor_query(name_pattern=…)` — parallel implementations that differ in semantic shape, not just naming. Both stay.
