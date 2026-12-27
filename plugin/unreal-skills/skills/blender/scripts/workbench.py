"""Embedded Blender job. All mutations are confined to a disposable process."""
import json
import math
from pathlib import Path
import runpy
import sys
import traceback

import bmesh
import bpy
from mathutils import Vector

JOB = Path(sys.argv[sys.argv.index("--") + 1])
OUT = JOB.parent


def uv_area(face, layer):
    points = [loop[layer].uv for loop in face.loops]
    return abs(sum(p.x*q.y - p.y*q.x for p, q in zip(points, points[1:] + points[:1]))) * .5


def mesh_metrics(obj, graph):
    evaluated = obj.evaluated_get(graph)
    mesh = evaluated.to_mesh(preserve_all_data_layers=True, depsgraph=graph)
    bm = bmesh.new()
    try:
        if not mesh.polygons:
            raise ValueError(f"{obj.name} has no evaluated faces")
        bm.from_mesh(mesh)
        uv = bm.loops.layers.uv.active
        result = dict(name=obj.name, vertices=len(mesh.vertices), faces=len(mesh.polygons),
                      triangles=len(mesh.loop_triangles), uv_layers=list(mesh.uv_layers.keys()),
                      boundary_edges=sum(e.is_boundary for e in bm.edges),
                      non_manifold_edges=sum(not e.is_manifold for e in bm.edges),
                      inconsistent_edges=sum(e.is_manifold and not e.is_contiguous for e in bm.edges),
                      degenerate_faces=sum(f.calc_area() < 1e-12 for f in bm.faces),
                      zero_area_uv_faces=sum(uv_area(f, uv) < 1e-12 for f in bm.faces) if uv else None,
                      materials=[s.material.name if s.material else None for s in obj.material_slots],
                      modifiers=[m.type for m in obj.modifiers], dimensions=list(evaluated.dimensions),
                      origin=list(evaluated.matrix_world.translation), scale=list(obj.scale),
                      mirrored=evaluated.matrix_world.to_3x3().determinant() < 0)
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
            result.update(armature=arm.name, unweighted=unweighted,
                          unnormalized=bad_sum, max_influences=max_influences)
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
    return dict(frame=frame, centres=centres, bounds=[low, high], pose={
        rig.name: {bone.name: [list(row) for row in bone.matrix]
                   for bone in rig.evaluated_get(graph).pose.bones} for rig in rigs})


def render(scene, meshes, samples, size):
    """Use a clean scene with evaluated mesh snapshots. Never run the source compositor."""
    review = bpy.data.scenes.new("Review")
    review.render.engine = 'CYCLES'
    review.cycles.device = 'CPU'
    review.cycles.samples = 8
    review.cycles.use_denoising = True
    review.render.resolution_percentage = 100
    review.render.resolution_x = review.render.resolution_y = size
    review.render.image_settings.file_format = 'PNG'
    review.world = bpy.data.worlds.new("Studio")
    review.world.color = (.12, .14, .18)
    bounds = [s["bounds"] for s in samples]
    lo = Vector(min(b[0][i] for b in bounds) for i in range(3))
    hi = Vector(max(b[1][i] for b in bounds) for i in range(3))
    centre = (lo + hi) * .5
    span = (hi - lo).length
    if span <= 0 or not math.isfinite(span):
        raise ValueError("invalid framing bounds")

    def place(obj, direction):
        obj.location = centre + Vector(direction).normalized() * (2.5 * span)
        obj.rotation_euler = (centre - obj.location).to_track_quat('-Z', 'Y').to_euler()

    camera = bpy.data.objects.new("Orthographic", bpy.data.cameras.new("Review"))
    review.collection.objects.link(camera)
    review.camera = camera
    camera.data.type = 'ORTHO'
    camera.data.ortho_scale = span * 1.08
    camera.data.clip_start = span * .01
    camera.data.clip_end = span * 6
    for name, direction, energy in (("Key", (-3, -4, 5), 85), ("Fill", (4, -2, 2), 35), ("Rim", (0, 3, 4), 95)):
        light = bpy.data.objects.new(name, bpy.data.lights.new(name, 'AREA'))
        review.collection.objects.link(light)
        light.data.energy = energy * span ** 2
        light.data.shape = 'DISK'
        light.data.size = 1.6 * span
        place(light, direction)

    angles = {"front": (0, -1, 0), "right": (1, 0, 0), "top": (0, 0, 1), "three_quarter": (3, -5, 3)}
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
            copies.append(snap)
        for name, direction in angles.items():
            place(camera, direction)
            filename = f"{frame:04d}_{name}.png"
            review.render.filepath = str(OUT / filename)
            if 'FINISHED' not in bpy.ops.render.render(scene=review.name, write_still=True):
                raise RuntimeError("Render failed: " + filename)
            files.append(filename)
        for snap in copies:
            mesh = snap.data
            bpy.data.objects.remove(snap, do_unlink=True)
            bpy.data.meshes.remove(mesh)
    return files


