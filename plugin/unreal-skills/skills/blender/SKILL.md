---
name: blender
description: >-
  Connect to a dedicated Blender window over MCP or run isolated Blender jobs. Use for scene inspection, edits, previews and troubleshooting Blender access without opening Unreal.
---

# Blender sessions

Start with the [production workflow](WORKFLOW.md) for commands, live access,
editing, visual diagnostics, verified delivery and regression checks.
Run `bun blender status` from the harness or
`bun "${CLAUDE_SKILL_DIR}/scripts/run.ts" status` from any workspace.

Use Bun and Blender for local jobs. The optional live bridge adds interactive edits.
See [setup](../onboard/DEPENDENCIES.md) for detection and pinned installation.
Resolve `${CLAUDE_SKILL_DIR}` to this skill's absolute directory in clients that do not substitute it.
Use a project scratch directory outside content and plugin caches for outputs.

## Reproducible jobs

```sh
bun "${CLAUDE_SKILL_DIR}/scripts/run.ts" --input asset.blend --out tmp/inspect-01
bun "${CLAUDE_SKILL_DIR}/scripts/verify.ts" tmp/coffer-check-01
```

The first reads a saved scene. The second builds and animates the bundled coffer,
renders three poses and checks independent Blend and FBX reloads. Each output directory
must be new. Read `result.json` for the report or traceback and `job.json` for the request.
These processes start with factory settings and automatic script execution disabled.
Explicit Python recipes run with user privileges. Inspect them and their imports first.
Use trusted files only. This is not a sandbox.

## Interactive loop

1. Check client tools or use the CLI's bundled MCP client. Identify any existing listener on
   loopback port 9876. Never take it over or assume it belongs to this task.
2. If free, request a dedicated GUI with
   `bun "${CLAUDE_SKILL_DIR}/scripts/run.ts" --live --input /absolute/path/to/work-copy.blend`.
   Omit `--input` for a fresh scene. This enables the add-on only in that process.
   The CLI waits for a matching window marker. Confirm the reported file and scene.
3. Query `get_addon_status` and `get_scene_info`. Check the expected scene and objects.
   If ambiguous, read `bpy.data.filepath` via `execute_blender_code` and verify the
   absolute path before mutating. Stop on mismatch. Inspect the Blender console on failure.
4. Inspect the live tool schemas. Use `look` for an initial view. Use small, scoped
   `execute_blender_code` calls with named data blocks, explicit selections and
   printed postconditions. Re-query the scene and look again after edits. Avoid
   unrelated integrations, external downloads and changes to preferences.
5. Save changes to a fresh working file before batch review. Confirm it reopens.
   Close the dedicated session when finished unless requested for review. Never
   close someone else's window or discard unsaved work.

Continue with `model`, `rig`, `model-review` or `model-export`. No engine connection is needed.
