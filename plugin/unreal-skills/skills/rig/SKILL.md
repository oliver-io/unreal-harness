---
name: rig
description: >-
  Author or diagnose Blender armatures, skinning, animation and retargeting. Inspect pose samples and verify baked motion in Blender.
---

# Rig and animate

Use [the production workflow](../blender/WORKFLOW.md) for `--overlays bones`,
slow motion and `export --all-frames`. Inspect the manifest rest matrices and
compare source and imported motion before accepting a take.

Use [blender](../blender/SKILL.md) on a working copy. Record source and target
unit scales, root motion policy, rest transforms, parent chains, frame rate and range.
For an executable rigid two-bone example see [coffer.py](../blender/scripts/coffer.py).

1. Establish bone heads, tails, roll, hierarchy and deform flags in edit mode.
   Place hinge axes at physical pivots. Check rest pose in object and armature space.
   Keep control bones distinct from deform bones.
2. Bind meshes with an armature modifier and matching vertex groups. Use unit weights
   for rigid components. Blend deforming joints, normalize and inspect under load.
   Check `unweighted`, `unnormalized` and `max_influences` against the destination.
3. For retargeting build an explicit source-to-target bone map. Compare parent-relative
   rest matrices, express pose deltas in the corresponding target rest axes and compose
   down the target hierarchy. Preserve target limb lengths, scale root travel to the
   chosen correspondence and solve planted contacts on the target rig. Verify neutral
   input produces neutral output before baking.
4. Set the timeline and frame rate. Evaluate constraints and bake visual transforms
   onto a separate action for delivery. Check interpolation, quaternion continuity,
   joint limits, twist, contacts and any loop seam. Preserve the editable controls.
5. Run the following with the actual frame range and include in-between poses.
   Inspect the renders per [model-review](../model-review/SKILL.md). Compare the
   reopened bake with the source at identical times per [model-export](../model-export/SKILL.md).

```sh
bun "${CLAUDE_SKILL_DIR}/../blender/scripts/run.ts" --input rig.blend --out tmp/poses-01 --frames 1,7,13,19,25 --review
```
