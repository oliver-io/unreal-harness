# Blender deliveries into Unreal

Run from the **unreal-harness** checkout. This Windows workflow launches an
isolated UnrealEditor-Cmd process for a specific project. It works with the
editor closed. PythonScriptPlugin, GeometryScripting and EditorScriptingUtilities are enabled
only on that process. UnrealMCP is disabled for this process to leave the
editor's log handle alone. It does not need an MCP server or a running editor.
Use a built editor target and set UNREAL_ENGINE_ROOT. The [Blender CLI](../../plugin/unreal-skills/skills/blender/WORKFLOW.md)
handles authoring and independent FBX verification. Use trusted local inputs.

## Unreal → Blender → Unreal

Run these from the harness with the same project and engine environment as above.
The commandlet reads saved packages on disk. Save local edits before checkout.
Use unique job directories outside Content. Keep the checkout and returned FBX
files with your working files. Close the target editor before writing. Both CLIs check running Windows editor
processes and the local harness build endpoint (when reachable) before launching
a write and immediately before saving. These checks are snapshots, so keep the
editor closed and avoid starting builds until the fresh reload finishes.
Preview and read remain available. Unreal commandlets time out after 30 minutes.
Checkout uses offscreen rendering because skeletal export requires a render
object. Explicit Nanite layer selection skips rendering unless requested.

```powershell
$project = (Resolve-Path ../MyGame/MyGame.uproject).Path
bun blender:roundtrip checkout /Game/Art/Chest --clip /Game/Art/Open --project $project --out tmp/chest
bun blender edit tmp/chest/work/source.blend --recipe edit.py --out tmp/edited
bun blender:roundtrip return tmp/chest --blend tmp/edited/source.blend --to /Game/Review/ChestCopy --render --out tmp/check
bun blender:roundtrip return tmp/chest --blend tmp/edited/source.blend --to /Game/Review/ChestCopy --write --out tmp/save
```

- Omit `--clip` for geometry and skinning alone. Use the mesh path and optionally
  one animation on its skeleton. Use package paths without an object suffix.
  Checkout exports FBX and records the source state in `source.json`.
  Open `work/source.blend` directly or use the normal Blender recipe tools.
  Omit `--blend` to return that file. Work on the original mesh object in the
  scene. Preserve slot order and names. Unreal's native materials remain authoritative.
- `--to` names a fresh package, including the desired mesh name. A copied take
  uses the same path with `_Anim` appended. Same-type skeletal copies share the
  existing skeleton and physics asset. Keep bone names, hierarchy and bind pose.
  For a static mesh converted to a rig, pass `--new-rig --to /Game/Review/New/Prop`
  with an empty dedicated folder. Supply an armature and skin weights. The new
  skeletal asset has its own skeleton and optional take. Static collision, static
  LODs and socket tags remain on the original static mesh. Author skeletal physics
  separately for the new rig. The conversion places mesh sockets on the new root
  at their original rest-space transforms.
- Use `--in-place` instead of `--to` for an intentional same-type replacement.
  This includes the checked-out clip if specified. A write backs up the affected
  source packages in the job's `backup` folder. Changes to the source mesh, clip
  or skeleton on disk invalidate checkout. Start a new checkout after writing.
  Source digests cannot detect another editor's unsaved changes.
- Without `--write`, the return runs in memory. Inspect `comparison.json` and
  optional `--render` images before writing. The command checks the returned
  bounds against Blender, native socket records, slot bindings, static collision
  shapes and secondary LOD triangle counts, skeletal hierarchy and bind transforms,
  morph names, physics references and sampled clip motion. A write checks again
  in a fresh process. Require exit code zero and `reload/complete.json`. Saves
  across packages are non-atomic. A failure during saving or reload requires
  checking the files and restoring from backup or version control as appropriate.
- Socket guides are locked Blender arrow empties named `SOCKET_<name>` with
  the Unreal record in custom properties. They use centimetres converted to metres
  and a reflected Y axis, with attachment to the corresponding mesh or bone.
  Guide deletion, duplication and local changes fail validation. They are removed
  from the delivery copy before export. Native Unreal socket objects stay on their
  mesh or shared skeleton, avoiding FBX socket scale conversions and duplicates.
  To deliberately change a socket, edit it in Unreal and check out again.
