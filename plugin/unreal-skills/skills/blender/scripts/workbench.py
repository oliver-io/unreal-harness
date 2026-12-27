"""Embedded Blender job. All mutations are confined to a disposable process."""

import hashlib
import json
import math
import os
import runpy
import sys
import traceback
from pathlib import Path

import bmesh
import bpy
from mathutils import Vector

JOB = Path(sys.argv[sys.argv.index("--") + 1])
OUT = JOB.parent
(OUT / "blender.pid").write_text(str(os.getpid()))
sys.path.insert(0, str(Path(__file__).parent))
import delivery
import geometry
import review as studio
import surface


def uv_area(face, layer):
    points = [loop[layer].uv for loop in face.loops]
    return abs(sum(p.x * q.y - p.y * q.x for p, q in zip(points, points[1:] + points[:1]))) * 0.5


def mesh_metrics(obj, graph):
    evaluated = obj.evaluated_get(graph)
    mesh = evaluated.to_mesh(preserve_all_data_layers=True, depsgraph=graph)
    bm = bmesh.new()
    try:
        if not mesh.polygons:
            raise ValueError(f"{obj.name} has no evaluated faces")
        bm.from_mesh(mesh)
        uv = bm.loops.layers.uv.active
        result = {
            "name": obj.name,
            "vertices": len(mesh.vertices),
            "faces": len(mesh.polygons),
            "triangles": len(mesh.loop_triangles),
            "uv_layers": list(mesh.uv_layers.keys()),
            "boundary_edges": sum(e.is_boundary for e in bm.edges),
            "non_manifold_edges": sum(not e.is_manifold for e in bm.edges),
            "inconsistent_edges": sum(e.is_manifold and not e.is_contiguous for e in bm.edges),
            "degenerate_faces": sum(f.calc_area() < 1e-12 for f in bm.faces),
            "zero_area_uv_faces": sum(uv_area(f, uv) < 1e-12 for f in bm.faces) if uv else None,
            "materials": [s.material.name if s.material else None for s in obj.material_slots],
            "modifiers": [m.type for m in obj.modifiers],
            "dimensions": list(evaluated.dimensions),
            "origin": list(evaluated.matrix_world.translation),
            "scale": list(obj.scale),
            "mirrored": evaluated.matrix_world.to_3x3().determinant() < 0,
        }
        result["uv"] = geometry.uv_metrics(
            mesh, evaluated.matrix_world, bpy.context.scene.unit_settings.scale_length
        )
        if obj.name.startswith("UCX_"):
            bm.normal_update()
            result["convex"] = all(e.is_convex or e.calc_face_angle(0) < 1e-5 for e in bm.edges)
        arm = obj.find_armature()
        if arm:
            deform = {b.name for b in arm.data.bones if b.use_deform}
            groups = {g.index for g in obj.vertex_groups if g.name in deform}
            unweighted = bad_sum = max_influences = 0
            for vertex in obj.data.vertices:
                weights = [g.weight for g in vertex.groups if g.group in groups and g.weight > 0]
                max_influences = max(max_influences, len(weights))
                if not weights:
                    unweighted += 1
                elif abs(sum(weights) - 1) > 1e-4:
                    bad_sum += 1
            result.update(
                armature=arm.name, unweighted=unweighted, unnormalized=bad_sum, max_influences=max_influences
            )
        return result
    finally:
        bm.free()
        evaluated.to_mesh_clear()


def pose_sample(scene, meshes, rigs, frame):
    scene.frame_set(frame)
    graph = bpy.context.evaluated_depsgraph_get()
    points, centres = [], {}
    for obj in meshes:
        ev = obj.evaluated_get(graph)
        corners = [ev.matrix_world @ Vector(corner) for corner in ev.bound_box]
        points.extend(corners)
        centres[obj.name] = list(sum(corners, Vector()) / len(corners))
    low = [min(p[i] for p in points) for i in range(3)]
    high = [max(p[i] for p in points) for i in range(3)]
    return {
        "frame": frame,
        "centres": centres,
        "bounds": [low, high],
        "pose": {
            rig.name: {
                bone.name: [list(row) for row in bone.matrix] for bone in rig.evaluated_get(graph).pose.bones
            }
            for rig in rigs
        },
    }


