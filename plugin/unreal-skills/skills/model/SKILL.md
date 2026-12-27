---
name: model
description: >-
  Build or revise Blender meshes from a brief, measurements or reference images using reusable bpy recipes or the live Blender MCP.
---

# Author geometry

Use [the CLI](../blender/WORKFLOW.md) to revise existing scenes with
`edit source.blend --recipe revise.py --compare source.blend`.
For static LODs and a convex hull see the `static_variants` recipe helper there.

Read [blender](../blender/SKILL.md) for paths and session rules.
Establish the silhouette, real dimensions, facing, pivot, moving parts and material
breaks from the brief. Separate inferred dimensions from measured ones.
Inspect any existing file before choosing its axis or unit convention.

For repeatable builds, keep a Python recipe in the working project. See
[coffer.py](../blender/scripts/coffer.py) for a complete hinged prop.
The recipe starts in an empty factory scene, receives `OUTPUT_DIR` as a pathlib Path
and may import sibling modules. Leave the built scene active. The runner saves
`source.blend`. Keep references portable when moving the result.

```sh
bun "${CLAUDE_SKILL_DIR}/../blender/scripts/run.ts" build --recipe build.py --out tmp/model-01 --review
```

1. Set units explicitly. For a new metric prop use metres, Z up and document the front.
   Place the origin at the intended contact or rotation point. Block out primary volumes
   in named collections and check world bounds against the brief.
2. Construct details at readable scale. Keep editable modifiers where practical.
   Check normals, bevel widths, joins, intersections and negative scale. Assign named
   materials and unwrap UVs. Keep helpers out of the delivery collection.
3. Use `--collection NAME` to inspect a subtree. Read the report and view actual PNGs.
   Iterate in fresh folders. Use [rig](../rig/SKILL.md) for motion and
   [model-review](../model-review/SKILL.md) before export. Return the recipe,
   editable scene and evidence with unresolved visual decisions.