def export_fbx(scene, objects, rigs):
    for obj in objects:
        if obj.type == 'MESH' and obj.find_armature() and obj.find_armature() not in rigs:
            raise ValueError(f"Include the armature of {obj.name} in the export collection")
    if bpy.context.mode != 'OBJECT':
        raise ValueError("Finish the recipe in Object mode")
    bpy.ops.object.select_all(action='DESELECT')
    for obj in objects:
        obj.select_set(True)
    if set(bpy.context.selected_objects) != set(objects):
        raise ValueError("Export selection differs from requested objects. Check visibility and exclusions")
    path = OUT / "asset.fbx"
    animated = any(o.animation_data and (o.animation_data.action or o.animation_data.nla_tracks)
                   for o in objects)
    result = bpy.ops.export_scene.fbx(
        filepath=str(path), use_selection=True, object_types={'ARMATURE', 'MESH', 'EMPTY'},
        apply_unit_scale=True, axis_forward='-Y', axis_up='Z', add_leaf_bones=False,
        bake_anim=animated, bake_anim_use_all_actions=False, bake_anim_use_nla_strips=False,
        bake_anim_simplify_factor=0, use_mesh_modifiers=True, embed_textures=False)
    if 'FINISHED' not in result or not path.stat().st_size:
        raise RuntimeError("FBX export failed")
    return dict(file=path.name, animation=animated, frames=[scene.frame_start, scene.frame_end],
                objects=[o.name for o in objects], forward="-Y", up="Z")


def run(job):
    if job.get("recipe"):
        bpy.ops.wm.read_factory_settings(use_empty=True)
        sys.path.insert(0, str(Path(job["source"]).parent))
        runpy.run_path(job["source"], run_name="__main__", init_globals={"OUTPUT_DIR": OUT})
    elif Path(job["source"]).suffix.lower() == ".fbx":
        bpy.ops.wm.read_factory_settings(use_empty=True)
        if 'FINISHED' not in bpy.ops.import_scene.fbx(filepath=job["source"], anim_offset=0):
            raise RuntimeError("FBX import failed")
    else:
        if 'FINISHED' not in bpy.ops.wm.open_mainfile(filepath=job["source"], load_ui=False, use_scripts=False):
            raise RuntimeError("Failed to open source")
    scene = bpy.context.scene
    collection = bpy.data.collections[job["collection"]] if job.get("collection") else scene.collection
    objects = sorted(collection.all_objects, key=lambda o: o.name)
    unsupported = [o.name for o in objects if o.type not in {'EMPTY', 'MESH', 'ARMATURE', 'CAMERA', 'LIGHT'}
                   or o.instance_type != 'NONE']
    if unsupported:
        raise ValueError(f"Convert or realize unsupported geometry in a copy first: {unsupported}")
    objects = [o for o in objects if o.type in {'EMPTY', 'MESH', 'ARMATURE'}]
    meshes = [o for o in objects if o.type == 'MESH']
    rigs = [o for o in objects if o.type == 'ARMATURE']
    if not meshes or any(o.name not in bpy.context.view_layer.objects for o in objects):
        raise ValueError("Need meshes and a collection included in the active view layer")
    if job.get("recipe"):
        if 'FINISHED' not in bpy.ops.wm.save_as_mainfile(filepath=str(OUT / 'source.blend'), copy=True):
            raise RuntimeError("Failed to save editable source")
    start = scene.frame_current
    graph = bpy.context.evaluated_depsgraph_get()
    result = dict(blender=bpy.app.version_string, scene=scene.name, units=scene.unit_settings.system,
                  scale_length=scene.unit_settings.scale_length, frame=start,
                  fps=scene.render.fps / scene.render.fps_base,
                  meshes=[mesh_metrics(o, graph) for o in meshes],
                  rigs={o.name: {b.name: b.parent.name if b.parent else None for b in o.data.bones} for o in rigs})
    frames = job.get("frames") or [start]
    result["samples"] = [pose_sample(scene, meshes, rigs, frame) for frame in frames]
    scene.frame_set(start)
    if job.get("export"):
        result["fbx"] = export_fbx(scene, objects, rigs)
    if job.get("review"):
        result["images"] = render(scene, meshes, result["samples"], job["size"])
    return result


def publish(payload):
    pending = OUT / "result.partial"
    pending.write_text(json.dumps(payload, indent=2, allow_nan=False), encoding="utf-8")
    pending.replace(OUT / "result.json")


try:
    publish(run(json.loads(JOB.read_text(encoding="utf-8"))))
except BaseException:
    publish(dict(error=traceback.format_exc()))
    raise