def render(scene, meshes, rigs, samples, job):
    """Use a clean scene with evaluated mesh snapshots. Never run the source compositor."""
    review = bpy.data.scenes.new("Review")
    review.render.engine = "CYCLES"
    review.cycles.device = "CPU"
    review.cycles.samples = 8
    review.cycles.use_denoising = True
    review.render.resolution_percentage = 100
    review.render.resolution_x = review.render.resolution_y = job["size"]
    review.render.image_settings.file_format = "PNG"
    review.world = bpy.data.worlds.new("Studio")
    review.world.color = (0.12, 0.14, 0.18)
    bounds = [s["bounds"] for s in samples]
    if job.get("focus"):
        target = next((o for o in meshes if o.name == job["focus"]), None)
        if not target:
            raise ValueError("Unknown focus object " + job["focus"])
        bounds = [pose_sample(scene, [target], [], s["frame"])["bounds"] for s in samples]
    if job.get("framing"):
        bounds = [job["framing"]]
    lo = Vector(min(b[0][i] for b in bounds) for i in range(3))
    hi = Vector(max(b[1][i] for b in bounds) for i in range(3))
    centre = (lo + hi) * 0.5
    span = (hi - lo).length
    if span <= 0 or not math.isfinite(span):
        raise ValueError("invalid framing bounds")

    def place(obj, direction):
        obj.location = centre + Vector(direction).normalized() * (2.5 * span)
        obj.rotation_euler = (centre - obj.location).to_track_quat("-Z", "Y").to_euler()

    camera = bpy.data.objects.new("Orthographic", bpy.data.cameras.new("Review"))
    review.collection.objects.link(camera)
    review.camera = camera
    camera.data.type = "ORTHO"
    camera.data.ortho_scale = span * 1.08 / job.get("zoom", 1)
    camera.data.clip_start = span * 0.01
    camera.data.clip_end = span * 6
    for name, direction, energy in (
        ("Key", (-3, -4, 5), 85),
        ("Fill", (4, -2, 2), 35),
        ("Rim", (0, 3, 4), 95),
    ):
        light = bpy.data.objects.new(name, bpy.data.lights.new(name, "AREA"))
        review.collection.objects.link(light)
        light.data.energy = energy * span**2
        light.data.shape = "DISK"
        light.data.size = 1.6 * span
        place(light, direction)

    angles = studio.views(job)
    files = []
    for sample in samples:
        frame = sample["frame"]
        scene.frame_set(frame)
        graph = bpy.context.evaluated_depsgraph_get()
        copies = []
        for obj in meshes:
            ev = obj.evaluated_get(graph)
            mesh = bpy.data.meshes.new_from_object(ev, depsgraph=graph)
            snap = bpy.data.objects.new("Snapshot", mesh)
            snap.matrix_world = ev.matrix_world.copy()
            review.collection.objects.link(snap)
            for dest, source in zip(snap.material_slots, obj.material_slots):
                dest.material = source.material
            snap["original"] = obj.name
            copies.append(snap)
        guides = studio.guides(review, graph, copies, rigs, job, span)
        for name, direction in angles.items():
            place(camera, direction)
            filename = f"{frame:04d}_{name}.png"
            review.render.filepath = str(OUT / filename)
            if "FINISHED" not in bpy.ops.render.render(scene=review.name, write_still=True):
                raise RuntimeError("Render failed: " + filename)
            files.append(filename)
        studio.release(guides)
        for snap in copies:
            mesh = snap.data
            bpy.data.objects.remove(snap, do_unlink=True)
            bpy.data.meshes.remove(mesh)
    return files, [list(lo), list(hi)]


def export_fbx(scene, objects, rigs, manifest):
    for obj in objects:
        if obj.type == "MESH" and obj.find_armature() and obj.find_armature() not in rigs:
            raise ValueError(f"Include the armature of {obj.name} in the export collection")
    if bpy.context.mode != "OBJECT":
        raise ValueError("Finish the recipe in Object mode")
    bpy.ops.object.select_all(action="DESELECT")
    for obj in objects:
        obj.select_set(True)
    if set(bpy.context.selected_objects) != set(objects):
        raise ValueError("Export selection differs from requested objects. Check visibility and exclusions")
    path = OUT / "asset.fbx"
    animated = manifest["animation"]
    result = bpy.ops.export_scene.fbx(
        filepath=str(path),
        use_selection=True,
        object_types={"ARMATURE", "MESH", "EMPTY"},
        apply_unit_scale=True,
        axis_forward="-Y",
        axis_up="Z",
        add_leaf_bones=False,
        bake_anim=animated,
        bake_anim_use_all_actions=False,
        bake_anim_use_nla_strips=False,
        bake_anim_simplify_factor=0,
        use_mesh_modifiers=not manifest["morphs"],
        path_mode="RELATIVE",
        embed_textures=False,
    )
    if "FINISHED" not in result or not path.stat().st_size:
        raise RuntimeError("FBX export failed")
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return {
        "file": path.name,
        "sha256": digest,
        "animation": animated,
        "frames": [scene.frame_start, scene.frame_end],
        "objects": [o.name for o in objects],
        "forward": "-Y",
        "up": "Z",
    }


