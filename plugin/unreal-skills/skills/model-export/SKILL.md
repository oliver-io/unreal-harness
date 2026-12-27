---
name: model-export
description: >-
  Prepare static or rigged Blender assets for FBX delivery, check scale, pivots, UVs, collision and LOD groups, then verify by reimporting into Blender.
---

# Blender FBX delivery

Follow the [manifest and verification contract](../blender/WORKFLOW.md).
Require a passing manifest before handoff. Use `--all-frames` for release animation.

Read [blender](../blender/SKILL.md). Work from a saved copy and run
[model-review](../model-review/SKILL.md). Record units, facing, pivot, bounds,
material slots, UV sets, triangle budget and any required skeleton or clip names.

- Scope the delivery collection to selectable meshes, empties and required armatures.
  Include parents. Convert non-mesh geometry on a copy if needed.
  Check mirrored or non-unit scale before binding. Preserve existing bind transforms.
- Where requested, author simple convex collision pieces and reduced-detail meshes
  in separate named collections. Verify hull closure, convexity, clearances, shared
  origin and alignment. Compare silhouettes and triangle counts across LODs.
  Use the receiving project's naming rules. The optional `static_variants` recipe
  helper authors separate objects. Check the generated geometry before delivery.
- For animation isolate the intended take and set the scene timeline. Active object
  actions, NLA, constraints, drivers and animated shape keys trigger baking.
  Bake dependency-heavy motion to an action if verification fails.
  Review frames do not trim the export. Use one fresh job per take.

```sh
bun "${CLAUDE_SKILL_DIR}/../blender/scripts/run.ts" export asset.blend --collection Delivery --out tmp/export-01 --frames 1,13,25
bun "${CLAUDE_SKILL_DIR}/../blender/scripts/run.ts" --input tmp/export-01/asset.fbx --out tmp/check-01 --frames 1,13,25 --review
```

The exporter requests unit conversion, -Y forward, Z up, modifiers and no added
leaf bones. Keep the packaged external `textures/` directory with the FBX.
Compare both reports for object membership, world dimensions, origins, triangle
counts, normals, UVs, hierarchy, skinning and sampled motion. Inspect the imported
renders for axis swaps, offsets and lost materials. Report discrepancies and include
the FBX, editable source and reports. This verifies Blender round-trip behavior only.
