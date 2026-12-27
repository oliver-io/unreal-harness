"""Run under Blender. Normalize skeletal FBX units in disposable scenes, then verify motion."""

import json
import sys
from pathlib import Path

import bpy
from mathutils import Matrix

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugin/unreal-skills/skills/blender/scripts"))
import delivery


def load(file):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if "FINISHED" not in bpy.ops.import_scene.fbx(filepath=str(file), anim_offset=0, use_image_search=False):
        raise ValueError(f"Cannot open {file}")
    return bpy.context.scene


def centimetres(scene, factor):
    # FBX import puts the file's unit conversion on root objects. Move that
    # conversion into mesh, rest bone and translation data, keeping rotations.
    transform = Matrix.Scale(factor, 4)
    root_actions = {
        obj.animation_data.action
        for obj in scene.objects
        if not obj.parent and obj.animation_data and obj.animation_data.action
    }
    for obj in scene.objects:
        obj.location *= factor if obj.parent else 100
        if not obj.parent:
            obj.scale *= 100 / factor
        inv = obj.matrix_parent_inverse.copy()
        inv.translation *= factor
        obj.matrix_parent_inverse = inv
    for mesh in bpy.data.meshes:
        mesh.transform(transform, shape_keys=True)
    for rig in bpy.data.armatures:
        rig.transform(transform)
    for obj in scene.objects:
        if obj.type == "ARMATURE":
            bpy.context.view_layer.objects.active = obj
            bpy.ops.object.mode_set(mode="EDIT")
            bpy.ops.object.mode_set(mode="OBJECT")
    for action in bpy.data.actions:
        for layer in action.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    for curve in bag.fcurves:
                        if curve.data_path == "location" and action in root_actions:
                            multiplier = 100
                        elif curve.data_path == "scale" and action in root_actions:
                            multiplier = 100 / factor
                        elif curve.data_path == "location" or curve.data_path.endswith(".location"):
                            multiplier = factor
                        else:
                            continue
                        for key in curve.keyframe_points:
                            key.co.y *= multiplier
                            key.handle_left.y *= multiplier
                            key.handle_right.y *= multiplier
                        curve.update()
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = 0.01
    scene.frame_set(scene.frame_start)


def motion(scene, manifest):
    """Record world motion before staging. UE keeps X/Z and reflects Y."""
    start, end = manifest["timeline"]
    samples = []
    for frame in sorted(set(manifest["samples"] + [start, end])):
        if not start <= frame <= end:
            continue
        scene.frame_set(frame)
        matrices = {}
        curves = {}
        for obj in scene.objects:
            if obj.pose:
                matrices.update({b.name: obj.matrix_world @ b.matrix for b in obj.pose.bones})
            elif obj.type == "MESH":
                if not manifest["rigs"]:
                    matrices[obj.name] = obj.matrix_world
                if obj.data.shape_keys:
                    curves.update({k.name: k.value for k in obj.data.shape_keys.key_blocks[1:]})
        bones = {}
        for name, matrix in matrices.items():
            x, y, z = matrix.translation * 100
            bones[name] = {"position": [x, -y, z], "rotation": list(matrix.to_quaternion())}
        samples.append(
            {"frame": frame, "seconds": (frame - start) / manifest["fps"], "bones": bones, "curves": curves}
        )
    scene.frame_set(start)
    return samples


def stage(item):
    src = Path(item["source"])
    manifest = json.loads((src / "manifest.json").read_text(encoding="utf8"))
    scene = load(src / "asset.fbx")
    target = Path(item["file"])
    target.parent.mkdir(parents=True, exist_ok=True)
    scene.frame_start, scene.frame_end = manifest["timeline"]
    frames = manifest["samples"]
    samples = motion(scene, manifest) if manifest["animation"] else []
    delivery.measure(scene, scene.objects, frames, target.parent)
    centimetres(scene, manifest["metresPerUnit"] * 100)
    if "FINISHED" not in bpy.ops.export_scene.fbx(
        filepath=str(target),
        axis_forward="-Y",
        axis_up="Z",
        add_leaf_bones=False,
        use_mesh_modifiers=False,
        mesh_smooth_type="FACE",
        path_mode="RELATIVE",
        bake_anim=manifest["animation"],
        bake_anim_use_all_actions=False,
        bake_anim_use_nla_strips=False,
        bake_anim_simplify_factor=0,
    ):
        raise ValueError(f"Cannot export {target}")
    scene = load(target)
    result = delivery.measure(scene, scene.objects, frames, target.parent, True)
    if result["errors"]:
        raise ValueError(str(result["errors"][:8]))
    result["motion"] = samples
    return result


job = Path(sys.argv[sys.argv.index("--") + 1])
try:
    results = {
        item["name"]: stage(item)
        for item in json.loads(job.read_text(encoding="utf8"))["items"]
        if item["skeletal"]
    }
    job.with_name("stage.json").write_text(json.dumps(results, indent=2), encoding="utf8")
except Exception:
    import traceback

    job.with_name("problem.txt").write_text(traceback.format_exc())
    raise