def run(job):
    if not job.get("input"):
        bpy.ops.wm.read_factory_settings(use_empty=True)
    elif Path(job["source"]).suffix.lower() == ".fbx":
        bpy.ops.wm.read_factory_settings(use_empty=True)
        if "FINISHED" not in bpy.ops.import_scene.fbx(filepath=job["source"], anim_offset=0):
            raise RuntimeError("FBX import failed")
    else:
        if "FINISHED" not in bpy.ops.wm.open_mainfile(
            filepath=job["source"], load_ui=False, use_scripts=False
        ):
            raise RuntimeError("Failed to open source")
    if job.get("recipe"):
        script = Path(job["recipe"])
        sys.path.insert(0, str(script.parent))
        runpy.run_path(str(script), run_name="__main__", init_globals={"OUTPUT_DIR": OUT})
    bpy.context.view_layer.update()
    scene = bpy.context.scene
    collection = bpy.data.collections[job["collection"]] if job.get("collection") else scene.collection
    objects = sorted(collection.all_objects, key=lambda o: o.name)
    unsupported = [
        o.name
        for o in objects
        if o.type not in {"EMPTY", "MESH", "ARMATURE", "CAMERA", "LIGHT"} or o.instance_type != "NONE"
    ]
    if unsupported:
        raise ValueError(f"Convert or realize unsupported geometry in a copy first: {unsupported}")
    objects = [o for o in objects if o.type in {"EMPTY", "MESH", "ARMATURE"}]
    meshes = [o for o in objects if o.type == "MESH"]
    rigs = [o for o in objects if o.type == "ARMATURE"]
    if not meshes or any(o.name not in bpy.context.view_layer.objects for o in objects):
        raise ValueError("Need meshes and a collection included in the active view layer")
    if job.get("recipe") and "FINISHED" not in bpy.ops.wm.save_as_mainfile(
        filepath=str(OUT / "source.blend"), copy=True
    ):
        raise RuntimeError("Failed to save editable source")
    start = scene.frame_current
    graph = bpy.context.evaluated_depsgraph_get()
    result = {
        "blender": bpy.app.version_string,
        "scene": scene.name,
        "units": scene.unit_settings.system,
        "scale_length": scene.unit_settings.scale_length,
        "frame": start,
        "fps": scene.render.fps / scene.render.fps_base,
        "meshes": [mesh_metrics(o, graph) for o in meshes],
        "rigs": {o.name: {b.name: b.parent.name if b.parent else None for b in o.data.bones} for o in rigs},
    }
    manifest = delivery.inspect(scene, objects, OUT, job.get("export"))
    geometry.roles(objects, result["meshes"], manifest)
    manifest["meshes"] = result["meshes"]
    manifest["rigs"] = result["rigs"]
    manifest["rest"] = {
        r.name: {bone.name: [list(row) for row in bone.matrix_local] for bone in r.data.bones} for r in rigs
    }
    result["manifest"] = manifest
    for m in result["meshes"]:
        for field in ("degenerate_faces", "inconsistent_edges", "unweighted", "unnormalized"):
            if m.get(field):
                manifest["errors"].append(f"{m['name']}: {m[field]} {field}")
        for field in ("mirrored", "non_manifold_edges", "zero_area_uv_faces"):
            if m.get(field):
                manifest["warnings"].append(f"{m['name']}: {field} = {m[field]}")
        for layer, info in m["uv"].items():
            if info["overlapExample"]:
                manifest["warnings"].append(
                    f"{m['name']}: {layer} UV overlap at faces {info['overlapExample']}"
                )
        if not m["uv_layers"] and manifest["objects"][m["name"]]["role"] != "collision":
            manifest["warnings"].append(f"{m['name']}: missing UVs")
    frames = job.get("frames") or [start]
    if job.get("video"):
        frames = job.get("frames") or list(range(scene.frame_start, scene.frame_end + 1))
    visual_frames = frames
    if job.get("verify") and (manifest["animation"] or job.get("all-frames")):
        a, b = manifest["timeline"]
        extra = range(a, b + 1) if job.get("all-frames") else [round(a + (b - a) * i / 4) for i in range(5)]
        frames = sorted(set(frames).union(extra))
    result["visualFrames"] = visual_frames
    manifest["samples"] = frames
    if job.get("export") and manifest["errors"]:
        result["error"] = "\n".join(manifest["errors"])
        return result
    result["samples"] = [pose_sample(scene, meshes, rigs, frame) for frame in frames]
    scene.frame_set(start)
    if job.get("verify"):
        delivery.measure(scene, objects, frames, OUT)
    if job.get("reference"):
        ref = Path(job["reference"])
        check = delivery.measure(scene, objects, frames, ref, True)
        delivery.compare(json.loads((ref / "result.json").read_text(encoding="utf8")), result, check)
        result["verification"] = check
    if job.get("export"):
        manifest["surfaces"] = surface.record(scene, objects, manifest, OUT)
        result["fbx"] = export_fbx(scene, objects, rigs, manifest)
        manifest["fbx"] = result["fbx"]
    if job.get("review"):
        by_frame = {s["frame"]: s for s in result["samples"]}
        result["images"], result["framing"] = render(
            scene, meshes, rigs, [by_frame[f] for f in visual_frames], job
        )
    return result


def publish(payload):
    pending = OUT / "result.partial"
    pending.write_text(json.dumps(payload, indent=2, allow_nan=False), encoding="utf-8")
    pending.replace(OUT / "result.json")


try:
    publish(run(json.loads(JOB.read_text(encoding="utf-8"))))
except BaseException:
    publish({"error": traceback.format_exc()})
    raise
