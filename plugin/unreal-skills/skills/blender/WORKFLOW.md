# Blender production workflow

These are infrastructure checks using disposable sample assets. They require no project
or Unreal editor. From the harness root use `bun blender`. Elsewhere substitute
`bun "<absolute path to this skill>/scripts/run.ts"` and work in an appropriate scratch folder.

## Commands

```sh
bun blender status
bun blender open work-copy.blend
bun blender live --scene Workshop --code change.py
bun blender inspect prop.blend
bun blender validate prop.blend --collection Delivery
bun blender build --recipe build.py --out tmp/revision1
bun blender edit tmp/revision1/source.blend --recipe revise.py --compare tmp/revision1/source.blend
bun blender review prop.blend --camera 3,-4,1 --focus Handle --zoom 1.2 --wire
bun blender review prop.blend --turntable 72 --speed 0.5
bun blender review rig.blend --video --views right,three_quarter --overlays bones
bun blender export rig.blend --collection Delivery --all-frames --out tmp/take1
```

Each batch job gets a new folder under `tmp/blender` unless `--out` is set.
The CLI prints JSON with paths and diagnostics. Inspect and review can succeed with
reported issues. Validate exits nonzero on errors. Read warnings in context.
Keep failed outputs for investigation. Never import an FBX from a failed job.

### Live

The CLI includes an MCP stdio client and works even if the host application has
not loaded the Blender tool namespace. Status probes Blender availability, FFmpeg,
uvx, MCP schema discovery and loopback listener separately. A closed listener is normal
outside a session. Check for a conflicting listener before opening. Open starts a
factory-settings GUI, waits for a listener and verifies a per-window marker. Live
edits require the marker plus the exact scene name from status. Check the path too.
This is an accidental-edit guard, not authentication. Run only on a trusted local
machine. Keep add-on safe mode on and never expose the port. Close the dedicated
window after saving the work. The optional native MCP tools remain useful for
viewport captures. The CLI's live edits run short safe-mode Python scripts.

### Batch

Use trusted files only. Recipes run with user privileges. Blender supplies
`bpy`, and the harness supplies `OUTPUT_DIR` and the recipe's directory on sys.path.
Build starts empty. Edit opens a saved Blend or FBX first. Both save a separate
`source.blend`. Do not overwrite the source in the recipe. Use object mode at exit.
Select a named collection with all its parents and dependencies included.
Use a fresh job for each take. Static helper example inside a recipe

```python
import bpy
from geometry import static_variants
static_variants(bpy.data.objects["Rock"], ratios=[0.5, 0.25], collision=True)
```

This adds decimation modifiers on separate copies and one convex hull.
Inspect the fit, especially on concave pieces. The ratios are illustrative.
The manifest recognizes `_LOD1` etc., `UCX_`, `UBX_`, `UCP_`, `USP_` and
`SOCKET_` empties. Convexity is checked on UCX edges. Review primitive fit manually.

### Review

Review uses CPU Cycles, evaluated mesh snapshots and shared orthographic framing.
`--camera` points from the subject to the camera. `--focus` sets framing from one mesh
without hiding surrounding geometry. A zoom above one crops. Compare puts the
baseline on the left using the revised asset's framing. Check clipping after large
scale changes. Compare like units, axis conventions and timing.

`--overlays bones,normals,collision` selects diagnostics. Bones replace solid
surfaces with wires. Normals draw face directions. Collision highlights named hulls.
Use small selections for dense wireframes. UV diagnostics cover each UV layer per
mesh, report one example of overlapping triangles, collapsed triangles, out-of-tile
coordinates and area-based texel density at 1024 square. Intentional stacking and
tiling are valid. Check cross-object packing and local stretch separately.

FFmpeg is needed for comparisons and MP4. Video defaults to every timeline frame
and the three-quarter view. Explicit frames hold each pose until the next sample.
One video per view follows the requested order, starting at `review-0.mp4`.
Turntable rotates around one pose. Set speed to 0.5 for half speed. Check free
space first, particularly for long clips, many views or full-frame verification.
PNG frames and verification point clouds remain in the job folder.

## Handoff contract

- `job.json` records the invocation. `result.json` adds scene metrics, sample
  bounds, centres, pose matrices and image paths. `manifest.json` schema 1 is
  the delivery record. Use the final manifest from the original job.
- Read axes, metresPerUnit, fps, timeline, samples, object hierarchy and world
  matrices, mesh statistics, roles, rig hierarchy, rest matrices and shape names.
  Positions in source reports use scene units. Verification errors are in metres.
- Materials include Principled defaults, incoming links, image bindings and color
  spaces. External and packed still images are copied to content-addressed relative
  paths under `textures/`. Retain those paths beside `asset.fbx`. These records
  do not reproduce arbitrary shader graphs. Bake procedural inputs separately.
- Export verifies by default. Build or edit with `--verify` does the same. The
  legacy `--export` flag alone only writes an FBX. Reject a delivery without
  `verification.passed === true` or with nonempty errors.
- The independent FBX reload compares hierarchy, counts, slots, texture hashes,
  skin statistics, empty orientation, pivots, joint heads and unordered evaluated
  world vertices in both directions at 0.1 mm tolerance. This is a point-set
  comparison. It cannot prove identical connectivity, normals, weights, shader
  appearance or twist around a perfectly symmetric surface. Inspect the renders.
- Animation checks add endpoints and quarter samples to explicit frames. Use
  `--all-frames` for release clips. Neither option trims the exported take.
  Constraints and drivers may require baking. Missing parents and referenced
  external targets must be included or baked. Apply non-skin modifiers before
  exporting shape keys. Realize procedural geometry and bake simulations first.
- Check the integrated asset in the destination engine. From the harness use
  `bun blender:ue` for a new verified delivery. For Nanite static meshes add
  `--nanite` and optionally `--high-res VERIFIED_DETAIL_FOLDER`. Checkout defaults
  to the most detailed authoring source. Use `--layer base` for the base mesh,
  preserve the Blender layer tag and treat fallback.fbx as reference only.
  For an existing Unreal mesh use
  `bun blender:roundtrip checkout` and `return`. The latter keeps native sockets
  and the existing skeleton on same-type edits. Keep the locked socket empties,
  original mesh and material slots. Preview a copy with `--to` and `--render`,
  inspect the comparison before writing, then verify reload. See the
  [Unreal workflow](../../../../scripts/blender-ue/README.md) for the exact
  commands, conversion to a new rig and limits of the metadata checks.

## Regression checks

Run `bun scripts/verify.ts` and `bun scripts/readiness.ts` from this skill's
directory with a fresh absolute scratch directory as each script's argument.
The first uses a hinged coffer. The second exercises dependency failures,
deliberate animation loss, shape keys, centimetre skinning, UV overlap, texture
relocation, sockets, revision comparison, video timing, LODs and collision.
The second requires FFmpeg and FFprobe. Neither opens an editor.
