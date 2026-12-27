---
name: model-export
description: >-
  Prepare static or rigged Blender assets for FBX delivery, check scale, pivots, UVs, collision and LOD groups, then verify by reimporting into Blender.
---

# Blender FBX delivery

Read [blender](../blender/SKILL.md). Work from a saved copy and run
[model-review](../model-review/SKILL.md). Record units, facing, pivot, bounds,
material slots, UV sets, triangle budget and any required skeleton or clip names.

- Scope the delivery collection to selectable meshes, empties and required armatures.
  Include parents. Convert non-mesh geometry on a copy if needed.
  Check mirrored or non-unit scale before binding. Preserve existing bind transforms.
- Where requested, author simple convex collision pieces and reduced-detail meshes
  in separate named collections. Verify hull closure, convexity, clearances, shared
  origin and alignment. Compare silhouettes and triangle counts across LODs.
  Use the receiving project's naming rules. The runner exports authored geometry,
  with no automatic hull creation or LOD assignment.
- For animation isolate the intended take and set the scene timeline. Active object
  actions or NLA tracks trigger baking. Bake constraint-only motion to an action first.
  Review frames do not trim the export. Use one fresh job per take.

```sh
bun "${CLAUDE_SKILL_DIR}/../blender/scripts/run.ts" --input asset.blend --collection Delivery --out tmp/export-01 --export --frames 1,13,25
bun "${CLAUDE_SKILL_DIR}/../blender/scripts/run.ts" --input tmp/export-01/asset.fbx --out tmp/check-01 --frames 1,13,25 --review
```

The exporter requests unit conversion, -Y forward, Z up, modifiers and no added
leaf bones. Textures are external. Package maps separately and verify paths.
Compare both reports for object membership, world dimensions, origins, triangle
counts, normals, UVs, hierarchy, skinning and sampled motion. Inspect the imported
renders for axis swaps, offsets and lost materials. Report discrepancies and include
the FBX, editable source and reports. This verifies Blender round-trip behavior only.