- FBX has limits. This is one base mesh and one optional baked take per job.
  Review cloth, custom curves, notifies, virtual bones, per-section settings,
  authored LOD appearance and other project-specific data before replacing
  production assets. Neither FBX nor these checks prove all editor metadata
  survived. Use the separate delivery workflow for new material graphs.

For regression testing, use the fixture folder printed by `test.ts` below.

```powershell
bun scripts/blender-ue/test-roundtrip.ts --project $project --fixtures /Game/Developers/BlenderQA/Test_ID --out tmp/qa/RoundTrip
```

The suite creates disposable QA copies. It moves a face 25 cm, verifies the
stationary socket after replacement, rejects stale checkout, compares collision
and three static LODs, and tests an animated return on the existing skeleton.
It also rejects a deleted socket guide, converts the static box into a skinned
rig and edits a keyframe on a second checkout of the mesh-owned socket.


## Nanite static meshes

Use the same checkout and return commands above. Checkout selects the separate
high-resolution source when present, otherwise the original base LOD0. Specify
`--layer base` to edit the authored base of a dual-source mesh or `--layer high`
to require a distinct high source. Keep the Blender object's `ue_layer` tag.
`source.fbx` contains the selected source. `fallback.fbx` is a viewing reference.
Unreal rebuilds the render data. For two edits, save one and check out again.

For new assets supply verified Blender delivery directories. Preview first,
then repeat with a new output directory and `--mode apply` to save.

```powershell
bun blender:ue tmp/Statue --nanite --fallback-percent 12 --project $project --destination /Game/Art --out tmp/preview
bun blender:ue tmp/Base --nanite --high-res tmp/Sculpt --project $project --destination /Game/Art --out tmp/dual
```

- With `--render`, inspect both the ordinary Unreal capture and the direct
  `*_source_base.png` and optional `*_source_high.png` views. A single engine
  frame can show coarse geometry during streaming. The source images draw
  unreduced mesh data through transient dynamic mesh components. They show
  authoring geometry and do not measure runtime Nanite quality or performance.
- Use one static mesh per package. Put sockets, collision and LOD helpers on
  the base. The optional high package contains one mesh with the same material
  slots in order and no helpers. Keep both deliveries for managed reads and updates.
- `--fallback-percent` sets Unreal's simplification target (1 through 100).
  The actual triangle count depends on Unreal's build. Omit it to retain settings.
- `source.json`, `comparison.json` and delivery reports record settings, triangle
  counts, bounds and hashes of triangle positions for each available layer.
  Return checks the untouched source and, on a high edit, the authored fallback.
  Missing required source or fallback data and Nanite assemblies are unsupported.
  Dense sources cost more time and memory to export and verify.
- Run `bun scripts/blender-ue/test-nanite.ts PROJECT.uproject NEW_DIRECTORY`
  against a disposable project. This creates persistent test packages under
  a fresh GUID in /Game/Developers/BlenderQA and edits copies of both source types.

## One asset

```powershell
$project = (Resolve-Path ../MyGame/MyGame.uproject).Path
bun blender export C:/Art/Coffer.blend --all-frames --out tmp/delivery/Coffer
bun blender:ue tmp/delivery/Coffer --project $project --destination /Game/Developers/BlenderQA/Example
bun blender:ue tmp/delivery/Coffer --project $project --destination /Game/Developers/BlenderQA/Example --mode apply
bun blender:ue tmp/delivery/Coffer --project $project --destination /Game/Developers/BlenderQA/Example --mode read --render
```

Pass multiple package directories in the same invocation. Directory names become
the package names. Use unique letters, digits and underscores starting with a
letter. For a single generated job folder use `--name AssetName` to set a stable
name. Use a dedicated destination without hand-authored assets. The CLI appends
one subfolder per input. Avoid concurrent edits to the same destination.

- **preview** imports into memory, measures the results and exits without saving.
  Use a fresh destination.
- **apply** creates packages in a fresh destination after checks pass.
- **read** reopens existing packages without importing. Use it after writing.
- **update** replaces managed assets in place. It requires matching ownership tags
  for existing objects, regenerates material graphs and checks the set of paths.
  Use a fresh destination for a change in asset names or count. Back up hand edits
  before updating. This workflow never deletes assets. Saving a set of packages
  is not transactional. Check the log for partial writes if a save fails.

