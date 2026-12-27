---
name: model-review
description: >-
  Review Blender meshes and animation with fixed multi-angle renders, wireframes, topology, UV and skinning checks. Use before delivery and after edits.
---

# Review the saved result

Follow [studio diagnostics](../blender/WORKFLOW.md) for custom cameras, object
framing, overlays, baseline comparisons, turntables and animation video.

Follow [blender](../blender/SKILL.md) for setup and safe paths.
Select frames covering rest, contacts, extremes and transitions. Omit `--frames`
to sample the saved frame. Use a new output folder per revision.

```sh
bun "${CLAUDE_SKILL_DIR}/../blender/scripts/run.ts" --input asset.blend --out tmp/review-01 --review --frames 1,13,25 --size 1024
```

- Open the front, side, top and three-quarter PNGs from `result.json`. The studio
  uses evaluated meshes and shared framing across samples. Check silhouette,
  proportions, material separation, seams, penetration, floating parts, joint
  collapse and contact drift. Check adjacent frames around suspect motion.
  These views do not reproduce the source camera, world or lighting.
- For topology, use the live `look` tool with `mode="angles"`,
  `shading="wireframe"` and a named target, then compare solid shading.
  For batch jobs use `--wire`. Inspect suspect areas close up. Read per-layer UV
  overlap examples and density metrics and confirm them in the UV editor.
  UV presence and zero-area counts alone cannot establish unwrap quality.
- Read scene units and scale, per-mesh origins, dimensions, mirrored transforms,
  triangle totals, boundary/non-manifold edges, inconsistent winding and degeneracy.
  Distinguish intentional sheets from holes. Mesh metrics refer to the initial frame.
  For rigs review deform weights on source vertices and compare sampled bounds,
  part centres and pose matrices. A clean count cannot establish good deformation.
- Report findings by severity with object, frame, view and artifact path.
  Recheck the same views after fixes. Identify any checks that could not run.