The default job folder is under tmp/blender-ue. Use `--out NEW_DIRECTORY` to
choose a durable job directory. Keep the verified inputs and staging files for
future reimports. Re-run the CLI with update when replacing source data. Do not
point the Content Browser reimport command at the original metre-scale rig.

## What to inspect

- job.json identifies the project, destination, source paths and input hashes.
  stage.json records the maximum world-space displacement from converting
  skeletal and animated assets to centimetres before UE import. The same
  0.1 mm point-set tolerance and frame list as the Blender workflow apply.
  For animation, preview/apply/update also compare Unreal pose samples with
  Blender at verified frames inside the take. The guards are 1 mm for joint
  positions, 0.2 degrees for angular excursion from the first pose, and
  0.002 for morph weights. Angular excursion is a magnitude check. Inspect
  the renders to catch opposite directions or a twist around the wrong axis.
- assets.json records the asset paths, mesh bounds in centimetres, materials,
  topology counts for static LODs, convex hulls, socket locations, rig and morph
  names, clip durations and poses at the start, midpoint and end. Unreal FName
  comparisons are case-insensitive. The Blender to Unreal direction conversion
  used here keeps X and Z and flips Y. Test the facing against the project mount
  separately. Use the clip checks to detect unit-scale and timing regressions.
- Require a successful process exit and complete.json. Inspect failure.txt,
  problem.txt and engine.log for diagnostics. A partial assets.json can exist
  on failure. Use --render with read for offscreen inspection of saved assets.
  This uses the project's graphics API and waits for shader compilation.
  Cold caches can take several minutes. The three images for a clip sample
  the beginning, midpoint and end in an isolated world. Meshes without authored
  materials display Unreal's grid. No level is edited or saved.
- Material reconstruction covers direct Principled base color, metallic and
  roughness, direct image outputs and Image Color → tangent Normal Map → Normal
  with default strength and UVs. Image Alpha → Alpha selects the texture's A
  output for the mask. It is not a shader
  graph translator. Bake indirect inputs first. Texture maps are imported
  separately from meshes. A mask uses the default Unreal cutout behavior.
- One active timeline per package. Rigged geometry uses a new skeleton.
  Animated rigid objects and unrigged morph meshes use Unreal's skeletal FBX
  import path. There is no automatic attachment to a project character,
  retargeting, gameplay registration or physics asset generation. Use separate
  deliveries for independent rigs. Collision and LOD preparation applies to
  static geometry. Name the base mesh without a suffix and use _LOD1 and up.

## Surface verification

Keep the verified manifest, hashed FBX and any `surface_*.bin` files together.
Regenerate pre-digest packages. All returns and new deliveries compare reference
centre and extent in centimetres, plus authored split normals and vertex colours
at matching source corners. Reimport uses identity import transforms, replaces
vertex colours and imports normals. These settings persist on written packages.
Use the base mesh for edits. Keep the existing static secondary LOD checks and
review their appearance separately.

```powershell
bun test scripts/blender-ue/safety.test.ts
bun scripts/blender-ue/test-surfaces.ts $project tmp/qa/SurfaceCheck
```

The second command runs real Blender and Unreal preview jobs on asymmetric
static and skinned fixtures. It exercises cutouts, tangent normals, stale import
settings, missing Nanite layer rejection and rejection of a modified FBX without saving assets.

## Regression suite

```powershell
bun scripts/blender-ue/test.ts --project $project --out tmp/qa/BlenderCheck
```

This generates the six fixtures from recipes, including a deforming rig and
an articulated chest, then tests initial import, fresh read, update and another
fresh read. It requires Blender, FFmpeg and FFprobe. It writes test assets under
a new /Game/Developers/BlenderQA/Test_* folder and prints the folder path.
The test shortens the object track from 300 to 225 cm before the update.
UE's mesh reimport alone leaves its animation unchanged. The harness
explicitly reimports the companion sequence against the existing skeleton.
The optional --render switch captures the final read. Use
`bun scripts/blender-ue/check.ts --changed-after-two job0 job1 job2 job3`
for this sequence or
`bun scripts/blender-ue/check.ts path/to/job1 path/to/job2` to compare the
same six fixtures across existing jobs.
